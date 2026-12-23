// Local Orca CLI adapter for reading live sessions across all workspaces,
// switching directly into a specific native chat tab or terminal, reading full last reply, and sending quick replies.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { LiveSession, RawAgentState } from './protocol'
import { runWindowsUiaFocus, type UiaFocusResult, type UiaFocusRunner } from './uiaFocus'

export interface FocusNativeChatOptions {
  initialDelayMs?: number
  /** Total time budget for this tab click attempt (milliseconds). Defaults to TAB_FOCUS_BUDGET_MS (or the adapter's `tabFocusBudgetMs`). */
  timeoutMs?: number
}

export interface FocusBotChatOptions {
  timeoutMs?: number
}

export interface FocusNativeChatResult {
  ok: boolean
  via?: 'tab' | 'sidebar'
  error?: string
  timedOut?: boolean
}

export type OrcaJsonResult = { ok: boolean; result?: unknown; error?: string }
export type OrcaJsonRunner = (args: string[], timeoutMs?: number, cwd?: string) => Promise<OrcaJsonResult>

export interface OrcaCliAdapterOptions {
  /** Optional diagnostics sink (e.g. plugin worker logs); remote failures are logged here instead of surfacing as board errors. */
  log?: (message: string) => void
  /** Optional bridge to the local Orca window's plugin host API (workspace.list / workspace.open). */
  host?: OrcaCliHostBridge
  /** Injectable CLI runner for tests; defaults to spawning the Orca CLI. */
  runJson?: OrcaJsonRunner
  /** Maximum total time for one `focusSession` call in ms (default FOCUS_SESSION_BUDGET_MS). */
  focusBudgetMs?: number
  /** Maximum time for one native tab click attempt in ms (default TAB_FOCUS_BUDGET_MS). */
  tabFocusBudgetMs?: number
  /** Injectable fast UIA focus runner for tests; defaults to the Windows PowerShell UIA script. */
  runUiaFocus?: UiaFocusRunner
  /** Per-host remote polling timeouts/backoff/cache policy (see `HostPollPolicy`). */
  hostPoll?: HostPollPolicy
  /** Called when a background remote-host refresh produced new cached data (worker schedules a snapshot push). */
  onRemoteUpdated?: () => void
}

export interface HostWorkspaceRow {
  id: string
  kind?: string
  name: string
  project?: string | null
  path?: string
  hostId?: string | null
}

/** Remote environment metadata returned by `orca environment list --json`. */
export interface SavedEnvironment {
  name: string
  id?: string
  hostId: string
}

/** Thin wrapper around `orca.host.call('workspace.list' | 'workspace.open')` injected by the worker. */
export interface OrcaCliHostBridge {
  listWorkspaces(): Promise<HostWorkspaceRow[]>
  openWorkspace(workspaceId: string): Promise<void>
}

export interface OrcaCliAdapter {
  listSessions(): Promise<LiveSession[]>
  /** Latest per-environment session cache gathered by `listSessions()`; lets callers merge without blocking on slow hosts. */
  getCachedSessions?(): SessionListCache
  /**
   * Polls saved remote environments off the hot path (bounded by the per-host timeout/backoff policy).
   * `listSessions()` triggers a non-forced background refresh; callers may await a forced or cached refresh
   * to learn whether new remote data arrived.
   */
  refreshRemoteHosts?(force?: boolean): Promise<{ changed: boolean }>
  /** True while any remote host poll is still in flight. */
  isRemoteRefreshInFlight?(): boolean
  focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }>
  focusBotChat(
    botName: string,
    sessionId: string,
    environment?: string,
    options?: FocusBotChatOptions
  ): Promise<{ ok: boolean; focused?: boolean; error?: string }>
  focusNativeChatTab(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<FocusNativeChatResult>
  sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
}

export interface SessionListCache {
  local: LiveSession[]
  /** Enriched bot chat titles for local sessions, persisted across polls. */
  localBotChatTitles: Map<string, string>
  localBotTitleRefreshAt: number
  remotes: Record<string, RemoteHostSnapshot>
  /** Remote environment names that were last known (so hosts failing on a poll keep their cached sessions visible). */
  remoteEnvNames: string[]
  fetchedAt: number
  /**
   * Monotonic counter bumped whenever a remote poll changes the cached remote sessions; lets callers detect
   * new remote data without diffing full session arrays.
   */
  remoteGeneration: number
}

export interface RemoteHostSnapshot {
  sessions: LiveSession[]
  /** Epoch ms of the last successful poll. */
  fetchedAt: number
  /** Epoch ms before which this host must not be polled again (timeout/offline backoff). */
  retryAfter: number
  consecutiveFailures: number
  lastError?: string
  botChatTitles: Map<string, string>
  /** Epoch ms of the last bot chat title refresh for this host. */
  botTitleRefreshAt: number
}

export interface HostPollPolicy {
  /** Max time one remote host fetch may take before being treated as failed/timed out. */
  timeoutMs?: number
  /** Base backoff after a failed fetch; multiplied by failure count (capped). */
  backoffBaseMs?: number
  maxBackoffMs?: number
  /** Bot chat title cache TTL (one `bot chats --all` per bot per TTL). */
  botTitleTtlMs?: number
}

const DEFAULT_REMOTE_TIMEOUT_MS = 8_000
const DEFAULT_BACKOFF_BASE_MS = 5_000
const DEFAULT_MAX_BACKOFF_MS = 120_000
const DEFAULT_BOT_TITLE_TTL_MS = 60_000

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
/** Total budget for one "去查看" (focusSession) call; remote focus runs in the background so this can be generous. */
export const FOCUS_SESSION_BUDGET_MS = 60000
/** Default budget for one native tab focus attempt. */
export const TAB_FOCUS_BUDGET_MS = 50000
/** Minimum time kept aside from the snapshot for the actual click; scaled up on large budgets. */
const TAB_CLICK_MIN_RESERVE_MS = 1000
/** Upper bounds for individual `orca computer` calls inside a tab click attempt. */
const COMPUTER_LIST_APPS_TIMEOUT_MS = 2500
const COMPUTER_SNAPSHOT_TIMEOUT_MS = 15000
const COMPUTER_CLICK_TIMEOUT_MS = 45000

/** Picks the Orca desktop app selector `orca computer ... --app` expects on this platform. */
export function pickOrcaComputerApp(
  apps: { name?: string; bundleId?: string; isRunning?: boolean }[],
  platform: string = process.platform
): string {
  if (platform === 'darwin') return ORCA_BUNDLE_ID
  const running = apps.filter((app) => app.isRunning !== false)
  const exact =
    running.find((app) => /^orca$/i.test((app.bundleId || '').trim())) ??
    running.find((app) => /^orca$/i.test((app.name || '').trim()))
  const fuzzy =
    exact ??
    running.find((app) => /orca/i.test(app.name || '') || /orca/i.test(app.bundleId || ''))
  return ((fuzzy?.bundleId || fuzzy?.name || '').trim()) || 'Orca'
}

/**
 * Chooses the `workspace.list` id to hand to `workspace.open` for a live session.
 * Prefers an exact worktree/folder id, then project+name, then workspace name; bot home folders
 * (including paired bots whose folder is not in this window's workspace.list) can be opened by `folder:<id>`.
 */
export function pickWorkspaceIdForSession(
  session: Pick<LiveSession, 'worktreeId' | 'workspace' | 'repo'> & { hostId?: string | null; host?: string | null },
  workspaces: HostWorkspaceRow[]
): string | null {
  const wt = (session.worktreeId || '').trim()
  const allRows = workspaces.filter((w): w is HostWorkspaceRow => Boolean(w && w.id))
  const rows = [...allRows]
  // Host check when the session names a host: a workspace explicitly owned by another host must never be
  // opened. Rows without a `hostId` are legacy/unknown and only used when no same-host row exists.
  const sessionHost = (session.hostId || '').trim() || (session.host ? `runtime:${session.host}` : '')
  let otherHostRowsOnly = false
  if (sessionHost) {
    const matchesHost = (w: HostWorkspaceRow): boolean => {
      const rowHost = (w.hostId || '').trim()
      if (!rowHost) return false
      return rowHost === sessionHost || Boolean(session.host && rowHost === session.host)
    }
    const explicit = rows.filter(matchesHost)
    const unknownHost = rows.filter((w) => !(w.hostId || '').trim())
    // Prefer rows explicitly on the session's host; rows without hostId are legacy/unknown rows that
    // must not be mistaken for another host's row. A folder: id can still be opened directly below.
    const sameHost = explicit.length > 0 ? explicit : unknownHost
    if (sameHost.length === 0 && allRows.length > 0) otherHostRowsOnly = true
    rows.length = 0
    rows.push(...sameHost)
  }
  if (wt) {
    const candidates = [wt]
    if (wt.startsWith('folder:')) {
      candidates.push(`folder:${wt.slice('folder:'.length)}`)
    } else if (!wt.includes('::')) {
      candidates.push(`folder:${wt}`)
    }
    for (const id of candidates) {
      const hit = rows.find((w) => w.id === id)
      if (hit) return hit.id
    }
  }
  const byProject = rows.find(
    (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
  )
  if (byProject) return byProject.id
  const byName = rows.find((w) => w.name === session.workspace)
  if (byName) return byName.id
  if (wt.startsWith('folder:')) {
    // Never open a folder id that an explicit other-host row owns; otherwise keep the bot-home fallback
    // (paired hosts whose folder is not listed in this window's workspace.list still open by `folder:<id>`).
    if (otherHostRowsOnly && allRows.some((w) => w.id === wt)) return null
    return wt
  }
  return null
}

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const candidates: string[] = []
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

/** Strip structured-session caller tokens so plugin worker CLI calls act as normal local host calls. */
function cleanCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_AGENT_SESSION_TOOL_TOKEN
  return env
}

function runOrcaJson(
  args: string[],
  timeoutMs = 15000,
  cwd?: string
): Promise<OrcaJsonResult> {
  const exe = resolveOrcaExecutable()
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      { cwd: cwd ?? tmpdir(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: cleanCliEnv() },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false) {
                resolve({ ok: false, error: parsed.error?.message || stderr.trim() || 'Orca 命令执行失败' })
                return
              }
              resolve({ ok: true, result: parsed.result })
              return
            }
          } catch {
            // Fall through to error handling.
          }
        }
        if (err) {
          const e = err as Error & { killed?: boolean; signal?: string | null; code?: string | number | null }
          const raw = stderr.trim() || e.message || '无法连接 Orca 运行时'
          const firstLine = raw.split(/\r?\n/).find((line) => line.trim())?.trim() || 'Orca 命令执行失败'
          const timedOut =
            e.killed === true ||
            e.signal === 'SIGTERM' ||
            e.code === 'ETIMEDOUT' ||
            /timed?\s*out/i.test(raw)
          resolve({
            ok: false,
            error: timedOut
              ? `Orca 命令超时（${timeoutMs}ms）：${args.slice(0, 3).join(' ')}`
              : firstLine.slice(0, 240)
          })
          return
        }
        resolve({ ok: true, result: null })
      }
    )
  })
}

/** Detects a CLI call that ran out of time (our timeout message or execFile timeout signals). */
export function isOrcaTimeoutError(error: string | null | undefined): boolean {
  return Boolean(error && /(?:命令超时|timed?\s*out|ETIMEDOUT|SIGTERM)/i.test(error))
}

export const TIMEOUT = Symbol('timeout')

/** Resolves with `TIMEOUT` when `work` takes longer than `ms`; errors from `work` still reject. */
export function raceWithTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(TIMEOUT)
    }, Math.max(0, ms))
    work.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

type FocusDeadline = {
  expiresAt: number
  remaining(): number
  expired(): boolean
}

function makeFocusDeadline(totalMs: number): FocusDeadline {
  const expiresAt = Date.now() + Math.max(0, totalMs)
  return {
    expiresAt,
    remaining: () => Math.max(0, expiresAt - Date.now()),
    expired: () => Date.now() >= expiresAt
  }
}

function normalizeState(raw: unknown): RawAgentState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'done'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^env:[^/]+\//i, '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

