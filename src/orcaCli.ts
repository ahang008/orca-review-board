// Local Orca CLI adapter for reading live sessions across all workspaces,
// switching directly into a specific native chat tab or terminal, reading full last reply, and sending quick replies.
import { createProjectBindingReader, createTurnOwnerReader, uuid, type ProjectBindings } from './turnOwner'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotItemLink, DispatchContext } from './turnOwner'
import { isProjectSession, type CoordinatorDeliverable, type LiveSession, type RawAgentState } from './protocol'
import { findSessionWorkspaces, workspaceMatchesId, type WorkspaceRow } from './workspaceMatch'

export interface FocusNativeChatOptions {
  initialDelayMs?: number
  /** Hard time budget for this tab click attempt in ms (defaults to `tabFocusBudgetMs`). */
  timeoutMs?: number
  /** Cooperative cancellation check (returns true on timeout, newer click, or worker dispose). */
  isCancelled?: () => boolean
  verifyWorkspace?: () => Promise<boolean>
  otherTitles?: string[]
  otherWorkspaceTitles?: string[]
  /** Unique among all live chats with this name. Never logged or sent outside the host. */
  uniquePreview?: string
}

export interface FocusSessionOptions {
  /** Cooperative cancellation check (returns true on timeout, newer click, or worker dispose). */
  isCancelled?: () => boolean
  /** Live sessions across local & paired hosts for same-workspace / cross-workspace duplicate-title checks. */
  peerSessions?: readonly LiveSession[]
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

export interface OrcaJsonResult {
  ok: boolean
  result?: unknown
  error?: string
  errorCode?: string
  errorReason?: string
  invalidJson?: boolean
}

export type OrcaJsonRunner = (args: string[], timeoutMs?: number, cwd?: string) => Promise<OrcaJsonResult>

export interface SavedEnvironment {
  name: string
  id?: string
  hostId: string
}

export interface OrcaCliHostBridge {
  listWorkspaces(): Promise<{ workspaces: WorkspaceRow[]; truncated: boolean }>
  openWorkspace(workspaceId: string): Promise<{ opened?: boolean } | void>
  readWorkspaceContext?(): Promise<{ workspaceId?: string; displayName?: string; branch?: string } | null | undefined>
}

export interface RemoteHostSnapshot {
  sessions: LiveSession[]
  fetchedAt: number
  retryAfter: number
  consecutiveFailures: number
  lastError?: string
  botChatTitles: Map<string, string>
  botTitleRefreshAt: number
}

export interface SessionListCache {
  local: LiveSession[]
  localBotChatTitles: Map<string, string>
  localBotTitleRefreshAt: number
  remotes: Record<string, RemoteHostSnapshot>
  remoteEnvNames: string[]
  fetchedAt: number
  remoteGeneration: number
}

export interface HostPollPolicy {
  timeoutMs?: number
  backoffBaseMs?: number
  maxBackoffMs?: number
  botTitleTtlMs?: number
}

export interface OrcaCliAdapterOptions {
  log?: (message: string) => void
  host?: OrcaCliHostBridge
  runJson?: OrcaJsonRunner
  focusBudgetMs?: number
  tabFocusBudgetMs?: number
  hostPoll?: HostPollPolicy
  onRemoteUpdated?: () => void
  /** Test hook: disable automatic background remote polling inside `listSessions()`. */
  disableBackgroundRemotePoll?: boolean
}

export interface SendReplyResult {
  ok: boolean
  message?: string
  requestId?: string
  messageId?: string
  uncertain?: boolean
}

export interface ListSessionsOptions {
  includeBotDelegatedDeliverables?: boolean
}

export interface OrcaCliAdapter {
  listSessions(
    pendingQuickReplyOpIds?: ReadonlyMap<string, string>,
    tracked?: ReadonlySet<string>,
    options?: ListSessionsOptions
  ): Promise<LiveSession[]>
  getCachedSessions?(): SessionListCache
  refreshRemoteHosts?(force?: boolean): Promise<{ changed: boolean }>
  isRemoteRefreshInFlight?(): boolean
  dispose?(): void
  focusSession(session: LiveSession, options?: FocusSessionOptions): Promise<{ ok: boolean; message?: string }>
  focusBotChat(
    botName: string,
    sessionId: string,
    environment?: string,
    options?: FocusBotChatOptions
  ): Promise<{ ok: boolean; focused?: boolean; error?: string }>
  focusNativeChatTab(title: string, options?: FocusNativeChatOptions): Promise<FocusNativeChatResult>
  sendReply(session: LiveSession, text: string): Promise<SendReplyResult>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
  /** Shows this plugin's own panel in the right sidebar via `orca plugin open`. */
  openOwnPanel(panelId: string): Promise<{ ok: boolean; error?: string }>
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
/** The manifest's `id`; the installed plugin key is `<publisher>.<id>`. */
const PLUGIN_ID = 'review-board'
const DEFAULT_REMOTE_TIMEOUT_MS = 8_000
const DEFAULT_BACKOFF_BASE_MS = 5_000
const DEFAULT_MAX_BACKOFF_MS = 120_000
const DEFAULT_BOT_TITLE_TTL_MS = 60_000
export const FOCUS_SESSION_BUDGET_MS = 35_000
export const TAB_FOCUS_BUDGET_MS = 14_000
const COMPUTER_SNAPSHOT_TIMEOUT_MS = 8_000
const COMPUTER_CLICK_TIMEOUT_MS = 8_000
const TAB_CLICK_MIN_RESERVE_MS = 1_000

export interface ListedPluginEntry {
  pluginKey?: string
  status?: string
  isDev?: boolean
  needsReconsent?: boolean
  panels?: { id?: string }[]
  source?: { kind?: string; reference?: string | null } | null
}

export interface PickOwnPluginKeyOptions {
  envPluginKey?: string | null
  runtimePath?: string | null
}

function normalizePathForMatch(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '')
}

function detectRuntimePath(): string | null {
  try {
    return typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? fileURLToPath(import.meta.url)
      : null
  } catch {
    return null
  }
}

/**
 * Resolves this plugin's own `<publisher>.review-board` key from `orca plugin list --json`.
 * Pure helper so co-installed dev (`local.review-board`) and Git (`ahang008.review-board`) builds
 * and disabled/pending/reconsent states are deterministic and thoroughly unit-tested.
 */
export function pickOwnPluginKey(
  plugins: readonly ListedPluginEntry[],
  panelId: string,
  options: PickOwnPluginKeyOptions = {}
): { ok: true; pluginKey: string } | { ok: false; error: string } {
  const cleanPanelId = panelId.trim()
  if (!cleanPanelId) return { ok: false, error: '面板编号为空' }
  const suffix = `.${PLUGIN_ID}`
  const mine = plugins.filter((plugin) => {
    const key = plugin.pluginKey?.trim() || ''
    return key.length > suffix.length && key.endsWith(suffix) && Boolean(plugin.panels?.some((panel) => panel.id === cleanPanelId))
  })
  if (mine.length === 0) return { ok: false, error: '在插件列表里没找到对话审查看板' }

  const eligible = mine.filter(
    (plugin) => (plugin.status === 'running' || plugin.status === 'idle') && plugin.needsReconsent !== true
  )
  if (eligible.length === 0) return { ok: false, error: '对话审查看板当前未启用或待确认授权' }
  if (eligible.length === 1) return { ok: true, pluginKey: eligible[0].pluginKey!.trim() }

  const running = eligible.filter((plugin) => plugin.status === 'running')
  const candidates = running.length > 0 ? running : eligible
  if (candidates.length === 1) return { ok: true, pluginKey: candidates[0].pluginKey!.trim() }

  const envKey = options.envPluginKey?.trim()
  if (envKey) {
    const envHit = candidates.find((plugin) => plugin.pluginKey?.trim() === envKey)
    if (envHit?.pluginKey) return { ok: true, pluginKey: envHit.pluginKey.trim() }
  }

  const runtimeRaw = options.runtimePath?.trim()
  if (runtimeRaw) {
    const normRuntime = normalizePathForMatch(runtimeRaw)
    const refHits = candidates.filter((plugin) => {
      const ref = plugin.source?.reference?.trim()
      if (!ref || (!ref.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(ref))) return false
      const normRef = normalizePathForMatch(ref)
      return normRuntime === normRef || normRuntime.startsWith(`${normRef}/`)
    })
    if (refHits.length === 1 && refHits[0].pluginKey) {
      return { ok: true, pluginKey: refHits[0].pluginKey.trim() }
    }
    const segments = normRuntime.split('/')
    const segHits = candidates.filter((plugin) => {
      const key = plugin.pluginKey?.trim()
      return Boolean(key && segments.includes(key))
    })
    if (segHits.length === 1 && segHits[0].pluginKey) {
      return { ok: true, pluginKey: segHits[0].pluginKey.trim() }
    }
    // Dev builds (`isDev: true`) omit `source` in real `orca plugin list --json` and run from a local checkout
    // whose path does not include `<pluginKey>`. When path checks matched no installed build, pick the unique dev build.
    const devCandidates = candidates.filter((plugin) => plugin.isDev === true)
    if (devCandidates.length === 1 && devCandidates[0].pluginKey) {
      return { ok: true, pluginKey: devCandidates[0].pluginKey.trim() }
    }
  }

  const preferred =
    candidates.find((plugin) => plugin.pluginKey?.trim() === `ahang008.${PLUGIN_ID}`) ??
    candidates.find((plugin) => plugin.pluginKey?.trim() === `local.${PLUGIN_ID}`) ??
    candidates[0]
  return { ok: true, pluginKey: preferred.pluginKey!.trim() }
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

function runOrcaJson(args: string[], timeoutMs = 15000, cwd?: string): Promise<OrcaJsonResult> {
  const exe = resolveOrcaExecutable()
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      { cwd: cwd ?? tmpdir(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: cleanCliEnv() },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as {
              ok?: boolean
              result?: unknown
              error?: { code?: string; message?: string; data?: { reason?: string } }
            }
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false) {
                const reason =
                  typeof parsed.error?.data?.reason === 'string' ? parsed.error.data.reason : undefined
                resolve({
                  ok: false,
                  ...(typeof parsed.error?.code === 'string' ? { errorCode: parsed.error.code } : {}),
                  ...(reason ? { errorReason: reason } : {}),
                  error: parsed.error?.message || stderr.trim() || 'Orca 命令执行失败'
                })
                return
              }
              if (!('result' in parsed) && parsed.ok !== true) {
                resolve({ ok: false, error: stderr.trim() || 'Orca 命令返回结构缺少结果字段', invalidJson: true })
                return
              }
              resolve({ ok: true, ...('result' in parsed ? { result: parsed.result } : {}) })
              return
            }
          } catch {
            resolve({
              ok: false,
              error: stderr.trim() || (err ? err.message : 'Orca 命令返回非法的 JSON 输出'),
              invalidJson: true
            })
            return
          }
        }
        if (err) {
          const e = err as Error & { killed?: boolean; signal?: string | null; code?: string | number | null }
          const raw = stderr.trim() || e.message || '无法连接 Orca 运行时'
          const firstLine = raw.split(/\r?\n/).find((line) => line.trim())?.trim() || 'Orca 命令执行失败'
          const timedOut =
            e.killed === true || e.signal === 'SIGTERM' || e.code === 'ETIMEDOUT' || /timed?\s*out/i.test(raw)
          resolve({
            ok: false,
            error: timedOut
              ? `Orca 命令超时（${timeoutMs}ms）：${args.slice(0, 3).join(' ')}`
              : firstLine.slice(0, 240)
          })
          return
        }
        resolve({ ok: false, error: stderr.trim() || 'Orca 命令返回为空', invalidJson: true })
      }
    )
  })
}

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

/** Composes a stable session id: local sessions keep their raw id, remote sessions use `env:<name>/<id>`. */
export function scopedSessionId(id: string, environment?: string | null): string {
  const env = (environment || '').trim()
  if (!env || env.toLowerCase() === 'local') return id
  return `env:${encodeURIComponent(env)}/${id}`
}

/** Splits `env:<name>/<id>` back into its remote environment name and raw session id. */
export function parseScopedSessionId(id: string): { environment?: string; rawId: string } {
  const m = (id || '').match(/^env:([^/]+)\/(.+)$/)
  if (!m) return { rawId: id }
  try {
    return { environment: decodeURIComponent(m[1]), rawId: m[2] }
  } catch {
    return { environment: m[1], rawId: m[2] }
  }
}

export function formatSessionRef(sessionId: string): string {
  const { rawId } = parseScopedSessionId(sessionId)
  const bare = rawId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
  return `orca_session_id:${bare}`
}

export function withEnvironment(args: string[], environment?: string | null): string[] {
  const env = (environment || '').trim()
  if (!env) return args
  return [...args, '--environment', env]
}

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

export function parseSavedEnvironments(raw: unknown): SavedEnvironment[] {
  const list = (raw as { environments?: { id?: string | null; name?: string | null }[] } | null)?.environments ?? []
  const out: SavedEnvironment[] = []
  for (const env of list) {
    const name = (env?.name || '').trim()
    if (!name || name.toLowerCase() === 'local') continue
    if (out.some((existing) => existing.name === name)) continue
    const id = (env?.id || '').trim()
    out.push({
      name,
      ...(id ? { id } : {}),
      hostId: id ? `runtime:${encodeURIComponent(id)}` : `runtime:${encodeURIComponent(name)}`
    })
  }
  return out
}

export type RawBotChatRow = {
  id?: string | null
  title?: string | null
  home?: boolean
  closed?: boolean
}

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

export function botChatLabel(chatTitle: string | null | undefined): string {
  const clean = (chatTitle || '').trim()
  if (!clean || /^home$/i.test(clean)) return ''
  return clean
}

export function sessionDisplayTitle(
  session: Pick<LiveSession, 'chatTitle' | 'title' | 'workspace'>
): string {
  const chatTitle = botChatLabel(session.chatTitle)
  if (chatTitle) return chatTitle
  return (session.title || session.workspace || '未命名对话').trim()
}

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

