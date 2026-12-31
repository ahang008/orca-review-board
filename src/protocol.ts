// Panel <-> Worker typed RPC and push-event contract.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type ReviewBucket = 'review' | 'working' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'
export type TurnReviewOwner = 'human' | 'top_level_briefing' | 'agent' | 'unverified'
/**
 * Explicit ownership/source marker for a live session.
 * - `local`: session runs on this Orca host and uses local ledger fail-closed attribution.
 * - `remote-unverified`: session comes from a paired remote environment whose local SQLite ledger
 *   is unreadable on this host; hidden fail-closed by default unless `showRemoteUnverified` is enabled.
 */
export type ReviewOwnership = 'local' | 'remote-unverified'

export interface CoordinatorDeliverable {
  deliverableKey: string
  deliverableVersion: string
  subject: string
  summary?: string
  deliveredAt: number
  fromBotName: string
  fromBotSessionId?: string
  sourceKind: 'bot_handoff' | 'bot_item_lead'
  itemNumber?: number
  previousDispatchKeys?: string[]
}

export interface ActiveChild {
  id: string
  title: string
  workspace: string
  agent: string
  state: 'working' | 'starting' | 'waiting' | 'blocked'
}

export interface LiveSession {
  /** Exact previous item + dispatch pairs replaced by a verified follow-up. */
  supersededDispatchKeys?: string[]
  /** Exact prior handoff versions whose verified revision has already begun. */
  supersededHandoffs?: { key: string; version: string }[]
  /** Live dispatch continuation, checked independently of mail revisions. */
  activeFollowUp?: boolean
  /** Each outstanding revision belongs to an exact request and prior item version. */
  openHandoffRevisions?: { request: string; at: number; key: string; version: string }[]
  /** Prefer the dispatch creator to a transitive run owner when both can show this child. */
  directParentId?: string
  /** Session IDs in this poll, never titles or a persisted navigation target. */
  activeChildIds?: string[]
  /** Non-addressable work (e.g. a command) keeps the parent busy without a fake link. */
  backgroundCount?: number
  completedDeliverables?: CoordinatorDeliverable[]
  /** Verified revision -> original order, for stores that listed them separately. */
  foldedHandoffs?: { id: string; originalId: string; deliveredAt: number }[]
  isTopLevelItemLead?: boolean
  turnDispatchId?: string
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  /** Host that runs the session (`local`, `ssh:…`, `runtime:…`); absent when Orca names none. */
  hostId?: string
  /** Remote paired environment name (e.g. `studio-mac`) when from another Orca host; absent locally. */
  host?: string
  /** Explicit source/ownership marker (`local` vs `remote-unverified`). */
  ownership?: ReviewOwnership
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** Subset of `activeChildCount` coming from orphan running sub-agents rolled up within the same workspace. */
  workspaceSubAgentCount?: number
  /** Concise titles of actively running child/sub-agent tasks rolled up under this main session. */
  activeChildTitles?: string[]
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** True when this session is a top-level workspace coordinator (never a dispatched worker or sub-agent). */
  isWorkspaceCoordinator?: boolean
  /** Ledger sender session ID from `admission_body_json.from.senders[0].party.orcaSessionId`, if any. */
  turnSenderSessionId?: string
  /** Ledger sender relation from `admission_body_json.from.senders[0].relation` (e.g. `coordinator`, `worker`). */
  turnSenderRelation?: string
  /** True when the current effective turn carries a structured orchestration `dispatchId` in the local ledger. */
  turnHasDispatchId?: boolean
  /** Bot home chats only. A managing bot on an ordinary project does not qualify. */
  botName?: string
  /** Activity/tab title reported by Orca worktree ps (may differ from conversationName on Bot home chats). */
  activityTitle?: string
  /** Real chat title resolved from `orca bot chats` (e.g. side-chat title; `Home` for home chat). */
  chatTitle?: string
  /** Current delivered input, attributed using local host receipts (explicitly includes `unverified`). */
  turnReviewOwner?: TurnReviewOwner
  /** Immutable ledger delivery item_id of the latest delivered prompt. */
  turnDeliveryId?: string
  /** Immutable ledger item_id of the underlying effective prompt (after skipping system continuations). */
  turnEffectiveItemId?: string
  /** Command receipt operation_id of the underlying effective prompt (matches `orca agent send` request/message id). */
  turnOperationId?: string
  /** Ledger submitted_at epoch ms of the latest delivered prompt. */
  turnSubmittedAt?: number
  /** Latest accepted, delivered direct human input in this session epoch, independent of callback ownership. */
  lastDirectHumanSubmittedAt?: number
  /** Ledger submitted_at epoch ms of the underlying effective prompt. */
  turnEffectiveSubmittedAt?: number
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Underlying real prompt when the latest delivered prompt was a system continuation (e.g. usage-limit/restart). */
  effectivePrompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
  /** True when `prompt` is a `question` mail sent upward from a known subordinate to this coordinator. */
  promptMailFromKnownSubordinate?: boolean
  /** Supervising Run id parsed from `From: RUN:RUN_... (run:run_...)` mail envelope (only sent to workers). */
  promptMailFromRunId?: string
  /** True when `prompt` starts with Orca's official supervised worker preamble (`Your task ID is: task_...`). */
  isDispatchedWorkerPrompt?: boolean
  /** True when this session is registered as a supervised worker in `orca orchestration worker-list`. */
  isSupervisedWorker?: boolean
  /** True when this session's current turn prompt contains an explicit agent-delegated launch callback/handoff directive. */
  isAgentLaunchedDelegation?: boolean
  /** Target reviewer session id resolved from an agent-launched delegation prompt, if any. */
  delegatedLaunchTargetSessionId?: string
  /** Latest epoch ms when this session sent status/worker_done/answer/merge_ready to another live session or Bot. */
  lastOutgoingAgentReplyAt?: number
  /** True when the latest outgoing agent reply was addressed to a Bot session. */
  lastOutgoingAgentReplyToIsBot?: boolean
  /** Latest epoch ms when another live session or Bot sent question/handoff/directive/dispatch to this session. */
  lastIncomingDelegationAt?: number
  /** Display name of the live Bot or upstream coordinator reviewing this session's delegated turn. */
  delegatedReviewerName?: string
}