/** Composes a storage/UI-stable session id: local sessions keep their raw session id, remote sessions use `env:<name>/<id>`. */
export function scopedSessionId(id: string, environment?: string | null): string {
  const env = (environment || '').trim()
  if (!env || env.toLowerCase() === 'local') return id
  return `env:${env}/${id}`
}

/** Splits a composite `env:<name>/<id>` session id back into its remote environment name and raw session id. */
export function parseScopedSessionId(id: string): { environment?: string; rawId: string } {
  const m = (id || '').match(/^env:([^/]+)\/(.+)$/)
  if (!m) return { rawId: id }
  return { environment: m[1], rawId: m[2] }
}

export function formatSessionRef(sessionId: string): string {
  const { rawId } = parseScopedSessionId(sessionId)
  const bare = rawId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
  return `orca_session_id:${bare}`
}

/** Extracts `<orcaSessionId>` from a structured pane key (`structured-agent-session-<uuid>:<convId>`). */
export function extractSessionIdFromPaneKey(paneKey: string | null | undefined): string {
  const m = (paneKey || '').trim().match(/^structured-agent-session-([a-f0-9-]+)(?::|$)/i)
  return m ? m[1].toLowerCase() : ''
}

/** Detects `orca computer click` refusing a chat tab/row whose long title ends with an ellipsis (`…`). */
export function shouldRetryClickWithRestoreWindow(error: string | null | undefined): boolean {
  return Boolean(error && /(?:ellipsis|--restore-window)/i.test(error))
}