/**
 * Picks a unique workspace id from local `workspace.list` for a remote paired session using strict
 * `workspaceMatch` + host isolation (never opens a workspace owned by another host).
 * Paired Bot home folders absent from this window's listing may still open by `folder:<id>` unless
 * explicitly owned by another host.
 */
export function pickWorkspaceIdForSession(
  session: Pick<LiveSession, 'worktreeId' | 'workspace' | 'repo' | 'hostId' | 'host'>,
  workspaces: readonly WorkspaceRow[],
  truncated = false
): string | null {
  const allRows = workspaces.filter((w): w is WorkspaceRow => Boolean(w && w.id))
  const sessionHost = (session.hostId || '').trim() || (session.host ? `runtime:${session.host}` : '')
  const wt = (session.worktreeId || '').trim()
  let rows = [...allRows]
  let otherHostRowsOnly = false
  if (sessionHost) {
    const matchesHost = (w: WorkspaceRow): boolean => {
      const rowHost = (w.hostId || '').trim()
      if (!rowHost) return false
      return rowHost === sessionHost || Boolean(session.host && rowHost === session.host)
    }
    const explicit = rows.filter(matchesHost)
    const unknownHost = rows.filter((w) => !(w.hostId || '').trim())
    const sameHost = explicit.length > 0 ? explicit : unknownHost
    if (sameHost.length === 0 && allRows.length > 0) otherHostRowsOnly = true
    rows = sameHost
  }
  const matches = findSessionWorkspaces(rows, truncated, {
    worktreeId: session.worktreeId,
    workspace: session.workspace,
    repo: session.repo,
    ...(sessionHost ? { hostId: sessionHost } : {})
  })
  if (matches.length === 1) {
    const target = matches[0]
    if (allRows.filter((w) => w.id === target.id).length === 1) {
      return target.id
    }
    return null
  }
  if (wt.startsWith('folder:')) {
    if (otherHostRowsOnly && allRows.some((w) => w.id === wt)) return null
    if (allRows.some((w) => w.id === wt && w.hostId && sessionHost && w.hostId !== sessionHost && w.hostId !== session.host)) {
      return null
    }
    return wt
  }
  return null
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

// A sidebar preview or a longer, similar title is not a match. A visibly shortened
// label is usable only when its entire visible prefix identifies one live chat.
export function findChatElementsInTree(
  treeText: string,
  title: string,
  options: FocusNativeChatOptions = {}
): { index: number; via: 'tab' | 'sidebar' }[] {
  const name = title.trim()
  if (!name || !treeText) return []
  const entries: { index: number; via: 'tab' | 'sidebar'; shortened: boolean }[] = []
  const status = /^(?:(?:未读的代理完成|完成|工作中|未读|等待中|已完成|运行中|待处理|Working|Done|Unread|·)\s+)+/i
  for (const line of treeText.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(sortable|outline row)\s+(.+)$/)
    if (!match) continue
    const via = match[2] === 'sortable' ? 'tab' : 'sidebar'
    const label = match[3].trim()
    let visible: string
    if (via === 'tab') {
      const close = label.match(/(?:^|\s)(?:关闭选项卡|Close tab)\s+(.+)$/i)
      visible = close?.[1] ?? label.replace(/,\s*(?:主聊天|Home Chat|支线聊天|Side chat).*$/i, '')
        .replace(/\s+(?:关闭选项卡|Close tab)$/i, '').replace(status, '')
    } else {
      const row = label.split(/(?:^|,\s*)Text:\s*/).at(-1)!.replace(status, '')
      visible = row.split(/\s+-\s+/)[0].replace(/\s+\S+\s+\d+[smhd]$/i, '')
    }
    const shortened = visible !== name
    const prefix = visible.replace(/(?:…|\.\.\.)$/, '')
    if (shortened && (prefix === visible || prefix.length < 8 || !name.startsWith(prefix))) continue
    const conflict = (other: string) => shortened ? other.startsWith(prefix) : other === visible
    if (options.uniquePreview) {
      // Tabs carry no session IDs. Identical names require an exact, unique
      // sidebar excerpt as a second independent discriminator.
      const row = label.split(/(?:^|,\s*)Text:\s*/).at(-1)!.replace(status, '')
      if (shortened || via !== 'sidebar' || !row.replace(/\s+/g, ' ').startsWith(name + ' - ' + options.uniquePreview)) continue
    } else if (options.otherTitles?.some(conflict) || (via === 'sidebar' && options.otherWorkspaceTitles?.some(conflict))) continue
    entries.push({ index: Number(match[1]), via, shortened })
  }
  const result: { index: number; via: 'tab' | 'sidebar' }[] = []
  for (const shortened of [false, true]) {
    for (const via of ['tab', 'sidebar'] as const) {
      const hits = entries.filter(e => e.shortened === shortened && e.via === via)
      if (hits.length === 1) result.push({ index: hits[0].index, via })
    }
    if (result.length) break
  }
  return result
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
  hostId?: string | null
  workspace?: string
  repo?: string
  paneKey?: string
  title?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

type RawTerminalRow = {
  handle?: string
  tabId?: string
  leafId?: string
}

type RawPsChild = {
  orcaSessionId?: string | null
  dispatchId?: string | null
  kind?: string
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
  mainAgent?: { state?: string; stateStartedAt?: number } | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
  children?: RawPsChild[]
  activity?: { title?: string | null } | null
}

type RawPsWorktree = {
  repo?: string | null
  bot?: string | null
  botHome?: boolean | null
  workspaceKind?: string
  displayName?: string | null
  agents?: RawPsAgent[]
}

// `bot` also names the manager of ordinary projects. Only the home workspace
// contains bot chats. Older hosts used the dedicated Bots group without a flag.
function botHomeSessions(sessions: readonly LiveSession[], worktrees: readonly RawPsWorktree[]): Map<string, string> {
  const byId = new Map<string, RawPsWorktree>()
  const byPane = new Map<string, RawPsWorktree>()
  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      if (a.orcaSessionId) byId.set(bareSessionId(a.orcaSessionId), w)
      if (a.paneKey) byPane.set(a.paneKey, w)
    }
  }
  const homes = new Map<string, string>()
  for (const s of sessions) {
    const id = bareSessionId(s.id)
    const w = byPane.get(s.paneKey) ?? byId.get(id)
    const isHome = w?.botHome ?? (w?.workspaceKind !== 'git' && (w?.repo ?? s.repo) === 'Bots')
    if (!isHome) continue
    const name = w?.bot?.trim() || w?.displayName?.trim() || s.workspace.trim()
    if (name) homes.set(id, name)
  }
  return homes
}

export type RawInboxMessage = {
  id?: string
  type?: string
  from_handle?: string | null
  to_handle?: string | null
  payload?: { dispatchId?: string } | null
  thread_id?: string | null
  reply_to?: string | null
  deliveryOnly?: boolean
  sender_pane_key?: string | null
  read?: number | boolean | null
  created_at?: string | number | null
  subject?: string | null
  body?: string | null
  dispatch_id?: string | null
}

export type RawWorkerRow = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  state?: string | null
  dispatchStatus?: string | null
  projection?: { stage?: { detail?: string; backgroundWait?: { since?: number } | null } } | null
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
  coordinator_orca_session_id?: string | null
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
 * - `──── From: RUN:RUN_000000000001 (run:run_000000000001) (status) ──── ...`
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
    ...(sidMatch ? { fromSessionId: sidMatch[1].toLowerCase() } : {}),
    ...(botMatch ? { fromBotName: botMatch[1].trim() } : {}),
    ...(runMatch ? { fromRunId: runMatch[1].toLowerCase() } : {}),
    ...(swMatch ? { fromStructWorkerHandle: swMatch[1].toLowerCase() } : {}),
    ...(dispMatch ? { fromDispatchHandle: dispMatch[1].toLowerCase() } : {}),
    fromHandleRaw: fromPart
  }
}

