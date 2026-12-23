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
  ReviewCard,
  WorkspaceScopeSetting
} from './protocol'
import {
  buildChatFocusCandidates,
  createOrcaCliAdapter,
  pickWorkspaceIdForSession,
  sessionDisplayTitle,
  type OrcaCliAdapter,
  type OrcaCliHostBridge
} from './orcaCli'
import { cleanupUiaFocusScript } from './uiaFocus'
import {
  buildCards,
  isWorkspaceHidden,
  markCardDone,
  markCardWorking,
  normalizeStore,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  type PersistedReviewStore
} from './state'

const STORE_KEY = 'review-store-v1'
const POLL_INTERVAL_MS = 15_000
const DEBOUNCE_MS = 400
/** Hard ceiling for one foreground `card.open` action; remote focus continues in the background. */
export const CARD_OPEN_TIMEOUT_MS = 16_000
/** Hard ceiling for a background remote-focus run; generous enough for slow snapshots and clicks. */
export const BACKGROUND_FOCUS_TIMEOUT_MS = 65_000
let cardOpenTimeoutOverride: number | null = null
let backgroundFocusTimeoutOverride: number | null = null

/** Test hook: shorten the card.open deadline so timeout behavior is testable without waiting 16s. */
export function __setCardOpenTimeoutForTests(ms: number | null): void {
  cardOpenTimeoutOverride = ms
}

/** Test hook: shorten the background remote-focus deadline so fallback notices are testable. */
export function __setBackgroundFocusTimeoutForTests(ms: number | null): void {
  backgroundFocusTimeoutOverride = ms
}

function cardOpenTimeoutMs(): number {
  return Math.max(10, cardOpenTimeoutOverride ?? CARD_OPEN_TIMEOUT_MS)
}

function backgroundFocusTimeoutMs(): number {
  return Math.max(10, backgroundFocusTimeoutOverride ?? BACKGROUND_FOCUS_TIMEOUT_MS)
}

/** Resolves with `fn()` or with `fallback()` if it takes longer than `ms`; errors from `fn()` still reject. */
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
let activeStop: (() => void) | null = null
let waitActiveBackgroundFocus: (() => Promise<void>) | null = null

/** Test/check hook: inject a mock Orca CLI adapter so tests and `plugin check` never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: resolves once the worker's latest background remote-focus run has settled. */
export function __waitForBackgroundFocusForTests(): Promise<void> {
  return waitActiveBackgroundFocus ? waitActiveBackgroundFocus() : Promise.resolve()
}

