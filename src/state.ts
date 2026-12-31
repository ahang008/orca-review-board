// Pure state machine for the three-state review board:
// working (进行中, including human coordinators still waiting on live child workers/subagents)
// -> review (待我审查, persistent intermediate state only after ALL background work finishes)
// -> done (已完成, explicit manual sign-off).
//
// Strict fail-closed admission:
// Only verified `human` / `top_level_briefing` turns, operation-bound Review Board quick replies,
// version-bound manual reopens, and Rule A `blocked`/`waiting` decisions admit the current conversation.
// Verified completed handoffs and direct item leads are reconciled independently of that conversation.
import type {
  ActiveChild,
  CoordinatorDeliverable,
  LiveSession,
  RawAgentState,
  ReviewBucket,
  ReviewCard,
  ReviewOwnership,
  WorkspaceOption
} from './protocol'

export interface PreservedHumanReview {
  reviewSinceAt: number
  replyVersion: string
  replyHash: string
  replyPreview: string
  deliveryId?: string | null
  updatedAt: number
}

export interface StoredSessionRecord {
  /** Keep an older, partial ledger poll from rediscovering a superseded dispatch. */
  retiredDispatchKeys?: string[]
  retiredHandoffs?: { key: string; version: string }[]
  viewedVersion?: string | null
  viewedAt?: number | null
  /** Legacy per-delivery reads are only used to migrate a fully viewed card. */
  viewedDeliverables?: Record<string, { version: string; viewedAt: number }>
  approvedDeliverables?: Record<string, { version: string; approvedAt: number }>
  pendingDeliverables?: CoordinatorDeliverable[]
  /** The normal conversation state underneath a single card with pending deliverables. */
  deliveryBase?: { bucket: ReviewBucket; suppressed?: boolean; reviewSinceAt: number | null; running: boolean }
  /** Persists across unverified polls after retiring a delivery overlay so an unconfirmed briefing/human reply is never dropped as a stale >10m first-seen chat. */
  migratedFromDeliveryOverlay?: boolean
  /** Survives clearing the parent reply baseline on done -> working -> review. */
  projectCutoffAt?: number
  id: string
  bucket: ReviewBucket
  /** True when this session is hidden from all user-visible queues (agent-owned or unverified), NOT completed. */
  suppressed?: boolean
  lastRawState: RawAgentState
  lastUpdatedAt: number
  lastReplyHash: string
  reviewSinceAt: number | null
  /** Only a direct human reply can become a preserved review during background work. */
  reviewOrigin?: 'human' | 'briefing' | 'decision' | 'manual_reopen' | 'legacy' | null
  reviewDeliveryId?: string | null
  reviewReplyVersion?: string | null
  reviewReplyPreview?: string | null
  /** Preserves an unconfirmed human review while a background agent task runs or finishes on the same session. */
  preservedReview?: PreservedHumanReview | null
  completedAt: number | null
  completedTurnAt: number | null
  completedReplyHash: string | null
  completedDeliveryId?: string | null
  pendingReplyAt?: number | null
  pendingBaseUpdatedAt?: number | null
  pendingBaseReplyHash?: string | null
  pendingBaseDeliveryId?: string | null
  pendingBasePromptHash?: string | null
  /** Tracks a coordinator that emitted an interim progress update while child workers were still running. */
  waitingForChildren?: boolean
  /** True whenever the previous poll observed active child workers (even while parent rawState was `working`). */
  hadActiveChildren?: boolean
  waitingChildrenBaseUpdatedAt?: number | null
  waitingChildrenBaseReplyHash?: string | null
  waitingChildrenBaseDeliveryId?: string | null
  childrenClearedAt?: number | null
  /** True when active children cleared > CHILD_HANDOFF_GRACE_MS ago with no new final synthesis reply yet. */
  handoffStalled?: boolean
  /** True when the session entered `working` solely due to workspace-rolled-up background sub-agents (no orchestration mail expected). */
  waitingWorkspaceSubAgentsOnly?: boolean
  /** Remembers whether the main chat had an unconfirmed `review` or was `done` before workspace sub-agents started. */
  preSubAgentBucket?: 'review' | 'done' | null
  /** Tracks latest observed prompt hash, direct human turn start time, and whether an unanswered human turn is open. */
  lastPromptHash?: string | null
  lastHumanPromptAt?: number | null
  /** Per-session direct input cutoff. Superseding a review never signs a delivery. */
  lastDirectHumanInputAt?: number | null
  pendingHumanTurn?: boolean
  /** Prompt hash recognized as an agent-launched delegation (survives restarts/transcript scrolling until prompt changes). */
  agentDelegatedPromptHash?: string | null
  /** Exact command receipt operation_id returned by `orca agent send --json` for a Review Board quick reply. */
  quickReplyOperationId?: string | null
  /** Normalized prefix fallback when `orca agent send` did not return an operation ID. */
  quickReplyPrefix?: string | null
  manualReopenAt?: number | null
  manualReopenDeliveryId?: string | null
  manualReopenReplyHash?: string | null
  manualReopenPromptHash?: string | null
  lastSeenAt: number
}

export interface PersistedReviewStore {
  version: 1
  bootstrapped: boolean
  /** One-time migration flag to clear legacy pre-v2 misclassified `pendingHumanTurn` on active delegated handoffs. */
  delegationMigrationV3?: boolean
  records: Record<string, StoredSessionRecord>
}

const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
const QUICK_REPLY_GRACE_MS = 20_000
const CHILD_HANDOFF_GRACE_MS = 45_000
const COLD_AGENT_REPLY_WINDOW_MS = 3 * 60 * 1000
const STALE_DISCOVERY_MS = 10 * 60 * 1000
const TIMESTAMP_JITTER_MS = 5_000

const BUCKET_RANK: Record<ReviewBucket, number> = { review: 0, working: 1, done: 2 }

export function emptyStore(): PersistedReviewStore {
  return { version: 1, bootstrapped: false, delegationMigrationV3: true, records: {} }
}

function normalizeApprovals(raw: unknown): StoredSessionRecord['approvedDeliverables'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const valid: NonNullable<StoredSessionRecord['approvedDeliverables']> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (!key || key in Object.prototype || !entry || typeof entry !== 'object' ||
        typeof entry.version !== 'string' || !entry.version.trim() ||
        !Number.isFinite(entry.approvedAt) || entry.approvedAt <= 0) continue
    valid[key] = { version: entry.version, approvedAt: entry.approvedAt }
  }
  return Object.keys(valid).length ? valid : undefined
}

function normalizeViewedDeliverables(raw: unknown): StoredSessionRecord['viewedDeliverables'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const valid: NonNullable<StoredSessionRecord['viewedDeliverables']> = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (!id || id in Object.prototype || !entry || typeof entry !== 'object' ||
        typeof entry.version !== 'string' || !entry.version.trim() ||
        !Number.isFinite(entry.viewedAt) || entry.viewedAt <= 0) continue
    valid[id] = { version: entry.version, viewedAt: entry.viewedAt }
  }
  return Object.keys(valid).length ? valid : undefined
}

export function normalizeStore(raw: unknown): PersistedReviewStore {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const v = raw as Partial<PersistedReviewStore>
  if (v.version !== 1 || !v.records || typeof v.records !== 'object') return emptyStore()
  const records = { ...v.records }
  for (const [id, rec] of Object.entries(records)) {
    if (rec && (Object.hasOwn(rec, 'viewedTargets') || rec.viewedVersion !== undefined || rec.viewedAt !== undefined || rec.viewedDeliverables ||
        Object.hasOwn(rec, 'lastDirectHumanInputAt') || rec.approvedDeliverables || rec.pendingDeliverables)) records[id] = compactStoredRecord(rec)
  }
  return {
    version: 1,
    bootstrapped: Boolean(v.bootstrapped),
    ...(v.delegationMigrationV3 ? { delegationMigrationV3: true } : {}),
    records
  }
}

/** Deterministic lightweight hash to detect a new assistant reply even if timestamps match or are absent. */
export function hashText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

/** Stable version token identifying a specific assistant reply shown on a Review card. */
export function computeReplyVersion(
  s: Pick<LiveSession, 'turnDeliveryId' | 'prompt' | 'lastAssistantMessage' | 'updatedAt'>
): string {
  const replyHash = hashText(s.lastAssistantMessage)
  if (s.turnDeliveryId) return `d:${s.turnDeliveryId}:${replyHash}`
  return `p:${hashText(s.prompt || '')}:${replyHash}:${s.updatedAt}`
}

export function readableReply(text?: string | null): string {
  if (typeof text !== 'string') return ''
  return text.split(/\r?\n/).filter(line => !/^\s*Viewed images?\s*\.?\s*$/i.test(line)).join('\n').trim()
}

export function compactReply(text: string, maxLen = 140): string {
  const cleaned = readableReply(text)
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    // Linear-time markdown link stripping (angle-bracket paths, nested parens, and truncated unclosed links).
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    // Strip any stray raw file:// URIs or angle-bracket file paths.
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/<[^>]*\/[^>]*>/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned
}

