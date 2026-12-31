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
  FocusNotice,
  LiveSession,
  WorkspaceScopeSetting
} from './protocol'
import {
  botChatLabel,
  createOrcaCliAdapter,
  parseScopedSessionId,
  sessionDisplayTitle,
  type OrcaCliAdapter,
  type OrcaCliAdapterOptions,
  type OrcaCliHostBridge
} from './orcaCli'
import { createReviewStore } from './reviewStore'
import { findSessionWorkspaces, workspaceMatchesId } from './workspaceMatch'
import {
  buildCards,
  isRemoteUnverified,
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
/** The panel the status bar item opens; matches `contributes.panels[0].id`. */
const PANEL_ID = 'review-board'
/** Hard ceiling for one foreground local `card.open` action so slow UI snapshots never wedge the panel. */
export const CARD_OPEN_TIMEOUT_MS = 16_000
/** Hard ceiling for one background remote-focus run. */
export const BACKGROUND_FOCUS_TIMEOUT_MS = 45_000

let cardOpenTimeoutOverride: number | null = null
let backgroundFocusTimeoutOverride: number | null = null
let waitActiveBackgroundFocus: (() => Promise<void>) | null = null

export function __setCardOpenTimeoutForTests(ms: number | null): void {
  cardOpenTimeoutOverride = ms
}

export function __setBackgroundFocusTimeoutForTests(ms: number | null): void {
  backgroundFocusTimeoutOverride = ms
}

export function __waitForBackgroundFocusForTests(): Promise<void> {
  return waitActiveBackgroundFocus ? waitActiveBackgroundFocus() : Promise.resolve()
}

function cardOpenTimeoutMs(): number {
  return Math.max(10, cardOpenTimeoutOverride ?? CARD_OPEN_TIMEOUT_MS)
}

function backgroundFocusTimeoutMs(): number {
  return Math.max(10, backgroundFocusTimeoutOverride ?? BACKGROUND_FOCUS_TIMEOUT_MS)
}

async function withDeadline<T>(fn: () => Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      fn(),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), Math.max(1, ms))
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