/** Detects Orca's official supervised worker launch preamble (both compacted `worktree ps` and full ledger formats). */
export function isOrcaWorkerPreamble(prompt: string): boolean {
  return /^You are working inside Orca, a multi-agent IDE\.\s*(?:You are a dispatched worker\.|Your task ID is:\s*task_)/i.test(
    (prompt || '').trimStart()
  )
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

function parseIsoMs(iso: string | number | null | undefined): number {
  if (!iso) return 0
  if (typeof iso === 'number' || /^\d+$/.test(iso)) return Number.isFinite(Number(iso)) ? Number(iso) : 0
  // SQLite datetime('now') is UTC even when it omits the suffix.
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(iso) ? iso.replace(' ', 'T') + 'Z' : iso)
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

// This map deliberately bypasses inferred thread, pane, bot-name and worker handles.
function projectRunIds(runs: readonly RawRunRow[]): Map<string, string> {
  const ids = new Map<string, string>()
  for (const run of runs) {
    const key = run.id?.trim().toLowerCase().replace(/^run:/, '')
    if (!key) continue
    const id = bareSessionId(run.coordinator_orca_session_id || run.coordinator_handle)
    if (uuid.test(id)) ids.set(`run:${key}`, id)
  }
  return ids
}

const settledStates = new Set(['completed', 'failed', 'canceled', 'cancelled', 'circuit_broken'])
const deliveryWindow = 48 * 60 * 60 * 1000

function dispatchFacts(bindings?: ProjectBindings) {
  const byId = new Map((bindings?.dispatches ?? []).map(d => [d.id, d]))
  const active = new Map<string, DispatchContext>()
  const settled = new Map<string, DispatchContext>()
  const leads = new Map<string, { item: BotItemLink; dispatch: DispatchContext; previous: string[] }[]>()
  for (const d of byId.values()) {
    const id = bareSessionId(d.assignee_orca_session_id)
    if (!uuid.test(id)) continue
    const index = settledStates.has(d.status) ? settled : active
    const prev = index.get(id)
    if (!prev || parseIsoMs(d.created_at ?? d.completed_at) >= parseIsoMs(prev.created_at ?? prev.completed_at)) {
      index.set(id, d)
    }
  }
  // A follow-up gets its own dispatch, while the item link still points to the
  // first dispatch. Follow only explicit, unambiguous, same-owner edges.
  const successors = new Map<string, DispatchContext | null>()
  for (const d of byId.values()) {
    const previous = d.follow_up_of_dispatch_id
    if (previous) successors.set(previous, successors.has(previous) ? null : d)
  }
  const replaced = new Map<string, Set<string>>()
  const continuing = new Set<string>()
  for (const item of bindings?.items ?? []) {
    const d = item.dispatchId ? byId.get(item.dispatchId) : undefined
    const sid = bareSessionId(d?.assignee_orca_session_id)
    if (!d || !uuid.test(sid) || !uuid.test(item.chat_id) || d.creator_dispatch_id !== null ||
        bareSessionId(d.creator_orca_session_id) !== item.chat_id.toLowerCase() || sid === item.chat_id.toLowerCase()) continue
    const list = leads.get(sid) ?? []
    let current = d
    const visited = new Set([d.id])
    const origin = 'bot-item:' + item.uid
    while (current.status === 'completed') {
      const next = successors.get(current.id)
      if (!next || visited.has(next.id) || next.creator_dispatch_id !== null ||
          bareSessionId(next.creator_orca_session_id) !== item.chat_id.toLowerCase() ||
          bareSessionId(next.assignee_orca_session_id) !== sid ||
          (current.origin_ref && current.origin_ref !== origin) || (next.origin_ref && next.origin_ref !== origin) ||
          (bindings?.items ?? []).some(i => i.dispatchId === next.id && i.uid !== item.uid) ||
          !['dispatched', 'completed', 'failed', 'circuit_broken', 'canceled', 'cancelled'].includes(next.status)) break
      visited.add(next.id)
      const keys = replaced.get(sid) ?? new Set<string>()
      keys.add('item:' + item.uid + ':' + current.id)
      replaced.set(sid, keys)
      if (next.status === 'dispatched') continuing.add(next.id)
      current = next
    }
    const previous = [...visited].filter(id => id !== current.id).map(id => 'item:' + item.uid + ':' + id)
    list.push({ item, dispatch: current, previous })
    leads.set(sid, list)
  }
  return { byId, active, settled, leads, replaced, continuing }
}

function subjectKey(text?: string | null): string {
  return (text ?? '').normalize('NFKC').toLowerCase()
    .replace(/^(?:(?:re|回复|回传|已完成|完成|交付|修订|更新)\s*[:：-]\s*)+/i, '')
    .replace(/[\s\p{P}]+/gu, '')
    .replace(/(?:已完成|已交付|已回传|已提交|修订版)$/, '')
}

function attachCompletedDeliverables(
  sessions: LiveSession[],
  messages: readonly RawInboxMessage[],
  runIds: ReadonlyMap<string, string>,
  now: number,
  facts: ReturnType<typeof dispatchFacts>,
  bindings?: ProjectBindings
): LiveSession[] {
  const live = new Map(sessions.filter(isProjectSession).map(s => [bareSessionId(s.id), s]))
  const resolve = (handle?: string | null) => {
    const key = handle?.trim().toLowerCase() ?? ''
    const id = runIds.get(key) ?? bareSessionId(key)
    return uuid.test(id) ? live.get(id) : undefined
  }
  const deliveries = new Map<string, Map<string, CoordinatorDeliverable>>()
  const record = (target: LiveSession, d: CoordinatorDeliverable) => {
    if (!d.deliveredAt || (d.deliveredAt < now - deliveryWindow && !bindings?.tracked?.has(d.deliverableKey))) return
    const group = deliveries.get(target.id) ?? new Map<string, CoordinatorDeliverable>()
    if ((group.get(d.deliverableKey)?.deliveredAt ?? 0) <= d.deliveredAt) group.set(d.deliverableKey, d)
    deliveries.set(target.id, group)
  }
  type Order = { id: string; subject: string; items: BotItemLink[] }
  type Handoff = { id: string; subject: string; at: number; bot: LiveSession; target: LiveSession; human: boolean; order: Order; type: string }
  const handoffs = new Map<string, Handoff>()
  const superseded = new Map<string, { key: string; version: string }[]>()
  // An open request is different from the permanent history of its replaced versions.
  type OpenRevision = NonNullable<LiveSession['openHandoffRevisions']>[number]
  const openRevisions = new Map<string, Map<string, { bot: string; versions: OpenRevision[] }>>()
  const latestReturn = new Map<string, { at: number; order: Order }>()
  const folded = new Map<string, NonNullable<LiveSession['foldedHandoffs']>>()
  const triggers = new Map<string, NonNullable<ProjectBindings['triggers']>>()
  for (const input of bindings?.triggers ?? []) {
    const group = triggers.get(input.id) ?? []
    group.push(input)
    triggers.set(input.id, group)
  }
  const drivers = new Map<string, NonNullable<ProjectBindings['drivers']>>()
  for (const input of bindings?.drivers ?? []) {
    const group = drivers.get(input.id) ?? []
    group.push(input)
    drivers.set(input.id, group)
  }
  const humanAt = (bot: LiveSession, at: number) => {
    if (bindings?.drivers) return drivers.get(bareSessionId(bot.id))?.find(i => i.at <= at)?.human === 1
    // Pure callers without the ledger can supply a verified, timestamped, direct human turn.
    const inputAt = bot.turnEffectiveSubmittedAt ?? bot.turnSubmittedAt
    return Boolean(inputAt && inputAt <= at && bot.turnReviewOwner === 'human' &&
      !bot.promptMailType && !bot.turnSenderSessionId && !bot.turnHasDispatchId)
  }
  // The CLI can omit reply_to and dispatch metadata. Never replay its weaker copy
  // as a second, subject-matched delivery when we have the original ledger row.
  const byMessageId = new Map<string, RawInboxMessage>()
  for (const m of bindings?.messages ?? []) {
    if (m.id && (!m.deliveryOnly || !byMessageId.has(m.id))) byMessageId.set(m.id, m)
  }
  for (const m of messages) {
    if (m.id && !byMessageId.has(m.id)) byMessageId.set(m.id, m)
  }
  const events = [...byMessageId.values()].map(m => ({ m, at: parseIsoMs(m.created_at) }))
    .sort((a, b) => a.at - b.at ||
      Number(DELEGATION_REQUEST_TYPES.has(b.m.type ?? '')) - Number(DELEGATION_REQUEST_TYPES.has(a.m.type ?? '')) ||
      (a.m.id ?? '').localeCompare(b.m.id ?? ''))
  const completions = new Map<string, RawInboxMessage>()
  for (const { m, at } of events) {
    const type = m.type?.toLowerCase() ?? ''
    const request = DELEGATION_REQUEST_TYPES.has(type)
    const dispatchId = m.dispatch_id ?? m.payload?.dispatchId
    if (type === 'worker_done' && dispatchId && m.id) {
      completions.set(dispatchId, m)
      continue
    }
    if (at <= 0 || m.dispatch_id != null || m.payload?.dispatchId != null ||
        type === 'worker_done' || type === 'dispatch' || (!request && !AGENT_REPLY_TYPES.has(type))) continue
    const from = resolve(m.from_handle)
    const to = resolve(m.to_handle)
    if (!from || !to || from.id === to.id) continue
    const pair = [bareSessionId(from.id), bareSessionId(to.id)].sort().join(':')
    if (at <= (bindings?.workerThrough?.get(pair) ?? 0)) continue
    if (to.turnSenderRelation === 'worker' && bareSessionId(to.turnSenderSessionId) === bareSessionId(from.id)) continue
    // Use direct mail only. A reply reference takes precedence over any similarly named task.
    if (!m.deliveryOnly && request && from.botName && m.id) {
      const botId = bareSessionId(from.id)
      const subject = m.subject?.trim() || ''
      const human = humanAt(from, at)
      const items = bindings?.items?.filter(i => i.chat_id === botId && i.handoffs.includes(m.id!)) ?? []
      let order: Order = { id: m.id, subject, items }
      // Freeze the cause at dispatch time. A later reply must not change which
      // prompt woke the Bot, nor can text similarity establish a revision.
      const previous = latestReturn.get(from.id + ':' + to.id)
      if (type === 'handoff' && human && previous && previous.at <= at && at - previous.at <= 30 * 60_000) {
        const prompts = triggers.get(botId) ?? []
        const trigger = prompts.find(p => p.at <= at + 2000)
        if (trigger?.callback && trigger.human === 0 && trigger.triggerFromSessionId === bareSessionId(to.id) &&
            trigger.at >= previous.at - 2000 && !prompts.some(p => p.human && p.at >= previous.at && p.at <= at) &&
            items.every(item => previous.order.items.some(i => i.uid === item.uid))) {
          order = items.length ? { ...previous.order, items } : previous.order
          // The same verified callback that folds a later result proves
          // continuation before that result exists. Retire only the exact
          // previous versions, never another item sharing the receipt.
          const list = superseded.get(to.id) ?? []
          const versions: OpenRevision[] = []
          for (const item of order.items.length ? order.items : [undefined]) {
            const key = item ? 'item:' + item.uid + ':' + order.id : order.id
            const prior = deliveries.get(to.id)?.get(key)
            if (!prior || prior.deliveredAt > at) continue
            list.push({ key, version: prior.deliverableVersion })
            versions.push({ request: m.id, at, key, version: prior.deliverableVersion })
          }
          if (versions.length) {
            superseded.set(to.id, list)
            const requests = openRevisions.get(to.id) ?? new Map()
            requests.set(m.id, { bot: botId, versions })
            openRevisions.set(to.id, requests)
          }
        }
      }
      handoffs.set(m.id, { id: m.id, subject, at, bot: from, target: to, human, order, type })
    }
    if (!m.deliveryOnly && !request && to.botName && m.id) {
      // A separate, unmatched return from the same sender breaks the chain too.
      const returnPair = to.id + ':' + from.id
      latestReturn.delete(returnPair)
      const replyTo = m.reply_to
      const key = subjectKey(m.subject)
      const h = replyTo ? handoffs.get(replyTo) : key ? [...handoffs.values()].reverse().find(h =>
        h.bot.id === to.id && h.target.id === from.id && h.at <= at && subjectKey(h.subject) === key) : undefined
      // A receipt or explicit progress update is not a completed result, even in-thread.
      if (type === 'status' && [m.subject, m.body].some(value =>
        /^(?:进度(?:更新|同步|汇报)?|纯回执|收件回执|已收件|已收到|已接单|正在执行|进行中|处理中|progress|ack)(?:$|[\s，,。:：])/i.test(value?.trim() ?? ''))) continue
      if (h?.human && h.at <= at && h.bot.id === to.id && h.target.id === from.id) {
        const { order } = h
        openRevisions.get(from.id)?.delete(h.id)
        if (h.type === 'handoff') latestReturn.set(returnPair, { at, order })
        if (h.id !== order.id) {
          const revisions = folded.get(from.id) ?? []
          revisions.push({ id: h.id, originalId: order.id, deliveredAt: at })
          folded.set(from.id, revisions)
        }
        for (const item of order.items.length ? order.items : [undefined]) {
          record(from, {
            deliverableKey: item ? `item:${item.uid}:${order.id}` : order.id,
            deliverableVersion: `${order.id}:${m.id}:${at}`,
            ...(m.body?.trim() ? { summary: m.body } : {}),
            deliveredAt: at, subject: item?.title || order.subject || m.subject || from.title,
            fromBotName: to.botName, fromBotSessionId: to.id, sourceKind: 'bot_handoff',
            ...(item ? { itemNumber: item.number } : {})
          })
        }
      }
    }
  }
  for (const [sid, list] of facts.leads) {
    const target = live.get(sid)
    if (!target) continue
    for (const { item, dispatch: d, previous } of list) {
      const bot = live.get(item.chat_id)
      const at = parseIsoMs(d.completed_at)
      if (d.status === 'completed' && at) {
        const completion = completions.get(d.id)
        record(target, {
          deliverableKey: `item:${item.uid}:${d.id}`,
          deliverableVersion: `${d.id}:${at}:${completion?.id ?? 'completed'}`,
          ...(previous.length ? { previousDispatchKeys: previous } : {}),
          ...(completion?.body?.trim() ? { summary: completion.body } : {}),
          subject: item.title, deliveredAt: at, fromBotName: bot?.botName || '事项总控',
          fromBotSessionId: item.chat_id, sourceKind: 'bot_item_lead', itemNumber: item.number
        })
      }
    }
  }
  return sessions.map(s => {
    const completed = deliveries.get(s.id)
    if (!completed) return s
    const open = [...(openRevisions.get(s.id)?.values() ?? [])]
      .filter(r => !s.turnSenderSessionId || bareSessionId(s.turnSenderSessionId) === r.bot ||
        s.turnSenderRelation === 'worker' || s.promptMailFromKnownSubordinate)
      .flatMap(r => r.versions)
      .filter(r => r.at >= now - deliveryWindow && (s.lastDirectHumanSubmittedAt ?? 0) <= r.at)
    return {
      ...s, completedDeliverables: [...completed.values()],
      ...(open.length ? { openHandoffRevisions: open } : {}),
      ...(superseded.has(s.id) ? { supersededHandoffs: superseded.get(s.id) } : {}),
      ...(folded.has(s.id) ? { foldedHandoffs: folded.get(s.id) } : {})
    }
  })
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
  launchDelegationsBySessionId: ReadonlyMap<string, ParsedDelegatedLaunchPrompt> = new Map(),
  bindings?: ProjectBindings,
  options?: ListSessionsOptions
): LiveSession[] {
  const includeDelegated = Boolean(options?.includeBotDelegatedDeliverables)
  const facts = dispatchFacts(bindings)
  // Mail sent by a worker can carry the worker's dispatch ID on its coordinator's turn.
  // Remove that flag only when the dispatch row proves both ends of this callback.
  sessions = sessions.map(s => {
    const d = s.turnDispatchId && facts.byId.get(s.turnDispatchId)
    if (!d || s.turnSenderRelation !== 'worker' || bareSessionId(d.creator_orca_session_id) !== bareSessionId(s.id) ||
        bareSessionId(d.assignee_orca_session_id) !== bareSessionId(s.turnSenderSessionId)) return s
    const { turnDispatchId: _dispatch, ...session } = s
    return { ...session, turnHasDispatchId: false }
  })
  const isLead = (s: LiveSession) => {
    if (!includeDelegated) return false
    const sid = bareSessionId(s.id)
    const active = facts.active.get(sid)
    return Boolean(s.isTopLevelItemLead || facts.leads.get(sid)?.some(l => !active || active.id === l.dispatch.id))
  }
  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const resolvedBotById = botHomeSessions(sessions, worktrees)

  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      if (a.paneKey) psByPane.set(a.paneKey, a)
      const aid = bareSessionId(a.orcaSessionId)
      if (aid) psBySessionId.set(aid, a)
    }
  }

  const livePaneKeys = new Set<string>()
  const sessionById = new Map<string, LiveSession>()
  const sessionByPane = new Map<string, LiveSession>()
  const sessionsByBotName = new Map<string, LiveSession[]>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName = resolvedBotById.get(sid)
    if (paneKey) {
      livePaneKeys.add(paneKey)
      sessionByPane.set(paneKey, s)
    }
    sessionById.set(sid, s)
    if (botName) {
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
  const activeSupervisedWorkerIds = new Set<string>()
  const workerRunIdsBySession = new Map<string, Set<string>>()
  const activeWorkerRunIdsBySession = new Map<string, Set<string>>()
  const terminalWorkerDispatches = new Set<string>()

  const isWorkerRowTerminal = (w: RawWorkerRow): boolean => {
    if (w.dispatchId && settledStates.has(facts.byId.get(w.dispatchId)?.status ?? '')) return true
    const st = (w.workerState || w.state || '').trim().toLowerCase()
    const ds = (w.dispatchStatus || '').trim().toLowerCase()
    const ownedByNewer = Boolean(w.resource?.ownerDispatchId && w.dispatchId && w.resource.ownerDispatchId !== w.dispatchId)
    if (ownedByNewer) return false
    return st === 'succeeded' || st === 'failed' || st === 'cancelled' || st === 'stopped' || ds === 'completed'
  }

  for (const w of workers) {
    if (isWorkerRowTerminal(w)) {
      const dh = normalizeDispatchHandle(w.dispatchId)
      if (dh) terminalWorkerDispatches.add(dh)
    }
  }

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
    const terminal = isWorkerRowTerminal(w)
    supervisedWorkerIds.add(sid)
    if (!terminal) activeSupervisedWorkerIds.add(sid)
    if (w.runId) {
      const runKey = w.runId.trim().toLowerCase()
      if (runKey) {
        let set = workerRunIdsBySession.get(sid)
        if (!set) {
          set = new Set<string>()
          workerRunIdsBySession.set(sid, set)
        }
        set.add(runKey)
        if (!terminal) {
          let activeSet = activeWorkerRunIdsBySession.get(sid)
          if (!activeSet) {
            activeSet = new Set<string>()
            activeWorkerRunIdsBySession.set(sid, activeSet)
          }
          activeSet.add(runKey)
        }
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

  const runIds = projectRunIds([...runs, ...(bindings?.runs ?? [])])
  for (const [handle, id] of runIds) registerHandle(handle, sessionById.get(id))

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

  // Link supervised workers to their live Run coordinator:
  // - `runWorkersByCoord`: historical + active (used for direction checks in `isKnownSubordinate`)
  // - `activeRunWorkersByCoord`: ONLY active (non-settled) dispatches (used for parent active-child propagation!)
  const runWorkersByCoord = new Map<string, Set<string>>()
  const activeRunWorkersByCoord = new Map<string, Set<string>>()
  const liveRunParentBySession = new Map<string, LiveSession>()
  for (const [workerSid, runIds] of workerRunIdsBySession.entries()) {
    const activeRuns = activeWorkerRunIdsBySession.get(workerSid)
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
      if (activeRuns?.has(runId)) {
        let aset = activeRunWorkersByCoord.get(coordId)
        if (!aset) {
          aset = new Set<string>()
          activeRunWorkersByCoord.set(coordId, aset)
        }
        aset.add(workerSid)
        if (!liveRunParentBySession.has(workerSid)) {
          liveRunParentBySession.set(workerSid, coord)
        }
      }
    }
  }

  // A retained terminal can keep reporting "working" solely because a command
  // outlived its dispatch. Match the current owner and turn before trusting settlement.
  const settledMonitoring = new Set<string>()
  const settledWorkerSessions = new Set<string>()
  for (const w of workers) {
    if (w.workerState !== 'succeeded' || w.dispatchStatus !== 'completed' ||
        (w.resource?.ownerDispatchId && w.resource.ownerDispatchId !== w.dispatchId)) continue
    const sid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    if (!sid) continue
    settledWorkerSessions.add(sid)
    const ps = psBySessionId.get(sid)
    if (ps?.mainAgent?.state !== 'done') continue
    if (ps.updatedAt && ps.updatedAt !== sessionById.get(sid)?.updatedAt) continue
    const task = ps.prompt?.match(/^You are working inside Orca,[\s\S]*?Your task ID is:\s*(task_[\w-]+)/i)?.[1]
    const waitSince = w.projection?.stage?.backgroundWait?.since
    if ((task && task === w.taskId) ||
        (!ps.prompt && waitSince && waitSince === ps.mainAgent.stateStartedAt)) {
      settledMonitoring.add(sid)
    }
  }

  // A retained session may be reused. Never retire a newer live dispatch or a fresh human turn.
  const inactiveDispatches = new Set<string>()
  for (const [sid, d] of facts.settled) {
    const s = sessionById.get(sid)
    if (!s || facts.active.has(sid) || activeSupervisedWorkerIds.has(sid)) continue
    settledWorkerSessions.add(sid)
    const at = parseIsoMs(d.completed_at)
    if (s.turnReviewOwner === 'human' || (s.turnDispatchId && s.turnDispatchId !== d.id) ||
        (at && (s.turnEffectiveSubmittedAt ?? s.turnSubmittedAt ?? 0) > at)) continue
    if (s.turnDispatchId === d.id || s.turnHasDispatchId || s.turnSenderRelation === 'coordinator' ||
        s.isSupervisedWorker || isOrcaWorkerPreamble(s.prompt || '') ||
        (at && s.updatedAt <= at && s.turnReviewOwner === 'agent')) {
      inactiveDispatches.add(sid)
      settledMonitoring.add(sid)
    }
  }

  const directChildrenById = new Map<string, number>()
  const directSessions = new Map<string, Set<string>>()
  const effectiveState = (s: LiveSession) =>
    settledMonitoring.has(bareSessionId(s.id)) && s.rawState === 'working' ? 'done' : s.rawState
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    let count = 0
    const unresolved = new Set<string>()
    for (const child of ps?.children ?? []) {
      const dispatch = facts.byId.get(child.dispatchId ?? '')
      if (!isChildActive(child) || (settledMonitoring.has(sid) && child.kind === 'command') ||
          settledStates.has(dispatch?.status ?? '') ||
          (child.dispatchId && terminalWorkerDispatches.has(normalizeDispatchHandle(child.dispatchId)))) continue
      const id = bareSessionId(child.orcaSessionId || dispatch?.assignee_orca_session_id)
      if (id && (inactiveDispatches.has(id) || id === sid)) continue
      if (!id || child.kind === 'command') { count++; continue }
      const target = sessionById.get(id)
      if (!target) { unresolved.add(id); continue }
      if (effectiveState(target) === 'done') continue
      const direct = directSessions.get(sid) ?? new Set<string>()
      direct.add(id)
      directSessions.set(sid, direct)
    }
    count += unresolved.size
    if (count > 0) directChildrenById.set(sid, count)
  }

  // Process inbox messages chronologically (oldest -> newest) so delegation direction is established before replies/asks.
  const sortedInbox = [...inboxMessages].sort((a, b) => parseIsoMs(a.created_at) - parseIsoMs(b.created_at))
  const delegatedTargetsByCoord = new Map<string, Set<string>>()
  const lastOutReplyById = new Map<string, { ts: number; to: LiveSession }>()
  const lastOutReplyByPair = new Map<string, number>()
  const lastInDelegById = new Map<string, { ts: number; from: LiveSession }>()
  const repliedThreadIds = new Set<string>()
  const completedAtByDispatch = new Map<string, number>()
  for (const m of sortedInbox) {
    const mType = (m.type || '').toLowerCase()
    const mTs = parseIsoMs(m.created_at)
    if ((mType === 'worker_done' || mType === 'cancelled' || mType === 'failed') && m.payload?.dispatchId) {
      const dh = normalizeDispatchHandle(m.payload.dispatchId)
      const prevTs = completedAtByDispatch.get(dh) ?? 0
      if (mTs >= prevTs) completedAtByDispatch.set(dh, mTs)
    }
    if (m.thread_id && AGENT_REPLY_TYPES.has(mType)) {
      repliedThreadIds.add(m.thread_id)
    }
    if (AGENT_REPLY_TYPES.has(mType)) {
      const fs = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      const tsSess = resolveHandle(m.to_handle)
      if (fs && tsSess) {
        const pairKey = `${bareSessionId(fs.id)}->${bareSessionId(tsSess.id)}`
        const prevPair = lastOutReplyByPair.get(pairKey) ?? 0
        if (mTs >= prevPair) lastOutReplyByPair.set(pairKey, mTs)
      }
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

  const pendingDelegationsBySender = new Map<string, Set<string>>()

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
      // Track unsettled recent delegations (unread OR read-but-not-yet-started/replied) for multi-hop propagation.
      const isUnread = m.read === 0 || m.read === false
      const isReplied = Boolean(m.id && repliedThreadIds.has(m.id))
      const dispatch = m.payload?.dispatchId ? normalizeDispatchHandle(m.payload.dispatchId) : (m.to_handle || '').toLowerCase()
      const completedAfterRequest = (completedAtByDispatch.get(dispatch) ?? 0) >= ts
      const targetRepliedAfterRequest = (lastOutReplyByPair.get(`${tid}->${fid}`) ?? 0) >= ts
      const dispatchCancelled = Boolean(
        dispatch.startsWith('dispatch:') &&
          terminalWorkerDispatches.has(dispatch) &&
          !completedAfterRequest &&
          workers.some((w) => normalizeDispatchHandle(w.dispatchId) === dispatch && ['failed', 'cancelled', 'stopped'].includes((w.workerState || w.state || '').toLowerCase()))
      )
      const readButNotYetStarted =
        !isUnread &&
        effectiveState(toSess) === 'done' &&
        (toSess.updatedAt <= 0 || toSess.updatedAt < ts)
      if (
        (isUnread || readButNotYetStarted) &&
        !isReplied &&
        !completedAfterRequest &&
        !targetRepliedAfterRequest &&
        !dispatchCancelled &&
        nowMs - ts <= UNREAD_DELEGATION_WINDOW_MS
      ) {
        const pending = pendingDelegationsBySender.get(fid) ?? new Set<string>()
        pending.add(tid)
        pendingDelegationsBySender.set(fid, pending)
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
    if (!childId || !parentId || childId === parentId || inactiveDispatches.has(childId)) return
    let set = parentIdsByChild.get(childId)
    if (!set) {
      set = new Set<string>()
      parentIdsByChild.set(childId, set)
    }
    set.add(parentId)
  }

  // One session can be listed as a pane child, a dispatch and a worktree child.
  for (const [parent, children] of directSessions) for (const id of children) addParentEdge(id, parent)

  // Cross-workspace dispatches can be missing from the workspace-scoped worker list.
  for (const [sid, d] of facts.active) {
    const parentDispatch = d.creator_dispatch_id ? facts.byId.get(d.creator_dispatch_id) : undefined
    const creator = bareSessionId(d.creator_orca_session_id)
    const parent = bareSessionId(parentDispatch?.assignee_orca_session_id) || creator
    if (!sessionById.has(sid) || parent === sid || (creator && parent !== creator)) continue
    const child = sessionById.get(sid)!
    if (!isLead(child)) {
      supervisedWorkerIds.add(sid)
      activeSupervisedWorkerIds.add(sid)
    }
    const owner = sessionById.get(parent)
    if (!owner) continue
    addParentEdge(sid, parent)
    if (!isLead(child)) liveRunParentBySession.set(sid, owner)
  }

  // Add authoritative ACTIVE `worker-list` + `run-list` child -> coordinator edges (settled retained workers do NOT hang on old runs!).
  for (const [coordId, workerSet] of activeRunWorkersByCoord.entries()) {
    for (const workerSid of workerSet) {
      addParentEdge(workerSid, coordId)
    }
  }

  // Track retained settled workers that have moved on to an independent human turn (never re-attach to old coordinator).
  const independentRetainedHumanSessions = new Set<string>()
  // Track workers proven via local ledger (`dispatchId` / `senderRelation === 'coordinator'`) across ALL workspaces.
  const ledgerDispatchedWorkerIds = new Set<string>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const parsed = parsedPromptById.get(sid)
    const inDeleg = lastInDelegById.get(sid)
    const outReply = lastOutReplyById.get(sid)
    const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
    const isIndependentHumanAfterSettlement =
      settledWorkerSessions.has(sid) &&
      !activeSupervisedWorkerIds.has(sid) &&
      !hasUnrepliedUpstream &&
      !isOrcaWorkerPreamble(prompt) &&
      (s.turnReviewOwner === 'human' || (Boolean(prompt) && !parsed))

    if (isIndependentHumanAfterSettlement) {
      independentRetainedHumanSessions.add(sid)
    }

    const parentPane = ps?.parentPaneKey || null
    if (parentPane && !isIndependentHumanAfterSettlement) {
      const parentSess = sessionFromPaneKey(parentPane)
      if (parentSess) addParentEdge(sid, bareSessionId(parentSess.id))
    }

    // Ledger-backed cross-workspace coordinator -> worker link (works even when `worker-list` is scoped to one workspace!).
    const isLedgerDispatchedWorker =
      !isIndependentHumanAfterSettlement &&
      Boolean(s.turnHasDispatchId || s.turnSenderRelation === 'coordinator')
    if (isLedgerDispatchedWorker) {
      ledgerDispatchedWorkerIds.add(sid)
      if (s.turnSenderSessionId) {
        const coordSid = bareSessionId(s.turnSenderSessionId)
        if (coordSid && coordSid !== sid && sessionById.has(coordSid)) {
          addParentEdge(sid, coordSid)
        }
      }
    }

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
      if (
        hasUnrepliedUpstream &&
        inDeleg &&
        (Boolean(parsed) || activeSupervisedWorkerIds.has(sid) || !stateStartedAt || stateStartedAt <= inDeleg.ts + 15_000)
      ) {
        addParentEdge(sid, bareSessionId(inDeleg.from.id))
      }
    }

    // Link an active `agent launch` delegated task back to its launcher unless the launcher received a NEWER human prompt.
    const launchTarget = launchTargetById.get(sid)
    if (launchTarget) {
      const targetId = bareSessionId(launchTarget.id)
      const targetPs = (launchTarget.paneKey ? psByPane.get(launchTarget.paneKey) : undefined) ?? psBySessionId.get(targetId)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : launchTarget.stateStartedAt
      const targetParsed = parsedPromptById.get(targetId)
      const childLaunchTs = s.turnEffectiveSubmittedAt ?? s.turnSubmittedAt ?? stateStartedAt
      const targetPromptTs = launchTarget.turnEffectiveSubmittedAt ?? launchTarget.turnSubmittedAt
      // Use immutable ledger prompt submission timestamp when available (finishing its own progress reply 11s later
      // bumps `stateStartedAt` to `done` without changing `turnSubmittedAt`!). When absent, only break on active `working`.
      const targetMovedOnToNewHumanTurn =
        !targetParsed && Boolean(childLaunchTs)
          ? targetPromptTs
            ? targetPromptTs > childLaunchTs! + 2_000
            : Boolean(launchTarget.rawState === 'working' && targetStartedAt && targetStartedAt > childLaunchTs! + 10_000)
          : false
      if (!targetMovedOnToNewHumanTurn) {
        addParentEdge(sid, targetId)
      }
    }
  }

  // Add edges for unsettled pending delegations BEFORE BFS so pending grandchild dispatches propagate to all ancestors!
  for (const [senderId, pendingTargets] of pendingDelegationsBySender.entries()) {
    for (const targetId of pendingTargets) {
      addParentEdge(targetId, senderId)
    }
  }

  // Propagate every active child/worker AND every unsettled pending delegation upward across arbitrary hops (deduplicated).
  const activeDescendantsById = new Map<string, Set<string>>()
  const propagateActiveUpward = (sourceId: string, initialParents: Iterable<string>): void => {
    const visited = new Set<string>([sourceId])
    const queue: string[] = [...initialParents]
    while (queue.length > 0) {
      const ancId = queue.shift()!
      if (visited.has(ancId)) continue
      visited.add(ancId)
      let desc = activeDescendantsById.get(ancId)
      if (!desc) {
        desc = new Set<string>()
        activeDescendantsById.set(ancId, desc)
      }
      desc.add(sourceId)
      for (const nextParent of parentIdsByChild.get(ancId) ?? []) {
        if (!visited.has(nextParent)) queue.push(nextParent)
      }
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ownDirect = directChildrenById.get(sid) ?? 0
    const isActiveSource =
      effectiveState(s) === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting' || ownDirect > 0
    if (!isActiveSource) continue
    propagateActiveUpward(sid, parentIdsByChild.get(sid) ?? [])
  }

  for (const [senderId, pendingTargets] of pendingDelegationsBySender.entries()) {
    for (const targetId of pendingTargets) {
      if (!inactiveDispatches.has(targetId)) propagateActiveUpward(targetId, [senderId])
    }
  }

  // Identify top-level workspace coordinator conversations (never dispatched workers or child panes).
  // Workspace coordinators stay visible in「进行中」while active or orchestrating sub-agents,
  // and are NEVER demoted into another chat's sub-agent list.
  const COORDINATOR_TITLE_RE = /(主控|调度台|总控|\bcoordinator\b)/i
  const workspaceCoordinatorIds = new Set(sessions.filter(isLead).map(s => bareSessionId(s.id)))
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    if (s.botName || resolvedBotById.has(sid)) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const parentPane = ps?.parentPaneKey || null
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const independentHuman = independentRetainedHumanSessions.has(sid)
    const isLedgerWorker = !independentHuman && ledgerDispatchedWorkerIds.has(sid)
    const isSupervised = !independentHuman && (supervisedWorkerIds.has(sid) || isLedgerWorker)
    const hasParent =
      !independentHuman &&
      Boolean(
        (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) ||
          runParentSess ||
          (isLedgerWorker && s.turnSenderSessionId && sessionById.has(bareSessionId(s.turnSenderSessionId)))
      )
    if (isSupervised || hasParent || launchTargetById.has(sid)) continue
    const parsed = parsedPromptById.get(sid) ?? null
    const promptReq = parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType) ? resolvePromptSender(parsed) : undefined
    const promptFromSub = Boolean(
      parsed?.mailType === 'question' && promptReq && isKnownSubordinate(bareSessionId(promptReq.id), sid)
    )
    const validReq = promptReq && !promptFromSub ? promptReq : undefined
    const inDeleg = lastInDelegById.get(sid)
    const outReply = lastOutReplyById.get(sid)
    const hasBotPeerDelegation = Boolean(
      (validReq && resolvedBotById.has(bareSessionId(validReq.id))) ||
        (inDeleg && resolvedBotById.has(bareSessionId(inDeleg.from.id)) && (!outReply || inDeleg.ts > outReply.ts))
    )
    // Only multi-session orchestration descendants (`activeDescendantsById`) prove a coordinator role;
    // in-session tool/bash `directChildren` occur on ordinary sub-agents too and must NOT promote them.
    const hasOrchestratedChildren = (activeDescendantsById.get(sid)?.size ?? 0) > 0
    if (
      COORDINATOR_TITLE_RE.test(s.title || '') ||
      hasOrchestratedChildren ||
      runWorkersByCoord.has(sid) ||
      hasBotPeerDelegation
    ) {
      workspaceCoordinatorIds.add(sid)
    }
  }

  // Roll up orphan actively-running agent-owned sub-sessions (e.g. launched via `orca agent launch` / `agent send`
  // with no parentPaneKey or orchestration inbox edge) onto the workspace's active coordinator or most recently
  // active human/top-level main session in the EXACT SAME workspace (`worktreeId`).
  const workspaceSubAgentsByMain = new Map<string, Set<string>>()
  const mainSessionByWorkspaceKey = new Map<string, LiveSession>()
  const workspaceKeyFor = (s: LiveSession): string => {
    if (s.botName || resolvedBotById.has(bareSessionId(s.id))) return ''
    if (s.worktreeId) return `wt:${s.worktreeId}`
    if (s.workspace) return `ws:${s.repo}\0${s.workspace}`
    return ''
  }
  const sessionActivityTs = (s: LiveSession): number =>
    Math.max(s.turnEffectiveSubmittedAt ?? 0, s.turnSubmittedAt ?? 0, s.updatedAt ?? 0)

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const isCoord = workspaceCoordinatorIds.has(sid)
    const isHuman = s.turnReviewOwner === 'human' || s.turnReviewOwner === 'top_level_briefing'
    if (!isCoord && !isHuman) continue
    const wk = workspaceKeyFor(s)
    if (!wk) continue
    const prevMain = mainSessionByWorkspaceKey.get(wk)
    if (!prevMain) {
      mainSessionByWorkspaceKey.set(wk, s)
    } else {
      const prevSid = bareSessionId(prevMain.id)
      const prevIsCoord = workspaceCoordinatorIds.has(prevSid)
      const curTs = sessionActivityTs(s)
      const prevTs = sessionActivityTs(prevMain)
      const curActive =
        effectiveState(s) === 'working' ||
        (activeDescendantsById.get(sid)?.size ?? 0) > 0 ||
        (directChildrenById.get(sid) ?? 0) > 0
      const prevActive =
        effectiveState(prevMain) === 'working' ||
        (activeDescendantsById.get(prevSid)?.size ?? 0) > 0 ||
        (directChildrenById.get(prevSid) ?? 0) > 0
      const preferCurrent =
        isCoord !== prevIsCoord
          ? isCoord
            ? curActive || curTs >= prevTs - 6 * 3_600_000
            : !prevActive && curTs > prevTs + 6 * 3_600_000
          : curActive !== prevActive
            ? curActive
            : curTs > prevTs || (curTs === prevTs && s.id.localeCompare(prevMain.id) < 0)
      if (preferCurrent) {
        mainSessionByWorkspaceKey.set(wk, s)
      }
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const isRunningOrWaiting =
      effectiveState(s) === 'working' || s.rawState === 'blocked' || s.rawState === 'waiting'
    if (!isRunningOrWaiting) continue
    if (s.turnReviewOwner !== 'agent') continue
    // Never demote a workspace coordinator into another chat's sub-agent list.
    if (workspaceCoordinatorIds.has(sid) || inactiveDispatches.has(sid)) continue
    if ((parentIdsByChild.get(sid)?.size ?? 0) > 0) continue
    // Do not re-attach an explicitly `agent launch` tracked task that was intentionally detached after its launcher moved on.
    if (launchTargetById.has(sid)) continue
    const wk = workspaceKeyFor(s)
    if (!wk) continue
    const mainSess = mainSessionByWorkspaceKey.get(wk)
    if (!mainSess) continue
    const mainSid = bareSessionId(mainSess.id)
    if (mainSid === sid) continue
    if (activeDescendantsById.get(mainSid)?.has(sid)) continue
    let set = workspaceSubAgentsByMain.get(mainSid)
    if (!set) {
      set = new Set<string>()
      workspaceSubAgentsByMain.set(mainSid, set)
    }
    set.add(sid)
  }

  const enriched = sessions.map((s) => {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const activeDispatch = facts.active.get(sid)
    const directParent = sessionById.get(bareSessionId(activeDispatch?.creator_orca_session_id))
    const replaced = facts.replaced.get(sid)
    const directChildren = directChildrenById.get(sid) ?? 0
    const delegatedDescendants = activeDescendantsById.get(sid)?.size ?? 0
    const workspaceSubAgents = workspaceSubAgentsByMain.get(sid)?.size ?? 0
    const ids = new Set([...(activeDescendantsById.get(sid) ?? []), ...(workspaceSubAgentsByMain.get(sid) ?? [])])
    const children = [...ids].flatMap(id => sessionById.get(id) ?? [])
    const childTitles = children.map(c => c.title.trim()).filter(Boolean)
    const parentPane = ps?.parentPaneKey || null
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const independentHuman = independentRetainedHumanSessions.has(sid)
    const isLedgerWorker = !independentHuman && ledgerDispatchedWorkerIds.has(sid)
    const hasLiveParent = Boolean(s.hasLiveParent) || !independentHuman && Boolean(
      (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) ||
        runParentSess ||
        (isLedgerWorker && s.turnSenderSessionId && sessionById.has(bareSessionId(s.turnSenderSessionId)))
    )
    const isSupervisedWorker = !independentHuman && (supervisedWorkerIds.has(sid) || isLedgerWorker)
    const isWorkspaceCoordinator = workspaceCoordinatorIds.has(sid)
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
    const promptQuestionFromSubordinate = Boolean(
      parsed?.mailType === 'question' && promptRequester && isKnownSubordinate(bareSessionId(promptRequester.id), sid)
    )
    const validPromptRequester =
      promptRequester && !promptQuestionFromSubordinate ? promptRequester : undefined
    const turnRefTs = s.turnEffectiveSubmittedAt ?? s.turnSubmittedAt ?? stateStartedAt ?? 0
    const latestReviewerMailTs = Math.max(inDeleg?.ts ?? 0, outReply?.ts ?? 0)
    const mailMatchesCurrentTurn = turnRefTs === 0 || latestReviewerMailTs >= turnRefTs - 60_000
    const delegatedReviewerName =
      labelForSession(validPromptRequester) ??
      labelForSession(launchTarget) ??
      (hasLiveParent ? labelForSession(parentSess ?? runParentSess) : undefined) ??
      (!botName && mailMatchesCurrentTurn && (parsed || isSupervisedWorker || Boolean(outReply)) && (inDeleg || outReply)
        ? labelForSession(inDeleg?.from ?? outReply?.to)
        : undefined)

    const outReplyToIsBot = outReply ? resolvedBotById.has(bareSessionId(outReply.to.id)) : false
    const workerPreamble = prompt ? isOrcaWorkerPreamble(prompt) : false

    const {
      completedDeliverables: _dropDeliv,
      openHandoffRevisions: _dropOpenRev,
      supersededDispatchKeys: _dropSupDisp,
      supersededHandoffs: _dropSupHandoffs,
      foldedHandoffs: _dropFolded,
      activeFollowUp: _dropFollowUp,
      isTopLevelItemLead: _dropLead,
      ...baseSession
    } = s
    const base = includeDelegated ? s : baseSession

    return {
      ...base,
      paneKey,
      rawState: effectiveState(s),
      ...(directParent && directParent !== s ? { directParentId: directParent.id } : {}),
      ...(includeDelegated && replaced?.size ? { supersededDispatchKeys: [...replaced] } : {}),
      ...(includeDelegated && activeDispatch && facts.continuing.has(activeDispatch.id) ? { activeFollowUp: true } : {}),
      lastAssistantMessage: s.lastAssistantMessage ||
        (s.rawState === 'done' && ps?.state === 'done' && s.updatedAt > 0 && ps.updatedAt === s.updatedAt
          ? (ps.lastAssistantMessage || '').trim() : ''),
      activeChildCount: directChildren + delegatedDescendants + workspaceSubAgents,
      ...(workspaceSubAgents > 0 ? { workspaceSubAgentCount: workspaceSubAgents } : {}),
      activeChildIds: children.map(c => c.id),
      ...(directChildren ? { backgroundCount: directChildren } : {}),
      ...(childTitles.length > 0 ? { activeChildTitles: childTitles } : {}),
      hasLiveParent,
      ...(isWorkspaceCoordinator ? { isWorkspaceCoordinator: true } : {}),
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
      ...(promptQuestionFromSubordinate ? { promptMailFromKnownSubordinate: true } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(includeDelegated && isLead(s) ? { isTopLevelItemLead: true, isWorkspaceCoordinator: true,
        isSupervisedWorker: false, hasLiveParent: false } : {})
    }
  })
  return includeDelegated
    ? attachCompletedDeliverables(enriched, inboxMessages, runIds, nowMs, facts, bindings)
    : enriched
}

