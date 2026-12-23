// Panel <-> Worker typed RPC and push-event contract.
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type ReviewBucket = 'review' | 'working' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'
/**
 * Explicit ownership/source marker for a live session.
 * - `local`: session runs on this Orca host and keeps the existing local attribution logic.
 * - `remote-unverified`: session comes from a paired remote environment; its ownership cannot be
 *   proven by local heuristics/ledger, so it is treated fail-closed by default (hidden unless the
 *   user explicitly opts in to show remote unverified sessions).
 */
export type ReviewOwnership = 'local' | 'remote-unverified'

export interface LiveSession {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** Bot name when this session belongs to an Orca Bot (from worktree ps `bot` / `repo === 'Bots'`). */
  botName?: string
  /** Activity/tab title reported by Orca worktree ps (may differ from conversationName on Bot home chats). */
  activityTitle?: string
  /** Real chat title resolved from `orca bot chats` (the tab label; `Home` for a Bot's home chat). */
  chatTitle?: string
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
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
  /** Remote paired environment name (e.g. `studio-mac`) when this session comes from another Orca host; undefined for local sessions. */
  host?: string
  /** Execution host id for remote sessions (e.g. `runtime:<environmentId>`); undefined for local sessions. */
  hostId?: string
  /** Explicit source/ownership marker; remote sessions are `remote-unverified`, local sessions `local`. */
  ownership?: ReviewOwnership
}

export interface ReviewCard {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  needsDecision: boolean
  activeChildCount: number
  waitingForChildren: boolean
  delegatedReviewerName?: string
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  replyPreview: string
  updatedAt: number
  reviewSinceAt: number | null
  completedAt: number | null
  /** Remote paired environment name (e.g. `studio-mac`); undefined for locally hosted sessions. */
  host?: string
  /** Explicit source/ownership marker; remote cards show a visible "远程未验证" badge. */
  ownership?: ReviewOwnership
  /** Real chat title resolved from `orca bot chats` for Bot chats. */
  chatTitle?: string
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  workingCount: number
  /** Remote paired environment name (e.g. `studio-mac`); undefined for local workspaces. */
  host?: string
}

export interface BoardSettingsView {
  workspaceScope: WorkspaceScopeSetting
  showCompleted: boolean
  showLastReply: boolean
  notifyOnReviewReady: boolean
  /** Opt-in switch for remote-paired sessions whose ownership cannot be verified locally (default false). */
  showRemoteUnverified: boolean
  hiddenWorkspaces: string[]
}

export type FocusNoticeTone = 'success' | 'warning' | 'danger' | 'neutral'

/** Result of a background remote-focus run, pushed once via `board.changed`. */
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
  /** Present only on the one `board.changed` push reporting a background focus outcome. */
  focusNotice?: FocusNotice
  /** Number of remote-unverified sessions currently hidden by the default fail-closed policy. */
  hiddenRemoteCount?: number
  /** Present when a pushed snapshot was trimmed to stay under Orca's 256 KiB panel-post limit. */
  truncatedNotice?: string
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
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string }
      output: ActionResult
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
  }
}