let injectedAdapter: OrcaCliAdapter | null = null
let injectedAdapterOptions: Partial<OrcaCliAdapterOptions> | null = null
let activeStop: (() => Promise<void>) | null = null
let activeStopPromise: Promise<void> | null = null

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: exercise the real `createOrcaCliAdapter` wired to `worker.ts` using custom options (e.g. fake `runJson`). */
export function __setCliAdapterOptionsForTests(options: Partial<OrcaCliAdapterOptions> | null): void {
  injectedAdapterOptions = options
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  const priorStop = activeStop ? activeStop() : activeStopPromise
  activeStop = null

  let disposed = false
  const inFlightWrites = new Set<Promise<unknown>>()
  const isTestAdapter = injectedAdapter !== null || injectedAdapterOptions !== null
  let remotePushTimer: ReturnType<typeof setTimeout> | null = null
  const hostBridge: OrcaCliHostBridge = {
    async listWorkspaces() {
      const listed = await orca.host.call('workspace.list')
      return { workspaces: listed?.workspaces ?? [], truncated: Boolean(listed?.truncated) }
    },
    async openWorkspace(workspaceId: string) {
      return orca.host.call('workspace.open', { workspaceId })
    },
    async readWorkspaceContext() {
      return orca.host.call('workspace.readContext')
    }
  }
  const cli =
    injectedAdapter ??
    createOrcaCliAdapter({
      ...injectedAdapterOptions,
      log: (message) => {
        if (!disposed) orca.log(message)
      },
      host: hostBridge,
      onRemoteUpdated: () => {
        if (!disposed) scheduleRemotePush()
      }
    })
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
  let lastShowRemoteUnverified: boolean | null = null
  let pendingFocusNotice: FocusNotice | null = null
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
    BoardSettingsView & {
      seedExistingDoneOnFirstRun: boolean
      includeBotDelegatedDeliverables: boolean
      showRemoteUnverified: boolean
    }
  > {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        showRemoteUnverified: all.showRemoteUnverified === true,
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
        showRemoteUnverified: false,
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
        showRemoteUnverified: false,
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

  async function buildSnapshot(store: PersistedReviewStore, focusNotice?: FocusNotice): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    const { cards, workspaces, counts, hiddenRemoteCount } = buildCards(
      store,
      liveSessions,
      fullSettings.hiddenWorkspaces,
      { showRemoteUnverified: fullSettings.showRemoteUnverified }
    )
    return {
      cards,
      workspaces,
      focusedWorkspace: focusedWorkspace ?? null,
      settings: {
        workspaceScope: fullSettings.workspaceScope,
        showCompleted: fullSettings.showCompleted,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        showRemoteUnverified: fullSettings.showRemoteUnverified,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts,
      refreshedAt,
      error: lastError,
      ...(hiddenRemoteCount > 0 ? { hiddenRemoteCount } : {}),
      ...(focusNotice ? { focusNotice } : {})
    }
  }

  function postSnapshot(snapshot: BoardSnapshot): void {
    if (disposed) return
    // Orca drops posts over 256 KiB. A request can return up to 1 MiB without another CLI poll.
    const size = Buffer.byteLength(JSON.stringify(snapshot))
    if (size > 256 * 1024) {
      if (snapshot.focusNotice) pendingFocusNotice = snapshot.focusNotice
      orca.panels.post('board.changed', null)
      return
    }
    orca.panels.post('board.changed', snapshot)
  }

  function notifyNewlyInReview(
    fullSettings: { notifyOnReviewReady: boolean; hiddenWorkspaces: readonly string[] },
    newlyInReview: readonly LiveSession[]
  ): void {
    if (disposed || !fullSettings.notifyOnReviewReady || newlyInReview.length === 0) return
    const visibleNew = newlyInReview.filter((s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces))
    if (visibleNew.length === 1) {
      const one = visibleNew[0]
      void orca.host
        .call('notifications.show', {
          title: `待你审查：${sessionDisplayTitle(one)}`,
          body: `工作区「${one.workspace}」已回复，等待你确认。`
        })
        .catch(() => undefined)
    } else if (visibleNew.length > 1) {
      void orca.host
        .call('notifications.show', {
          title: `有 ${visibleNew.length} 条新回复待你审查`,
          body: visibleNew
            .slice(0, 3)
            .map((s) => sessionDisplayTitle(s))
            .join('、')
        })
        .catch(() => undefined)
    }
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
      includeBotDelegatedDeliverables: fullSettings.includeBotDelegatedDeliverables,
      showRemoteUnverified: fullSettings.showRemoteUnverified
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
    lastShowRemoteUnverified = fullSettings.showRemoteUnverified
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

    notifyNewlyInReview(fullSettings, newlyInReview)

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

  function cachedRemoteSessionsFromAdapter(): LiveSession[] | null {
    const cache = cli.getCachedSessions?.()
    if (!cache) return null
    const out: LiveSession[] = []
    const seen = new Set<string>()
    for (const name of cache.remoteEnvNames) {
      const snap = cache.remotes[name]
      if (!snap) continue
      for (const s of snap.sessions) {
        if (seen.has(s.id)) continue
        seen.add(s.id)
        out.push(s)
      }
    }
    for (const [name, snap] of Object.entries(cache.remotes)) {
      if (cache.remoteEnvNames.includes(name)) continue
      for (const s of snap.sessions) {
        if (seen.has(s.id)) continue
        seen.add(s.id)
        out.push(s)
      }
    }
    return out
  }

  function scheduleRemotePush(): void {
    if (disposed) return
    if (remotePushTimer) clearTimeout(remotePushTimer)
    remotePushTimer = setTimeout(() => {
      remotePushTimer = null
      if (disposed) return
      void serial(async () => {
        if (disposed) return
        const remotes = cachedRemoteSessionsFromAdapter()
        if (!remotes) return
        const fullSettings = await readSettings()
        if (disposed) return
        // Preserve current local liveSessions (including any optimistic quick-reply updates).
        const merged = [...liveSessions.filter((s) => !isRemoteUnverified(s)), ...remotes]
        const prevStore = applyPendingQuickReplies(await loadStore())
        if (disposed) return
        const now = Date.now()
        const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, merged, {
          now,
          seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
          includeBotDelegatedDeliverables: fullSettings.includeBotDelegatedDeliverables,
          showRemoteUnverified: fullSettings.showRemoteUnverified
        })
        if (disposed) return
        await saveStore(nextStore)
        if (disposed) return
        liveSessions = merged
        refreshedAt = now
        lastShowRemoteUnverified = fullSettings.showRemoteUnverified
        notifyNewlyInReview(fullSettings, newlyInReview)
        await publish(nextStore)
      }).catch(backgroundFailed)
    }, 150)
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
      const carriedNotice = pendingFocusNotice ?? undefined
      pendingFocusNotice = null
      const snapshot = await buildSnapshot(store, carriedNotice)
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
      const fullSettings = await readSettings()
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (isRemoteUnverified(session) && !fullSettings.showRemoteUnverified) {
        return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
      }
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
      const fullSettings = await readSettings()
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (isRemoteUnverified(session) && !fullSettings.showRemoteUnverified) {
        return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
      }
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

  // Shared monotonic navigation token: every new card.open (local or remote), timeout, or deactivate
  // invalidates prior in-flight navigation/focus runs so stale attempts can never hijack the window.
  let navSeq = 0
  let activeFocusPromise: Promise<void> = Promise.resolve()

  function startBackgroundFocus(session: LiveSession, runSeq = ++navSeq): void {
    let timedOut = false
    const isCancelled = () => disposed || timedOut || runSeq !== navSeq
    const env = session.host ?? parseScopedSessionId(session.id).environment ?? ''
    const title = sessionDisplayTitle(session)
    const peersSnapshot = [...liveSessions]
    const run = (async () => {
      let notice: FocusNotice
      try {
        const res = await withDeadline(
          () => cli.focusSession(session, { isCancelled, peerSessions: peersSnapshot }),
          backgroundFocusTimeoutMs(),
          () => {
            timedOut = true
            return {
              ok: true,
              message: `已打开 ${env} 的工作区「${session.workspace}」，但切换会话标签超时，请手动点击「${title}」标签`
            }
          }
        )
        if (disposed || runSeq !== navSeq) return
        if (res.ok) {
          const text = res.message || `已切到 ${env} 的会话「${title}」`
          notice = { at: Date.now(), tone: /超时|手动点击/.test(text) ? 'warning' : 'success', text }
        } else {
          const text = res.message || `切换 ${env} 的会话失败`
          notice = { at: Date.now(), tone: 'warning', text }
        }
      } catch (err) {
        if (disposed || runSeq !== navSeq) return
        const text = `切换 ${env} 的会话失败：${err instanceof Error ? err.message : '未知错误'}`
        notice = { at: Date.now(), tone: 'warning', text }
      }
      if (disposed || runSeq !== navSeq) return
      try {
        const store = await loadStore()
        if (disposed || runSeq !== navSeq) return
        const snapshot = await buildSnapshot(store, notice)
        if (disposed || runSeq !== navSeq) return
        postSnapshot(snapshot)
      } catch (err) {
        if (!disposed) orca.log(`remote focus notice post failed: ${err instanceof Error ? err.message : '未知错误'}`)
      }
    })()
    activeFocusPromise = run
    waitActiveBackgroundFocus = () => activeFocusPromise
  }

  async function openExactSession(
    session: LiveSession,
    childLink = false,
    isCancelled: () => boolean = () => disposed
  ): Promise<ActionResult> {
    if (isCancelled()) return { ok: false, message: '已取消打开对话' }
    if (session.botName) {
      const res = await cli.focusBotChat(session.botName, session.id)
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      return res.ok && res.focused !== false
        ? { ok: true }
        : { ok: false, message: res.error || '未能打开原助手对话' }
    }
    const idKind = (id: string) =>
      /^(identity|folder|worktree):/.exec(id.trim())?.[1] ?? (id.includes('::') ? 'path' : id ? 'other' : 'none')
    const listed = await orca.host.call('workspace.list')
    if (isCancelled()) return { ok: false, message: '已取消打开对话' }
    const matches = findSessionWorkspaces(listed.workspaces, listed.truncated, session)
    const target = matches[0]
    const differentHost = (hostId?: string) => Boolean(target?.hostId && hostId && target.hostId !== hostId)
    const refusal = matches.length !== 1 ? '命中数不为 1'
      : differentHost(session.hostId) ? '主机不符'
      // `workspace.open` takes only an id, so duplicate raw ids in workspace.list are always ambiguous.
      : listed.workspaces.filter((w) => w.id === target.id).length > 1 ? '列表 id 重复'
      : ''
    if (refusal) {
      // Counts and id kinds only: ids can contain paths.
      const rowKinds = [...new Set(listed.workspaces.map((w) => idKind(w.id)))].join(',')
      orca.log(
        `工作区匹配失败（${refusal}）：命中 ${matches.length}/${listed.workspaces.length}，截断 ${listed.truncated}，会话 id ${idKind(session.worktreeId)}，列表 id ${rowKinds}`
      )
      return { ok: false, message: '无法唯一确认原工作区，请刷新看板' }
    }
    const uniqueName = !listed.truncated && listed.workspaces.filter(w => w.name === target.name).length === 1
    let lastId = '', lastName = ''
    const verifyWorkspace = async () => {
      if (isCancelled()) return false
      const ctx = await orca.host.call('workspace.readContext')
      if (isCancelled()) return false
      lastId = ctx?.workspaceId?.trim() ?? ''
      lastName = ctx?.displayName ?? ''
      if (ctx) focusedWorkspace = ctx.displayName || null
      if (lastId) {
        if (lastId === target.id.trim()) return true
        // A path id shared by two hosts does not prove which one is focused.
        const focused = findSessionWorkspaces(listed.workspaces, listed.truncated, { worktreeId: lastId })
        return focused.length === 1 && focused[0] === target
      }
      return Boolean(ctx && uniqueName && lastName === target.name &&
        (!target.branch || !ctx.branch || ctx.branch === target.branch))
    }
    if (isCancelled()) return { ok: false, message: '已取消打开对话' }
    const opened = await orca.host.call('workspace.open', { workspaceId: target.id })
    if (isCancelled()) return { ok: false, message: '已取消打开对话' }
    let verified = false
    // The host acknowledges an open before the renderer commits its new focused context.
    for (let attempt = 0; opened?.opened && attempt <= 8 && !isCancelled(); attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, isTestAdapter ? 1 : 100))
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      if (await verifyWorkspace()) { verified = true; break }
    }
    if (isCancelled()) return { ok: false, message: '已取消打开对话' }
    if (!verified) {
      // Kinds and match boolean only: never log workspace ids, paths, or display names.
      orca.log(
        `工作区切换未确认：目标 id ${idKind(target.id)}，当前 id ${lastId ? idKind(lastId) : 'none'}，名称一致 ${lastName === target.name}`
      )
      return { ok: false, message: '未能确认已进入原工作区，请重试' }
    }
    if (session.kind === 'terminal') {
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      const result = await cli.focusSession(session, { isCancelled })
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      return { ok: result.ok, ...(typeof result.message === 'string' ? { message: result.message } : {}) }
    }

    const otherTitles: string[] = []
    const otherWorkspaceTitles: string[] = []
    for (const other of liveSessions) {
      if (other.id === session.id || other.kind !== 'chat') continue
      const same = (workspaceMatchesId(target, other.worktreeId) && !differentHost(other.hostId)) ||
        (!other.worktreeId && other.workspace === session.workspace)
      const list = same ? otherTitles : otherWorkspaceTitles
      const otherChatLabel = botChatLabel(other.chatTitle)
      if (otherChatLabel) list.push(otherChatLabel)
      list.push(other.title.trim())
      if (other.activityTitle) list.push(other.activityTitle.trim())
    }
    const candidates = new Set([botChatLabel(session.chatTitle), session.title.trim(), session.activityTitle?.trim()])
    let first = true
    for (const title of candidates) {
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      if (!title) continue
      let uniquePreview: string | undefined
      if (otherTitles.includes(title)) {
        if (!childLink) continue
        const excerpt = (s: LiveSession) => s.lastAssistantMessage.trim().replace(/\s+/g, ' ').slice(0, 32)
        const preview = excerpt(session)
        const peers = liveSessions.filter(s => s.id !== session.id &&
          (botChatLabel(s.chatTitle) === title || s.title.trim() === title || s.activityTitle?.trim() === title))
        if (preview.length < 12 || peers.some(s => preview.startsWith(excerpt(s)) || excerpt(s).startsWith(preview))) continue
        uniquePreview = preview
      }
      const result = await cli.focusNativeChatTab(title, {
        ...(uniquePreview ? { uniquePreview } : {}),
        initialDelayMs: first ? 180 : 0,
        timeoutMs: 8500,
        isCancelled,
        verifyWorkspace,
        otherTitles,
        otherWorkspaceTitles
      })
      if (isCancelled()) return { ok: false, message: '已取消打开对话' }
      if (!(await verifyWorkspace())) return { ok: false, message: isCancelled() ? '已取消打开对话' : '当前工作区已变化，请重试' }
      if (result.ok) {
        if (result.via === 'tab' || result.via === 'sidebar') return { ok: true }
        return { ok: false, message: '未能确认已打开目标对话' }
      }
      first = false
    }
    return { ok: false, message: `未能自动定位「${sessionDisplayTitle(session)}」，请核对原工作区和同名对话` }
  }

  function openExactWithDeadline(session: LiveSession, childLink = false, runSeq = ++navSeq): Promise<ActionResult> {
    let timedOut = false
    const isCancelled = () => disposed || timedOut || runSeq !== navSeq
    return withDeadline(
      () => openExactSession(session, childLink, isCancelled),
      cardOpenTimeoutMs(),
      () => {
        timedOut = true
        return { ok: false, message: `打开原对话超时，请重试或手动查看「${sessionDisplayTitle(session)}」` }
      }
    )
  }

  orca.panels.handle('card.open', ({ id, reviewVersion, parentId }) => navigate(async () => {
    if (disposed) return { ok: false, message: '审查看板已停用' }
    if (parentId !== undefined) {
      // Refuse hidden remote child/parent links before refreshing so zero CLI calls or storage writes occur.
      const cachedTarget = liveSessions.find(s => s.id === id)
      const cachedParent = liveSessions.find(s => s.id === parentId)
      const remoteLink =
        (cachedTarget ? isRemoteUnverified(cachedTarget) : Boolean(parseScopedSessionId(id).environment)) ||
        (cachedParent ? isRemoteUnverified(cachedParent) : Boolean(parseScopedSessionId(parentId).environment))
      if (remoteLink) {
        const preSettings = await readSettings()
        if (disposed) return { ok: false, message: '审查看板已停用' }
        if (!preSettings.showRemoteUnverified) {
          return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
        }
      }
      // Child links never mark either card viewed. Revalidate the relationship
      // after the click so a completed or reassigned worker cannot be opened by an old row.
      const fresh = await serial(() => refreshInternal(false))
      const parent = fresh.cards.find(c => c.id === parentId && c.bucket === 'working')
      const targets = liveSessions.filter(s => s.id === id)
      if (disposed || fresh.error || !parent?.activeChildren?.some(c => c.id === id) || targets.length !== 1) {
        return { ok: false, message: '子助手状态已变化，请核对最新列表', snapshot: fresh }
      }
      const target = targets[0]
      const fullSettings = await readSettings()
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (isRemoteUnverified(target) && !fullSettings.showRemoteUnverified) {
        return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
      }
      const openSeq = ++navSeq
      const remoteEnv = target.host ?? parseScopedSessionId(target.id).environment
      if (remoteEnv) {
        startBackgroundFocus(target, openSeq)
        return { ok: true, message: `正在切换 ${remoteEnv} 的会话「${sessionDisplayTitle(target)}」…` }
      }
      return openExactWithDeadline(target, true, openSeq)
    }
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    if (disposed) return { ok: false, message: '审查看板已停用' }
    const session = liveSessions.find(s => s.id === id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    const fullSettings = await readSettings()
    if (disposed) return { ok: false, message: '审查看板已停用' }
    if (isRemoteUnverified(session) && !fullSettings.showRemoteUnverified) {
      return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
    }
    const openSeq = ++navSeq
    const remoteEnv = session.host ?? parseScopedSessionId(session.id).environment
    if (remoteEnv) {
      // Remote paired-environment sessions run focus in the background without prematurely marking viewed.
      startBackgroundFocus(session, openSeq)
      return { ok: true, message: `正在切换 ${remoteEnv} 的会话「${sessionDisplayTitle(session)}」…` }
    }
    const before = await buildSnapshot(applyPendingQuickReplies(await loadStore()))
    const initial = before.cards.find(c => c.id === id && c.bucket === 'review')
    const expected = reviewVersion ?? initial?.reviewVersion
    const opened = await openExactWithDeadline(session, false, openSeq)
    if (!opened.ok || !initial || !expected || disposed || openSeq !== navSeq || before.error) return opened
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
      const fullSettings = await readSettings()
      if (disposed) return { ok: false, message: '审查看板已停用' }
      if (isRemoteUnverified(original) && !fullSettings.showRemoteUnverified) {
        return { ok: false, message: '远程未验证会话当前处于隐藏状态' }
      }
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
        const remote = isRemoteUnverified(s)
        const next: LiveSession = {
          ...s,
          rawState: 'working',
          updatedAt: now,
          stateStartedAt: now,
          prompt: text.trim(),
          ...(remote ? {} : { turnReviewOwner: 'human' as const }),
          ...(operationId ? { turnOperationId: operationId } : {})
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
    const remoteTarget = s ? isRemoteUnverified(s) : Boolean(parseScopedSessionId(id).environment)
    if (remoteTarget) {
      const fullSettings = await readSettings()
      if (disposed) return { ok: false, text: '', error: '审查看板已停用' }
      if (!fullSettings.showRemoteUnverified) {
        return { ok: false, text: '', error: '远程未验证会话当前处于隐藏状态' }
      }
    }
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

  // Status bar click: show the board itself. When the CLI cannot (no workspace open, a full-page view),
  // fall back to toggling the right sidebar, which is what the button did before.
  let openBoardInFlight: Promise<void> | null = null
  const cmdOpenBoard = orca.commands.register('open-board', async () => {
    if (disposed) return
    if (openBoardInFlight) return openBoardInFlight
    const run = (async () => {
      let opened: { ok: boolean; error?: string }
      try {
        opened = await cli.openOwnPanel(PANEL_ID)
      } catch (err) {
        opened = { ok: false, error: err instanceof Error ? err.message : '未知错误' }
      }
      if (disposed || opened.ok) return
      orca.log(`打开看板失败，改为开关右侧栏：${opened.error || '未知原因'}`)
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
    })()
    openBoardInFlight = run
    try {
      await run
    } finally {
      if (openBoardInFlight === run) openBoardInFlight = null
    }
  })

  const cmdRefresh = orca.commands.register('refresh', async () => {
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
      if (lastShowRemoteUnverified !== null && fullSettings.showRemoteUnverified !== lastShowRemoteUnverified) {
        const prevStore = applyPendingQuickReplies(await loadStore())
        if (disposed) return
        const { store: nextStore } = reconcileSessions(prevStore, liveSessions, {
          now: Date.now(),
          seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
          includeBotDelegatedDeliverables: fullSettings.includeBotDelegatedDeliverables,
          showRemoteUnverified: fullSettings.showRemoteUnverified
        })
        if (disposed) return
        await saveStore(nextStore)
        if (disposed) return
        lastShowRemoteUnverified = fullSettings.showRemoteUnverified
        await publish(nextStore)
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
      navSeq += 1
      refreshPending = false
      if (debounceTimer) clearTimeout(debounceTimer)
      if (remotePushTimer) clearTimeout(remotePushTimer)
      if (unverifiedRetryTimer) clearTimeout(unverifiedRetryTimer)
      if (pollTimer) clearInterval(pollTimer)
      cli.dispose?.()
      subAgent.dispose()
      subWs.dispose()
      subSettings.dispose()
      cmdOpenBoard.dispose()
      cmdRefresh.dispose()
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