/** Detects transient/unclickable AX element errors where another candidate or subsequent retry should be attempted. */
export function shouldFallbackToNextClickCandidate(error: string | null | undefined): boolean {
  return Boolean(error && /(?:no clickable frame|not clickable|offscreen|zero[- ]size|stale element)/i.test(error))
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Pure parser: returns all candidate clickable Orca UI elements for a native chat in strict priority order:
 * 1. Top tab bar `sortable` exact title match (`<title> 关闭选项卡|Close tab` or `<title>, 主聊天|Home Chat`)
 * 2. Top tab bar `sortable` fallback/ellipsized prefix (12 or 8 chars) or plain sortable tab
 * 3. Left sidebar `outline row` under the agent list matching `<title> - `, bare `<title>`, or short prefix
 * Never matches right-sidebar panel cards or conversation transcript text.
 */
export function findChatElementsInTree(
  treeText: string,
  title: string
): { index: number; via: 'tab' | 'sidebar' }[] {
  const cleanTitle = (title || '').trim()
  if (!cleanTitle || !treeText) return []

  const lines = treeText.split(/\r?\n/)
  const escaped = escapeRegExp(cleanTitle)
  const closePattern = new RegExp(`(?:关闭选项卡|Close tab)\\s+${escaped}\\s*$`, 'i')
  const tabPrefixPattern = new RegExp(`(?:^|\\s)${escaped}\\s+(?:关闭选项卡|Close tab)(?:\\s|$)`, 'i')
  const homeTabPattern = new RegExp(`(?:^|\\s)${escaped},\\s*(?:主聊天|Home Chat)`, 'i')
  // Bot side chats render as `<title>, 支线聊天：与此 bot 讨论另一个话题` instead of `关闭选项卡`.
  const botTabSummaryPattern = new RegExp(`(?:^|\\s)${escaped},\\s*(?:支线聊天|Side chat)`, 'i')
  const sidebarPattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}\\s+-\\s+`)
  const sidebarBarePattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}(?:\\s|$|,)`)

  // Support Orca UI ellipsizing long titles in crowded tab bars or narrow sidebars.
  const shortPrefix12 = cleanTitle.length > 14 ? cleanTitle.slice(0, 12) : ''
  const shortPrefix8 = cleanTitle.length > 10 ? cleanTitle.slice(0, 8) : ''
  const escapedShort12 = shortPrefix12 ? escapeRegExp(shortPrefix12) : ''
  const escapedShort8 = shortPrefix8 ? escapeRegExp(shortPrefix8) : ''
  const shortSidebarPattern12 = escapedShort12
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort12}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarPattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarBarePattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)(?:\\s|$|,)`)
    : null

  const exactTabs: number[] = []
  const fallbackTabs: number[] = []
  const shortTabs12: number[] = []
  const shortTabs8: number[] = []
  const plainTabs: number[] = []
  const sidebarMatches: number[] = []
  const sidebarBareMatches: number[] = []
  const shortSidebarMatches12: number[] = []
  const shortSidebarMatches8: number[] = []
  const shortSidebarBareMatches8: number[] = []

  for (const line of lines) {
    const tabMatch = line.match(/^\s*(\d+)\s+sortable\s+(.+)$/)
    if (tabMatch) {
      const idx = Number(tabMatch[1])
      const label = tabMatch[2]
      if (
        closePattern.test(label) ||
        tabPrefixPattern.test(label) ||
        homeTabPattern.test(label) ||
        botTabSummaryPattern.test(label)
      ) {
        exactTabs.push(idx)
        continue
      }
      const isTabChrome = /(关闭选项卡|Close tab|主聊天|Home Chat|支线聊天|Side chat)/i.test(label)
      if (label.includes(cleanTitle) && isTabChrome) {
        fallbackTabs.push(idx)
      } else if (shortPrefix12 && label.includes(shortPrefix12) && isTabChrome) {
        shortTabs12.push(idx)
      } else if (shortPrefix8 && label.includes(shortPrefix8) && isTabChrome) {
        shortTabs8.push(idx)
      } else if (
        label.trim() === cleanTitle ||
        label.trim().startsWith(`${cleanTitle} `) ||
        label.includes(` ${cleanTitle}`)
      ) {
        plainTabs.push(idx)
      }
      continue
    }

    const rowMatch = line.match(/^\s*(\d+)\s+outline row\s+(.+)$/)
    if (rowMatch) {
      const idx = Number(rowMatch[1])
      const label = rowMatch[2]
      if (sidebarPattern.test(label)) {
        sidebarMatches.push(idx)
      } else if (sidebarBarePattern.test(label)) {
        sidebarBareMatches.push(idx)
      } else if (shortSidebarPattern12 && shortSidebarPattern12.test(label)) {
        shortSidebarMatches12.push(idx)
      } else if (shortSidebarPattern8 && shortSidebarPattern8.test(label)) {
        shortSidebarMatches8.push(idx)
      } else if (shortSidebarBarePattern8 && shortSidebarBarePattern8.test(label)) {
        shortSidebarBareMatches8.push(idx)
      }
    }
  }

  const ordered: { index: number; via: 'tab' | 'sidebar' }[] = []
  const seen = new Set<number>()
  const pushAll = (ids: number[], via: 'tab' | 'sidebar'): void => {
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.add(id)
      ordered.push({ index: id, via })
    }
  }

  pushAll(exactTabs, 'tab')
  pushAll(fallbackTabs, 'tab')
  pushAll(shortTabs12, 'tab')
  pushAll(shortTabs8, 'tab')
  pushAll(plainTabs, 'tab')
  pushAll(sidebarMatches, 'sidebar')
  pushAll(sidebarBareMatches, 'sidebar')
  pushAll(shortSidebarMatches12, 'sidebar')
  pushAll(shortSidebarMatches8, 'sidebar')
  pushAll(shortSidebarBareMatches8, 'sidebar')
  return ordered
}

export function findChatElementInTree(
  treeText: string,
  title: string
): { index: number; via: 'tab' | 'sidebar' } | null {
  return findChatElementsInTree(treeText, title)[0] ?? null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type RawAgentRow = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  paneKey?: string
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
  /** Present when the Orca runtime reports which host owns this session row. */
  hostId?: string | null
  environment?: { id?: string | null; name?: string | null } | null
}

type RawTerminalRow = {
  handle?: string
  tabId?: string
  leafId?: string
}

type RawPsChild = {
  state?: string
  membership?: string
}

type RawPsAgent = {
  orcaSessionId?: string
  paneKey?: string
  parentPaneKey?: string | null
  state?: string
  prompt?: string | null
  stateStartedAt?: number | null
  children?: RawPsChild[]
  activity?: { title?: string | null } | null
}

type RawPsWorktree = {
  worktreeId?: string | null
  repo?: string | null
  bot?: string | null
  displayName?: string | null
  hostId?: string | null
  agents?: RawPsAgent[]
}

export type RawInboxMessage = {
  id?: string
  type?: string
  from_handle?: string | null
  to_handle?: string | null
  thread_id?: string | null
  sender_pane_key?: string | null
  read?: number | boolean | null
  created_at?: string | null
}

export type RawWorkerRow = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  state?: string | null
  dispatchStatus?: string | null
  agentTerminalHandle?: string | null
  terminal?: string | null
  resource?: {
    terminalHandle?: string | null
    endpointIncarnation?: string | null
    originDispatchId?: string | null
    ownerDispatchId?: string | null
    priorOwnerDispatchIds?: string[] | null
  } | null
}

export type RawRunRow = {
  id?: string | null
  objective?: string | null
  coordinator_handle?: string | null
}

export interface ParsedInterAgentPrompt {
  mailType: string
  fromSessionId?: string
  fromBotName?: string
  fromRunId?: string
  fromStructWorkerHandle?: string
  fromDispatchHandle?: string
  fromHandleRaw: string
}

export interface ParsedDelegatedLaunchPrompt {
  targetHandle?: string
  replyMessageId?: string
}

/**
 * Parses Orca's native inter-agent mail delivery envelope in `worktree ps` prompt text, e.g.:
 * - `──── From: ORCA_SESSION_ID:5A3B... (orca_session_id:5a3b...) (status) ──── ...`
 * - `──── From: STRUCTWORKER_DE85... (structworker_de85...) (worker_done) ──── ...`
 * - `──── From: RUN:RUN_B2F79DB7D5D4 (run:run_b2f79db7d5d4) (status) ──── ...`
 */
export function parseInterAgentPrompt(prompt: string): ParsedInterAgentPrompt | null {
  const text = (prompt || '').trimStart()
  const m = text.match(/^─{2,}\s*From:\s*(.+?)\s*\(([a-zA-Z0-9_-]+)\)\s*─{2,}/)
  if (!m) return null
  const fromPart = m[1].trim()
  const mailType = m[2].trim().toLowerCase()
  const sidMatch = fromPart.match(/orca_session_id:([a-f0-9-]+)/i)
  const botMatch = fromPart.match(/bot:([^)\r\n]+)/i)
  const runMatch = fromPart.match(/run:(run_[a-z0-9_-]+)/i)
  const swMatch = fromPart.match(/(structworker_[a-f0-9-]+)/i)
  const dispMatch = fromPart.match(/(dispatch:[a-z0-9_-]+)/i)
  return {
    mailType,
    fromSessionId: sidMatch ? sidMatch[1].toLowerCase() : undefined,
    fromBotName: botMatch ? botMatch[1].trim() : undefined,
    fromRunId: runMatch ? runMatch[1].toLowerCase() : undefined,
    fromStructWorkerHandle: swMatch ? swMatch[1].toLowerCase() : undefined,
    fromDispatchHandle: dispMatch ? dispMatch[1].toLowerCase() : undefined,
    fromHandleRaw: fromPart
  }
}

/** Detects Orca's official supervised worker launch preamble (survives Orca restarts after parentPaneKey clears). */
export function isOrcaWorkerPreamble(prompt: string): boolean {
  return /^You are working inside Orca, a multi-agent IDE\.\s*Your task ID is:\s*task_/i.test((prompt || '').trimStart())
}

/**
 * Detects an explicit agent-launched delegation prompt (started via `orca agent launch` without a mail envelope)
 * that instructs the launched session to report results back to a specific upstream Bot/coordinator handle.
 */
export function parseDelegatedLaunchPrompt(prompt: string): ParsedDelegatedLaunchPrompt | null {
  const text = (prompt || '').trim()
  if (!text) return null

  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (/orchestration\s+send\b/i.test(line)) {
      const hasReportType = /--type(?:=|\s+)["']?(?:status|worker_done|answer|merge_ready)\b/i.test(line)
      const toMatch = line.match(
        /--to(?:=|\s+)["']?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`]+|structworker_[a-f0-9-]{8,}|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+)["']?/i
      )
      if (hasReportType && toMatch) {
        return { targetHandle: toMatch[1].trim() }
      }
    }
    if (/orchestration\s+reply\b/i.test(line)) {
      const idMatch = line.match(/--id(?:=|\s+)["']?(msg_[a-z0-9_]+)["']?/i)
      if (idMatch) {
        return { replyMessageId: idMatch[1].trim() }
      }
    }
  }

  if (/任务式指挥单/.test(text)) {
    const senderMatch = text.match(
      /发起方[^\r\n]*?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`）)]+|structworker_[a-f0-9-]{8,})/i
    )
    if (senderMatch) {
      return { targetHandle: senderMatch[1].trim() }
    }
  }

  return null
}

function normalizeWhitespace(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim()
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function isChildActive(child: RawPsChild): boolean {
  const st = (child.state || '').toLowerCase()
  const mem = (child.membership || '').toLowerCase()
  if (mem === 'completed' || mem === 'exited' || mem === 'stopped') return false
  return (
    st === 'working' ||
    st === 'running' ||
    st === 'queued' ||
    st === 'starting' ||
    st === 'blocked' ||
    st === 'waiting' ||
    st === 'pending' ||
    st === 'active'
  )
}

const DELEGATION_REQUEST_TYPES = new Set(['question', 'handoff', 'directive', 'dispatch'])
const AGENT_REPLY_TYPES = new Set(['status', 'worker_done', 'answer', 'merge_ready'])
const UNREAD_DELEGATION_WINDOW_MS = 2 * 60 * 1000

/** Wraps a CLI command name list with `--environment <name>` for a paired remote Orca server. */
export function withEnvironment(args: string[], environment?: string | null): string[] {
  const env = (environment || '').trim()
  if (!env) return args
  return [...args, '--environment', env]
}

/** Valid remote environment names from `orca environment list --json` (skips local and empty/invalid entries). */
export function parseRemoteEnvironmentNames(raw: unknown): string[] {
  const list = (raw as { environments?: { name?: string | null }[] } | null)?.environments ?? []
  const names: string[] = []
  for (const env of list) {
    const name = (env?.name || '').trim()
    if (!name || name.toLowerCase() === 'local') continue
    if (names.includes(name)) continue
    names.push(name)
  }
  return names
}

/** Saved remote environments (name + stable host id `runtime:<environmentId>`). */
export function parseSavedEnvironments(raw: unknown): SavedEnvironment[] {
  const list = (raw as { environments?: { id?: string | null; name?: string | null }[] } | null)?.environments ?? []
  const out: SavedEnvironment[] = []
  for (const env of list) {
    const name = (env?.name || '').trim()
    if (!name || name.toLowerCase() === 'local') continue
    if (out.some((existing) => existing.name === name)) continue
    const id = (env?.id || '').trim()
    out.push({ name, ...(id ? { id } : {}), hostId: id ? `runtime:${encodeURIComponent(id)}` : `runtime:${encodeURIComponent(name)}` })
  }
  return out
}

export type RawBotChatRow = {
  id?: string | null
  title?: string | null
  home?: boolean
  closed?: boolean
}

/**
 * Maps `orca bot chats` rows (keyed by their chat/session id) to scoped session ids:
 * remote rows become `env:<environment>/<id>` while local rows keep their bare id.
 */
export function buildBotChatTitleMap(
  chats: readonly RawBotChatRow[],
  environment?: string | null
): Map<string, string> {
  const titles = new Map<string, string>()
  for (const chat of chats ?? []) {
    const rawId = bareSessionId(chat?.id)
    const title = (chat?.title || '').trim()
    if (!rawId || !title) continue
    titles.set(scopedSessionId(rawId, environment), title)
  }
  return titles
}

/** Attaches real bot chat titles (`chatTitle`) to sessions, keeping the original `title` as fallback. */
export function applyBotChatTitles(
  sessions: readonly LiveSession[],
  chats: readonly RawBotChatRow[],
  environment?: string | null
): LiveSession[] {
  const titles = buildBotChatTitleMap(chats, environment)
  if (titles.size === 0) return [...sessions]
  return sessions.map((session) => {
    const chatTitle = titles.get(session.id)
    return chatTitle ? { ...session, chatTitle } : session
  })
}

/** Real bot chat title usable as display label (Home is generic, so callers fall back to the bot/workspace name). */
export function botChatLabel(chatTitle: string | null | undefined): string {
  const clean = (chatTitle || '').trim()
  if (!clean || /^home$/i.test(clean)) return ''
  return clean
}

/** Human-readable session label: real chat title when known, else original title/workspace fallback. */
export function sessionDisplayTitle(
  session: Pick<LiveSession, 'chatTitle' | 'title' | 'workspace'>
): string {
  const chatTitle = botChatLabel(session.chatTitle)
  if (chatTitle) return chatTitle
  return (session.title || session.workspace || '未命名对话').trim()
}

/**
 * Ordered, case-insensitively deduped tab-title candidates for "open session":
 * real chat title first, then activity title, original title, bot name, and workspace fallback.
 * Home chats are listed as `Home` in `orca bot chats` but their tab reads `主聊天` in the UI.
 */
export function buildChatFocusCandidates(
  session: Pick<LiveSession, 'chatTitle' | 'activityTitle' | 'title' | 'botName' | 'workspace'>
): string[] {
  const out: string[] = []
  const push = (value: string | undefined): void => {
    const trimmed = (value || '').trim()
    if (!trimmed) return
    if (out.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) return
    out.push(trimmed)
  }
  const chatTitle = (session.chatTitle || '').trim()
  if (/^home$/i.test(chatTitle)) {
    push('主聊天')
    push('Home Chat')
    push('Home')
  } else {
    push(chatTitle)
  }
  push(session.activityTitle)
  push(session.title)
  push(session.botName)
  push(session.workspace)
  return out
}

function isDynamicOrchestrationHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase()
  return lower.startsWith('structworker_') || lower.startsWith('dispatch:') || lower.startsWith('run:')
}

function normalizeDispatchHandle(id: string | null | undefined): string {
  const clean = (id || '').trim().toLowerCase()
  if (!clean) return ''
  return clean.startsWith('dispatch:') ? clean : `dispatch:${clean}`
}

function extractIncarnationSessionId(incarnation: string | null | undefined): string {
  const m = (incarnation || '').trim().match(/^structured:([a-f0-9-]+)$/i)
  return m ? m[1].toLowerCase() : ''
}

/**
 * Enriches live sessions with `activeChildCount`, `hasLiveParent`, `isSupervisedWorker`, `isAgentLaunchedDelegation`,
 * `botName`, `activityTitle`, prompt mail envelope metadata, and inter-agent delegation timestamps from
 * `worktree ps` + `orchestration inbox` + `orchestration worker-list` + `orchestration run-list`:
 * - Normalizes all session IDs (`bareSessionId`) and structured pane keys (`structured-agent-session-<uuid>:<convId>`)
 * - Resolves `orca_session_id:`, `chat:orca_session_id:`, `bot:`, `run:<run_id>`, `structworker_<uuid>`, AND `dispatch:<id>` handles
 * - Preserves coordinator -> subordinate direction so coordinators answering/steering workers never invert hierarchy
 * - Propagates active child/delegated-peer counts across arbitrary multi-hop chains (`Bot -> Sub-Coord -> Worker`)
 * - Detects `agent launch` delegated sessions with explicit report-back instructions before completion
 */
export function applyWorktreeHierarchy(
  sessions: LiveSession[],
  worktrees: readonly RawPsWorktree[],
  inboxMessages: readonly RawInboxMessage[] = [],
  nowMs = Date.now(),
  workers: readonly RawWorkerRow[] = [],
  runs: readonly RawRunRow[] = [],
  launchDelegationsBySessionId: ReadonlyMap<string, ParsedDelegatedLaunchPrompt> = new Map()
): LiveSession[] {
  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const botByPane = new Map<string, string>()
  const botBySessionId = new Map<string, string>()

  for (const w of worktrees) {
    const worktreeBot = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    for (const a of w.agents ?? []) {
      if (a.paneKey) {
        psByPane.set(a.paneKey, a)
        if (worktreeBot) botByPane.set(a.paneKey, worktreeBot)
      }
      const aid = bareSessionId(a.orcaSessionId)
      if (aid) {
        psBySessionId.set(aid, a)
        if (worktreeBot) botBySessionId.set(aid, worktreeBot)
      }
    }
  }

  const livePaneKeys = new Set<string>()
  const sessionById = new Map<string, LiveSession>()
  const sessionByPane = new Map<string, LiveSession>()
  const sessionsByBotName = new Map<string, LiveSession[]>()
  const resolvedBotById = new Map<string, string>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (paneKey ? botByPane.get(paneKey) : undefined) ??
      botBySessionId.get(sid) ??
      (s.repo === 'Bots' ? s.workspace : undefined)
    if (paneKey) {
      livePaneKeys.add(paneKey)
      sessionByPane.set(paneKey, s)
    }
    sessionById.set(sid, s)
    if (botName) {
      resolvedBotById.set(sid, botName)
      const key = botName.toLowerCase()
      const list = sessionsByBotName.get(key) ?? []
      list.push(s)
      sessionsByBotName.set(key, list)
    }
  }

  const sessionFromPaneKey = (paneKey: string | null | undefined): LiveSession | undefined => {
    if (!paneKey) return undefined
    const exact = sessionByPane.get(paneKey)
    if (exact) return exact
    const extractedId = extractSessionIdFromPaneKey(paneKey)
    return extractedId ? sessionById.get(extractedId) : undefined
  }

  // Pick a Bot's Home Chat when a handle only specifies `bot:<name>` without an explicit chat/session id.
  const resolveBotHome = (botName: string): LiveSession | undefined => {
    const list = sessionsByBotName.get(botName.trim().toLowerCase())
    if (!list || list.length === 0) return undefined
    if (list.length === 1) return list[0]
    return (
      list.find((s) => s.title.trim().toLowerCase() === botName.trim().toLowerCase()) ??
      list.find((s) => /主聊天|Home Chat/i.test(s.title)) ??
      list[0]
    )
  }

  // Parse prompt envelopes for every live session up front (used in handle inference and parent graph).
  const parsedPromptById = new Map<string, ParsedInterAgentPrompt | null>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    parsedPromptById.set(sid, prompt ? parseInterAgentPrompt(prompt) : null)
  }

  const msgById = new Map<string, RawInboxMessage>()
  for (const m of inboxMessages) {
    if (m.id) msgById.set(m.id, m)
  }

  const resolveBaseHandle = (handle: string | null | undefined): LiveSession | undefined => {
    if (!handle) return undefined
    const clean = handle.trim()
    const sidMatch = clean.match(/^(?:chat:)?orca_session_id:([a-f0-9-]+)$/i)
    if (sidMatch) return sessionById.get(sidMatch[1].toLowerCase())
    const botMatch = clean.match(/^bot:(.+)$/i)
    if (botMatch) return resolveBotHome(botMatch[1])
    return undefined
  }

  // Unified dynamic handle map for `structworker_<uuid>`, `dispatch:<id>`, and `run:<run_id>`.
  const handleToSession = new Map<string, LiveSession>()
  const supervisedWorkerIds = new Set<string>()
  const workerRunIdsBySession = new Map<string, Set<string>>()

  const registerHandle = (handle: string | null | undefined, target: LiveSession | undefined): boolean => {
    if (!handle || !target) return false
    const key = handle.trim().toLowerCase()
    if (!key || !isDynamicOrchestrationHandle(key)) return false
    if (handleToSession.has(key)) return false
    handleToSession.set(key, target)
    return true
  }

  const registerWorkerSession = (w: RawWorkerRow, target: LiveSession): boolean => {
    let added = false
    const sid = bareSessionId(target.id)
    supervisedWorkerIds.add(sid)
    if (w.runId) {
      const runKey = w.runId.trim().toLowerCase()
      if (runKey) {
        let set = workerRunIdsBySession.get(sid)
        if (!set) {
          set = new Set<string>()
          workerRunIdsBySession.set(sid, set)
        }
        set.add(runKey)
      }
    }
    const termHandles = [w.agentTerminalHandle, w.resource?.terminalHandle, w.terminal]
    for (const th of termHandles) {
      if (registerHandle(th, target)) added = true
    }
    const dispatchIds = [
      w.dispatchId,
      w.resource?.originDispatchId,
      w.resource?.ownerDispatchId,
      ...(w.resource?.priorOwnerDispatchIds ?? [])
    ]
    for (const did of dispatchIds) {
      const dh = normalizeDispatchHandle(did)
      if (dh && registerHandle(dh, target)) added = true
    }
    return added
  }

  const resolveHandle = (handle: string | null | undefined): LiveSession | undefined => {
    const base = resolveBaseHandle(handle)
    if (base) return base
    if (!handle) return undefined
    return handleToSession.get(handle.trim().toLowerCase())
  }

  // Pass 1: Bind `structworker_*` and `dispatch:*` directly from `worker-list --full` (`endpointIncarnation`).
  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    const target = incSid ? sessionById.get(incSid) : undefined
    if (target) registerWorkerSession(w, target)
  }

  // Pass 2: Bind `structworker_*`, `dispatch:*`, and `run:*` from `inbox` `sender_pane_key` (handles rotated conv suffixes).
  for (const m of inboxMessages) {
    const sender = sessionFromPaneKey(m.sender_pane_key)
    if (sender && m.from_handle) {
      registerHandle(m.from_handle, sender)
    }
  }

  // Pass 3: Fixpoint propagation across `run-list`, `inbox` `thread_id`, `worker-list`, and `worker_done` prompt -> `run:`.
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false

    // 3a. Re-bind workers whose `structworker_*` handle was resolved via `sender_pane_key` or `thread_id`.
    for (const w of workers) {
      const known =
        resolveHandle(w.agentTerminalHandle) ??
        resolveHandle(w.resource?.terminalHandle) ??
        resolveHandle(w.terminal) ??
        resolveHandle(normalizeDispatchHandle(w.dispatchId))
      if (known && registerWorkerSession(w, known)) changed = true
    }

    // 3b. Map `run:<id>` -> coordinator session from `run-list --full` (`coordinator_handle`).
    for (const r of runs) {
      const runId = (r.id || '').trim().toLowerCase()
      if (!runId || !r.coordinator_handle) continue
      const coord = resolveHandle(r.coordinator_handle)
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      if (coord && registerHandle(runHandle, coord)) changed = true
    }

    // 3c. Propagate dynamic handles through `thread_id` replies in both directions.
    for (const m of inboxMessages) {
      if (!m.thread_id) continue
      const orig = msgById.get(m.thread_id)
      if (!orig) continue
      const responder = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      if (responder && orig.to_handle && registerHandle(orig.to_handle, responder)) {
        changed = true
      }
      const origTarget = resolveHandle(orig.to_handle)
      if (origTarget && m.from_handle && registerHandle(m.from_handle, origTarget)) {
        changed = true
      }
    }

    // 3d. Infer `run:<id>` from a live session whose latest prompt is a `worker_done` from `structworker_*` / `dispatch:*`.
    for (const s of sessions) {
      const parsed = parsedPromptById.get(bareSessionId(s.id))
      if (!parsed || parsed.mailType !== 'worker_done') continue
      const senderHandle = parsed.fromStructWorkerHandle || parsed.fromDispatchHandle
      if (!senderHandle) continue
      for (const m of inboxMessages) {
        if ((m.type || '').toLowerCase() !== 'worker_done') continue
        if ((m.from_handle || '').trim().toLowerCase() !== senderHandle) continue
        const toHandle = (m.to_handle || '').trim().toLowerCase()
        if (toHandle.startsWith('run:') && registerHandle(toHandle, s)) {
          changed = true
        }
      }
    }

    if (!changed) break
  }

  const labelForSession = (target: LiveSession | undefined): string | undefined => {
    if (!target) return undefined
    return resolvedBotById.get(bareSessionId(target.id)) || target.title || target.workspace || undefined
  }

  // Build parentPaneKey ancestry helper so coordinator <-> subordinate direction is always respected.
  const isParentPaneDescendant = (childId: string, ancestorId: string): boolean => {
    const child = sessionById.get(childId)
    const anc = sessionById.get(ancestorId)
    if (!child || !anc) return false
    const ancPane = anc.paneKey || psBySessionId.get(ancestorId)?.paneKey || ''
    const visited = new Set<string>()
    let cur: string | null = (child.paneKey ? psByPane.get(child.paneKey) : psBySessionId.get(childId))?.parentPaneKey || null
    while (cur && !visited.has(cur)) {
      if ((ancPane && cur === ancPane) || extractSessionIdFromPaneKey(cur) === ancestorId) return true
      visited.add(cur)
      const nextPs = psByPane.get(cur) ?? (extractSessionIdFromPaneKey(cur) ? psBySessionId.get(extractSessionIdFromPaneKey(cur)) : undefined)
      cur = nextPs?.parentPaneKey || null
    }
    return false
  }

  // Link supervised workers to their live Run coordinator (authoritative even when `parentPaneKey` is null).
  const runWorkersByCoord = new Map<string, Set<string>>()
  const liveRunParentBySession = new Map<string, LiveSession>()
  for (const [workerSid, runIds] of workerRunIdsBySession.entries()) {
    for (const runId of runIds) {
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      const coord = resolveHandle(runHandle)
      if (!coord) continue
      const coordId = bareSessionId(coord.id)
      if (coordId === workerSid) continue
      let set = runWorkersByCoord.get(coordId)
      if (!set) {
        set = new Set<string>()
        runWorkersByCoord.set(coordId, set)
      }
      set.add(workerSid)
      if (!liveRunParentBySession.has(workerSid)) {
        liveRunParentBySession.set(workerSid, coord)
      }
    }
  }

  // Compute direct in-session running children per session id.
  const directChildrenById = new Map<string, number>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const count = (ps?.children ?? []).filter(isChildActive).length
    if (count > 0) directChildrenById.set(sid, count)
  }

  // Process inbox messages chronologically (oldest -> newest) so delegation direction is established before replies/asks.
  const sortedInbox = [...inboxMessages].sort((a, b) => parseIsoMs(a.created_at) - parseIsoMs(b.created_at))
  const delegatedTargetsByCoord = new Map<string, Set<string>>()
  const lastOutReplyById = new Map<string, { ts: number; to: LiveSession }>()
  const lastInDelegById = new Map<string, { ts: number; from: LiveSession }>()
  const repliedThreadIds = new Set<string>()
  for (const m of sortedInbox) {
    if (m.thread_id && AGENT_REPLY_TYPES.has((m.type || '').toLowerCase())) {
      repliedThreadIds.add(m.thread_id)
    }
  }

  const isKnownSubordinate = (workerId: string, coordId: string): boolean => {
    if (isParentPaneDescendant(workerId, coordId)) return true
    if (runWorkersByCoord.get(coordId)?.has(workerId)) return true
    if (delegatedTargetsByCoord.get(coordId)?.has(workerId)) return true
    // Non-Bot asking a Bot is normally subordinate -> Bot unless the Bot explicitly delegated the reverse way.
    if (resolvedBotById.has(coordId) && !resolvedBotById.has(workerId)) return true
    return false
  }

  const unreadDelegationsBySender = new Map<string, number>()

  for (const m of sortedInbox) {
    const msgType = (m.type || '').toLowerCase()
    const ts = parseIsoMs(m.created_at)
    if (ts <= 0) continue
    const fromSess = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
    const toSess = resolveHandle(m.to_handle)
    if (!fromSess || !toSess || bareSessionId(fromSess.id) === bareSessionId(toSess.id)) continue

    const fid = bareSessionId(fromSess.id)
    const tid = bareSessionId(toSess.id)

    if (DELEGATION_REQUEST_TYPES.has(msgType)) {
      // Subordinate asking its coordinator/Bot for clarification must NOT invert hierarchy!
      if (msgType === 'question' && isKnownSubordinate(fid, tid)) {
        continue
      }
      let set = delegatedTargetsByCoord.get(fid)
      if (!set) {
        set = new Set<string>()
        delegatedTargetsByCoord.set(fid, set)
      }
      set.add(tid)
      const prev = lastInDelegById.get(tid)
      if (!prev || ts >= prev.ts) {
        lastInDelegById.set(tid, { ts, from: fromSess })
      }
      // Unread recent delegation (target has not even woken up yet) counts as pending active child on sender.
      const isUnread = m.read === 0 || m.read === false
      const isReplied = Boolean(m.id && repliedThreadIds.has(m.id))
      if (isUnread && !isReplied && nowMs - ts <= UNREAD_DELEGATION_WINDOW_MS) {
        unreadDelegationsBySender.set(fid, (unreadDelegationsBySender.get(fid) ?? 0) + 1)
      }
    } else if (AGENT_REPLY_TYPES.has(msgType)) {
      if (msgType === 'worker_done') {
        // `worker_done` is ALWAYS child -> coordinator (even when addressed to a sub-coordinator's `dispatch:` handle).
        let set = delegatedTargetsByCoord.get(tid)
        if (!set) {
          set = new Set<string>()
          delegatedTargetsByCoord.set(tid, set)
        }
        set.add(fid)
        const prev = lastOutReplyById.get(fid)
        if (!prev || ts >= prev.ts) {
          lastOutReplyById.set(fid, { ts, to: toSess })
        }
        continue
      }
      // Coordinator answering or steering its own subordinate is NOT an upward status report!
      if (isKnownSubordinate(tid, fid)) {
        continue
      }
      const toIsDispatch = (m.to_handle || '').trim().toLowerCase().startsWith('dispatch:')
      if (toIsDispatch && (msgType === 'answer' || (supervisedWorkerIds.has(tid) && !supervisedWorkerIds.has(fid)))) {
        continue
      }
      const prev = lastOutReplyById.get(fid)
      if (!prev || ts >= prev.ts) {
        lastOutReplyById.set(fid, { ts, to: toSess })
      }
    }
  }

  const resolvePromptSender = (parsed: ParsedInterAgentPrompt | null): LiveSession | undefined => {
    if (!parsed) return undefined
    if (parsed.fromSessionId) {
      const byId = sessionById.get(parsed.fromSessionId)
      if (byId) return byId
    }
    if (parsed.fromBotName) {
      const byBot = resolveBotHome(parsed.fromBotName)
      if (byBot) return byBot
    }
    if (parsed.fromStructWorkerHandle) {
      const bySw = resolveHandle(parsed.fromStructWorkerHandle)
      if (bySw) return bySw
    }
    if (parsed.fromDispatchHandle) {
      const byDisp = resolveHandle(parsed.fromDispatchHandle)
      if (byDisp) return byDisp
    }
    if (parsed.fromRunId) {
      const byRun = resolveHandle(`run:${parsed.fromRunId}`)
      if (byRun) return byRun
    }
    return undefined
  }

  // Resolve explicit agent-launched delegation targets (both from `worktree ps` prompt prefix and full transcript probe).
  const launchTargetById = new Map<string, LiveSession>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    if (resolvedBotById.has(sid)) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const detected = launchDelegationsBySessionId.get(sid) ?? (prompt ? parseDelegatedLaunchPrompt(prompt) : null)
    if (!detected) continue
    let target: LiveSession | undefined
    if (detected.targetHandle) {
      target = resolveHandle(detected.targetHandle)
    } else if (detected.replyMessageId) {
      const orig = msgById.get(detected.replyMessageId)
      if (orig) {
        target = resolveHandle(orig.from_handle) ?? sessionFromPaneKey(orig.sender_pane_key)
      }
    }
    if (target && bareSessionId(target.id) !== sid) {
      launchTargetById.set(sid, target)
    }
  }

  // Build unified directed child -> parent edges for multi-hop active child propagation (`Bot -> Coord A -> Coord B -> Worker`).
  const parentIdsByChild = new Map<string, Set<string>>()
  const addParentEdge = (childId: string, parentId: string): void => {
    if (!childId || !parentId || childId === parentId) return
    let set = parentIdsByChild.get(childId)
    if (!set) {
      set = new Set<string>()
      parentIdsByChild.set(childId, set)
    }
    set.add(parentId)
  }

  // Add authoritative `worker-list` + `run-list` child -> coordinator edges.
  for (const [coordId, workerSet] of runWorkersByCoord.entries()) {
    for (const workerSid of workerSet) {
      addParentEdge(workerSid, coordId)
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const parentPane = ps?.parentPaneKey || null
    if (parentPane) {
      const parentSess = sessionFromPaneKey(parentPane)
      if (parentSess) addParentEdge(sid, bareSessionId(parentSess.id))
    }

    const parsed = parsedPromptById.get(sid)
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt

    if (parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType)) {
      const requester = resolvePromptSender(parsed)
      if (requester) {
        const rid = bareSessionId(requester.id)
        // Only link if requester is NOT actually our subordinate asking a question.
        if (!(parsed.mailType === 'question' && isKnownSubordinate(rid, sid))) {
          addParentEdge(sid, rid)
        }
      }
    } else if (!resolvedBotById.has(sid)) {
      // Mid-chain coordinator receiving a downstream `worker_done`/status callback (or supervised worker)
      // while still operating under an unreplied upstream delegation.
      const inDeleg = lastInDelegById.get(sid)
      const outReply = lastOutReplyById.get(sid)
      const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
      if (
        hasUnrepliedUpstream &&
        inDeleg &&
        (Boolean(parsed) || supervisedWorkerIds.has(sid) || !stateStartedAt || stateStartedAt <= inDeleg.ts + 15_000)
      ) {
        addParentEdge(sid, bareSessionId(inDeleg.from.id))
      }
    }

    // Link an active `agent launch` delegated task back to its launcher unless the launcher has moved on to a newer human turn.
    const launchTarget = launchTargetById.get(sid)
    if (launchTarget) {
      const targetId = bareSessionId(launchTarget.id)
      const targetPs = (launchTarget.paneKey ? psByPane.get(launchTarget.paneKey) : undefined) ?? psBySessionId.get(targetId)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : launchTarget.stateStartedAt
      const targetParsed = parsedPromptById.get(targetId)
      const targetMovedOnToNewHumanTurn = Boolean(
        !targetParsed && targetStartedAt && stateStartedAt && targetStartedAt > stateStartedAt + 10_000
      )
      if (!targetMovedOnToNewHumanTurn) {
        addParentEdge(sid, targetId)
      }
    }
  }

  // Propagate every active child/worker upward across arbitrary hops (counting distinct active descendants per ancestor).
  const activeDescendantsById = new Map<string, Set<string>>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ownDirect = directChildrenById.get(sid) ?? 0
    const isActiveSource =
      s.rawState === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting' || ownDirect > 0
    if (!isActiveSource) continue

    const visited = new Set<string>([sid])
    const queue: string[] = [...(parentIdsByChild.get(sid) ?? [])]
    while (queue.length > 0) {
      const ancId = queue.shift()!
      if (visited.has(ancId)) continue
      visited.add(ancId)
      let desc = activeDescendantsById.get(ancId)
      if (!desc) {
        desc = new Set<string>()
        activeDescendantsById.set(ancId, desc)
      }
      desc.add(sid)
      for (const nextParent of parentIdsByChild.get(ancId) ?? []) {
        if (!visited.has(nextParent)) queue.push(nextParent)
      }
    }
  }

  return sessions.map((s) => {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const directChildren = directChildrenById.get(sid) ?? 0
    const delegatedDescendants = activeDescendantsById.get(sid)?.size ?? 0
    const unreadPending = unreadDelegationsBySender.get(sid) ?? 0
    const parentPane = ps?.parentPaneKey || null
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const hasLiveParent = Boolean(
      (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) || runParentSess
    )
    const isSupervisedWorker = supervisedWorkerIds.has(sid)
    const botName = resolvedBotById.get(sid)
    const activityTitle = (ps?.activity?.title || '').trim() || undefined
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim() || undefined
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt
    const parsed = parsedPromptById.get(sid) ?? null

    const outReply = lastOutReplyById.get(sid)
    const inDeleg = lastInDelegById.get(sid)
    const launchTarget = launchTargetById.get(sid)

    const promptRequester = parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType) ? resolvePromptSender(parsed) : undefined
    const validPromptRequester =
      promptRequester && !(parsed?.mailType === 'question' && isKnownSubordinate(bareSessionId(promptRequester.id), sid))
        ? promptRequester
        : undefined
    const delegatedReviewerName =
      labelForSession(validPromptRequester) ??
      labelForSession(launchTarget) ??
      (hasLiveParent ? labelForSession(parentSess ?? runParentSess) : undefined) ??
      (!botName && (parsed || isSupervisedWorker || Boolean(outReply)) && (inDeleg || outReply)
        ? labelForSession(inDeleg?.from ?? outReply?.to)
        : undefined)

    const outReplyToIsBot = outReply ? resolvedBotById.has(bareSessionId(outReply.to.id)) : false
    const workerPreamble = prompt ? isOrcaWorkerPreamble(prompt) : false

    return {
      ...s,
      paneKey,
      activeChildCount: directChildren + delegatedDescendants + unreadPending,
      hasLiveParent,
      ...(isSupervisedWorker ? { isSupervisedWorker: true } : {}),
      ...(launchTarget
        ? { isAgentLaunchedDelegation: true, delegatedLaunchTargetSessionId: launchTarget.id }
        : {}),
      ...(botName ? { botName } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(prompt ? { prompt } : {}),
      ...(stateStartedAt ? { stateStartedAt } : {}),
      ...(parsed?.mailType ? { promptMailType: parsed.mailType } : {}),
      ...(parsed?.fromSessionId ? { promptMailFromSessionId: parsed.fromSessionId } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {})
    }
  })
}

type RawBotListRow = {
  name?: string | null
  server?: { name?: string | null; on?: string | null } | null
}

/** Collects the bot names that may own sessions in an environment (local bot list, worktree ps, and sessions). */
function collectBotNamesForEnv(
  envName: string | undefined,
  sessions: readonly LiveSession[],
  meta: EnvMeta,
  botList: readonly RawBotListRow[]
): string[] {
  const names: string[] = []
  const push = (value: string | null | undefined): void => {
    const name = (value || '').trim()
    if (!name) return
    if (names.some((existing) => existing.toLowerCase() === name.toLowerCase())) return
    names.push(name)
  }
  for (const bot of botList) {
    const serverName = (bot.server?.name || bot.server?.on || '').trim()
    if (envName ? serverName === envName : !serverName) push(bot.name)
  }
  for (const w of meta.worktrees) {
    const worktreeBot = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    push(worktreeBot)
  }
  for (const s of sessions) push(s.botName)
  return names
}

const LAUNCH_PROBE_RECENT_WINDOW_MS = 15 * 60 * 1000
const MAX_LAUNCH_PROBES_PER_POLL = 4

export function createOrcaCliAdapter(options?: OrcaCliAdapterOptions): OrcaCliAdapter {
  const launchPromptCache = new Map<string, { promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }>()
  const runJson: OrcaJsonRunner = options?.runJson ?? ((args, timeoutMs, cwd) => runOrcaJson(args, timeoutMs, cwd))
  const callJson: OrcaJsonRunner = (args, timeoutMs = 15000, cwd) => runJson(args, timeoutMs, cwd ?? tmpdir())
  const focusBudgetMs = Math.max(50, options?.focusBudgetMs ?? FOCUS_SESSION_BUDGET_MS)
  const tabFocusBudgetMs = Math.max(50, options?.tabFocusBudgetMs ?? TAB_FOCUS_BUDGET_MS)
  // The PowerShell UIA path is Windows-only. When a test injects its own `runJson`, the real UIA
  // runner is skipped unless `runUiaFocus` is also passed, so unit tests never touch the live window.
  const runUiaFocus: UiaFocusRunner | null =
    options?.runUiaFocus ?? (process.platform === 'win32' && !options?.runJson ? runWindowsUiaFocus : null)
  const COMPUTER_APP_CACHE_TTL_MS = 5 * 60 * 1000
  let cachedComputerApp: { value: string; expiresAt: number } | null = null
  const log = (message: string): void => {
    // Diagnostics only: never let logging failures disturb session listing.
    try {
      if (options?.log) {
        options.log(message)
      } else {
        console.log(`[review-board] ${message}`)
      }
    } catch {
      // ignore
    }
  }

  /**
   * Runs a CLI call with a hard ceiling even when the injected/underlying runner ignores its timeout:
   * the "去查看" path must never hang for 30-60s on slow accessibility snapshots.
   */
  async function runJsonWithin(args: string[], timeoutMs: number, cwd?: string): Promise<OrcaJsonResult> {
    const budget = Math.max(1, Math.floor(timeoutMs))
    const raced = await raceWithTimeout(runJson(args, budget, cwd ?? tmpdir()), budget + 50)
    if (raced === TIMEOUT) {
      return { ok: false, error: `Orca 命令超时（${budget}ms）：${args.slice(0, 3).join(' ')}` }
    }
    return raced
  }

  async function resolveComputerApp(deadline?: FocusDeadline): Promise<string> {
    if (cachedComputerApp && Date.now() < cachedComputerApp.expiresAt) return cachedComputerApp.value
    const remaining = deadline ? deadline.remaining() : COMPUTER_LIST_APPS_TIMEOUT_MS
    if (remaining <= 0) return cachedComputerApp?.value ?? pickOrcaComputerApp([], process.platform)
    const res = await runJsonWithin(
      ['computer', 'list-apps', '--json'],
      Math.min(COMPUTER_LIST_APPS_TIMEOUT_MS, remaining)
    )
    const apps = res.ok
      ? ((res.result as { apps?: { name?: string; bundleId?: string; isRunning?: boolean }[] } | null)?.apps ?? [])
      : []
    const picked = pickOrcaComputerApp(apps)
    // Cache failures too (with the same fallback selector) so a slow/broken list-apps is not retried on every click.
    cachedComputerApp = { value: picked, expiresAt: Date.now() + COMPUTER_APP_CACHE_TTL_MS }
    if (!res.ok) log(`computer list-apps failed (${res.error || 'unknown error'}); using app selector ${picked}`)
    return picked
  }

  /**
   * Snapshot queries for a tab title: one exact/primary query first, plus at most one short prefix query
   * for long titles (Orca ellipsizes crowded tabs). A failed/timed-out snapshot ends the attempt, so these
   * only run when the first snapshot succeeded but matched no clickable element.
   */
  function focusQueriesFor(title: string): string[] {
    if (title.length <= 14) return [title]
    const primary = title.slice(0, 24)
    const prefix = title.slice(0, 12)
    return primary === prefix ? [primary] : [primary, prefix]
  }

  async function tryClickNativeChat(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<FocusNativeChatResult> {
    const clean = title.trim()
    if (!clean) return { ok: false, error: '对话标题为空' }
    const budgetMs = Math.max(50, options?.timeoutMs ?? tabFocusBudgetMs)
    const deadline = makeFocusDeadline(budgetMs)
    const timeoutResult = (): FocusNativeChatResult => ({
      ok: false,
      timedOut: true,
      error: `切换会话标签超时（${budgetMs}ms）`
    })

    const initialDelay = Math.min(Math.max(0, options?.initialDelayMs ?? 0), deadline.remaining())
    if (initialDelay > 0) await sleep(initialDelay)
    if (deadline.expired()) return timeoutResult()

    // Fast path on Windows: talk to UI Automation directly (tree scan ~0.3s, tab invoke ~2-3s).
    // `orca computer get-app-state` snapshots take 4-20s here, so they are only a fallback.
    // Note: the fallback only makes sense when UIA quickly reported "no matching element" before the
    // snapshot; a UIA timeout means the whole tab-attempt budget is spent.
    if (runUiaFocus) {
      const uiaBudget = Math.max(150, deadline.remaining() - 100)
      let uia: UiaFocusResult | null = null
      try {
        const raced = await raceWithTimeout(runUiaFocus(clean, uiaBudget), uiaBudget + 400)
        uia = raced === TIMEOUT ? { ok: false, error: `uia_timeout:${uiaBudget}ms`, elapsedMs: uiaBudget } : raced
      } catch (err) {
        uia = { ok: false, error: `uia_failed:${(err as Error).message}` }
      }
      if (uia?.ok) return { ok: true, via: uia.via ?? 'tab' }
      const uiaError = uia?.error || 'uia_failed'
      const uiaTimedOut = /uia_timeout|timed?\s*out/i.test(uiaError)
      log(
        `uia focus failed: ${uiaError} (${uia?.elapsedMs ?? uiaBudget}ms)${
          uiaTimedOut ? '' : '; trying computer snapshot fallback'
        }`
      )
      if (uiaTimedOut) {
        return { ok: false, timedOut: true, error: `切换会话标签超时（${budgetMs}ms）` }
      }
      if (deadline.expired() || deadline.remaining() < 800) {
        return { ok: false, error: uiaError }
      }
    }

    const computerApp = await resolveComputerApp(deadline)
    if (deadline.expired()) return timeoutResult()

    const queries = focusQueriesFor(clean)
    let lastClickError: string | undefined
    for (let attempt = 0; attempt < queries.length; attempt += 1) {
      if (attempt > 0) {
        const wait = attempt === 1 ? 240 : 320
        if (deadline.remaining() <= wait) return timeoutResult()
        await sleep(wait)
      }
      if (deadline.expired()) return timeoutResult()
      const query = queries[attempt]
      // Keep enough time after the snapshot to actually click once the tab is found: up to 20% of the
      // remaining budget (capped at the click timeout), so a 10-20s snapshot plus a 27s click both fit.
      const clickReserve = Math.min(
        COMPUTER_CLICK_TIMEOUT_MS,
        Math.max(TAB_CLICK_MIN_RESERVE_MS, Math.floor(deadline.remaining() * 0.2))
      )
      const snapshotBudget = Math.min(
        COMPUTER_SNAPSHOT_TIMEOUT_MS,
        Math.max(1, deadline.remaining() - clickReserve)
      )
      const snap = await runJsonWithin(
        [
          'computer',
          'get-app-state',
          '--app',
          computerApp,
          `--query=${query}`,
          '--no-screenshot',
          '--json'
        ],
        snapshotBudget
      )
      if (!snap.ok) {
        // Fail fast: one failed/timed-out snapshot ends the attempt instead of retrying other queries.
        const timedOut = deadline.expired() || isOrcaTimeoutError(snap.error)
        return {
          ok: false,
          ...(timedOut ? { timedOut: true } : {}),
          error: timedOut ? `读取 Orca 窗口元素超时（${budgetMs}ms）` : snap.error || '无法读取 Orca 窗口元素'
        }
      }
      const treeText = (snap.result as { snapshot?: { treeText?: string } } | null)?.snapshot?.treeText || ''
      const hits = findChatElementsInTree(treeText, clean)
      if (hits.length === 0) continue

      let retryOnNextAttempt = false
      for (const hit of hits) {
        if (deadline.expired()) return timeoutResult()
        const clickArgs = [
          'computer',
          'click',
          '--app',
          computerApp,
          '--element-index',
          String(hit.index),
          '--no-screenshot',
          '--json'
        ]
        let clicked = await runJsonWithin(
          clickArgs,
          Math.min(COMPUTER_CLICK_TIMEOUT_MS, Math.max(1, deadline.remaining()))
        )
        if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error) && deadline.remaining() > 500) {
          // Explicit user click on 「去查看」 inside Orca: retry once with `--restore-window` when long title ends in `…`.
          clicked = await runJsonWithin(
            [...clickArgs, '--restore-window'],
            Math.min(COMPUTER_CLICK_TIMEOUT_MS, deadline.remaining())
          )
        }
        if (clicked.ok) {
          return { ok: true, via: hit.via }
        }
        lastClickError = clicked.error || '点击目标对话标签失败'
        if (shouldFallbackToNextClickCandidate(clicked.error)) {
          // Offscreen/unpainted virtualized element (`no clickable frame`): try remaining candidates or next retry snapshot.
          retryOnNextAttempt = true
          continue
        }
        const timedOut = deadline.expired() || isOrcaTimeoutError(clicked.error)
        return { ok: false, ...(timedOut ? { timedOut: true } : {}), error: lastClickError }
      }
      if (!retryOnNextAttempt || deadline.expired()) break
    }
    if (lastClickError) return { ok: false, error: lastClickError }
    if (deadline.expired()) return timeoutResult()
    return { ok: false, error: '未在当前窗口找到对应对话标签' }
  }

  async function probeLaunchDelegation(
    sessionId: string,
    psPrompt: string
  ): Promise<{ ok: boolean; parsed: ParsedDelegatedLaunchPrompt | null }> {
    const { environment } = parseScopedSessionId(sessionId)
    const res = await callJson(
      withEnvironment(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'], environment),
      5000,
      tmpdir()
    )
    if (!res.ok) return { ok: false, parsed: null }
    const entries = ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
    const targetPrefix = normalizeWhitespace(psPrompt).slice(0, 40)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text?.trim()) continue
      if (targetPrefix && !normalizeWhitespace(entry.text).startsWith(targetPrefix)) {
        continue
      }
      return { ok: true, parsed: parseDelegatedLaunchPrompt(entry.text) }
    }
    return { ok: true, parsed: null }
  }

  type EnvMeta = {
    worktrees: RawPsWorktree[]
    inboxMessages: RawInboxMessage[]
    workers: RawWorkerRow[]
    runs: RawRunRow[]
  }

  async function fetchEnvironmentData(envName?: string): Promise<{
    listRes: { ok: boolean; result?: unknown; error?: string }
    psRes: { ok: boolean; result?: unknown; error?: string }
    inboxRes: { ok: boolean; result?: unknown; error?: string }
    workersRes: { ok: boolean; result?: unknown; error?: string }
    runsRes: { ok: boolean; result?: unknown; error?: string }
  }> {
    const [listRes, psRes, inboxResInitial, workersRes, runsRes] = await Promise.all([
      callJson(withEnvironment(['agent', 'list', '--json'], envName)),
      callJson(withEnvironment(['worktree', 'ps', '--limit', '200', '--json'], envName)),
      callJson(withEnvironment(['orchestration', 'inbox', '--limit', '100', '--full', '--json'], envName)),
      callJson(withEnvironment(['orchestration', 'worker-list', '--limit', '100', '--full', '--json'], envName)),
      callJson(withEnvironment(['orchestration', 'run-list', '--full', '--json'], envName))
    ])
    // If `--limit 100 --full` fails transiently (e.g. oversized bodies), fall back gracefully to smaller pages.
    let inboxRes = inboxResInitial
    if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
      inboxRes = await callJson(withEnvironment(['orchestration', 'inbox', '--limit', '50', '--full', '--json'], envName))
    }
    if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
      inboxRes = await callJson(withEnvironment(['orchestration', 'inbox', '--limit', '20', '--full', '--json'], envName))
    }
    return { listRes, psRes, inboxRes, workersRes, runsRes }
  }

  function buildSessionsFromList(
    listRes: { ok: boolean; result?: unknown },
    envName?: string,
    envHostId?: string
  ): LiveSession[] {
    const rows = ((listRes.result as { agents?: RawAgentRow[] } | null)?.agents ?? []) as RawAgentRow[]
    const sessions: LiveSession[] = []
    const remote = Boolean(envName)
    for (const row of rows) {
      if (!row.orcaSessionId) continue
      const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
      sessions.push({
        id: scopedSessionId(row.orcaSessionId, envName),
        kind: row.kind === 'terminal' ? 'terminal' : 'chat',
        agent: row.agent || 'agent',
        rawState: normalizeState(row.state),
        worktreeId: row.worktreeId || '',
        workspace: row.workspace || '未分组工作区',
        repo: row.repo || '',
        paneKey: row.paneKey || '',
        title: (row.title || '').trim() || row.workspace || '未命名对话',
        lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
        updatedAt,
        activeChildCount: 0,
        hasLiveParent: false,
        ...(remote ? { host: envName, hostId: envHostId, ownership: 'remote-unverified' as const } : { ownership: 'local' as const })
      })
    }
    return sessions
  }

  function collectMeta(data: Awaited<ReturnType<typeof fetchEnvironmentData>>): EnvMeta {
    const worktrees = ((data.psRes.result as { worktrees?: RawPsWorktree[] } | null)?.worktrees ?? []) as RawPsWorktree[]
    const inboxMessages = (
      data.inboxRes.ok ? ((data.inboxRes.result as { messages?: RawInboxMessage[] } | null)?.messages ?? []) : []
    ) as RawInboxMessage[]
    const workers = (
      data.workersRes.ok ? ((data.workersRes.result as { workers?: RawWorkerRow[] } | null)?.workers ?? []) : []
    ) as RawWorkerRow[]
    const runs = (data.runsRes.ok ? ((data.runsRes.result as { runs?: RawRunRow[] } | null)?.runs ?? []) : []) as RawRunRow[]
    return { worktrees, inboxMessages, workers, runs }
  }

  function enrichOne(
    _envName: string | undefined,
    sessions: LiveSession[],
    meta: EnvMeta,
    nowMs: number,
    launchDelegations?: ReadonlyMap<string, ParsedDelegatedLaunchPrompt>
  ): LiveSession[] {
    return applyWorktreeHierarchy(
      sessions,
      meta.worktrees,
      meta.inboxMessages,
      nowMs,
      meta.workers,
      meta.runs,
      launchDelegations ?? new Map()
    )
  }

  /** Per-host bot chat title cache (one `bot chats --all` per bot per TTL). */
  const botTitleTtlMs = Math.max(0, options?.hostPoll?.botTitleTtlMs ?? DEFAULT_BOT_TITLE_TTL_MS)

  /** Fetches real chat titles for every bot in an environment (one `bot chats --all` call per bot, parallel). */
  async function attachBotChatTitles(
    envName: string | undefined,
    sessions: LiveSession[],
    meta: EnvMeta,
    botList: readonly RawBotListRow[],
    knownBotNames: readonly string[] = [],
    titleCache?: Map<string, string>,
    lastRefreshAt = 0
  ): Promise<{ sessions: LiveSession[]; refreshed: boolean }> {
    const applyCachedTitles = (list: LiveSession[]): LiveSession[] => {
      if (!titleCache || titleCache.size === 0) return list
      return list.map((s) => {
        const chatTitle = titleCache.get(s.id)
        return chatTitle && !s.chatTitle ? { ...s, chatTitle } : s
      })
    }
    const cacheFresh = Boolean(titleCache && titleCache.size > 0 && Date.now() - lastRefreshAt < botTitleTtlMs)
    if (cacheFresh) return { sessions: applyCachedTitles(sessions), refreshed: false }
    const botNames = collectBotNamesForEnv(envName, sessions, meta, botList)
    for (const name of knownBotNames) {
      if (name && !botNames.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
        botNames.push(name)
      }
    }
    if (botNames.length === 0) return { sessions: applyCachedTitles(sessions), refreshed: false }
    const results = await Promise.all(
      botNames.map(async (botName) => {
        const res = await callJson(
          withEnvironment(['bot', 'chats', '--bot', botName, '--all', '--json'], envName),
          10000,
          tmpdir()
        )
        if (!res.ok) {
          log(`bot chats failed (${envName ?? 'local'}/${botName}): ${res.error || 'unknown error'}`)
          return { botName, chats: [] as RawBotChatRow[] }
        }
        const chats = ((res.result as { chats?: RawBotChatRow[] } | null)?.chats ?? []) as RawBotChatRow[]
        return { botName, chats }
      })
    )
    if (titleCache) {
      for (const { chats } of results) {
        if (chats.length === 0) continue
        for (const [id, title] of buildBotChatTitleMap(chats, envName)) titleCache.set(id, title)
      }
    }
    let next = sessions
    for (const { chats } of results) {
      if (chats.length === 0) continue
      next = applyBotChatTitles(next, chats, envName)
    }
    return { sessions: applyCachedTitles(next), refreshed: true }
  }

  const remoteTimeoutMs = Math.max(100, options?.hostPoll?.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS)
  const backoffBaseMs = Math.max(0, options?.hostPoll?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS)
  const maxBackoffMs = Math.max(backoffBaseMs, options?.hostPoll?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)

  /** Latest per-host cache; `listSessions()` only ever waits for the local host. */
  const sessionCache: SessionListCache = {
    local: [],
    localBotChatTitles: new Map<string, string>(),
    localBotTitleRefreshAt: 0,
    remotes: {},
    remoteEnvNames: [],
    fetchedAt: 0,
    remoteGeneration: 0
  }
  const remotePollInFlight = new Map<string, Promise<void>>()

  const fetchBotList = async (): Promise<RawBotListRow[]> => {
    const res = await callJson(['bot', 'list', '--json'])
    return res.ok ? (((res.result as { bots?: RawBotListRow[] } | null)?.bots ?? []) as RawBotListRow[]) : []
  }

  const fetchEnvironmentDataWithin = (
    envName: string | undefined,
    timeoutMs: number
  ): Promise<Awaited<ReturnType<typeof fetchEnvironmentData>>> => {
    const t = Math.max(50, timeoutMs)
    return Promise.all([
      runJsonWithin(withEnvironment(['agent', 'list', '--json'], envName), t),
      runJsonWithin(withEnvironment(['worktree', 'ps', '--limit', '200', '--json'], envName), t),
      runJsonWithin(withEnvironment(['orchestration', 'inbox', '--limit', '100', '--full', '--json'], envName), t),
      runJsonWithin(withEnvironment(['orchestration', 'worker-list', '--limit', '100', '--full', '--json'], envName), t),
      runJsonWithin(withEnvironment(['orchestration', 'run-list', '--full', '--json'], envName), t)
    ]).then(([listRes, psRes, inboxRes, workersRes, runsRes]) => ({
      listRes,
      psRes,
      inboxRes,
      workersRes,
      runsRes
    }))
  }

  /** Fetches one remote host's sessions (bounded by `remoteTimeoutMs` per CLI call); rejects when the host fails. */
  const runRemoteHostFetch = async (
    env: SavedEnvironment,
    titleCache: Map<string, string>,
    lastTitleRefreshAt: number
  ): Promise<{ sessions: LiveSession[]; botTitleRefreshAt: number }> => {
    const [data, botListRes] = await Promise.all([
      fetchEnvironmentDataWithin(env.name, remoteTimeoutMs),
      runJsonWithin(withEnvironment(['bot', 'list', '--json'], env.name), remoteTimeoutMs)
    ])
    if (!data.listRes.ok) throw new Error(data.listRes.error || '读取远程对话列表失败')
    if (!data.psRes.ok) throw new Error(data.psRes.error || '读取远程后台子任务状态失败')
    const botList = botListRes.ok
      ? (((botListRes.result as { bots?: RawBotListRow[] } | null)?.bots ?? []) as RawBotListRow[])
      : []
    const sessions = buildSessionsFromList(data.listRes, env.name, env.hostId)
    const meta = collectMeta(data)
    const nowMs = Date.now()
    const enriched = enrichOne(env.name, sessions, meta, nowMs)
    const titled = await attachBotChatTitles(
      env.name,
      enriched,
      meta,
      botList,
      [...titleCache.keys()],
      titleCache,
      lastTitleRefreshAt
    )
    return {
      sessions: titled.sessions,
      botTitleRefreshAt: titled.refreshed ? nowMs : lastTitleRefreshAt
    }
  }

  /**
   * Polls one remote host in the background with timeout/backoff. Never rejects; failures keep the last
   * good snapshot and set `retryAfter` so the next poll skips the host until its backoff expires.
   */
  const pollRemoteHost = (env: SavedEnvironment, force = false): Promise<void> => {
    const existing = sessionCache.remotes[env.name]
    const now = Date.now()
    if (!force && existing && now < existing.retryAfter) return Promise.resolve()
    const active = remotePollInFlight.get(env.name)
    if (active) return active
    const task = (async () => {
      const previous = sessionCache.remotes[env.name]
      const titleCache = previous?.botChatTitles ?? new Map<string, string>()
      const lastTitleRefreshAt = previous?.botTitleRefreshAt ?? 0
      try {
        const fetched = await runRemoteHostFetch(env, titleCache, lastTitleRefreshAt)
        sessionCache.remotes[env.name] = {
          sessions: fetched.sessions.map((s) => ({
            ...s,
            host: env.name,
            hostId: env.hostId,
            ownership: 'remote-unverified' as const
          })),
          fetchedAt: Date.now(),
          retryAfter: 0,
          consecutiveFailures: 0,
          botChatTitles: titleCache,
          botTitleRefreshAt: fetched.botTitleRefreshAt
        }
      } catch (err) {
        const failures = (previous?.consecutiveFailures ?? 0) + 1
        const delay = Math.min(maxBackoffMs, backoffBaseMs * Math.max(1, failures))
        const message = (err as Error).message || 'unknown error'
        log(`remote environment ${env.name} poll failed (${failures}): ${message}`)
        sessionCache.remotes[env.name] = {
          sessions: previous?.sessions ?? [],
          fetchedAt: previous?.fetchedAt ?? 0,
          retryAfter: Date.now() + delay,
          consecutiveFailures: failures,
          lastError: message,
          botChatTitles: titleCache,
          botTitleRefreshAt: lastTitleRefreshAt
        }
      }
    })()
    remotePollInFlight.set(env.name, task)
    void task.finally(() => {
      if (remotePollInFlight.get(env.name) === task) remotePollInFlight.delete(env.name)
    })
    return task
  }

  /** Remote sessions from the last good cache, in saved-environment order. */
  const cachedRemoteSessions = (): LiveSession[] => {
    const out: LiveSession[] = []
    const seen = new Set<string>()
    const push = (name: string): void => {
      const snap = sessionCache.remotes[name]
      if (!snap) return
      for (const s of snap.sessions) {
        if (seen.has(s.id)) continue
        seen.add(s.id)
        out.push(s)
      }
    }
    for (const name of sessionCache.remoteEnvNames) push(name)
    for (const name of Object.keys(sessionCache.remotes)) push(name)
    return out
  }

  const readLocalCache = (): SessionListCache => ({
    local: [...sessionCache.local],
    localBotChatTitles: new Map(sessionCache.localBotChatTitles),
    localBotTitleRefreshAt: sessionCache.localBotTitleRefreshAt,
    remotes: Object.fromEntries(
      Object.entries(sessionCache.remotes).map(([name, snap]) => [
        name,
        { ...snap, sessions: [...snap.sessions], botChatTitles: new Map(snap.botChatTitles) }
      ])
    ),
    remoteEnvNames: [...sessionCache.remoteEnvNames],
    fetchedAt: sessionCache.fetchedAt,
    remoteGeneration: sessionCache.remoteGeneration
  })

  /** Signature of the cached remote session data; fetchedAt/backoff changes alone do not count as a change. */
  /** Signature of the cached remote session data; fetchedAt/backoff changes alone do not count as a change. */
  const remoteSignature = (): string =>
    JSON.stringify(
      Object.entries(sessionCache.remotes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, snap]) => [
          name,
          snap.sessions.map((s) => [
            s.id,
            s.rawState,
            s.updatedAt,
            s.title,
            s.chatTitle ?? '',
            s.lastAssistantMessage,
            s.activeChildCount ?? 0
          ])
        ])
    )

  const refreshRemoteHosts = async (force = false): Promise<{ changed: boolean }> => {
    const envRes = await runJsonWithin(['environment', 'list', '--json'], remoteTimeoutMs)
    if (!envRes.ok) {
      log(`environment list failed: ${envRes.error || 'unknown error'}`)
      return { changed: false }
    }
    const saved = parseSavedEnvironments(envRes.result)
    const before = remoteSignature()
    sessionCache.remoteEnvNames = saved.map((env) => env.name)
    for (const name of Object.keys(sessionCache.remotes)) {
      if (!saved.some((env) => env.name === name)) delete sessionCache.remotes[name]
    }
    await Promise.all(saved.map((env) => pollRemoteHost(env, force)))
    const after = remoteSignature()
    const changed = before !== after
    if (changed) sessionCache.remoteGeneration += 1
    return { changed }
  }

  const adapter: OrcaCliAdapter = {
    getCachedSessions(): SessionListCache {
      return readLocalCache()
    },
    async refreshRemoteHosts(force = false): Promise<{ changed: boolean }> {
      return refreshRemoteHosts(force)
    },

    isRemoteRefreshInFlight(): boolean {
      return remotePollInFlight.size > 0
    },

    async listSessions(): Promise<LiveSession[]> {
      const [localData, localBotList] = await Promise.all([fetchEnvironmentData(), fetchBotList()])
      if (!localData.listRes.ok) throw new Error(localData.listRes.error || '读取对话列表失败')
      if (!localData.psRes.ok) throw new Error(localData.psRes.error || '读取后台子任务状态失败')

      const localSessions = buildSessionsFromList(localData.listRes)
      const localMeta = collectMeta(localData)

      // Prune stale cache entries for closed local sessions.
      const liveLocalIds = new Set<string>()
      for (const s of localSessions) liveLocalIds.add(s.id)
      for (const cachedId of launchPromptCache.keys()) {
        if (!liveLocalIds.has(cachedId)) launchPromptCache.delete(cachedId)
      }

      // Local enrichment runs on every poll (fast); launch prompt probing is best-effort within the same poll.
      const nowMs = Date.now()
      const localEnriched = enrichOne(undefined, localSessions, localMeta, nowMs)
      const launchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
      const probeQueue: { sid: string; prompt: string; promptKey: string }[] = []
      for (const s of localEnriched) {
        const sid = s.id
        if (s.kind !== 'chat' || s.botName || s.promptMailType || s.isDispatchedWorkerPrompt || s.isSupervisedWorker) {
          continue
        }
        const prompt = (s.prompt || '').trim()
        if (!prompt || s.isAgentLaunchedDelegation) continue
        const promptKey = normalizeWhitespace(prompt)
        const cached = launchPromptCache.get(sid)
        if (cached && cached.promptKey === promptKey) {
          if (cached.parsed) launchDelegations.set(sid, cached.parsed)
          continue
        }
        const isActiveOrRecent =
          s.rawState === 'working' || (s.updatedAt > 0 && nowMs - s.updatedAt <= LAUNCH_PROBE_RECENT_WINDOW_MS)
        if (isActiveOrRecent && probeQueue.length < MAX_LAUNCH_PROBES_PER_POLL) {
          probeQueue.push({ sid, prompt, promptKey })
        }
      }
      if (probeQueue.length > 0) {
        const probed = await Promise.all(
          probeQueue.map(async (item) => ({
            ...item,
            outcome: await probeLaunchDelegation(item.sid, item.prompt)
          }))
        )
        for (const res of probed) {
          if (res.outcome.ok) {
            launchPromptCache.set(res.sid, { promptKey: res.promptKey, parsed: res.outcome.parsed })
          }
          if (res.outcome.parsed) launchDelegations.set(res.sid, res.outcome.parsed)
        }
      }
      const localFinal = launchDelegations.size > 0
        ? enrichOne(undefined, localSessions, localMeta, nowMs, launchDelegations)
        : localEnriched
      const localTitled = await attachBotChatTitles(
        undefined,
        localFinal,
        localMeta,
        localBotList,
        [...sessionCache.localBotChatTitles.keys()],
        sessionCache.localBotChatTitles,
        sessionCache.localBotTitleRefreshAt
      )
      if (localTitled.refreshed) sessionCache.localBotTitleRefreshAt = nowMs
      sessionCache.local = localTitled.sessions.map((s) => ({ ...s, ownership: 'local' as const }))
      sessionCache.fetchedAt = nowMs

      // Kick off remote polling in the background; this poll returns local + last cached remote sessions
      // immediately so offline/paired hosts never block local refreshes or actions.
      void refreshRemoteHosts(false)
        .then((res) => {
          if (res.changed) options?.onRemoteUpdated?.()
        })
        .catch(() => undefined)
      return [...sessionCache.local, ...cachedRemoteSessions()]
    },

    async focusBotChat(
      botName: string,
      sessionId: string,
      environment?: string,
      options?: FocusBotChatOptions
    ): Promise<{ ok: boolean; focused?: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = bareSessionId(sessionId).replace(/^chat:/, '').replace(/^orca_session_id:/, '').trim()
      if (!bot || !bareId) return { ok: false, error: '缺少 bot 名称或会话编号' }
      const env = environment ?? parseScopedSessionId(sessionId).environment
      const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 10000, 10000))
      const res = await runJsonWithin(
        withEnvironment(['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'], env),
        timeoutMs
      )
      if (!res.ok) {
        return { ok: false, error: res.error || '打开 bot 对话失败' }
      }
      const focused = (res.result as { focused?: boolean } | null)?.focused
      // A headless paired Orca server (`orca serve`) has no desktop window to focus, so the CLI reports
      // focused:false even though it opened/updated the chat tab. Treat that as "opened" and let callers
      // show the workspace in the local window when possible.
      return { ok: true, ...(focused === false ? { focused: false } : { focused: true }) }
    },

    async focusNativeChatTab(
      title: string,
      options?: FocusNativeChatOptions
    ): Promise<FocusNativeChatResult> {
      return tryClickNativeChat(title, options)
    },

    async focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }> {
      const deadline = makeFocusDeadline(focusBudgetMs)
      const env = session.host ?? parseScopedSessionId(session.id).environment
      if (env) {
        // Remote sessions: open the paired bot chat via `--environment`, then try to show that workspace
        // in this local Orca window through the plugin host API (workspace.list / workspace.open), and
        // finally focus the matching tab with `computer click` (which also runs against this local window).
        // The remote Orca may be headless (`orca serve`), so a `focused:false` reply is expected there.
        const remoteStart = Date.now()
        const since = (): number => Date.now() - remoteStart
        let remoteChatOpened = false
        const bridge = options?.host
        // Bot home folders can be opened directly by `folder:<id>`; skip the slow `workspace.list` call
        // unless a non-folder session actually needs its workspace resolved.
        const needsWorkspaceList = !/^(?:folder:|id:|identity:|path:)/.test((session.worktreeId || '').trim())
        const botBudget = Math.min(2500, deadline.remaining())
        const botPromise: Promise<{ ok: boolean; focused?: boolean; error?: string } | null> =
          session.botName && botBudget > 300
            ? adapter.focusBotChat(session.botName, session.id, env, { timeoutMs: botBudget }).then((res) => {
                remoteChatOpened = res.ok
                if (res.ok && res.focused !== false) {
                  return res
                }
                log(
                  `remote focusBotChat (${env}/${session.botName}/${session.id}): ${
                    res.ok ? 'opened but not focused (remote is headless or unfocused)' : res.error || 'failed'
                  } (${since()}ms)`
                )
                return res
              })
            : session.botName
              ? (log(`remote focusBotChat skipped (${env}/${session.botName}): focus budget exhausted`), Promise.resolve(null))
              : Promise.resolve(null)
        const workspacesPromise: Promise<HostWorkspaceRow[] | null> =
          bridge && needsWorkspaceList
            ? raceWithTimeout(
                bridge.listWorkspaces(),
                Math.min(2500, Math.max(1, deadline.remaining()))
              ).then(
                (listed) => (listed === TIMEOUT ? null : listed),
                (err) => {
                  log(`remote workspace.list failed (${env}/${session.workspace}): ${(err as Error).message}`)
                  return null
                }
              )
            : Promise.resolve(null)
        const [botRes, workspaces] = await Promise.all([botPromise, workspacesPromise])
        if (botRes?.ok && botRes.focused !== false) {
          return { ok: true, message: `已在 ${env} 的 Orca 中打开该 Bot 对话` }
        }
        if (session.kind === 'terminal' && session.paneKey && deadline.remaining() > 500) {
          const list = await runJsonWithin(
            withEnvironment(['terminal', 'list', '--json'], env),
            Math.min(2500, deadline.remaining())
          )
          if (list.ok) {
            const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
            const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
            if (hit?.handle && deadline.remaining() > 300) {
              const sw = await runJsonWithin(
                withEnvironment(['terminal', 'switch', '--terminal', hit.handle, '--json'], env),
                Math.min(2500, deadline.remaining())
              )
              if (sw.ok && !remoteChatOpened) {
                return { ok: true, message: `已在 ${env} 的 Orca 中打开该终端` }
              }
            }
          }
        }
        // Show the workspace in the local Orca window when this window knows the workspace (or for bot home folders,
        // which `workspace.open` resolves by `folder:<id>` even on paired hosts).
        let openedLocally = false
        if (bridge) {
          try {
            const workspaceId = pickWorkspaceIdForSession(session, workspaces ?? [])
            if (workspaceId) {
              const openBudget = Math.min(3000, Math.max(500, deadline.remaining() - 1200))
              const opened = await raceWithTimeout(bridge.openWorkspace(workspaceId), openBudget)
              if (opened === TIMEOUT) {
                log(`remote workspace.open timed out (${env}/${session.workspace} -> ${workspaceId}) (${since()}ms)`)
              } else {
                openedLocally = true
                log(`remote workspace.open ok (${env}/${session.workspace} -> ${workspaceId}) (${since()}ms)`)
              }
            } else {
              log(
                `remote workspace.open skipped (${env}/${session.workspace}): no matching workspace on this window (${
                  workspaces?.length ?? 0
                } listed)`
              )
            }
          } catch (err) {
            log(`remote workspace.open failed (${env}/${session.workspace}): ${(err as Error).message}`)
          }
        }
        if (openedLocally) {
          // After opening the workspace, click the single most likely chat tab in the local window (the real
          // chat title from `orca bot chats`, or `主聊天` for Home). Fail fast within the remaining time budget
          // instead of retrying every candidate title, so the panel never blocks for a minute.
          const candidateTitles = buildChatFocusCandidates(session)
          const primary = candidateTitles[0]
          const remaining = deadline.remaining()
          if (primary && remaining > 400) {
            const jumped = await tryClickNativeChat(primary, {
              initialDelayMs: 350,
              timeoutMs: Math.min(tabFocusBudgetMs, remaining)
            })
            const attempted = [`${primary}${jumped.ok ? ` (via ${jumped.via || 'tab'})` : ''}`]
            if (jumped.ok) {
              log(
                `remote focusNativeChatTab ok (${env}/${primary} via ${jumped.via || 'tab'}) (${since()}ms)`
              )
              return { ok: true, message: `已在本机 Orca 切到 ${env} 的会话「${primary}」` }
            }
            log(
              `remote focusNativeChatTab failed (${env}/${primary}): ${
                jumped.error || 'not found'
              } (${since()}ms)`
            )
            log(`remote focusNativeChatTab candidates tried (${env}): ${attempted.join(' | ')}`)
            if (jumped.timedOut || deadline.expired()) {
              return {
                ok: true,
                message: `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，但切换会话标签超时，请手动点击「${sessionDisplayTitle(
                  session
                )}」标签`
              }
            }
          } else {
            log(
              `remote focusNativeChatTab skipped (${env}/${primary || '(none)'}): focus budget exhausted`
            )
          }
          return {
            ok: true,
            message: remoteChatOpened
              ? `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，请点击「${sessionDisplayTitle(
                  session
                )}」标签查看`
              : `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，请在其中点击「${sessionDisplayTitle(
                  session
                )}」标签查看`
          }
        }
        if (session.worktreeId) {
          const wtSelector = /^(?:folder:|id:|identity:|name:|path:)/.test(session.worktreeId)
            ? session.worktreeId
            : `id:${session.worktreeId}`
          const act =
            deadline.remaining() > 500
              ? await runJsonWithin(
                  withEnvironment(['worktree', 'activate', '--worktree', wtSelector, '--json'], env),
                  Math.min(3000, deadline.remaining())
                )
              : { ok: false, error: 'focus budget exhausted' }
          if (act.ok && !remoteChatOpened) {
            return {
              ok: true,
              message: `已通知 ${env} 的 Orca 打开工作区「${session.workspace}」，请在那边的 Orca 里查看「${session.title}」`
            }
          }
        }
        if (remoteChatOpened) {
          return {
            ok: true,
            message: `已在 ${env} 上打开该对话，但本机窗口无法切到它的工作区「${session.workspace}」；可在 Orca 的 ${env} 工作区里查看「${session.title}」`
          }
        }
        return { ok: false, message: `这是 ${env} 上的会话，请在 ${env} 的 Orca 窗口里查看「${session.title}」` }
      }

      if (session.botName) {
        const res = await adapter.focusBotChat(session.botName, session.id, undefined, {
          timeoutMs: Math.min(4000, deadline.remaining())
        })
        if (res.ok && res.focused !== false) return { ok: true }
      }
      if (session.kind === 'terminal' && session.paneKey && deadline.remaining() > 500) {
        const list = await runJsonWithin(['terminal', 'list', '--json'], Math.min(2500, deadline.remaining()))
        if (list.ok) {
          const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
          const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (hit?.handle && deadline.remaining() > 300) {
            const sw = await runJsonWithin(
              ['terminal', 'switch', '--terminal', hit.handle, '--json'],
              Math.min(2500, deadline.remaining())
            )
            if (sw.ok) return { ok: true }
          }
        }
      }
      if (session.kind === 'chat' && deadline.remaining() > 800) {
        const jumped = await tryClickNativeChat(session.title, {
          timeoutMs: Math.min(tabFocusBudgetMs, deadline.remaining())
        })
        if (jumped.ok) return { ok: true }
        if (jumped.timedOut || deadline.expired()) {
          return {
            ok: true,
            message: `已打开工作区「${session.workspace}」，但切换会话标签超时，请手动点击「${session.title}」标签`
          }
        }
      }
      if (!session.worktreeId) {
        return { ok: false, message: `请在左侧栏点击工作区「${session.workspace}」中的「${session.title}」` }
      }
      const wtSelector = /^(?:folder:|id:|identity:|name:|path:)/.test(session.worktreeId)
        ? session.worktreeId
        : `id:${session.worktreeId}`
      const act =
        deadline.remaining() > 500
          ? await runJsonWithin(['worktree', 'activate', '--worktree', wtSelector, '--json'], Math.min(2500, deadline.remaining()))
          : { ok: false, error: 'focus budget exhausted' }
      if (!act.ok) {
        return {
          ok: false,
          message: `未能自动切到该标签，请在左侧栏打开「${session.workspace}」中的「${session.title}」`
        }
      }
      if (session.kind === 'chat' && deadline.remaining() > 500) {
        const jumped = await tryClickNativeChat(session.title, {
          initialDelayMs: 180,
          timeoutMs: Math.min(tabFocusBudgetMs, deadline.remaining())
        })
        if (jumped.ok) return { ok: true }
      }
      return { ok: true, message: `已打开工作区「${session.workspace}」，点击「${session.title}」即可` }
    },

    async sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }> {
      const body = text.trim()
      if (!body) return { ok: false, message: '请输入回复内容' }
      if (session.kind !== 'chat') {
        return { ok: false, message: '终端类智能体请点击「去查看」后在终端中回复' }
      }
      const env = session.host ?? parseScopedSessionId(session.id).environment
      const res = await callJson(
        withEnvironment(
          ['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`],
          env
        ),
        20000
      )
      if (!res.ok) {
        return { ok: false, message: res.error || '发送回复失败' }
      }
      return { ok: true, message: env ? `已发送回复到 ${env}，状态已切回进行中` : '已发送回复，状态已切回进行中' }
    },

    async readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }> {
      const env = parseScopedSessionId(sessionId).environment
      const res = await callJson(
        withEnvironment(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'], env)
      )
      if (!res.ok) {
        return { ok: false, text: '', error: res.error || '读取对话记录失败' }
      }
      const entries = ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) {
          const full = entry.text.trim()
          // Stay safely below Orca's 16 KiB per-text render cap (UTF-8 Chinese chars are 3 bytes).
          const maxChars = 4000
          if (full.length > maxChars) {
            return {
              ok: true,
              text: `${full.slice(0, maxChars).trimEnd()}\n\n...（完整回复较长，请点击「去查看」回到原对话阅读全文）`
            }
          }
          return { ok: true, text: full }
        }
      }
      return { ok: true, text: '暂未读到助手正文回复。' }
    }
  }
  return adapter
}