/** A coordinator receiving worker mail has relation "worker" and is not itself a worker. */
export function isProjectSession(s: LiveSession): boolean {
  if (s.isTopLevelItemLead) return s.kind === 'chat'
  return s.kind === 'chat' && !s.isSupervisedWorker && !s.hasLiveParent && !s.turnHasDispatchId &&
    s.turnSenderRelation !== 'coordinator' && !s.isDispatchedWorkerPrompt && !s.isAgentLaunchedDelegation
}

export interface ReviewCard {
  viewed: boolean
  viewedAt: number | null
  /** Opaque identity of all the content covered by one review. */
  reviewVersion?: string
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  /** True when sub-agents are actively working while the main coordinator itself is idle and ready for conversation. */
  canTalkToMain?: boolean
  activeChildren?: ActiveChild[]
  backgroundCount?: number
  /** Compatibility for an older worker during a live reload. */
  activeChildTitles?: string[]
  /** True when children cleared past the handoff window without the coordinator producing a final synthesis reply. */
  handoffStalled?: boolean
  delegatedReviewerName?: string
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  /** Remote paired environment name when hosted on another paired Orca server. */
  host?: string
  /** Explicit source/ownership marker; remote cards render a visible "远程未验证" badge. */
  ownership?: ReviewOwnership
  /** Real chat title resolved from `orca bot chats` when available. */
  chatTitle?: string
  replyPreview: string
  /** Version token of the assistant reply currently displayed on this card (checked on `card.complete`). */
  replyVersion?: string
  updatedAt: number
  reviewSinceAt: number | null
  completedAt: number | null
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  workingCount: number
  /** Remote paired environment name; absent for local workspaces. */
  host?: string
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  showCompleted: boolean
  showLastReply: boolean
  notifyOnReviewReady: boolean
  /** Opt-in switch for remote paired-environment sessions (default false, fail-closed). */
  showRemoteUnverified?: boolean
  hiddenWorkspaces: string[]
}

export type FocusNoticeTone = 'success' | 'warning' | 'danger' | 'neutral'

/** Outcome of a background remote-focus run, delivered once via `board.changed` or next `board.get`. */
export interface FocusNotice {
  at: number
  tone: FocusNoticeTone
  text: string
}

export interface BoardSnapshot {
  cards: ReviewCard[]
  workspaces: WorkspaceOption[]
  focusedWorkspace: string | null
  settings: BoardSettingsView
  counts: {
    review: number
    working: number
    done: number
  }
  refreshedAt: number
  error: string | null
  /** One-shot notice for a completed background remote-focus action. */
  focusNotice?: FocusNotice
  /** Count of remote-unverified sessions hidden by default when `showRemoteUnverified` is false. */
  hiddenRemoteCount?: number
}

export interface ActionResult {
  ok: boolean
  message?: string
  snapshot?: BoardSnapshot
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean }
      output: BoardSnapshot
    }
    'card.complete': {
      input: { id: string; reviewVersion?: string; replyVersion?: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string; reviewVersion?: string; parentId?: string }
      output: ActionResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.getDetail': {
      input: { id: string }
      output: ReplyDetailResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
  }
  interface PluginPanelEvents {
    /** A null notification means the snapshot exceeds the push limit. Read it with board.get. */
    'board.changed': BoardSnapshot | null
  }
}
