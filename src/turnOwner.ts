// First-principles human-ownership whitelist backed by Orca's local SQLite ledger.
// A turn is attributed to `human` or `top_level_briefing` ONLY when Orca's local ledger
// positively proves direct human input (desktop/paired device), an unanswered human turn,
// a Review Board quick-reply operation ID, a top-level automation briefing, or a verified
// downstream worker callback whose preceding non-callback task initiator was human.
// Every other verified caller fails closed to `agent`; missing/stale/unreadable evidence
// returns `unverified` (never reused across turn changes, never silently admitted).
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { LiveSession, TurnReviewOwner } from './protocol'
import type { RawInboxMessage, RawRunRow } from './orcaCli'

const SUPPORTED_LEDGER_PLATFORMS = new Set(['darwin', 'win32'])

export function isSupportedLedgerPlatform(platform: string = process.platform): boolean {
  return SUPPORTED_LEDGER_PLATFORMS.has(platform)
}

export function resolveOrcaDataRoot(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir()
): string | null {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim()
    return appData ? path.join(appData, 'orca') : path.join(home, 'AppData', 'Roaming', 'orca')
  }
  return null
}

export function sqliteImmutableUri(file: string): string {
  return `${pathToFileURL(path.resolve(file)).href}?mode=ro&immutable=1`
}

export interface TurnReceipt {
  id: string
  prompt: string
  effectivePrompt?: string | null
  latestItem?: string | null
  effItem?: string | null
  effOperationId?: string | null
  continued?: number
  latestSubmittedAt?: number | null
  lastDirectHumanSubmittedAt?: number | null
  effSubmittedAt?: number | null
  typed: number
  automation: number
  mixedHuman: number
  fromAgent: number
  senderRelation?: string | null
  senderSessionId?: string | null
  orchMessage?: string | null
  orchDispatchId?: string | null
  orchTaskId?: string | null
  orchMailbox?: string | null
  prevNonAgentWasHuman?: number
  pendingQuickReplyUnanswered?: number
}

export type ReceiptReaderResult = { ok: boolean; rows: TurnReceipt[] }
export type ReceiptReaderFn = (
  ids: string[],
  pendingQuickReplyOpIds?: ReadonlyMap<string, string>
) => Promise<ReceiptReaderResult>

export interface TurnOwnerReaderOptions {
  readReceiptsFn?: ReceiptReaderFn
  dbPath?: string
  platform?: string
  nowFn?: () => number
  refreshIntervalMs?: number
  unverifiedRetryMs?: number
}

const MAIL_ENVELOPE_RE = /^\s*─+\s*From:.*?\(([a-z0-9_-]+)\)\s*─+/i
const DISPATCHED_TASK_ID_RE = /Your task ID is:\s*(task_[a-z0-9_-]+)/i
const UPSTREAM_MAIL_TYPES = new Set(['handoff', 'directive', 'dispatch'])

function normalizePromptText(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim()
}

