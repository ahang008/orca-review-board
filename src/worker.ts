// Background worker for local.review-board:
// - Persists review states in orca.storage (`storage:own`)
// - Reconciles live Orca sessions on agent/workspace events and light background polling
// - Updates the Orca status bar badge and optionally sends desktop notifications
// - Answers panel RPC requests for complete, reopen, open workspace, reply detail, and quick reply
import { Buffer } from 'node:buffer'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ActionResult,
  BoardSettingsView,
  BoardSnapshot,
  LiveSession,
  WorkspaceScopeSetting
} from './protocol'
import { createOrcaCliAdapter, type OrcaCliAdapter } from './orcaCli'
import { createReviewStore } from './reviewStore'
import {
  buildCards,
  markCardViewed,
  reviewContent,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  type PersistedReviewStore
} from './state'

const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400

let injectedAdapter: OrcaCliAdapter | null = null
let activeStop: (() => Promise<void>) | null = null
let activeStopPromise: Promise<void> | null = null

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  const priorStop = activeStop ? activeStop() : activeStopPromise
  activeStop = null

  let disposed = false
  const inFlightWrites = new Set<Promise<unknown>>()
  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null
  const { loadStore, saveStore } = createReviewStore({
    get: (key) => (disposed ? Promise.reject(new Error('审查看板已停用')) : orca.storage.get(key)),
    set: (key, value) => {
      if (disposed) return Promise.reject(new Error('审查看板已停用'))
      const p = Promise.resolve().then(() => orca.storage.set(key, value))
      const settled = p.then(() => undefined, () => undefined)
      inFlightWrites.add(settled)
      void settled.finally(() => inFlightWrites.delete(settled))
      return p
    }
  })

  let liveSessions: LiveSession[] = []
  let focusedWorkspace: string | null = null
  let lastError: string | null = null
  let refreshedAt = 0
  let lastIncludeDelegated: boolean | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let unverifiedRetryTimer: ReturnType<typeof setTimeout> | null = null
  let lastUnverifiedKey = ''
  let unverifiedRetryCount = 0
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let refreshInFlight = false
  let refreshPending = false

  // Holds successfully sent quick replies whose state write failed transiently so the next refresh
  // persists human ownership cleanly without EVER re-sending `orca agent send`.
  const pendingQuickReplies = new Map<
    string,
    { original: LiveSession; now: number; text: string; operationId?: string }
  >()

  function applyPendingQuickReplies(store: PersistedReviewStore): PersistedReviewStore {
    let next = store
    for (const entry of pendingQuickReplies.values()) {
      next = markCardWorking(next, entry.original, entry.now, entry.text, entry.operationId)
    }
    return next
  }

  function collectQuickReplyOperationIds(store: PersistedReviewStore): Map<string, string> {
    const map = new Map<string, string>()
    for (const rec of Object.values(store.records)) {
      if (rec.quickReplyOperationId) {
        map.set(rec.id, rec.quickReplyOperationId)
      }
    }
    for (const [id, entry] of pendingQuickReplies.entries()) {
      if (entry.operationId) {
        map.set(id, entry.operationId)
      }
    }
    return map
  }

  // Serialize all read-modify-write mutations to storage.
  let queue: Promise<unknown> = priorStop ? priorStop.catch(() => undefined) : Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<
    BoardSettingsView & { seedExistingDoneOnFirstRun: boolean; includeBotDelegatedDeliverables: boolean }
  > {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        includeBotDelegatedDeliverables: all.includeBotDelegatedDeliverables === true,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces)
      }
    } catch {
      return {
        workspaceScope: 'all',
        showCompleted: false,
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        includeBotDelegatedDeliverables: false,
        hiddenWorkspaces: []
      }
    }
  }

  function backgroundFailed(err: unknown): void {
    if (disposed) return
    lastError = '审查看板同步失败，稍后自动重试'
    orca.log(`${lastError}：${err instanceof Error ? err.message : '未知错误'}`)
  }

  async function readFocusedWorkspace(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.displayName || null
    } catch {
      return null
    }
  }

  function disposedSnapshot(): BoardSnapshot {
    return {
      cards: [],
      workspaces: [],
      focusedWorkspace: focusedWorkspace ?? null,
      settings: {
        workspaceScope: 'all',
        showCompleted: false,
        showLastReply: true,
        notifyOnReviewReady: false,
        hiddenWorkspaces: []
      },
      counts: { review: 0, working: 0, done: 0 },
      refreshedAt,
      error: lastError
    }
  }

  async function updateStatusBar(counts: { review: number; working: number }): Promise<void> {
    if (disposed) return
    try {
      if (counts.review > 0) {
        const suffix = counts.working > 0 ? ` / 进行中 ${counts.working}` : ''
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `待审查 ${counts.review}${suffix}`,
          icon: 'bell',
          tone: 'warning',
          tooltip: `有 ${counts.review} 条对话等待你审查，点击打开审查看板`,
          visible: true
        })
      } else if (counts.working > 0) {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: `进行中 ${counts.working}`,
          icon: 'activity',
          tone: 'accent',
          tooltip: `有 ${counts.working} 条对话正在运行，点击打开审查看板`,
          visible: true
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: 'review-badge',
          text: '审查看板',
          icon: 'check',
          tone: 'success',
          tooltip: '当前没有待审查对话，点击打开审查看板',
          visible: true
        })
      }
    } catch {
      // Ignore status bar update errors in headless or test environments.
    }
  }

  async function buildSnapshot(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const { cards, workspaces, counts } = buildCards(store, liveSessions, fullSettings.hiddenWorkspaces)
    return {
      cards,
      workspaces,
      focusedWorkspace: focusedWorkspace ?? null,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError
    }
  }

  function postSnapshot(snapshot: BoardSnapshot): void {
    if (disposed) return
    // Orca drops posts over 256 KiB. A request can return up to 1 MiB without another CLI poll.
    const size = Buffer.byteLength(JSON.stringify(snapshot))
    orca.panels.post('board.changed', size > 256 * 1024 ? null : snapshot)
  }

  async function publish(store: PersistedReviewStore): Promise<BoardSnapshot> {
    if (disposed) return disposedSnapshot()
    const snapshot = await buildSnapshot(store)
    if (disposed) return snapshot
    await updateStatusBar(snapshot.counts)
    if (disposed) return snapshot
    postSnapshot(snapshot)
    return snapshot
  }

  async function refreshInternal(push = true): Promise<BoardSnapshot> {
    if (disposed) return disposedSnapshot()
    const fullSettings = await readSettings()
    if (disposed) return disposedSnapshot()
    const nextFocus = await readFocusedWorkspace()
    if (disposed) return disposedSnapshot()
    focusedWorkspace = nextFocus
    const loadedStore = await loadStore()
    if (disposed) return disposedSnapshot()
    const prevStore = applyPendingQuickReplies(loadedStore)
    const pendingOpIds = collectQuickReplyOperationIds(prevStore)

    let sessions: LiveSession[] | undefined
    try {
      const tracked = new Set<string>()
      for (const record of Object.values(prevStore.records)) {
        for (const item of record.pendingDeliverables ?? []) tracked.add(item.deliverableKey)
        for (const key of Object.keys(record.approvedDeliverables ?? {})) tracked.add(key)
        for (const key of Object.keys(record.viewedDeliverables ?? {})) tracked.add(key)
      }
      sessions = await cli.listSessions(pendingOpIds, tracked, {
        includeBotDelegatedDeliverables: fullSettings.includeBotDelegatedDeliverables
      })
    } catch (err) {
      if (disposed) return disposedSnapshot()
      lastError = err instanceof Error ? err.message : '读取 Orca 会话列表失败'
      orca.log(`listSessions failed: ${lastError}`)
    }
    if (disposed) return disposedSnapshot()

    if (!sessions) {
      // Do not reconcile, mutate storage, or bump refreshedAt when CLI listing fails.
      const snapshot = await buildSnapshot(prevStore)
      if (push && !disposed) postSnapshot(snapshot)
      return snapshot
    }

    const now = Date.now()
    const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, sessions, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
      includeBotDelegatedDeliverables: fullSettings.includeBotDelegatedDeliverables
    })
    if (disposed) return disposedSnapshot()
    // Publish the new session list and timestamp only after its review decisions are durable.
    try {
      await saveStore(nextStore)
    } catch (err) {
      if (disposed) return disposedSnapshot()
      throw err
    }
    if (disposed) return disposedSnapshot()
    pendingQuickReplies.clear()
    liveSessions = sessions
    refreshedAt = now
    lastIncludeDelegated = fullSettings.includeBotDelegatedDeliverables
    lastError = null

    const unverifiedChats = sessions.filter(
      (s) => s.kind === 'chat' && s.turnReviewOwner === 'unverified' && (s.rawState === 'working' || now - s.updatedAt <= 120_000)
    )
    if (!isTestAdapter && !disposed && unverifiedChats.length > 0) {
      const key = unverifiedChats.map((s) => `${s.id}:${s.rawState}:${s.updatedAt}`).sort().join('|')
      if (key !== lastUnverifiedKey) {
        lastUnverifiedKey = key
        unverifiedRetryCount = 0
      }
      if (unverifiedRetryCount < 3 && !unverifiedRetryTimer) {
        unverifiedRetryCount += 1
        unverifiedRetryTimer = setTimeout(() => {
          unverifiedRetryTimer = null
          if (!disposed) enqueueCoalescedRefresh()
        }, 2_500)
      }
    } else {
      lastUnverifiedKey = ''
      unverifiedRetryCount = 0
      if (unverifiedRetryTimer) {
        clearTimeout(unverifiedRetryTimer)
        unverifiedRetryTimer = null
      }
    }

    if (!disposed && fullSettings.notifyOnReviewReady && newlyInReview.length > 0) {
      const visibleNew = newlyInReview.filter((s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces))
      if (visibleNew.length === 1) {
        const one = visibleNew[0]
        void orca.host
          .call('notifications.show', {
            title: `待你审查：${one.title}`,
            body: `工作区「${one.workspace}」已回复，等待你确认。`
          })
          .catch(() => undefined)
      } else if (visibleNew.length > 1) {
        void orca.host
          .call('notifications.show', {
            title: `有 ${visibleNew.length} 条新回复待你审查`,
            body: visibleNew
              .slice(0, 3)
              .map((s) => s.title)
              .join('、')
          })
          .catch(() => undefined)
      }
    }

    if (disposed) return disposedSnapshot()
    const snapshot = await buildSnapshot(nextStore)
    if (disposed) return snapshot
    await updateStatusBar(snapshot.counts)
    if (push && !disposed) postSnapshot(snapshot)
    return snapshot
  }

  function enqueueCoalescedRefresh(): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPending = true
      return
    }
    refreshInFlight = true
    // finally() creates a separate promise; the queue's own catch cannot handle its rejection.
    void serial(async () => {
      if (disposed) return
      await refreshInternal(true)
    })
      .finally(() => {
        refreshInFlight = false
        if (refreshPending && !disposed) {
          refreshPending = false
          enqueueCoalescedRefresh()
        }
      })
      .catch(backgroundFailed)
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!disposed) enqueueCoalescedRefresh()
    }, DEBOUNCE_MS)
  }

  orca.panels.handle('board.get', (input) =>
    serial(async () => {
      if (disposed) return disposedSnapshot()
      if (input?.refresh || refreshedAt === 0) {
        return refreshInternal(false)
      }
      const nextFocus = await readFocusedWorkspace()
      if (disposed) return disposedSnapshot()
      focusedWorkspace = nextFocus
      const store = await loadStore()
      if (disposed) return disposedSnapshot()
      const snapshot = await buildSnapshot(store)
      if (disposed) return snapshot
      await updateStatusBar(snapshot.counts)
      return snapshot
    })
  )

  orca.panels.handle('card.complete', ({ id, reviewVersion, replyVersion }): Promise<ActionResult> =>
    serial(async () => {
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (refreshedAt === 0) await refreshInternal(false)
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false, message: '该对话已关闭或不存在' }
      const currentStore = applyPendingQuickReplies(await loadStore())
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const rec = currentStore.records[id]
      if (session.rawState === 'blocked' || session.rawState === 'waiting') {
        return { ok: false, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
      }
      if (!rec || rec.suppressed || rec.bucket !== 'review' ||
          ((session.activeChildCount ?? 0) > 0 && !rec.pendingDeliverables?.length)) {
        return {
          ok: false,
          message: '该对话状态已更新，请先核对最新状态',
          snapshot: await buildSnapshot(currentStore)
        }
      }
      const before = await buildSnapshot(currentStore)
      const current = before.cards.find(c => c.id === id)
      const expected = reviewVersion ?? current?.reviewVersion
      if (!expected || current?.reviewVersion !== expected || (!reviewVersion && rec.pendingDeliverables?.length) ||
          (replyVersion && current.replyVersion !== replyVersion)) {
        return { ok: false, message: '该对话刚收到新回复，请先查看最新内容后再确认完成', snapshot: before }
      }
      const refreshed = await refreshInternal(false)
      const card = refreshed.cards.find(c => c.id === id && c.bucket === 'review')
      const latestSession = liveSessions.find(s => s.id === id)
      if (disposed || refreshed.error || !latestSession || !card || card.needsDecision || card.reviewVersion !== expected) {
        return { ok: false, message: '待审内容已更新，请核对后再确认', snapshot: refreshed }
      }
      const latestStore = applyPendingQuickReplies(await loadStore())
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const nextStore = markCardDone(latestStore, latestSession, Date.now())
      try {
        await saveStore(nextStore)
      } catch (err) {
        if (disposed) return { ok: false, message: '审查看板已停用' }
        throw err
      }
      pendingQuickReplies.delete(id)
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已确认完成', snapshot }
    })
  )

  orca.panels.handle('card.reopen', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (refreshedAt === 0) await refreshInternal(false)
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false, message: '该对话已关闭或不存在' }
      const currentStore = applyPendingQuickReplies(await loadStore())
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const rec = currentStore.records[id]
      if (session.rawState === 'working' || (session.activeChildCount ?? 0) > 0 || rec?.suppressed) {
        return {
          ok: false,
          message: '该对话仍在运行或不在已完成列表，无法移回待审',
          snapshot: await buildSnapshot(currentStore)
        }
      }
      const nextStore = reopenCardToReview(currentStore, session, Date.now())
      try {
        await saveStore(nextStore)
      } catch (err) {
        if (disposed) return { ok: false, message: '审查看板已停用' }
        throw err
      }
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已移回待我审查', snapshot }
    })
  )

  // Only one navigation may manipulate the window at a time. It never holds the store queue.
  let navigation: Promise<unknown> = Promise.resolve()
  function navigate(fn: () => Promise<ActionResult>): Promise<ActionResult> {
    const run = navigation.then(fn).catch(() => ({ ok: false, message: '打开对话失败，请刷新看板后重试' }))
    navigation = run
    return run
  }

  async function openExactSession(session: LiveSession, childLink = false): Promise<ActionResult> {
    if (session.botName) {
      const res = await cli.focusBotChat(session.botName, session.id)
      return res.ok ? { ok: true } : { ok: false, message: res.error || '未能打开原助手对话' }
    }
    const listed = await orca.host.call('workspace.list')
    const normalizeId = (id: string) => id.trim().replace(/^(?:folder|worktree):/, '')
    const matches = listed.workspaces.filter(w => session.worktreeId
      ? normalizeId(w.id) === normalizeId(session.worktreeId)
      : !listed.truncated && Boolean(session.repo && session.workspace) &&
        w.name === session.workspace && w.project === session.repo)
    if (matches.length !== 1) return { ok: false, message: '无法唯一确认原工作区，请刷新看板' }
    const target = matches[0]
    const matchesId = (id?: string) => Boolean(id && normalizeId(id) === normalizeId(target.id))
    const uniqueName = !listed.truncated && listed.workspaces.filter(w => w.name === target.name).length === 1
    let lastId = '', lastName = ''
    const verifyWorkspace = async () => {
      const ctx = await orca.host.call('workspace.readContext')
      lastId = ctx?.workspaceId?.trim() ?? ''
      lastName = ctx?.displayName ?? ''
      if (ctx) focusedWorkspace = ctx.displayName || null
      if (lastId) return matchesId(lastId)
      return Boolean(ctx && uniqueName && lastName === target.name &&
        (!target.branch || !ctx.branch || ctx.branch === target.branch))
    }
    const opened = await orca.host.call('workspace.open', { workspaceId: target.id })
    let verified = false
    // The host acknowledges an open before the renderer commits its new focused context.
    for (let attempt = 0; opened?.opened && attempt <= 8 && !disposed; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, isTestAdapter ? 1 : 100))
      if (await verifyWorkspace()) { verified = true; break }
    }
    if (!verified) {
      orca.log(`工作区切换未确认 ${JSON.stringify([target.id, lastId, lastName])}`)
      return { ok: false, message: '未能确认已进入原工作区，请重试' }
    }
    if (session.kind === 'terminal') {
      const result = await cli.focusSession(session)
      return { ok: result.ok, ...(typeof result.message === 'string' ? { message: result.message } : {}) }
    }

    const otherTitles: string[] = []
    const otherWorkspaceTitles: string[] = []
    for (const other of liveSessions) {
      if (other.id === session.id || other.kind !== 'chat') continue
      const same = matchesId(other.worktreeId) || (!other.worktreeId && other.workspace === session.workspace)
      const list = same ? otherTitles : otherWorkspaceTitles
      list.push(other.title.trim())
      if (other.activityTitle) list.push(other.activityTitle.trim())
    }
    const candidates = new Set([session.title.trim(), session.activityTitle?.trim()])
    let first = true
    for (const title of candidates) {
      if (!title) continue
      let uniquePreview: string | undefined
      if (otherTitles.includes(title)) {
        if (!childLink) continue
        const excerpt = (s: LiveSession) => s.lastAssistantMessage.trim().replace(/\s+/g, ' ').slice(0, 32)
        const preview = excerpt(session)
        const peers = liveSessions.filter(s => s.id !== session.id &&
          (s.title.trim() === title || s.activityTitle?.trim() === title))
        if (preview.length < 12 || peers.some(s => preview.startsWith(excerpt(s)) || excerpt(s).startsWith(preview))) continue
        uniquePreview = preview
      }
      const result = await cli.focusNativeChatTab(title, {
        ...(uniquePreview ? { uniquePreview } : {}),
        initialDelayMs: first ? 180 : 0, verifyWorkspace, otherTitles, otherWorkspaceTitles
      })
      if (!(await verifyWorkspace())) return { ok: false, message: '当前工作区已变化，请重试' }
      if (result.ok) {
        if (result.via === 'tab' || result.via === 'sidebar') return { ok: true }
        return { ok: false, message: '未能确认已打开目标对话' }
      }
      first = false
    }
    return { ok: false, message: `未能自动定位「${session.title}」，请核对原工作区和同名对话` }
  }

  orca.panels.handle('card.open', ({ id, reviewVersion, parentId }) => navigate(async () => {
    if (parentId !== undefined) {
      // Child links never mark either card viewed. Revalidate the relationship
      // after the click so a completed or reassigned worker cannot be opened by an old row.
      const fresh = await serial(() => refreshInternal(false))
      const parent = fresh.cards.find(c => c.id === parentId && c.bucket === 'working')
      const targets = liveSessions.filter(s => s.id === id)
      if (disposed || fresh.error || !parent?.activeChildren?.some(c => c.id === id) || targets.length !== 1) {
        return { ok: false, message: '子助手状态已变化，请核对最新列表', snapshot: fresh }
      }
      return openExactSession(targets[0], true)
    }
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    const session = liveSessions.find(s => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    const before = await buildSnapshot(applyPendingQuickReplies(await loadStore()))
    const initial = before.cards.find(c => c.id === id && c.bucket === 'review')
    const expected = reviewVersion ?? initial?.reviewVersion
    const opened = await openExactSession(session)
    if (!opened.ok || !initial || !expected || disposed || before.error) return opened
    return serial(async () => {
      if (disposed || lastError) return opened
      const saved = applyPendingQuickReplies(await loadStore())
      if (saved.records[id]?.bucket !== 'review') return { ok: true, snapshot: await buildSnapshot(saved) }
      // A reply can arrive during the window switch, even before the next status event.
      const current = await refreshInternal(false)
      const card = current.cards.find(c => c.id === id && c.bucket === 'review')
      if (disposed || lastError || initial.reviewVersion !== expected || card?.reviewVersion !== expected) {
        return { ok: true, snapshot: current }
      }
      const store = applyPendingQuickReplies(await loadStore())
      if (disposed || lastError || store.records[id]?.bucket !== 'review') return { ok: true, snapshot: current }
      const next = markCardViewed(store, id, expected, Date.now())
      try {
        await saveStore(next)
      } catch (err) {
        if (disposed) return opened
        throw err
      }
      return { ok: true, snapshot: await publish(next) }
    })
  }))

  orca.panels.handle('card.reply', ({ id, text }): Promise<ActionResult> =>
    serial(async () => {
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (refreshedAt === 0) await refreshInternal(false)
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const original = liveSessions.find((s) => s.id === id)
      if (!original) return { ok: false, message: '该对话已关闭或不存在' }
      const store = applyPendingQuickReplies(await loadStore())
      if (disposed) return { ok: false, message: '审查看板已停用' }
      const sent = await cli.sendReply(original, text)
      if (!sent.ok) return { ok: false, message: sent.message || '发送回复失败' }
      if (disposed) return { ok: true, ...(typeof sent.message === 'string' ? { message: sent.message } : {}) }
      const now = Date.now()
      const operationId = sent.requestId || sent.messageId
      // Pass ORIGINAL session, reply text, and exact CLI operationId so ownership is cryptographically bound.
      const nextStore = markCardWorking(store, original, now, text, operationId)
      try {
        await saveStore(nextStore)
        pendingQuickReplies.delete(id)
      } catch (err) {
        if (disposed) return { ok: true, ...(typeof sent.message === 'string' ? { message: sent.message } : {}) }
        pendingQuickReplies.set(id, { original, now, text, operationId })
        backgroundFailed(err)
        lastError = '回复已发送，看板状态保存失败，请勿重复发送。稍后自动重试同步'
        return { ok: true, snapshot: await buildSnapshot(nextStore) }
      }
      liveSessions = liveSessions.map((s) => {
        if (s.id !== id) return s
        const next: LiveSession = {
          ...s, rawState: 'working', updatedAt: now, stateStartedAt: now, prompt: text.trim(),
          turnReviewOwner: 'human', ...(operationId ? { turnOperationId: operationId } : {})
        }
        delete next.promptMailType
        delete next.isAgentLaunchedDelegation
        delete next.delegatedLaunchTargetSessionId
        delete next.delegatedReviewerName
        return next
      })
      const snapshot = await publish(nextStore)
      return { ok: true, ...(typeof sent.message === 'string' ? { message: sent.message } : {}), snapshot }
    })
  )

  const getDetail = async ({ id }: { id: string }) => {
    if (disposed) return { ok: false, text: '', error: '审查看板已停用' }
    const s = liveSessions.find(session => session.id === id)
    if (s) {
      let rec
      try {
        rec = (await loadStore()).records[id]
      } catch (err) {
        if (disposed) return { ok: false, text: '', error: '审查看板已停用' }
        throw err
      }
      if (disposed) return { ok: false, text: '', error: '审查看板已停用' }
      if (rec?.pendingDeliverables?.length) {
        const content = reviewContent(s, rec)
        if (content.useDelivery || content.usePreserved) return { ok: true, text: content.text }
      }
    }
    if (disposed) return { ok: false, text: '', error: '审查看板已停用' }
    const detail = await cli.readLatestReply(id)
    return { ok: detail.ok, text: detail.text ?? '',
      ...(typeof detail.error === 'string' ? { error: detail.error } : {}) }
  }
  orca.panels.handle('card.detail', getDetail)
  orca.panels.handle('card.getDetail', getDetail)

  orca.commands.register('refresh', async () => {
    const snap = await serial(() => refreshInternal(true))
    return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    if (disposed) return
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    if (disposed) return
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => {
        if (disposed) return
        const store = await loadStore()
        if (disposed) return
        await publish(store)
      }).catch(backgroundFailed)
    }
    scheduleRefresh()
  })

  const subSettings = orca.settings.onDidChange(() => {
    if (disposed) return
    void serial(async () => {
      if (disposed) return
      const fullSettings = await readSettings()
      if (disposed) return
      if (lastIncludeDelegated !== null && fullSettings.includeBotDelegatedDeliverables !== lastIncludeDelegated) {
        await refreshInternal(true)
        return
      }
      const store = await loadStore()
      if (disposed) return
      await publish(store)
    }).catch(backgroundFailed)
  })

  if (!isTestAdapter) {
    enqueueCoalescedRefresh()
    pollTimer = setInterval(() => {
      if (!disposed) enqueueCoalescedRefresh()
    }, POLL_INTERVAL_MS)
  }

  let stopPromise: Promise<void> | null = null
  activeStop = () => {
    if (!stopPromise) {
      disposed = true
      refreshPending = false
      if (debounceTimer) clearTimeout(debounceTimer)
      if (unverifiedRetryTimer) clearTimeout(unverifiedRetryTimer)
      if (pollTimer) clearInterval(pollTimer)
      subAgent.dispose()
      subWs.dispose()
      subSettings.dispose()
      stopPromise = (async () => {
        if (priorStop) {
          await priorStop.catch(() => undefined)
        }
        while (inFlightWrites.size > 0) {
          await Promise.all([...inFlightWrites])
        }
      })()
    }
    return stopPromise
  }
}

export function deactivate(): Promise<void> {
  if (activeStop) {
    const stop = activeStop
    activeStop = null
    const p = stop()
    activeStopPromise = p
    void p.finally(() => {
      if (activeStopPromise === p) activeStopPromise = null
    })
    return p
  }
  return activeStopPromise ?? Promise.resolve()
}
