// Local Orca CLI adapter for reading live sessions across all workspaces,
// switching directly into a specific native chat tab or terminal, reading full last reply, and sending quick replies.
import { createProjectBindingReader, createTurnOwnerReader, uuid, type ProjectBindings } from './turnOwner'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { BotItemLink, DispatchContext } from './turnOwner'
import { isProjectSession, type CoordinatorDeliverable, type LiveSession, type RawAgentState } from './protocol'

export interface FocusNativeChatOptions {
  initialDelayMs?: number
  verifyWorkspace?: () => Promise<boolean>
  otherTitles?: string[]
  otherWorkspaceTitles?: string[]
  /** Unique among all live chats with this name. Never logged or sent outside the host. */
  uniquePreview?: string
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
  focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }>
  focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }>
  focusNativeChatTab(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }>
  sendReply(session: LiveSession, text: string): Promise<SendReplyResult>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }>
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'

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
): Promise<{ ok: boolean; result?: unknown; error?: string; invalidJson?: boolean }> {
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
          resolve({ ok: false, error: stderr.trim() || err.message || '无法连接 Orca 运行时' })
          return
        }
        resolve({ ok: false, error: stderr.trim() || 'Orca 命令返回为空', invalidJson: true })
      }
    )
  })
}

function normalizeState(raw: unknown): RawAgentState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'done'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

export function formatSessionRef(sessionId: string): string {
  const bare = sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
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
      visible = close?.[1] ?? label.replace(/,\s*(?:主聊天|Home Chat).*$/i, '')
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

export function createOrcaCliAdapter(): OrcaCliAdapter {
  const attachTurnOwners = createTurnOwnerReader()
  const readBindings = createProjectBindingReader()
  const launchPromptCache = new Map<string, { promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }>()
  let lastValidInbox: RawInboxMessage[] = []
  let lastValidWorkers: RawWorkerRow[] = []
  let lastValidRuns: RawRunRow[] = []

  async function tryClickNativeChat(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
    const clean = title.trim()
    if (!clean) return { ok: false, error: '对话标题为空' }

    const rawQueries =
      clean.length > 14
        ? [clean.slice(0, 24), clean.slice(0, 12), clean.slice(0, 8)]
        : clean.length > 10
          ? [clean, clean.slice(0, 8)]
          : [clean, clean]
    const queries = rawQueries.filter((q, idx) => q.length > 0 && (idx === 0 || q !== rawQueries[idx - 1]))
    if (queries.length < 2) queries.push(clean)

    const initialDelay = Math.max(0, options?.initialDelayMs ?? 0)
    if (initialDelay > 0) await sleep(initialDelay)

    let lastClickError: string | undefined
    for (let attempt = 0; attempt < queries.length; attempt += 1) {
      if (attempt > 0) await sleep(attempt === 1 ? 240 : 320)
      const query = queries[attempt]
      const snap = await runOrcaJson(
        [
          'computer',
          'get-app-state',
          '--app',
          ORCA_BUNDLE_ID,
          `--query=${query}`,
          '--no-screenshot',
          '--json'
        ],
        8000,
        tmpdir()
      )
      if (!snap.ok) {
        return { ok: false, error: snap.error || '无法读取 Orca 窗口元素' }
      }
      const treeText = (snap.result as { snapshot?: { treeText?: string } } | null)?.snapshot?.treeText || ''
      const hits = findChatElementsInTree(treeText, clean, options)
      if (hits.length === 0) continue

      let retryOnNextAttempt = false
      for (const hit of hits) {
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
          return { ok: false, error: '当前工作区已变化' }
        }
        let clicked = await runOrcaJson(clickArgs, 8000, tmpdir())
        if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error)) {
          // Explicit user click on 「去查看」 inside Orca: retry once with `--restore-window` when long title ends in `…`.
          if (options?.verifyWorkspace && !(await options.verifyWorkspace())) return { ok: false, error: '当前工作区已变化' }
          clicked = await runOrcaJson([...clickArgs, '--restore-window'], 8000, tmpdir())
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
        return { ok: false, error: lastClickError }
      }
      if (!retryOnNextAttempt) break
    }
    return { ok: false, error: lastClickError || '未在当前窗口找到对应对话标签' }
  }

  async function probeLaunchDelegation(
    sessionId: string,
    psPrompt: string
  ): Promise<{ ok: boolean; parsed: ParsedDelegatedLaunchPrompt | null }> {
    const res = await runOrcaJson(
      ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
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

  return {
    async listSessions(
      pendingQuickReplyOpIds?: ReadonlyMap<string, string>,
      tracked?: ReadonlySet<string>,
      options?: ListSessionsOptions
    ): Promise<LiveSession[]> {
      const [listRes, psRes, inboxResInitial, workersRes, runsRes] = await Promise.all([
        runOrcaJson(['agent', 'list', '--json']),
        runOrcaJson(['worktree', 'ps', '--limit', '200', '--json']),
        runOrcaJson(['orchestration', 'inbox', '--limit', '100', '--full', '--json']),
        runOrcaJson(['orchestration', 'worker-list', '--limit', '100', '--full', '--json']),
        runOrcaJson(['orchestration', 'run-list', '--full', '--json'])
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
        inboxRes = await runOrcaJson(['orchestration', 'inbox', '--limit', '50', '--full', '--json'])
      }
      if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
        inboxRes = await runOrcaJson(['orchestration', 'inbox', '--limit', '20', '--full', '--json'])
      }

      const rows = rawAgents as RawAgentRow[]
      const sessions: LiveSession[] = []
      const liveIds = new Set<string>()
      for (const row of rows) {
        if (!row.orcaSessionId) continue
        const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
        liveIds.add(bareSessionId(row.orcaSessionId))
        sessions.push({
          id: row.orcaSessionId,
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
      return applyWorktreeHierarchy(baseWithLedger, worktrees, inboxMessages, nowMs, workers, runs, launchDelegations, bindings, hierarchyOpts)
    },

    async focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = sessionId.replace(/^chat:/, '').replace(/^orca_session_id:/, '').trim()
      if (!bot || !bareId) return { ok: false, error: '缺少 bot 名称或会话编号' }
      const res = await runOrcaJson(
        ['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'],
        10000,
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
        return { ok: false, error: 'bot 对话已打开但未获得焦点' }
      }
      return { ok: true }
    },

    async focusNativeChatTab(
      title: string,
      options?: FocusNativeChatOptions
    ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
      return tryClickNativeChat(title, options)
    },

    async focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }> {
      // Terminal only. Chat focus always goes through the worker's verified workspace path.
      if (session.kind === 'terminal' && session.paneKey) {
        const list = await runOrcaJson(['terminal', 'list', '--json'])
        if (list.ok) {
          const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
          const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (hit?.handle) {
            const sw = await runOrcaJson(['terminal', 'switch', '--terminal', hit.handle, '--json'])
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
      const res = await runOrcaJson(
        ['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`],
        20000
      )
      if (!res.ok) {
        if (res.invalidJson || /ETIMEDOUT|timed out/i.test(res.error || '')) {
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
        message: '已发送回复，状态已切回进行中',
        ...(requestId ? { requestId } : {}),
        ...(messageId ? { messageId } : {})
      }
    },

    async readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; error?: string }> {
      const res = await runOrcaJson(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'])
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
}