const LAUNCH_PROBE_RECENT_WINDOW_MS = 15 * 60 * 1000
const MAX_LAUNCH_PROBES_PER_POLL = 4

type RawBotListRow = {
  name?: string | null
  server?: { name?: string | null; on?: string | null } | null
}

function collectBotNamesForEnv(
  envName: string | undefined,
  sessions: readonly LiveSession[],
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
    if (!serverName || (envName ? serverName === envName : false)) {
      push(bot.name)
    }
  }
  for (const s of sessions) push(s.botName)
  return names
}

function isNoWorkspaceError(res: Pick<OrcaJsonResult, 'error' | 'errorCode' | 'errorReason'>): boolean {
  return (
    res.errorCode === 'no_workspace' ||
    res.errorReason === 'no_workspace' ||
    /\bno_workspace\b/i.test(res.error || '')
  )
}

export function createOrcaCliAdapter(adapterOptions?: OrcaCliAdapterOptions): OrcaCliAdapter {
  const attachTurnOwners = createTurnOwnerReader()
  const readBindings = createProjectBindingReader()
  const launchPromptCache = new Map<string, { promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }>()
  let lastValidInbox: RawInboxMessage[] = []
  let lastValidWorkers: RawWorkerRow[] = []
  let lastValidRuns: RawRunRow[] = []
  let cachedPluginKey: string | null = null
  let adapterDisposed = false

  const runJson: OrcaJsonRunner =
    adapterOptions?.runJson ?? ((args, timeoutMs, cwd) => runOrcaJson(args, timeoutMs, cwd))
  const callJson: OrcaJsonRunner = (args, timeoutMs = 15000, cwd) => runJson(args, timeoutMs, cwd ?? tmpdir())
  const focusBudgetMs = Math.max(50, adapterOptions?.focusBudgetMs ?? FOCUS_SESSION_BUDGET_MS)
  const tabFocusBudgetMs = Math.max(50, adapterOptions?.tabFocusBudgetMs ?? TAB_FOCUS_BUDGET_MS)
  const remoteTimeoutMs = Math.max(100, adapterOptions?.hostPoll?.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS)
  const backoffBaseMs = Math.max(0, adapterOptions?.hostPoll?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS)
  const maxBackoffMs = Math.max(backoffBaseMs, adapterOptions?.hostPoll?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS)
  const botTitleTtlMs = Math.max(0, adapterOptions?.hostPoll?.botTitleTtlMs ?? DEFAULT_BOT_TITLE_TTL_MS)

  const log = (message: string): void => {
    if (adapterDisposed) return
    try {
      adapterOptions?.log?.(message)
    } catch {
      // Diagnostics sink failures must never disrupt session listing or navigation.
    }
  }

  /** Hard ceiling around any CLI call so hung subprocesses or mocks can never stall the worker. */
  async function runJsonWithin(args: string[], timeoutMs: number, cwd?: string): Promise<OrcaJsonResult> {
    const budget = Math.max(1, Math.floor(timeoutMs))
    const raced = await raceWithTimeout(callJson(args, budget, cwd ?? tmpdir()), budget + 50)
    if (raced === TIMEOUT) {
      return { ok: false, error: `Orca 命令超时（${budget}ms）：${args.slice(0, 3).join(' ')}` }
    }
    return raced
  }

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
  type BotTitleProbeState = {
    probedSessionIds: Set<string>
    lastAttemptAt: number
  }
  type RemoteOrchestrationCache = {
    inbox?: RawInboxMessage[]
    workers?: RawWorkerRow[]
    runs?: RawRunRow[]
    botList?: RawBotListRow[]
  }
  const localBotProbeState: BotTitleProbeState = { probedSessionIds: new Set<string>(), lastAttemptAt: 0 }
  const remoteBotProbeStates = new Map<string, BotTitleProbeState>()
  const remoteOrchCaches = new Map<string, RemoteOrchestrationCache>()

  function getRemoteBotProbeState(envName: string): BotTitleProbeState {
    let state = remoteBotProbeStates.get(envName)
    if (!state) {
      state = { probedSessionIds: new Set<string>(), lastAttemptAt: 0 }
      remoteBotProbeStates.set(envName, state)
    }
    return state
  }

  function getRemoteOrchCache(envName: string): RemoteOrchestrationCache {
    let state = remoteOrchCaches.get(envName)
    if (!state) {
      state = {}
      remoteOrchCaches.set(envName, state)
    }
    return state
  }

  async function resolveOwnPluginKey(
    panelId: string
  ): Promise<{ ok: true; pluginKey: string } | { ok: false; error: string }> {
    const listed = await runJsonWithin(['plugin', 'list', '--json'], 8000)
    if (!listed.ok) return { ok: false, error: listed.error || '读取插件列表失败' }
    const plugins = ((listed.result as { plugins?: unknown[] } | null)?.plugins ?? []) as ListedPluginEntry[]
    return pickOwnPluginKey(plugins, panelId, {
      envPluginKey: process.env.ORCA_PLUGIN_KEY,
      runtimePath: detectRuntimePath()
    })
  }

  async function tryClickNativeChat(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<FocusNativeChatResult> {
    const clean = title.trim()
    if (!clean) return { ok: false, error: '对话标题为空' }
    const cancelled = (): boolean => adapterDisposed || Boolean(options?.isCancelled?.())
    const cancelledResult = (): FocusNativeChatResult => ({ ok: false, error: '已取消切换' })
    if (cancelled()) return cancelledResult()

    const budgetMs = Math.max(50, options?.timeoutMs ?? tabFocusBudgetMs)
    const deadline = makeFocusDeadline(budgetMs)
    const timeoutResult = (): FocusNativeChatResult => ({
      ok: false,
      timedOut: true,
      error: `切换会话标签超时（${budgetMs}ms）`
    })

    const rawQueries =
      clean.length > 14
        ? [clean.slice(0, 24), clean.slice(0, 12), clean.slice(0, 8)]
        : clean.length > 10
          ? [clean, clean.slice(0, 8)]
          : [clean, clean]
    const queries = rawQueries.filter((q, idx) => q.length > 0 && (idx === 0 || q !== rawQueries[idx - 1]))
    if (queries.length < 2) queries.push(clean)

    const initialDelay = Math.min(Math.max(0, options?.initialDelayMs ?? 0), deadline.remaining())
    if (initialDelay > 0) await sleep(initialDelay)
    if (cancelled()) return cancelledResult()
    if (deadline.expired()) return timeoutResult()

    let lastClickError: string | undefined
    for (let attempt = 0; attempt < queries.length; attempt += 1) {
      if (cancelled()) return cancelledResult()
      if (attempt > 0) {
        const wait = attempt === 1 ? 240 : 320
        if (deadline.remaining() <= wait) return timeoutResult()
        await sleep(wait)
      }
      if (cancelled()) return cancelledResult()
      if (deadline.expired()) return timeoutResult()
      const query = queries[attempt]
      const remainingNow = deadline.remaining()
      const clickReserve = Math.min(
        COMPUTER_CLICK_TIMEOUT_MS,
        Math.max(Math.min(TAB_CLICK_MIN_RESERVE_MS, Math.floor(remainingNow * 0.4)), Math.floor(remainingNow * 0.25))
      )
      const snapshotBudget = Math.min(
        COMPUTER_SNAPSHOT_TIMEOUT_MS,
        Math.max(1, remainingNow - clickReserve)
      )
      const snap = await runJsonWithin(
        [
          'computer',
          'get-app-state',
          '--app',
          ORCA_BUNDLE_ID,
          `--query=${query}`,
          '--no-screenshot',
          '--json'
        ],
        snapshotBudget,
        tmpdir()
      )
      if (cancelled()) return cancelledResult()
      if (!snap.ok) {
        const timedOut = deadline.expired() || isOrcaTimeoutError(snap.error)
        return {
          ok: false,
          ...(timedOut ? { timedOut: true } : {}),
          error: timedOut ? `读取 Orca 窗口元素超时（${budgetMs}ms）` : snap.error || '无法读取 Orca 窗口元素'
        }
      }
      const treeText = (snap.result as { snapshot?: { treeText?: string } } | null)?.snapshot?.treeText || ''
      const hits = findChatElementsInTree(treeText, clean, options)
      if (hits.length === 0) continue

      let retryOnNextAttempt = false
      for (const hit of hits) {
        if (cancelled()) return cancelledResult()
        if (deadline.expired()) return timeoutResult()
        const clickArgs = [
          'computer',
          'click',
          '--app',
          ORCA_BUNDLE_ID,
          '--element-index',
          String(hit.index),
          '--no-screenshot',
          '--json'
        ]
        if (options?.verifyWorkspace && !(await options.verifyWorkspace())) {
          return cancelled() ? cancelledResult() : { ok: false, error: '当前工作区已变化' }
        }
        if (cancelled()) return cancelledResult()
        let clicked = await runJsonWithin(
          clickArgs,
          Math.min(COMPUTER_CLICK_TIMEOUT_MS, Math.max(1, deadline.remaining())),
          tmpdir()
        )
        if (cancelled()) return cancelledResult()
        if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error) && deadline.remaining() > 500) {
          // Explicit user click on 「去查看」 inside Orca: retry once with `--restore-window` when long title ends in `…`.
          if (options?.verifyWorkspace && !(await options.verifyWorkspace())) {
            return cancelled() ? cancelledResult() : { ok: false, error: '当前工作区已变化' }
          }
          if (cancelled()) return cancelledResult()
          clicked = await runJsonWithin(
            [...clickArgs, '--restore-window'],
            Math.min(COMPUTER_CLICK_TIMEOUT_MS, Math.max(1, deadline.remaining())),
            tmpdir()
          )
          if (cancelled()) return cancelledResult()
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
      if (!retryOnNextAttempt || cancelled() || deadline.expired()) break
    }
    if (cancelled()) return cancelledResult()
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

  async function attachBotChatTitles(
    envName: string | undefined,
    sessions: LiveSession[],
    botList: readonly RawBotListRow[],
    titleCache: Map<string, string>,
    probeState: BotTitleProbeState
  ): Promise<{ sessions: LiveSession[]; attemptedAt: number }> {
    const applyCached = (list: LiveSession[]): LiveSession[] => {
      if (titleCache.size === 0) return list
      return list.map((s) => {
        const chatTitle = titleCache.get(s.id)
        return chatTitle && !s.chatTitle ? { ...s, chatTitle } : s
      })
    }
    const botNames = collectBotNamesForEnv(envName, sessions, botList)
    if (botNames.length === 0) return { sessions: applyCached(sessions), attemptedAt: probeState.lastAttemptAt }
    const now = Date.now()
    const withinTtl = probeState.lastAttemptAt > 0 && now - probeState.lastAttemptAt < botTitleTtlMs
    const unprobedBotSessions = sessions.filter(
      (s) => Boolean(s.botName) && !titleCache.has(s.id) && !probeState.probedSessionIds.has(s.id)
    )
    if (withinTtl && unprobedBotSessions.length === 0) {
      return { sessions: applyCached(sessions), attemptedAt: probeState.lastAttemptAt }
    }

    // When TTL is still valid and only newly-appeared bot sessions are unprobed, query only their bots.
    // When TTL expired (or on cold start), refresh all bots in this environment and prune stale probed IDs.
    const targetBotNames = withinTtl
      ? [...new Set(unprobedBotSessions.map((s) => s.botName!.trim()).filter(Boolean))]
      : botNames
    if (targetBotNames.length === 0) {
      return { sessions: applyCached(sessions), attemptedAt: probeState.lastAttemptAt }
    }

    const timeout = envName ? remoteTimeoutMs : 4000
    const results = await Promise.all(
      targetBotNames.map(async (botName) => {
        const res = await runJsonWithin(
          withEnvironment(['bot', 'chats', '--bot', botName, '--all', '--json'], envName),
          timeout,
          tmpdir()
        )
        if (!res.ok) {
          log(`bot chats failed (${envName ? 'remote' : 'local'}): ${res.error || 'unknown error'}`)
          return [] as RawBotChatRow[]
        }
        return ((res.result as { chats?: RawBotChatRow[] } | null)?.chats ?? []) as RawBotChatRow[]
      })
    )
    const attemptedAt = Date.now()
    if (!withinTtl) {
      probeState.lastAttemptAt = attemptedAt
      probeState.probedSessionIds.clear()
      for (const s of sessions) {
        if (s.botName) probeState.probedSessionIds.add(s.id)
      }
    } else {
      for (const s of unprobedBotSessions) {
        probeState.probedSessionIds.add(s.id)
      }
    }
    let next = sessions
    for (const chats of results) {
      if (chats.length === 0) continue
      for (const [id, title] of buildBotChatTitleMap(chats, envName)) {
        titleCache.set(id, title)
      }
      next = applyBotChatTitles(next, chats, envName)
    }
    return { sessions: applyCached(next), attemptedAt: probeState.lastAttemptAt }
  }

  async function runRemoteHostFetch(
    env: SavedEnvironment,
    titleCache: Map<string, string>,
    probeState: BotTitleProbeState,
    orchCache: RemoteOrchestrationCache
  ): Promise<{ sessions: LiveSession[]; botTitleRefreshAt: number }> {
    const [listRes, psRes, inboxRes, workersRes, runsRes, botListRes] = await Promise.all([
      runJsonWithin(withEnvironment(['agent', 'list', '--json'], env.name), remoteTimeoutMs),
      runJsonWithin(withEnvironment(['worktree', 'ps', '--limit', '200', '--json'], env.name), remoteTimeoutMs),
      runJsonWithin(withEnvironment(['orchestration', 'inbox', '--limit', '100', '--full', '--json'], env.name), remoteTimeoutMs),
      runJsonWithin(withEnvironment(['orchestration', 'worker-list', '--limit', '100', '--full', '--json'], env.name), remoteTimeoutMs),
      runJsonWithin(withEnvironment(['orchestration', 'run-list', '--full', '--json'], env.name), remoteTimeoutMs),
      runJsonWithin(withEnvironment(['bot', 'list', '--json'], env.name), remoteTimeoutMs)
    ])
    if (!listRes.ok) throw new Error(listRes.error || '读取远程对话列表失败')
    if (!psRes.ok) throw new Error(psRes.error || '读取远程工作区状态失败')
    const rawAgents = (listRes.result as { agents?: unknown } | null)?.agents
    if (!Array.isArray(rawAgents)) throw new Error('读取远程对话列表结构异常')
    const rawWorktrees = (psRes.result as { worktrees?: unknown } | null)?.worktrees
    if (!Array.isArray(rawWorktrees)) throw new Error('读取远程工作区状态结构异常')

    const resolveOrchSnapshot = <T>(
      label: string,
      res: OrcaJsonResult,
      extracted: unknown,
      cached: T[] | undefined,
      save: (rows: T[]) => void
    ): T[] => {
      if (res.ok && Array.isArray(extracted)) {
        const rows = extracted as T[]
        save(rows)
        return rows
      }
      if ((res.error || '').includes('Unknown command')) {
        return []
      }
      if (cached !== undefined) {
        log(`remote orchestration ${label} failed, reusing last valid snapshot: ${res.error || 'unknown error'}`)
        return cached
      }
      throw new Error(res.error || `读取远程编排数据（${label}）失败`)
    }

    const inboxMessages = resolveOrchSnapshot<RawInboxMessage>(
      'inbox',
      inboxRes,
      (inboxRes.result as { messages?: unknown } | null)?.messages,
      orchCache.inbox,
      (rows) => { orchCache.inbox = rows }
    )
    const workers = resolveOrchSnapshot<RawWorkerRow>(
      'worker-list',
      workersRes,
      (workersRes.result as { workers?: unknown } | null)?.workers,
      orchCache.workers,
      (rows) => { orchCache.workers = rows }
    )
    const runs = resolveOrchSnapshot<RawRunRow>(
      'run-list',
      runsRes,
      (runsRes.result as { runs?: unknown } | null)?.runs,
      orchCache.runs,
      (rows) => { orchCache.runs = rows }
    )
    const rawBots = botListRes.ok ? (botListRes.result as { bots?: unknown } | null)?.bots : undefined
    const botList = (
      Array.isArray(rawBots)
        ? ((orchCache.botList = rawBots as RawBotListRow[]), orchCache.botList)
        : (orchCache.botList ?? [])
    ) as RawBotListRow[]

    const sessions: LiveSession[] = []
    for (const row of rawAgents as RawAgentRow[]) {
      if (!row.orcaSessionId) continue
      const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
      sessions.push({
        id: scopedSessionId(row.orcaSessionId, env.name),
        kind: row.kind === 'terminal' ? 'terminal' : 'chat',
        agent: row.agent || 'agent',
        rawState: normalizeState(row.state),
        worktreeId: row.worktreeId || '',
        host: env.name,
        hostId: env.hostId,
        ownership: 'remote-unverified',
        workspace: row.workspace || '未分组工作区',
        repo: row.repo || '',
        paneKey: row.paneKey || '',
        title: (row.title || '').trim() || row.workspace || '未命名对话',
        lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
        updatedAt,
        activeChildCount: 0,
        hasLiveParent: false
      })
    }

    const worktrees = rawWorktrees as RawPsWorktree[]
    const nowMs = Date.now()
    // Each paired remote environment runs applyWorktreeHierarchy completely isolated from local/other hosts
    // and NEVER reads local SQLite ledgers.
    const enriched = applyWorktreeHierarchy(
      sessions,
      worktrees,
      inboxMessages,
      nowMs,
      workers,
      runs,
      new Map(),
      undefined,
      { includeBotDelegatedDeliverables: false }
    )
    const titled = await attachBotChatTitles(env.name, enriched, botList, titleCache, probeState)
    return {
      sessions: titled.sessions.map((s) => ({
        ...s,
        host: env.name,
        hostId: env.hostId,
        ownership: 'remote-unverified' as const
      })),
      botTitleRefreshAt: titled.attemptedAt
    }
  }

  function pollRemoteHost(env: SavedEnvironment, force = false): Promise<void> {
    if (adapterDisposed) return Promise.resolve()
    const existing = sessionCache.remotes[env.name]
    const now = Date.now()
    if (!force && existing && now < existing.retryAfter) return Promise.resolve()
    const active = remotePollInFlight.get(env.name)
    if (active) return active
    const task = (async () => {
      const previous = sessionCache.remotes[env.name]
      const titleCache = previous?.botChatTitles ?? new Map<string, string>()
      const probeState = getRemoteBotProbeState(env.name)
      const orchCache = getRemoteOrchCache(env.name)
      try {
        const fetched = await runRemoteHostFetch(env, titleCache, probeState, orchCache)
        if (adapterDisposed) return
        sessionCache.remotes[env.name] = {
          sessions: fetched.sessions,
          fetchedAt: Date.now(),
          retryAfter: 0,
          consecutiveFailures: 0,
          botChatTitles: titleCache,
          botTitleRefreshAt: fetched.botTitleRefreshAt
        }
      } catch (err) {
        if (adapterDisposed) return
        const failures = (previous?.consecutiveFailures ?? 0) + 1
        const delay = Math.min(maxBackoffMs, backoffBaseMs * Math.max(1, failures))
        const message = err instanceof Error ? err.message : 'unknown error'
        log(`remote environment poll failed (${failures}): ${message}`)
        sessionCache.remotes[env.name] = {
          sessions: previous?.sessions ?? [],
          fetchedAt: previous?.fetchedAt ?? 0,
          retryAfter: Date.now() + delay,
          consecutiveFailures: failures,
          lastError: message,
          botChatTitles: titleCache,
          botTitleRefreshAt: probeState.lastAttemptAt
        }
      }
    })()
    remotePollInFlight.set(env.name, task)
    void task.finally(() => {
      if (remotePollInFlight.get(env.name) === task) remotePollInFlight.delete(env.name)
    })
    return task
  }

  function cachedRemoteSessions(): LiveSession[] {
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

  function remoteSignature(): string {
    return JSON.stringify(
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
  }

  async function refreshRemoteHosts(force = false): Promise<{ changed: boolean }> {
    if (adapterDisposed) return { changed: false }
    const envRes = await runJsonWithin(['environment', 'list', '--json'], remoteTimeoutMs)
    if (adapterDisposed) return { changed: false }
    if (!envRes.ok) {
      log(`environment list failed: ${envRes.error || 'unknown error'}`)
      return { changed: false }
    }
    const saved = parseSavedEnvironments(envRes.result)
    const before = remoteSignature()
    sessionCache.remoteEnvNames = saved.map((env) => env.name)
    for (const name of Object.keys(sessionCache.remotes)) {
      if (!saved.some((env) => env.name === name)) {
        delete sessionCache.remotes[name]
        remoteBotProbeStates.delete(name)
        remoteOrchCaches.delete(name)
      }
    }
    await Promise.all(saved.map((env) => pollRemoteHost(env, force)))
    if (adapterDisposed) return { changed: false }
    const after = remoteSignature()
    const changed = before !== after
    if (changed) sessionCache.remoteGeneration += 1
    return { changed }
  }

  const adapter: OrcaCliAdapter = {
    getCachedSessions(): SessionListCache {
      return {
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
      }
    },

    async refreshRemoteHosts(force = false): Promise<{ changed: boolean }> {
      return refreshRemoteHosts(force)
    },

    isRemoteRefreshInFlight(): boolean {
      return remotePollInFlight.size > 0
    },

    dispose(): void {
      adapterDisposed = true
    },

    async listSessions(
      pendingQuickReplyOpIds?: ReadonlyMap<string, string>,
      tracked?: ReadonlySet<string>,
      options?: ListSessionsOptions
    ): Promise<LiveSession[]> {
      const [listRes, psRes, inboxResInitial, workersRes, runsRes, botListRes] = await Promise.all([
        callJson(['agent', 'list', '--json']),
        callJson(['worktree', 'ps', '--limit', '200', '--json']),
        callJson(['orchestration', 'inbox', '--limit', '100', '--full', '--json']),
        callJson(['orchestration', 'worker-list', '--limit', '100', '--full', '--json']),
        callJson(['orchestration', 'run-list', '--full', '--json']),
        runJsonWithin(['bot', 'list', '--json'], 4000)
      ])
      if (!listRes.ok) throw new Error(listRes.error || '读取对话列表失败')
      if (!psRes.ok) throw new Error(psRes.error || '读取后台子任务状态失败')

      const rawAgents = (listRes.result as { agents?: unknown } | null)?.agents
      if (!Array.isArray(rawAgents)) {
        throw new Error('读取对话列表结构异常，请稍后重试')
      }
      const rawWorktrees = (psRes.result as { worktrees?: unknown } | null)?.worktrees
      if (!Array.isArray(rawWorktrees)) {
        throw new Error('读取工作区运行状态结构异常，请稍后重试')
      }

      // If `--limit 100 --full` fails transiently (e.g. oversized bodies), fall back gracefully to smaller pages.
      let inboxRes = inboxResInitial
      if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
        inboxRes = await callJson(['orchestration', 'inbox', '--limit', '50', '--full', '--json'])
      }
      if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
        inboxRes = await callJson(['orchestration', 'inbox', '--limit', '20', '--full', '--json'])
      }

      const rows = rawAgents as RawAgentRow[]
      const sessions: LiveSession[] = []
      const liveIds = new Set<string>()
      for (const row of rows) {
        if (!row.orcaSessionId) continue
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
        liveIds.add(bareSessionId(row.orcaSessionId))
        const hostId = typeof row.hostId === 'string' ? row.hostId.trim() : ''
        sessions.push({
          id: row.orcaSessionId,
          kind: row.kind === 'terminal' ? 'terminal' : 'chat',
          agent: row.agent || 'agent',
          rawState: normalizeState(row.state),
          worktreeId: row.worktreeId || '',
          ...(hostId ? { hostId } : {}),
          ownership: 'local',
          workspace: row.workspace || '未分组工作区',
          repo: row.repo || '',
          paneKey: row.paneKey || '',
          title: (row.title || '').trim() || row.workspace || '未命名对话',
          lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
          updatedAt,
          activeChildCount: 0,
          hasLiveParent: false
        })
      }

      // Prune stale cache entries for closed sessions.
      for (const cachedId of launchPromptCache.keys()) {
        if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
      }

      const worktrees = rawWorktrees as RawPsWorktree[]
      // Preserve last valid orchestration snapshots on transient failures instead of silently wiping active children!
      const rawInboxMessages = inboxRes.ok ? (inboxRes.result as { messages?: unknown } | null)?.messages : undefined
      const inboxMessages = Array.isArray(rawInboxMessages)
        ? ((lastValidInbox = rawInboxMessages as RawInboxMessage[]), lastValidInbox)
        : lastValidInbox
      const rawWorkers = workersRes.ok ? (workersRes.result as { workers?: unknown } | null)?.workers : undefined
      const workers = Array.isArray(rawWorkers)
        ? ((lastValidWorkers = rawWorkers as RawWorkerRow[]), lastValidWorkers)
        : lastValidWorkers
      const rawRuns = runsRes.ok ? (runsRes.result as { runs?: unknown } | null)?.runs : undefined
      const runs = Array.isArray(rawRuns)
        ? ((lastValidRuns = rawRuns as RawRunRow[]), lastValidRuns)
        : lastValidRuns
      const localBotList = (
        botListRes.ok && Array.isArray((botListRes.result as { bots?: unknown } | null)?.bots)
          ? ((botListRes.result as { bots: RawBotListRow[] }).bots)
          : []
      ) as RawBotListRow[]

      // Pass 1: enrich with worktree/inbox/worker/run hierarchy (gives `prompt`, `botName`, `promptMailFromKnownSubordinate`).
      const includeDelegated = Boolean(options?.includeBotDelegatedDeliverables)
      const hierarchyOpts: ListSessionsOptions = { includeBotDelegatedDeliverables: includeDelegated }
      const nowMs = Date.now()
      const bindings = await readBindings([...liveIds], [...botHomeSessions(sessions, worktrees).keys()])
      bindings.tracked = tracked
      const initialEnriched = applyWorktreeHierarchy(sessions, worktrees, inboxMessages, nowMs, workers, [...runs, ...bindings.runs], new Map(), undefined, hierarchyOpts)
      const launchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
      const probeQueue: { sid: string; sessionId: string; prompt: string; promptKey: string }[] = []

      for (const s of initialEnriched) {
        const sid = bareSessionId(s.id)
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
          probeQueue.push({ sid, sessionId: s.id, prompt, promptKey })
        }
      }

      if (probeQueue.length > 0) {
        const probed = await Promise.all(
          probeQueue.map(async (item) => ({
            ...item,
            outcome: await probeLaunchDelegation(item.sessionId, item.prompt)
          }))
        )
        for (const res of probed) {
          if (res.outcome.ok) {
            launchPromptCache.set(res.sid, { promptKey: res.promptKey, parsed: res.outcome.parsed })
          }
          if (res.outcome.parsed) launchDelegations.set(res.sid, res.outcome.parsed)
        }
      }

      // Pass 2: attach verified ledger ownership & submission timestamps (single indexed SQLite read).
      const withOwners = await attachTurnOwners(initialEnriched, pendingQuickReplyOpIds)

      // Pass 3: re-apply hierarchy (pure <1ms) using verified `turnReviewOwner` & `turnSubmittedAt`
      // so settled retained workers on new human turns and late-finishing launch coordinators stay exact.
      const baseWithLedger = sessions.map((s, idx) => {
        const o = withOwners[idx]
        return {
          ...s,
          ...(o.turnReviewOwner ? { turnReviewOwner: o.turnReviewOwner } : {}),
          ...(o.turnDeliveryId ? { turnDeliveryId: o.turnDeliveryId } : {}),
          ...(o.turnEffectiveItemId ? { turnEffectiveItemId: o.turnEffectiveItemId } : {}),
          ...(o.turnOperationId ? { turnOperationId: o.turnOperationId } : {}),
          ...(o.turnSubmittedAt ? { turnSubmittedAt: o.turnSubmittedAt } : {}),
          ...(o.lastDirectHumanSubmittedAt ? { lastDirectHumanSubmittedAt: o.lastDirectHumanSubmittedAt } : {}),
          ...(o.turnEffectiveSubmittedAt ? { turnEffectiveSubmittedAt: o.turnEffectiveSubmittedAt } : {}),
          ...(o.effectivePrompt ? { effectivePrompt: o.effectivePrompt } : {}),
          ...(o.turnSenderSessionId ? { turnSenderSessionId: o.turnSenderSessionId } : {}),
          ...(o.turnSenderRelation ? { turnSenderRelation: o.turnSenderRelation } : {}),
          ...(o.turnHasDispatchId ? { turnHasDispatchId: true, turnDispatchId: o.turnDispatchId } : {})
        }
      })
      const localFinal = applyWorktreeHierarchy(baseWithLedger, worktrees, inboxMessages, nowMs, workers, runs, launchDelegations, bindings, hierarchyOpts)
      const localTitled = await attachBotChatTitles(
        undefined,
        localFinal,
        localBotList,
        sessionCache.localBotChatTitles,
        localBotProbeState
      )
      sessionCache.localBotTitleRefreshAt = localTitled.attemptedAt
      sessionCache.local = localTitled.sessions.map((s) => ({ ...s, ownership: 'local' as const }))
      sessionCache.fetchedAt = nowMs

      if (!adapterDisposed && !adapterOptions?.disableBackgroundRemotePoll) {
        // Kick off paired remote polling off the hot path so slow/offline hosts NEVER block local refreshes.
        void refreshRemoteHosts(false)
          .then((res) => {
            if (!adapterDisposed && res.changed) adapterOptions?.onRemoteUpdated?.()
          })
          .catch(() => undefined)
      }
      return [...sessionCache.local, ...cachedRemoteSessions()]
    },

    async focusBotChat(
      botName: string,
      sessionId: string,
      environment?: string,
      options?: FocusBotChatOptions
    ): Promise<{ ok: boolean; focused?: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = bareSessionId(sessionId)
      if (!bot || !bareId) return { ok: false, error: '缺少 bot 名称或会话编号' }
      const env = environment ?? parseScopedSessionId(sessionId).environment
      const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 10000, 10000))
      const res = await runJsonWithin(
        withEnvironment(['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'], env),
        timeoutMs,
        tmpdir()
      )
      if (!res.ok) {
        return { ok: false, error: res.error || '打开 bot 对话失败' }
      }
      if (!res.result || typeof res.result !== 'object') {
        return { ok: false, error: 'bot 对话跳转返回为空，请手动确认' }
      }
      const focused = (res.result as { focused?: boolean }).focused
      if (focused !== true) {
        // Paired headless Orca servers (`orca serve`) have no desktop window, so focused:false is expected there;
        // local desktop sessions must strictly confirm focus before returning ok.
        if (env) return { ok: true, focused: false }
        return { ok: false, focused: false, error: 'bot 对话已打开但未获得焦点' }
      }
      return { ok: true, focused: true }
    },

    async focusNativeChatTab(
      title: string,
      options?: FocusNativeChatOptions
    ): Promise<FocusNativeChatResult> {
      return tryClickNativeChat(title, options)
    },

    async focusSession(
      session: LiveSession,
      options?: FocusSessionOptions
    ): Promise<{ ok: boolean; message?: string }> {
      const cancelled = (): boolean => adapterDisposed || Boolean(options?.isCancelled?.())
      const cancelledResult = (): { ok: boolean; message: string } => ({ ok: false, message: '已取消切换' })
      if (cancelled()) return cancelledResult()
      const deadline = makeFocusDeadline(focusBudgetMs)
      const env = session.host ?? parseScopedSessionId(session.id).environment
      if (env) {
        let remoteChatOpened = false
        const bridge = adapterOptions?.host
        const botBudget = Math.min(2500, deadline.remaining())
        const botPromise: Promise<{ ok: boolean; focused?: boolean; error?: string } | null> =
          session.botName && botBudget > 300
            ? adapter.focusBotChat(session.botName, session.id, env, { timeoutMs: botBudget }).then((res) => {
                remoteChatOpened = res.ok
                if (!res.ok || res.focused === false) {
                  log(`remote focusBotChat (${res.ok ? 'opened-unfocused' : 'failed'})`)
                }
                return res
              })
            : Promise.resolve(null)
        const workspacesPromise: Promise<{ workspaces: WorkspaceRow[]; truncated: boolean } | null> = bridge
          ? raceWithTimeout(bridge.listWorkspaces(), Math.min(2500, Math.max(1, deadline.remaining()))).then(
              (listed) => (listed === TIMEOUT ? null : listed),
              () => null
            )
          : Promise.resolve(null)

        const [botRes, listed] = await Promise.all([botPromise, workspacesPromise])
        if (cancelled()) return cancelledResult()
        if (botRes?.ok && botRes.focused !== false) {
          return { ok: true, message: `已在 ${env} 的 Orca 中打开该 Bot 对话` }
        }
        if (session.kind === 'terminal' && session.paneKey && deadline.remaining() > 500) {
          const list = await runJsonWithin(
            withEnvironment(['terminal', 'list', '--json'], env),
            Math.min(2500, deadline.remaining())
          )
          if (cancelled()) return cancelledResult()
          if (list.ok) {
            const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
            const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
            if (hit?.handle && deadline.remaining() > 300) {
              const sw = await runJsonWithin(
                withEnvironment(['terminal', 'switch', '--terminal', hit.handle, '--json'], env),
                Math.min(2500, deadline.remaining())
              )
              if (cancelled()) return cancelledResult()
              if (sw.ok && !remoteChatOpened) {
                return { ok: true, message: `已在 ${env} 的 Orca 中打开该终端` }
              }
            }
          }
        }

        const listedWorkspaces = listed?.workspaces ?? []
        const listedTruncated = Boolean(listed?.truncated)
        let openedLocally = false
        let targetWorkspaceId: string | null = null
        let targetWorkspaceRow: WorkspaceRow | null = null
        if (bridge) {
          try {
            const workspaceId = pickWorkspaceIdForSession(session, listedWorkspaces, listedTruncated)
            if (workspaceId) {
              if (cancelled()) return cancelledResult()
              targetWorkspaceId = workspaceId
              targetWorkspaceRow = listedWorkspaces.find((w) => w.id === workspaceId) ?? null
              const openBudget = Math.min(3000, Math.max(500, deadline.remaining() - 1000))
              const opened = await raceWithTimeout(bridge.openWorkspace(workspaceId), openBudget)
              if (cancelled()) return cancelledResult()
              if (opened === TIMEOUT) {
                log('remote workspace.open timed out')
              } else if (!opened || opened.opened !== false) {
                openedLocally = true
              }
            }
          } catch {
            log('remote workspace.open failed')
          }
        }

        const display = sessionDisplayTitle(session)
        if (openedLocally && session.kind === 'chat') {
          const verifyRemoteWorkspace = async (): Promise<boolean> => {
            if (cancelled() || !bridge?.readWorkspaceContext || !targetWorkspaceId) return false
            const ctx = await raceWithTimeout(
              bridge.readWorkspaceContext(),
              Math.min(1500, Math.max(100, deadline.remaining()))
            ).catch(() => null)
            if (cancelled() || ctx === TIMEOUT || !ctx) return false
            const lastId = ctx.workspaceId?.trim() ?? ''
            if (lastId) {
              if (lastId === targetWorkspaceId.trim()) return true
              if (targetWorkspaceRow) {
                const focused = findSessionWorkspaces(listedWorkspaces, listedTruncated, { worktreeId: lastId })
                return focused.length === 1 && focused[0] === targetWorkspaceRow
              }
              return false
            }
            const uniqueName = Boolean(
              targetWorkspaceRow &&
                !listedTruncated &&
                listedWorkspaces.filter((w) => w.name === targetWorkspaceRow!.name).length === 1
            )
            return Boolean(
              uniqueName &&
                targetWorkspaceRow &&
                ctx.displayName === targetWorkspaceRow.name &&
                (!targetWorkspaceRow.branch || !ctx.branch || ctx.branch === targetWorkspaceRow.branch)
            )
          }

          let verified = false
          if (bridge?.readWorkspaceContext && targetWorkspaceId) {
            const pollDelayMs = adapterOptions?.runJson ? 1 : 100
            for (let attempt = 0; attempt <= 6 && !cancelled() && !deadline.expired(); attempt += 1) {
              if (attempt > 0) await sleep(Math.min(pollDelayMs, deadline.remaining()))
              if (cancelled()) return cancelledResult()
              if (await verifyRemoteWorkspace()) {
                verified = true
                break
              }
            }
          }
          if (cancelled()) return cancelledResult()

          if (!verified) {
            return {
              ok: true,
              message: `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，未能确认窗口焦点，请手动点击「${display}」标签查看`
            }
          }

          const peers = options?.peerSessions ?? [...sessionCache.local, ...cachedRemoteSessions()]
          const targetHostId = targetWorkspaceRow?.hostId || session.hostId || ''
          const otherTitles: string[] = []
          const otherWorkspaceTitles: string[] = []
          for (const other of peers) {
            if (other.id === session.id || other.kind !== 'chat') continue
            const otherEnv = other.host ?? parseScopedSessionId(other.id).environment ?? ''
            const sameHost =
              otherEnv === env && !(targetHostId && other.hostId && targetHostId !== other.hostId)
            const sameWorkspace =
              sameHost &&
              (targetWorkspaceRow
                ? workspaceMatchesId(targetWorkspaceRow, other.worktreeId) ||
                  (!other.worktreeId && other.workspace === session.workspace)
                : (Boolean(session.worktreeId && other.worktreeId) && session.worktreeId === other.worktreeId) ||
                  (!other.worktreeId && other.workspace === session.workspace))
            const bucket = sameWorkspace ? otherTitles : otherWorkspaceTitles
            const otherLabel = botChatLabel(other.chatTitle)
            if (otherLabel) bucket.push(otherLabel)
            bucket.push(other.title.trim())
            if (other.activityTitle) bucket.push(other.activityTitle.trim())
          }

          const primary = buildChatFocusCandidates(session)[0]
          const remaining = deadline.remaining()
          if (primary && !otherTitles.includes(primary) && remaining > 400) {
            const jumped = await tryClickNativeChat(primary, {
              initialDelayMs: adapterOptions?.runJson ? 0 : 350,
              timeoutMs: Math.min(tabFocusBudgetMs, remaining),
              isCancelled: cancelled,
              verifyWorkspace: verifyRemoteWorkspace,
              otherTitles,
              otherWorkspaceTitles
            })
            if (cancelled()) return cancelledResult()
            if (jumped.ok && (jumped.via === 'tab' || jumped.via === 'sidebar') && (await verifyRemoteWorkspace())) {
              return { ok: true, message: `已在本机 Orca 切到 ${env} 的会话「${primary}」` }
            }
            if (jumped.timedOut || deadline.expired()) {
              return {
                ok: true,
                message: `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，但切换会话标签超时，请手动点击「${display}」标签`
              }
            }
          }
          return {
            ok: true,
            message: `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」，请手动点击「${display}」标签查看`
          }
        }
        if (openedLocally) {
          return {
            ok: true,
            message: `已在本机 Orca 打开 ${env} 的工作区「${session.workspace}」`
          }
        }

        if (cancelled()) return cancelledResult()
        if (session.worktreeId && deadline.remaining() > 500) {
          const wtSelector = /^(?:folder:|id:|identity:|name:|path:)/.test(session.worktreeId)
            ? session.worktreeId
            : `id:${session.worktreeId}`
          const act = await runJsonWithin(
            withEnvironment(['worktree', 'activate', '--worktree', wtSelector, '--json'], env),
            Math.min(3000, deadline.remaining())
          )
          if (cancelled()) return cancelledResult()
          if (act.ok && !remoteChatOpened) {
            return {
              ok: true,
              message: `已通知 ${env} 的 Orca 打开工作区「${session.workspace}」，请在对应窗口查看「${display}」`
            }
          }
        }
        if (remoteChatOpened) {
          return {
            ok: true,
            message: `已在 ${env} 上打开该对话，但本机窗口未切到工作区「${session.workspace}」，可在 ${env} 工作区查看「${display}」`
          }
        }
        return { ok: false, message: `这是 ${env} 上的会话，请在 ${env} 的 Orca 窗口里查看「${display}」` }
      }

      // Local terminal only. Local chat focus always goes through worker.ts's verified workspace path.
      if (session.kind === 'terminal' && session.paneKey && deadline.remaining() > 500) {
        const list = await runJsonWithin(['terminal', 'list', '--json'], Math.min(3000, deadline.remaining()))
        if (cancelled()) return cancelledResult()
        if (list.ok) {
          const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
          const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (hit?.handle && deadline.remaining() > 300) {
            const sw = await runJsonWithin(
              ['terminal', 'switch', '--terminal', hit.handle, '--json'],
              Math.min(3000, deadline.remaining())
            )
            if (cancelled()) return cancelledResult()
            if (sw.ok) return { ok: true }
          }
        }
      }
      return { ok: false, message: '未能定位原终端' }
    },

    async sendReply(session: LiveSession, text: string): Promise<SendReplyResult> {
      const body = text.trim()
      if (!body) return { ok: false, message: '请输入回复内容' }
      if (session.kind !== 'chat') {
        return { ok: false, message: '终端类智能体请点击「去查看」后在终端中回复' }
      }
      const env = session.host ?? parseScopedSessionId(session.id).environment
      const res = await callJson(
        withEnvironment(['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`], env),
        20000
      )
      if (!res.ok) {
        if (res.invalidJson || isOrcaTimeoutError(res.error)) {
          return {
            ok: false,
            uncertain: true,
            message: '回复发送结果未确认，请先切到原对话核对，勿重复发送'
          }
        }
        return { ok: false, message: res.error || '发送回复失败' }
      }
      const obj = res.result && typeof res.result === 'object' ? (res.result as Record<string, unknown>) : null
      const requestId =
        typeof obj?.requestId === 'string'
          ? obj.requestId
          : typeof obj?.operationId === 'string'
            ? obj.operationId
            : undefined
      const messageId = typeof obj?.messageId === 'string' ? obj.messageId : undefined
      return {
        ok: true,
        message: env ? `已发送回复到 ${env}，状态已切回进行中` : '已发送回复，状态已切回进行中',
        ...(requestId ? { requestId } : {}),
        ...(messageId ? { messageId } : {})
      }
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
    },

    async openOwnPanel(panelId: string): Promise<{ ok: boolean; error?: string }> {
      const cleanPanelId = panelId.trim()
      if (!cleanPanelId) return { ok: false, error: '面板编号为空' }

      if (cachedPluginKey) {
        const staleKey = cachedPluginKey
        const opened = await runJsonWithin(['plugin', 'open', staleKey, '--panel', cleanPanelId, '--json'], 8000)
        if (opened.ok) return { ok: true }
        // `no_workspace` means the key is still valid, just no workspace view is active right now.
        if (isNoWorkspaceError(opened)) {
          return { ok: false, error: opened.error || 'no_workspace' }
        }
        // Any other error may mean the plugin was uninstalled/reinstalled under another key: invalidate and re-check once.
        cachedPluginKey = null
        const fresh = await resolveOwnPluginKey(cleanPanelId)
        if (!fresh.ok || fresh.pluginKey === staleKey) {
          return { ok: false, error: opened.error || (fresh.ok ? '打开审查看板失败' : fresh.error) }
        }
        const retried = await runJsonWithin(['plugin', 'open', fresh.pluginKey, '--panel', cleanPanelId, '--json'], 8000)
        if (retried.ok) {
          cachedPluginKey = fresh.pluginKey
          return { ok: true }
        }
        return { ok: false, error: retried.error || opened.error || '打开审查看板失败' }
      }

      const resolved = await resolveOwnPluginKey(cleanPanelId)
      if (!resolved.ok) return resolved
      const opened = await runJsonWithin(['plugin', 'open', resolved.pluginKey, '--panel', cleanPanelId, '--json'], 8000)
      if (opened.ok) {
        cachedPluginKey = resolved.pluginKey
        return { ok: true }
      }
      return { ok: false, error: opened.error || '打开审查看板失败' }
    }
  }
  return adapter
}