function quickHash(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

function sessionSnapshotSignature(s: LiveSession): string {
  return `${s.rawState}|${s.updatedAt}|${normalizePromptText(s.prompt || '')}|${quickHash(s.lastAssistantMessage)}`
}

export function promptMatchesReceipt(s: LiveSession, r: TurnReceipt): boolean {
  if (r.id.toLowerCase() !== s.id.toLowerCase()) return false
  const preview = normalizePromptText(s.prompt ?? '')
  const receiptPrompt = normalizePromptText(r.prompt || '')

  if (!preview) {
    // Allow matching when `worktree ps` omits prompt ONLY when timestamps agree with the receipt
    // (or the session is actively working with no newer timestamp yet).
    if (typeof r.latestSubmittedAt === 'number' && r.latestSubmittedAt > 0) {
      if (s.updatedAt > 0) return s.updatedAt >= r.latestSubmittedAt - 5_000
      if (s.stateStartedAt && s.stateStartedAt > 0) return s.stateStartedAt >= r.latestSubmittedAt - 5_000
      return s.rawState === 'working'
    }
    return s.rawState === 'working'
  }

  // Dispatched worker prompts are compacted by `worktree ps` (removing middle orchestration boilerplate
  // between `multi-agent IDE.` and `Your task ID is: task_...`). Match directly on the immutable task ID.
  const previewTaskId = preview.match(DISPATCHED_TASK_ID_RE)?.[1]?.toLowerCase()
  if (previewTaskId) {
    const receiptTaskId =
      (r.orchTaskId || '').trim().toLowerCase() ||
      receiptPrompt.match(DISPATCHED_TASK_ID_RE)?.[1]?.toLowerCase() ||
      ''
    if (receiptTaskId && receiptTaskId === previewTaskId) return true
  }

  if (!receiptPrompt) return false
  if (receiptPrompt === preview) return true
  if (preview.length >= 16 && receiptPrompt.startsWith(preview)) return true
  if (/(?:\.\.\.|…)+$/u.test(preview)) {
    const stripped = preview.replace(/(?:\.\.\.|…)+$/u, '').trim()
    return stripped.length >= 16 && receiptPrompt.startsWith(stripped)
  }
  return false
}

export function verifiedTurnOwner(
  s: LiveSession,
  r: TurnReceipt,
  quickReplyOperationId?: string | null
): TurnReviewOwner {
  if (!promptMatchesReceipt(s, r)) return 'unverified'

  // 1. Top-level scheduled automation briefing (`origin = 'automation-run'`).
  if (r.automation) return 'top_level_briefing'

  // 2. Direct desktop/paired-device input or unanswered human message in the same epoch.
  if (r.typed || r.mixedHuman) return 'human'

  // 3. Exact operation-ID proof for a Review Board quick reply (`orca agent send` receipt match),
  //    or an unanswered quick reply queued before an interleaved agent turn.
  if (
    quickReplyOperationId &&
    ((r.effOperationId && r.effOperationId === quickReplyOperationId) || Boolean(r.pendingQuickReplyUnanswered))
  ) {
    return 'human'
  }

  // 4. Inter-agent delivery (`from.kind = 'agent'`): use structured orchestration fields first,
  //    never letting coordinator dispatches or downward questions inherit an older human turn.
  if (r.fromAgent) {
    const rel = (r.senderRelation || '').trim().toLowerCase()
    const orchMsg = (r.orchMessage || '').trim().toLowerCase()
    const mbox = (r.orchMailbox || '').trim().toLowerCase()

    // Authoritative structured upstream dispatch signals -> ALWAYS agent-owned.
    if (
      rel === 'coordinator' ||
      orchMsg === 'task' ||
      Boolean(r.orchDispatchId) ||
      Boolean(r.orchTaskId) ||
      mbox.startsWith('dispatch:') ||
      s.isDispatchedWorkerPrompt
    ) {
      return 'agent'
    }

    const mailType = (
      s.promptMailType ||
      (r.continued && r.effectivePrompt ? r.effectivePrompt.match(MAIL_ENVELOPE_RE)?.[1] : '') ||
      (r.prompt ? r.prompt.match(MAIL_ENVELOPE_RE)?.[1] : '') ||
      ''
    ).toLowerCase()

    if (UPSTREAM_MAIL_TYPES.has(mailType)) return 'agent'

    // Distinguish downward `question` (upstream/peer delegating a question -> agent-owned)
    // from upward `question` (known subordinate asking its coordinator -> inherits coordinator's task owner).
    if (mailType === 'question' && rel !== 'worker' && !s.promptMailFromKnownSubordinate) {
      return 'agent'
    }

    // Verified downstream callback (`worker` relation, subordinate `question`, or `worker_done`/`status`/`answer`/`merge_ready`):
    // inherit human ownership ONLY when the preceding non-callback task initiator in this chain was human.
    if (r.prevNonAgentWasHuman) return 'human'
    if (s.botName) return 'top_level_briefing'
    return 'agent'
  }

  // 5. Fail-closed default: every other verified non-human caller (agent-send, runtime launch,
  //    bot housekeeping, unknown future callers) belongs to agent orchestration.
  return 'agent'
}

export const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

interface CachedOwnerEntry {
  owner: TurnReviewOwner
  snapshotSig: string
  deliveryId?: string
  effectiveItemId?: string
  operationId?: string
  submittedAt?: number
  lastDirectHumanSubmittedAt?: number
  effectiveSubmittedAt?: number
  effectivePrompt?: string
  senderSessionId?: string
  senderRelation?: string
  dispatchId?: string
}

export function createTurnOwnerReader(options: TurnOwnerReaderOptions = {}) {
  const platform = options.platform ?? process.platform
  const readFn =
    options.readReceiptsFn ??
    ((ids: string[], pendingQuickReplyOpIds?: ReadonlyMap<string, string>) =>
      readReceipts(ids, pendingQuickReplyOpIds, options.dbPath, platform))
  const nowFn = options.nowFn ?? (() => Date.now())
  const refreshIntervalMs = options.refreshIntervalMs ?? 60_000
  const unverifiedRetryMs = options.unverifiedRetryMs ?? 2_000

  let lastKey = ''
  let lastReadAt = 0
  let hasUnverified = false
  let owners = new Map<string, CachedOwnerEntry>()

  return async (
    sessions: LiveSession[],
    pendingQuickReplyOpIds?: ReadonlyMap<string, string>
  ): Promise<LiveSession[]> => {
    // Never carry direct-input evidence across a failed or mismatched lookup.
    sessions = sessions.map(s => {
      if (!Object.hasOwn(s, 'lastDirectHumanSubmittedAt')) return s
      const { lastDirectHumanSubmittedAt: _prior, ...rest } = s
      return rest
    })
    if (!isSupportedLedgerPlatform(platform)) {
      return sessions.map((s) => ({ ...s, turnReviewOwner: 'unverified' as const }))
    }

    const candidates = sessions.filter((s) => s.kind === 'chat' && uuid.test(s.id))
    const pendingKey = pendingQuickReplyOpIds
      ? [...pendingQuickReplyOpIds.entries()].sort(([a], [b]) => a.localeCompare(b))
      : []
    const key = JSON.stringify([
      candidates.map((s) => [s.id, s.rawState, s.updatedAt, s.prompt || '', quickHash(s.lastAssistantMessage)]),
      pendingKey
    ])
    const now = nowFn()
    const shouldRead =
      candidates.length > 0 &&
      (lastKey !== key || now - lastReadAt >= refreshIntervalMs || (hasUnverified && now - lastReadAt >= unverifiedRetryMs))

    if (shouldRead) {
      const res = await readFn(
        candidates.map((s) => s.id),
        pendingQuickReplyOpIds
      )
      const receipts = res.ok ? new Map(res.rows.map((row) => [row.id.toLowerCase(), row])) : null
      const nextOwners = new Map<string, CachedOwnerEntry>()
      let anyUnverified = !res.ok

      for (const session of candidates) {
        const sid = session.id.toLowerCase()
        const curSig = sessionSnapshotSignature(session)
        const prev = owners.get(sid)
        const row = receipts?.get(sid)
        const qrOpId = pendingQuickReplyOpIds?.get(session.id) ?? pendingQuickReplyOpIds?.get(sid) ?? null
        const computedOwner = row ? verifiedTurnOwner(session, row, qrOpId) : 'unverified'

        if (row && computedOwner !== 'unverified') {
          nextOwners.set(sid, {
            owner: computedOwner,
            snapshotSig: curSig,
            ...(row.lastDirectHumanSubmittedAt && Number.isFinite(row.lastDirectHumanSubmittedAt) && row.lastDirectHumanSubmittedAt > 0
              ? { lastDirectHumanSubmittedAt: row.lastDirectHumanSubmittedAt } : {}),
            ...(row.latestItem ? { deliveryId: row.latestItem } : {}),
            ...(row.effItem ? { effectiveItemId: row.effItem } : {}),
            ...(row.effOperationId ? { operationId: row.effOperationId } : {}),
            ...(typeof row.latestSubmittedAt === 'number' && row.latestSubmittedAt > 0
              ? { submittedAt: row.latestSubmittedAt }
              : {}),
            ...(typeof row.effSubmittedAt === 'number' && row.effSubmittedAt > 0
              ? { effectiveSubmittedAt: row.effSubmittedAt }
              : {}),
            ...(row.continued && row.effectivePrompt ? { effectivePrompt: row.effectivePrompt } : {}),
            ...(row.senderSessionId ? { senderSessionId: row.senderSessionId } : {}),
            ...(row.senderRelation ? { senderRelation: row.senderRelation } : {}),
            ...(row.orchDispatchId ? { dispatchId: row.orchDispatchId } : {})
          })
        } else if (prev && prev.owner !== 'unverified' && prev.snapshotSig === curSig) {
          // Only reuse cached verified ownership when the session snapshot is provably identical (same turn!).
          const { lastDirectHumanSubmittedAt: _prior, ...cached } = prev
          nextOwners.set(sid, cached)
          anyUnverified = true
        } else {
          // Turn changed while ledger was unreadable/missing/mismatched -> explicitly unverified (never stale reuse!).
          nextOwners.set(sid, { owner: 'unverified', snapshotSig: curSig })
          anyUnverified = true
        }
      }

      owners = nextOwners
      hasUnverified = anyUnverified
      lastReadAt = now
      if (res.ok && !anyUnverified) {
        lastKey = key
      } else {
        // Allow retry even if the session snapshot stays identical until ledger evidence recovers.
        lastKey = ''
      }
    }

    return sessions.map((s) => {
      if (s.kind !== 'chat' || !uuid.test(s.id)) {
        return { ...s, turnReviewOwner: 'unverified' as const }
      }
      const hit = owners.get(s.id.toLowerCase())
      if (!hit || hit.snapshotSig !== sessionSnapshotSignature(s)) {
        return { ...s, turnReviewOwner: 'unverified' as const }
      }
      return {
        ...s,
        turnReviewOwner: hit.owner,
        ...(hit.lastDirectHumanSubmittedAt ? { lastDirectHumanSubmittedAt: hit.lastDirectHumanSubmittedAt } : {}),
        ...(hit.deliveryId ? { turnDeliveryId: hit.deliveryId } : {}),
        ...(hit.effectiveItemId ? { turnEffectiveItemId: hit.effectiveItemId } : {}),
        ...(hit.operationId ? { turnOperationId: hit.operationId } : {}),
        ...(hit.submittedAt ? { turnSubmittedAt: hit.submittedAt } : {}),
        ...(hit.effectiveSubmittedAt ? { turnEffectiveSubmittedAt: hit.effectiveSubmittedAt } : {}),
        ...(hit.effectivePrompt ? { effectivePrompt: hit.effectivePrompt } : {}),
        ...(hit.senderSessionId ? { turnSenderSessionId: hit.senderSessionId } : {}),
        ...(hit.senderRelation ? { turnSenderRelation: hit.senderRelation } : {}),
        ...(hit.dispatchId ? { turnHasDispatchId: true, turnDispatchId: hit.dispatchId } : {})
      }
    })
  }
}

// Explicit allowlist of proven Orca system continuation callers that transparently inherit
// ownership from the preceding real delivered prompt.
const IS_SYSTEM_CONTINUATION = (col: string) =>
  `COALESCE(${col},'') IN ('trusted-local:usage-limit-continue','trusted-local:restart-continuation','trusted-local:idle-compaction')`

// A downstream callback is an inter-agent mail notice from a worker/subordinate or status/answer callback
// (NOT a coordinator task dispatch, NOT addressed to a `dispatch:` mailbox, and NOT an upstream handoff/directive/dispatch/question).
// IMPORTANT: COALESCE every json_extract so SQL three-valued NULL NEVER drops non-agent (human) rows under `NOT (...)`!
const IS_DOWNSTREAM_CALLBACK = (attAlias: string, includeQuestions = false) => `(
  COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.kind'),'')='agent'
  AND COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.senders[0].relation'),'') != 'coordinator'
  AND COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.orchestration.message'),'') != 'task'
  AND json_extract(${attAlias}.admission_body_json,'$.from.orchestration.dispatchId') IS NULL
  AND json_extract(${attAlias}.admission_body_json,'$.from.orchestration.taskId') IS NULL
  AND COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.orchestration.mailbox'),'') NOT LIKE 'dispatch:%'
  AND (
    COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.senders[0].relation'),'') = 'worker'
    OR (
      substr(COALESCE(json_extract(${attAlias}.admission_body_json,'$.blocks[0].text'),''),1,320) NOT LIKE '%(handoff)%'
      AND substr(COALESCE(json_extract(${attAlias}.admission_body_json,'$.blocks[0].text'),''),1,320) NOT LIKE '%(directive)%'
      AND substr(COALESCE(json_extract(${attAlias}.admission_body_json,'$.blocks[0].text'),''),1,320) NOT LIKE '%(dispatch)%'
      ${includeQuestions
        ? `AND COALESCE(json_extract(${attAlias}.admission_body_json,'$.from.orchestration.message'),'') NOT IN ('handoff','directive','dispatch')`
        : `AND substr(COALESCE(json_extract(${attAlias}.admission_body_json,'$.blocks[0].text'),''),1,320) NOT LIKE '%(question)%'`}
    )
  )
)`

const SAFE_OP_ID_RE = /^[a-z0-9_.:-]{6,128}$/i

async function readReceipts(
  ids: string[],
  pendingQuickReplyOpIds?: ReadonlyMap<string, string>,
  dbPath?: string,
  platform: string = process.platform
): Promise<ReceiptReaderResult> {
  // All interpolated ids have passed the exact UUID grammar; any quick-reply op IDs pass SAFE_OP_ID_RE.
  const qrValues: string[] = []
  if (pendingQuickReplyOpIds) {
    for (const [sid, opId] of pendingQuickReplyOpIds.entries()) {
      if (uuid.test(sid) && SAFE_OP_ID_RE.test(opId)) {
        qrValues.push(`('${sid.toLowerCase()}','${opId}')`)
      }
    }
  }
  const qrCte = qrValues.length
    ? `pending_qr(session_id, op_id) AS (VALUES ${qrValues.join(',')})`
    : `pending_qr(session_id, op_id) AS (SELECT NULL, NULL WHERE 0)`

  // Indexed per-session lookups only (zero full-table scan of journal_items).
  const query = `
    WITH ${qrCte},
    latest AS (
      SELECT c.session_id AS id, c.epoch, (
        SELECT d.item_id FROM journal_delivered_prompts d
        WHERE d.session_id=c.session_id AND d.epoch=c.epoch
        ORDER BY d.sequence DESC, d.sequence_index DESC, d.ordinal DESC LIMIT 1
      ) AS item FROM journal_chat_state c WHERE c.session_id IN (${ids.map((id) => "'" + id + "'").join(',')})
    ), latest_att AS (
      SELECT l.id, l.epoch, l.item AS latestItem, a.submitted_at AS latestSubmittedAt,
        substr(json_extract(a.admission_body_json,'$.blocks[0].text'),1,2048) AS prompt,
        COALESCE(c.caller_key,'') AS latestCaller
      FROM latest l JOIN journal_submission_attempts a
        ON a.session_id=l.id AND a.epoch=l.epoch AND a.item_id=l.item AND a.current=1
      LEFT JOIN agent_session_command_receipts c ON c.session_id=l.id AND c.operation_id=
        COALESCE(json_extract(a.payload_json,'$.queuedMessageId'),a.message_id)
      WHERE a.dispatch_state='accepted' AND a.queued=0
    ), resolved AS (
      SELECT la.id, la.epoch, la.latestItem, la.prompt, la.latestSubmittedAt,
        ${IS_SYSTEM_CONTINUATION('la.latestCaller')} AS continued,
        CASE WHEN ${IS_SYSTEM_CONTINUATION('la.latestCaller')} THEN COALESCE((
          SELECT d2.item_id FROM journal_delivered_prompts d2
          JOIN journal_submission_attempts a2
            ON a2.session_id=d2.session_id AND a2.epoch=d2.epoch AND a2.item_id=d2.item_id AND a2.current=1
          LEFT JOIN agent_session_command_receipts c2 ON c2.session_id=d2.session_id AND c2.operation_id=
            COALESCE(json_extract(a2.payload_json,'$.queuedMessageId'),a2.message_id)
          WHERE d2.session_id=la.id AND d2.epoch=la.epoch AND a2.dispatch_state='accepted' AND a2.queued=0
            AND NOT ${IS_SYSTEM_CONTINUATION('c2.caller_key')}
          ORDER BY d2.sequence DESC, d2.sequence_index DESC, d2.ordinal DESC LIMIT 1
        ), la.latestItem) ELSE la.latestItem END AS effItem
      FROM latest_att la
    ), origin_att AS (
      SELECT r.id, r.epoch, r.latestItem, r.effItem, r.prompt, r.latestSubmittedAt, r.continued,
        a.submitted_at AS effSubmittedAt,
        COALESCE(json_extract(a.payload_json,'$.queuedMessageId'),a.message_id) AS effOperationId,
        substr(json_extract(a.admission_body_json,'$.blocks[0].text'),1,512) AS effPrompt,
        (json_extract(a.admission_body_json,'$.typedBy.by') IN ('host','user','device') OR c.caller_key='desktop-renderer') AS typed,
        (json_extract(a.admission_body_json,'$.origin')='automation-run') AS automation,
        (json_extract(a.admission_body_json,'$.from.kind')='agent') AS fromAgent,
        json_extract(a.admission_body_json,'$.from.senders[0].relation') AS senderRelation,
        json_extract(a.admission_body_json,'$.from.senders[0].party.orcaSessionId') AS senderSessionId,
        json_extract(a.admission_body_json,'$.from.orchestration.message') AS orchMessage,
        json_extract(a.admission_body_json,'$.from.orchestration.dispatchId') AS orchDispatchId,
        json_extract(a.admission_body_json,'$.from.orchestration.taskId') AS orchTaskId,
        json_extract(a.admission_body_json,'$.from.orchestration.mailbox') AS orchMailbox,
        CASE WHEN json_extract(a.admission_body_json,'$.from.kind')='agent' THEN (
          SELECT (
            json_extract(a3.admission_body_json,'$.typedBy.by') IN ('host','user','device')
            OR c3.caller_key='desktop-renderer'
            OR EXISTS(SELECT 1 FROM pending_qr pq WHERE pq.session_id=r.id AND pq.op_id=COALESCE(json_extract(a3.payload_json,'$.queuedMessageId'),a3.message_id))
          )
          FROM journal_delivered_prompts d3
          JOIN journal_submission_attempts a3
            ON a3.session_id=d3.session_id AND a3.epoch=d3.epoch AND a3.item_id=d3.item_id AND a3.current=1
          LEFT JOIN agent_session_command_receipts c3 ON c3.session_id=d3.session_id AND c3.operation_id=
            COALESCE(json_extract(a3.payload_json,'$.queuedMessageId'),a3.message_id)
          WHERE d3.session_id=r.id AND d3.epoch=r.epoch AND a3.dispatch_state='accepted' AND a3.queued=0
            AND a3.submitted_at < a.submitted_at AND json_valid(a3.admission_body_json)
            AND NOT ${IS_SYSTEM_CONTINUATION('c3.caller_key')}
            AND NOT ${IS_DOWNSTREAM_CALLBACK('a3')}
          ORDER BY d3.sequence DESC, d3.sequence_index DESC, d3.ordinal DESC LIMIT 1
        ) ELSE 0 END AS prevNonAgentWasHuman
      FROM resolved r JOIN journal_submission_attempts a
        ON a.session_id=r.id AND a.epoch=r.epoch AND a.item_id=r.effItem AND a.current=1
      LEFT JOIN agent_session_command_receipts c ON c.session_id=r.id AND c.operation_id=
        COALESCE(json_extract(a.payload_json,'$.queuedMessageId'),a.message_id)
      WHERE a.dispatch_state='accepted' AND a.queued=0
    )
    SELECT o.id, o.prompt,
      CASE WHEN o.continued THEN o.effPrompt ELSE NULL END AS effectivePrompt,
      o.latestItem, o.effItem, o.effOperationId,
      o.continued, o.latestSubmittedAt, o.effSubmittedAt,
      (SELECT MAX(hd.submitted_at)
       FROM journal_delivered_prompts dp
       JOIN journal_submission_attempts hd ON hd.session_id=dp.session_id AND hd.epoch=dp.epoch
         AND hd.item_id=dp.item_id AND hd.current=1
       LEFT JOIN agent_session_command_receipts hc ON hc.session_id=dp.session_id AND hc.operation_id=
         COALESCE(CASE WHEN json_valid(hd.payload_json) THEN json_extract(hd.payload_json,'$.queuedMessageId') END,hd.message_id)
       WHERE dp.session_id=o.id AND dp.epoch=o.epoch AND hd.dispatch_state='accepted' AND hd.queued=0
         AND json_valid(hd.admission_body_json)
         AND COALESCE(json_extract(hd.admission_body_json,'$.origin'),'') != 'automation-run'
         AND COALESCE(json_extract(hd.admission_body_json,'$.from.kind'),'') != 'agent'
         AND NOT ${IS_SYSTEM_CONTINUATION('hc.caller_key')}
         AND (json_extract(hd.admission_body_json,'$.typedBy.by') IN ('host','user','device')
           OR hc.caller_key='desktop-renderer'
           OR EXISTS(SELECT 1 FROM pending_qr pq WHERE pq.session_id=o.id AND pq.op_id=
             COALESCE(CASE WHEN json_valid(hd.payload_json) THEN json_extract(hd.payload_json,'$.queuedMessageId') END,hd.message_id)))
         AND EXISTS(SELECT 1 FROM json_each(hd.admission_body_json,'$.blocks') b
           WHERE b.type='object' AND (json_extract(b.value,'$.type') IN ('image','file','attachment')
             OR (json_extract(b.value,'$.type')='text' AND
               length(trim(COALESCE(json_extract(b.value,'$.text'),''),' '||char(9,10,13,160,12288))) > 0)))
      ) AS lastDirectHumanSubmittedAt,
      COALESCE(o.typed, 0) AS typed,
      COALESCE(o.automation, 0) AS automation,
      COALESCE(o.fromAgent, 0) AS fromAgent,
      o.senderRelation, o.senderSessionId, o.orchMessage, o.orchDispatchId, o.orchTaskId, o.orchMailbox,
      COALESCE(o.prevNonAgentWasHuman, 0) AS prevNonAgentWasHuman,
      EXISTS(SELECT 1 FROM journal_submission_attempts h
             WHERE h.session_id=o.id AND h.epoch=o.epoch AND h.current=1 AND h.dispatch_state='accepted'
             AND h.submitted_at < o.latestSubmittedAt AND json_valid(h.admission_body_json)
             AND json_extract(h.admission_body_json,'$.typedBy.by') IN ('host','user','device')
             AND NOT EXISTS(SELECT 1 FROM journal_items t WHERE t.session_id=o.id AND t.epoch=o.epoch
               AND t.kind='turn' AND t.hidden=0 AND t.turn_completed_at BETWEEN h.submitted_at AND o.latestSubmittedAt)
      ) AS mixedHuman,
      EXISTS(SELECT 1 FROM pending_qr pq
             JOIN journal_submission_attempts q
               ON q.session_id=o.id AND q.epoch=o.epoch AND q.current=1 AND q.dispatch_state='accepted'
               AND COALESCE(json_extract(q.payload_json,'$.queuedMessageId'),q.message_id)=pq.op_id
             WHERE pq.session_id=o.id AND q.submitted_at <= o.latestSubmittedAt
             AND NOT EXISTS(SELECT 1 FROM journal_items t WHERE t.session_id=o.id AND t.epoch=o.epoch
               AND t.kind='turn' AND t.hidden=0 AND t.turn_completed_at BETWEEN q.submitted_at AND o.latestSubmittedAt)
      ) AS pendingQuickReplyUnanswered
    FROM origin_att o`
  const root = resolveOrcaDataRoot(platform)
  const file = dbPath || (root ? path.join(root, 'agent-session-domain.db') : null)
  if (!file) return { ok: false, rows: [] }
  const rows = await readSqliteRows<TurnReceipt>(file, query)
  return { ok: rows !== null, rows: rows ?? [] }
}

// A closed WAL-mode database may have no shared-memory file. On macOS the
// regular read-only open then fails with SQLITE_CANTOPEN; on Windows
// node:sqlite read-only open would create a stray -shm sidecar unless opened
// with immutable=1. Immutable reads bypass the WAL entirely, so discard the
// result if a writer resumes meanwhile.
export async function readSqliteRows<T>(
  file: string, query: string, attempt: (source: string, sql: string) => Promise<T[] | null> = queryReadonly
): Promise<T[] | null> {
  const hasWal = () => (statSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0) > 0
  const tryImmutable = async (): Promise<T[] | null> => {
    try {
      const before = statSync(file)
      if (!before?.isFile() || hasWal()) return null
      const retry = await attempt(sqliteImmutableUri(file), query)
      const after = statSync(file)
      return !after || hasWal() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size
        ? null : retry
    } catch {
      // If the state of the database or WAL cannot be verified, do not trust a retry.
      return null
    }
  }
  if (
    process.platform === 'win32' &&
    attempt === queryReadonly &&
    existsSync(file) &&
    !existsSync(file + '-shm') &&
    !hasWal()
  ) {
    const cold = await tryImmutable()
    if (cold !== null && !existsSync(file + '-shm')) return cold
  }
  const rows = await attempt(file, query)
  if (rows !== null || !existsSync(file)) return rows
  return tryImmutable()
}

type NodeSqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): { all(): Record<string, unknown>[] }
  close(): void
}