export default function activate(orca: OrcaWorkerApi): void {
  // Defensive cleanup in case Orca re-activates without calling deactivate().
  activeStop?.()
  activeStop = null

  const isTestAdapter = injectedAdapter !== null
  const hostBridge: OrcaCliHostBridge = {
    async listWorkspaces() {
      const listed = await orca.host.call('workspace.list')
      return listed?.workspaces ?? []
    },
    async openWorkspace(workspaceId: string) {
      await orca.host.call('workspace.open', { workspaceId })
    }
  }
  const cli =
    injectedAdapter ??
    createOrcaCliAdapter({
      log: (message) => orca.log(message),
      host: hostBridge,
      onRemoteUpdated: () => {
        if (disposed || isTestAdapter) return
        // Background remote host refresh finished with new data: rebuild and push a snapshot without
        // waiting on (or blocking) the serial queue for slow hosts.
        scheduleRemotePush()
      }
    })

  let liveSessions: LiveSession[] = []
  let focusedWorkspace: string | null = null
  let lastError: string | null = null
  let refreshedAt = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let refreshInFlight = false
  let refreshPending = false
  let disposed = false

  // Serialize all read-modify-write mutations to storage.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function readSettings(): Promise<BoardSettingsView & { seedExistingDoneOnFirstRun: boolean }> {
    try {
      const all = await orca.settings.get()
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      return {
        workspaceScope: scope,
        showCompleted: all.showCompleted === true,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        // Fail-closed default: remote-unverified sessions stay hidden unless explicitly opted in.
        showRemoteUnverified: all.showRemoteUnverified === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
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
        hiddenWorkspaces: []
      }
    }
  }

  async function loadStore(): Promise<PersistedReviewStore> {
    return normalizeStore(await orca.storage.get(STORE_KEY))
  }

  async function readFocusedWorkspace(): Promise<string | null> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      return ctx?.displayName || null
    } catch {
      return null
    }
  }

  async function updateStatusBar(counts: { review: number; working: number }): Promise<void> {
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

  async function buildSnapshot(
    store: PersistedReviewStore,
    focusNotice?: FocusNotice,
    fullSettingsOverride?: BoardSettingsView & { seedExistingDoneOnFirstRun: boolean }
  ): Promise<BoardSnapshot> {
    const fullSettings = fullSettingsOverride ?? (await readSettings())
    const { cards, workspaces, counts, hiddenRemoteCount } = buildCards(
      store,
      liveSessions,
      fullSettings.hiddenWorkspaces,
      { showRemoteUnverified: fullSettings.showRemoteUnverified }
    )
    return {
      cards,
      workspaces,
      focusedWorkspace,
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

  /** Orca drops panel posts over 256 KiB; trim oversized snapshots instead of losing the update silently. */
  const MAX_PANEL_POST_BYTES = 256 * 1024

  function byteLengthOf(text: string): number {
    return Buffer.byteLength(text)
  }

  /** Trims reply previews and then cards so a pushed snapshot stays under Orca's 256 KiB text cap. */
  function fitSnapshotForPost(snapshot: BoardSnapshot): BoardSnapshot {
    if (byteLengthOf(JSON.stringify(snapshot)) <= MAX_PANEL_POST_BYTES) return snapshot
    const trimCards = (cards: ReviewCard[], previewLimit: number, maxCards: number): ReviewCard[] => {
      const kept = cards.slice(0, maxCards)
      return kept.map((card) => ({
        ...card,
        replyPreview:
          card.replyPreview.length > previewLimit ? `${card.replyPreview.slice(0, previewLimit)}…` : card.replyPreview
      }))
    }
    let notice = '快照内容过大，已裁剪回复摘要与部分卡片；请在面板中刷新或点「看全文」查看完整内容。'
    let next: BoardSnapshot = { ...snapshot, cards: trimCards(snapshot.cards, 400, snapshot.cards.length), truncatedNotice: notice }
    if (byteLengthOf(JSON.stringify(next)) <= MAX_PANEL_POST_BYTES) return next
    // Keep the most important cards (review first, then working, then done) and shrink previews further.
    const ordered = [...snapshot.cards].sort((a, b) => {
      const rank = (c: ReviewCard): number => (c.bucket === 'review' ? 0 : c.bucket === 'working' ? 1 : 2)
      return rank(a) - rank(b)
    })
    for (const maxCards of [Math.min(60, ordered.length), 30, 12, 4]) {
      for (const previewLimit of [160, 60, 0]) {
        next = {
          ...snapshot,
          cards: trimCards(ordered, previewLimit, maxCards),
          truncatedNotice: `快照内容过大，仅保留前 ${Math.min(maxCards, ordered.length)} 张卡片（已裁剪回复摘要）。`
        }
        if (byteLengthOf(JSON.stringify(next)) <= MAX_PANEL_POST_BYTES) return next
      }
    }
    notice = '快照内容过大，已省略卡片列表；请在面板中刷新查看。'
    const minimal: BoardSnapshot = { ...snapshot, cards: [], truncatedNotice: notice }
    return minimal
  }

  /** All `board.changed` pushes go through here so no snapshot is silently dropped by Orca's size limit. */
  function postSnapshot(snapshot: BoardSnapshot): void {
    if (disposed) return
    orca.panels.post('board.changed', fitSnapshotForPost(snapshot))
  }

  async function publish(store: PersistedReviewStore): Promise<BoardSnapshot> {
    const snapshot = await buildSnapshot(store)
    await updateStatusBar(snapshot.counts)
    postSnapshot(snapshot)
    return snapshot
  }

  async function refreshInternal(push = true): Promise<BoardSnapshot> {
    const fullSettings = await readSettings()
    focusedWorkspace = await readFocusedWorkspace()
    let fetchFailed = false
    try {
      liveSessions = await cli.listSessions()
      lastError = null
    } catch (err) {
      fetchFailed = true
      lastError = (err as Error).message || '读取 Orca 会话列表失败'
      orca.log(`listSessions failed: ${lastError}`)
    }

    const prevStore = await loadStore()
    if (fetchFailed) {
      // Do not reconcile, mutate storage, or bump refreshedAt when CLI listing fails.
      const snapshot = await buildSnapshot(prevStore, undefined, fullSettings)
      if (push) postSnapshot(snapshot)
      return snapshot
    }

    const now = Date.now()
    const { store: nextStore, newlyInReview } = reconcileSessions(prevStore, liveSessions, {
      now,
      seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
      showRemoteUnverified: fullSettings.showRemoteUnverified
    })
    refreshedAt = now
    await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)

    if (fullSettings.notifyOnReviewReady && newlyInReview.length > 0) {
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

    const snapshot = await buildSnapshot(nextStore, undefined, fullSettings)
    await updateStatusBar(snapshot.counts)
    if (push) postSnapshot(snapshot)
    return snapshot
  }

  /** Re-push a fresh snapshot after a background remote-host cache update (debounced, no serial queue hold). */
  let remotePushTimer: ReturnType<typeof setTimeout> | null = null

  /** Reads local + last cached remote sessions from the adapter cache when available (no extra CLI spawn). */
  function cachedSessionsSnapshot(): LiveSession[] | null {
    const cache = cli.getCachedSessions?.()
    if (!cache) return null
    const out: LiveSession[] = [...cache.local]
    for (const name of cache.remoteEnvNames) {
      const snap = cache.remotes[name]
      if (snap) out.push(...snap.sessions)
    }
    for (const [name, snap] of Object.entries(cache.remotes)) {
      if (!cache.remoteEnvNames.includes(name)) out.push(...snap.sessions)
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
        const cached = cachedSessionsSnapshot()
        if (!cached) return
        liveSessions = cached
        const prevStore = await loadStore()
        const fullSettings = await readSettings()
        const now = Date.now()
        const { store: nextStore } = reconcileSessions(prevStore, liveSessions, {
          now,
          seedExistingDoneOnFirstRun: fullSettings.seedExistingDoneOnFirstRun,
          showRemoteUnverified: fullSettings.showRemoteUnverified
        })
        refreshedAt = now
        await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
        const snapshot = await buildSnapshot(nextStore, undefined, fullSettings)
        await updateStatusBar(snapshot.counts)
        postSnapshot(snapshot)
      }).catch((err) => {
        orca.log(`remote snapshot push failed: ${(err as Error).message}`)
      })
    }, 150)
  }

  function enqueueCoalescedRefresh(): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPending = true
      return
    }
    refreshInFlight = true
    void serial(() => refreshInternal(true)).finally(() => {
      refreshInFlight = false
      if (refreshPending && !disposed) {
        refreshPending = false
        enqueueCoalescedRefresh()
      }
    })
  }

  function scheduleRefresh(): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh()
    }, DEBOUNCE_MS)
  }

  orca.panels.handle('board.get', (input) =>
    serial(async () => {
      if (input?.refresh || refreshedAt === 0) {
        return refreshInternal(false)
      }
      focusedWorkspace = await readFocusedWorkspace()
      const store = await loadStore()
      const snapshot = await buildSnapshot(store)
      await updateStatusBar(snapshot.counts)
      return snapshot
    })
  )

  orca.panels.handle('card.complete', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false, message: '该对话已关闭或不存在' }
      if (session.rawState === 'blocked' || session.rawState === 'waiting') {
        return { ok: false, message: '该对话正在等你拍板处理，请先点「去查看」回复或放行' }
      }
      const nextStore = markCardDone(await loadStore(), session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已确认完成', snapshot }
    })
  )

  orca.panels.handle('card.reopen', ({ id }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const session = liveSessions.find((s) => s.id === id)
      if (!session) return { ok: false, message: '该对话已关闭或不存在' }
      const nextStore = reopenCardToReview(await loadStore(), session, Date.now())
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      return { ok: true, message: '已移回待我审查', snapshot }
    })
  )

  // Keep `card.open` outside `serial()` so slow UI tab focus never blocks complete/reply/refresh actions.
  orca.panels.handle('card.open', async (input): Promise<ActionResult> => {
    if (refreshedAt === 0) await serial(() => refreshInternal(false))
    const session = liveSessions.find((s) => s.id === input.id)
    if (!session) return { ok: false, message: '该对话已关闭或不存在' }
    // Remote paired-environment sessions can take 10-40s to focus (accessibility snapshot + click),
    // so return immediately and let the focus run in the background; the outcome is logged and pushed
    // once via `board.changed` (focusNotice) instead of blocking the panel.
    if (session.host) {
      startBackgroundFocus(session)
      return { ok: true, message: `正在切换 ${session.host} 的会话「${sessionDisplayTitle(session)}」…` }
    }
    const fallback = (): ActionResult => {
      const title = sessionDisplayTitle(session)
      return { ok: true, message: `已打开工作区「${session.workspace}」，但切换标签耗时较长，请手动点击「${title}」` }
    }
    return withDeadline(() => openCard(session), cardOpenTimeoutMs(), fallback)
  })

  // Only the newest background focus run may report; a newer click cancels the old notice/logging.
  let focusRunSeq = 0
  let activeFocusPromise: Promise<void> = Promise.resolve()

  function startBackgroundFocus(session: LiveSession): void {
    const runSeq = ++focusRunSeq
    const env = session.host || ''
    const title = sessionDisplayTitle(session)
    orca.log(`remote focus scheduled (${env}/${title})`)
    const run = (async () => {
      const started = Date.now()
      let notice: FocusNotice
      try {
        const res = await withDeadline(
          () => cli.focusSession(session),
          backgroundFocusTimeoutMs(),
          () => ({ ok: true, message: `已打开 ${env} 的工作区「${session.workspace}」，但切换会话标签超时，请手动点击「${title}」标签` })
        )
        const elapsed = Date.now() - started
        if (runSeq !== focusRunSeq) return
        if (res.ok) {
          const text = res.message || `已切到 ${env} 的会话「${title}」`
          orca.log(`remote focus done (${env}/${title}) (${elapsed}ms): ${text}`)
          notice = { at: Date.now(), tone: /超时|手动点击/.test(text) ? 'warning' : 'success', text }
        } else {
          const text = res.message || `切换 ${env} 的会话失败`
          orca.log(`remote focus failed (${env}/${title}) (${elapsed}ms): ${text}`)
          notice = { at: Date.now(), tone: 'warning', text }
        }
      } catch (err) {
        if (runSeq !== focusRunSeq) return
        const text = `切换 ${env} 的会话失败：${(err as Error).message}`
        orca.log(`remote focus error (${env}/${title}): ${(err as Error).message}`)
        notice = { at: Date.now(), tone: 'warning', text }
      }
      try {
        const snapshot = await buildSnapshot(await loadStore(), notice)
        postSnapshot(snapshot)
      } catch (err) {
        orca.log(`remote focus notice post failed: ${(err as Error).message}`)
      }
    })()
    activeFocusPromise = run
    waitActiveBackgroundFocus = () => activeFocusPromise
  }

  async function openCard(session: LiveSession): Promise<ActionResult> {
    // Never auto-complete on open: card stays in Review until user replies or confirms done.
    if (session.botName) {
      const botFocused = await cli.focusBotChat(session.botName, session.id, session.host)
      if (botFocused.ok && botFocused.focused !== false) {
        return { ok: true }
      }
      orca.log(
        `focusBotChat fallback (${session.botName}/${session.id}): ${
          botFocused.ok ? 'opened but not focused' : botFocused.error || 'failed'
        }`
      )
    }
    if (session.kind === 'terminal') {
      const focused = await cli.focusSession(session)
      if (focused.ok) return focused
    }
    let openedWorkspace = false
    try {
      const targetId = pickWorkspaceIdForSession(session, await hostBridge.listWorkspaces())
      if (targetId) {
        await hostBridge.openWorkspace(targetId)
        openedWorkspace = true
      }
    } catch (err) {
      orca.log(`workspace.open failed: ${(err as Error).message}`)
    }

    if (session.kind === 'chat') {
      const candidateTitles = buildChatFocusCandidates(session)
      // Only try the single most likely tab (real chat title, or 主聊天 for Home); fail fast within the
      // card.open deadline instead of looping over every fallback title.
      const candidate = candidateTitles[0]
      if (candidate) {
        const tabFocus = await withDeadline(
          () =>
            cli.focusNativeChatTab(candidate, {
              ...(openedWorkspace ? { initialDelayMs: 180 } : {})
            }),
          8500,
          () => ({ ok: false, timedOut: true, error: '切换会话标签超时' })
        )
        if (tabFocus.ok) {
          return { ok: true }
        }
        orca.log(`focusNativeChatTab failed (${candidate}): ${tabFocus.error || 'not found'}`)
      }
    }

    if (openedWorkspace) {
      return {
        ok: true,
        message: `已切到工作区「${session.workspace}」，点击「${sessionDisplayTitle(session)}」即可继续`
      }
    }
    return cli.focusSession(session)
  }

  orca.panels.handle('card.reply', ({ id, text }): Promise<ActionResult> =>
    serial(async () => {
      if (refreshedAt === 0) await refreshInternal(false)
      const original = liveSessions.find((s) => s.id === id)
      if (!original) return { ok: false, message: '该对话已关闭或不存在' }
      const sent = await cli.sendReply(original, text)
      if (!sent.ok) return sent
      const now = Date.now()
      // Pass ORIGINAL session to markCardWorking so pre-reply updatedAt and replyHash are preserved.
      const nextStore = markCardWorking(await loadStore(), original, now)
      liveSessions = liveSessions.map((s) =>
        s.id === id
          ? {
              ...s,
              rawState: 'working',
              updatedAt: now,
              stateStartedAt: now,
              prompt: text.trim(),
              promptMailType: undefined,
              isAgentLaunchedDelegation: undefined,
              delegatedLaunchTargetSessionId: undefined,
              delegatedReviewerName: undefined
            }
          : s
      )
      await orca.storage.set(STORE_KEY, nextStore as unknown as Record<string, never>)
      const snapshot = await publish(nextStore)
      return { ok: true, message: sent.message, snapshot }
    })
  )

  orca.panels.handle('card.detail', async ({ id }) => {
    return cli.readLatestReply(id)
  })

  orca.commands.register('refresh', async () => {
    const snap = await serial(() => refreshInternal(true))
    return `待审查 ${snap.counts.review}，进行中 ${snap.counts.working}`
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    scheduleRefresh()
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    focusedWorkspace = ev.context?.displayName || null
    // Publish immediately so "跟随当前工作区" updates without waiting for CLI refresh.
    if (refreshedAt > 0) {
      void serial(async () => publish(await loadStore()))
    }
    scheduleRefresh()
  })

  const subSettings = orca.settings.onDidChange(() => {
    void serial(async () => publish(await loadStore()))
  })

  if (!isTestAdapter) {
    enqueueCoalescedRefresh()
    pollTimer = setInterval(() => {
      enqueueCoalescedRefresh()
    }, POLL_INTERVAL_MS)
  }

  activeStop = () => {
    disposed = true
    focusRunSeq += 1
    if (debounceTimer) clearTimeout(debounceTimer)
    if (remotePushTimer) clearTimeout(remotePushTimer)
    if (pollTimer) clearInterval(pollTimer)
    cleanupUiaFocusScript()
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