export function parseHiddenWorkspaces(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function isWorkspaceHidden(workspaceName: string, hiddenWorkspaces: readonly string[]): boolean {
  const target = workspaceName.trim().toLowerCase()
  if (!target) return false
  return hiddenWorkspaces.some((w) => w.trim().toLowerCase() === target)
}

/**
 * Explicit source/ownership marker. Local sessions use strict local ledger attribution;
 * remote paired-environment sessions cannot be verified against a remote SQLite ledger
 * on this machine and are treated fail-closed (`remote-unverified`) by default.
 */
export function sessionOwnership(session: Pick<LiveSession, 'ownership' | 'host' | 'id'>): ReviewOwnership {
  if (session.ownership === 'local' || session.ownership === 'remote-unverified') return session.ownership
  if (session.host || /^env:[^/]+\//i.test(session.id || '')) return 'remote-unverified'
  return 'local'
}

export function isRemoteUnverified(session: Pick<LiveSession, 'ownership' | 'host' | 'id'>): boolean {
  return sessionOwnership(session) === 'remote-unverified'
}

function cardDisplayTitle(session: Pick<LiveSession, 'chatTitle' | 'title' | 'workspace'>): string {
  const chatTitle = (session.chatTitle || '').trim()
  if (chatTitle && !/^home$/i.test(chatTitle)) return chatTitle
  return session.title || session.workspace || '未命名对话'
}

function hasReplyTextChanged(
  session: LiveSession,
  replyHash: string,
  baseReplyHash: string | null | undefined
): boolean {
  return (
    baseReplyHash !== null &&
    baseReplyHash !== undefined &&
    replyHash !== baseReplyHash &&
    session.lastAssistantMessage.trim() !== ''
  )
}

function hasNewerReply(
  session: LiveSession,
  replyHash: string,
  baseUpdatedAt: number | null | undefined,
  baseReplyHash: string | null | undefined,
  promptChanged = false,
  baseDeliveryId?: string | null
): boolean {
  if (session.lastAssistantMessage.trim() === '') return false
  // Delivery ID changed -> provably a newer turn even if prompt AND reply text are identical!
  if (session.turnDeliveryId && baseDeliveryId && session.turnDeliveryId !== baseDeliveryId) {
    return true
  }
  if (hasReplyTextChanged(session, replyHash, baseReplyHash)) return true
  // Guard against 1-ms timestamp jitter when Orca reopens a sleeping historical session with identical reply text:
  // only resurrect on timestamp alone if time advanced meaningfully (>5s) AND (prompt changed, verified human repeat turn, or no base hash).
  const timeAdvancedSignificantly =
    baseUpdatedAt !== null &&
    baseUpdatedAt !== undefined &&
    baseUpdatedAt > 0 &&
    session.updatedAt > 0 &&
    session.updatedAt - baseUpdatedAt > TIMESTAMP_JITTER_MS
  if (!timeAdvancedSignificantly) return false
  return promptChanged || session.turnReviewOwner === 'human' || !baseReplyHash
}

export interface ReconcileOptions {
  now: number
  seedExistingDoneOnFirstRun: boolean
  /** When false (default), Bot-delegated deliverables (`bot_item_lead` / `bot_handoff`) stay with the issuing Bot. */
  includeBotDelegatedDeliverables?: boolean
  /**
   * When false (default, fail-closed), remote paired-environment sessions never create or mutate review records
   * and are excluded from visible cards while counted in `hiddenRemoteCount`.
   */
  showRemoteUnverified?: boolean
}

export interface ReconcileResult {
  store: PersistedReviewStore
  newlyInReview: LiveSession[]
}

const COMPACT_OPTIONAL_KEYS: readonly (keyof StoredSessionRecord)[] = [
  'viewedVersion',
  'viewedAt',
  'viewedDeliverables',
  'approvedDeliverables',
  'pendingDeliverables',
  'deliveryBase',
  'migratedFromDeliveryOverlay',
  'projectCutoffAt',
  'lastDirectHumanInputAt',
  'suppressed',
  'reviewOrigin',
  'reviewDeliveryId',
  'reviewReplyVersion',
  'reviewReplyPreview',
  'preservedReview',
  'completedDeliveryId',
  'pendingReplyAt',
  'pendingBaseUpdatedAt',
  'pendingBaseReplyHash',
  'pendingBaseDeliveryId',
  'pendingBasePromptHash',
  'waitingForChildren',
  'hadActiveChildren',
  'waitingChildrenBaseUpdatedAt',
  'waitingChildrenBaseReplyHash',
  'waitingChildrenBaseDeliveryId',
  'childrenClearedAt',
  'handoffStalled',
  'waitingWorkspaceSubAgentsOnly',
  'preSubAgentBucket',
  'agentDelegatedPromptHash',
  'quickReplyOperationId',
  'quickReplyPrefix',
  'manualReopenAt',
  'manualReopenDeliveryId',
  'manualReopenReplyHash',
  'manualReopenPromptHash'
]

function compactStoredRecord(rec: StoredSessionRecord): StoredSessionRecord {
  const out: Record<string, unknown> = { ...rec,
    viewedDeliverables: normalizeViewedDeliverables(rec.viewedDeliverables),
    approvedDeliverables: normalizeApprovals(rec.approvedDeliverables) }
  // Legacy per-project views never imply a view of any specific deliverable.
  delete out.viewedTargets
  if (!Number.isFinite(rec.lastDirectHumanInputAt) || !(rec.lastDirectHumanInputAt! > 0)) delete out.lastDirectHumanInputAt
  if (typeof rec.viewedVersion !== 'string' || !rec.viewedVersion.trim() ||
      !Number.isFinite(rec.viewedAt) || !(rec.viewedAt! > 0)) {
    delete out.viewedVersion
    delete out.viewedAt
  }
  if (rec.pendingDeliverables) {
    const pending = Array.isArray(rec.pendingDeliverables) ? rec.pendingDeliverables.filter(d =>
      d && typeof d.deliverableKey === 'string' && d.deliverableKey && !(d.deliverableKey in Object.prototype) &&
      typeof d.deliverableVersion === 'string' && d.deliverableVersion && Number.isFinite(d.deliveredAt) &&
      typeof d.subject === 'string' && typeof d.fromBotName === 'string') : []
    out.pendingDeliverables = pending.length ? pending : undefined
  }
  for (const key of COMPACT_OPTIONAL_KEYS) {
    const val = out[key]
    if (val === undefined || val === null || val === false) {
      delete out[key]
    }
  }
  return out as unknown as StoredSessionRecord
}

function clearPendingFields(): Pick<
  StoredSessionRecord,
  | 'pendingReplyAt'
  | 'pendingBaseUpdatedAt'
  | 'pendingBaseReplyHash'
  | 'pendingBaseDeliveryId'
  | 'pendingBasePromptHash'
  | 'waitingForChildren'
  | 'hadActiveChildren'
  | 'waitingChildrenBaseUpdatedAt'
  | 'waitingChildrenBaseReplyHash'
  | 'waitingChildrenBaseDeliveryId'
  | 'childrenClearedAt'
  | 'handoffStalled'
  | 'waitingWorkspaceSubAgentsOnly'
  | 'preSubAgentBucket'
> {
  return {
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    pendingBaseDeliveryId: null,
    pendingBasePromptHash: null,
    waitingForChildren: false,
    hadActiveChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    waitingChildrenBaseDeliveryId: null,
    childrenClearedAt: null,
    handoffStalled: false,
    waitingWorkspaceSubAgentsOnly: false,
    preSubAgentBucket: null
  }
}

function normalizeQuickReplyPrefix(text: string | null | undefined): string | null {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, 120) : null
}

function isPreSendSnapshot(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  replyHash: string,
  promptHash: string | null
): boolean {
  if (!old || old.pendingReplyAt == null) return false
  if (old.pendingBaseDeliveryId && s.turnDeliveryId) {
    return s.turnDeliveryId === old.pendingBaseDeliveryId && replyHash === old.pendingBaseReplyHash
  }
  const sameReply = old.pendingBaseReplyHash == null || replyHash === old.pendingBaseReplyHash
  const samePrompt = old.pendingBasePromptHash == null || promptHash === old.pendingBasePromptHash
  return sameReply && samePrompt
}

function matchesBoardQuickReply(
  s: LiveSession,
  quickReplyOperationId: string | null | undefined,
  quickReplyPrefix: string | null | undefined
): boolean {
  // Primary: exact cryptographic operation ID match (prevents cross-sender same-text spoofing).
  if (quickReplyOperationId) {
    if (s.turnOperationId) return s.turnOperationId === quickReplyOperationId
    if (s.turnReviewOwner === 'unverified') return false
  }
  // Fallback ONLY when no operation ID is available on the session (legacy CLI / synthetic tests).
  if (!quickReplyPrefix) return false
  if (s.turnReviewOwner === 'unverified') return false
  if (s.promptMailType || s.isDispatchedWorkerPrompt || s.isAgentLaunchedDelegation) return false
  for (const raw of [s.prompt, s.effectivePrompt]) {
    const prompt = (raw || '').replace(/\s+/g, ' ').trim()
    if (!prompt) continue
    if (prompt === quickReplyPrefix) return true
    if (quickReplyPrefix.length >= 24 && prompt.startsWith(quickReplyPrefix)) return true
    if (prompt.length >= 24 && quickReplyPrefix.startsWith(prompt)) return true
  }
  return false
}

function isManualReopenActive(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  promptHash: string | null,
  replyHash: string
): boolean {
  if (!old?.manualReopenAt) return false
  // Bind to exact delivery ID when available (100% immune to timestamp jitter, expires immediately on new turn).
  if (old.manualReopenDeliveryId && s.turnDeliveryId) {
    return old.manualReopenDeliveryId === s.turnDeliveryId
  }
  // Fallback when delivery ID is absent: match exact reply & prompt hashes (immune to +1ms updatedAt jitter).
  if (old.manualReopenReplyHash != null) {
    const sameReply = old.manualReopenReplyHash === replyHash
    const samePrompt = old.manualReopenPromptHash == null || old.manualReopenPromptHash === promptHash
    return sameReply && samePrompt
  }
  // Legacy persisted record created before versioned manualReopen fields existed.
  return old.manualReopenAt >= Math.max(s.updatedAt, s.lastOutgoingAgentReplyAt ?? 0, s.lastIncomingDelegationAt ?? 0)
}

function computeHumanTurnTracking(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  now: number,
  manualReopenActive: boolean,
  runLegacyDelegationMigration = false
): {
  promptHash: string | null
  humanPromptAt: number | null
  pendingHumanTurn: boolean
  agentDelegatedPromptHash: string | null
  promptChanged: boolean
} {
  const promptText = (s.prompt || '').trim()
  const promptHash = promptText ? hashText(promptText) : (old?.lastPromptHash ?? null)
  const promptChanged = Boolean(old?.lastPromptHash && promptHash && old.lastPromptHash !== promptHash)
  const isMailPrompt = Boolean(s.promptMailType)
  const isWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt)
  const persistedDelegatedPrompt = Boolean(
    !promptChanged && old?.agentDelegatedPromptHash && promptHash && old.agentDelegatedPromptHash === promptHash
  )
  const isAgentDelegatedPrompt = Boolean(s.isAgentLaunchedDelegation) || persistedDelegatedPrompt
  let humanPromptAt = old?.lastHumanPromptAt ?? null
  let pendingHumanTurn = Boolean(old?.pendingHumanTurn && humanPromptAt !== null)

  if (isAgentDelegatedPrompt && !promptChanged && !manualReopenActive) {
    pendingHumanTurn = false
    humanPromptAt = null
  }
  if (s.turnReviewOwner === 'agent' && !manualReopenActive) {
    // Verified non-human turn from local ledger: never poison `pendingHumanTurn` while working or done.
    pendingHumanTurn = false
    humanPromptAt = null
  }

  if (
    runLegacyDelegationMigration &&
    pendingHumanTurn &&
    !manualReopenActive &&
    !s.botName &&
    (s.rawState === 'working' || (s.activeChildCount ?? 0) > 0) &&
    (s.promptMailType || '').toLowerCase() === 'handoff' &&
    (s.lastOutgoingAgentReplyAt ?? 0) >= (humanPromptAt ?? 0)
  ) {
    pendingHumanTurn = false
    humanPromptAt = null
  }

  const verifiedHuman = s.turnReviewOwner === 'human' || s.turnReviewOwner === 'top_level_briefing'
  if (verifiedHuman && promptText && !isMailPrompt && !isWorkerPrompt && !isAgentDelegatedPrompt) {
    const repeatFastTurn =
      Boolean(old) &&
      old!.lastRawState === 'done' &&
      s.rawState === 'done' &&
      (Boolean(s.turnDeliveryId && old?.completedDeliveryId && s.turnDeliveryId !== old.completedDeliveryId) ||
        s.updatedAt - (old?.lastUpdatedAt ?? 0) > TIMESTAMP_JITTER_MS) &&
      s.lastAssistantMessage.trim() !== ''
    if (s.rawState === 'working') {
      const started = s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : now
      if (humanPromptAt === null || started > humanPromptAt || promptChanged) {
        humanPromptAt = started
      }
      pendingHumanTurn = true
    } else if (promptChanged || repeatFastTurn) {
      const turnTs = s.updatedAt > 0 ? s.updatedAt : now
      if (humanPromptAt === null || turnTs > humanPromptAt) {
        humanPromptAt = turnTs
      }
      pendingHumanTurn = true
    }
  }
  return {
    promptHash,
    humanPromptAt,
    pendingHumanTurn,
    agentDelegatedPromptHash: isAgentDelegatedPrompt ? promptHash : null,
    promptChanged
  }
}

/**
 * Determines whether a finished (`done`) turn is owned by another live Bot/coordinator
 * (so the Bot/coordinator reviews it rather than pushing a duplicate card to the user's review queue).
 */
export function isAgentReviewedTurn(
  s: LiveSession,
  lastHumanPromptAt: number | null,
  pendingHumanTurn = false,
  manualReopenActive = false,
  persistedAgentDelegatedPrompt = false,
  quickReplyOperationId: string | null = null,
  quickReplyPrefix: string | null = null,
  inQuickReplyGrace = false
): boolean {
  const outReplyAt = s.lastOutgoingAgentReplyAt ?? 0
  const inDelegAt = s.lastIncomingDelegationAt ?? 0
  const humanAt = lastHumanPromptAt ?? 0

  // 0a. Active manual reopen or bound Review Board quick reply always wins.
  if (manualReopenActive) return false
  if (inQuickReplyGrace || matchesBoardQuickReply(s, quickReplyOperationId, quickReplyPrefix)) {
    return false
  }

  const sentReplyThisTurn =
    outReplyAt > 0 &&
    (humanAt > 0
      ? outReplyAt >= humanAt
      : s.updatedAt > 0
        ? s.updatedAt >= outReplyAt - 5_000 && s.updatedAt - outReplyAt <= COLD_AGENT_REPLY_WINDOW_MS
        : false)

  // 0b. Explicit ledger-verified ownership is authoritative.
  if (s.turnReviewOwner === 'agent') return true
  if (s.turnReviewOwner === 'human') return false
  if (s.turnReviewOwner === 'top_level_briefing') {
    if (s.botName && s.lastOutgoingAgentReplyToIsBot && sentReplyThisTurn) return true
    return false
  }

  // 1. Structural agent-subordinate signals (even when ledger is unavailable).
  if (
    s.hasLiveParent ||
    s.isSupervisedWorker ||
    s.isAgentLaunchedDelegation ||
    persistedAgentDelegatedPrompt ||
    s.promptMailFromRunId ||
    s.isDispatchedWorkerPrompt
  ) {
    return true
  }

  // 2. Direct human turn vs agent-launched session reporting back to Bot/coordinator.
  const hasInterleavedDelegation = humanAt > 0 && inDelegAt > humanAt
  if (pendingHumanTurn && humanAt > 0) {
    if (!s.botName && sentReplyThisTurn && !hasInterleavedDelegation) {
      return true
    }
    return false
  }

  // 3. Bots replying to another Bot are agent-reviewed.
  if (s.botName) {
    return Boolean(s.lastOutgoingAgentReplyToIsBot && sentReplyThisTurn)
  }

  if (sentReplyThisTurn) return true

  // 4. Current turn was triggered by an Orca inter-agent mail envelope (`──── From: ... (<type>) ────`).
  const mailType = (s.promptMailType || '').toLowerCase()
  if (mailType) {
    if (mailType === 'handoff' || mailType === 'directive' || mailType === 'dispatch') {
      return true
    }
    if (mailType === 'question' && !s.promptMailFromKnownSubordinate) {
      return true
    }
    const latestUpstreamAt = Math.max(inDelegAt, outReplyAt)
    if (latestUpstreamAt > 0 && latestUpstreamAt >= humanAt) {
      return true
    }
  }

  return false
}