type NodeSqliteModule = {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number }
  ) => NodeSqliteDatabase
}

let nodeSqliteLoader: Promise<NodeSqliteModule | null> | null = null

function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (!nodeSqliteLoader) {
    nodeSqliteLoader = import('node:sqlite')
      .then((mod) =>
        typeof (mod as Partial<NodeSqliteModule>)?.DatabaseSync === 'function'
          ? (mod as unknown as NodeSqliteModule)
          : null
      )
      .catch(() => null)
  }
  return nodeSqliteLoader
}

async function queryReadonlyWithNodeSqlite<T>(file: string, query: string): Promise<T[] | null> {
  const sqlite = await loadNodeSqlite()
  if (!sqlite) return null
  let db: NodeSqliteDatabase | null = null
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 2000 })
    if (!file.includes('immutable=1')) {
      try {
        db.exec('PRAGMA busy_timeout = 2000')
      } catch {
        // Ignore if runtime already applies constructor timeout or rejects PRAGMA in read-only mode.
      }
    }
    const rows = db.prepare(query).all()
    return Array.isArray(rows) ? rows.map((row) => ({ ...row }) as T) : null
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors.
    }
  }
}

function queryReadonlyWithCli<T>(file: string, query: string): Promise<T[] | null> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/sqlite3',
      ['-readonly', '-cmd', '.timeout 2000', '-json', file, query],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null)
        if (!stdout.trim()) return resolve([])
        try {
          const parsed = JSON.parse(stdout)
          resolve(Array.isArray(parsed) ? parsed : null)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

function queryReadonly<T>(file: string, query: string): Promise<T[] | null> {
  if (process.platform === 'darwin') {
    return queryReadonlyWithCli<T>(file, query)
  }
  if (process.platform === 'win32') {
    return queryReadonlyWithNodeSqlite<T>(file, query)
  }
  return Promise.resolve(null)
}

export interface DispatchContext {
  follow_up_of_dispatch_id?: string | null
  origin_ref?: string | null
  id: string
  status: string
  creator_orca_session_id: string | null
  creator_dispatch_id: string | null
  assignee_orca_session_id: string
  completed_at?: string | number | null
  created_at?: string | number | null
}

export interface BotItemLink {
  uid: string
  chat_id: string
  title: string
  number: number
  dispatchId?: string | null
  handoffs: string[]
}

export interface DriverInput {
  id: string
  at: number
  human: number
}

interface DeliveredInput extends DriverInput {
  callback: number
  triggerFromSessionId: string | null
}

export interface ProjectBindings {
  tracked?: ReadonlySet<string>
  drivers?: DriverInput[]
  /** Includes agent replies as well as drivers, newest delivered prompt first. */
  triggers?: DeliveredInput[]
  items?: BotItemLink[]
  dispatches?: DispatchContext[]
  runs: RawRunRow[]
  messages: RawInboxMessage[]
  /** Suppress weaker copies of a worker message in inbox/orchestration, including run aliases. */
  workerThrough?: Map<string, number>
}

interface WorkerDelivery {
  recipient: string
  sender: string | null
  submittedAt: number
  workerMail: number
  messageType?: string
  envelope?: string
}

interface ProjectBindingOptions {
  botItemsDbPath?: string
  domainDbPath?: string
  orchestrationDbPath?: string
  readRowsFn?: typeof readSqliteRows
  platform?: string
}

// Resolve delivered work separately from current turn ownership, using the
// Bot's input at dispatch time and all worker relations in merged turns.
export function createProjectBindingReader(options: ProjectBindingOptions = {}) {
  const platform = options.platform ?? process.platform
  const root = resolveOrcaDataRoot(platform)
  const domain = options.domainDbPath ?? (root ? path.join(root, 'agent-session-domain.db') : null)
  const orchestration = options.orchestrationDbPath ?? (root ? path.join(root, 'orchestration.db') : null)
  // Supplying test paths must never fall through to a third, real database.
  const itemsDb = options.botItemsDbPath ?? (options.domainDbPath || options.orchestrationDbPath
    ? null : (root ? path.join(root, 'bot-items.sqlite') : null))
  const read = options.readRowsFn ?? readSqliteRows
  // Per-reader, in memory only. A successful empty result also replaces the
  // snapshot, so canceled items disappear as soon as the ledger is readable.
  let lastItems: BotItemLink[] | undefined
  return async (sessionIds: readonly string[], botIds: readonly string[] = sessionIds): Promise<ProjectBindings> => {
    const ids = [...new Set(sessionIds.filter(id => uuid.test(id)).map(id => id.toLowerCase()))]
    if (!ids.length || !isSupportedLedgerPlatform(platform) || !domain || !orchestration) {
      return { runs: [], messages: [] }
    }
    // Bound the delivered prompt history and only collect a short excerpt of return mail.
    const bots = botIds.filter(id => uuid.test(id)).map(id => "'" + id.toLowerCase() + "'").join(',')
    const live = ids.map(id => "'" + id + "'").join(',')
    // A peer asking a Bot a follow-up question does not replace its human driver.
    // Keep the immediate wake-up separately so a later request can prove its cause.
    const readDrivers = (withReceipts: boolean) => read<DeliveredInput>(domain, `
      SELECT a.session_id AS id, a.submitted_at AS at,
        CASE WHEN COALESCE(json_extract(a.admission_body_json,'$.origin'),'')!='automation-run'
          AND (json_extract(a.admission_body_json,'$.typedBy.by') IN ('host','user','device')
            ${withReceipts ? "OR r.caller_key='desktop-renderer'" : ''}) THEN 1 ELSE 0 END AS human,
        CASE WHEN COALESCE(json_extract(a.admission_body_json,'$.origin'),'')!='automation-run'
          AND (${IS_DOWNSTREAM_CALLBACK('a', true)} OR (
            json_extract(a.admission_body_json,'$.from.kind')='agent'
            AND json_extract(a.admission_body_json,'$.from.senders[0].relation')='worker'
          )) THEN 1 ELSE 0 END AS callback,
        CASE WHEN json_extract(a.admission_body_json,'$.from.kind')='agent'
          AND COALESCE(json_extract(a.admission_body_json,'$.from.senders[0].relation'),'') NOT IN ('worker','coordinator')
          AND COALESCE(json_extract(a.admission_body_json,'$.from.orchestration.message'),'') NOT IN ('question','worker_done')
          AND substr(COALESCE(json_extract(a.admission_body_json,'$.blocks[0].text'),''),1,320) NOT LIKE '%(question)%'
          THEN lower(json_extract(a.admission_body_json,'$.from.senders[0].party.orcaSessionId')) END AS triggerFromSessionId
      FROM journal_chat_state c
      JOIN journal_delivered_prompts d ON d.session_id=c.session_id AND d.epoch=c.epoch
      JOIN journal_submission_attempts a ON a.session_id=d.session_id AND a.epoch=d.epoch
        AND a.item_id=d.item_id AND a.current=1 AND a.dispatch_state='accepted' AND a.queued=0
      ${withReceipts ? `LEFT JOIN agent_session_command_receipts r ON r.session_id=a.session_id
        AND r.operation_id=COALESCE(CASE WHEN json_valid(a.payload_json)
          THEN json_extract(a.payload_json,'$.queuedMessageId') END, a.message_id)` : ''}
      WHERE c.session_id IN (${bots}) AND json_valid(a.admission_body_json)
        ${withReceipts ? `AND NOT ${IS_SYSTEM_CONTINUATION('r.caller_key')}` : ''}
      ORDER BY a.submitted_at DESC, d.sequence DESC, d.sequence_index DESC, d.ordinal DESC`)
    const readMail = (extra: string) => read<RawInboxMessage>(orchestration, `
      SELECT id, type, from_handle, to_handle, substr(subject,1,240) AS subject, created_at ${extra}
      FROM messages WHERE type IN ('handoff','question','directive','status','answer','merge_ready')
        AND (from_handle LIKE 'orca_session_id:%' OR from_handle LIKE 'chat:orca_session_id:%' OR from_handle LIKE 'run:%')
        AND (to_handle LIKE 'orca_session_id:%' OR to_handle LIKE 'chat:orca_session_id:%' OR to_handle LIKE 'run:%')
      ORDER BY created_at DESC, id DESC LIMIT 2000`)
    const readItems = (description: string) => itemsDb ? read<BotItemLink & { description: string }>(itemsDb, `
      SELECT i.uid, i.chat_id, i.title, i.number, ${description} AS description, l.ref AS dispatchId
      FROM items i LEFT JOIN item_links l ON l.item_uid=i.uid AND l.kind='dispatch'
      WHERE i.status!='canceled' AND (l.ref IS NOT NULL OR instr(${description},'msg_')>0)`) : Promise.resolve([])
    const readDispatches = (extra: string) => read<DispatchContext>(orchestration, `
      SELECT id, status, creator_orca_session_id, creator_dispatch_id, assignee_orca_session_id, completed_at ${extra}
      FROM dispatch_contexts WHERE assignee_orca_session_id IN (${live})`)
    const metadata = ", reply_to, CASE WHEN json_valid(payload) THEN json_extract(payload,'$.dispatchId') END AS dispatch_id"
    const [runs, messages, workerDone, prompts, itemRows, dispatches, deliveries] = await Promise.all([
      read<RawRunRow>(orchestration, `
        SELECT id, coordinator_orca_session_id FROM runs WHERE coordinator_orca_session_id IS NOT NULL`),
      readMail(metadata + ", CASE WHEN type IN ('status','answer','merge_ready') THEN substr(body,1,1200) END AS body")
        .then(async rows => rows ?? await readMail(metadata) ?? await readMail(', reply_to, substr(body,1,1200) AS body')
          ?? await readMail(', reply_to') ?? await readMail('')),
      read<RawInboxMessage>(orchestration, `
        WITH replies AS (
          SELECT m.id, m.type, m.created_at, d.id AS dispatch_id, substr(m.body,1,1200) AS body,
            row_number() OVER (PARTITION BY d.id ORDER BY m.created_at DESC, m.id DESC) AS position
          FROM messages m JOIN dispatch_contexts d
            ON d.id=CASE WHEN json_valid(m.payload) THEN json_extract(m.payload,'$.dispatchId') END
          WHERE m.type='worker_done' AND d.status='completed' AND d.creator_dispatch_id IS NULL
            AND d.assignee_orca_session_id IN (${live})
        ) SELECT id, type, created_at, dispatch_id, body FROM replies WHERE position=1`),
      bots ? readDrivers(true).then(rows => rows ?? readDrivers(false)) : [],
      readItems('i.description'),
      readDispatches(', created_at, follow_up_of_dispatch_id, origin_ref')
        .then(async rows => rows ?? await readDispatches(', created_at, follow_up_of_dispatch_id')
          ?? await readDispatches(', created_at') ?? await readDispatches('')),
      read<WorkerDelivery>(domain, `
        WITH bounds AS MATERIALIZED (
          SELECT s.session_id, s.epoch, COALESCE((
            SELECT p.sequence FROM journal_delivered_prompts p
            WHERE p.session_id=s.session_id AND p.epoch=s.epoch
            ORDER BY p.sequence DESC, p.sequence_index DESC, p.ordinal DESC LIMIT 1 OFFSET 127
          ),0) AS firstSequence
          FROM journal_chat_state s WHERE s.session_id IN (${ids.map(id => "'" + id + "'").join(',')})
        ), recent AS (
          SELECT c.session_id AS recipient, a.submitted_at AS submittedAt,
            a.admission_body_json AS body
          FROM bounds c
          JOIN journal_delivered_prompts d ON d.session_id=c.session_id AND d.epoch=c.epoch AND d.sequence>=c.firstSequence
          JOIN journal_submission_attempts a ON a.session_id=d.session_id AND a.epoch=d.epoch
            AND a.item_id=d.item_id AND a.current=1 AND a.dispatch_state='accepted' AND a.queued=0
          WHERE json_valid(a.admission_body_json)
        ), events AS (
          SELECT *, (
            COALESCE(json_extract(body,'$.from.senders[0].relation'),'') IN ('worker','coordinator')
            OR json_extract(body,'$.from.orchestration.dispatchId') IS NOT NULL
            OR COALESCE(json_extract(body,'$.from.orchestration.mailbox'),'') LIKE 'dispatch:%'
            OR COALESCE(json_extract(body,'$.from.orchestration.message'),'') = 'task'
          ) AS workerMail, (json_extract(body,'$.typedBy.by') IN ('host','user','device')
              OR json_extract(body,'$.origin')='automation-run') AS origin
          FROM recent
        )
        SELECT recipient, submittedAt, workerMail,
          json_extract(body,'$.from.senders[0].party.orcaSessionId') AS sender,
          json_extract(body,'$.from.orchestration.message') AS messageType,
          CASE WHEN NOT workerMail THEN substr(json_extract(body,'$.blocks[0].text'),1,320) END AS envelope
        FROM events WHERE NOT COALESCE(origin,0) AND json_extract(body,'$.from.kind')='agent'
          AND COALESCE(json_extract(body,'$.from.orchestration.mailbox'),'') != 'orca:items'`)
    ])
    const workerThrough = new Map<string, number>()
    if (itemsDb && itemRows !== null) {
      lastItems = itemRows.map(({ description, ...item }) => ({
        ...item, handoffs: description?.match(/(?<![a-z0-9_])msg_[a-f0-9]+(?![a-z0-9_])/gi) ?? []
      }))
    }
    // A schema without descriptions can still verify direct dispatch links,
    // but never use this partial fallback to overwrite a complete snapshot.
    const items = lastItems ?? (await readItems("''"))?.map(({ description, ...item }) => ({
      ...item, handoffs: []
    })) ?? []
    const result: ProjectBindings = {
      runs: runs ?? [], messages: [...(messages ?? []), ...(workerDone ?? [])], workerThrough,
      drivers: prompts?.filter(p => !p.callback) ?? [],
      // Missing item descriptions cannot prove two orders are for the same work.
      triggers: lastItems ? prompts ?? [] : undefined,
      items, dispatches: dispatches ?? []
    }
    for (const d of deliveries ?? []) {
      const recipient = d.recipient.toLowerCase()
      if (!d.sender || !uuid.test(d.sender) || !uuid.test(recipient)) continue
      const type = d.envelope?.match(MAIL_ENVELOPE_RE)?.[1] ?? d.messageType
      if (d.workerMail || type === 'worker_done' || type === 'dispatch') {
        const key = [d.sender.toLowerCase(), recipient].sort().join(':')
        workerThrough.set(key, Math.max(workerThrough.get(key) ?? 0, d.submittedAt))
      }
    }
    return result
  }
}