type AdmissionKind = 'human_visible' | 'agent_owned' | 'unverified'

function classifyAdmission(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  humanPromptAt: number | null,
  pendingHumanTurn: boolean,
  manualReopenActive: boolean,
  persistedAgentDelegatedPrompt: boolean,
  quickReplyOperationId: string | null,
  quickReplyPrefix: string | null,
  inQuickReplyGrace: boolean
): AdmissionKind {
  if (manualReopenActive) return 'human_visible'
  if (inQuickReplyGrace || matchesBoardQuickReply(s, quickReplyOperationId, quickReplyPrefix)) {
    return 'human_visible'
  }
  if (s.turnReviewOwner === 'human') return 'human_visible'
  if (s.turnReviewOwner === 'top_level_briefing') {
    const agentReviewed = isAgentReviewedTurn(
      s,
      humanPromptAt,
      pendingHumanTurn,
      false,
      persistedAgentDelegatedPrompt,
      null,
      null,
      false
    )
    return agentReviewed ? 'agent_owned' : 'human_visible'
  }
  if (s.turnReviewOwner === 'agent') return 'agent_owned'

  // `turnReviewOwner` is `'unverified'` or omitted (`undefined`):
  // Structural agent-owned signals classify as `agent_owned`; everything else stays strictly `unverified` (fail-closed!).
  if (
    isAgentReviewedTurn(
      s,
      humanPromptAt,
      pendingHumanTurn,
      false,
      persistedAgentDelegatedPrompt,
      null,
      null,
      false
    )
  ) {
    return 'agent_owned'
  }
  // If an explicit top-level Bot has no ledger proof on a non-macOS platform, still stay `unverified` unless previously proven.
  void old
  return 'unverified'
}

function extractPreservedHumanReview(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  replyHash: string,
  promptChanged: boolean
): PreservedHumanReview | null {
  if (old?.reviewOrigin !== 'human' || old.bucket !== 'review' || old.suppressed) return null
  // Only preserve when the incoming agent turn is genuinely a DIFFERENT turn/activity than the unconfirmed human reply.
  const isDifferentTurn =
    s.rawState === 'working' ||
    (s.activeChildCount ?? 0) > 0 ||
    promptChanged ||
    replyHash !== old.lastReplyHash ||
    Boolean(s.turnDeliveryId && old.reviewDeliveryId && s.turnDeliveryId !== old.reviewDeliveryId)
  if (!isDifferentTurn) return null
  return {
    reviewSinceAt: old.reviewSinceAt ?? old.lastUpdatedAt,
    replyVersion: old.reviewReplyVersion ?? `p::${old.lastReplyHash}:${old.lastUpdatedAt}`,
    replyHash: old.lastReplyHash,
    replyPreview: old.reviewReplyPreview ?? compactReply(s.lastAssistantMessage),
    deliveryId: old.reviewDeliveryId ?? null,
    updatedAt: old.lastUpdatedAt
  }
}

/**
 * Reconciles live Orca sessions with persisted review decisions.
 *
 * Core invariants:
 * 1. `blocked` / `waiting` ALWAYS enters `review` immediately (Rule A, needs human decision).
 * 2. Both `working` and `done` share strict fail-closed admission: ONLY verified `human` / `top_level_briefing`,
 *    bound Review Board quick replies, or active manual reopens enter user-visible queues.
 * 3. `unverified` sessions NEVER create new cards, NEVER advance completion baselines, and preserve any prior `review`.
 * 4. Background `agent` tasks are suppressed (not marked completed) and NEVER overwrite an unconfirmed human `review`.
 * 5. Coordinators with active children (including `working` with active children) stay in `working` until a genuine
 *    new synthesis reply arrives after children clear (stalling past handoff grace shows `handoffStalled`, not false review).
 * 6. Viewing/focusing a session NEVER clears `review`.
 */
function reconcileConversations(
  prevInput: PersistedReviewStore,
  sessions: readonly LiveSession[],
  options: ReconcileOptions
): ReconcileResult {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = {}
  const liveIds = new Set<string>()
  const newlyInReview: LiveSession[] = []
  const isFirstRun = !prev.bootstrapped
  let sawTrackedSession = false
  const runLegacyDelegationMigration = !prev.delegationMigrationV3 && sessions.length > 0

  for (const s of sessions) {
    liveIds.add(s.id)
    const old = prev.records[s.id]
    const remoteUnverified = isRemoteUnverified(s)
    // Fail-closed for remote paired-environment sessions: without explicit opt-in, an unverifiable
    // remote session never creates or transitions a review record; any prior record stays frozen.
    if (remoteUnverified && !options.showRemoteUnverified) {
      if (old) nextRecords[s.id] = compactStoredRecord({ ...old, lastSeenAt: options.now })
      continue
    }
    sawTrackedSession = true
    const replyHash = hashText(s.lastAssistantMessage)
    const replyVersion = computeReplyVersion(s)
    const activeChildren = s.activeChildCount ?? 0
    const promptText = (s.prompt || '').trim()
    const preliminaryPromptHash = promptText ? hashText(promptText) : (old?.lastPromptHash ?? null)
    const manualReopenActive = isManualReopenActive(s, old, preliminaryPromptHash, replyHash)

    const { promptHash, humanPromptAt, pendingHumanTurn, agentDelegatedPromptHash, promptChanged } =
      computeHumanTurnTracking(s, old, options.now, manualReopenActive, runLegacyDelegationMigration)

    const inQuickReplyGrace = Boolean(
      old?.pendingReplyAt != null &&
        options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS &&
        isPreSendSnapshot(s, old, replyHash, promptHash)
    )

    // Keep quick-reply identity until confirmed done or superseded by a DIFFERENT verified human turn.
    const supersededByNewHumanTurn = Boolean(
      old?.quickReplyOperationId &&
        s.turnReviewOwner === 'human' &&
        s.turnOperationId &&
        s.turnOperationId !== old.quickReplyOperationId
    )
    const activeQuickReplyOpId =
      old?.quickReplyOperationId && !supersededByNewHumanTurn ? old.quickReplyOperationId : null
    const activeQuickReplyPrefix =
      !activeQuickReplyOpId &&
      old?.quickReplyPrefix &&
      (inQuickReplyGrace ||
        s.rawState === 'working' ||
        matchesBoardQuickReply(s, null, old.quickReplyPrefix) ||
        !promptText)
        ? old.quickReplyPrefix
        : null

    const manualReopenMeta = manualReopenActive
      ? {
          manualReopenAt: old?.manualReopenAt ?? null,
          manualReopenDeliveryId: old?.manualReopenDeliveryId ?? null,
          manualReopenReplyHash: old?.manualReopenReplyHash ?? null,
          manualReopenPromptHash: old?.manualReopenPromptHash ?? null
        }
      : {
          manualReopenAt: null,
          manualReopenDeliveryId: null,
          manualReopenReplyHash: null,
          manualReopenPromptHash: null
        }

    const promptMeta = {
      viewedVersion: old?.viewedVersion,
      viewedAt: old?.viewedAt,
      projectCutoffAt: projectCutoff(old) || undefined,
      lastPromptHash: promptHash,
      lastHumanPromptAt: humanPromptAt,
      pendingHumanTurn,
      agentDelegatedPromptHash,
      quickReplyOperationId: activeQuickReplyOpId,
      quickReplyPrefix: activeQuickReplyPrefix,
      ...manualReopenMeta
    }

    const rawAdmission = classifyAdmission(
      s,
      old,
      humanPromptAt,
      pendingHumanTurn,
      manualReopenActive,
      Boolean(agentDelegatedPromptHash),
      activeQuickReplyOpId,
      activeQuickReplyPrefix,
      inQuickReplyGrace
    )
    // Only remote paired sessions under explicit user opt-in bypass local ledger verification;
    // remote agent-owned workers still stay filtered, and local sessions remain strictly fail-closed.
    const admission: AdmissionKind =
      rawAdmission === 'unverified' && remoteUnverified && options.showRemoteUnverified
        ? 'human_visible'
        : rawAdmission

    let record: StoredSessionRecord

    // Rule A: Blocked / waiting ALWAYS surfaces immediately in `review` regardless of owner or verification state.
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      const enteredReview = !old || old.bucket !== 'review' || Boolean(old.suppressed)
      const preserved = old?.preservedReview ?? (old?.bucket === 'review' && old.reviewOrigin === 'human'
        ? {
            reviewSinceAt: old.reviewSinceAt ?? old.lastUpdatedAt,
            replyVersion: old.reviewReplyVersion ?? `p::${old.lastReplyHash}:${old.lastUpdatedAt}`,
            replyHash: old.lastReplyHash,
            deliveryId: old.reviewDeliveryId ?? null,
            replyPreview: old.reviewReplyPreview ?? compactReply(s.lastAssistantMessage),
            updatedAt: old.lastUpdatedAt
          }
        : null)
      record = {
        id: s.id,
        bucket: 'review',
        suppressed: false,
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: old?.bucket === 'review' && !old.suppressed ? (old.reviewSinceAt ?? options.now) : options.now,
        reviewOrigin: 'decision',
        reviewDeliveryId: s.turnDeliveryId ?? null,
        reviewReplyVersion: replyVersion,
        reviewReplyPreview: compactReply(s.lastAssistantMessage),
        preservedReview: preserved,
        completedAt: null,
        completedTurnAt: null,
        completedReplyHash: null,
        completedDeliveryId: null,
        ...clearPendingFields(),
        ...promptMeta,
        lastSeenAt: options.now
      }
      if (enteredReview && !isFirstRun) newlyInReview.push(s)
      nextRecords[s.id] = compactStoredRecord(record)
      continue
    }

    // Rule U (Fail-Closed Unverified): NEVER create new cards, NEVER advance completion baselines,
    // NEVER wipe an existing unconfirmed human review.
    if (admission === 'unverified') {
      if (!old) {
        record = {
          id: s.id,
          bucket: 'done',
          suppressed: true,
          lastRawState: s.rawState,
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: null,
          reviewOrigin: null,
          reviewDeliveryId: null,
          reviewReplyVersion: null,
          preservedReview: null,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          completedDeliveryId: null,
          ...clearPendingFields(),
          lastPromptHash: old?.lastPromptHash ?? null,
          lastHumanPromptAt: null,
          pendingHumanTurn: false,
          agentDelegatedPromptHash: null,
          quickReplyOperationId: null,
          quickReplyPrefix: null,
          manualReopenAt: null,
          manualReopenDeliveryId: null,
          manualReopenReplyHash: null,
          manualReopenPromptHash: null,
          lastSeenAt: options.now
        }
      } else {
        // Hold prior verified decision completely frozen until ledger evidence recovers.
        record = {
          ...old,
          lastSeenAt: options.now
        }
      }
      nextRecords[s.id] = compactStoredRecord(record)
      continue
    }

    // Rule S (Agent-Owned): suppress from `review` and `done`, while:
    // 1. Keeping active workspace coordinators (e.g. dispatched by a Bot to a workspace's 主控) visible
    //    in `working` while they run or orchestrate sub-agents (never demoted to a subtask, never leaking to `review`).
    // 2. Strictly preserving any prior unconfirmed human `review` until the user confirms or replies!
    if (admission === 'agent_owned') {
      const preserved = old?.preservedReview ?? extractPreservedHumanReview(s, old, replyHash, promptChanged)
      if ((s.isWorkspaceCoordinator || s.isTopLevelItemLead) && (s.rawState === 'working' || activeChildren > 0)) {
        const waitingOnly = s.rawState !== 'working' && activeChildren > 0
        const keepCompletedBaseline = Boolean(old && !old.suppressed && old.bucket === 'done' && old.completedAt != null)
        const keepPreview = preserved ? (old?.preservedReview?.replyPreview ?? preserved.replyPreview) : null
        record = {
          id: s.id,
          bucket: 'working',
          suppressed: false,
          lastRawState: s.rawState,
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: preserved ? preserved.reviewSinceAt : null,
          reviewOrigin: preserved ? 'human' : null,
          reviewDeliveryId: preserved ? (preserved.deliveryId ?? old?.reviewDeliveryId ?? null) : null,
          reviewReplyVersion: preserved ? preserved.replyVersion : null,
          reviewReplyPreview: keepPreview,
          preservedReview: preserved ? { ...preserved, replyPreview: keepPreview ?? preserved.replyPreview } : null,
          completedAt: keepCompletedBaseline ? old!.completedAt : null,
          completedTurnAt: keepCompletedBaseline ? old!.completedTurnAt : null,
          completedReplyHash: keepCompletedBaseline ? old!.completedReplyHash : null,
          completedDeliveryId: keepCompletedBaseline ? (old!.completedDeliveryId ?? null) : null,
          ...clearPendingFields(),
          waitingForChildren: waitingOnly,
          hadActiveChildren: activeChildren > 0,
          waitingWorkspaceSubAgentsOnly:
            waitingOnly && (s.workspaceSubAgentCount ?? 0) > 0 && activeChildren === (s.workspaceSubAgentCount ?? 0),
          preSubAgentBucket: null,
          waitingChildrenBaseUpdatedAt: activeChildren > 0 ? s.updatedAt : null,
          waitingChildrenBaseReplyHash: activeChildren > 0 ? replyHash : null,
          waitingChildrenBaseDeliveryId: activeChildren > 0 ? (s.turnDeliveryId ?? null) : null,
          ...promptMeta,
          pendingHumanTurn: false,
          quickReplyOperationId: activeQuickReplyOpId,
          quickReplyPrefix: activeQuickReplyPrefix,
          lastSeenAt: options.now
        }
        nextRecords[s.id] = compactStoredRecord(record)
        continue
      }

      if (preserved) {
        // Keep the user's unconfirmed human review visible with its original preview/version,
        // without marking the card done or overwriting its review content with the background agent's reply.
        const keepPreview = old?.preservedReview?.replyPreview ?? preserved.replyPreview
        record = {
          ...old!,
          bucket: 'review',
          suppressed: false,
          lastRawState: s.rawState,
          reviewSinceAt: preserved.reviewSinceAt,
          reviewOrigin: 'human',
          reviewDeliveryId: preserved.deliveryId ?? old?.reviewDeliveryId ?? null,
          reviewReplyVersion: preserved.replyVersion,
          preservedReview: { ...preserved, replyPreview: keepPreview },
          ...clearPendingFields(),
          quickReplyOperationId: activeQuickReplyOpId,
          quickReplyPrefix: activeQuickReplyPrefix,
          lastSeenAt: options.now
        }
        nextRecords[s.id] = compactStoredRecord(record)
        continue
      }

      // No unconfirmed human review to protect: suppress completely (NEVER show running agent in `done`!).
      const keepCompletedBaseline = Boolean(old && !old.suppressed && old.bucket === 'done' && old.completedAt != null)
      record = {
        id: s.id,
        bucket: 'done',
        suppressed: true,
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: null,
        reviewOrigin: null,
        reviewDeliveryId: null,
        reviewReplyVersion: null,
        reviewReplyPreview: null,
        preservedReview: null,
        completedAt: keepCompletedBaseline ? old!.completedAt : null,
        completedTurnAt: keepCompletedBaseline ? old!.completedTurnAt : null,
        completedReplyHash: keepCompletedBaseline ? old!.completedReplyHash : null,
        completedDeliveryId: keepCompletedBaseline ? (old!.completedDeliveryId ?? null) : null,
        ...clearPendingFields(),
        ...promptMeta,
        pendingHumanTurn: false,
        lastSeenAt: options.now
      }
      nextRecords[s.id] = compactStoredRecord(record)
      continue
    }

    // Visibility alone does not prove a personal reply. A scheduled briefing
    // can enter the queue but must not become a preserved human turn later.
    const replyOrigin = manualReopenActive ? 'manual_reopen' :
      s.turnReviewOwner === 'top_level_briefing' && !inQuickReplyGrace &&
      !matchesBoardQuickReply(s, activeQuickReplyOpId, activeQuickReplyPrefix) ? 'briefing' : 'human'

    // Rule B: Actively running OR still waiting on live child workers/subagents/delegated peers -> `working`.
    if (s.rawState === 'working' || activeChildren > 0) {
      const waitingOnly = s.rawState !== 'working' && activeChildren > 0
      const hasChildrenNow = activeChildren > 0
      const workspaceOnly =
        waitingOnly && (s.workspaceSubAgentCount ?? 0) > 0 && activeChildren === (s.workspaceSubAgentCount ?? 0)
      const replyChangedWhileWorkspaceWaiting =
        workspaceOnly &&
        Boolean(old?.waitingWorkspaceSubAgentsOnly) &&
        (hasReplyTextChanged(s, replyHash, old?.waitingChildrenBaseReplyHash ?? null) ||
          Boolean(
            s.turnDeliveryId &&
              old?.waitingChildrenBaseDeliveryId &&
              s.turnDeliveryId !== old.waitingChildrenBaseDeliveryId &&
              s.lastAssistantMessage.trim() !== ''
          ))
      const preBucket: 'review' | 'done' | null = workspaceOnly
        ? (replyChangedWhileWorkspaceWaiting
            ? 'review'
            : (old?.preSubAgentBucket ??
              (old?.bucket === 'review'
                ? 'review'
                : old?.bucket === 'done'
                  ? 'done'
                  : s.lastAssistantMessage.trim() && !(isFirstRun && options.seedExistingDoneOnFirstRun)
                    ? 'review'
                    : 'done')))
        : null
      record = {
        id: s.id,
        bucket: 'working',
        suppressed: false,
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt:
          workspaceOnly && preBucket === 'review'
            ? replyChangedWhileWorkspaceWaiting
              ? options.now
              : (old?.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now))
            : null,
        reviewOrigin:
          workspaceOnly && preBucket === 'review'
            ? replyChangedWhileWorkspaceWaiting
              ? replyOrigin
              : (old?.reviewOrigin ?? replyOrigin)
            : null,
        reviewDeliveryId:
          workspaceOnly && preBucket === 'review'
            ? replyChangedWhileWorkspaceWaiting
              ? (s.turnDeliveryId ?? null)
              : (old?.reviewDeliveryId ?? s.turnDeliveryId ?? null)
            : null,
        reviewReplyVersion:
          workspaceOnly && preBucket === 'review'
            ? replyChangedWhileWorkspaceWaiting
              ? replyVersion
              : (old?.reviewReplyVersion ?? replyVersion)
            : null,
        reviewReplyPreview:
          workspaceOnly && preBucket === 'review'
            ? replyChangedWhileWorkspaceWaiting
              ? compactReply(s.lastAssistantMessage)
              : (old?.reviewReplyPreview ?? compactReply(s.lastAssistantMessage))
            : null,
        preservedReview: null,
        completedAt: workspaceOnly && preBucket === 'done' ? (old?.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)) : null,
        completedTurnAt: workspaceOnly && preBucket === 'done' ? (old?.completedTurnAt ?? s.updatedAt) : null,
        completedReplyHash: workspaceOnly && preBucket === 'done' ? (old?.completedReplyHash ?? replyHash) : null,
        completedDeliveryId: workspaceOnly && preBucket === 'done' ? (old?.completedDeliveryId ?? s.turnDeliveryId ?? null) : null,
        pendingReplyAt: null,
        pendingBaseUpdatedAt: null,
        pendingBaseReplyHash: null,
        pendingBaseDeliveryId: null,
        pendingBasePromptHash: null,
        waitingForChildren: waitingOnly,
        hadActiveChildren: hasChildrenNow,
        waitingWorkspaceSubAgentsOnly: workspaceOnly,
        preSubAgentBucket: preBucket,
        waitingChildrenBaseUpdatedAt: hasChildrenNow ? s.updatedAt : null,
        waitingChildrenBaseReplyHash: hasChildrenNow ? replyHash : null,
        waitingChildrenBaseDeliveryId: hasChildrenNow ? (s.turnDeliveryId ?? null) : null,
        childrenClearedAt: null,
        handoffStalled: false,
        ...promptMeta,
        lastSeenAt: options.now
      }
      nextRecords[s.id] = compactStoredRecord(record)
      continue
    }

    // From here on: `admission === 'human_visible'` AND `s.rawState === 'done'` AND `activeChildren === 0`.

    if (!old) {
      const isStaleHistoricalRediscovery =
        options.seedExistingDoneOnFirstRun && s.updatedAt > 0 && options.now - s.updatedAt > STALE_DISCOVERY_MS
      if (
        (isFirstRun && options.seedExistingDoneOnFirstRun) ||
        s.lastAssistantMessage.trim() === '' ||
        isStaleHistoricalRediscovery
      ) {
        record = {
          id: s.id,
          bucket: 'done',
          suppressed: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: null,
          reviewOrigin: null,
          reviewDeliveryId: null,
          reviewReplyVersion: null,
          preservedReview: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedTurnAt: s.updatedAt,
          completedReplyHash: replyHash,
          completedDeliveryId: s.turnDeliveryId ?? null,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          lastSeenAt: options.now
        }
      } else {
        record = {
          id: s.id,
          bucket: 'review',
          suppressed: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          reviewOrigin: replyOrigin,
          reviewDeliveryId: s.turnDeliveryId ?? null,
          reviewReplyVersion: replyVersion,
          reviewReplyPreview: compactReply(s.lastAssistantMessage),
          preservedReview: null,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          completedDeliveryId: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        if (!isFirstRun) newlyInReview.push(s)
      }
    } else if (old.suppressed) {
      // Recovering from an `unverified` or hidden `agent` turn into a verified human turn!
      const hadCompletedHumanBaseline =
        old.completedAt !== null || old.completedReplyHash !== null || old.completedDeliveryId != null
      const isStaleFirstSeen =
        !hadCompletedHumanBaseline &&
        !old.migratedFromDeliveryOverlay &&
        options.seedExistingDoneOnFirstRun &&
        s.updatedAt > 0 &&
        options.now - s.updatedAt > STALE_DISCOVERY_MS
      const hasNewHumanReply = hadCompletedHumanBaseline
        ? hasNewerReply(s, replyHash, old.completedTurnAt, old.completedReplyHash, promptChanged, old.completedDeliveryId)
        : s.lastAssistantMessage.trim() !== '' &&
          !(isFirstRun && options.seedExistingDoneOnFirstRun && !old.migratedFromDeliveryOverlay) &&
          !isStaleFirstSeen

      if (hasNewHumanReply) {
        record = {
          ...old,
          bucket: 'review',
          suppressed: false,
          migratedFromDeliveryOverlay: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          reviewOrigin: replyOrigin,
          reviewDeliveryId: s.turnDeliveryId ?? null,
          reviewReplyVersion: replyVersion,
          reviewReplyPreview: compactReply(s.lastAssistantMessage),
          preservedReview: null,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          completedDeliveryId: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        if (!isFirstRun) newlyInReview.push(s)
      } else {
        record = {
          ...old,
          bucket: 'done',
          suppressed: false,
          migratedFromDeliveryOverlay: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          completedAt: old.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
          completedTurnAt: old.completedTurnAt ?? s.updatedAt,
          completedReplyHash: old.completedReplyHash ?? replyHash,
          completedDeliveryId: old.completedDeliveryId ?? s.turnDeliveryId ?? null,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'done') {
      if (hasNewerReply(s, replyHash, old.completedTurnAt, old.completedReplyHash, promptChanged, old.completedDeliveryId)) {
        record = {
          ...old,
          bucket: 'review',
          suppressed: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          reviewOrigin: replyOrigin,
          reviewDeliveryId: s.turnDeliveryId ?? null,
          reviewReplyVersion: replyVersion,
          reviewReplyPreview: compactReply(s.lastAssistantMessage),
          preservedReview: null,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          completedDeliveryId: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          suppressed: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          ...promptMeta,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'working') {
      if (old.waitingForChildren || old.hadActiveChildren) {
        // Coordinator's children just finished: require a genuine NEW synthesis reply before entering `review`!
        const gotFinalReply =
          hasReplyTextChanged(s, replyHash, old.waitingChildrenBaseReplyHash) ||
          Boolean(
            s.turnDeliveryId &&
              old.waitingChildrenBaseDeliveryId &&
              s.turnDeliveryId !== old.waitingChildrenBaseDeliveryId &&
              s.lastAssistantMessage.trim() !== ''
          )
        const clearedAt = old.childrenClearedAt ?? options.now
        if (gotFinalReply) {
          record = {
            ...old,
            bucket: 'review',
            suppressed: false,
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            reviewOrigin: replyOrigin,
            reviewDeliveryId: s.turnDeliveryId ?? null,
            reviewReplyVersion: replyVersion,
            reviewReplyPreview: compactReply(s.lastAssistantMessage),
            preservedReview: null,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            completedDeliveryId: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (old.waitingWorkspaceSubAgentsOnly) {
          // Workspace-rolled-up background sub-agents finished with no new main-chat reply:
          // restore the main chat's pre-existing `review` (without duplicate alert) or `done` cleanly!
          if (old.preSubAgentBucket === 'review' && s.lastAssistantMessage.trim() !== '') {
            record = {
              ...old,
              bucket: 'review',
              suppressed: false,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: replyHash,
              reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
              reviewOrigin: old.reviewOrigin ?? replyOrigin,
              reviewDeliveryId: s.turnDeliveryId ?? old.reviewDeliveryId ?? null,
              reviewReplyVersion: replyVersion,
              reviewReplyPreview: compactReply(s.lastAssistantMessage),
              preservedReview: null,
              completedAt: null,
              completedTurnAt: null,
              completedReplyHash: null,
              completedDeliveryId: null,
              ...clearPendingFields(),
              ...promptMeta,
              lastSeenAt: options.now
            }
          } else {
            record = {
              ...old,
              bucket: 'done',
              suppressed: false,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: replyHash,
              reviewSinceAt: null,
              reviewOrigin: null,
              reviewDeliveryId: null,
              reviewReplyVersion: null,
              reviewReplyPreview: null,
              preservedReview: null,
              completedAt: old.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
              completedTurnAt: old.completedTurnAt ?? s.updatedAt,
              completedReplyHash: old.completedReplyHash ?? replyHash,
              completedDeliveryId: old.completedDeliveryId ?? s.turnDeliveryId ?? null,
              ...clearPendingFields(),
              ...promptMeta,
              pendingHumanTurn: false,
              lastSeenAt: options.now
            }
          }
        } else {
          // Never promote an unchanged interim stage draft into normal `review`: stay in `working`,
          // flagging `handoffStalled: true` once CHILD_HANDOFF_GRACE_MS elapses.
          const stalled = options.now - clearedAt >= CHILD_HANDOFF_GRACE_MS
          record = {
            ...old,
            bucket: 'working',
            suppressed: false,
            lastRawState: 'done',
            waitingForChildren: true,
            hadActiveChildren: true,
            childrenClearedAt: clearedAt,
            handoffStalled: stalled,
            ...promptMeta,
            lastSeenAt: options.now
          }
        }
      } else if (old.pendingReplyAt != null) {
        const gotNewReply =
          hasReplyTextChanged(s, replyHash, old.pendingBaseReplyHash) ||
          Boolean(
            s.turnDeliveryId &&
              old.pendingBaseDeliveryId &&
              s.turnDeliveryId !== old.pendingBaseDeliveryId &&
              s.lastAssistantMessage.trim() !== ''
          )
        if (gotNewReply) {
          record = {
            ...old,
            bucket: 'review',
            suppressed: false,
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: options.now,
            reviewOrigin: replyOrigin,
            reviewDeliveryId: s.turnDeliveryId ?? null,
            reviewReplyVersion: replyVersion,
            reviewReplyPreview: compactReply(s.lastAssistantMessage),
            preservedReview: null,
            completedAt: null,
            completedTurnAt: null,
            completedReplyHash: null,
            completedDeliveryId: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            suppressed: false,
            lastRawState: 'working',
            ...promptMeta,
            lastSeenAt: options.now
          }
        } else {
          record = {
            ...old,
            bucket: 'review',
            suppressed: false,
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: replyHash,
            reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
            reviewOrigin: replyOrigin,
            reviewDeliveryId: s.turnDeliveryId ?? null,
            reviewReplyVersion: replyVersion,
            reviewReplyPreview: compactReply(s.lastAssistantMessage),
            preservedReview: null,
            ...clearPendingFields(),
            ...promptMeta,
            lastSeenAt: options.now
          }
        }
      } else {
        // Real transition from working -> done (with zero active children): enter persistent review state!
        record = {
          ...old,
          bucket: 'review',
          suppressed: false,
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: replyHash,
          reviewSinceAt: options.now,
          reviewOrigin: replyOrigin,
          reviewDeliveryId: s.turnDeliveryId ?? null,
          reviewReplyVersion: replyVersion,
          reviewReplyPreview: compactReply(s.lastAssistantMessage),
          preservedReview: null,
          completedAt: null,
          completedTurnAt: null,
          completedReplyHash: null,
          completedDeliveryId: null,
          ...clearPendingFields(),
          ...promptMeta,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      }
    } else {
      // Already in `review`: remain in `review` until explicit manual completion or user reply.
      const replyChanged =
        (replyHash !== old.lastReplyHash && s.lastAssistantMessage.trim() !== '') ||
        Boolean(s.turnDeliveryId && old.reviewDeliveryId && s.turnDeliveryId !== old.reviewDeliveryId && s.lastAssistantMessage.trim() !== '')
      record = {
        ...old,
        bucket: 'review',
        suppressed: false,
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: replyHash,
        reviewSinceAt: replyChanged ? options.now : (old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)),
        reviewOrigin: old.reviewOrigin === 'manual_reopen' && !replyChanged ? 'manual_reopen' : replyOrigin,
        reviewDeliveryId: s.turnDeliveryId ?? old.reviewDeliveryId ?? null,
        reviewReplyVersion: replyVersion,
        reviewReplyPreview: compactReply(s.lastAssistantMessage),
        preservedReview: null,
        ...clearPendingFields(),
        ...promptMeta,
        lastSeenAt: options.now
      }
    }

    nextRecords[s.id] = compactStoredRecord(record)
  }

  for (const [id, rec] of Object.entries(prev.records)) {
    if (liveIds.has(id)) continue
    if (options.now - rec.lastSeenAt <= PRUNE_AFTER_MS) {
      nextRecords[id] = rec
    }
  }

  return {
    store: {
      version: 1,
      bootstrapped: prev.bootstrapped || sawTrackedSession,
      delegationMigrationV3: Boolean(prev.delegationMigrationV3 || sawTrackedSession),
      records: nextRecords
    },
    newlyInReview
  }
}

function baseConversation(rec: StoredSessionRecord, markMigrated = false): StoredSessionRecord {
  const base = rec.deliveryBase
  const migratedFlag = markMigrated || Boolean(rec.migratedFromDeliveryOverlay)
  if (!base) {
    if (!rec.pendingDeliverables?.length) return rec
    const hasOwnReview = Boolean(rec.reviewOrigin || rec.preservedReview || rec.manualReopenAt)
    return compactStoredRecord({
      ...rec,
      ...(hasOwnReview ? {} : { bucket: 'done' as const, suppressed: true, reviewSinceAt: null }),
      ...(migratedFlag ? { migratedFromDeliveryOverlay: true } : {}),
      pendingDeliverables: undefined
    })
  }
  return compactStoredRecord({ ...rec, bucket: base.bucket, suppressed: base.suppressed,
    reviewSinceAt: base.reviewSinceAt,
    ...(migratedFlag ? { migratedFromDeliveryOverlay: true } : {}),
    deliveryBase: undefined, pendingDeliverables: undefined })
}

function showDeliveries(rec: StoredSessionRecord, pending: CoordinatorDeliverable[], running: boolean) {
  return compactStoredRecord({
    ...rec, pendingDeliverables: pending, bucket: 'review', suppressed: false,
    reviewSinceAt: Math.max(...pending.map(d => d.deliveredAt)),
    deliveryBase: { bucket: rec.bucket, ...(rec.suppressed !== undefined ? { suppressed: rec.suppressed } : {}),
      reviewSinceAt: rec.reviewSinceAt, running }
  })
}

const completedPreview = '已完成最新交付，请点「去查看」进入原主控确认'

// Filter only the card excerpt, before truncation. The detail view and the
// version calculation still use the original reply or the exact ledger return.
const internalHandle = /(?:ctx|task|run)_[\da-f]{6,}|structworker_[\da-f-]{8,}|dispatch:ctx_|orca_session_id:/i
const auditLine = /^(?:(?:终验结论|独立裁决|裁决|复核结论)\s*[:：]?\s*)?(?:PASS(?:_WITH_NOTES)?|BLOCK)\b|^(?:阻断项|必改项)/i
const workerRole = /子工|子助手|制作助手|复核助手|审校助手|执行助手|独立复核员/
const workerModel = /\b(?:Codex|Antigravity|gpt-\d|gemini-\d|claude-)/i

// Shorten local paths only in the preview, leaving links and the stored body alone.
const localPath = /(?<![\w./-])(?:file:\/\/)?(?:\/(?:Users|home|private|var|tmp|opt|Volumes)\/|[A-Za-z]:[\\/])([^\s，,。；;：:（）()「」【】、！？!?<>"'`\[\]]*)/gi
const childFinished = /(?:^|(?<=[，,]))\s*(?:其中|共|同区|全部|所有)?[零〇一二三四五六七八九十百两\d]*个?(?:可见)?子会话[^，,。；;\n]{0,20}?(?:收工|完成|完工)(?=\s*[,，。；;！!？?]|\s*$)/g
// Consume an audit note with one nested pair, including any punctuation
// inside it. Stop before the next business clause outside the note.
const auditTrail = /(?:并|且)?(?:已)?(?:通过(?:了)?|经(?:过)?)?(?:(?:跨厂商?|跨家族|(?:独立)?异构)(?=[^，,。；;\n]{0,32}(?:审核|复核|复算|盲审|终验))|(?:独立复核至)?终验\s*[:：]?\s*(?:PASS(?:_WITH_NOTES)?|BLOCK)\b|(?:独立)?裁决\s*[:：]?\s*(?:通过|PASS|BLOCK))(?:[（(](?:[^（）()\n]|[（(][^（）()\n]*[）)])*[）)]|[^，,。；;！？!?（）()\n])*/gi

function cleanPreviewPart(part: string): string {
  const prepared = part
    .replace(localPath, (_, tail: string) => {
      const name = tail.split(/[\\/]/).filter(Boolean).at(-1)
      return name && !/^\.+$/.test(name) ? name : ''
    })
    .replace(childFinished, '')
  const withoutAudit = prepared.replace(auditTrail, '')
  const result = withoutAudit.replace(/[（(][^（）()\n]*[）)]/g, detail =>
    workerModel.test(detail) && /审核|复核|重抽|盲审|终验|裁决/.test(detail) ? '' : detail)
  if (result === part) return part
  if (!/[^\s，,。；;！？!?、]/.test(result)) return ''
  return result.replace(/^[\s，,、]+/, '').replace(/[，,、]\s*(?=[，,。；;！？!?])/g, '')
    .replace(/[ \t]+(?=[，,。；;！？!?])/g, '')
    .replace(/[，,、]+(\s*)$/, prepared === withoutAudit ? '' : '。$1')
}

// A missing closing bracket on one line must not swallow the next line.
function splitPreviewParts(text: string): string[] {
  const parts: string[] = []
  let start = 0
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '(' || ch === '（') depth++
    if (ch === ')' || ch === '）') depth = Math.max(0, depth - 1)
    if (ch === '\n') depth = 0
    if (depth > 0) continue

    // Keep numbered lists and decimal amounts attached to their sentence.
    const westernEnd = ch === '!' || ch === '?' || (ch === '.' && i > 0 && !/\d/.test(text[i - 1]))
    if ('\n。！？；;'.includes(ch) || (westernEnd && /\s/.test(text[i + 1] ?? ''))) {
      parts.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

function cardPreview(text: string): string {
  const parts = splitPreviewParts(readableReply(text))
  const clean = parts.map(cleanPreviewPart).filter(part => {
    const line = part.replace(/[*`]/g, '').replace(/^[\s#>•-]*(?:\d+[.、)]\s*)?/, '').trim()
    if (internalHandle.test(line) || auditLine.test(line) || /^Viewed images?[。.]?$/i.test(line)) return false
    if (workerRole.test(line) && (workerModel.test(line) || /同区|已完成|派发|只读复核|全量复核|裁决|终验/.test(line))) return false
    if (/^(?:(?:Codex|Antigravity)\s+)?(?:gpt-\d|gemini-\d|claude-)[\w.-]*(?:\s+(?:low|medium|high|xhigh))?[。；;]?$/i.test(line) ||
        /^全程在(?:现有|同一|本次)?.{0,60}工作区(?:内)?完成/.test(line)) return false
    return true
  })
  return compactReply(clean.join(''))
}

export function computeReviewVersion(
  sessionId: string, stableReply: string | undefined, deliverables: readonly CoordinatorDeliverable[]
): string {
  const versions = deliverables.map(d => [d.deliverableKey, d.deliverableVersion])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return 'r:' + hashText(JSON.stringify([sessionId, stableReply, versions]))
}

// Only the final reply and the verified set of unapproved returns can change a review.
// A background turn's timestamp, transcript and tool output are not delivery revisions.
export function reviewContent(s: LiveSession, rec?: StoredSessionRecord) {
  const pending = rec?.pendingDeliverables ?? []
  const latest = pending.reduce<CoordinatorDeliverable | undefined>((a, b) =>
    !a || b.deliveredAt > a.deliveredAt ? b : a, undefined)
  const decision = s.rawState === 'blocked' || s.rawState === 'waiting'
  const prioritizeTurn = decision || rec?.reviewOrigin === 'manual_reopen'
  const preserved = prioritizeTurn ? null : rec?.preservedReview
  const human = rec?.reviewOrigin === 'human' && s.rawState === 'done' && !s.activeChildCount &&
    s.turnReviewOwner === 'human' && Boolean(readableReply(s.lastAssistantMessage))
  const usePreserved = !!preserved && (!human || preserved.updatedAt >= s.updatedAt)
  const at = usePreserved ? preserved.updatedAt : s.updatedAt
  const useDelivery = !prioritizeTurn && !!latest && !((usePreserved || human) && at > latest.deliveredAt)
  const text = useDelivery ? (typeof latest.summary === 'string' ? latest.summary : completedPreview) :
    usePreserved ? preserved.replyPreview : s.lastAssistantMessage
  const preview = cardPreview(text)
  const reviewedReply = rec?.bucket === 'review' || (!rec && (decision || (s.rawState === 'done' && !s.activeChildCount)))
  const replyVersion = useDelivery ? undefined : usePreserved ? preserved.replyVersion :
    (rec?.reviewReplyVersion ?? computeReplyVersion(s))
  // The fallback p: token historically carried a volatile worktree timestamp.
  const stableReply = replyVersion?.startsWith('p:') ? replyVersion.replace(/:\d+$/, '') : replyVersion
  return {
    reviewVersion: computeReviewVersion(s.id, stableReply, pending),
    ...(replyVersion !== undefined ? { replyVersion, stableReply } : {}), text, useDelivery, usePreserved,
    replyPreview: preview || (useDelivery || reviewedReply ? completedPreview : ''),
    updatedAt: useDelivery ? latest.deliveredAt : at
  }
}

function legacyViewTime(rec?: StoredSessionRecord): number | null {
  if (rec?.viewedVersion != null || !rec?.pendingDeliverables?.length) return null
  let at = 0
  for (const d of rec.pendingDeliverables) {
    const seen = rec.viewedDeliverables?.[d.deliverableKey]
    if (!seen || seen.version !== d.deliverableVersion || !Number.isFinite(seen.viewedAt) || seen.viewedAt <= 0) return null
    at = Math.max(at, seen.viewedAt)
  }
  return at
}

// Some older stores marked a briefing as human and then saved it twice, as
// the current review and as a preserved reply. Verify each copy separately.
function removeCurrentBriefing(rec: StoredSessionRecord, s: LiveSession): StoredSessionRecord {
  const matches = (id: string | null | undefined, hash: string, at: number) =>
    id ? id === s.turnDeliveryId : at === s.updatedAt && hash === hashText(s.lastAssistantMessage)
  const saved = rec.preservedReview
  const clearSaved = saved && matches(saved.deliveryId, saved.replyHash, saved.updatedAt)
  const clearOrigin = rec.reviewOrigin === 'human' && matches(rec.reviewDeliveryId, rec.lastReplyHash, rec.lastUpdatedAt)
  if (!clearSaved && !clearOrigin) return rec
  return {
    ...rec,
    ...(clearSaved ? { preservedReview: null } : {}),
    ...(clearOrigin ? { reviewOrigin: 'briefing' as const } : {})
  }
}

function verifiedDirectHumanAt(s: LiveSession): number {
  if (s.turnReviewOwner === 'unverified') return 0
  const direct = s.lastDirectHumanSubmittedAt
  if (direct !== undefined) return Number.isFinite(direct) && direct > 0 ? direct : 0
  // A resolved ledger item without a direct timestamp is negative evidence.
  // Only receipt-free inputs can use an explicit plain human prompt timestamp.
  if (s.turnEffectiveItemId || s.turnReviewOwner !== 'human' || s.promptMailType || s.turnSenderSessionId ||
      s.turnHasDispatchId || s.isDispatchedWorkerPrompt || s.isAgentLaunchedDelegation ||
      !(s.prompt?.trim() || s.effectivePrompt?.trim())) return 0
  const at = s.turnEffectiveSubmittedAt ?? s.turnSubmittedAt ?? 0
  return Number.isFinite(at) && at > 0 ? at : 0
}

// Both the conversation rules and the delivery overlay can preserve a prior
// reply. Remove superseded copies before either has a chance to restore it.
function discardSupersededReview(rec: StoredSessionRecord, at: number): StoredSessionRecord {
  const staleSaved = rec.preservedReview && rec.preservedReview.updatedAt < at
  const staleReply = rec.reviewOrigin === 'human' && (rec.lastUpdatedAt < at ||
    (staleSaved && rec.reviewDeliveryId && rec.reviewDeliveryId === rec.preservedReview?.deliveryId))
  if (!staleSaved && !staleReply) return rec
  return compactStoredRecord({
    ...rec,
    ...(staleSaved ? { preservedReview: null } : {}),
    ...(staleReply ? { reviewOrigin: null, reviewReplyVersion: null, reviewDeliveryId: null, reviewReplyPreview: null } : {})
  })
}

// Reconstruct only the two possible pre-cleanup sets: stored returns alone,
// then also those still reported by the ledger after a previous cleanup.
function restoreViewAfterShrink(
  s: LiveSession, rec: StoredSessionRecord, old: StoredSessionRecord | undefined,
  retiredFromPending: readonly CoordinatorDeliverable[], retiredFromCompleted: ReadonlyMap<string, CoordinatorDeliverable>
): StoredSessionRecord {
  if (rec.bucket !== 'review' || rec.suppressed || rec.reviewOrigin === 'manual_reopen' ||
      !old?.viewedVersion || !Number.isFinite(old.viewedAt) || !(old.viewedAt! > 0)) return rec
  const content = reviewContent(s, rec)
  if (content.reviewVersion === old.viewedVersion) return rec

  const candidate = new Map((rec.pendingDeliverables ?? []).map(d => [d.deliverableKey, d]))
  for (const retired of [retiredFromPending, retiredFromCompleted.values()]) {
    const priorSize = candidate.size
    for (const d of retired) {
      const existing = candidate.get(d.deliverableKey)
      if (existing && existing.deliverableVersion !== d.deliverableVersion) return rec
      candidate.set(d.deliverableKey, d)
    }
    if (candidate.size > priorSize &&
        computeReviewVersion(s.id, content.stableReply, [...candidate.values()]) === old.viewedVersion) {
      return { ...rec, viewedVersion: content.reviewVersion, viewedAt: old.viewedAt }
    }
  }
  return rec
}

// A short ledger read can omit the final return. Check the same item and the
// time embedded in its delivered version, never the time it was viewed or signed.
function hasActiveFollowUp(s: LiveSession, old?: StoredSessionRecord): boolean {
  if (s.activeFollowUp) return true
  return !!s.openHandoffRevisions?.some(r => {
    if ((old?.lastDirectHumanInputAt ?? 0) > r.at) return false
    const order = r.version.split(':')[0]
    // Older stores could have recorded the revision under its own request.
    const splitKey = r.key.slice(0, -order.length) + r.request
    const returned = (key: string, id: string) => {
      const matches = (v?: string) => v !== r.version && v?.startsWith(id + ':') && Number(v.split(':')[2]) >= r.at
      return matches(old?.approvedDeliverables?.[key]?.version) ||
        old?.pendingDeliverables?.some(d => d.deliverableKey === key && matches(d.deliverableVersion))
    }
    return !returned(r.key, order) && !returned(splitKey, r.request)
  })
}

// Reconcile the human conversation independently. A later worker turn, missing ledger row or
// 48-hour discovery cutoff must not erase an already discovered, unapproved delivery.
export function reconcileSessions(
  prevInput: PersistedReviewStore, sessions: readonly LiveSession[], options: ReconcileOptions
): ReconcileResult {
  const prev = normalizeStore(prevInput)
  const includeDelegated = Boolean(options.includeBotDelegatedDeliverables)
  const records = { ...prev.records }
  const followups = new Map<string, number>()
  const conversations = sessions.map(s => {
    if (isRemoteUnverified(s) && !options.showRemoteUnverified) {
      followups.set(s.id, 0)
      return s
    }
    const old = prev.records[s.id]
    const at = Math.max(old?.lastDirectHumanInputAt ?? 0, verifiedDirectHumanAt(s))
    followups.set(s.id, at)
    const briefing = includeDelegated && s.turnReviewOwner === 'top_level_briefing' &&
      (old?.pendingDeliverables?.length || s.completedDeliverables?.length)
    const markMigrated = !includeDelegated && Boolean(old?.pendingDeliverables?.length)
    if (old) records[s.id] = discardSupersededReview(baseConversation(briefing ? removeCurrentBriefing(old, s) : old, markMigrated), at)
    const clean = !includeDelegated && s.isTopLevelItemLead ? { ...s, isTopLevelItemLead: false } : s
    return briefing ? { ...clean, turnReviewOwner: 'agent' as const } : clean
  })
  const result = reconcileConversations({ ...prev, records }, conversations, options)
  const alerts = new Map(result.newlyInReview.map(s => [s.id, s]))
  for (const s of sessions) {
    if (isRemoteUnverified(s) && !options.showRemoteUnverified) continue
    const old = prev.records[s.id]
    const humanFollowupAt = followups.get(s.id)!
    let rec = result.store.records[s.id]
    if (!includeDelegated) {
      const hadPending = Boolean(old?.pendingDeliverables?.length)
      const keepMigratedFlag = Boolean(rec.suppressed && s.turnReviewOwner === 'unverified' && (hadPending || old?.migratedFromDeliveryOverlay))
      const clearStaleView = hadPending && (
        rec.bucket !== 'review' ||
        Boolean(rec.suppressed) ||
        Boolean(rec.viewedVersion && rec.viewedVersion !== reviewContent(s, { ...rec, pendingDeliverables: undefined }).reviewVersion)
      )
      result.store.records[s.id] = compactStoredRecord({
        ...rec,
        ...(humanFollowupAt ? { lastDirectHumanInputAt: humanFollowupAt } : {}),
        ...(old?.approvedDeliverables ? { approvedDeliverables: old.approvedDeliverables } : {}),
        ...(old?.viewedDeliverables ? { viewedDeliverables: old.viewedDeliverables } : {}),
        ...(old?.retiredDispatchKeys?.length ? { retiredDispatchKeys: old.retiredDispatchKeys } : {}),
        ...(old?.retiredHandoffs?.length ? { retiredHandoffs: old.retiredHandoffs } : {}),
        migratedFromDeliveryOverlay: keepMigratedFlag,
        pendingDeliverables: undefined,
        deliveryBase: undefined,
        ...(clearStaleView ? { viewedVersion: null, viewedAt: null } : {})
      })
      continue
    }
    const followUp = hasActiveFollowUp(s, old)
    const running = s.rawState === 'working' || (s.activeChildCount ?? 0) > 0 || followUp
    const replaced = new Set([...(old?.retiredDispatchKeys ?? []), ...(s.supersededDispatchKeys ?? [])])
    const revised = new Map([...(old?.retiredHandoffs ?? []), ...(s.supersededHandoffs ?? [])]
      .map(entry => [JSON.stringify([entry.key, entry.version]), entry]))
    const superseded = (d: CoordinatorDeliverable) => replaced.has(d.deliverableKey) ||
      revised.has(JSON.stringify([d.deliverableKey, d.deliverableVersion]))
    if (humanFollowupAt) rec.lastDirectHumanInputAt = humanFollowupAt
    if (replaced.size) rec.retiredDispatchKeys = [...replaced]
    if (revised.size) rec.retiredHandoffs = [...revised.values()]
    if ((s.isTopLevelItemLead || followUp) && running &&
        rec.reviewOrigin !== 'manual_reopen' && s.rawState !== 'blocked' && s.rawState !== 'waiting') {
      rec = compactStoredRecord({ ...rec, bucket: 'working', suppressed: false })
      result.store.records[s.id] = rec
    }
    if (!old?.pendingDeliverables && !old?.approvedDeliverables && !old?.viewedDeliverables &&
        !s.completedDeliverables?.length) continue
    const approved = { ...old?.approvedDeliverables }
    const viewed = { ...old?.viewedDeliverables }
    const retiredFromPending: CoordinatorDeliverable[] = []
    const retiredFromCompleted = new Map<string, CoordinatorDeliverable>()
    const pending = new Map<string, CoordinatorDeliverable>()
    for (const d of old?.pendingDeliverables ?? []) {
      if (d.deliveredAt < humanFollowupAt || superseded(d)) retiredFromPending.push(d)
      else pending.set(d.deliverableKey, d)
    }
    const baseOld = records[s.id]
    const signedAt = baseOld?.bucket === 'done' && !baseOld.suppressed && baseOld.completedAt != null
      ? Math.max(baseOld.completedAt, baseOld.completedTurnAt ?? 0) : 0
    // Older stores retained the revision as its own card row. Only retire that
    // exact order when the corresponding original is present at the same or a newer revision.
    for (const fold of s.foldedHandoffs ?? []) {
      const originals = s.completedDeliverables?.filter(d => d.deliveredAt >= humanFollowupAt && d.sourceKind === 'bot_handoff' &&
        d.deliverableVersion.startsWith(fold.originalId + ':') && d.deliveredAt >= fold.deliveredAt)
      if (!originals?.length) continue
      for (const [key, d] of pending) {
        if (d.sourceKind === 'bot_handoff' && d.deliverableVersion.startsWith(fold.id + ':') &&
            d.deliveredAt <= fold.deliveredAt) pending.delete(key)
      }
      for (const d of originals) {
        const key = d.deliverableKey
        const oldKey = key.slice(0, -fold.originalId.length) + fold.id
        const oldVersion = fold.id + d.deliverableVersion.slice(fold.originalId.length)
        const seen = viewed[oldKey]
        if (seen?.version === oldVersion && viewed[key]?.version !== d.deliverableVersion) {
          viewed[key] = { version: d.deliverableVersion, viewedAt: seen.viewedAt }
        }
        const signed = approved[oldKey]
        if (signed?.version === oldVersion && approved[key]?.version !== d.deliverableVersion) {
          approved[key] = { version: d.deliverableVersion, approvedAt: signed.approvedAt }
          pending.delete(key)
        }
      }
    }
    // Keep the original item granularity during a transient bot-items read failure.
    const split = new Set<string>()
    for (const key of [...pending.keys(), ...Object.keys(approved)]) {
      const match = /^item:[^:]+:(msg_[a-f0-9]+)$/i.exec(key)
      if (match) split.add(match[1])
    }
    for (const d of s.completedDeliverables ?? []) {
      const key = d.deliverableKey
      if (!key || key in Object.prototype || !d.deliverableVersion || !Number.isFinite(d.deliveredAt) || d.deliveredAt <= 0) continue
      if (d.deliveredAt < humanFollowupAt || superseded(d)) {
        retiredFromCompleted.set(key, d)
        continue
      }
      if (d.sourceKind === 'bot_handoff') {
        if (split.has(key)) continue
        // A partial poll can contain only the original reply after the revision was approved.
        const signedVersion = approved[key]?.version
        if (signedVersion && Number(signedVersion.split(':')[2]) > d.deliveredAt) continue
        const original = /^item:[^:]+:(msg_[a-f0-9]+)$/i.exec(key)?.[1]
        if (original) {
          pending.delete(original)
          if (approved[original]?.version === d.deliverableVersion) approved[key] = approved[original]
        }
      }
      const previous = pending.get(key)
      if (d.sourceKind === 'bot_item_lead') {
        // Only a real sign-off on the same chain can cover an older return.
        // A delayed ledger read after the session went idle proves no approval.
        if (!previous && !approved[key] &&
            d.previousDispatchKeys?.some(k => (approved[k]?.approvedAt ?? 0) >= d.deliveredAt)) continue
        // Older versions used a mutable transcript hash. Carry its exact old
        // signature over once for this dispatch and completion, never across a new return.
        const prefix = key.split(':').at(-1)! + ':' + d.deliveredAt + ':'
        // A partial read cannot downgrade a verified result or its legacy view.
        if (d.deliverableVersion === prefix + 'completed' &&
            [previous?.deliverableVersion, approved[key]?.version].some(v => v?.startsWith(prefix + 'msg_'))) continue
        const legacy = (v?: string) => d.deliverableVersion.startsWith(prefix) &&
          v?.startsWith(prefix) && /^\d+:[0-9a-z]+$/.test(v.slice(prefix.length))
        if (legacy(approved[key]?.version)) approved[key] = { ...approved[key], version: d.deliverableVersion }
        if (legacy(viewed[key]?.version)) viewed[key] = { ...viewed[key], version: d.deliverableVersion }
        // A retained session's later dispatch cannot revise an earlier dispatch's reply hash.
        const dispatch = key.split(':').at(-1)!
        const version = previous?.deliverableVersion ?? approved[key]?.version
        const otherTurn = s.turnDispatchId ? s.turnDispatchId !== dispatch :
          (s.turnEffectiveSubmittedAt ?? s.turnSubmittedAt ?? 0) > d.deliveredAt
        if (otherTurn && version?.startsWith(prefix) && !d.deliverableVersion.startsWith(prefix + 'msg_')) continue
      }
      if (previous && previous.deliveredAt > d.deliveredAt) continue
      if (!previous && !approved[key] && signedAt >= d.deliveredAt) {
        approved[key] = { version: d.deliverableVersion, approvedAt: signedAt }
      }
      if (approved[key]?.version === d.deliverableVersion) continue
      if (!previous && !approved[key] && !old?.viewedDeliverables?.[key] &&
          d.deliveredAt < options.now - 48 * 3600_000) continue
      pending.set(key, previous?.deliverableVersion === d.deliverableVersion && previous.summary && !d.summary
        ? previous : d)
    }
    const retired = !pending.size && rec.bucket !== 'review' && retiredFromPending.some(d => d.deliveredAt < humanFollowupAt)
    rec = compactStoredRecord({ ...rec, approvedDeliverables: approved, viewedDeliverables: viewed,
      pendingDeliverables: undefined, deliveryBase: undefined,
      ...(retired ? { viewedVersion: null, viewedAt: null } : {}) })
    if (pending.size) {
      const list = [...pending.values()].sort((a, b) => b.deliveredAt - a.deliveredAt ||
        (b.itemNumber ?? 0) - (a.itemNumber ?? 0) || a.deliverableKey.localeCompare(b.deliverableKey))
      const superseded = rec.pendingHumanTurn || humanFollowupAt > (baseOld?.lastUpdatedAt ?? 0)
      if (!superseded && !rec.preservedReview) {
        if (baseOld?.preservedReview && rec.reviewOrigin !== 'human') rec.preservedReview = baseOld.preservedReview
        else if (baseOld?.bucket === 'review' && rec.bucket !== 'review') {
          rec.preservedReview = extractPreservedHumanReview(s, baseOld, hashText(s.lastAssistantMessage), true)
        }
      }
      rec = showDeliveries(rec, list, running)
      const viewedAt = legacyViewTime(rec)
      if (viewedAt != null) {
        const content = reviewContent(s, rec)
        if (content.useDelivery || content.updatedAt <= viewedAt) {
          rec.viewedVersion = content.reviewVersion
          rec.viewedAt = viewedAt
        }
      }
      if (prev.bootstrapped && list.some(d => !old?.pendingDeliverables?.some(p =>
          p.deliverableKey === d.deliverableKey && p.deliverableVersion === d.deliverableVersion))) alerts.set(s.id, s)
    }
    if (!alerts.has(s.id) && (retiredFromPending.length || retiredFromCompleted.size)) {
      rec = restoreViewAfterShrink(s, rec, old, retiredFromPending, retiredFromCompleted)
    }
    result.store.records[s.id] = rec
  }
  return { store: result.store, newlyInReview: [...alerts.values()].filter(s => {
    const rec = result.store.records[s.id]
    return rec.bucket === 'review' && !rec.suppressed
  }) }
}

export function markCardViewed(
  prev: PersistedReviewStore, cardId: string, reviewVersion: string, now: number
): PersistedReviewStore {
  const rec = prev.records[cardId]
  if (rec?.bucket !== 'review' || rec.suppressed || !reviewVersion?.trim() || !Number.isFinite(now) || now <= 0) return prev
  return { ...prev, records: { ...prev.records,
    [cardId]: { ...rec, viewedVersion: reviewVersion, viewedAt: now }
  } }
}

function projectCutoff(rec?: StoredSessionRecord): number {
  return Math.max(rec?.projectCutoffAt ?? 0, rec?.completedAt == null ? 0 : Math.max(rec.completedAt, rec.completedTurnAt ?? 0))
}

export function markCardDone(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const approved = { ...existing?.approvedDeliverables }
  for (const d of existing?.pendingDeliverables ?? []) {
    approved[d.deliverableKey] = { version: d.deliverableVersion, approvedAt: now }
  }
  // A quick reply already sent from this card can still be waiting for the CLI to catch up.
  if (existing?.pendingDeliverables?.length && existing.deliveryBase?.bucket === 'working' &&
      existing.pendingReplyAt != null && now - existing.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
    const resumed = compactStoredRecord({ ...baseConversation(existing), approvedDeliverables: approved,
      viewedVersion: undefined, viewedAt: undefined, preservedReview: null })
    return { ...prev, records: { ...prev.records, [session.id]: resumed } }
  }
  const concurrent = existing?.pendingDeliverables?.length &&
    (session.rawState === 'working' || (session.activeChildCount ?? 0) > 0 || hasActiveFollowUp(session, existing))
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    approvedDeliverables: approved,
    viewedVersion: undefined,
    viewedAt: undefined,
    pendingDeliverables: undefined,
    deliveryBase: undefined,
    migratedFromDeliveryOverlay: false,
    bucket: concurrent ? 'working' : 'done',
    suppressed: false,
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: null,
    reviewOrigin: null,
    reviewDeliveryId: null,
    reviewReplyVersion: null,
    preservedReview: null,
    projectCutoffAt: Math.max(now, session.updatedAt),
    completedAt: now,
    completedTurnAt: session.updatedAt,
    completedReplyHash: replyHash,
    completedDeliveryId: session.turnDeliveryId ?? null,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    pendingHumanTurn: false,
    quickReplyOperationId: null,
    quickReplyPrefix: null,
    manualReopenAt: null,
    manualReopenDeliveryId: null,
    manualReopenReplyHash: null,
    manualReopenPromptHash: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: compactStoredRecord(existing ? { ...existing, ...nextRecord } : nextRecord)
    }
  }
}

export function reopenCardToReview(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const replyHash = hashText(session.lastAssistantMessage)
  const promptHash = session.prompt?.trim() ? hashText(session.prompt) : (prev.records[session.id]?.lastPromptHash ?? null)
  const replyVersion = computeReplyVersion(session)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    id: session.id,
    migratedFromDeliveryOverlay: false,
    bucket: 'review',
    suppressed: false,
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: replyHash,
    reviewSinceAt: now,
    reviewOrigin: 'manual_reopen',
    projectCutoffAt: projectCutoff(existing) || undefined,
    reviewDeliveryId: session.turnDeliveryId ?? null,
    reviewReplyVersion: replyVersion,
    reviewReplyPreview: compactReply(session.lastAssistantMessage),
    preservedReview: null,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    completedDeliveryId: null,
    ...clearPendingFields(),
    lastPromptHash: promptHash,
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    manualReopenAt: now,
    manualReopenDeliveryId: session.turnDeliveryId ?? null,
    manualReopenReplyHash: replyHash,
    manualReopenPromptHash: promptHash,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: compactStoredRecord(existing ? { ...existing, ...nextRecord } : nextRecord)
    }
  }
}

/**
 * Optimistically moves a session to `working` after quick-reply while preserving
 * the pre-reply snapshot and exact `operationId` (returned by `orca agent send --json`).
 */
export function markCardWorking(
  prevInput: PersistedReviewStore,
  originalSession: LiveSession,
  now: number,
  replyText?: string,
  operationId?: string | null
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const baseReplyHash = hashText(originalSession.lastAssistantMessage)
  const basePromptHash = originalSession.prompt?.trim()
    ? hashText(originalSession.prompt)
    : (prev.records[originalSession.id]?.lastPromptHash ?? null)
  const existing = prev.records[originalSession.id]
  const followupAt = Math.max(existing?.lastDirectHumanInputAt ?? 0, now)
  const pending = existing?.pendingDeliverables?.filter(d => d.deliveredAt >= followupAt)
  const nextRecord: StoredSessionRecord = {
    id: originalSession.id,
    lastDirectHumanInputAt: followupAt,
    viewedVersion: null,
    viewedAt: null,
    pendingDeliverables: undefined,
    deliveryBase: undefined,
    migratedFromDeliveryOverlay: false,
    bucket: 'working',
    suppressed: false,
    lastRawState: 'working',
    lastUpdatedAt: now,
    lastReplyHash: baseReplyHash,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    reviewOrigin: null,
    reviewDeliveryId: null,
    reviewReplyVersion: null,
    preservedReview: null,
    completedAt: null,
    completedTurnAt: null,
    completedReplyHash: null,
    completedDeliveryId: null,
    pendingReplyAt: now,
    projectCutoffAt: projectCutoff(existing) || undefined,
    pendingBaseUpdatedAt: originalSession.updatedAt,
    pendingBaseReplyHash: baseReplyHash,
    pendingBaseDeliveryId: originalSession.turnDeliveryId ?? null,
    pendingBasePromptHash: basePromptHash,
    waitingForChildren: false,
    hadActiveChildren: false,
    waitingWorkspaceSubAgentsOnly: false,
    preSubAgentBucket: null,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    waitingChildrenBaseDeliveryId: null,
    childrenClearedAt: null,
    handoffStalled: false,
    lastPromptHash: basePromptHash,
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    agentDelegatedPromptHash: null,
    quickReplyOperationId: operationId?.trim() || null,
    quickReplyPrefix: normalizeQuickReplyPrefix(replyText) ?? existing?.quickReplyPrefix ?? null,
    manualReopenAt: null,
    manualReopenDeliveryId: null,
    manualReopenReplyHash: null,
    manualReopenPromptHash: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [originalSession.id]: pending?.length
        ? showDeliveries({ ...existing, ...nextRecord }, pending, true)
        : compactStoredRecord(existing ? { ...existing, ...nextRecord } : nextRecord)
    }
  }
}

// RPC payloads are checked before serialization. Omit absent optional fields and
// turn invalid timestamps into the same null used for an unknown date.
function finiteTime(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function buildCards(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  hiddenWorkspaces: readonly string[],
  options: { showRemoteUnverified?: boolean } = {}
): {
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  counts: { review: number; working: number; done: number }
  hiddenRemoteCount: number
} {
  const cards: ReviewCard[] = []
  const wsMap = new Map<string, WorkspaceOption>()
  const byId = new Map(sessions.map(s => [s.id, s]))
  const showRemoteUnverified = options.showRemoteUnverified === true
  let hiddenRemoteCount = 0
  // Each live session gets one navigation target. Prefer the nearest visible
  // working coordinator over its ancestors. Independent cards keep their own actions.
  const owners = new Map<string, LiveSession>()
  for (const parent of sessions) {
    if (isRemoteUnverified(parent) && !showRemoteUnverified) continue
    const rec = store.records[parent.id]
    if (rec?.suppressed || rec?.bucket !== 'working' || isWorkspaceHidden(parent.workspace, hiddenWorkspaces)) continue
    for (const id of parent.activeChildIds ?? []) {
      const child = byId.get(id)
      if (!child || (isRemoteUnverified(child) && !showRemoteUnverified) || child.id === parent.id || isWorkspaceHidden(child.workspace, hiddenWorkspaces)) continue
      const own = store.records[id]
      if (own && !own.suppressed && own.bucket !== 'done') continue
      const owner = owners.get(id)
      if (!owner || child.directParentId === parent.id ||
          (child.directParentId !== owner.id && owner.activeChildIds?.includes(parent.id))) owners.set(id, parent)
    }
  }

  for (const s of sessions) {
    if (isWorkspaceHidden(s.workspace, hiddenWorkspaces)) continue
    const ownership = sessionOwnership(s)
    if (ownership === 'remote-unverified' && !showRemoteUnverified) {
      hiddenRemoteCount += 1
      continue
    }
    const rec = store.records[s.id]
    // Suppressed sessions (background agent tasks or unverified turns) NEVER appear in review, working, or done.
    if (rec?.suppressed) continue
    const activeChildCount = Number.isFinite(s.activeChildCount) ? s.activeChildCount! : 0
    const needsDecision = s.rawState === 'blocked' || s.rawState === 'waiting'
    const remoteOptInVisible = ownership === 'remote-unverified' && showRemoteUnverified &&
      !s.isSupervisedWorker && !s.hasLiveParent && !s.isDispatchedWorkerPrompt && !s.isAgentLaunchedDelegation
    if (!rec && !needsDecision && !remoteOptInVisible && s.turnReviewOwner !== 'human' && s.turnReviewOwner !== 'top_level_briefing') {
      continue
    }
    const bucket: ReviewBucket = rec
      ? rec.bucket
      : needsDecision
        ? 'review'
        : s.rawState === 'working' || activeChildCount > 0
          ? 'working'
          : 'review'
    const waitingForChildren = bucket === 'working' && (activeChildCount > 0 || Boolean(rec?.waitingForChildren))
    const canTalkToMain = bucket === 'working' && activeChildCount > 0 && s.rawState === 'done'
    const activeChildren: ActiveChild[] | undefined = bucket === 'working' && s.activeChildIds
      ? [...new Set(s.activeChildIds)].flatMap(id => {
          const child = byId.get(id)
          if (!child || owners.get(id) !== s) return []
          return [{ id, title: cardDisplayTitle(child), agent: child.agent, workspace: child.workspace,
            state: child.rawState === 'done' ? 'starting' as const : child.rawState }]
        }) : undefined
    const activeChildTitles = activeChildren?.map(child => child.title) ??
      (bucket === 'working' ? s.activeChildTitles?.filter(title => typeof title === 'string') : undefined)
    const handoffStalled = bucket === 'working' && Boolean(rec?.handoffStalled)
    const delegatedReviewerName =
      bucket === 'working' && !rec?.pendingHumanTurn ? s.delegatedReviewerName : undefined
    const content = reviewContent(s, rec)
    const reviewVersion = bucket === 'review' ? content.reviewVersion : undefined
    const legacyAt = legacyViewTime(rec)
    const viewedAt = !reviewVersion ? null : rec?.viewedVersion === reviewVersion ? finiteTime(rec.viewedAt) :
      legacyAt && (content.useDelivery || content.updatedAt <= legacyAt) ? legacyAt : null
    const chatTitle = (s.chatTitle || '').trim()
    cards.push({
      viewed: viewedAt != null, viewedAt,
      ...(reviewVersion !== undefined ? { reviewVersion } : {}),
      ...(content.replyVersion !== undefined ? { replyVersion: content.replyVersion } : {}),
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      rawState: s.rawState,
      bucket,
      needsDecision,
      activeChildCount,
      waitingForChildren,
      ...(canTalkToMain ? { canTalkToMain: true } : {}),
      ...(activeChildren ? { activeChildren } : {}),
      ...(bucket === 'working' && s.backgroundCount ? { backgroundCount: s.backgroundCount } : {}),
      ...(activeChildTitles?.length ? { activeChildTitles } : {}),
      ...(handoffStalled ? { handoffStalled: true } : {}),
      ...(typeof delegatedReviewerName === 'string' && delegatedReviewerName ? { delegatedReviewerName } : {}),
      worktreeId: s.worktreeId,
      workspace: s.workspace,
      repo: s.repo,
      paneKey: s.paneKey,
      title: cardDisplayTitle(s),
      ...(s.host ? { host: s.host } : {}),
      ownership,
      ...(chatTitle ? { chatTitle } : {}),
      replyPreview: content.replyPreview,
      updatedAt: finiteTime(content.updatedAt) ?? 0,
      reviewSinceAt: finiteTime(content.useDelivery ? content.updatedAt : content.usePreserved ? rec?.preservedReview?.reviewSinceAt :
        (rec?.deliveryBase?.reviewSinceAt ?? rec?.reviewSinceAt)),
      completedAt: finiteTime(rec?.completedAt)
    })

    // Key by host + workspace so same-named workspaces on different hosts never collide.
    const wsKey = `${s.host ?? 'local'}::${s.workspace}`
    const ws = wsMap.get(wsKey) ?? {
      name: s.workspace,
      repo: s.repo,
      ...(s.host ? { host: s.host } : {}),
      reviewCount: 0,
      workingCount: 0
    }
    if (bucket === 'review') ws.reviewCount += 1
    if (bucket === 'working') ws.workingCount += 1
    wsMap.set(wsKey, ws)
  }

  // Strict transitive total order: bucket -> needsDecision (within review) -> newest time -> stable id.
  cards.sort((a, b) => {
    const bucketDiff = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket]
    if (bucketDiff !== 0) return bucketDiff
    if (a.bucket === 'review' && a.needsDecision !== b.needsDecision) {
      return a.needsDecision ? -1 : 1
    }
    const timeA = a.bucket === 'review' ? (a.reviewSinceAt ?? a.updatedAt) : a.updatedAt
    const timeB = b.bucket === 'review' ? (b.reviewSinceAt ?? b.updatedAt) : b.updatedAt
    if (timeB !== timeA) return timeB - timeA
    return a.id.localeCompare(b.id)
  })

  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    const nameCmp = a.name.localeCompare(b.name, 'zh-Hans-CN')
    if (nameCmp !== 0) return nameCmp
    return (a.host ?? '').localeCompare(b.host ?? '')
  })

  const counts = { review: 0, working: 0, done: 0 }
  for (const c of cards) counts[c.bucket] += 1

  return { cards, workspaces, counts, hiddenRemoteCount }
}
