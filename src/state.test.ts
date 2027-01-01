import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createReviewStore } from './reviewStore'
import type { JsonValue } from 'orca/worker'
import {
  createProjectBindingReader,
  createTurnOwnerReader,
  isSupportedLedgerPlatform,
  readSqliteRows,
  resolveOrcaDataRoot,
  sqliteImmutableUri,
  verifiedTurnOwner,
  type ProjectBindings,
  type TurnReceipt
} from './turnOwner'
import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import {
  applyWorktreeHierarchy,
  extractSessionIdFromPaneKey,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  parseDelegatedLaunchPrompt,
  parseInterAgentPrompt,
  shouldFallbackToNextClickCandidate,
  shouldRetryClickWithRestoreWindow
} from './orcaCli'
import {
  buildCards,
  compactReply,
  computeReplyVersion,
  computeReviewVersion,
  hashText,
  markCardViewed,
  reviewContent,
  normalizeStore,
  emptyStore,
  markCardDone,
  markCardWorking,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  type PersistedReviewStore
} from './state'

function execSqlite(file: string, sql: string): void {
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/sqlite3', [file, sql])
    return
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

function checkpointWalTruncate(file: string, sql: string): string {
  if (process.platform === 'darwin') {
    return execFileSync('/usr/bin/sqlite3', [file, `${sql}\nPRAGMA wal_checkpoint(TRUNCATE);`], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .at(-1) ?? ''
  }
  const db = new DatabaseSync(file)
  try {
    db.exec(sql)
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined
    return `${row?.busy ?? -1}|${row?.log ?? -1}|${row?.checkpointed ?? -1}`
  } finally {
    db.close()
  }
}

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'pane-1',
    title: '登录鉴权中间件重构',
    lastAssistantMessage: '方案已写完，请审查。',
    updatedAt: 1000,
    turnReviewOwner: 'human',
    ...overrides
  }
}

describe('review state machine', () => {
  test('first run seeds historical idle sessions into done while keeping working and waiting active', () => {
    const res = reconcileSessions(
      emptyStore(),
      [
        session({ id: 'old-done', rawState: 'done', updatedAt: 100 }),
        session({ id: 'active-work', rawState: 'working', updatedAt: 200 }),
        session({ id: 'needs-me', rawState: 'waiting', updatedAt: 300 })
      ],
      { now: 500, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(res.store.bootstrapped, true)
    assert.equal(res.store.records['old-done'].bucket, 'done')
    assert.equal(res.store.records['active-work'].bucket, 'working')
    assert.equal(res.store.records['needs-me'].bucket, 'review')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('working -> done automatically enters persistent review state and stays there across refreshes', () => {
    const sWorking = session({ id: 'task-1', rawState: 'working', updatedAt: 1000, lastAssistantMessage: '' })
    const step1 = reconcileSessions(emptyStore(), [sWorking], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['task-1'].bucket, 'working')

    const sReplied = session({ id: 'task-1', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '已完成初稿' })
    const step2 = reconcileSessions(step1.store, [sReplied], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['task-1'].bucket, 'review')
    assert.equal(step2.newlyInReview.length, 1)

    // Subsequent refreshes never auto-clear review.
    const step3 = reconcileSessions(step2.store, [sReplied], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['task-1'].bucket, 'review')
    assert.equal(step3.newlyInReview.length, 0)
  })

  test('manual done persists until a newer reply arrives or user reopens', () => {
    const s1 = session({ id: 'task-2', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版回复' })
    const seeded = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(seeded.store.records['task-2'].bucket, 'review')

    const doneStore = markCardDone(seeded.store, s1, 3000)
    assert.equal(doneStore.records['task-2'].bucket, 'done')

    // Same reply stays done.
    const stillDone = reconcileSessions(doneStore, [s1], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(stillDone.store.records['task-2'].bucket, 'done')

    // New reply automatically wakes back into review.
    const s2 = session({ id: 'task-2', rawState: 'done', updatedAt: 5000, lastAssistantMessage: '第二版修改已完成' })
    const backToReview = reconcileSessions(stillDone.store, [s2], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToReview.store.records['task-2'].bucket, 'review')
    assert.equal(backToReview.newlyInReview.length, 1)

    // Manual complete then manual reopen.
    const doneAgain = markCardDone(backToReview.store, s2, 6000)
    const reopened = reopenCardToReview(doneAgain, s2, 7000)
    assert.equal(reopened.records['task-2'].bucket, 'review')
  })

  test('sending a reply moves card back to working and next done enters review', () => {
    const s1 = session({ id: 'task-3', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '初稿完成' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)
    assert.equal(workingStore.records['task-3'].bucket, 'working')

    const s2 = session({ id: 'task-3', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '按反馈改好了' })
    const back = reconcileSessions(workingStore, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(back.store.records['task-3'].bucket, 'review')
  })

  test('buildCards filters hidden workspaces and prioritizes needs-decision cards', () => {
    const sessions = [
      session({ id: 'a', workspace: '前端改版', rawState: 'done', updatedAt: 5000 }),
      session({ id: 'b', workspace: '前端改版', rawState: 'blocked', updatedAt: 1000 }),
      session({ id: 'c', workspace: '归档项目', rawState: 'done', updatedAt: 9000 })
    ]
    const rec = reconcileSessions(emptyStore(), sessions, { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards, counts } = buildCards(rec.store, sessions, parseHiddenWorkspaces('归档项目，其他'))
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, 'b')
    assert.equal(cards[0].needsDecision, true)
    assert.equal(counts.review, 2)
  })

  test('quick-reply grace window prevents premature bounce back to review before Orca flips working', () => {
    const s1 = session({ id: 'task-race', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复内容' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    // 500ms later, Orca CLI still shows old `done` reply -> stays `working`!
    const stalePoll = reconcileSessions(workingStore, [s1], { now: 3500, seedExistingDoneOnFirstRun: true })
    assert.equal(stalePoll.store.records['task-race'].bucket, 'working')
    assert.equal(stalePoll.newlyInReview.length, 0)

    // Once new reply arrives even quickly, immediately moves to `review`.
    const s2 = session({ id: 'task-race', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '新回复内容' })
    const freshPoll = reconcileSessions(stalePoll.store, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(freshPoll.store.records['task-race'].bucket, 'review')
    assert.equal(freshPoll.newlyInReview.length, 1)
  })

  test('empty cold-boot list does not poison bootstrapped state', () => {
    const cold = reconcileSessions(emptyStore(), [], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(cold.store.bootstrapped, false)

    const hydrated = reconcileSessions(cold.store, [session({ id: 'old-1', rawState: 'done', updatedAt: 500 })], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(hydrated.store.bootstrapped, true)
    assert.equal(hydrated.store.records['old-1'].bucket, 'done')
    assert.equal(hydrated.newlyInReview.length, 0)
  })

  test('completed session with missing updatedAt (0) does not resurrect into review', () => {
    const s = session({ id: 'no-ts', rawState: 'done', updatedAt: 0, lastAssistantMessage: '稳定回复' })
    const init = reconcileSessions(emptyStore(), [s], { now: 1000, seedExistingDoneOnFirstRun: false })
    const done = markCardDone(init.store, s, 2000)

    const next = reconcileSessions(done, [s], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records['no-ts'].bucket, 'done')
    assert.equal(next.newlyInReview.length, 0)
  })

  test('quick-reply grace expiry restores review quietly without duplicate notification', () => {
    const s1 = session({ id: 'task-exp', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    const afterExpiry = reconcileSessions(workingStore, [s1], { now: 30_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterExpiry.store.records['task-exp'].bucket, 'review')
    assert.equal(afterExpiry.newlyInReview.length, 0)
  })

  test('formatSessionRef normalizes bare and prefixed session ids', () => {
    assert.equal(formatSessionRef('abc-123'), 'orca_session_id:abc-123')
    assert.equal(formatSessionRef('orca_session_id:abc-123'), 'orca_session_id:abc-123')
  })

  test('findChatElementInTree prefers top tab bar sortable and falls back to sidebar outline row without matching panel cards', () => {
    const sampleTree = [
      '69 outline row 完成 · 未读 自动化部署流水线 - 子模块 B 已交卷 model-pro 5m, Text: 自动化部署流水线 - 子模块 B...',
      '257 sortable 未读的代理完成 自动化部署流水线 关闭选项卡 自动化部署流水线',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sampleTree, '自动化部署流水线'), { index: 257, via: 'tab' })

    const sidebarOnlyTree = [
      '69 outline row 完成 自动化部署流水线 - 已交卷',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sidebarOnlyTree, '自动化部署流水线'), { index: 69, via: 'sidebar' })

    const panelCardOnly = '550 text 自动化部署流水线'
    assert.equal(findChatElementInTree(panelCardOnly, '自动化部署流水线'), null)
  })

  test('coordinator with active child workers stays in working during interim progress replies until final synthesis finishes', () => {
    // 1. Coordinator finishes an interim turn while child worker is still running -> stays in working, NOT review!
    const interimCoord = session({
      id: 'coord-1',
      rawState: 'done',
      activeChildCount: 1,
      updatedAt: 2000,
      lastAssistantMessage: '模块 B 已交卷，继续等待模块 A 交卷。'
    })
    const step1 = reconcileSessions(emptyStore(), [interimCoord], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(step1.store.records['coord-1'].bucket, 'working')
    assert.equal(step1.newlyInReview.length, 0)

    // 2. Child just finished (activeChildCount -> 0), before coordinator wakes up -> handoff grace keeps it in working!
    const handoffGap = session({ ...interimCoord, activeChildCount: 0 })
    const step2 = reconcileSessions(step1.store, [handoffGap], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['coord-1'].bucket, 'working')
    assert.equal(step2.newlyInReview.length, 0)

    // 3. Coordinator wakes up (working), then finishes final consolidated summary -> NOW enters review!
    const waking = session({ ...handoffGap, rawState: 'working', updatedAt: 7000 })
    const step3 = reconcileSessions(step2.store, [waking], { now: 7000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['coord-1'].bucket, 'working')

    const finalDone = session({
      ...waking,
      rawState: 'done',
      updatedAt: 9000,
      lastAssistantMessage: '全部模块已完成合并与三方终审，交付汇总如下。'
    })
    const step4 = reconcileSessions(step3.store, [finalDone], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step4.store.records['coord-1'].bucket, 'review')
    assert.equal(step4.newlyInReview.length, 1)
  })

  test('subordinate dispatched worker is suppressed while running and done while blocked subordinate surfaces in review', () => {
    const workerRunning = session({
      id: 'sub-1',
      rawState: 'working',
      hasLiveParent: true,
      turnReviewOwner: 'agent',
      updatedAt: 1000
    })
    const s1 = reconcileSessions(emptyStore(), [workerRunning], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(s1.store.records['sub-1'].suppressed, true)
    assert.equal(buildCards(s1.store, [workerRunning], []).cards.length, 0)

    // Subordinate finishes and hands back to live coordinator -> stays suppressed and NEVER spams user review queue.
    const workerDone = session({
      id: 'sub-1',
      rawState: 'done',
      hasLiveParent: true,
      turnReviewOwner: 'agent',
      updatedAt: 2000,
      lastAssistantMessage: '已交卷'
    })
    const s2 = reconcileSessions(s1.store, [workerDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(s2.store.records['sub-1'].suppressed, true)
    assert.equal(s2.newlyInReview.length, 0)

    // Subordinate hits permission block -> MUST surface in review immediately.
    const workerBlocked = session({
      id: 'sub-1',
      rawState: 'blocked',
      hasLiveParent: true,
      turnReviewOwner: 'agent',
      updatedAt: 3000
    })
    const s3 = reconcileSessions(s2.store, [workerBlocked], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(s3.store.records['sub-1'].bucket, 'review')
    assert.equal(s3.store.records['sub-1'].suppressed, undefined)
    assert.equal(s3.newlyInReview.length, 1)
  })

  test('applyWorktreeHierarchy links orchestrated child workers via parentPaneKey and counts live in-session children', () => {
    const coord = session({ id: 'coord', paneKey: 'pane-coord', rawState: 'done' })
    const child = session({ id: 'child', paneKey: 'pane-child', rawState: 'working' })
    const enriched = applyWorktreeHierarchy(
      [coord, child],
      [
        {
          agents: [
            { orcaSessionId: 'coord', paneKey: 'pane-coord', parentPaneKey: null, state: 'done', children: [] },
            {
              orcaSessionId: 'child',
              paneKey: 'pane-child',
              parentPaneKey: 'pane-coord',
              state: 'working',
              children: [
                { state: 'working', membership: 'live' },
                { state: 'done', membership: 'completed' }
              ]
            }
          ]
        }
      ]
    )
    const eCoord = enriched.find((x) => x.id === 'coord')!
    const eChild = enriched.find((x) => x.id === 'child')!
    assert.equal(eCoord.activeChildCount, 1)
    assert.equal(eCoord.hasLiveParent, false)
    assert.equal(eChild.activeChildCount, 1)
    assert.equal(eChild.hasLiveParent, true)
  })

  test('applyWorktreeHierarchy attaches botName and activityTitle and findChatElementInTree matches bot home tab', () => {
    const botSession = session({ id: 'bot-s1', paneKey: 'pane-bot', workspace: '总控助手', title: '总控助手', rawState: 'done' })
    const enriched = applyWorktreeHierarchy(
      [botSession],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: 'bot-s1',
              paneKey: 'pane-bot',
              state: 'done',
              activity: { title: '日常统筹主聊天' }
            }
          ]
        }
      ]
    )
    assert.equal(enriched[0].botName, '总控助手')
    assert.equal(enriched[0].activityTitle, '日常统筹主聊天')

    const botTabTree = `
      746 sortable 日常统筹主聊天, 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里
    `
    assert.deepEqual(findChatElementInTree(botTabTree, '日常统筹主聊天'), { index: 746, via: 'tab' })
  })

  test('managed projects retain child links; only verified or legacy Bot homes get bot handles', () => {
    const list = applyWorktreeHierarchy([
      session({ id: 'project', paneKey: 'pp', title: '示例助手' }),
      session({ id: 'child', paneKey: 'pc', rawState: 'working', turnReviewOwner: 'agent' }),
      session({ id: 'home', paneKey: 'ph', worktreeId: 'home', repo: '' }),
      session({ id: 'legacy', paneKey: 'pl', worktreeId: 'legacy' }),
      session({ id: 'other', paneKey: 'po', worktreeId: 'other', repo: 'Bots' }),
      session({ id: 'fallback', paneKey: 'pf', worktreeId: 'fallback', repo: 'Bots', workspace: '旧版助手二' })
    ], [
      { repo: '示例项目', bot: '示例助手', agents: [
        { orcaSessionId: 'project', paneKey: 'pp' },
        { orcaSessionId: 'child', paneKey: 'pc', parentPaneKey: 'pp' }
      ] },
      { botHome: true, bot: '示例助手', agents: [{ paneKey: 'ph' }] },
      { repo: 'Bots', displayName: '旧版助手', agents: [{ orcaSessionId: 'legacy' }] },
      { repo: 'Bots', bot: '示例助手', botHome: false, agents: [{ orcaSessionId: 'other' }] }
    ])
    assert.deepEqual(list.map(s => s.botName), [undefined, undefined, '示例助手', '旧版助手', undefined, '旧版助手二'])
    assert.deepEqual(list[0].activeChildIds, ['child'])
    assert.equal(list[1].hasLiveParent, true)
  })

  test('botHomeSessions keeps Bot-managed project worktrees without botName across all link shapes and row orders', () => {
    const cases: [string, { repo?: string | null; bot?: string | null; botHome?: boolean | null; workspaceKind?: string }, string | undefined][] = [
      ['Bot home with flag', { repo: 'Bots', bot: '演示助手', botHome: true, workspaceKind: 'folder-workspace' }, '演示助手'],
      ['Legacy Bot home without flag', { repo: 'Bots', bot: '演示助手' }, '演示助手'],
      ['Legacy Bot home without bot field', { repo: 'Bots' }, '甲区'],
      ['Project git worktree managed by a Bot', { repo: '示例项目', bot: '演示助手', botHome: null, workspaceKind: 'git' }, undefined],
      ['Project folder managed by a Bot', { repo: '示例项目', bot: '演示助手', botHome: null }, undefined],
      ['Bot flag explicitly false', { repo: 'Bots', bot: '演示助手', botHome: false }, undefined],
      ['Ordinary worktree', { repo: '示例项目' }, undefined],
      ['Blank bot in project', { repo: '示例项目', bot: '  ' }, undefined]
    ]
    const links: [string, string, { paneKey?: string; orcaSessionId?: string }][] = [
      ['pane key', 'pane-1', { paneKey: 'pane-1' }],
      ['session id', '', { orcaSessionId: 'sess-1' }],
      ['prefixed session id', '', { orcaSessionId: 'orca_session_id:sess-1' }],
      ['session id with pane absent on row', 'pane-1', { orcaSessionId: 'sess-1' }],
      ['pane learned from row', '', { orcaSessionId: 'sess-1', paneKey: 'pane-1' }],
      ['both', 'pane-1', { orcaSessionId: 'sess-1', paneKey: 'pane-1' }]
    ]
    for (const [name, worktree, expectedBot] of cases) {
      for (const [link, paneKey, agent] of links) {
        const [s] = applyWorktreeHierarchy(
          [session({ paneKey, repo: '' })],
          [{ ...worktree, displayName: '甲区', agents: [{ ...agent, state: 'done' }] }],
          [],
          1000
        )
        assert.equal(s.botName, expectedBot, `${name}, ${link}`)
      }
    }

    // Pane key wins over a stale session-id row in either order, and a Bot chat beside its project worker stays separated.
    const home = {
      repo: 'Bots', bot: '演示助手', botHome: true, displayName: '演示助手',
      agents: [{ orcaSessionId: 'chat-1', paneKey: 'pane-chat', state: 'done' }]
    }
    const project = {
      repo: '示例项目', bot: '演示助手', botHome: null, workspaceKind: 'git', displayName: '甲区',
      agents: [{ orcaSessionId: 'work-1', paneKey: 'pane-work', state: 'done' }]
    }
    const rows = [
      session({ id: 'chat-1', paneKey: 'pane-chat', repo: '' }),
      session({ id: 'work-1', paneKey: 'pane-work', repo: '示例项目' })
    ]
    for (const worktrees of [[home, project], [project, home]]) {
      const out = applyWorktreeHierarchy(rows, worktrees, [], 1000)
      assert.deepEqual(out.map((s) => s.botName), ['演示助手', undefined])
    }
    const stale = { ...project, agents: [{ orcaSessionId: 'chat-1', state: 'done' }] }
    for (const worktrees of [[home, stale], [stale, home]]) {
      assert.equal(applyWorktreeHierarchy([rows[0]], worktrees, [], 1000)[0].botName, '演示助手')
    }
  })

  test('parseInterAgentPrompt extracts sender session id, bot name, and mail type', () => {
    const statusEnv =
      '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 (orca_session_id:11111111-1111-4111-8111-111111111111) (status) ──── Subject: Re: test'
    const p1 = parseInterAgentPrompt(statusEnv)
    assert.equal(p1?.mailType, 'status')
    assert.equal(p1?.fromSessionId, '11111111-1111-4111-8111-111111111111')

    const workerEnv =
      '──── From: STRUCTWORKER_22222222-2222-4222-8222-222222222222 (structworker_22222222-2222-4222-8222-222222222222) (worker_done) ──── Subject: done'
    const p2 = parseInterAgentPrompt(workerEnv)
    assert.equal(p2?.mailType, 'worker_done')
    assert.equal(p2?.fromSessionId, undefined)

    const botEnv = '──── From: 总控助手 (bot:总控助手) (question) ──── Subject: hi'
    const p3 = parseInterAgentPrompt(botEnv)
    assert.equal(p3?.mailType, 'question')
    assert.equal(p3?.fromBotName, '总控助手')

    assert.equal(parseInterAgentPrompt('好的，你执行吧'), null)
  })

  test('bot-delegated chain routes review to the Bot only and keeps Bot working while delegated peers run', () => {
    const botId = '10000001-1111-4111-8111-000000000001'
    const leadId = '10000001-1111-4111-8111-000000000002'
    const siteId = '10000001-1111-4111-8111-000000000003'

    // Step 1: Bot sent question to 架构主控; Bot paused while 架构主控 is actively working on it.
    const step1Sessions = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 1_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'working', turnReviewOwner: 'agent', updatedAt: 1_005_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', prompt: '帮我统筹架构与官网改版' }]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'working',
              stateStartedAt: 1_001_000,
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 统筹架构`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        }
      ]
    )
    const bot1 = step1Sessions.find((s) => s.id === botId)!
    const lead1 = step1Sessions.find((s) => s.id === leadId)!
    assert.equal(bot1.activeChildCount, 1)
    assert.equal(lead1.delegatedReviewerName, '总控助手')

    const r1 = reconcileSessions(emptyStore(), step1Sessions, { now: 1_005_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    // Workspace coordinator woken by a Bot stays visible as its own card in「进行中」while running,
    // while its completion in Step 2 still routes review to the Bot (never polluting「待我审查」).
    assert.equal(lead1.isWorkspaceCoordinator, true)
    assert.equal(r1.store.records[leadId].bucket, 'working')
    assert.equal(r1.store.records[leadId].suppressed, undefined)

    // Step 2: 架构主控 replied status to 总控助手, handed off to 官网主控, then received status back from 官网主控.
    // 总控助手 woke up, synthesized, and finished for human review.
    const step2Sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 1_100_000,
          lastAssistantMessage: '两路跨工作区主控都已核验完成，汇总如下。'
        }),
        session({
          id: leadId,
          paneKey: 'p-lead',
          workspace: '架构设计',
          title: '架构主控',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 1_650_000,
          lastAssistantMessage: '官网主控已经按清单完成合流。'
        }),
        session({
          id: siteId,
          paneKey: 'p-site',
          workspace: '文档站',
          title: '文档站改版盘点',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 1_645_000,
          lastAssistantMessage: '已按发布清单完成合流并回传架构主控。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (status) ──── Re: 统筹`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${siteId.toUpperCase()} (orca_session_id:${siteId}) (status) ──── Re: 文档站`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 文档站`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        },
        {
          id: 'm2',
          type: 'status',
          from_handle: `orca_session_id:${leadId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(1_080_000).toISOString()
        },
        {
          id: 'm3',
          type: 'status',
          from_handle: `orca_session_id:${siteId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_644_000).toISOString()
        }
      ]
    )

    const r2 = reconcileSessions(r1.store, step2Sessions, { now: 1_660_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[botId].bucket, 'review')
    assert.equal(r2.store.records[leadId].bucket, 'done')
    assert.equal(r2.store.records[siteId].bucket, 'done')
  })

  test('resident session switches cleanly from Bot-delegated reply to direct human turn', () => {
    const botId = '20000001-1111-4111-8111-000000000001'
    const feId = '20000001-1111-4111-8111-000000000002'

    // 1. 前端主控 completes a task delegated by 总控助手 and sends status back -> stays in done, NOT review.
    const delegatedDone = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 2_005_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 竞品深拆`
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), delegatedDone, { now: 2_006_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[feId].bucket, 'done')

    // 2. Later, user directly types into 前端主控 -> working -> done MUST enter review!
    const humanWorking = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 2_500_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 2_490_000,
              prompt: '我觉得专门的竞品调研应该单独开一个会话来完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r2 = reconcileSessions(r1.store, humanWorking, { now: 2_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[feId].bucket, 'working')

    const humanDone = humanWorking.map((s) =>
      s.id === feId ? { ...s, rawState: 'done' as const, updatedAt: 2_560_000, lastAssistantMessage: '调研会话拆法已定。' } : s
    )
    const r3 = reconcileSessions(r2.store, humanDone, { now: 2_560_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'review')
    assert.equal(r3.newlyInReview.length, 1)
  })

  test('spawned coordinator replying status stays out of review while top-level human coordinator receiving worker_done enters review', () => {
    const leadId = '30000001-1111-4111-8111-000000000001'
    const workerCoordId = '30000001-1111-4111-8111-000000000002'
    const topCoordId = '30000001-1111-4111-8111-000000000003'

    const sessions = applyWorktreeHierarchy(
      [
        session({ id: leadId, paneKey: 'p-lead', title: '架构主控', rawState: 'done', updatedAt: 3_000_000 }),
        session({ id: workerCoordId, paneKey: 'p-wc', title: '路由模块主控', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 3_084_000 }),
        session({ id: topCoordId, paneKey: 'p-top', title: '自动化部署规划', rawState: 'done', updatedAt: 3_100_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: leadId, paneKey: 'p-lead', state: 'done', prompt: '盘点架构' },
            {
              orcaSessionId: workerCoordId,
              paneKey: 'p-wc',
              state: 'done',
              prompt: '你是路由模块常驻主控，请先读取任务简报...'
            },
            {
              orcaSessionId: topCoordId,
              paneKey: 'p-top',
              state: 'done',
              prompt:
                '──── From: STRUCTWORKER_33333333-3333-4333-8333-333333333333 (structworker_33333333-3333-4333-8333-333333333333) (worker_done) ──── 收口完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-wc',
          type: 'status',
          from_handle: `orca_session_id:${workerCoordId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(3_000_000).toISOString()
        },
        {
          id: 'm-dispatch',
          type: 'answer',
          from_handle: `orca_session_id:${topCoordId}`,
          to_handle: 'dispatch:ctx_sample_answer',
          created_at: new Date(3_050_000).toISOString()
        }
      ]
    )

    const r = reconcileSessions(emptyStore(), sessions, { now: 3_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r.store.records[workerCoordId].bucket, 'done')
    assert.equal(r.store.records[topCoordId].bucket, 'review')

    // Manual reopen on a delegated session must stay in review across refreshes.
    const wcSess = sessions.find((s) => s.id === workerCoordId)!
    const reopened = reopenCardToReview(r.store, wcSess, 3_120_000)
    const afterRefresh = reconcileSessions(reopened, sessions, { now: 3_130_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterRefresh.store.records[workerCoordId].bucket, 'review')
  })

  test('compactReply strips markdown syntax, truncated file URLs, angle-bracket paths, and unclosed code fences cleanly', () => {
    const text = '### 结论\n已写入 [报告](file:///tmp/a.md) `ok`\n```ts\nconst x = 1\n```'
    const compact = compactReply(text, 80)
    assert.ok(compact.includes('结论'))
    assert.ok(compact.includes('报告'))
    assert.ok(!compact.includes('file:///'))

    // Truncated mid-URL markdown link from Orca agent list preview cap
    const truncated =
      '文档站主控已经严格按发布清单 [release-checklist.md](file:///workspace/docs/%E5%8F%91%E5%B8%83%E6%B8%85%E5%8D%95...'
    const cleaned = compactReply(truncated, 140)
    assert.ok(cleaned.includes('release-checklist.md'))
    assert.ok(!cleaned.includes('file:///'))
    assert.ok(!cleaned.includes('%E5%8F%91'))

    // Angle-bracket link + unclosed code fence
    const angle = '详见 [模板快照](</workspace/ops/snapshot.json>) ```json\n{"a":1'
    const cleanedAngle = compactReply(angle, 140)
    assert.ok(cleanedAngle.includes('模板快照'))
    assert.ok(!cleanedAngle.includes('/workspace/ops'))
  })

  test('coordinator/Bot answering subordinate question never inverts hierarchy or swallows final report', () => {
    const botId = '40000001-1111-4111-8111-000000000001'
    const workerId = '40000001-1111-4111-8111-000000000002'

    const sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 5_060_000,
          lastAssistantMessage: '全部交付已汇总完毕。'
        }),
        session({
          id: workerId,
          paneKey: 'p-worker',
          workspace: '规则引擎',
          title: '模块A',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 5_050_000,
          lastAssistantMessage: '已交卷给总控助手。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${workerId.toUpperCase()} (orca_session_id:${workerId}) (status) ──── Re: 派活`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: workerId,
              paneKey: 'p-worker',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 派活`
            }
          ]
        }
      ],
      [
        // 1. Bot delegates to worker
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_000_000).toISOString()
        },
        // 2. Subordinate asks Bot a mid-task clarification question
        {
          id: 'm2',
          type: 'question',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_010_000).toISOString()
        },
        // 3. Bot answers subordinate's clarification
        {
          id: 'm3',
          type: 'answer',
          thread_id: 'm2',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_015_000).toISOString()
        },
        // 4. Worker finishes and reports status back to Bot
        {
          id: 'm4',
          type: 'status',
          thread_id: 'm1',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_049_000).toISOString()
        }
      ],
      5_065_000
    )

    const bot = sessions.find((s) => s.id === botId)!
    assert.equal(bot.lastOutgoingAgentReplyAt, undefined)
    assert.equal(bot.lastIncomingDelegationAt, undefined)

    const res = reconcileSessions(emptyStore(), sessions, { now: 5_065_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[botId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
  })

  test('interleaved mid-turn Bot injection never swallows an unanswered direct human question', () => {
    const botId = '50000001-1111-4111-8111-000000000001'
    const feId = '50000001-1111-4111-8111-000000000002'

    // 1. User directly starts a human turn on 前端主控
    const s1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 6_010_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 6_005_000,
              prompt: '专门的性能评测应该单独开一个会话并跑对照复核'
            }
          ]
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), s1, { now: 6_010_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[feId].pendingHumanTurn, true)

    // 2. Mid-turn, 总控助手 injects a question via `run:run_fe` overwriting `prompt`, and 前端主控 replies status to 总控助手 while also answering user.
    const s2 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_060_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_055_000,
          lastAssistantMessage: '性能对照结果和总控助手的方案都已就绪。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 落地三项方案`
            }
          ]
        }
      ],
      [
        {
          id: 'm-run',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: 'run:run_fe',
          created_at: new Date(6_020_000).toISOString()
        },
        {
          id: 'm-rep',
          type: 'status',
          thread_id: 'm-run',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_054_000).toISOString()
        }
      ],
      6_065_000
    )
    const fe2 = s2.find((x) => x.id === feId)!
    // `run:run_fe` was inferred from thread_id!
    assert.equal(fe2.lastIncomingDelegationAt, 6_020_000)

    const r2 = reconcileSessions(r1.store, s2, { now: 6_065_000, seedExistingDoneOnFirstRun: true })
    // MUST enter review so user's direct question is NOT swallowed!
    assert.equal(r2.store.records[feId].bucket, 'review')

    // 3. After user clicks 确认完成, a subsequent pure Bot-only turn stays cleanly out of review.
    const afterDone = markCardDone(r2.store, fe2, 6_100_000)
    assert.equal(afterDone.records[feId].pendingHumanTurn, false)

    const s3 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_200_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 6_210_000,
          lastAssistantMessage: '纯Bot任务已完成并回传。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 纯Bot巡检`
            }
          ]
        }
      ],
      [
        {
          id: 'm-pure-q',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${feId}`,
          created_at: new Date(6_200_000).toISOString()
        },
        {
          id: 'm-pure-s',
          type: 'status',
          thread_id: 'm-pure-q',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_209_000).toISOString()
        }
      ],
      6_215_000
    )
    const r3 = reconcileSessions(afterDone, s3, { now: 6_215_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'done')
  })

  test('multi-hop delegated chain propagates activeChildCount up to Bot and counts unread outgoing questions', () => {
    const botId = '60000001-1111-4111-8111-000000000001'
    const leadId = '60000001-1111-4111-8111-000000000002'
    const siteId = '60000001-1111-4111-8111-000000000003'

    // 2-hop chain: 总控助手 (done) -> 架构主控 (done) -> 文档站改版 (working)
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 7_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'done', updatedAt: 7_010_000 }),
        session({ id: siteId, paneKey: 'p-site', workspace: '文档站', title: '文档站改版', rawState: 'working', updatedAt: 7_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 架构统筹`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'working',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 改版`
            }
          ]
        }
      ],
      [
        // Plus an unread outgoing question from Bot sent 5s ago (target not yet awake)
        {
          id: 'm-unread',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          read: 0,
          created_at: new Date(7_020_000).toISOString()
        }
      ],
      7_025_000
    )

    const bot = enriched.find((s) => s.id === botId)!
    const lead = enriched.find((s) => s.id === leadId)!
    assert.ok((bot.activeChildCount ?? 0) >= 2)
    assert.equal(lead.activeChildCount, 1)
  })

  test('hasLiveParent respects manual reopen, brand-new empty chats stay out of review, and long ellipsized tab titles still match', () => {
    const sub = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, turnReviewOwner: 'agent', updatedAt: 1000 })
    const emptyNew = session({ id: 'empty-1', rawState: 'done', lastAssistantMessage: '', updatedAt: 1000 })
    const r0 = reconcileSessions({ version: 1, bootstrapped: true, records: {} }, [sub, emptyNew], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r0.store.records['sub-1'].bucket, 'done')
    assert.equal(r0.store.records['empty-1'].bucket, 'done')
    assert.equal(r0.newlyInReview.length, 0)

    // Manual reopen on hasLiveParent subordinate persists across refreshes!
    const reopened = reopenCardToReview(r0.store, sub, 3000)
    const r1 = reconcileSessions(reopened, [sub, emptyNew], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['sub-1'].bucket, 'review')

    // Reopened card sorts to top of review by reviewSinceAt!
    const olderReview = session({ id: 'older-1', rawState: 'done', updatedAt: 2500 })
    const r2 = reconcileSessions(r1.store, [sub, olderReview], { now: 2600, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(r2.store, [sub, olderReview], [])
    assert.equal(cards[0].id, 'sub-1')

    // Ellipsized long title in crowded tab bar still matches!
    const longTitle = '04-构建三维场景渲染管线并多轮自动化视觉自查'
    const ellipsizedTree = `
      312 sortable 完成 04-构建三维场景渲染管线… 关闭选项卡 04-构建三维场景渲染管线…
    `
    assert.deepEqual(findChatElementInTree(ellipsizedTree, longTitle), { index: 312, via: 'tab' })
  })

  test('workers answering run:run_* coordinator mail or launched with task preamble stay out of review even after restart/inbox eviction, and stale sleeping chats or 1ms jitter never resurrect', () => {
    const runWorkerId = '70000001-1111-4111-8111-000000000001'
    const preambleWorkerId = '70000001-1111-4111-8111-000000000002'
    const staleSleepingId = 'old-sleep-1'
    const jitterDoneId = 'jitter-done-1'
    const now = 1_800_000_000_000

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: runWorkerId,
          paneKey: 'p-rw',
          workspace: '前端测试',
          title: '端到端浏览器自动化复验',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: now - 2000,
          lastAssistantMessage: '测试环境已保留，结果已交给主控。'
        }),
        session({
          id: preambleWorkerId,
          paneKey: 'p-pw',
          workspace: '运维脚本',
          title: '隔离验收工具升级任务',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: now - 1000,
          lastAssistantMessage: '任务完成。'
        }),
        session({
          id: staleSleepingId,
          paneKey: 'p-stale',
          workspace: '前端测试',
          title: '昨天睡着的旧对话',
          rawState: 'done',
          updatedAt: now - 24 * 60 * 60 * 1000,
          lastAssistantMessage: '昨天写完的旧回复。'
        }),
        session({
          id: jitterDoneId,
          paneKey: 'p-jit',
          workspace: '前端测试',
          title: '已完成但时间戳抖动1毫秒的对话',
          rawState: 'done',
          updatedAt: now - 3600_000,
          lastAssistantMessage: '早已确认完成。'
        })
      ],
      [
        {
          agents: [
            {
              orcaSessionId: runWorkerId,
              paneKey: 'p-rw',
              parentPaneKey: null,
              state: 'done',
              prompt:
                '──── From: RUN:RUN_SAMPLE01 (run:run_sample01) (status) ──── Subject: Re: Question Root cause of login timeout'
            },
            {
              orcaSessionId: preambleWorkerId,
              paneKey: 'p-pw',
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_sample01 === TASK ==='
            },
            {
              orcaSessionId: staleSleepingId,
              paneKey: 'p-stale',
              parentPaneKey: null,
              state: 'done',
              prompt: '昨天的普通提问'
            },
            {
              orcaSessionId: jitterDoneId,
              paneKey: 'p-jit',
              parentPaneKey: null,
              state: 'done',
              prompt: '之前问的问题'
            }
          ]
        }
      ],
      [] // Empty inbox simulating old messages evicted past window!
    )

    const rw = enriched.find((s) => s.id === runWorkerId)!
    const pw = enriched.find((s) => s.id === preambleWorkerId)!
    assert.equal(rw.promptMailFromRunId, 'run_sample01')
    assert.equal(pw.isDispatchedWorkerPrompt, true)

    // Seed jitterDoneId as already done first, then bump updatedAt by +1ms with identical reply.
    const baseStore = reconcileSessions(
      { version: 1, bootstrapped: true, records: {} },
      [enriched.find((s) => s.id === jitterDoneId)!],
      { now, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(baseStore.records[jitterDoneId].bucket, 'done')

    const jittered = enriched.map((s) => (s.id === jitterDoneId ? { ...s, updatedAt: s.updatedAt + 1 } : s))
    const res = reconcileSessions(baseStore, jittered, { now: now + 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(res.store.records[runWorkerId].bucket, 'done')
    assert.equal(res.store.records[preambleWorkerId].bucket, 'done')
    assert.equal(res.store.records[staleSleepingId].bucket, 'done')
    assert.equal(res.store.records[jitterDoneId].bucket, 'done')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('resolves structworker_ and dispatch: handles across multi-layer sub-coordinators even when worker_done overwrites prompt and paneKey suffix rotates', () => {
    const botId = '80000001-1111-4111-8111-000000000001'
    const subCoordId = '80000001-1111-4111-8111-000000000002'
    const leafWorkerId = '80000001-1111-4111-8111-000000000003'
    const subHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000002'
    const leafHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_sub_latest',
        runId: 'run_parent_01',
        workerState: 'succeeded',
        agentTerminalHandle: subHandle,
        resource: {
          terminalHandle: subHandle,
          endpointIncarnation: `structured:${subCoordId}`,
          originDispatchId: 'ctx_sub_origin',
          ownerDispatchId: 'ctx_sub_latest',
          priorOwnerDispatchIds: ['ctx_sub_origin']
        }
      },
      {
        dispatchId: 'ctx_leaf_01',
        runId: 'run_sub_02',
        workerState: 'running',
        agentTerminalHandle: leafHandle,
        resource: {
          terminalHandle: leafHandle,
          endpointIncarnation: `structured:${leafWorkerId}`,
          ownerDispatchId: 'ctx_leaf_01'
        }
      }
    ]
    const runs = [
      {
        id: 'run_sub_02',
        objective: '子模块回归测试与代码审查',
        coordinator_handle: subHandle
      }
    ]

    // Phase 1: Leaf worker is actively running under sub-coordinator's Run while sub-coordinator & Bot wait (parentPaneKey null!).
    const phase1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: `structured-agent-session-${botId}:new-bot`, workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 10_000_000 }),
        session({ id: subCoordId, paneKey: `structured-agent-session-${subCoordId}:new-sub`, workspace: '后端接口服务', title: '多路集成测试协调者', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 10_010_000 }),
        session({ id: leafWorkerId, paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`, workspace: '后端接口服务', title: '独立代码审查工', rawState: 'working', turnReviewOwner: 'agent', updatedAt: 10_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: `structured-agent-session-${botId}:new-bot`, state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 阶段回执`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'working',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      [
        {
          id: 'msg_handoff',
          type: 'handoff',
          from_handle: `orca_session_id:${botId}`,
          to_handle: subHandle,
          sender_pane_key: null,
          read: 1,
          created_at: new Date(10_005_000).toISOString()
        }
      ],
      10_025_000,
      workers,
      runs
    )

    const bot1 = phase1.find((s) => s.id === botId)!
    const sub1 = phase1.find((s) => s.id === subCoordId)!
    const leaf1 = phase1.find((s) => s.id === leafWorkerId)!
    assert.equal(leaf1.hasLiveParent, true)
    assert.equal(leaf1.isSupervisedWorker, true)
    assert.equal(sub1.activeChildCount, 1)
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(emptyStore(), phase1, { now: 10_025_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[subCoordId].suppressed, true)
    assert.equal(r1.store.records[leafWorkerId].suppressed, true)

    // Phase 2: Leaf sends worker_done to run_sub_02 (overwriting sub-coord prompt);
    // sub-coord replies status to 总控助手 with `sender_pane_key: null` (even with empty `workers` using rotated `sender_pane_key`!).
    const phase2Inbox = [
      {
        id: 'msg_old_worker_done',
        type: 'worker_done',
        from_handle: subHandle,
        to_handle: 'run:run_parent_01',
        sender_pane_key: `structured-agent-session-${subCoordId}:old-conv-suffix-before-restart`,
        read: 1,
        created_at: new Date(9_900_000).toISOString()
      },
      {
        id: 'msg_handoff',
        type: 'handoff',
        from_handle: `orca_session_id:${botId}`,
        to_handle: subHandle,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_005_000).toISOString()
      },
      {
        id: 'msg_leaf_done',
        type: 'worker_done',
        from_handle: leafHandle,
        to_handle: 'run:run_sub_02',
        sender_pane_key: `structured-agent-session-${leafWorkerId}:rotated-leaf-suffix`,
        read: 1,
        created_at: new Date(10_060_000).toISOString()
      },
      {
        id: 'msg_sub_status',
        type: 'status',
        thread_id: 'msg_handoff',
        from_handle: subHandle,
        to_handle: `orca_session_id:${botId}`,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_090_000).toISOString()
      }
    ]

    // Verify it resolves cleanly even when `workers` and `runs` are empty (pure inbox fallback with rotated paneKey suffix)!
    const phase2 = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: `structured-agent-session-${botId}:new-bot`,
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 10_120_000,
          lastAssistantMessage: '多路集成测试已全部收口，验收结论如下。'
        }),
        session({
          id: subCoordId,
          paneKey: `structured-agent-session-${subCoordId}:new-sub`,
          workspace: '后端接口服务',
          title: '多路集成测试协调者',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 10_100_000,
          lastAssistantMessage: '已向总控助手回传完整结果。'
        }),
        session({
          id: leafWorkerId,
          paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
          workspace: '后端接口服务',
          title: '独立代码审查工',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 10_065_000,
          lastAssistantMessage: '终验报告已落盘。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: `structured-agent-session-${botId}:new-bot`,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_SUB (${subHandle}) (status) ──── Re: 集成测试`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 终验完工`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      phase2Inbox,
      10_125_000
    )

    const sub2 = phase2.find((s) => s.id === subCoordId)!
    assert.equal(sub2.lastIncomingDelegationAt, 10_005_000)
    assert.equal(sub2.lastOutgoingAgentReplyAt, 10_090_000)
    assert.equal(sub2.lastOutgoingAgentReplyToIsBot, true)

    // Even if `subCoordId` had previously leaked into `review` in persisted storage, reload cleanly evicts it to `done`!
    const pollutedStore = {
      ...r1.store,
      records: {
        ...r1.store.records,
        [subCoordId]: {
          ...r1.store.records[subCoordId],
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastHumanPromptAt: null,
          pendingHumanTurn: false,
          reviewSinceAt: 10_100_500
        }
      }
    }
    const r2 = reconcileSessions(pollutedStore, phase2, { now: 10_125_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[subCoordId].bucket, 'done')
    assert.equal(r2.store.records[leafWorkerId].bucket, 'done')
    assert.equal(r2.store.records[botId].bucket, 'review')

    // Phase 3: If the user later types a brand-new direct human prompt into the kept-open supervised worker, it MUST enter review!
    const phase3 = phase2.map((s) =>
      s.id === subCoordId
        ? {
            ...s,
            isSupervisedWorker: true,
            rawState: 'working' as const,
            turnReviewOwner: 'human' as const,
            stateStartedAt: 10_500_000,
            updatedAt: 10_500_000,
            prompt: '把第三个接口的超时提示再改清晰一点',
            promptMailType: undefined
          }
        : s
    )
    const r3a = reconcileSessions(r2.store, phase3, { now: 10_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3a.store.records[subCoordId].pendingHumanTurn, true)
    const phase3Done = phase3.map((s) =>
      s.id === subCoordId
        ? { ...s, rawState: 'done' as const, updatedAt: 10_540_000, lastAssistantMessage: '超时提示已更新完成。' }
        : s
    )
    const r3b = reconcileSessions(r3a.store, phase3Done, { now: 10_540_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3b.store.records[subCoordId].bucket, 'review')
  })

  test('dispatch: handle resolution preserves coordinator steering direction without inverting top-level human coordinators', () => {
    const humanCoordId = '90000001-1111-4111-8111-000000000001'
    const workerId = '90000001-1111-4111-8111-000000000002'
    const subLeafId = '90000001-1111-4111-8111-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_worker_01',
        runId: 'run_deck_01',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
          endpointIncarnation: `structured:${workerId}`
        }
      },
      {
        dispatchId: 'ctx_sub_leaf',
        runId: 'run_nested',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          endpointIncarnation: `structured:${subLeafId}`
        }
      }
    ]
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: humanCoordId, paneKey: 'p-hc', title: '演示文稿主控', rawState: 'done', updatedAt: 11_100_000 }),
        session({ id: workerId, paneKey: 'p-w', title: '演示文稿子工', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 11_090_000 }),
        session({ id: subLeafId, paneKey: 'p-leaf', title: '孙子工', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 11_080_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: humanCoordId, paneKey: 'p-hc', state: 'done', prompt: '做完演示文稿汇总给我' },
            { orcaSessionId: workerId, paneKey: 'p-w', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_1' },
            { orcaSessionId: subLeafId, paneKey: 'p-leaf', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_2' }
          ]
        }
      ],
      [
        // Coordinator steers its supervised worker via `status` -> `dispatch:ctx_worker_01` (MUST NOT mark coordinator as reporting upward!)
        {
          id: 'm-steer',
          type: 'status',
          from_handle: `orca_session_id:${humanCoordId}`,
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_050_000).toISOString()
        },
        // Nested sub-leaf reports `worker_done` to worker's `dispatch:ctx_worker_01` (ALWAYS child -> parent!)
        {
          id: 'm-leaf',
          type: 'worker_done',
          from_handle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_079_000).toISOString()
        }
      ],
      11_110_000,
      workers,
      []
    )

    const hc = enriched.find((s) => s.id === humanCoordId)!
    const leaf = enriched.find((s) => s.id === subLeafId)!
    assert.equal(hc.lastOutgoingAgentReplyAt, undefined)
    assert.equal(leaf.lastOutgoingAgentReplyAt, 11_079_000)

    const res = reconcileSessions(emptyStore(), enriched, { now: 11_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[humanCoordId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
    assert.equal(res.store.records[subLeafId].bucket, 'done')
  })

  test('agent launch delegated session clears stale pendingHumanTurn, routes completion to Bot, and still catches subsequent direct human follow-ups', () => {
    const botId = 'a0000001-1111-4111-8111-000000000001'
    const swarmId = 'a0000001-1111-4111-8111-000000000002'
    const plainLaunchId = 'a0000001-1111-4111-8111-000000000003'

    const fullSwarmPrompt = [
      '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。',
      '三、最终交付与回报总控助手',
      '"$ORCA_CLI_COMMAND" orchestration send --to orca_session_id:a0000001-1111-4111-8111-000000000001 --type status --subject "Swarm完工" --body "ok" --json'
    ].join('\n')
    const parsedLaunch = parseDelegatedLaunchPrompt(fullSwarmPrompt)
    assert.deepEqual(parsedLaunch, { targetHandle: `orca_session_id:${botId}` })
    assert.equal(parseDelegatedLaunchPrompt('用户亲自随便问一个问题，没有命令'), null)

    const shortPromptPrefix = '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。'

    // Step 0: Simulate legacy storage where Swarm was already misclassified as `pendingHumanTurn: true`.
    const legacyStore = reconcileSessions(
      emptyStore(),
      [
        session({
          id: swarmId,
          paneKey: 'p-swarm',
          workspace: '后端接口服务',
          title: '多路并行构建与对照测试',
          rawState: 'working',
          stateStartedAt: 12_000_000,
          updatedAt: 12_010_000,
          prompt: shortPromptPrefix
        })
      ],
      { now: 12_010_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(legacyStore.records[swarmId].pendingHumanTurn, true)
    assert.equal(legacyStore.records[swarmId].lastHumanPromptAt, 12_000_000)

    // Step 1: With launch delegation map populated, reload cleans up stale `pendingHumanTurn` while Swarm is still running
    // AND links active child onto 总控助手 while 总控助手 is on the same turn!
    const launchMap = new Map([[swarmId, parsedLaunch!]])
    const step1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_000_500 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_050_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 11_990_000, prompt: '启动第二阶段' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_050_000,
      [],
      [],
      launchMap
    )
    const bot1 = step1.find((s) => s.id === botId)!
    const swarm1 = step1.find((s) => s.id === swarmId)!
    assert.equal(swarm1.isAgentLaunchedDelegation, true)
    assert.equal(swarm1.delegatedReviewerName, '总控助手')
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(legacyStore, step1, { now: 12_050_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[swarmId].pendingHumanTurn, false)
    assert.equal(r1.store.records[swarmId].lastHumanPromptAt, null)
    assert.ok(r1.store.records[swarmId].agentDelegatedPromptHash)

    // Step 1b: Once the user starts a brand-new direct human turn on 总控助手 later, earlier background Swarm does NOT deadlock 总控助手!
    const step1b = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', turnSubmittedAt: 12_250_000, updatedAt: 12_300_000 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', turnReviewOwner: 'agent', turnSubmittedAt: 12_000_000, updatedAt: 12_300_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 12_250_000, prompt: '排查审查看板问题' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_300_000,
      [],
      [],
      launchMap
    )
    assert.equal(step1b.find((s) => s.id === botId)!.activeChildCount, 0)

    // Step 2: Even an `agent launch` session whose prompt had NO detectable callback text (so `pendingHumanTurn = true`)
    // is cleanly routed to `done` once it sends `status` to 总控助手 with NO mid-turn interleaved delegation!
    const plainWorking = reconcileSessions(
      r1.store,
      [
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'working',
          stateStartedAt: 12_100_000,
          updatedAt: 12_100_000,
          prompt: '帮我跑完这个实验并写报告'
        })
      ],
      { now: 12_100_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(plainWorking.records[plainLaunchId].pendingHumanTurn, true)

    const plainReported = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_420_000 }),
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'done',
          turnReviewOwner: 'agent',
          updatedAt: 12_410_000,
          lastAssistantMessage: '实验报告已回传总控助手。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        { agents: [{ orcaSessionId: plainLaunchId, paneKey: 'p-plain', state: 'done', prompt: '帮我跑完这个实验并写报告' }] }
      ],
      [
        {
          id: 'm-plain-status',
          type: 'status',
          from_handle: `orca_session_id:${plainLaunchId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(12_405_000).toISOString()
        }
      ],
      12_420_000
    )
    const r2 = reconcileSessions(plainWorking, plainReported, { now: 12_420_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[plainLaunchId].bucket, 'done')

    // Step 3: Later, the user directly types a follow-up question into `plainLaunchId` (no new status sent) -> MUST enter review!
    const humanFollowUp = plainReported.map((s) =>
      s.id === plainLaunchId
        ? {
            ...s,
            rawState: 'done' as const,
            turnReviewOwner: 'human' as const,
            updatedAt: 12_600_000,
            prompt: '把实验里的第三组数据单独列给我看',
            lastAssistantMessage: '第三组数据如下。'
          }
        : s
    )
    const r3 = reconcileSessions(r2.store, humanFollowUp, { now: 12_600_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[plainLaunchId].bucket, 'review')
  })

  test('extractSessionIdFromPaneKey, ellipsis click retry detector, and narrow tab / bare sidebar matching work reliably', () => {
    assert.equal(
      extractSessionIdFromPaneKey('structured-agent-session-80000001-1111-4111-8111-000000000002:old-conv-suffix'),
      '80000001-1111-4111-8111-000000000002'
    )
    assert.equal(
      shouldRetryClickWithRestoreWindow(
        "this button's title ends in an ellipsis, so it most likely opens a dialog or sheet that brings the app to the front; nothing was sent. Ask the user before retrying with --restore-window."
      ),
      true
    )
    assert.equal(shouldRetryClickWithRestoreWindow('element not found'), false)
    assert.equal(shouldFallbackToNextClickCandidate('element 441 has no clickable frame; no click was sent'), true)
    assert.equal(shouldFallbackToNextClickCandidate('permission denied'), false)

    // Priority-ordered multi-candidate matching skips offscreen sidebar rows when a tab candidate exists (or vice versa)
    const multiTree = [
      '441 outline row 工作中 多路并行构建与对照测试 - 正在运行',
      '204 sortable 完成 多路并行构建与对照测试 关闭选项卡 多路并行构建与对照测试'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(multiTree, '多路并行构建与对照测试'), [
      { index: 204, via: 'tab' },
      { index: 441, via: 'sidebar' }
    ])

    // Narrow 8-char ellipsized tab match
    const narrowTabTree = '204 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…'
    assert.deepEqual(findChatElementInTree(narrowTabTree, '多路并行构建与对照测试'), { index: 204, via: 'tab' })

    // Bare sidebar outline row without ` - <preview>` suffix (e.g. brand-new chat with empty reply)
    const bareSidebarTree = '88 outline row 工作中 审查看板插件主控 model-pro 1m'
    assert.deepEqual(findChatElementInTree(bareSidebarTree, '审查看板插件主控'), { index: 88, via: 'sidebar' })

    // Parsed structworker_ and dispatch: handles from mail envelopes
    const swParsed = parseInterAgentPrompt(
      '──── From: STRUCTWORKER_SAMPLE (structworker_80000001-aaaa-4aaa-8aaa-000000000003) (worker_done) ──── ok'
    )
    assert.equal(swParsed?.fromStructWorkerHandle, 'structworker_80000001-aaaa-4aaa-8aaa-000000000003')
    const dispParsed = parseInterAgentPrompt('──── From: DISPATCH (dispatch:ctx_sub_latest) (handoff) ──── hi')
    assert.equal(dispParsed?.fromDispatchHandle, 'dispatch:ctx_sub_latest')
  })
})

describe('retained dispatch evidence', () => {
  const parent = session({ id: 'aaaa', paneKey: 'p' })
  const worker = session({ id: 'bbbb', paneKey: 'w', rawState: 'working' })
  const dispatch = {
    dispatchId: 'ctx_done', taskId: 'task_old', workerState: 'succeeded', dispatchStatus: 'completed',
    resource: { ownerDispatchId: 'ctx_done', endpointIncarnation: 'structured:bbbb' }
  }
  const ps = {
    orcaSessionId: worker.id, paneKey: 'w', parentPaneKey: 'p', mainAgent: { state: 'done' },
    prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_old',
    children: [{ kind: 'command', membership: 'live', state: 'working' }]
  }

  test('settled command monitor releases the parent for synthesis; unchanged draft stays working with handoffStalled until new reply arrives', () => {
    const before = applyWorktreeHierarchy([parent, { ...worker, turnReviewOwner: 'agent' }], [{ agents: [ps] }], [], 1000, [])
    const after = applyWorktreeHierarchy([parent, { ...worker, turnReviewOwner: 'agent' }], [{ agents: [ps] }], [], 1001, [dispatch])
    assert.equal(before[0].activeChildCount, 1)
    assert.equal(after[0].activeChildCount, 0)
    assert.equal(after[1].rawState, 'done')
    assert.equal(after[1].activeChildCount, 0)
    const opts = { now: 1000, seedExistingDoneOnFirstRun: false }
    const start = reconcileSessions(emptyStore(), before, opts)
    const grace = reconcileSessions(start.store, after, { ...opts, now: 2000 })
    const stalled = reconcileSessions(grace.store, after, { ...opts, now: 50000 })
    assert.equal(grace.store.records[parent.id].bucket, 'working')
    assert.equal(grace.store.records[parent.id].handoffStalled, undefined)
    // Unchanged stage draft NEVER promotes into normal review past 45s -> stays working with handoffStalled!
    assert.equal(stalled.store.records[parent.id].bucket, 'working')
    assert.equal(stalled.store.records[parent.id].handoffStalled, true)
    assert.equal(stalled.store.records[worker.id].suppressed, true)
    // Once coordinator emits its actual final synthesis reply -> enters review immediately!
    const finalSynthesized = [
      { ...after[0], lastAssistantMessage: '子任务全部收尾，最终汇总结论如下。', updatedAt: 52000 },
      after[1]
    ]
    const review = reconcileSessions(stalled.store, finalSynthesized, { ...opts, now: 52000 })
    assert.equal(review.store.records[parent.id].bucket, 'review')

    const sub = { ...ps, children: [...ps.children, { kind: 'agent', state: 'working', membership: 'live' }] }
    assert.equal(applyWorktreeHierarchy([parent, worker], [{ agents: [sub] }], [], 1000, [dispatch])[0].activeChildCount, 1)
    for (const rawState of ['waiting', 'blocked'] as const) {
      const rows = applyWorktreeHierarchy([parent, { ...worker, rawState, turnReviewOwner: 'agent' }], [{ agents: [ps] }], [], 1000, [dispatch])
      assert.equal(rows[0].activeChildCount, 1)
      assert.equal(reconcileSessions(emptyStore(), rows, opts).store.records[worker.id].bucket, 'review')
    }
  })

  test('historical settlement cannot suppress a running main agent or redispatch, while a later independent human turn releases old parent', () => {
    for (const observed of [
      { ...ps, mainAgent: { state: 'working' } },
      { ...ps, prompt: ps.prompt.replace('task_old', 'task_new') }
    ]) {
      assert.equal(applyWorktreeHierarchy([parent, { ...worker, turnReviewOwner: 'agent' }], [{ agents: [observed] }], [], 1000, [dispatch])[0].activeChildCount, 1)
    }
    // Retained settled worker receiving a brand-new independent human prompt MUST NOT hang back on the old coordinator!
    const humanTakeover = applyWorktreeHierarchy(
      [parent, { ...worker, turnReviewOwner: 'human' }],
      [{ agents: [{ ...ps, prompt: '请检查新任务' }] }],
      [],
      1000,
      [dispatch]
    )
    assert.equal(humanTakeover[0].activeChildCount, 0)
    assert.equal(humanTakeover[1].hasLiveParent, false)

    const old = { ...dispatch, resource: { ...dispatch.resource, ownerDispatchId: 'ctx_new' } }
    assert.equal(applyWorktreeHierarchy([parent, { ...worker, turnReviewOwner: 'agent' }], [{ agents: [ps] }], [], 1000, [old])[0].activeChildCount, 1)
  })

  test('unread mail counts each target once and only matching completed dispatch is cleared', () => {
    const request = { id: 'm', type: 'dispatch', from_handle: 'orca_session_id:aaaa', to_handle: 'dispatch:ctx_done',
      read: 0, created_at: new Date(500).toISOString() }
    const done = { type: 'worker_done', payload: { dispatchId: 'ctx_done' }, created_at: new Date(700).toISOString() }
    const count = (inbox: typeof request[] | (typeof request | typeof done)[], settled = true) =>
      applyWorktreeHierarchy([parent, worker], [{ agents: [ps] }], inbox, 1000,
        [settled ? dispatch : { ...dispatch, workerState: 'running' }])[0].activeChildCount
    assert.equal(count([request, done]), 0)
    assert.equal(count([request, { ...done, payload: { dispatchId: 'ctx_other' } }]), 1)
    assert.equal(count([done, { ...request, created_at: new Date(900).toISOString() }]), 1)
    assert.equal(count([request, { ...request, id: 'm2' }], false), 1)
  })

  test('missing list preview can recover only a matching done snapshot from worktree ps', () => {
    const row = { ...parent, lastAssistantMessage: '' }
    const evidence = { orcaSessionId: parent.id, paneKey: parent.paneKey, state: 'done', updatedAt: row.updatedAt, lastAssistantMessage: '请审批' }
    const read = (agent: typeof evidence) => applyWorktreeHierarchy([row], [{ agents: [agent] }])[0].lastAssistantMessage
    assert.equal(read(evidence), '请审批')
    assert.equal(read({ ...evidence, updatedAt: row.updatedAt - 1 }), '')
    assert.equal(read({ ...evidence, state: 'working' }), '')
    assert.equal(read({ ...evidence, lastAssistantMessage: '' }), '')
  })
})

describe('ownership of the current delivered input', () => {
  const receipt = {
    id: 'session',
    prompt: '协调工作区交办这项工作',
    typed: 0,
    automation: 0,
    mixedHuman: 0,
    fromAgent: 0,
    prevNonAgentWasHuman: 0
  }
  const done = session({ id: receipt.id, prompt: receipt.prompt })
  const opts = { now: 20000, seedExistingDoneOnFirstRun: false }

  test('corrects an existing review with verified upstream ownership without clearing a manual reopen', () => {
    const old = reconcileSessions(emptyStore(), [done], opts).store
    assert.equal(old.records[done.id].bucket, 'review')
    const owned = { ...done, turnReviewOwner: verifiedTurnOwner(done, receipt) }
    assert.equal(owned.turnReviewOwner, 'agent')
    const evicted = reconcileSessions(old, [owned], opts).store
    assert.equal(evicted.records[done.id].bucket, 'done')
    assert.equal(evicted.records[done.id].suppressed, true)
    // Agent-owned sub-session stays out of BOTH review and user's working queue while running,
    // while blocked/waiting and manual reopen STILL surface immediately in review.
    assert.equal(reconcileSessions(evicted, [{ ...owned, rawState: 'working' }], opts).store.records[done.id].suppressed, true)
    assert.equal(reconcileSessions(evicted, [{ ...owned, activeChildCount: 1 }], opts).store.records[done.id].suppressed, true)
    const manual = reopenCardToReview(evicted, done, 21000)
    assert.equal(reconcileSessions(manual, [owned], opts).store.records[done.id].bucket, 'review')
    assert.equal(reconcileSessions(evicted, [{ ...owned, rawState: 'blocked' }], opts).store.records[done.id].bucket, 'review')
    // Human-owned coordinator waiting on active children stays in working.
    const humanCoord = { ...done, turnReviewOwner: 'human' as const, activeChildCount: 1 }
    assert.equal(reconcileSessions(evicted, [humanCoord], opts).store.records[done.id].bucket, 'working')
  })

  test('strict human whitelist fails closed for any non-human caller while returning top_level_briefing and unverified explicitly', () => {
    const plain = { ...done, prompt: '请复核切换正式的上线步骤（最后一轮），结论追加到验收报告末尾' }
    const row = { ...receipt, prompt: plain.prompt }
    // Any non-human caller (agent-send, runtime, unknown future caller) fails closed to agent.
    assert.equal(verifiedTurnOwner(plain, row), 'agent')
    // Empty ps.prompt on a working sub-session still matches and fails closed to agent.
    assert.equal(verifiedTurnOwner({ ...plain, prompt: '', rawState: 'working' }, row), 'agent')
    // Ellipsized ps.prompt still matches full receipt prompt.
    assert.equal(verifiedTurnOwner({ ...plain, prompt: '请复核切换正式的上线步骤（最后一轮）…' }, row), 'agent')
    // Top-level scheduled automation returns top_level_briefing; mismatched id/prompt returns unverified.
    assert.equal(verifiedTurnOwner(plain, { ...row, automation: 1 }), 'top_level_briefing')
    assert.equal(verifiedTurnOwner(plain, receipt), 'unverified')
    assert.equal(verifiedTurnOwner(plain, { ...row, id: 'other' }), 'unverified')
  })

  test('review board quick reply stays human-owned and unconfirmed human review survives a later background agent task', () => {
    const initial = reconcileSessions(emptyStore(), [done], opts).store
    const replied = markCardWorking(initial, done, 21_000, '先按方案一改，顺便补全单测', 'op-qr-1')

    // Poll inside grace window before Orca updates prompt: stale pre-send snapshot stays in working.
    const inGrace = reconcileSessions(replied, [{ ...done, turnReviewOwner: 'agent' }], { ...opts, now: 22_000 })
    assert.equal(inGrace.store.records[done.id].bucket, 'working')

    // While actively running the quick reply (`rawState: 'working'`), matched by operationId -> visible in working.
    const runningQuickReply = reconcileSessions(
      inGrace.store,
      [{ ...done, rawState: 'working', prompt: '先按方案一改，顺便补全单测', turnReviewOwner: 'agent', turnOperationId: 'op-qr-1' }],
      { ...opts, now: 25_000 }
    )
    assert.equal(runningQuickReply.store.records[done.id].bucket, 'working')

    // Turn finishes with the quick-reply operationId: MUST enter review.
    const finished = {
      ...done,
      prompt: '先按方案一改，顺便补全单测',
      lastAssistantMessage: '方案一和单测都补好了。',
      updatedAt: 30_000,
      turnReviewOwner: 'agent' as const,
      turnOperationId: 'op-qr-1',
      turnDeliveryId: 'del-qr-1'
    }
    const afterReply = reconcileSessions(runningQuickReply.store, [finished], { ...opts, now: 31_000 })
    assert.equal(afterReply.store.records[done.id].bucket, 'review')

    // Subsequent refresh keeps it in review.
    const stillReview = reconcileSessions(afterReply.store, [finished], { ...opts, now: 50_000 })
    assert.equal(stillReview.store.records[done.id].bucket, 'review')

    // A later background agent delegation MUST NOT erase the user's unconfirmed human review!
    const laterAgentDeleg = {
      ...finished,
      prompt: '原主控退回原表述，请复核并回报',
      lastAssistantMessage: '后台委托已复核完成。',
      updatedAt: 70_000,
      turnReviewOwner: 'agent' as const,
      turnOperationId: 'op-other-agent',
      turnDeliveryId: 'del-agent-2'
    }
    const afterLaterAgent = reconcileSessions(stillReview.store, [laterAgentDeleg], { ...opts, now: 71_000 })
    assert.equal(afterLaterAgent.store.records[done.id].bucket, 'review')
    const preservedCard = buildCards(afterLaterAgent.store, [laterAgentDeleg], []).cards[0]
    assert.equal(preservedCard.replyPreview, '方案一和单测都补好了。')

    // Once user confirms done, a subsequent background agent task stays cleanly suppressed.
    const confirmed = markCardDone(afterLaterAgent.store, laterAgentDeleg, 72_000)
    const afterConfirmAgent = reconcileSessions(
      confirmed,
      [{ ...laterAgentDeleg, prompt: '又一个后台任务', lastAssistantMessage: '后台已完成', updatedAt: 80_000, turnDeliveryId: 'del-agent-3' }],
      { ...opts, now: 81_000 }
    )
    assert.equal(afterConfirmAgent.store.records[done.id].suppressed, true)
  })

  test('desktop follow-ups and unresolved human turns win even in an agent-created session', () => {
    for (const evidence of [{ typed: 1 }, { mixedHuman: 1 }]) {
      const turn = { ...done, isSupervisedWorker: true, turnReviewOwner: verifiedTurnOwner(done, { ...receipt, ...evidence }) }
      assert.equal(turn.turnReviewOwner, 'human')
      assert.equal(reconcileSessions(emptyStore(), [turn], opts).store.records[done.id].bucket, 'review')
    }
  })

  test('upstream handoff vs downstream callback uses preceding real initiator whitelist', () => {
    const mail = { ...receipt, prompt: 'mail', fromAgent: 1 }
    // Upstream handoff is always agent-owned even if an earlier turn was human.
    assert.equal(verifiedTurnOwner({ ...done, prompt: 'mail', promptMailType: 'handoff' }, { ...mail, prevNonAgentWasHuman: 1 }), 'agent')
    // Downstream worker_done on a human-initiated coordinator stays human-owned.
    assert.equal(verifiedTurnOwner({ ...done, prompt: 'mail', promptMailType: 'worker_done' }, { ...mail, prevNonAgentWasHuman: 1 }), 'human')
    // Downstream worker_done on a middle-layer agent sub-coordinator (prevNonAgentWasHuman = 0) fails closed to agent!
    assert.equal(verifiedTurnOwner({ ...done, prompt: 'mail', promptMailType: 'worker_done' }, { ...mail, prevNonAgentWasHuman: 0 }), 'agent')
    // Top-level Bot receiving downstream status stays visible as top_level_briefing.
    assert.equal(verifiedTurnOwner({ ...done, botName: '总控Bot', prompt: 'mail', promptMailType: 'status' }, { ...mail, prevNonAgentWasHuman: 0 }), 'top_level_briefing')
  })

  test('system continuations (usage-limit / restart) inherit ownership from the preceding real prompt', () => {
    const resumeText = 'Continue where you left off. Retry with the same models you were using, including for subagents.'
    const resumed = { ...done, prompt: resumeText }

    // Agent-owned sub-session resumed after usage-limit -> stays agent-owned (done).
    assert.equal(verifiedTurnOwner(resumed, { ...receipt, prompt: resumeText, continued: 1 }), 'agent')
    // Handoff mail overwritten by usage-limit retry still detects original delegation envelope via effectivePrompt.
    assert.equal(
      verifiedTurnOwner(resumed, {
        ...receipt,
        prompt: resumeText,
        continued: 1,
        effectivePrompt: '──── From: ORCA_SESSION_ID:BOT-1 (handoff) ──── 请处理任务',
        fromAgent: 1,
        prevNonAgentWasHuman: 1
      }),
      'agent'
    )
    // Human-typed turn resumed after Orca restart or usage-limit -> stays human-owned (review).
    assert.equal(verifiedTurnOwner(resumed, { ...receipt, prompt: resumeText, continued: 1, typed: 1 }), 'human')
    // Review Board quick reply resumed after usage-limit -> stays human-owned via effectivePrompt.
    const initial = reconcileSessions(emptyStore(), [done], opts).store
    const replied = markCardWorking(initial, done, 21_000, '先按方案一改，顺便补全单测')
    const afterResume = reconcileSessions(
      replied,
      [
        {
          ...resumed,
          effectivePrompt: '先按方案一改，顺便补全单测',
          lastAssistantMessage: '方案一和单测已完成。',
          updatedAt: 35_000,
          turnReviewOwner: 'agent'
        }
      ],
      { ...opts, now: 36_000 }
    )
    assert.equal(afterResume.store.records[done.id].bucket, 'review')
  })
})

describe('round-1 adversarial review guards (B-01..B-03, M-01..M-13, C-01)', () => {
  const baseUuid = '90000001-1111-4111-8111-000000000001'
  const opts = { now: 100_000, seedExistingDoneOnFirstRun: false }

  test('B-01: unverified turns fail closed across working/done, non-macOS, missing rows, and terminal while notifying once on recovery', async () => {
    // Cold start with unverified working + done + terminal sessions -> ZERO cards admitted into working/review/done.
    const unvWorking = session({ id: 'u-work', rawState: 'working', turnReviewOwner: 'unverified', updatedAt: 99_000 })
    const unvDone = session({ id: 'u-done', rawState: 'done', turnReviewOwner: 'unverified', lastAssistantMessage: '未核实回复', updatedAt: 99_000 })
    const unvTerm = session({ id: 'u-term', kind: 'terminal', rawState: 'working', turnReviewOwner: undefined, updatedAt: 99_000 })
    const unvBlocked = session({ id: 'u-block', rawState: 'blocked', turnReviewOwner: 'unverified', updatedAt: 99_000 })

    const r1 = reconcileSessions(emptyStore(), [unvWorking, unvDone, unvTerm, unvBlocked], {
      now: 100_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r1.store.records['u-work'].suppressed, true)
    assert.equal(r1.store.records['u-done'].suppressed, true)
    assert.equal(r1.store.records['u-term'].suppressed, true)
    assert.equal(r1.store.records['u-block'].bucket, 'review')
    const built1 = buildCards(r1.store, [unvWorking, unvDone, unvTerm, unvBlocked], [])
    assert.equal(built1.counts.working, 0)
    assert.equal(built1.counts.done, 0)
    assert.equal(built1.counts.review, 1)

    // Existing verified human review stays intact if ledger briefly returns unverified.
    const humanDone = session({ id: baseUuid, rawState: 'done', turnReviewOwner: 'human', lastAssistantMessage: '真人回复', updatedAt: 99_500 })
    const rHuman = reconcileSessions(r1.store, [humanDone], { now: 100_000, seedExistingDoneOnFirstRun: true })
    assert.equal(rHuman.store.records[baseUuid].bucket, 'review')
    const rBriefUnv = reconcileSessions(rHuman.store, [{ ...humanDone, turnReviewOwner: 'unverified' }], {
      now: 101_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(rBriefUnv.store.records[baseUuid].bucket, 'review')

    // When u-done recovers as verified human on the next poll -> enters review and notifies ONCE (not twice on subsequent poll).
    const recovered = { ...unvDone, turnReviewOwner: 'human' as const }
    const rRec1 = reconcileSessions(r1.store, [recovered], { now: 102_000, seedExistingDoneOnFirstRun: true })
    assert.equal(rRec1.store.records['u-done'].bucket, 'review')
    assert.equal(rRec1.newlyInReview.length, 1)
    const rRec2 = reconcileSessions(rRec1.store, [recovered], { now: 103_000, seedExistingDoneOnFirstRun: true })
    assert.equal(rRec2.newlyInReview.length, 0)

    // Non-macOS reader explicitly marks all sessions unverified (fail-closed).
    const linuxReader = createTurnOwnerReader({ platform: 'linux' })
    const linuxOut = await linuxReader([humanDone])
    assert.equal(linuxOut[0].turnReviewOwner, 'unverified')
  })

  test('B-02 + M10: createTurnOwnerReader binds cache to exact turn snapshot and never reuses stale owner across turn change on SQLite error or empty row', async () => {
    let now = 1_000_000
    let mode: 'ok_agent' | 'err' | 'empty' | 'ok_human' | 'ok_agent_turn2' = 'ok_agent'
    let calls = 0

    const agentTurn1 = session({
      id: baseUuid,
      rawState: 'done',
      prompt: '第一轮代理任务',
      lastAssistantMessage: '代理已完成第一轮',
      updatedAt: 999_000,
      turnReviewOwner: undefined
    })
    const humanTurn2 = session({
      id: baseUuid,
      rawState: 'done',
      prompt: '第二轮真人直接提问',
      lastAssistantMessage: '已按真人提问回答',
      updatedAt: 1_005_000,
      turnReviewOwner: undefined
    })

    const reader = createTurnOwnerReader({
      platform: 'darwin',
      nowFn: () => now,
      unverifiedRetryMs: 2_000,
      readReceiptsFn: async () => {
        calls += 1
        if (mode === 'err') return { ok: false, rows: [] }
        if (mode === 'empty') return { ok: true, rows: [] }
        if (mode === 'ok_agent') {
          return {
            ok: true,
            rows: [{ id: baseUuid, prompt: agentTurn1.prompt!, latestItem: 'it-1', effItem: 'it-1', typed: 0, automation: 0, mixedHuman: 0, fromAgent: 0 }]
          }
        }
        if (mode === 'ok_human') {
          return {
            ok: true,
            rows: [{ id: baseUuid, prompt: humanTurn2.prompt!, latestItem: 'it-2', effItem: 'it-2', typed: 1, automation: 0, mixedHuman: 0, fromAgent: 0 }]
          }
        }
        return {
          ok: true,
          rows: [{ id: baseUuid, prompt: '第三轮新派单任务', latestItem: 'it-3', effItem: 'it-3', typed: 0, automation: 0, mixedHuman: 0, fromAgent: 1, senderRelation: 'coordinator' }]
        }
      }
    })

    // Direction 1: Frame 1 verified agent -> same-turn SQLite error keeps cached agent!
    const f1 = await reader([agentTurn1])
    assert.equal(f1[0].turnReviewOwner, 'agent')
    mode = 'err'
    now += 70_000
    const f1ErrSameTurn = await reader([agentTurn1])
    assert.equal(f1ErrSameTurn[0].turnReviewOwner, 'agent')
    let store = reconcileSessions(emptyStore(), f1, { now, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records[baseUuid].suppressed, true)

    // Frame 2: Human turn 2 finishes while SQLite errors -> MUST become unverified (NOT stale agent!) and NOT advance baseline!
    now += 3_000
    const f2Err = await reader([humanTurn2])
    assert.equal(f2Err[0].turnReviewOwner, 'unverified')
    store = reconcileSessions(store, f2Err, { now, seedExistingDoneOnFirstRun: true }).store
    assert.equal(store.records[baseUuid].completedReplyHash, null)

    // Frame 3: SAME humanTurn2 snapshot after 2.5s when SQLite recovers -> retries promptly (not 60s!) and enters review!
    mode = 'ok_human'
    now += 2_500
    const f3Rec = await reader([humanTurn2])
    assert.equal(f3Rec[0].turnReviewOwner, 'human')
    const r3 = reconcileSessions(store, f3Rec, { now, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[baseUuid].bucket, 'review')
    assert.equal(r3.newlyInReview.length, 1)

    // Direction 2: Confirmed human turn -> new agent turn arrives during empty-row / error -> NEVER enters working or review!
    const confirmed = markCardDone(r3.store, f3Rec[0], now + 100)
    const agentTurn3 = session({
      id: baseUuid,
      rawState: 'working',
      prompt: '第三轮新派单任务',
      lastAssistantMessage: '',
      updatedAt: now + 500,
      turnReviewOwner: undefined
    })
    mode = 'empty'
    now += 3_000
    const callsBeforeEmpty = calls
    const d2Empty = await reader([agentTurn3])
    assert.equal(calls, callsBeforeEmpty + 1)
    assert.equal(d2Empty[0].turnReviewOwner, 'unverified')
    const rd2a = reconcileSessions(confirmed, d2Empty, { now, seedExistingDoneOnFirstRun: true })
    assert.equal(rd2a.store.records[baseUuid].bucket, 'done')

    // Same snapshot retries within 2.5s and resolves as agent (never entered working or review).
    mode = 'ok_agent_turn2'
    now += 2_500
    const d2Rec = await reader([agentTurn3])
    assert.equal(d2Rec[0].turnReviewOwner, 'agent')
    const rd2b = reconcileSessions(rd2a.store, d2Rec, { now, seedExistingDoneOnFirstRun: true })
    assert.equal(rd2b.store.records[baseUuid].suppressed, true)
    assert.equal(buildCards(rd2b.store, d2Rec, []).cards.length, 0)
  })

  test('B-03 + C-01 + M3: structured coordinator dispatches, compacted worker preambles, directive/dispatch, and downward vs upward questions', () => {
    const compactedPsPrompt =
      'You are working inside Orca, a multi-agent IDE. Your task ID is: task_abc12345 === TASK === 执行回归测试并汇报'
    const fullLedgerPrompt =
      'You are working inside Orca, a multi-agent IDE. You are a dispatched worker. Your coordinator is waiting... Your task ID is: task_abc12345 ... === TASK === 执行回归测试并汇报'

    // C-01: Compacted worktree ps prompt matches full ledger preamble via task ID and fails closed to agent!
    const workerSession = session({ id: baseUuid, rawState: 'working', prompt: compactedPsPrompt, isDispatchedWorkerPrompt: true })
    const workerReceipt: TurnReceipt = {
      id: baseUuid,
      prompt: fullLedgerPrompt,
      typed: 0,
      automation: 0,
      mixedHuman: 0,
      fromAgent: 1,
      senderRelation: 'coordinator',
      orchMessage: 'task',
      orchTaskId: 'task_abc12345',
      orchDispatchId: 'ctx_999',
      prevNonAgentWasHuman: 1
    }
    assert.equal(verifiedTurnOwner(workerSession, workerReceipt), 'agent')

    // B-03 + M13: Coordinator relation alone (even with mail-notice and no task/dispatchId) NEVER inherits an older human turn.
    assert.equal(
      verifiedTurnOwner(
        session({ id: baseUuid, prompt: '旧版无前缀协调者派单正文，超过十六个字符' }),
        {
          id: baseUuid,
          prompt: '旧版无前缀协调者派单正文，超过十六个字符',
          typed: 0,
          automation: 0,
          mixedHuman: 0,
          fromAgent: 1,
          senderRelation: 'coordinator',
          orchMessage: 'mail-notice',
          prevNonAgentWasHuman: 1
        }
      ),
      'agent'
    )
    assert.equal(
      verifiedTurnOwner(
        session({ id: baseUuid, prompt: '给工人派单邮箱的追问消息正文内容超过十六字' }),
        {
          id: baseUuid,
          prompt: '给工人派单邮箱的追问消息正文内容超过十六字',
          typed: 0,
          automation: 0,
          mixedHuman: 0,
          fromAgent: 1,
          orchMailbox: 'dispatch:ctx_worker_1',
          prevNonAgentWasHuman: 1
        }
      ),
      'agent'
    )

    // M3: directive and dispatch mail envelopes always return agent even with prevNonAgentWasHuman=1.
    for (const mailType of ['directive', 'dispatch'] as const) {
      const env = `──── From: ORCA_SESSION_ID:BOT-1 (${mailType}) ──── 请按要求处理`
      assert.equal(
        verifiedTurnOwner(session({ id: baseUuid, prompt: env, promptMailType: mailType }), {
          id: baseUuid,
          prompt: env,
          typed: 0,
          automation: 0,
          mixedHuman: 0,
          fromAgent: 1,
          prevNonAgentWasHuman: 1
        }),
        'agent'
      )
    }

    // B-03: Downward peer/coordinator `question` returns agent; upward subordinate `question` (`worker` or known subordinate) inherits human!
    const qEnv = '──── From: ORCA_SESSION_ID:OTHER (question) ──── 帮我排查这个故障'
    assert.equal(
      verifiedTurnOwner(session({ id: baseUuid, prompt: qEnv, promptMailType: 'question' }), {
        id: baseUuid,
        prompt: qEnv,
        typed: 0,
        automation: 0,
        mixedHuman: 0,
        fromAgent: 1,
        senderRelation: null,
        prevNonAgentWasHuman: 1
      }),
      'agent'
    )
    assert.equal(
      verifiedTurnOwner(session({ id: baseUuid, prompt: qEnv, promptMailType: 'question' }), {
        id: baseUuid,
        prompt: qEnv,
        typed: 0,
        automation: 0,
        mixedHuman: 0,
        fromAgent: 1,
        senderRelation: 'worker',
        prevNonAgentWasHuman: 1
      }),
      'human'
    )
    assert.equal(
      verifiedTurnOwner(session({ id: baseUuid, prompt: qEnv, promptMailType: 'question', promptMailFromKnownSubordinate: true }), {
        id: baseUuid,
        prompt: qEnv,
        typed: 0,
        automation: 0,
        mixedHuman: 0,
        fromAgent: 1,
        senderRelation: null,
        prevNonAgentWasHuman: 1
      }),
      'human'
    )
  })

  test('M-02 + M12: manual reopen survives updatedAt jitter and working state, expires on new delegation, and same-text fast repeat turn wakes review', () => {
    const agentDone = session({
      id: 'm2',
      rawState: 'done',
      prompt: '旧派单',
      lastAssistantMessage: '旧结果',
      updatedAt: 50_000,
      turnReviewOwner: 'agent',
      turnDeliveryId: 'del-1'
    })
    const init = reconcileSessions(emptyStore(), [agentDone], opts).store
    const reopened = reopenCardToReview(init, agentDone, 50_000)

    // Same turn with +1ms updatedAt jitter (and even while working or reply text streaming on same deliveryId) MUST stay protected!
    const jittered = reconcileSessions(reopened, [{ ...agentDone, updatedAt: 50_001 }], { ...opts, now: 51_000 })
    assert.equal(jittered.store.records['m2'].bucket, 'review')
    const sameDeliveryUpdatedReply = reconcileSessions(
      reopened,
      [{ ...agentDone, lastAssistantMessage: '旧结果（补充一行说明）', updatedAt: 50_002 }],
      { ...opts, now: 51_000 }
    )
    assert.equal(sameDeliveryUpdatedReply.store.records['m2'].bucket, 'review')
    const reopenedWorking = reconcileSessions(reopened, [{ ...agentDone, rawState: 'working', updatedAt: 50_001 }], { ...opts, now: 51_000 })
    assert.equal(reopenedWorking.store.records['m2'].bucket, 'working')

    // Brand-new agent delegation (new deliveryId / prompt / reply) does NOT inherit the manual reopen!
    const newDeleg = {
      ...agentDone,
      prompt: '全新派单任务',
      lastAssistantMessage: '全新结果',
      updatedAt: 60_000,
      turnDeliveryId: 'del-2'
    }
    const afterNewDeleg = reconcileSessions(jittered.store, [newDeleg], { ...opts, now: 61_000 })
    assert.equal(afterNewDeleg.store.records['m2'].suppressed, true)

    // Same prompt + same reply fast repeat turn with new turnDeliveryId wakes back into review!
    const humanDone = session({
      id: 'm2-repeat',
      rawState: 'done',
      prompt: '继续',
      lastAssistantMessage: '已处理完成。',
      updatedAt: 50_000,
      turnReviewOwner: 'human',
      turnDeliveryId: 'del-h1'
    })
    const seeded = reconcileSessions(emptyStore(), [humanDone], opts).store
    const completed = markCardDone(seeded, humanDone, 55_000)
    const repeatTurn = { ...humanDone, updatedAt: 62_000, turnDeliveryId: 'del-h2' }
    const woken = reconcileSessions(completed, [repeatTurn], { ...opts, now: 63_000 })
    assert.equal(woken.store.records['m2-repeat'].bucket, 'review')
    assert.equal(woken.newlyInReview.length, 1)
  })

  test('M-03 + M9 + M11: operation-bound quick reply blocks same-text spoofing, pre-send grace blocks unrelated delegation, and agent working never poisons pendingHumanTurn', () => {
    const s0 = session({ id: 'm3', prompt: '原问题', lastAssistantMessage: '原回复', updatedAt: 10_000, turnDeliveryId: 'd0' })
    const init = reconcileSessions(emptyStore(), [s0], opts).store
    const qrStore = markCardWorking(init, s0, 20_000, '继续', 'op-real-qr')

    // Same short text "继续" sent by another agent (different turnOperationId!) MUST NOT be exempted!
    const spoofedSameText = session({
      id: 'm3',
      rawState: 'done',
      prompt: '继续',
      lastAssistantMessage: '别的代理收到的回复',
      updatedAt: 25_000,
      turnReviewOwner: 'agent',
      turnOperationId: 'op-other-agent',
      turnDeliveryId: 'd-other'
    })
    const spoofRes = reconcileSessions(qrStore, [spoofedSameText], { ...opts, now: 26_000 })
    assert.equal(spoofRes.store.records['m3'].suppressed, true)

    // Unrelated agent delegation arriving within 20s grace window (different deliveryId/prompt) is NOT exempted!
    const unrelatedInGrace = session({
      id: 'm3',
      rawState: 'working',
      prompt: '别的代理插队派单',
      lastAssistantMessage: '原回复',
      updatedAt: 22_000,
      turnReviewOwner: 'agent',
      turnOperationId: 'op-unrelated',
      turnDeliveryId: 'd-unrelated'
    })
    const graceRes = reconcileSessions(qrStore, [unrelatedInGrace], { ...opts, now: 22_000 })
    assert.equal(graceRes.store.records['m3'].suppressed, true)

    // Interleaved agent turn while quick reply is still unanswered (`pendingQuickReplyUnanswered = 1`) stays human!
    const interleavedReceipt: TurnReceipt = {
      id: 'm3',
      prompt: '别的代理插队派单，正文超过十六个字符',
      typed: 0,
      automation: 0,
      mixedHuman: 0,
      fromAgent: 1,
      senderRelation: 'coordinator',
      pendingQuickReplyUnanswered: 1
    }
    assert.equal(
      verifiedTurnOwner(session({ id: 'm3', prompt: interleavedReceipt.prompt }), interleavedReceipt, 'op-real-qr'),
      'human'
    )

    // M11: Review Board quick reply resumed via usage-limit-continue (no operationId fallback) matches via effectivePrompt!
    const qrNoOp = markCardWorking(init, s0, 20_000, '请把白名单架构的边界回归用例全部补齐')
    const resumed = session({
      id: 'm3',
      rawState: 'done',
      prompt: 'Continue where you left off.',
      effectivePrompt: '请把白名单架构的边界回归用例全部补齐',
      lastAssistantMessage: '已全部补齐。',
      updatedAt: 45_000,
      turnReviewOwner: 'agent'
    })
    const resumedRes = reconcileSessions(qrNoOp, [resumed], { ...opts, now: 46_000 })
    assert.equal(resumedRes.store.records['m3'].bucket, 'review')

    // M9: Agent-owned working session clears any prior stale `pendingHumanTurn` and NEVER poisons it!
    const priorHumanWork = reconcileSessions(
      emptyStore(),
      [session({ id: 'm9', rawState: 'working', prompt: '之前的真人提问', lastAssistantMessage: '', updatedAt: 9_000, turnReviewOwner: 'human' })],
      opts
    ).store
    assert.equal(priorHumanWork.records['m9'].pendingHumanTurn, true)
    const agentWork = session({
      id: 'm9',
      rawState: 'working',
      prompt: '后台自动巡检日志并汇总给主控',
      lastAssistantMessage: '',
      updatedAt: 10_000,
      turnReviewOwner: 'agent'
    })
    const m9Step1 = reconcileSessions(priorHumanWork, [agentWork], opts)
    assert.equal(m9Step1.store.records['m9'].pendingHumanTurn, false)
    assert.equal(m9Step1.store.records['m9'].lastHumanPromptAt, null)
  })

  test('M-05: unread and read-but-unstarted grandchild delegations propagate to all ancestors and clear on reply or cancel', () => {
    const pid = 'aaaa0001-1111-4111-8111-000000000001'
    const cid = 'bbbb0001-1111-4111-8111-000000000002'
    const gid = 'cccc0001-1111-4111-8111-000000000003'
    const p = session({ id: pid, paneKey: 'pk-p', rawState: 'done', updatedAt: 1000 })
    const c = session({ id: cid, paneKey: 'pk-c', rawState: 'done', updatedAt: 1000 })
    const g = session({ id: gid, paneKey: 'pk-g', rawState: 'done', updatedAt: 1000 })
    const wts = [
      {
        agents: [
          { orcaSessionId: pid, paneKey: 'pk-p', parentPaneKey: null, state: 'done' },
          { orcaSessionId: cid, paneKey: 'pk-c', parentPaneKey: 'pk-p', state: 'done' },
          { orcaSessionId: gid, paneKey: 'pk-g', parentPaneKey: null, state: 'done' }
        ]
      }
    ]
    const now = 50_000
    // All 3 sessions are currently done; Child sends unread dispatch to Grandchild -> BOTH Child AND Parent count 1!
    const unread = [
      { id: 'm-g1', type: 'dispatch', from_handle: `orca_session_id:${cid}`, to_handle: `orca_session_id:${gid}`, read: 0, created_at: new Date(40_000).toISOString() },
      { id: 'm-g2', type: 'dispatch', from_handle: `orca_session_id:${cid}`, to_handle: `orca_session_id:${gid}`, read: 0, created_at: new Date(41_000).toISOString() }
    ]
    const e1 = applyWorktreeHierarchy([p, c, g], wts, unread, now)
    assert.equal(e1.find((s) => s.id === cid)!.activeChildCount, 1)
    assert.equal(e1.find((s) => s.id === pid)!.activeChildCount, 1)

    // Read-but-not-yet-started (`read: 1`, target still idle before message timestamp) ALSO propagates to both!
    const readUnstarted = [{ ...unread[0], read: 1 }]
    const e2 = applyWorktreeHierarchy([p, c, g], wts, readUnstarted, now)
    assert.equal(e2.find((s) => s.id === cid)!.activeChildCount, 1)
    assert.equal(e2.find((s) => s.id === pid)!.activeChildCount, 1)

    // Once Grandchild sends status reply back -> clears BOTH Child and Parent to 0!
    const replied = [
      ...readUnstarted,
      { id: 'm-r1', type: 'status', from_handle: `orca_session_id:${gid}`, to_handle: `orca_session_id:${cid}`, created_at: new Date(45_000).toISOString() }
    ]
    const e3 = applyWorktreeHierarchy([p, c, g], wts, replied, now)
    assert.equal(e3.find((s) => s.id === cid)!.activeChildCount, 0)
    assert.equal(e3.find((s) => s.id === pid)!.activeChildCount, 0)
  })

  test('M-06 + M-07: settled run worker without parentPaneKey taking new human turn releases old coord; coordinator finishing 11s after launch keeps child edge', () => {
    // M-06: no parentPaneKey, only completed run/worker row, human takes over retained window -> old coord count = 0!
    const ocId = 'aaaa0006-1111-4111-8111-000000000001'
    const rwId = 'bbbb0006-1111-4111-8111-000000000002'
    const oldCoord = session({ id: ocId, paneKey: 'pk-oc', rawState: 'done' })
    const retained = session({ id: rwId, paneKey: 'pk-rw', rawState: 'working', turnReviewOwner: 'human', prompt: '用户直接在保留窗口提新需求' })
    const m6 = applyWorktreeHierarchy(
      [oldCoord, retained],
      [{ agents: [{ orcaSessionId: rwId, paneKey: 'pk-rw', parentPaneKey: null, state: 'working', prompt: '用户直接在保留窗口提新需求' }] }],
      [],
      50_000,
      [{ dispatchId: 'ctx_old', runId: 'run_old', workerState: 'succeeded', dispatchStatus: 'completed', resource: { endpointIncarnation: `structured:${rwId}`, ownerDispatchId: 'ctx_old' } }],
      [{ id: 'run_old', coordinator_handle: `orca_session_id:${ocId}` }]
    )
    assert.equal(m6.find((s) => s.id === ocId)!.activeChildCount, 0)

    // M-07: Coordinator launched task at t=10_000, kept writing progress for 11s and went done at t=21_000
    // (stateStartedAt=21_000 > childStartedAt+10_000, while immutable turnSubmittedAt=9_000 did NOT change!) -> STILL WAITS!
    const cm7Id = 'c0000007-1111-4111-8111-000000000001'
    const chm7Id = 'c0000007-1111-4111-8111-000000000002'
    const coord = session({
      id: cm7Id,
      paneKey: 'pk-cm7',
      rawState: 'done',
      stateStartedAt: 21_000,
      turnSubmittedAt: 9_000,
      prompt: '帮我派发后台构建并汇总'
    })
    const launched = session({
      id: chm7Id,
      paneKey: 'pk-chm7',
      rawState: 'working',
      turnReviewOwner: 'agent',
      stateStartedAt: 10_000,
      turnSubmittedAt: 10_000,
      prompt: `构建完成后执行 orca orchestration send --to orca_session_id:${cm7Id} --type status`
    })
    const m7StillWaiting = applyWorktreeHierarchy([coord, launched], [], [], 25_000)
    assert.equal(m7StillWaiting.find((s) => s.id === cm7Id)!.activeChildCount, 1)

    // Once coordinator receives a NEWER human prompt (turnSubmittedAt=30_000 > 10_000+2_000) -> disconnects cleanly!
    const m7NewTurn = applyWorktreeHierarchy([{ ...coord, turnSubmittedAt: 30_000, prompt: '换一个全新需求' }, launched], [], [], 35_000)
    assert.equal(m7NewTurn.find((s) => s.id === cm7Id)!.activeChildCount, 0)
  })

  test('M-08: parent working WITH active children finishing simultaneously with no new reply stays in working and marks handoffStalled after 45s', () => {
    const parentWorkingWithChild = session({
      id: 'm8-p',
      rawState: 'working',
      activeChildCount: 1,
      lastAssistantMessage: '阶段一已完成，子工继续执行中',
      updatedAt: 10_000,
      turnDeliveryId: 'm8-d1'
    })
    const s1 = reconcileSessions(emptyStore(), [parentWorkingWithChild], { now: 10_000, seedExistingDoneOnFirstRun: false })
    assert.equal(s1.store.records['m8-p'].hadActiveChildren, true)

    // Next poll: BOTH parent and child are done, reply text unchanged -> MUST enter handoff grace (NOT review)!
    const bothDoneNoSynthesis = { ...parentWorkingWithChild, rawState: 'done' as const, activeChildCount: 0, updatedAt: 12_000 }
    const s2 = reconcileSessions(s1.store, [bothDoneNoSynthesis], { now: 12_000, seedExistingDoneOnFirstRun: false })
    assert.equal(s2.store.records['m8-p'].bucket, 'working')
    assert.equal(s2.newlyInReview.length, 0)

    // Past 45s with still no new reply -> stays working with handoffStalled=true (NEVER promotes interim draft to review!).
    const s3 = reconcileSessions(s2.store, [bothDoneNoSynthesis], { now: 60_000, seedExistingDoneOnFirstRun: false })
    assert.equal(s3.store.records['m8-p'].bucket, 'working')
    assert.equal(s3.store.records['m8-p'].handoffStalled, true)
    assert.equal(buildCards(s3.store, [bothDoneNoSynthesis], []).cards[0].handoffStalled, true)

    // Actual final synthesis arrives -> enters review!
    const s4 = reconcileSessions(
      s3.store,
      [{ ...bothDoneNoSynthesis, lastAssistantMessage: '全部子工已核验，最终结论如下。', updatedAt: 65_000 }],
      { now: 65_000, seedExistingDoneOnFirstRun: false }
    )
    assert.equal(s4.store.records['m8-p'].bucket, 'review')
    assert.equal(s4.newlyInReview.length, 1)
  })

  test('M-09 + M-10: needsDecision always sorts first across all permutations with working/done, and suppressed working agents never appear in done', () => {
    const revNormal = session({ id: 'rev-normal', rawState: 'done', updatedAt: 3000 })
    const workingCard = session({ id: 'work-mid', rawState: 'working', updatedAt: 9000 })
    const revBlocked = session({ id: 'rev-blocked', rawState: 'blocked', updatedAt: 1000 })
    const doneCard = session({ id: 'done-old', rawState: 'done', updatedAt: 8000 })
    const hiddenAgent = session({ id: 'hidden-agent', rawState: 'working', turnReviewOwner: 'agent', updatedAt: 4000 })

    const baseList = [revNormal, workingCard, revBlocked, doneCard, hiddenAgent]
    let store = reconcileSessions(emptyStore(), baseList, { now: 2000, seedExistingDoneOnFirstRun: false }).store
    store = markCardDone(store, doneCard, 2001)

    // Verify all 6 permutations of the 3 active cards always rank revBlocked #1 and exclude hiddenAgent completely!
    const perms: LiveSession[][] = [
      [revNormal, workingCard, revBlocked, doneCard, hiddenAgent],
      [revNormal, revBlocked, workingCard, doneCard, hiddenAgent],
      [workingCard, revNormal, revBlocked, doneCard, hiddenAgent],
      [workingCard, revBlocked, revNormal, doneCard, hiddenAgent],
      [revBlocked, revNormal, workingCard, doneCard, hiddenAgent],
      [revBlocked, workingCard, revNormal, doneCard, hiddenAgent]
    ]
    for (const perm of perms) {
      const { cards, counts } = buildCards(store, perm, [])
      assert.equal(cards.some((c) => c.id === 'hidden-agent'), false)
      assert.equal(counts.done, 1)
      // Strict transitive bucket order: review (blocked -> normal) -> working -> done!
      assert.deepEqual(
        cards.map((c) => c.id),
        ['rev-blocked', 'rev-normal', 'work-mid', 'done-old']
      )
    }
  })

  test('M-11: findChatElementsInTree prefers exact sidebar over substring tab and requires unique ellipsis for prefix fallback', () => {
    const hijackTree = [
      '101 sortable 完成 部署验收复查 关闭选项卡 部署验收复查',
      '202 outline row 完成 部署验收 - 已就绪'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(hijackTree, '部署验收'), [{ index: 202, via: 'sidebar' }])

    // Ambiguous ellipsized tabs (2 matches sharing the same prefix) -> rejected to prevent clicking wrong chat!
    const ambiguousTree = [
      '301 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…',
      '302 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(ambiguousTree, '多路并行构建与对照测试'), [])
  })

  test('SQLite end-to-end integration: prevNonAgentWasHuman survives SQL NULL on human turns, blocks coordinator->grandchild chains, and tracks quick-reply opId', async () => {
    if (!isSupportedLedgerPlatform(process.platform)) {
      // Skipped on unsupported platforms: SQLite ledger integration only runs on darwin/win32.
      return
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-rb-sqlite-'))
    const dbFile = path.join(dir, 'ledger.db')
    try {
      const sHumanCoord = '11111111-1111-4111-8111-000000000001'
      const sMidCoord = '11111111-1111-4111-8111-000000000002'
      const sDispatched = '11111111-1111-4111-8111-000000000003'
      const sQuickReply = '11111111-1111-4111-8111-000000000004'

      const sqlInit = `
        CREATE TABLE journal_chat_state (session_id TEXT, epoch TEXT);
        CREATE TABLE journal_delivered_prompts (session_id TEXT, epoch TEXT, item_id TEXT, sequence INTEGER, sequence_index INTEGER, ordinal INTEGER);
        CREATE TABLE journal_submission_attempts (
          session_id TEXT, epoch TEXT, item_id TEXT, current INTEGER, dispatch_state TEXT, queued INTEGER,
          submitted_at INTEGER, message_id TEXT, payload_json TEXT, admission_body_json TEXT
        );
        CREATE TABLE agent_session_command_receipts (session_id TEXT, operation_id TEXT, caller_key TEXT);
        CREATE TABLE journal_items (session_id TEXT, epoch TEXT, kind TEXT, hidden INTEGER, turn_completed_at REAL);

        -- 1. Human coordinator: Turn 1 human (from.kind IS NULL!), Turn 2 worker_done -> MUST resolve human!
        INSERT INTO journal_chat_state VALUES ('${sHumanCoord}', 'e1');
        INSERT INTO journal_delivered_prompts VALUES ('${sHumanCoord}', 'e1', 'it-h1', 1, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sHumanCoord}', 'e1', 'it-h1', 1, 'accepted', 0, 1000, 'op-h1', '{}',
          '{"blocks":[{"type":"text","text":"请帮我派发盲审并汇总"}],"typedBy":{"by":"host"}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sHumanCoord}', 'op-h1', 'desktop-renderer');
        INSERT INTO journal_delivered_prompts VALUES ('${sHumanCoord}', 'e1', 'it-h2', 2, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sHumanCoord}', 'e1', 'it-h2', 1, 'accepted', 0, 2000, 'op-h2', '{}',
          '{"blocks":[{"type":"text","text":"──── From: STRUCTWORKER_1 (worker_done) ──── 盲审结果回传"}],"from":{"kind":"agent","senders":[{"relation":"worker"}],"orchestration":{"message":"mail-notice","mailbox":"run:run_1"}}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sHumanCoord}', 'op-h2', 'trusted-local:orchestration:session:${sHumanCoord}');

        -- 2. Mid-layer coordinator (B-03): Turn 1 old human completed -> Turn 2 coordinator task dispatch -> Turn 3 grandchild worker_done -> MUST resolve agent!
        INSERT INTO journal_chat_state VALUES ('${sMidCoord}', 'e1');
        INSERT INTO journal_delivered_prompts VALUES ('${sMidCoord}', 'e1', 'it-m1', 1, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sMidCoord}', 'e1', 'it-m1', 1, 'accepted', 0, 1000, 'op-m1', '{}',
          '{"blocks":[{"type":"text","text":"昨天的真人对话"}],"typedBy":{"by":"host"}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sMidCoord}', 'op-m1', 'desktop-renderer');
        INSERT INTO journal_items VALUES ('${sMidCoord}', 'e1', 'turn', 0, 1500);
        INSERT INTO journal_delivered_prompts VALUES ('${sMidCoord}', 'e1', 'it-m2', 2, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sMidCoord}', 'e1', 'it-m2', 1, 'accepted', 0, 2000, 'op-m2', '{}',
          '{"blocks":[{"type":"text","text":"You are working inside Orca, a multi-agent IDE. You are a dispatched worker. Your task ID is: task_mid1"}],"from":{"kind":"agent","senders":[{"relation":"coordinator"}],"orchestration":{"message":"task","taskId":"task_mid1","dispatchId":"ctx_mid1"}}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sMidCoord}', 'op-m2', 'trusted-local:orchestration:ctx_mid1');
        INSERT INTO journal_delivered_prompts VALUES ('${sMidCoord}', 'e1', 'it-m3', 3, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sMidCoord}', 'e1', 'it-m3', 1, 'accepted', 0, 3000, 'op-m3', '{}',
          '{"blocks":[{"type":"text","text":"──── From: STRUCTWORKER_G (worker_done) ──── 孙级完成"}],"from":{"kind":"agent","senders":[{"relation":"worker"}],"orchestration":{"message":"mail-notice","mailbox":"run:run_mid"}}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sMidCoord}', 'op-m3', 'trusted-local:orchestration:session:${sMidCoord}');

        -- 3. Dispatched worker with compacted worktree ps prompt (C-01) -> MUST match task ID & resolve agent!
        INSERT INTO journal_chat_state VALUES ('${sDispatched}', 'e1');
        INSERT INTO journal_delivered_prompts VALUES ('${sDispatched}', 'e1', 'it-d1', 1, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sDispatched}', 'e1', 'it-d1', 1, 'accepted', 0, 2000, 'op-d1', '{}',
          '{"blocks":[{"type":"text","text":"You are working inside Orca, a multi-agent IDE. You are a dispatched worker. Very long preamble... Your task ID is: task_live55 === TASK === 实测任务"}],"from":{"kind":"agent","senders":[{"relation":"coordinator"}],"orchestration":{"message":"task","taskId":"task_live55","dispatchId":"ctx_live55"}}}');
        INSERT INTO agent_session_command_receipts VALUES ('${sDispatched}', 'op-d1', 'trusted-local:orchestration:ctx_live55');

        -- 4. Review Board quick reply (agent-send) resumed by usage-limit-continue (M-03) -> MUST resolve human via opId!
        INSERT INTO journal_chat_state VALUES ('${sQuickReply}', 'e1');
        INSERT INTO journal_delivered_prompts VALUES ('${sQuickReply}', 'e1', 'it-q1', 1, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sQuickReply}', 'e1', 'it-q1', 1, 'accepted', 0, 2000, 'op-qr-live', '{}',
          '{"blocks":[{"type":"text","text":"按方案一继续修改"}]}');
        INSERT INTO agent_session_command_receipts VALUES ('${sQuickReply}', 'op-qr-live', 'agent-send:abc123');
        INSERT INTO journal_delivered_prompts VALUES ('${sQuickReply}', 'e1', 'it-q2', 2, 0, 0);
        INSERT INTO journal_submission_attempts VALUES ('${sQuickReply}', 'e1', 'it-q2', 1, 'accepted', 0, 3000, 'op-cont', '{}',
          '{"blocks":[{"type":"text","text":"Continue where you left off."}]}');
        INSERT INTO agent_session_command_receipts VALUES ('${sQuickReply}', 'op-cont', 'trusted-local:usage-limit-continue');
      `
      execSqlite(dbFile, sqlInit)

      const reader = createTurnOwnerReader({ dbPath: dbFile, platform: process.platform })
      const out = await reader(
        [
          session({ id: sHumanCoord, rawState: 'working', prompt: '──── From: STRUCTWORKER_1 (worker_done) ──── 盲审结果回传', promptMailType: 'worker_done', turnReviewOwner: undefined }),
          session({ id: sMidCoord, rawState: 'done', prompt: '──── From: STRUCTWORKER_G (worker_done) ──── 孙级完成', promptMailType: 'worker_done', turnReviewOwner: undefined }),
          session({ id: sDispatched, rawState: 'working', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_live55 === TASK === 实测任务', isDispatchedWorkerPrompt: true, turnReviewOwner: undefined }),
          session({ id: sQuickReply, rawState: 'done', prompt: 'Continue where you left off.', turnReviewOwner: undefined })
        ],
        new Map([[sQuickReply, 'op-qr-live']])
      )
      assert.equal(out.find((s) => s.id === sHumanCoord)!.turnReviewOwner, 'human')
      assert.equal(out.find((s) => s.id === sMidCoord)!.turnReviewOwner, 'agent')
      assert.equal(out.find((s) => s.id === sDispatched)!.turnReviewOwner, 'agent')
      assert.equal(out.find((s) => s.id === sQuickReply)!.turnReviewOwner, 'human')
      assert.equal(out.find((s) => s.id === sQuickReply)!.turnOperationId, 'op-qr-live')
      assert.deepEqual(out.map(s => s.lastDirectHumanSubmittedAt), [1000, 1000, undefined, 2000])

      // Owner receipts share the closed-WAL retry with the project ledgers.
      execSqlite(dbFile, 'PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE);')
      const cold = path.join(dir, 'closed.db')
      renameSync(dbFile, cold)
      const owner = createTurnOwnerReader({ dbPath: cold, platform: process.platform })
      const [quick] = await owner([session({ id: sQuickReply, prompt: 'Continue where you left off.',
        turnReviewOwner: undefined })], new Map([[sQuickReply, 'op-qr-live']]))
      assert.equal(quick.turnReviewOwner, 'human')
      assert.equal(quick.turnOperationId, 'op-qr-live')
      assert.equal(existsSync(cold + '-shm'), false)
      assert.equal(existsSync(cold + '-wal'), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('workspace orphan running sub-agents roll up onto the most recent human main session with canTalkToMain and sub-agent titles', () => {
    const mainId = 'd0000001-1111-4111-8111-000000000001'
    const oldHumanId = 'd0000001-1111-4111-8111-000000000002'
    const sub1Id = 'd0000001-1111-4111-8111-000000000003'
    const sub2Id = 'd0000001-1111-4111-8111-000000000004'
    const otherWsSubId = 'd0000001-1111-4111-8111-000000000005'

    const mainSess = session({
      id: mainId,
      worktreeId: 'wt-alpha',
      workspace: 'demo-workspace',
      title: '主控协调台',
      rawState: 'done',
      turnReviewOwner: 'human',
      lastAssistantMessage: '设备登录页已打开，等你登录。',
      updatedAt: 200_000,
      turnSubmittedAt: 199_000
    })
    const olderHuman = session({
      id: oldHumanId,
      worktreeId: 'wt-alpha',
      workspace: 'demo-workspace',
      title: '更早的旧讨论',
      rawState: 'done',
      turnReviewOwner: 'human',
      updatedAt: 50_000,
      turnSubmittedAt: 49_000
    })
    const sub1 = session({
      id: sub1Id,
      worktreeId: 'wt-alpha',
      workspace: 'demo-workspace',
      title: '第二步总装',
      rawState: 'working',
      turnReviewOwner: 'agent',
      updatedAt: 205_000
    })
    const sub2 = session({
      id: sub2Id,
      worktreeId: 'wt-alpha',
      workspace: 'demo-workspace',
      title: '外设同步接入',
      rawState: 'working',
      turnReviewOwner: 'agent',
      updatedAt: 206_000
    })
    const otherWsSub = session({
      id: otherWsSubId,
      worktreeId: 'wt-other',
      workspace: '别的项目',
      title: '无关子任务',
      rawState: 'working',
      turnReviewOwner: 'agent',
      updatedAt: 206_000
    })

    // Seed mainSess in review first (unconfirmed reply), then sub-agents start running in the same workspace.
    const seeded = reconcileSessions(emptyStore(), [mainSess, olderHuman], { now: 200_500, seedExistingDoneOnFirstRun: false }).store
    assert.equal(seeded.records[mainId].bucket, 'review')

    const enriched = applyWorktreeHierarchy([mainSess, olderHuman, sub1, sub2, otherWsSub], [], [], 206_000)
    const eMain = enriched.find((s) => s.id === mainId)!
    const eOld = enriched.find((s) => s.id === oldHumanId)!
    assert.equal(eMain.activeChildCount, 2)
    assert.equal(eMain.workspaceSubAgentCount, 2)
    assert.deepEqual(eMain.activeChildTitles, ['第二步总装', '外设同步接入'])
    assert.equal(eOld.activeChildCount, 0)

    const running = reconcileSessions(seeded, enriched, { now: 206_000, seedExistingDoneOnFirstRun: true })
    assert.equal(running.store.records[mainId].bucket, 'working')
    assert.equal(running.store.records[sub1Id].suppressed, true)
    assert.equal(running.store.records[sub2Id].suppressed, true)
    const built = buildCards(running.store, enriched, [])
    const mainCard = built.cards.find((c) => c.id === mainId)!
    assert.equal(mainCard.bucket, 'working')
    assert.equal(mainCard.canTalkToMain, true)
    assert.deepEqual(mainCard.activeChildTitles, ['第二步总装', '外设同步接入'])
    assert.equal(built.counts.working, 1)

    // When both workspace sub-agents finish without waking mainSess: mainSess restores its prior unconfirmed review cleanly (no handoffStalled, no duplicate alert)!
    const allDone = applyWorktreeHierarchy(
      [mainSess, olderHuman, { ...sub1, rawState: 'done' }, { ...sub2, rawState: 'done' }],
      [],
      [],
      260_000
    )
    const restored = reconcileSessions(running.store, allDone, { now: 260_000, seedExistingDoneOnFirstRun: true })
    assert.equal(restored.store.records[mainId].bucket, 'review')
    assert.equal(restored.store.records[mainId].handoffStalled, undefined)
    assert.equal(restored.newlyInReview.length, 0)

    // If mainSess was already confirmed done BEFORE workspace sub-agents ran, clearing them returns cleanly to done!
    const confirmed = markCardDone(restored.store, mainSess, 261_000)
    const workingFromDone = reconcileSessions(confirmed, enriched, { now: 262_000, seedExistingDoneOnFirstRun: true })
    assert.equal(workingFromDone.store.records[mainId].bucket, 'working')
    const backToDone = reconcileSessions(workingFromDone.store, allDone, { now: 270_000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToDone.store.records[mainId].bucket, 'done')
  })

  test('workspace coordinator woken by Bot/agent stays first-class in working with ledger-linked workers and is never demoted to a subtask', () => {
    const protoId = 'd0000002-1111-4111-8111-000000000001'
    const coordId = 'd0000002-1111-4111-8111-000000000002'
    const w1Id = 'd0000002-1111-4111-8111-000000000003'
    const w2Id = 'd0000002-1111-4111-8111-000000000004'

    const protoChat = session({
      id: protoId,
      worktreeId: 'wt-project-alpha',
      workspace: '甲项',
      title: '甲项原型讨论',
      rawState: 'done',
      turnReviewOwner: 'human',
      lastAssistantMessage: '原型已确认。',
      updatedAt: 300_000,
      turnSubmittedAt: 299_000
    })
    const coordWorking = session({
      id: coordId,
      worktreeId: 'wt-project-alpha',
      workspace: '甲项',
      title: '甲项主控台',
      rawState: 'working',
      turnReviewOwner: 'agent',
      updatedAt: 305_000,
      turnSubmittedAt: 304_000
    })

    // Phase 1: Coordinator is actively working (woken by Bot/agent-send).
    // It MUST show as its own card in「进行中」, NEVER demoted into protoChat's sub-agents!
    const p1Enriched = applyWorktreeHierarchy([protoChat, coordWorking], [], [], 305_000)
    const p1Proto = p1Enriched.find((s) => s.id === protoId)!
    const p1Coord = p1Enriched.find((s) => s.id === coordId)!
    assert.equal(p1Proto.activeChildCount, 0)
    assert.equal(p1Coord.isWorkspaceCoordinator, true)

    const p1Res = reconcileSessions(emptyStore(), p1Enriched, { now: 305_000, seedExistingDoneOnFirstRun: false })
    assert.equal(p1Res.store.records[coordId].bucket, 'working')
    assert.equal(p1Res.store.records[coordId].suppressed, undefined)
    assert.equal(p1Res.store.records[protoId].bucket, 'review')

    // Phase 2: Coordinator goes idle while 2 cross-workspace ledger-dispatched workers run (NO worker-list rows!).
    const w1 = session({
      id: w1Id,
      worktreeId: 'wt-project-alpha',
      workspace: '甲项',
      title: 'Fotor微信策略研究',
      rawState: 'working',
      turnReviewOwner: 'agent',
      turnHasDispatchId: true,
      turnSenderRelation: 'coordinator',
      turnSenderSessionId: coordId,
      updatedAt: 310_000
    })
    const w2 = session({
      id: w2Id,
      worktreeId: 'wt-project-alpha',
      workspace: '甲项',
      title: '工具箱标杆拆解',
      rawState: 'working',
      turnReviewOwner: 'agent',
      turnHasDispatchId: true,
      turnSenderRelation: 'coordinator',
      turnSenderSessionId: coordId,
      updatedAt: 311_000
    })
    const coordWaiting = { ...coordWorking, rawState: 'done' as const, updatedAt: 312_000 }
    const p2Enriched = applyWorktreeHierarchy([protoChat, coordWaiting, w1, w2], [], [], 312_000)
    const p2Proto = p2Enriched.find((s) => s.id === protoId)!
    const p2Coord = p2Enriched.find((s) => s.id === coordId)!
    assert.equal(p2Proto.activeChildCount, 0)
    assert.equal(p2Coord.activeChildCount, 2)
    assert.deepEqual(p2Coord.activeChildTitles, ['Fotor微信策略研究', '工具箱标杆拆解'])

    const p2Res = reconcileSessions(p1Res.store, p2Enriched, { now: 312_000, seedExistingDoneOnFirstRun: true })
    assert.equal(p2Res.store.records[coordId].bucket, 'working')
    assert.equal(p2Res.store.records[w1Id].suppressed, true)
    assert.equal(p2Res.store.records[w2Id].suppressed, true)
    const p2Built = buildCards(p2Res.store, p2Enriched, [])
    const coordCard = p2Built.cards.find((c) => c.id === coordId)!
    assert.equal(coordCard.bucket, 'working')
    assert.equal(coordCard.canTalkToMain, true)
    assert.deepEqual(coordCard.activeChildTitles, ['Fotor微信策略研究', '工具箱标杆拆解'])

    // An orphan sub-agent with in-session tool `children` (`directChildren > 0`) MUST still roll up under
    // its workspace coordinator and MUST NOT be promoted to a standalone coordinator card.
    const orphanWithToolChild = session({
      id: 'd0000002-1111-4111-8111-000000000005',
      worktreeId: 'wt-project-alpha',
      workspace: '甲项',
      title: '二步总装-接力',
      rawState: 'working',
      turnReviewOwner: 'agent',
      updatedAt: 313_000
    })
    const p2bEnriched = applyWorktreeHierarchy(
      [protoChat, coordWaiting, w1, w2, orphanWithToolChild],
      [
        {
          agents: [
            {
              orcaSessionId: orphanWithToolChild.id,
              state: 'working',
              children: [{ state: 'working', title: 'bash' }]
            }
          ]
        }
      ],
      [],
      313_000
    )
    assert.equal(p2bEnriched.find((s) => s.id === orphanWithToolChild.id)!.isWorkspaceCoordinator, undefined)
    assert.equal(p2bEnriched.find((s) => s.id === coordId)!.activeChildCount, 3)

    // Phase 3: Coordinator + workers all finish (still agent-owned) -> cleanly leaves working WITHOUT spamming review!
    const p3Enriched = applyWorktreeHierarchy(
      [protoChat, { ...coordWaiting, updatedAt: 330_000 }, { ...w1, rawState: 'done' }, { ...w2, rawState: 'done' }],
      [],
      [],
      330_000
    )
    const p3Res = reconcileSessions(p2Res.store, p3Enriched, { now: 330_000, seedExistingDoneOnFirstRun: true })
    assert.equal(p3Res.store.records[coordId].suppressed, true)
    assert.equal(p3Res.store.records[coordId].bucket, 'done')
    assert.equal(p3Res.newlyInReview.length, 0)
  })
})

describe('exact session navigation', () => {
  test('projects: tab matching refuses duplicate labels, misleading previews and conflicting shortened titles', () => {
    assert.deepEqual(findChatElementsInTree('1 sortable 主控\n2 sortable 主控', '主控'), [])
    assert.deepEqual(findChatElementsInTree('1 outline row 完成 另一对话 - 查看 主控 - 说明', '主控'), [])
    const tree = '1 sortable 甲乙丙丁戊己庚辛… 关闭选项卡 甲乙丙丁戊己庚辛…'
    assert.deepEqual(findChatElementsInTree(tree, '甲乙丙丁戊己庚辛的主控', { otherTitles: ['甲乙丙丁戊己庚辛的子工'] }), [])
  })
})

describe('coordinator deliverables', () => {
  const id = (i: number) => '22222222-2222-4222-8222-' + String(i).padStart(12, '0')
  const ref = (i: number) => 'orca_session_id:' + id(i)
  const opts = { now: 9000, seedExistingDoneOnFirstRun: false, includeBotDelegatedDeliverables: true }
  const delivHierarchy = { includeBotDelegatedDeliverables: true }
  const bot = session({ id: id(1), botName: 'coordinator-bot', title: '总控', repo: 'Bots',
    workspace: 'coordinator-bot', turnReviewOwner: 'human', turnSubmittedAt: 1000 })
  const lead = (i: number, extra: Partial<LiveSession> = {}) => session({
    id: id(i), title: '项目主控' + i, paneKey: 'p-' + i, worktreeId: 'wt-' + i, updatedAt: 6000,
    turnReviewOwner: 'agent', ...extra
  })
  const d = (name: string, at = 4000) => ({
    deliverableKey: name, deliverableVersion: 'v-' + name, subject: name, deliveredAt: at,
    sourceKind: 'bot_handoff' as const, fromBotName: bot.botName!, fromBotSessionId: bot.id
  })
  const fx = lead(2, { title: '甲项主控台', rawState: 'working' })
  const items = [d('搜索优化'), d('试阅方案'), d('ApiX')]
  const track = (s: LiveSession) => reconcileSessions(emptyStore(), [s], opts).store

  test('delivery: three ledgers split the two handoffs into #101 #102 #103 and exclude automated and unrelated messages', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orca-delivery-'))
    const domainDbPath = path.join(dir, 'agent-session-domain.db')
    const orchestrationDbPath = path.join(dir, 'orchestration.db')
    const botItemsDbPath = path.join(dir, 'bot-items.sqlite')
    const db = (file: string, sql: string) => execSqlite(file, sql)
    try {
      const input = (i: number, body: object) => `
        INSERT INTO journal_delivered_prompts VALUES ('${id(1)}','e1','p${i}',${i},0,0);
        INSERT INTO journal_submission_attempts VALUES ('${id(1)}','e1','p${i}',1,'accepted',0,${i * 1000},'op${i}','{}','${JSON.stringify(body)}');`
      db(domainDbPath, `
        CREATE TABLE journal_chat_state(session_id TEXT, epoch TEXT);
        CREATE TABLE journal_delivered_prompts(session_id TEXT, epoch TEXT, item_id TEXT, sequence INTEGER, sequence_index INTEGER, ordinal INTEGER);
        CREATE TABLE journal_submission_attempts(session_id TEXT, epoch TEXT, item_id TEXT, current INTEGER, dispatch_state TEXT,
          queued INTEGER, submitted_at INTEGER, message_id TEXT, payload_json TEXT, admission_body_json TEXT);
        CREATE TABLE agent_session_command_receipts(session_id TEXT, operation_id TEXT, caller_key TEXT);
        INSERT INTO journal_chat_state VALUES ('${id(1)}','e1');
        ${input(1, { typedBy: { by: 'user' } })}
        ${input(2, { from: { kind: 'agent', senders: [{ party: { orcaSessionId: id(2) } }] },
          blocks: [{ text: '──── From: project (status) ────' }] })}
        ${input(3, { origin: 'automation-run', typedBy: { by: 'host' } })}
        ${input(5, { blocks: [{ text: '再检查原报告' }] })}
        INSERT INTO agent_session_command_receipts VALUES ('${id(1)}','op5','desktop-renderer');
        ${input(6, { origin: 'runtime' })}
      `)
      db(orchestrationDbPath, `
        CREATE TABLE runs(id TEXT, coordinator_orca_session_id TEXT);
        CREATE TABLE messages(id TEXT,type TEXT,from_handle TEXT,to_handle TEXT,subject TEXT,created_at INTEGER,reply_to TEXT,payload TEXT);
        INSERT INTO runs VALUES ('run_home','${id(1)}');
        INSERT INTO messages VALUES
          ('msg_000000000001','handoff','${ref(1)}','${ref(2)}','甲项搜索优化实战',1500,NULL,NULL),
          ('msg_000000000004','status','${ref(2)}','run:run_home','第一份回传',1900,'msg_000000000001',NULL),
          ('msg_000000000002','handoff','run:run_home','${ref(2)}','甲项试阅试验与 ApiX 数据接口方案',2500,NULL,NULL),
          ('msg_000000000003','status','${ref(2)}','run:run_home','回复：甲项试阅试验与 ApiX 数据接口方案',4500,NULL,NULL),
          ('msg_a1','directive','${ref(1)}','${ref(3)}','半天收口',3500,NULL,NULL),
          ('msg_a2','status','${ref(3)}','run:run_home','遥测里程碑',4200,'msg_a1',NULL),
          ('msg_a3','question','${ref(1)}','${ref(3)}','原视频中转报告复核修订',5300,NULL,NULL),
          ('msg_a4','answer','${ref(3)}','${ref(1)}','修订已发',5500,'msg_a3',NULL),
          ('msg_a5','status','${ref(2)}','${ref(1)}','甲项搜索优化实战',5700,'msg_wrong',NULL),
          ('msg_a6','handoff','${ref(1)}','${ref(3)}','告警',6300,NULL,NULL),
          ('msg_a7','status','${ref(3)}','${ref(1)}','告警',6450,'msg_a6',NULL);
        CREATE TABLE dispatch_contexts(id TEXT, creator_orca_session_id TEXT, creator_dispatch_id TEXT,
          assignee_orca_session_id TEXT, status TEXT, completed_at INTEGER, created_at INTEGER);
        INSERT INTO dispatch_contexts VALUES
          ('ctx_108','${id(1)}',NULL,'${id(4)}','dispatched',NULL,2000),
          ('ctx_child','${id(4)}','ctx_108','${id(5)}','dispatched',NULL,2100),
          ('ctx_109','${id(2)}',NULL,'${id(6)}','completed',6200,2200),
          ('ctx_106','${id(1)}',NULL,'${id(7)}','completed',6300,2500);
      `)
      db(botItemsDbPath, `
        CREATE TABLE items(uid TEXT, number INTEGER, title TEXT, description TEXT, chat_id TEXT, status TEXT);
        CREATE TABLE item_links(item_uid TEXT, kind TEXT, ref TEXT);
        INSERT INTO items VALUES
          ('u101',101,'甲项试阅体验试验','内部收件凭证 msg_000000000002','${id(1)}','done'),
          ('u102',102,'甲项 ApiX 数据接口与定价','内部收件凭证 msg_000000000002','${id(1)}','working'),
          ('u103',103,'用甲项练习搜索优化','收件 msg_000000000001','${id(1)}','done'),
          ('u104',104,'串号','msg_000000000001ff','${id(1)}','done'),
          ('u105',105,'已取消','msg_000000000001','${id(1)}','canceled'),
          ('u106',106,'动效样例验证','','${id(1)}','done'),
          ('u107',107,'其他来源','msg_000000000001','${id(3)}','done'),
          ('u108',108,'新版本视频封面设计','','${id(1)}','working'),
          ('u109',109,'主控派出的复核','','${id(1)}','working');
        INSERT INTO item_links VALUES ('u108','dispatch','ctx_108'),('u106','dispatch','ctx_106'),
          ('u109','dispatch','ctx_109'),('u108','dispatch','ctx_child');
      `)
      const reader = createProjectBindingReader({ domainDbPath, orchestrationDbPath, botItemsDbPath })
      const list = [bot, { ...fx, turnHasDispatchId: true, turnDispatchId: 'ctx_109',
        turnSenderRelation: 'worker', turnSenderSessionId: id(6) }, lead(3), lead(4, { workspace: '视频封面制作', title: '封面', rawState: 'working',
        turnHasDispatchId: true, turnDispatchId: 'ctx_108', turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id }),
        lead(5, { title: '横竖对标制作', rawState: 'working', turnDispatchId: 'ctx_child',
          turnHasDispatchId: true, turnSenderRelation: 'coordinator', turnSenderSessionId: id(4) }),
        lead(6, { rawState: 'working', turnHasDispatchId: true, turnDispatchId: 'ctx_109', turnSenderSessionId: id(2) }),
        lead(7, { turnHasDispatchId: true, turnDispatchId: 'ctx_106' })]
      const sync = async () => applyWorktreeHierarchy(list, [{ agents: [{ orcaSessionId: id(2),
        children: [{ state: 'working', dispatchId: 'ctx_109' }] }] }], [], opts.now, [], [], new Map(), await reader(list.map(s => s.id)), delivHierarchy)
      const first = await sync()
      assert.deepEqual(first[1].completedDeliverables?.map(d => d.itemNumber).sort(), [101, 102, 103])
      assert.deepEqual(first[2].completedDeliverables?.map(d => d.subject), ['原视频中转报告复核修订'])
      assert.equal(first[1].activeChildCount, 0)
      assert.equal(first[3].isTopLevelItemLead, true)
      assert.equal(first[3].hasLiveParent, false)
      assert.deepEqual(first[3].activeChildTitles, ['横竖对标制作'])
      assert.equal(first[4].isSupervisedWorker, true)
      assert.equal(first[4].isTopLevelItemLead, undefined)
      assert.equal(first[5].completedDeliverables, undefined)
      assert.equal(first[6].completedDeliverables?.[0].itemNumber, 106)
      assert.equal(Object.hasOwn(first[6].completedDeliverables![0], 'summary'), false)
      assert.ok(first.every(s => !('delegatedProjectLinks' in s)))
      let store = markCardDone(track(bot), bot, 8000)
      store = reconcileSessions(store, first, opts).store
      const board = () => buildCards(store, first, []).cards
      const card = () => board().find(c => c.id === fx.id)!
      assert.equal(board().filter(c => c.id === fx.id).length, 1)
      assert.equal(card().bucket, 'review')
      assert.ok(!('hasConcurrentWork' in card()))
      assert.equal(board().find(c => c.id === id(4))?.bucket, 'working')
      assert.ok(!board().some(c => c.id === id(5) || c.id === id(6)))
      const [a, b, c] = store.records[fx.id].pendingDeliverables!
      assert.deepEqual([a.itemNumber, b.itemNumber, c.itemNumber], [102, 101, 103])
      assert.equal(a.deliverableVersion, 'msg_000000000002:msg_000000000003:4500')
      assert.equal(a.deliverableKey, 'item:u102:msg_000000000002')
      store = markCardViewed(store, fx.id, card().reviewVersion!, 9100)
      assert.equal(card().viewed, true)
      assert.equal(card().bucket, 'review')
      const signed = markCardDone(store, first[1], 9200)
      assert.equal(Object.keys(signed.records[fx.id].approvedDeliverables!).length, 3)
      assert.equal(signed.records[fx.id].bucket, 'working')
      db(orchestrationDbPath, `
        UPDATE dispatch_contexts SET status='completed',completed_at=7000 WHERE id IN ('ctx_108','ctx_child');
        INSERT INTO messages VALUES ('msg_beef','merge_ready','${ref(2)}','run:run_home','修订',7600,'msg_000000000002',NULL);
      `)
      const next = await sync()
      assert.equal(next[3].activeChildCount, 0)
      assert.equal(next[3].completedDeliverables?.[0].deliverableKey, 'item:u108:ctx_108')
      const after = buildCards(reconcileSessions(store, next, opts).store, next, []).cards
      assert.deepEqual(after.find(c => c.id === fx.id)?.viewed, false)
      assert.equal(after.find(c => c.id === id(4))?.bucket, 'review')
      assert.equal(after.find(c => c.id === id(4))?.viewed, false)
      assert.ok(!after.some(c => c.id === id(5) || c.id === id(6)))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // A new set of files per test lets us replay a second poll against the same
  // ledger and store, including hosts upgrading from separately listed revisions.
  function orderLedger(prefix = 'orca-order-') {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    const domainDbPath = path.join(dir, 'agent-session-domain.db')
    const orchestrationDbPath = path.join(dir, 'orchestration.db')
    const botItemsDbPath = path.join(dir, 'bot-items.sqlite')
    const db = (file: string, sql: string) => execSqlite(file, sql)
    const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'"
    db(domainDbPath, `
      CREATE TABLE journal_chat_state(session_id TEXT, epoch TEXT);
      CREATE TABLE journal_delivered_prompts(session_id TEXT, epoch TEXT, item_id TEXT, sequence INTEGER, sequence_index INTEGER, ordinal INTEGER);
      CREATE TABLE journal_submission_attempts(session_id TEXT, epoch TEXT, item_id TEXT, current INTEGER, dispatch_state TEXT,
        queued INTEGER, submitted_at INTEGER, message_id TEXT, payload_json TEXT, admission_body_json TEXT);
      CREATE TABLE agent_session_command_receipts(session_id TEXT, operation_id TEXT, caller_key TEXT);
      INSERT INTO journal_chat_state VALUES ('${bot.id}','e1');`)
    db(orchestrationDbPath, `
      CREATE TABLE runs(id TEXT, coordinator_orca_session_id TEXT);
      CREATE TABLE messages(id TEXT,type TEXT,from_handle TEXT,to_handle TEXT,subject TEXT,created_at INTEGER,reply_to TEXT,payload TEXT);
      INSERT INTO runs VALUES ('home','${bot.id}');
      CREATE TABLE dispatch_contexts(id TEXT, creator_orca_session_id TEXT, creator_dispatch_id TEXT,
        assignee_orca_session_id TEXT, status TEXT, completed_at INTEGER, created_at INTEGER);`)
    db(botItemsDbPath, `
      CREATE TABLE items(uid TEXT, number INTEGER, title TEXT, description TEXT, chat_id TEXT, status TEXT);
      CREATE TABLE item_links(item_uid TEXT, kind TEXT, ref TEXT);`)
    const reader = createProjectBindingReader({ domainDbPath, orchestrationDbPath, botItemsDbPath })
    const prompt = (at: number, body: object | string, caller = '') => db(domainDbPath, `
      INSERT INTO journal_delivered_prompts VALUES ('${bot.id}','e1','p${at}',${at},0,0);
      INSERT INTO journal_submission_attempts VALUES ('${bot.id}','e1','p${at}',1,'accepted',0,${at},'op${at}','{}',
        ${quote(typeof body === 'string' ? body : JSON.stringify(body))});
      INSERT INTO agent_session_command_receipts VALUES ('${bot.id}','op${at}',${quote(caller)});`)
    const peer = (at: number, from: number, type = 'status') => prompt(at, {
      from: { kind: 'agent', senders: [{ party: { orcaSessionId: id(from) } }],
        orchestration: { message: 'mail-notice', mailbox: 'run:home' } },
      blocks: [{ text: '──── From: peer (' + type + ') ────' }]
    })
    const order = (h: string, m: string, subject: string, start: number, end: number, target = 2) =>
      db(orchestrationDbPath, `INSERT INTO messages VALUES
        ('${h}','handoff','${ref(1)}','${ref(target)}',${quote(subject)},${start},NULL,NULL),
        ('${m}','status','${ref(target)}','run:home','已交回',${end},'${h}',NULL);`)
    const item = (n: number, receipt: string) => db(botItemsDbPath, `INSERT INTO items VALUES
      ('u${n}',${n},'事项${n}',${quote(receipt)},'${bot.id}','done');`)
    const read = () => reader([bot.id, id(2), id(3)], [bot.id])
    const sync = async () => applyWorktreeHierarchy([bot, lead(2), lead(3)], [], [], 3_000_000,
      [], [], new Map(), await read(), delivHierarchy)[1]
    return { prompt, peer, order, item, read, sync, paths: { domainDbPath, orchestrationDbPath, botItemsDbPath },
      close: () => rmSync(dir, { recursive: true, force: true }) }
  }

  async function fiveProjects(outbound = false) {
    const l = orderLedger()
    try {
      l.prompt(1000, { typedBy: { by: 'host' } })
      l.order('msg_a1', 'msg_a2', '甲项学习实践', 1500, 4000, 2)
      l.order('msg_b1', 'msg_b2', '试阅与接口', 1600, 4100, 2)
      l.order('msg_c1', 'msg_c2', '工具评估', 1700, 4200, 3)
      l.order('msg_d1', 'msg_d2', '商业分析', 1800, 4300, 5)
      l.order('msg_e1', 'msg_e2', '长文复核', 1900, 4400, 6)
      l.item(101, 'msg_b1')
      l.item(102, 'msg_b1')
      l.item(103, 'msg_a1')
      l.item(108, '')
      execSqlite(l.paths.botItemsDbPath, `
        INSERT INTO item_links VALUES ('u108','dispatch','ctx_108'), ('u108','dispatch','ctx_review');`)
      execSqlite(l.paths.orchestrationDbPath, `
        INSERT INTO dispatch_contexts VALUES
          ('ctx_108','${bot.id}',NULL,'${id(4)}','completed',4500,2000),
          ('ctx_exec','${id(4)}','ctx_108','${id(7)}','completed',3500,2100),
          ('ctx_review','${id(4)}','ctx_108','${id(8)}','completed',3800,2200);
        INSERT INTO messages VALUES
          ('msg_f1','worker_done','${ref(4)}','run:home','视频封面',4500,NULL,'{"dispatchId":"ctx_108"}');`)
      if (outbound) execSqlite(l.paths.orchestrationDbPath, `
        INSERT INTO messages VALUES
          ('msg_ff','handoff','${ref(2)}','${ref(5)}','跨区咨询',5500,NULL,NULL);`)
      execSqlite(l.paths.orchestrationDbPath, `
        ALTER TABLE messages ADD COLUMN body TEXT;
        UPDATE messages SET body='视频封面制作已核对指定原片和120条字幕，已选定封面文字。' WHERE id='msg_f1';
        UPDATE messages SET body='原报告定价已复核。' WHERE id='msg_d2';
        UPDATE messages SET body='长文已按原稿重排。' WHERE id='msg_e2';
        UPDATE messages SET body='接口试验已完成。' WHERE id='msg_b2';
        INSERT INTO messages VALUES
          ('msg_f0','worker_done','${ref(4)}','run:home','旧版',4400,NULL,'{"dispatchId":"ctx_108"}','旧结论'),
          ('msg_f2','worker_done','${ref(4)}','run:home','下级',4600,NULL,'{"dispatchId":"ctx_review"}','下级结论');`)
      const sessions = [
        { ...bot, title: 'coordinator-bot', updatedAt: 7000, lastAssistantMessage: '请确认明天的优先顺序' },
        fx, lead(3, { title: '工具研发主控' }),
        lead(4, { workspace: '视频封面制作', title: '竖版封面', lastAssistantMessage: 'Viewed image', turnDispatchId: 'ctx_108',
          turnHasDispatchId: true, turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id }),
        lead(5, { title: '策略分析思考bot', botName: '策略分析思考bot' }), lead(6, { title: '内容写作主控' }),
        ...[7, 8].map(n => lead(n, { title: n === 7 ? '内部执行' : '内部复核', turnHasDispatchId: true,
          turnDispatchId: n === 7 ? 'ctx_exec' : 'ctx_review', turnSenderRelation: 'coordinator', turnSenderSessionId: id(4) }))
      ]
      const bindings = await createProjectBindingReader(l.paths)(sessions.map(s => s.id), [bot.id, id(5)])
      assert.equal(bindings.messages.some(m => m.id === 'msg_ff'), outbound)
      return applyWorktreeHierarchy(sessions, [], bindings.messages, opts.now, [], [], new Map(), bindings, delivHierarchy)
    } finally { l.close() }
  }

  test('delivery: five returned projects and the founder reply make six independent cards, excluding execution and review workers', async () => {
    const sessions = await fiveProjects()
    const store = reconcileSessions(emptyStore(), sessions, opts).store
    const { cards, counts, workspaces } = buildCards(store, sessions, [])
    assert.deepEqual(counts, { review: 6, working: 0, done: 0 })
    assert.deepEqual(cards.map(c => c.id).sort(), [1, 2, 3, 4, 5, 6].map(id))
    assert.equal(workspaces.reduce((n, w) => n + w.reviewCount, 0), 6)
    assert.ok(cards.every(c => c.bucket === 'review' && !('reviewTargets' in c)))
    assert.ok(sessions.every(s => !('delegatedProjectLinks' in s)))
    const card = (n: number) => cards.find(c => c.id === id(n))!
    assert.equal(card(1).replyPreview, '请确认明天的优先顺序')
    assert.ok(cards.every(c => !('deliverables' in c) && !('hasConcurrentWork' in c) && !c.viewed))
    const pending = (n: number) => store.records[id(n)].pendingDeliverables
    assert.deepEqual(pending(2)?.map(i => i.itemNumber).sort(), [101, 102, 103])
    assert.equal(pending(4)?.[0].sourceKind, 'bot_item_lead')
    assert.equal(pending(4)?.[0].itemNumber, 108)
    assert.ok([3, 4, 5, 6].every(n => pending(n)?.length === 1))
    assert.ok([7, 8].every(n => store.records[id(n)].suppressed))
    const signed = markCardDone(store, sessions[0], 9100)
    assert.equal(buildCards(signed, sessions, []).counts.review, 5)
  })

  function checkPreview(summary: string, expected: string) {
    const delivery = { ...d('主控交付'), summary }
    const s = lead(2, { completedDeliverables: [delivery] })
    const store = track(s)
    const rec = store.records[s.id]
    const content = reviewContent(s, rec)
    assert.equal(content.replyPreview, expected)
    assert.equal(content.text, summary)
    assert.equal(rec.pendingDeliverables![0].summary, summary)
    assert.equal(content.reviewVersion, reviewContent(s, { ...rec, pendingDeliverables: [{ ...delivery, summary: expected }] }).reviewVersion)
    assert.equal(buildCards(store, [s], []).cards[0].replyPreview, expected)
  }

  test('preview: video selection retains the surrounding business conclusion without sub-session settlement', () => {
    const before = '视频封面制作已核对指定原片、整段口播和120条字幕，'
    const after = '主控回看18张样图、三张图板及双端分组清单，六组选字经退改一次后通过独立复核，请把示例待审页交用户确认。主推方案A。'
    for (const middle of ['三个可见子会话均已收工', '3个子会话已完成', '子会话全部完工']) {
      checkPreview(before + middle + '，' + after, before + after)
    }
    checkPreview('三个可见子会话均已收工，主推方案A。', '主推方案A。')
    checkPreview('主推方案A，三个可见子会话均已收工。', '主推方案A。')
  })

  test('preview: local paths expose only the final directory or filename, never affect remote URLs or stored detail', () => {
    checkPreview('已在 /Users/demo/projects/video-edit-demo/research/2026-01-15-动效样例验证 独立交付 00-交付总览.md。',
      '已在 2026-01-15-动效样例验证 独立交付 00-交付总览.md。')
    checkPreview('交付文件：/Users/demo/.orca/bots/bot-demo/memory/2026-01-15-接口中转可行性与定价研究.md',
      '交付文件：2026-01-15-接口中转可行性与定价研究.md')
    for (const root of ['/home', '/private', '/tmp', '/var', '/opt', '/Volumes']) {
      checkPreview('归档为「' + root + '/work/成片目录/」，请核对。', '归档为「成片目录」，请核对。')
    }
    checkPreview('文件：C:\\Users\\editor\\成品\\正式版.mp4。', '文件：正式版.mp4。')
    checkPreview('查阅地址 https://example.org/home/project/index.html', '查阅地址 https://example.org/home/project/index.html')
  })

  test('preview: inline model review, recount and verdict clauses are omitted while the conclusion and next action remain', () => {
    checkPreview('甲项接口方案已更新，并经跨家族异构审核模型 GPT-6.3 Astra 独立复核至终验 PASS（0 阻断、0 必改、0 建议），请先试用按次查询。',
      '甲项接口方案已更新，请先试用按次查询。')
    checkPreview('口播剪辑成片已归档并通过了跨厂独立复核（ gemini-4-neon 独立重抽 48 帧原图逐张盲审...），裁决通过（0 项阻断、0 项重要缺陷）。',
      '口播剪辑成片已归档。')
    checkPreview('接口中转修订已完成，并通过独立异构复算终验（未另立新项，沿用原单）。建议保留阶梯报价。',
      '接口中转修订已完成。建议保留阶梯报价。')
    checkPreview('主片已完成（gemini-4-neon 独立重抽 48 帧盲审），终验 PASS（0 阻断、0 必改）。', '主片已完成。')
    checkPreview('三个可见子会话均已收工，并通过跨厂独立复核（gemini-4-neon 逐张盲审），裁决通过（0 项阻断）。',
      '已完成最新交付，请点「去查看」进入原主控确认')
    checkPreview('异构设备兼容性已验证，复核范围涵盖两家供应商。', '异构设备兼容性已验证，复核范围涵盖两家供应商。')
  })

  test('preview: 甲项 removes the complete multi-clause audit note but keeps product and pricing parentheses', () => {
    const first = '已完成甲项试阅最小可逆试验与 ApiX 三类数据接口（Free API / Free Social API / Free LinkedIn API）全套方案及隔离本地样例'
    const audit = '，并经跨家族异构审核模型 GPT-6.3 Astra 独立复核至终验 PASS（0 阻断、0 必改、6 组 13 项样例回归及独立并发回环复测全过；全程零仓库改动、零调用收费接口、零个人明细或密钥泄露、零收款或上线动作）。'
    const price = '（体验包 ¥10/5 次；30 天月卡 ¥20；365 天标准年卡 ¥120）'
    const body = first + audit + '\n\n详见 /Users/editor/Documents/定价.md' + price + '。'
    const expected = first + '。 详见 定价.md' + price + '。'
    checkPreview(body, expected)
    checkPreview(body + '下一步请确认各档权益。', compactReply(expected + '下一步请确认各档权益。'))
    const s = lead(2, { completedDeliverables: [{ ...d('接口交付'), summary: body }] })
    const content = reviewContent(s, track(s).records[s.id])
    assert.doesNotMatch(content.replyPreview, /[，,、]（0|0 阻断|0 必改|GPT-6\.3 Astra|PASS|全程零|[，,、](?:[。]|$)/)
  })

  test('preview: preserve business punctuation, currencies, decimal amounts and English product names exactly', () => {
    for (const text of [
      '套餐（体验包 ¥10/5 次；30 天月卡 ¥20；365 天标准年卡 ¥120）已上线。',
      '定价参考（12 美元 / 100 次销售；建议 99 元），原价 12.50 美元。',
      '方案（Free API / Free Social API / Free LinkedIn API）含附注 (Free! Yes? A. B; 2.5 USD)。',
      '支持两种方式（先试用。按次付费（含税；可退款）！续费可选？）再决定。'
    ]) checkPreview(text, text)
  })

  test('preview: nested and mixed audit parentheses stay intact until removal and dangling separators become clean sentence ends', () => {
    for (const note of [
      '终验 PASS（0 阻断（含 P0）；0 必改）',
      '终验 PASS (0 阻断（含 P0）。0 必改; OK! Next? Done. Yes.)',
      '终验 PASS（0 阻断，0 必改；全部完成。）'
    ]) {
      checkPreview('样例已交付，' + note + '。', '样例已交付。')
      checkPreview('样例已交付、' + note, '样例已交付。')
      checkPreview('样例已交付, ' + note + '\n下一步请试用。', '样例已交付。 下一步请试用。')
      checkPreview('样例已交付，' + note + '，请试用。', '样例已交付，请试用。')
    }
    checkPreview('备注（待补\n已交付，终验 PASS（0 阻断；0 必改）。请试用。', '备注（待补 已交付。请试用。')
  })

  test('preview: the multi-partner delivery skips the audit preamble before truncation and retains the raw return and version', () => {
    const preamble = '终验结论：PASS。同区原制作助手（Codex gpt-6.3-astra high，ctx_000000000002 / ctx_000000000003）已完成原位修订，同区独立复核助手（Antigravity gemini-4-neon high，ctx_000000000004）已完成全量只读复核并通过；全程在现有 合作项目 工作区完成。'
    const result = '一、桌面成品与归档及回退路径\n1. 桌面唯一成品：合作交付终稿已归档。'
    const summary = preamble + '\n\n' + result
    const delivered = { ...d('合作交付'), summary }
    const s = lead(9, { completedDeliverables: [delivered] })
    const store = track(s)
    const rec = store.records[s.id]
    const content = reviewContent(s, rec)
    const card = buildCards(store, [s], []).cards[0]
    assert.equal(card.replyPreview, compactReply(result))
    assert.doesNotMatch(card.replyPreview, /PASS|ctx_|同区|工作区|Codex|Antigravity|gpt-|gemini-/i)
    assert.equal(content.text, summary)
    assert.equal(rec.pendingDeliverables![0].summary, summary)
    const viewed = markCardViewed(store, s.id, content.reviewVersion, 9200)
    const changedText = { ...s, completedDeliverables: [{ ...delivered, summary: result }] }
    const next = reconcileSessions(viewed, [changedText], opts).store
    const updated = buildCards(next, [changedText], []).cards[0]
    assert.equal(updated.reviewVersion, content.reviewVersion)
    assert.equal(updated.viewed, true)
  })

  test('preview: internal-only returns and direct replies fall back without changing detail text', () => {
    const fallback = '已完成最新交付，请点「去查看」进入原主控确认'
    const cases = [
      '终验结论：PASS。\n裁决：BLOCK。\n复核结论：PASS_WITH_NOTES。\n独立裁决：PASS。\n阻断项：0\n必改项：无',
      '制作助手 Codex gpt-6.3-astra high 已处理。复核助手 Antigravity gemini-4-neon high 已复核。子助手 claude-opus 已执行。',
      '同步 ctx_123abc 完成。转交 task_abcdef。收到 run_ABCDEF。\nstructworker_1234-abcd 已结束。dispatch:ctx_x 已完成。orca_session_id:xxx。',
      '1. 终验结论：PASS。\n2. 必改项已清零。\ngpt-6.3-astra high\nAntigravity gemini-4-neon high',
      'Viewed image\n\n**终验结论：PASS**\n同区独立复核助手已完成全量只读复核。'
    ]
    for (const summary of cases) {
      for (const s of [
        lead(2, { completedDeliverables: [{ ...d('内部标题不得展示'), summary }] }),
        { ...bot, lastAssistantMessage: summary }
      ]) {
        const store = track(s)
        const content = reviewContent(s, store.records[s.id])
        assert.equal(content.text, summary)
        assert.equal(content.replyPreview, fallback)
        assert.equal(buildCards(store, [s], []).cards[0].replyPreview, fallback)
      }
    }
  })

  test('preview: normal business conclusions retain their text including model names in product discussions', () => {
    for (const summary of [
      '甲项接口试验已完成。建议先保留按次查询。',
      '视频封面制作已核对原片和 120 条字幕，已选定 新版本模型 的封面文字。',
      '动效样例首轮样片已完成，原工程和导出文件已分别归档。',
      '长文已按原稿重排，保留开头的个人经历。',
      '工具模块 可先试用语音分派，暂时无需更换现有工作流。',
      '策略分析报告已对比 Codex 和 Antigravity 的产品定价。',
      '已对比 claude-opus 和 gemini-4-neon 的使用成本。'
    ]) {
      const s = lead(2, { completedDeliverables: [{ ...items[0], summary }] })
      const store = track(s)
      assert.equal(buildCards(store, [s], []).cards[0].replyPreview, summary)
      assert.equal(reviewContent(s, store.records[s.id]).text, summary)
    }
  })

  test('preview: only the internal sentence is removed and the receipt retains the original whitespace and tool log', () => {
    const h = { id: 'msg_a', from_handle: ref(1), to_handle: ref(2), type: 'handoff', created_at: 2000, subject: '复核' }
    const body = '  已完成原片检查。子助手 Codex gpt-6.3-astra high 已复核。\nViewed image\n标题已校正。  '
    const m = { id: 'msg_b', from_handle: ref(2), to_handle: ref(1), type: 'status', created_at: 3000,
      subject: '交回', reply_to: h.id, body }
    const s = applyWorktreeHierarchy([bot, lead(2)], [], [h, m], opts.now, [], [], new Map(), undefined, delivHierarchy)[1]
    const store = track(s)
    assert.equal(store.records[s.id].pendingDeliverables![0].summary, body)
    assert.equal(reviewContent(s, store.records[s.id]).text, body)
    assert.equal(buildCards(store, [s], []).cards[0].replyPreview, '已完成原片检查。 标题已校正。')
    const missing = applyWorktreeHierarchy([bot, lead(2)], [], [h, { ...m, body: null }], opts.now, [], [], new Map(), undefined, delivHierarchy)[1]
    assert.equal(Object.hasOwn(missing.completedDeliverables![0], 'summary'), false)
  })

  test('RPC: card projection omits absent properties and excludes nonfinite timestamps and counts', () => {
    const s = { ...bot, updatedAt: Infinity, activeChildCount: NaN }
    const stored = track(bot)
    const rec = stored.records[s.id]
    rec.reviewSinceAt = -Infinity
    rec.completedAt = NaN
    rec.viewedVersion = reviewContent(s, rec).reviewVersion
    rec.viewedAt = Infinity
    const card = buildCards(stored, [s], []).cards[0]
    assert.equal(card.activeChildCount, 0)
    assert.equal(card.updatedAt, 0)
    assert.equal(card.viewedAt, null)
    assert.equal(card.reviewSinceAt, null)
    assert.equal(card.completedAt, null)
    for (const key of ['activeChildTitles', 'canTalkToMain', 'delegatedReviewerName', 'handoffStalled']) {
      assert.equal(Object.hasOwn(card, key), false)
    }
    assert.deepEqual(card, JSON.parse(JSON.stringify(card)))
  })

  test('review: a scheduled briefing is visible independently but never becomes a retained personal reply', () => {
    const scheduled = lead(5, { botName: '策略分析思考bot', turnReviewOwner: 'top_level_briefing',
      lastAssistantMessage: '刚跑 22 点定时巡检', turnDeliveryId: 'auto' })
    const original = track(scheduled)
    assert.equal(original.records[scheduled.id].reviewOrigin, 'briefing')
    assert.equal(original.records[scheduled.id].bucket, 'review')
    const working = track({ ...scheduled, rawState: 'working' })
    const resumed = reconcileSessions(working, [scheduled], opts).store
    assert.equal(resumed.records[scheduled.id].reviewOrigin, 'briefing')
    const next = { ...scheduled, turnReviewOwner: 'agent' as const, updatedAt: 7000,
      turnDeliveryId: 'internal', lastAssistantMessage: '新任务进度', completedDeliverables: [{ ...d('定价'), summary: '转售定价已修订。' }] }
    const result = reconcileSessions(resumed, [next], opts).store
    assert.ok(!result.records[next.id].preservedReview)
    assert.equal(buildCards(result, [next], []).cards[0].replyPreview, '转售定价已修订。')
    const quick = markCardWorking(original, scheduled, 7100, '请补充价格', 'op-human')
    const reply = { ...scheduled, turnOperationId: 'op-human', turnDeliveryId: 'human-2',
      updatedAt: 8000, lastAssistantMessage: '新报价见附表。' }
    assert.equal(reconcileSessions(quick, [reply], opts).store.records[scheduled.id].reviewOrigin, 'human')
    const manual = reopenCardToReview(markCardDone(original, scheduled, 7200), scheduled, 7300)
    assert.equal(reconcileSessions(manual, [scheduled], opts).store.records[scheduled.id].reviewOrigin, 'manual_reopen')
  })

  test('review: a legacy human-labelled 22:00 briefing cannot be reattached after recovering its verified delivery', () => {
    const summary = '接口中转修订已完成。'
    const checked = { ...opts, now: 1797825900000 }
    const order = { ...d('策略分析', 1797822735000), summary }
    const current = lead(5, { botName: '策略分析思考bot', turnReviewOwner: 'top_level_briefing',
      updatedAt: 1797825832752, turnDeliveryId: 'orca:1797825753150-auto', lastAssistantMessage: '刚跑 22 点定时巡检',
      completedDeliverables: [order] })
    for (const deliveryId of [current.turnDeliveryId, null]) {
      for (const keepSaved of [true, false]) {
        const old = reconcileSessions(emptyStore(), [{ ...current, turnReviewOwner: 'human' }], checked).store
        const rec = old.records[current.id]
        rec.reviewDeliveryId = deliveryId
        if (keepSaved) rec.preservedReview = { reviewSinceAt: current.updatedAt, updatedAt: current.updatedAt,
          deliveryId, replyHash: hashText(current.lastAssistantMessage), replyVersion: 'old-auto',
          replyPreview: current.lastAssistantMessage }
        const serialized = JSON.stringify(old)
        const next = reconcileSessions(old, [current], checked).store
        assert.equal(JSON.stringify(old), serialized)
        const again = reconcileSessions(normalizeStore(JSON.parse(JSON.stringify(next))),
          [{ ...current, completedDeliverables: [] }], checked).store
        for (const store of [next, again]) {
          assert.ok(!store.records[current.id].preservedReview)
          assert.notEqual(store.records[current.id].reviewOrigin, 'human')
          assert.equal(buildCards(store, [current], []).cards[0].replyPreview, summary)
          assert.equal(reviewContent(current, store.records[current.id]).text, summary)
        }
      }
    }
  })

  test('review: a different preserved human turn survives a mislabelled briefing, including identical timestamps or hashes', () => {
    const current = lead(5, { botName: '策略分析思考bot', turnReviewOwner: 'top_level_briefing',
      updatedAt: 8000, turnDeliveryId: 'scheduled', lastAssistantMessage: '刚跑 22 点定时巡检',
      completedDeliverables: [{ ...d('定价'), summary: '原报告已修订。' }] })
    const saved = { reviewSinceAt: 7200, updatedAt: 7200, deliveryId: 'human-1',
      replyHash: hashText('人工追问的报价见附表。'), replyVersion: 'user-version', replyPreview: '人工追问的报价见附表。' }
    for (const prior of [
      saved,
      { ...saved, updatedAt: current.updatedAt, replyHash: hashText(current.lastAssistantMessage) },
      { ...saved, deliveryId: null, updatedAt: current.updatedAt },
      { ...saved, deliveryId: null, replyHash: hashText(current.lastAssistantMessage) }
    ]) {
      const old = track({ ...current, turnReviewOwner: 'human' })
      old.records[current.id].preservedReview = prior
      let store = old
      for (let poll = 0; poll < 2; poll++) {
        store = reconcileSessions(store, [current], opts).store
        assert.deepEqual(store.records[current.id].preservedReview, prior)
        assert.equal(buildCards(store, [current], []).cards[0].replyPreview, saved.replyPreview)
      }
    }
  })

  test('review: #108 migrates the old view after the pending version was already upgraded but never across dispatches or times', () => {
    const key = 'item:u108:ctx_000000000001'
    const dispatch = 'ctx_000000000001'
    const at = 1797826183759
    const checked = { ...opts, now: at + 10000 }
    const delivery = { ...d('视频封面', at), deliverableKey: key, sourceKind: 'bot_item_lead' as const,
      deliverableVersion: dispatch + ':' + at + ':msg_000000000005', summary: '请确认封面选字。' }
    const s = lead(4, { isTopLevelItemLead: true, turnDispatchId: dispatch, completedDeliverables: [delivery] })
    const old = reconcileSessions(emptyStore(), [s], checked).store
    const seen = { version: 'ctx_000000000001:1797826183759:200:1rzuusk', viewedAt: at + 3000 }
    old.records[s.id].viewedDeliverables = { [key]: seen }
    const migrated = reconcileSessions(normalizeStore(JSON.parse(JSON.stringify(old))), [s], checked).store
    assert.deepEqual(migrated.records[s.id].viewedDeliverables![key], { ...seen, version: delivery.deliverableVersion })
    assert.equal(buildCards(migrated, [s], []).cards[0].viewedAt, seen.viewedAt)
    const newer = { ...s, completedDeliverables: [{ ...delivery, deliveredAt: at + 1,
      deliverableVersion: dispatch + ':' + (at + 1) + ':msg_new' }] }
    for (const before of [old, migrated]) {
      const result = reconcileSessions(before, [newer], checked).store
      assert.equal(buildCards(result, [newer], []).cards[0].viewed, false)
    }
    const partial = { ...s, completedDeliverables: [{ ...delivery, deliverableVersion: dispatch + ':' + at + ':completed' }] }
    const recovered = reconcileSessions(reconcileSessions(old, [partial], checked).store, [s], checked).store
    assert.equal(buildCards(recovered, [s], []).cards[0].viewedAt, seen.viewedAt)
    old.records[s.id].viewedDeliverables = { [key]: { ...seen, version: 'ctx_other:' + at + ':200:1rzuusk' } }
    const wrong = reconcileSessions(old, [s], checked).store
    assert.equal(buildCards(wrong, [s], []).cards[0].viewed, false)
  })

  test('review: #108 uses the latest exact worker_done body and ID, never tool output, a child report or the item title', async () => {
    const s = (await fiveProjects())[3]
    const first = s.completedDeliverables![0]
    assert.equal(first.deliverableVersion, 'ctx_108:4500:msg_f1')
    const store = track(s)
    const card = buildCards(store, [s], []).cards[0]
    assert.equal(card.replyPreview, '视频封面制作已核对指定原片和120条字幕，已选定封面文字。')
    const viewed = markCardViewed(store, s.id, card.reviewVersion!, 9100)
    const noise = { ...s, lastAssistantMessage: '又一条进度', updatedAt: 9200 }
    const updated = reconcileSessions(viewed, [noise], { ...opts, now: 9300 }).store
    assert.equal(buildCards(updated, [noise], []).cards[0].viewed, true)
    for (const summary of [undefined, '', 'Viewed image']) {
      const without = { ...s, completedDeliverables: [{ ...first, summary }] }
      assert.equal(buildCards(track(without), [without], []).cards[0].replyPreview,
        '已完成最新交付，请点「去查看」进入原主控确认')
    }
    const old = track(s)
    const previous = 'ctx_108:4500:12:abc'
    old.records[s.id].pendingDeliverables = [{ ...first, deliverableVersion: previous }]
    old.records[s.id].viewedDeliverables = { [first.deliverableKey]: { version: previous, viewedAt: 8000 } }
    const migrated = reconcileSessions(old, [s], opts).store
    assert.equal(buildCards(migrated, [s], []).cards[0].viewedAt, 8000)
    const approved = markCardDone(old, s, 9200)
    assert.equal(reconcileSessions(approved, [s], opts).store.records[s.id].pendingDeliverables, undefined)
  })

  test('review: 策略分析思考bot scheduled inspection cannot overwrite or relight the verified return', async () => {
    const s = (await fiveProjects())[4]
    const store = track(s)
    const card = buildCards(store, [s], []).cards[0]
    assert.equal(card.replyPreview, '原报告定价已复核。')
    const seen = markCardViewed(store, s.id, card.reviewVersion!, 9100)
    const patrol = { ...s, turnReviewOwner: 'top_level_briefing' as const, turnDeliveryId: 'auto',
      updatedAt: 9200, lastAssistantMessage: '定时巡检遥测里程碑已更新' }
    const next = reconcileSessions(seen, [patrol], { ...opts, now: 9300 }).store
    const shown = buildCards(next, [patrol], []).cards[0]
    assert.equal(shown.replyPreview, card.replyPreview)
    assert.equal(shown.reviewVersion, card.reviewVersion)
    assert.equal(shown.viewed, true)
    const direct = { ...s, turnReviewOwner: 'human' as const, turnDeliveryId: 'direct',
      updatedAt: 9500, lastAssistantMessage: '刚才直接问的定价是每次两元。' }
    const newer = reconcileSessions(next, [direct], { ...opts, now: 9600 }).store
    const latest = buildCards(newer, [direct], []).cards[0]
    assert.equal(latest.replyPreview, direct.lastAssistantMessage)
    assert.equal(latest.viewed, false)
    const retained = reconcileSessions(newer, [patrol], { ...opts, now: 9700 }).store
    assert.equal(buildCards(retained, [patrol], []).cards[0].reviewVersion, latest.reviewVersion)
  })

  test('review: 内容写作主控 keeps three internal returns on one card, ignores ongoing draft progress, relights on revision', async () => {
    const writer = (await fiveProjects())[5]
    const s = { ...writer, completedDeliverables: [...items.slice(0, 2), ...writer.completedDeliverables!] }
    const store = track(s)
    const { cards, counts } = buildCards(store, [s], [])
    assert.equal(counts.review, 1)
    assert.equal(store.records[s.id].pendingDeliverables?.length, 3)
    assert.equal(cards[0].replyPreview, '长文已按原稿重排。')
    assert.doesNotMatch(JSON.stringify(cards), /deliverables|hasConcurrentWork|搜索优化|试阅方案|coordinator-bot/)
    const seen = markCardViewed(store, s.id, cards[0].reviewVersion!, 9200)
    const draft = { ...s, rawState: 'working' as const, updatedAt: 9400, turnDeliveryId: 'draft',
      completedDeliverables: [...s.completedDeliverables].reverse(), lastAssistantMessage: '正在整理中间草稿...' }
    const working = reconcileSessions(seen, [draft], { ...opts, now: 9500 }).store
    const card = buildCards(working, [draft], []).cards[0]
    assert.equal(card.replyPreview, cards[0].replyPreview)
    assert.equal(card.reviewVersion, cards[0].reviewVersion)
    assert.equal(card.viewed, true)
    const revised = { ...draft, completedDeliverables: [{ ...draft.completedDeliverables[0],
      deliverableVersion: 'msg_e1:msg_e3:9600', deliveredAt: 9600, summary: '修订稿已补齐引用。' }] }
    const latest = reconcileSessions(working, [revised], { ...opts, now: 9700 }).store
    const result = buildCards(latest, [revised], []).cards[0]
    assert.equal(result.replyPreview, '修订稿已补齐引用。')
    assert.equal(result.viewed, false)
    assert.notEqual(result.reviewVersion, card.reviewVersion)
  })

  test('review: pure human reply tolerates 1ms drift and omits tool logs, distinct deliveries or text relight it', () => {
    const s = { ...bot, updatedAt: 5000, turnDeliveryId: undefined, lastAssistantMessage: '结论已经写好。' }
    const base = track(s)
    const card = buildCards(base, [s], []).cards[0]
    const seen = markCardViewed(base, s.id, card.reviewVersion!, 7000)
    const check = (next: LiveSession) => buildCards(reconcileSessions(seen, [next], opts).store, [next], []).cards[0]
    assert.equal(check({ ...s, updatedAt: 5001 }).viewed, true)
    assert.equal(check({ ...s, lastAssistantMessage: '新结论' }).viewed, false)
    assert.equal(check({ ...s, turnDeliveryId: 'new' }).viewed, false)
    assert.equal(check({ ...s, lastAssistantMessage: 'Viewed image' }).replyPreview,
      '已完成最新交付，请点「去查看」进入原主控确认')
  })

  test('review: legacy ApiX and multiple exact reads migrate with the latest time, a stale version never counts', () => {
    for (const pending of [[items[2]], items]) {
      const s = lead(2, { completedDeliverables: pending })
      const store = track(s)
      const views = Object.fromEntries(pending.map((d, i) => [d.deliverableKey, { version: d.deliverableVersion, viewedAt: 7000 + i }]))
      store.records[s.id].viewedDeliverables = views
      const current = () => buildCards(reconcileSessions(store, [s], opts).store, [s], []).cards[0]
      assert.equal(current().viewedAt, 7000 + pending.length - 1)
      views.ApiX.version = 'old'
      assert.equal(current().viewed, false)
    }
  })

  test('review: progress and receipt status messages are excluded even when replying to the exact handoff', () => {
    const h = { id: 'msg_1', from_handle: ref(1), to_handle: ref(2), type: 'handoff', created_at: 2000, subject: '复核' }
    for (const subject of ['进度更新：正在处理', '收件回执', '已收到，正在执行', '处理中']) {
      const m = { id: 'msg_2', from_handle: ref(2), to_handle: ref(1), type: 'status', created_at: 3000, subject, reply_to: h.id }
      const s = applyWorktreeHierarchy([bot, lead(2)], [], [h, m], opts.now, [], [], new Map(), undefined, delivHierarchy)[1]
      assert.equal(s.completedDeliverables, undefined)
      assert.equal(buildCards(track(s), [s], []).counts.review, 0)
    }
  })

  test('delivery: a single outbound handoff to the philosophy Bot never adds a row to the 甲项 card', async () => {
    const sessions = await fiveProjects(true)
    const { cards, counts } = buildCards(reconcileSessions(emptyStore(), sessions, opts).store, sessions, [])
    const food = cards.find(c => c.id === fx.id)!
    assert.equal(counts.review, 6)
    assert.deepEqual(sessions[1].completedDeliverables?.map(d => d.itemNumber).sort(), [101, 102, 103])
    assert.ok(!('delegatedProjectLinks' in sessions[1]) && !('reviewTargets' in food))
    assert.ok(!JSON.stringify(food).includes('策略分析思考bot'))
    assert.equal(cards.filter(c => c.id === id(5)).length, 1)
  })

  test('delivery: old parent views are stripped across reload without changing #102, #108, approved items or the underlying conversation', async () => {
    const sessions = await fiveProjects()
    const human = lead(2, { updatedAt: 2000, turnReviewOwner: 'human', lastAssistantMessage: '仍需核对的人类回复' })
    const prior = reconcileSessions(emptyStore(), [human], { ...opts, now: 2000 }).store
    let store = reconcileSessions(prior, sessions, opts).store
    for (const n of [2, 4]) {
      const d = store.records[id(n)].pendingDeliverables!.find(d => d.itemNumber === (n === 2 ? 102 : 108))!
      store.records[id(n)].viewedDeliverables = { [d.deliverableKey]: { version: d.deliverableVersion, viewedAt: 9100 } }
    }
    store.records[fx.id].approvedDeliverables = { historical: { version: 'v1', approvedAt: 9200 } }
    const original = store.records[fx.id]
    original.projectCutoffAt = 1234
    assert.equal(original.preservedReview?.replyPreview, human.lastAssistantMessage)
    const legacy = JSON.parse(JSON.stringify(store))
    legacy.records[bot.id].viewedTargets = { [fx.id]: { version: 'legacy', viewedAt: 8700 } }
    legacy.records[fx.id].viewedTargets = { [id(5)]: { version: 'old', viewedAt: 8800 } }
    legacy.records[id(4)].viewedTargets = ['malformed']
    const normalized = normalizeStore(legacy)
    assert.deepEqual(normalized, JSON.parse(JSON.stringify(store)))
    assert.ok(legacy.records[bot.id].viewedTargets)
    const values = new Map<string, JsonValue>()
    const storage = { async get(key: string) { return values.get(key) ?? null },
      async set(key: string, value: JsonValue) { values.set(key, value) } }
    await createReviewStore(storage).saveStore(legacy)
    const reloaded = await createReviewStore(storage).loadStore()
    assert.deepEqual(reloaded, normalized)
    const next = reconcileSessions(reloaded, sessions, { ...opts, now: 9300 }).store
    assert.ok(Object.values(next.records).every(r => !('viewedTargets' in r)))
    for (const field of ['viewedDeliverables', 'approvedDeliverables', 'pendingDeliverables', 'deliveryBase',
      'preservedReview', 'projectCutoffAt'] as const) assert.deepEqual(next.records[fx.id][field], original[field])
    const { cards } = buildCards(next, sessions, [])
    assert.ok(cards.every(c => !('reviewTargets' in c)))
    const food = cards.find(c => c.id === fx.id)!
    const video = cards.find(c => c.id === id(4))!
    assert.equal(food.viewed, false)
    assert.equal(food.viewedAt, null)
    assert.equal(food.replyPreview, '接口试验已完成。')
    assert.equal(video.viewed, true)
    assert.equal(video.viewedAt, 9100)
    assert.equal(next.records[video.id].viewedVersion, video.reviewVersion)
    const seen = markCardViewed(next, fx.id, food.reviewVersion!, 9350)
    assert.equal(seen.records[fx.id].bucket, 'review')
    assert.equal(seen.records[video.id], next.records[video.id])
    assert.deepEqual(seen.records[fx.id].approvedDeliverables, original.approvedDeliverables)
    const signed = markCardDone(seen, sessions[1], 9400).records[fx.id]
    assert.equal(Object.keys(signed.approvedDeliverables!).length, 4)
    assert.equal(signed.viewedVersion, undefined)
    assert.equal(signed.viewedAt, undefined)
  })

  test('delivery: a worker receipt prevents an untagged status copy from creating a coordinator card', async () => {
    const l = orderLedger()
    try {
      l.prompt(1000, { typedBy: { by: 'host' } })
      for (const i of [2, 3, 4, 5]) {
        l.order('msg_a' + i, 'msg_b' + i, '同名复核', 1500 + i, 4000 + i, i)
        if (i === 2) continue
        l.prompt(5000 + i, {
          from: { kind: 'agent', senders: [{ party: { orcaSessionId: id(i) }, relation: i === 3 ? 'worker' : null }],
            orchestration: { message: 'mail-notice', dispatchId: i === 4 ? 'ctx_sub' : null } },
          blocks: [{ text: i === 5 ? '──── From: peer (worker_done) ────' : '──── From: peer (status) ────' }]
        })
      }
      const list = [bot, ...[2, 3, 4, 5].map(i => lead(i, { title: '同名主控' }))]
      const bindings = await createProjectBindingReader(l.paths)(list.map(s => s.id), [bot.id])
      assert.equal(bindings.workerThrough?.size, 3)
      const sessions = applyWorktreeHierarchy(list, [], [], opts.now, [], [], new Map(), bindings, delivHierarchy)
      assert.deepEqual(sessions.filter(s => s.completedDeliverables?.length).map(s => s.id), [id(2)])
      const { cards } = buildCards(reconcileSessions(emptyStore(), sessions, opts).store, sessions, [])
      assert.deepEqual(cards.map(c => c.id).sort(), [bot.id, id(2)])
    } finally { l.close() }
  })

  test('delivery: missing and inferred handles cannot redirect a dispatch to a same-title active session', () => {
    const project = lead(2, { title: '同名主控', updatedAt: 8000 })
    const other = lead(3, { title: project.title, updatedAt: 8900 })
    const messages = ['run:exact', 'run:missing', 'bot:同名主控', 'structworker_3', 'dispatch:ctx_3',
      'orca:items', ref(9)].flatMap((handle, i) => [
      { id: 'h' + i, type: 'handoff', from_handle: ref(1), to_handle: handle, created_at: 1500, subject: '同一主题' },
      { id: 'm' + i, type: 'status', from_handle: handle, to_handle: ref(1), sender_pane_key: other.paneKey,
        reply_to: 'h' + i, created_at: 2000, subject: '同一主题' }
    ])
    const sessions = applyWorktreeHierarchy([bot, project, other], [], messages, opts.now, [],
      [{ id: 'exact', coordinator_handle: null, coordinator_orca_session_id: project.id }], new Map(), undefined, delivHierarchy)
    assert.deepEqual(sessions[1].completedDeliverables?.map(d => d.deliverableKey), ['h0'])
    assert.equal(sessions[2].completedDeliverables, undefined)
  })

  test('delivery: closed WAL databases recover all items, project splits, direct leads and revisions without creating sidecars', async () => {
    const l = orderLedger(process.platform === 'win32' ? '只读 库#%-' : '只读 库#?%-')
    const { botItemsDbPath: file, orchestrationDbPath } = l.paths
    try {
      l.prompt(1000, { typedBy: { by: 'host' } })
      l.order('msg_aaa1', 'msg_aaa2', '搜索优化', 10000, 20000)
      l.order('msg_bbb1', 'msg_bbb2', '试阅和接口', 25000, 30000)
      l.order('msg_ccc1', 'msg_ccc2', '工具原评估', 40000, 60000, 3)
      l.peer(61000, 3)
      l.order('msg_ddd1', 'msg_ddd2', '仅校字', 145000, 212000, 3)
      execSqlite(orchestrationDbPath, `INSERT INTO dispatch_contexts VALUES
        ('ctx_108','${bot.id}',NULL,'${id(4)}','completed',70000,30000);`)
      // Some sqlite3 builds leave an empty WAL and shared memory after closing.
      // Move only the checkpointed main file to the cold reader's path.
      const writer = file + '.writer'
      renameSync(file, writer)
      const checkpoint = checkpointWalTruncate(writer, `
        PRAGMA journal_mode=WAL;
        INSERT INTO items VALUES
          ('u108',108,'视频封面','','${bot.id}','done'),
          ('u103',103,'搜索优化','msg_aaa1','${bot.id}','done'),
          ('u101',101,'体验方案','msg_bbb1','${bot.id}','done'),
          ('u102',102,'ApiX','msg_bbb1','${bot.id}','done');
        INSERT INTO item_links VALUES ('u108','dispatch','ctx_108');`)
      assert.equal(checkpoint, '0|0|0')
      renameSync(writer, file)
      const original = readFileSync(file)
      assert.equal(original[18], 2)
      const noSidecars = () => {
        assert.equal(existsSync(file + '-wal'), false)
        assert.equal(existsSync(file + '-shm'), false)
      }
      noSidecars()
      const sessions = [bot, fx, lead(3), lead(4, { turnHasDispatchId: true, turnDispatchId: 'ctx_108' })]
      for (let i = 0; i < 6; i++) {
        // Each attempt starts cold so a prior success cannot disguise a failed read.
        const bindings = await createProjectBindingReader(l.paths)(sessions.map(s => s.id), [bot.id])
        assert.deepEqual(bindings.items?.map(item => item.number).sort(), [101, 102, 103, 108])
        const [, food, toolLead, video] = applyWorktreeHierarchy(sessions, [], [], 300000, [], [], new Map(), bindings, delivHierarchy)
        assert.deepEqual(food.completedDeliverables?.map(d => d.itemNumber).sort(), [101, 102, 103])
        assert.equal(video.isTopLevelItemLead, true)
        assert.equal(video.completedDeliverables?.[0].itemNumber, 108)
        assert.deepEqual(toolLead.completedDeliverables?.map(d => [d.subject, d.deliverableVersion]),
          [['工具原评估', 'msg_ccc1:msg_ddd2:212000']])
        noSidecars()
      }
      assert.ok(readFileSync(file).equals(original))
    } finally { l.close() }
  })

  test('delivery: a nonempty WAL blocks immutable fallback, while a zero-byte WAL permits recovery', async () => {
    const l = orderLedger()
    const file = l.paths.botItemsDbPath
    try {
      // Force the first open to fail. A normal open may legitimately succeed
      // with a WAL, in which case the guard on the retry would never be tested.
      const attempts: string[] = []
      const failFirst = async (source: string) => {
        attempts.push(source)
        return source === file ? null : [{ number: 103 }]
      }
      writeFileSync(file + '-wal', 'pending')
      assert.equal(await readSqliteRows(file, 'SELECT number FROM items', failFirst), null)
      assert.deepEqual(attempts, [file])
      assert.equal(readFileSync(file + '-wal', 'utf8'), 'pending')
      writeFileSync(file + '-wal', '')
      attempts.length = 0
      assert.deepEqual(await readSqliteRows(file, 'SELECT number FROM items', failFirst), [{ number: 103 }])
      assert.equal(attempts.length, 2)
      assert.equal(attempts[0], file)
      assert.match(attempts[1], /^file:.*\?mode=ro&immutable=1$/)
      assert.equal(readFileSync(file + '-wal').length, 0)
      const resumed = await readSqliteRows(file, 'SELECT number FROM items', async source => {
        if (source === file) return null
        writeFileSync(file + '-wal', 'new transaction')
        return [{ number: 103 }]
      })
      assert.equal(resumed, null)
      assert.equal(existsSync(file + '-shm'), false)
    } finally { l.close() }
  })

  test('delivery: missing and damaged item files fail closed on cold start and retain the last successful item snapshot on refresh', async () => {
    const l = orderLedger()
    const file = l.paths.botItemsDbPath
    try {
      l.prompt(1000, { typedBy: { by: 'host' } })
      l.item(103, 'msg_aaa1')
      const first = await l.read()
      assert.deepEqual(first.items?.map(i => i.number), [103])
      renameSync(file, file + '.saved')
      for (const broken of [false, true]) {
        if (broken) writeFileSync(file, 'damaged sqlite database')
        const cold = await createProjectBindingReader(l.paths)([bot.id], [bot.id])
        assert.deepEqual(cold.items, [])
        assert.equal(cold.triggers, undefined)
        const warm = await l.read()
        assert.deepEqual(warm.items, first.items)
        assert.deepEqual(warm.triggers, first.triggers)
        assert.equal(existsSync(file), broken)
      }
      renameSync(file + '.saved', file)
      execSqlite(file, "UPDATE items SET status='canceled'")
      assert.deepEqual((await l.read()).items, [])
    } finally { l.close() }
  })

  test('delivery: desktop input survives peer questions, corrupt rows and system continuations but not automation or upstream assignments', async () => {
    const l = orderLedger()
    try {
      l.prompt(1000, {}, 'desktop-renderer')
      l.peer(3000, 3, 'question')
      l.order('msg_000000000009', 'msg_a1', '人工任务', 59000, 60000)
      l.prompt(61000, '{broken')
      l.prompt(62000, {}, 'trusted-local:usage-limit-continue')
      l.prompt(63000, {}, 'trusted-local:restart-continuation')
      l.prompt(64000, {}, 'trusted-local:idle-compaction')
      l.order('msg_a2', 'msg_a3', '继续人工任务', 70000, 71000)
      l.prompt(80000, { origin: 'automation-run', typedBy: { by: 'host' } }, 'desktop-renderer')
      l.peer(81000, 3, 'question')
      l.order('msg_b2', 'msg_b3', '定时收口', 85000, 86000)
      l.prompt(90000, { typedBy: { by: 'device' } })
      l.peer(91000, 3, 'handoff')
      l.order('msg_c2', 'msg_c3', '上游交办', 92000, 93000)
      l.peer(94000, 3, 'directive')
      l.order('msg_d2', 'msg_d3', '上游指令', 95000, 96000)
      const bindings = await l.read()
      assert.deepEqual(bindings.drivers?.map(p => [p.at, p.human]), [[94000, 0], [91000, 0], [90000, 1], [80000, 0], [1000, 1]])
      assert.deepEqual((await l.sync()).completedDeliverables?.map(d => d.subject), ['人工任务', '继续人工任务'])
    } finally { l.close() }
  })

  test('delivery: a same-coordinator wake-up folds a 工具模块 correction into the original order, including old split stores', async () => {
    const l = orderLedger()
    try {
      const original = '核实第三方自动化方案对工具模块 的价值并验证改进'
      l.prompt(1000, { typedBy: { by: 'host' } })
      l.order('msg_000000000006', 'msg_00000000000a', original, 10000, 60000)
      l.peer(61000, 2)
      const before = await l.sync()
      const first = before.completedDeliverables![0]
      let store = track(before)
      store = markCardViewed(store, before.id, buildCards(store, [before], []).cards[0].reviewVersion!, 62000)
      assert.equal(buildCards(store, [before], []).cards[0].viewed, true)
      l.prompt(70000, {}, 'trusted-local:restart-continuation')
      l.order('msg_000000000007', 'msg_000000000008', '只同步审稿备注', 145000, 212000)
      const after = await l.sync()
      const revised = { ...first, deliveredAt: 212000, deliverableVersion: 'msg_000000000006:msg_000000000008:212000' }
      assert.deepEqual(after.completedDeliverables, [revised])
      assert.equal(revised.subject, original)
      assert.equal(revised.deliverableKey, 'msg_000000000006')
      const split = { ...revised, deliverableKey: 'msg_000000000007', subject: '只同步审稿备注',
        deliverableVersion: 'msg_000000000007:msg_000000000008:212000' }
      const prior = { ...before, completedDeliverables: [first, split] }
      store = reconcileSessions(store, [prior], { ...opts, now: 215000 }).store
      assert.equal(store.records[before.id].pendingDeliverables?.length, 2)
      const migrated = reconcileSessions(store, [after], { ...opts, now: 220000 }).store
      assert.deepEqual(migrated.records[before.id].pendingDeliverables, [revised])
      assert.equal(buildCards(migrated, [after], []).cards[0].viewed, false)
      const viewed = normalizeStore(store)
      viewed.records[before.id].viewedVersion = null
      viewed.records[before.id].viewedDeliverables = { [split.deliverableKey]: { version: split.deliverableVersion, viewedAt: 216000 } }
      const read = reconcileSessions(viewed, [after], { ...opts, now: 220000 }).store
      assert.equal(buildCards(read, [after], []).cards[0].viewedAt, 216000)
      const approved = normalizeStore(store)
      approved.records[before.id].approvedDeliverables = { [split.deliverableKey]: { version: split.deliverableVersion, approvedAt: 219000 } }
      const migratedApproval = reconcileSessions(approved, [after], { ...opts, now: 220000 }).store
      assert.equal(migratedApproval.records[before.id].pendingDeliverables, undefined)
      const partial = reconcileSessions(migratedApproval, [before], { ...opts, now: 221000 }).store
      assert.equal(partial.records[before.id].pendingDeliverables, undefined)
    } finally { l.close() }
  })

  test('delivery: a new human turn, different sender, question, missing callback or expired wake-up keeps independent orders', async () => {
    for (const cause of ['manual', 'foreign', 'question', 'none', 'expired', 'interrupted']) {
      const l = orderLedger()
      try {
        l.prompt(1000, { typedBy: { by: 'host' } })
        l.order('msg_a1', 'msg_a2', '同名评估', 10000, 60000)
        if (cause !== 'none') l.peer(61000, 2)
        if (cause === 'manual' || cause === 'interrupted') l.prompt(70000, {}, 'desktop-renderer')
        if (cause === 'interrupted') l.peer(75000, 2)
        if (cause === 'foreign') l.peer(75000, 3)
        if (cause === 'question') l.peer(75000, 2, 'question')
        const at = cause === 'expired' ? 1860001 : 145000
        l.order('msg_b1', 'msg_b2', '同名评估', at, at + 5000)
        assert.deepEqual((await l.sync()).completedDeliverables?.map(d => d.deliverableKey), ['msg_a1', 'msg_b1'], cause)
      } finally { l.close() }
    }
  })

  test('delivery: separate Bot item receipts preserve all three 甲项 results even after a same-sender callback', async () => {
    const l = orderLedger()
    try {
      l.prompt(1000, { typedBy: { by: 'host' } })
      l.order('msg_000000000001', 'msg_000000000004', '搜索优化', 10000, 60000)
      l.peer(61000, 2)
      l.order('msg_000000000002', 'msg_000000000003', '试阅和接口', 145000, 212000)
      l.item(103, 'msg_000000000001')
      l.item(101, 'msg_000000000002')
      l.item(102, 'msg_000000000002')
      assert.deepEqual((await l.sync()).completedDeliverables?.map(d => d.itemNumber).sort(), [101, 102, 103])
    } finally { l.close() }
  })

  test('delivery: pure inbox requires verified Bot input and exact reply or matching subject, excludes dispatch workers', () => {
    const mail = [
      { id: 'h', from_handle: ref(1), to_handle: ref(2), type: 'handoff', created_at: 2000, subject: '任务 A' },
      { id: 'm', from_handle: ref(2), to_handle: 'run:home', type: 'status', created_at: 3000, subject: '任务 A' }
    ]
    const run = [{ id: 'home', coordinator_orca_session_id: bot.id }]
    const check = (b: LiveSession, s: LiveSession, now = 6000) =>
      applyWorktreeHierarchy([b, s], [], mail, now, [], run, new Map(), undefined, delivHierarchy)[1].completedDeliverables
    assert.equal(check(bot, fx)?.[0].deliverableVersion, 'h:m:3000')
    assert.equal(check({ ...bot, turnReviewOwner: 'top_level_briefing' }, fx), undefined)
    assert.equal(check({ ...bot, turnSubmittedAt: 4000 }, fx), undefined)
    assert.equal(check(bot, { ...fx, isSupervisedWorker: true }), undefined)
    assert.equal(check(bot, fx, 3001 + 48 * 3600000), undefined)
  })

  test('delivery: a turn timestamp without a human completion cannot sign a delivery', () => {
    const old = track(bot)
    old.records[bot.id] = { ...old.records[bot.id], bucket: 'done', suppressed: false,
      completedAt: null, completedTurnAt: 8000 }
    const sessions = [{ ...bot, completedDeliverables: [items[0]] }]
    const store = reconcileSessions(old, sessions, opts).store
    const card = buildCards(store, sessions, []).cards.find(c => c.id === bot.id)!
    assert.equal(card.viewed, false)
    assert.equal(store.records[bot.id].projectCutoffAt, undefined)
    assert.equal(store.records[bot.id].approvedDeliverables, undefined)
    const signed = markCardDone(track(bot), bot, 5000)
    const recent = { ...bot, completedDeliverables: [d('新交付', 6000)] }
    const overlay = reconcileSessions(signed, [recent], opts).store
    const extra = { ...bot, completedDeliverables: [...recent.completedDeliverables, d('迟到的旧回传', 4000)] }
    const updated = reconcileSessions(overlay, [extra], opts).store.records[bot.id]
    assert.deepEqual(updated.pendingDeliverables?.map(d => d.subject), ['新交付'])
    assert.equal(updated.approvedDeliverables?.['迟到的旧回传'].approvedAt, 5000)
  })

  function videoViewSnapshot(alreadyCleaned: boolean) {
    const at = 1797840253173
    const delivery = { ...d('视频封面', 1797826183759), sourceKind: 'bot_item_lead' as const, itemNumber: 108,
      deliverableKey: 'item:f0000002-1111-4111-8111-000000000108:ctx_000000000001',
      deliverableVersion: 'ctx_000000000001:1797826183759:msg_000000000005' }
    const reply = 'd:orca:1797840253121-00000000000000000000000000000001:149:1w7stlu'
    const viewedAt = 1797841107422
    const now = 1797841652053
    const s = lead(4, { id: 'f0000001-1111-4111-8111-000000000004', title: '视频封面制作', isTopLevelItemLead: true,
      turnReviewOwner: 'human', turnDeliveryId: 'orca:1797840253121-00000000000000000000000000000001',
      updatedAt: 1797840711914, lastAssistantMessage: '已传到 测试手机A。' })
    const store = reconcileSessions(emptyStore(), [s], { ...opts, now }).store
    const rec = store.records[s.id]
    Object.assign(rec, {
      reviewSinceAt: 1797840712742, lastReplyHash: '149:1w7stlu', lastPromptHash: '27:1kcc3uk',
      lastHumanPromptAt: 1797840253505, pendingHumanTurn: true, lastDirectHumanInputAt: at,
      reviewReplyVersion: reply, viewedVersion: 'r:223:nnenqm', viewedAt,
      viewedDeliverables: { [delivery.deliverableKey]: { version: delivery.deliverableVersion, viewedAt: 1797837525475 } }
    })
    assert.equal(computeReviewVersion(s.id, reply, [delivery]), rec.viewedVersion)
    if (!alreadyCleaned) {
      rec.pendingDeliverables = [delivery]
      rec.deliveryBase = { bucket: 'review', reviewSinceAt: rec.reviewSinceAt, running: false }
      rec.reviewSinceAt = delivery.deliveredAt
      assert.equal(reviewContent(s, rec).reviewVersion, rec.viewedVersion)
    }
    // The stored excerpt is truncated. Freeze its exact persisted reply token for this replay.
    // Full-text human turns are exercised independently below.
    const replay = { ...s, turnReviewOwner: 'unverified' as const,
      completedDeliverables: alreadyCleaned ? [delivery, { ...delivery }] : [] }
    const before = JSON.stringify(store)
    const next = reconcileSessions(store, [replay], { ...opts, now: now + 1000 })
    assert.equal(JSON.stringify(store), before)
    assert.equal(next.newlyInReview.length, 0)
    const current = next.store.records[s.id]
    assert.equal(current.pendingDeliverables, undefined)
    assert.equal(current.approvedDeliverables, undefined)
    assert.equal(current.viewedVersion, 'r:111:1lklh22')
    assert.equal(current.viewedAt, viewedAt)
    const restored = normalizeStore(JSON.parse(JSON.stringify(next.store)))
    const again = reconcileSessions(restored, [replay], { ...opts, now: now + 2000 }).store
    const card = buildCards(again, [replay], []).cards[0]
    assert.equal(card.reviewSinceAt, 1797840712742)
    assert.equal(card.replyVersion, reply)
    assert.equal(card.reviewVersion, 'r:111:1lklh22')
    assert.equal(card.viewed, true)
    assert.equal(card.viewedAt, viewedAt)
  }

  test('shrink: #108 first cleanup preserves the exact 测试手机 reply view and timestamp', () => {
    videoViewSnapshot(false)
  })

  test('shrink: #108 reload recovers the same view from the ledger after pending was already cleared', () => {
    videoViewSnapshot(true)
  })

  test('shrink: a partial retirement preserves only unchanged surviving versions for human and delivery reviews', () => {
    const first = d('D1', 4000)
    const second = d('D2', 5000)
    for (const turnReviewOwner of ['human', 'agent'] as const) {
      const s = lead(2, { turnReviewOwner, prompt: '复核', completedDeliverables: [second, first] })
      const saved = track(s)
      const content = reviewContent(s, saved.records[s.id])
      assert.equal(content.useDelivery, turnReviewOwner === 'agent')
      assert.equal(content.reviewVersion, computeReviewVersion(s.id, content.stableReply, [first, second]))
      const seen = markCardViewed(saved, s.id, content.reviewVersion, 7500)
      const current = { ...s, updatedAt: s.updatedAt + 1, lastDirectHumanSubmittedAt: 5000,
        completedDeliverables: [first, second, d('无关历史交付', 3000)] }
      const result = reconcileSessions(seen, [current], opts)
      assert.deepEqual(result.newlyInReview, [])
      assert.deepEqual(result.store.records[s.id].pendingDeliverables, [second])
      const card = buildCards(result.store, [current], []).cards[0]
      assert.notEqual(card.reviewVersion, content.reviewVersion)
      assert.equal(card.reviewVersion, computeReviewVersion(s.id, content.stableReply, [second]))
      assert.equal(card.viewedAt, 7500)
      assert.equal(card.viewed, true)
    }
  })

  test('shrink: a verified direct reply keeps its view when the former set is split across storage and the ledger', () => {
    const old = d('旧交付', 3000)
    const reported = d('再次扫描到的旧交付', 4000)
    const s = lead(4, { turnReviewOwner: 'human', turnDeliveryId: 'mobile', updatedAt: 6000,
      lastAssistantMessage: '视频已传至手机。', completedDeliverables: [reported, old] })
    const original = track(s)
    const content = reviewContent(s, original.records[s.id])
    const seen = markCardViewed(original, s.id, content.reviewVersion, 7200)
    seen.records[s.id].pendingDeliverables = [old]
    const live = { ...s, lastDirectHumanSubmittedAt: 5000, completedDeliverables: [reported, reported] }
    const result = reconcileSessions(seen, [live], opts)
    const card = buildCards(result.store, [live], []).cards[0]
    assert.deepEqual(result.newlyInReview, [])
    assert.equal(result.store.records[s.id].pendingDeliverables, undefined)
    assert.equal(card.replyVersion, content.replyVersion)
    assert.equal(card.viewed, true)
    assert.equal(card.viewedAt, 7200)
    assert.equal(card.reviewVersion, computeReviewVersion(s.id, content.stableReply, []))
    for (const completedDeliverables of [[], [reported, d('无关的旧项', 3100)], [{ ...reported, deliverableVersion: 'other' }]]) {
      const partial = { ...live, completedDeliverables }
      const next = reconcileSessions(seen, [partial], opts).store
      assert.equal(buildCards(next, [partial], []).cards[0].viewed, false)
    }
  })

  test('shrink: a new writing reply cannot inherit the earlier reply view even for identical wording', () => {
    const old = lead(6, { title: '内容写作主控', turnReviewOwner: 'human', turnDeliveryId: 'draft',
      lastAssistantMessage: '在线文档已修复。', completedDeliverables: items })
    const saved = track(old)
    const seen = markCardViewed(saved, old.id, reviewContent(old, saved.records[old.id]).reviewVersion, 6100)
    for (const update of [{ turnDeliveryId: 'new' }, { lastAssistantMessage: '在线文档权限已更新。' }]) {
      const s = { ...old, lastDirectHumanSubmittedAt: 6500, updatedAt: 8000, ...update }
      const next = reconcileSessions(seen, [s], opts).store
      const card = buildCards(next, [s], []).cards[0]
      assert.equal(card.viewed, false)
      assert.equal(card.viewedAt, null)
      assert.equal(next.records[s.id].pendingDeliverables, undefined)
      assert.notEqual(next.records[s.id].viewedVersion, card.reviewVersion)
    }
  })

  test('shrink: new deliveries, same-key revisions and new alerts cannot inherit the prior view', () => {
    const one = d('D1', 4000)
    const two = d('D2', 5000)
    const original = lead(2, { completedDeliverables: [one, two] })
    const saved = track(original)
    const seen = markCardViewed(saved, original.id, reviewContent(original, saved.records[original.id]).reviewVersion, 6200)
    for (const item of [d('D3', 6500), { ...two, deliverableVersion: 'revision', deliveredAt: 6500 },
      { ...one, deliverableVersion: 'returned', deliveredAt: 6500 }]) {
      const s = { ...original, lastDirectHumanSubmittedAt: 5000, completedDeliverables: [one, two, item] }
      for (const bootstrapped of [true, false]) {
        const next = reconcileSessions({ ...seen, bootstrapped }, [s], opts)
        assert.equal(next.newlyInReview.length, bootstrapped ? 1 : 0)
        const card = buildCards(next.store, [s], []).cards[0]
        assert.equal(card.viewed, false)
        assert.equal(card.viewedAt, null)
      }
    }
    // D2 disappeared from stored pending, so rediscovery alerts even though the old token could match.
    seen.records[original.id].pendingDeliverables = [one]
    const s = { ...original, lastDirectHumanSubmittedAt: 5000 }
    const alerted = reconcileSessions(seen, [s], opts)
    assert.equal(alerted.newlyInReview.length, 1)
    assert.equal(buildCards(alerted.store, [s], []).cards[0].viewed, false)
  })

  test('shrink: changing reply source, manual reopen or missing valid view evidence never invents a view', () => {
    const first = d('D1', 4000)
    const second = d('D2', 5500)
    const original = lead(2, { turnReviewOwner: 'human', turnDeliveryId: 'same', completedDeliverables: [first] })
    const saved = track(original)
    const version = reviewContent(original, saved.records[original.id]).reviewVersion
    const viewed = markCardViewed(saved, original.id, version, 7000)
    const current = { ...original, lastDirectHumanSubmittedAt: 5000 }
    const manual = reopenCardToReview(viewed, original, 8000)
    const deliveryOnly = { ...original, turnReviewOwner: 'agent' as const }
    const deliveryStore = track(deliveryOnly)
    const seenDelivery = markCardViewed(deliveryStore, original.id, reviewContent(deliveryOnly, deliveryStore.records[original.id]).reviewVersion, 7000)
    for (const input of [saved, manual, seenDelivery, ...[0, -1, Infinity, NaN].map(viewedAt => ({
      ...viewed, records: { [original.id]: { ...viewed.records[original.id], viewedAt } }
    }))]) {
      const next = reconcileSessions(input, [current], opts).store
      const card = buildCards(next, [current], []).cards[0]
      if (input === manual) assert.equal(next.records[current.id].reviewOrigin, 'manual_reopen')
      assert.equal(card.bucket, 'review')
      assert.equal(card.viewed, false)
      assert.equal(card.viewedAt, null)
    }
    const prior = { ...original, completedDeliverables: [first, second] }
    const both = track(prior)
    const seenHuman = markCardViewed(both, prior.id, reviewContent(prior, both.records[prior.id]).reviewVersion, 7000)
    const working = { ...prior, rawState: 'working' as const, lastDirectHumanSubmittedAt: 5000, prompt: '下一步' }
    const next = reconcileSessions(seenHuman, [working], opts).store
    assert.equal(reviewContent(working, next.records[working.id]).useDelivery, true)
    assert.equal(buildCards(next, [working], []).cards[0].viewed, false)
  })

  test('followup: session-media retires the preserved 10:15 reply and #108 after a direct 10:35 submit, then reviews the 测试手机 reply', async () => {
    const at = 1797840253173
    const oldAt = 1797839091341
    const returned = { ...d('视频封面', 1797826183759), sourceKind: 'bot_item_lead' as const, itemNumber: 108,
      deliverableKey: 'item:u108:ctx_000000000001', deliverableVersion: 'ctx_000000000001:1797826183759:msg_000000000005' }
    const current = lead(4, { id: 'f0000001-1111-4111-8111-000000000004', title: '视频封面制作', isTopLevelItemLead: true,
      turnReviewOwner: 'human', turnDeliveryId: 'mobile', rawState: 'working', prompt: '帮我传到手机上',
      lastDirectHumanSubmittedAt: at, updatedAt: 1797840549043, lastAssistantMessage: '正在传输', completedDeliverables: [returned] })
    const check = { ...opts, now: current.updatedAt + 1 }
    // Replay the stored working base and the obsolete review overlay independently.
    const stored = reconcileSessions(emptyStore(), [{ ...current, lastDirectHumanSubmittedAt: undefined }], check).store
    const old = stored.records[current.id]
    old.lastHumanPromptAt = 1797840253505
    old.preservedReview = { updatedAt: oldAt, reviewSinceAt: 1797839092439, deliveryId: 'old',
      replyPreview: '原先的封面', replyVersion: 'old-reply', replyHash: hashText('原先的封面') }
    const version = reviewContent(current, old).reviewVersion
    const seen = markCardViewed(stored, current.id, version, 1797840501680)
    assert.equal(seen.records[current.id].deliveryBase?.bucket, 'working')
    assert.equal(buildCards(seen, [current], []).cards[0].viewed, true)
    const next = reconcileSessions(seen, [current], check).store
    const rec = next.records[current.id]
    assert.equal(rec.bucket, 'working')
    assert.equal(rec.lastDirectHumanInputAt, at)
    assert.equal(rec.pendingDeliverables, undefined)
    assert.equal(rec.approvedDeliverables, undefined)
    assert.equal(rec.preservedReview, undefined)
    assert.equal(rec.deliveryBase, undefined)
    assert.equal(rec.viewedAt, undefined)
    assert.equal(rec.viewedVersion, undefined)
    const values = new Map<string, JsonValue>()
    const storage = { async get(key: string) { return values.get(key) ?? null },
      async set(key: string, value: JsonValue) { values.set(key, value) } }
    await createReviewStore(storage).saveStore(next)
    const restored = await createReviewStore(storage).loadStore()
    const done = { ...current, rawState: 'done' as const, updatedAt: 1797840661000,
      lastDirectHumanSubmittedAt: at - 5000, lastAssistantMessage: '已传到 测试手机。' }
    const result = reconcileSessions(restored, [done], { ...check, now: done.updatedAt + 1 })
    const card = buildCards(result.store, [done], []).cards[0]
    assert.equal(result.store.records[current.id].lastDirectHumanInputAt, at)
    assert.equal(result.store.records[current.id].pendingDeliverables, undefined)
    assert.equal(result.store.records[current.id].approvedDeliverables, undefined)
    assert.equal(card.bucket, 'review')
    assert.equal(card.viewed, false)
    assert.notEqual(card.reviewVersion, version)
    assert.equal(card.replyPreview, done.lastAssistantMessage)
  })

  test('followup: session-writer drops three historical handoffs and the 10:20 reply before working, waiting and final review', () => {
    const at = 1797840571882
    const writer = lead(6, { title: '内容写作主控', isWorkspaceCoordinator: true, turnReviewOwner: 'human',
      turnDeliveryId: 'draft', updatedAt: 1797837950904, lastAssistantMessage: '上一版文档已整理。',
      completedDeliverables: [1797821288000, 1797784971000, 1797783814000].map((t, i) => d('稿件' + i, t)) })
    const others = [2, 5, 7].map((n, i) => lead(n, { title: ['甲项', '策略分析', '动效样例'][i],
      completedDeliverables: [d('项目' + i, at - 20000)] }))
    const check = { ...opts, now: 1797840604527 }
    const original = reconcileSessions(emptyStore(), [writer, ...others], check).store
    const prev = original.records[writer.id]
    assert.equal(prev.pendingDeliverables?.length, 3)
    const seen = markCardViewed(original, writer.id, reviewContent(writer, prev).reviewVersion, at - 1000)
    const current = { ...writer, prompt: '这篇文档还有问题啊？', turnDeliveryId: 'redo', lastDirectHumanSubmittedAt: at,
      updatedAt: check.now, lastAssistantMessage: '正在排查', rawState: 'working' as const }
    for (const before of [seen, original]) {
      const running = reconcileSessions(before, [current, ...others], check).store
      const rec = running.records[writer.id]
      assert.equal(rec.bucket, 'working')
      assert.equal(rec.pendingDeliverables, undefined)
      assert.equal(rec.preservedReview, undefined)
      assert.equal(rec.approvedDeliverables, undefined)
      assert.equal(rec.viewedVersion, undefined)
      assert.deepEqual(buildCards(running, others, []).cards, buildCards(original, others, []).cards)
      for (const state of ['waiting', 'blocked'] as const) {
        const decision = { ...current, rawState: state, lastAssistantMessage: '请确认新的文档权限。' }
        // A polling interval may also skip the entire working phase.
        for (const prior of [running, before]) {
          const store = reconcileSessions(prior, [decision], check).store
          const card = buildCards(store, [decision], []).cards[0]
          assert.equal(card.bucket, 'review')
          assert.equal(card.needsDecision, true)
          assert.equal(card.viewed, false)
          assert.equal(card.replyPreview, decision.lastAssistantMessage)
          assert.equal(store.records[writer.id].preservedReview, undefined)
          assert.equal(store.records[writer.id].pendingDeliverables, undefined)
          const done = { ...current, rawState: 'done' as const, updatedAt: check.now + 5000, lastAssistantMessage: '文档已修复。' }
          const final = reconcileSessions(store, [done], { ...check, now: done.updatedAt }).store
          const result = buildCards(final, [done], []).cards[0]
          assert.equal(result.bucket, 'review')
          assert.equal(result.replyPreview, done.lastAssistantMessage)
          assert.equal(result.viewed, false)
        }
      }
    }
  })

  test('followup: strict time boundary keeps simultaneous returns, later revisions and explicit reopens', () => {
    const old = lead(2, { turnReviewOwner: 'human', turnDeliveryId: 'original', completedDeliverables: items })
    const prior = track(old)
    const later = { ...items[1], deliveredAt: 7001, deliverableVersion: 'new-return', summary: '修订已交回。' }
    const same = d('同时交付', 7000)
    const current = { ...old, prompt: '嗯，换个做法吧', rawState: 'working' as const, updatedAt: 8000,
      turnDeliveryId: 'new', turnSubmittedAt: 7500, turnEffectiveSubmittedAt: 7000, completedDeliverables: [...items, same, later] }
    const next = reconcileSessions(prior, [current], opts).store
    const rec = next.records[old.id]
    assert.equal(rec.lastDirectHumanInputAt, 7000)
    assert.equal(rec.bucket, 'review')
    assert.equal(rec.deliveryBase?.bucket, 'working')
    assert.equal(rec.preservedReview, undefined)
    assert.equal(rec.approvedDeliverables, undefined)
    assert.deepEqual(rec.pendingDeliverables, [later, same])
    const quick = markCardWorking(next, current, 7000, '继续')
    assert.deepEqual(quick.records[old.id].pendingDeliverables, [later, same])
    assert.equal(quick.records[old.id].bucket, 'review')
    const waiting = { ...current, rawState: 'waiting' as const, lastAssistantMessage: '请确认新权限。' }
    const decision = reconcileSessions(next, [waiting], opts).store
    assert.equal(buildCards(decision, [waiting], []).cards[0].replyPreview, waiting.lastAssistantMessage)
    assert.deepEqual(decision.records[old.id].pendingDeliverables, [later, same])
    const done = { ...old, turnDeliveryId: 'new', updatedAt: 8500, lastDirectHumanSubmittedAt: 7000 }
    const signed = markCardDone(reconcileSessions(prior, [done], opts).store, done, 8600)
    const manual = reopenCardToReview(signed, done, 8700)
    const reopened = reconcileSessions(manual, [done], opts).store.records[old.id]
    assert.equal(reopened.bucket, 'review')
    assert.equal(reopened.reviewOrigin, 'manual_reopen')
    assert.equal(reopened.approvedDeliverables, undefined)
  })

  test('followup: background work cannot restore a superseded reply or retire a delivery on inherited ownership alone', () => {
    const base = lead(2, { turnReviewOwner: 'human', turnDeliveryId: 'old', isWorkspaceCoordinator: true,
      completedDeliverables: items, lastAssistantMessage: '原回复' })
    const old = track(base)
    const background = { ...base, rawState: 'working' as const, turnReviewOwner: 'agent' as const,
      prompt: '新任务', updatedAt: 8000, turnDeliveryId: 'background', turnSubmittedAt: 7800, lastAssistantMessage: 'Viewed image' }
    const mixed = reconcileSessions(old, [background], opts).store
    assert.equal(mixed.records[base.id].preservedReview?.replyPreview, '原回复')
    const later = { ...background, lastDirectHumanSubmittedAt: 7000 }
    for (const prior of [mixed, old]) {
      const current = reconcileSessions(prior, [later], opts).store
      assert.equal(current.records[base.id].preservedReview, undefined)
      assert.equal(current.records[base.id].bucket, 'working')
      const refreshed = reconcileSessions(current, [background], opts).store.records[base.id]
      assert.equal(refreshed.pendingDeliverables, undefined)
      assert.equal(refreshed.lastDirectHumanInputAt, 7000)
    }
    const variants: Partial<LiveSession>[] = [
      { turnReviewOwner: 'agent' }, { turnReviewOwner: 'top_level_briefing' }, { turnReviewOwner: 'unverified' },
      ...['worker_done', 'question', 'status', 'handoff'].map(promptMailType => ({ promptMailType })),
      { turnSenderSessionId: id(3) }, { turnHasDispatchId: true }, { isDispatchedWorkerPrompt: true },
      { isAgentLaunchedDelegation: true }, { prompt: '  ' }, { turnSubmittedAt: undefined },
      { lastDirectHumanSubmittedAt: Infinity }, { lastDirectHumanSubmittedAt: NaN }
    ]
    for (const overrides of variants) {
      const s: LiveSession = { ...background, turnReviewOwner: 'human', ...overrides }
      const rec = reconcileSessions(old, [s], opts).store.records[base.id]
      assert.equal(rec.bucket, 'review')
      assert.equal(rec.pendingDeliverables?.length, 3)
      assert.equal(rec.lastDirectHumanInputAt, undefined)
    }
    for (const bad of [0, -1, NaN, Infinity, '7000']) {
      const invalid = { ...old, records: { [base.id]: { ...old.records[base.id], lastDirectHumanInputAt: bad } } }
      assert.equal(normalizeStore(invalid).records[base.id].lastDirectHumanInputAt, undefined)
    }
  })

  test('followup: three SQLite ledgers distinguish delivered human inputs from mail, automation, empty, queued and failed attempts', async () => {
    const l = orderLedger()
    try {
      l.prompt(1000, { typedBy: { by: 'host' }, blocks: [{ type: 'text', text: '交给项目主控' }] })
      l.order('msg_a1', 'msg_b1', '原交付', 1500, 4000)
      l.item(103, '凭证 msg_a1')
      const query = (sql: string) => execSqlite(l.paths.domainDbPath, sql)
      query(`CREATE TABLE journal_items(session_id TEXT, epoch TEXT, kind TEXT, hidden INTEGER, turn_completed_at REAL);
        INSERT INTO journal_chat_state VALUES ('${id(2)}','e1');`)
      const reader = createTurnOwnerReader({ dbPath: l.paths.domainDbPath, platform: process.platform, refreshIntervalMs: 0 })
      const direct = { typedBy: { by: 'host' }, blocks: [{ type: 'text', text: '再看一下' }] }
      const insert = (at: number, body: object | string, params: {
        caller?: string; queued?: number; state?: string; epoch?: string; payload?: string; delivered?: boolean
      } = {}) => {
        const epoch = params.epoch ?? 'e1'
        const row = `'${id(2)}','${epoch}','p${at}'`
        query(`${params.delivered === false ? '' : 'INSERT INTO journal_delivered_prompts VALUES (' + row + ',' + at + ',0,0);'}
          INSERT INTO journal_submission_attempts VALUES (${row},1,'${params.state ?? 'accepted'}',${params.queued ?? 0},
            ${at},'op${at}','${params.payload ?? '{}'}','${typeof body === 'string' ? body : JSON.stringify(body)}');
          INSERT INTO agent_session_command_receipts VALUES ('${id(2)}','op${at}','${params.caller ?? ''}');`)
      }
      const owner = async (qr?: string) => (await reader([lead(2, { rawState: 'working', updatedAt: 15000, prompt: '' })],
        qr ? new Map([[id(2), qr]]) : undefined))[0]
      const initial = await l.sync()
      assert.equal(initial.completedDeliverables?.[0].itemNumber, 103)
      const prior = track(initial)
      assert.equal(prior.records[id(2)].bucket, 'review')
      insert(9900, direct, { epoch: 'other' })
      insert(9800, direct, { delivered: false })
      insert(4100, direct, { queued: 1 })
      insert(4200, direct, { state: 'failed' })
      insert(4300, { ...direct, origin: 'automation-run' }, { caller: 'desktop-renderer' })
      insert(4400, { ...direct, blocks: [] })
      insert(4500, { ...direct, blocks: [{ type: 'text', text: ' \t\n　' }] })
      insert(4600, direct, { caller: 'trusted-local:idle-compaction' })
      insert(4700, { blocks: direct.blocks }, { caller: 'agent-send:other' })
      insert(4800, '{invalid')
      for (const [i, message] of ['handoff', 'worker_done', 'status', 'question'].entries()) {
        insert(4900 + i, { ...direct, from: { kind: 'agent', orchestration: { message } } }, { caller: 'desktop-renderer' })
      }
      // The owner can be human while the receipt contains no direct, nonempty user input.
      insert(5000, { ...direct, blocks: [{ type: 'text', text: '' }] })
      const none = await owner()
      assert.equal(none.turnReviewOwner, 'human')
      assert.equal(none.lastDirectHumanSubmittedAt, undefined)
      const untouched = reconcileSessions(prior, [{ ...none, prompt: '仅有界面预览' }], opts).store
      assert.equal(untouched.records[id(2)].pendingDeliverables?.length, 1)
      insert(5100, direct)
      insert(5200, { from: { kind: 'agent', senders: [{ relation: 'worker' }] }, blocks: direct.blocks })
      const inherited = await owner()
      assert.equal(inherited.turnSubmittedAt, 5200)
      assert.equal(inherited.lastDirectHumanSubmittedAt, 5100)
      const [wrong] = await reader([{ ...inherited, prompt: '另一轮不匹配的内容' }])
      assert.equal(wrong.turnReviewOwner, 'unverified')
      assert.equal(wrong.lastDirectHumanSubmittedAt, undefined)
      insert(5300, { blocks: direct.blocks }, { caller: 'desktop-renderer' })
      assert.equal((await owner()).lastDirectHumanSubmittedAt, 5300)
      insert(5400, { blocks: direct.blocks }, { payload: '{"queuedMessageId":"qr-device-1"}' })
      assert.equal((await owner('qr-device-2')).lastDirectHumanSubmittedAt, 5300)
      assert.equal((await owner('qr-device-1')).lastDirectHumanSubmittedAt, 5400)
      for (const [i, type] of ['image', 'attachment', 'file'].entries()) {
        const at = 5500 + i
        insert(at, { typedBy: { by: i ? 'user' : 'device' }, blocks: [{ type }] })
        const directLead = await owner()
        const enriched = applyWorktreeHierarchy([bot, directLead], [], [], opts.now, [], [], new Map(), await l.read(), delivHierarchy)[1]
        assert.equal(enriched.lastDirectHumanSubmittedAt, at)
        assert.equal(enriched.completedDeliverables?.[0].itemNumber, 103)
        const next = reconcileSessions(prior, [enriched], opts).store.records[id(2)]
        assert.equal(next.bucket, 'working')
        assert.equal(next.pendingDeliverables, undefined)
        assert.equal(next.approvedDeliverables, undefined)
        assert.equal(next.lastDirectHumanInputAt, at)
      }
    } finally { l.close() }
  })

  test('delivery: last approval preserves the quick-reply grace period before the worker starts running', () => {
    const s = lead(2, { turnReviewOwner: 'human', completedDeliverables: [items[0]] })
    const working = markCardWorking(track(s), s, 10000, '继续核对', 'op-check')
    assert.equal(working.records[s.id].bucket, 'working')
    assert.equal(working.records[s.id].pendingDeliverables, undefined)
    // Only a parallel return after the send can now require approval during this grace period.
    const parallel = { ...s, completedDeliverables: [...s.completedDeliverables!, d('并行交付', 12000)] }
    const waiting = reconcileSessions(working, [parallel], { ...opts, now: 15000 }).store
    assert.deepEqual(waiting.records[s.id].pendingDeliverables?.map(d => d.subject), ['并行交付'])
    assert.equal(waiting.records[s.id].deliveryBase?.running, false)
    assert.equal(waiting.records[s.id].deliveryBase?.bucket, 'working')
    const approved = markCardDone(waiting, parallel, 16000)
    assert.deepEqual(Object.keys(approved.records[s.id].approvedDeliverables!), ['并行交付'])
    assert.equal(approved.records[s.id].bucket, 'working')
    assert.equal(approved.records[s.id].pendingReplyAt, 10000)
    assert.equal(approved.records[s.id].completedAt, null)
  })

  test('delivery: a circuit_broken cross-workspace dispatch clears stale child and running indicators', () => {
    const child = lead(3, { rawState: 'working', turnDispatchId: 'ctx_child', turnHasDispatchId: true,
      turnSenderRelation: 'coordinator', turnSenderSessionId: fx.id })
    const [owner, worker] = applyWorktreeHierarchy([lead(2), child], [{ agents: [{ orcaSessionId: fx.id,
      children: [{ state: 'working', dispatchId: 'ctx_child' }] }] }], [], 9000, [], [], new Map(), {
      runs: [], messages: [], dispatches: [{ id: 'ctx_child', creator_orca_session_id: fx.id,
        creator_dispatch_id: null, assignee_orca_session_id: child.id, completed_at: 8000, status: 'circuit_broken' }]
    })
    assert.equal(owner.activeChildCount, 0)
    assert.equal(worker.rawState, 'done')
    assert.equal(buildCards(reconcileSessions(emptyStore(), [owner, worker], opts).store, [owner, worker], []).counts.working, 0)
  })

  test('delivery: ledger reply_to and dispatch metadata outrank weaker CLI copies with identical IDs and matching subjects', () => {
    const request = { id: 'msg_1', type: 'handoff', created_at: 1500, from_handle: ref(1), to_handle: ref(2), subject: '核对' }
    const cli = { id: 'msg_2', type: 'status', created_at: 4500, from_handle: ref(2), to_handle: ref(1), subject: '核对' }
    const check = (fields: { reply_to?: string; dispatch_id?: string }) => applyWorktreeHierarchy([bot, fx], [],
      [request, cli], 9000, [], [], new Map(), { runs: [],
        messages: [{ ...cli, ...fields }, { ...cli, deliveryOnly: true }] }, delivHierarchy)[1].completedDeliverables
    assert.equal(check({ reply_to: 'msg_unrelated' }), undefined)
    assert.equal(check({ dispatch_id: 'ctx_1' }), undefined)
    assert.equal(check({ reply_to: request.id })?.[0].deliverableVersion, 'msg_1:msg_2:4500')
  })

  test('delivery: old suppressed and working classifications promote while legacy App3D confirmation stays closed', () => {
    const ready = { ...fx, completedDeliverables: items }
    for (const old of [track(lead(2)), track({ ...fx, isWorkspaceCoordinator: true })]) {
      const promoted = reconcileSessions(old, [ready], opts).store
      assert.equal(promoted.records[fx.id].bucket, 'review')
      assert.ok(!promoted.records[fx.id].suppressed)
      assert.equal(promoted.records[fx.id].pendingDeliverables?.length, 3)
      const lostEvidence = reconcileSessions(promoted, [fx], { ...opts, now: 72 * 3600000 }).store
      assert.equal(lostEvidence.records[fx.id].pendingDeliverables?.length, 3)
    }
    const proto3d = lead(8, { title: '三维原型主控' })
    const old = markCardDone(track(proto3d), proto3d, 7000)
    const current = { ...proto3d, completedDeliverables: [d('App3D', 6500)] }
    const migrated = reconcileSessions(old, [current], opts).store
    assert.equal(migrated.records[proto3d.id].bucket, 'done')
    assert.equal(migrated.records[proto3d.id].approvedDeliverables?.App3D.version, 'v-App3D')
    assert.equal(reconcileSessions(migrated, [current], opts).store.records[proto3d.id].pendingDeliverables, undefined)
  })

  test('delivery: approved and viewed versions survive compressed reload, bulk approval never swallows revisions', async () => {
    const s = lead(2, { completedDeliverables: items })
    let store = track(s)
    store = markCardViewed(store, s.id, buildCards(store, [s], []).cards[0].reviewVersion!, 9100)
    assert.equal(store.records[s.id].approvedDeliverables, undefined)
    const values = new Map<string, JsonValue>()
    const storage = { async get(key: string) { return values.get(key) ?? null },
      async set(key: string, value: JsonValue) { values.set(key, value) } }
    await createReviewStore(storage).saveStore(store)
    store = await createReviewStore(storage).loadStore()
    store = reconcileSessions(store, [s], opts).store
    const card = buildCards(store, [s], []).cards[0]
    assert.equal(card.viewed, true)
    assert.equal(card.viewedAt, 9100)
    assert.equal(store.records[s.id].pendingDeliverables?.length, 3)
    store = markCardDone(store, s, 9500)
    assert.equal(Object.keys(store.records[s.id].approvedDeliverables!).length, 3)
    assert.equal(store.records[s.id].pendingDeliverables, undefined)
    const newer = { ...s, completedDeliverables: [items[0], { ...items[1], deliverableVersion: 'revision', deliveredAt: 9600 }, items[2]] }
    store = reconcileSessions(store, [newer], { ...opts, now: 10000 }).store
    assert.equal(buildCards(store, [newer], []).cards[0].viewed, false)
    assert.deepEqual(store.records[s.id].pendingDeliverables?.map(d => d.deliverableVersion), ['revision'])
    store = markCardDone(store, newer, 10100)
    assert.equal(store.records[s.id].bucket, 'done')
    assert.equal(markCardViewed(store, s.id, 'invalid', 10101), store)
  })

  test('review: one approval resumes active work or children, retaining newer human summaries through background work', () => {
    for (const s of [fx, lead(2, { activeChildCount: 2 })]) {
      const current = { ...s, completedDeliverables: items }
      const store = track(current)
      assert.equal(store.records[s.id].bucket, 'review')
      const done = markCardDone(store, current, 9500)
      assert.equal(done.records[s.id].bucket, 'working')
      assert.equal(markCardViewed(done, s.id, 'stale', 9600), done)
    }
    const original = lead(2, { turnReviewOwner: 'human', lastAssistantMessage: '原来的人类回复' })
    const changed = { ...fx, lastAssistantMessage: '新进度', isWorkspaceCoordinator: true, completedDeliverables: [items[0]] }
    const overlaid = reconcileSessions(track(original), [changed], opts).store
    assert.equal(buildCards(overlaid, [changed], []).cards[0].replyPreview, '原来的人类回复')
  })
})

test('delivery: split items stay independent if item links temporarily disappear, unrelated later work cannot revise an old lead', () => {
  const pending = ['u101', 'u102'].map((uid, i) => ({
    deliverableKey: 'item:' + uid + ':msg_123', subject: uid, deliverableVersion: 'msg_123:status:1000',
    sourceKind: 'bot_handoff' as const, fromBotName: '总控', itemNumber: i + 101, deliveredAt: 1000
  }))
  const s = session({ turnReviewOwner: 'agent', completedDeliverables: pending })
  const opts = { now: 3000, seedExistingDoneOnFirstRun: false, includeBotDelegatedDeliverables: true }
  let store = reconcileSessions(emptyStore(), [s], opts).store
  store.records[s.id].approvedDeliverables = { [pending[0].deliverableKey]: { version: pending[0].deliverableVersion, approvedAt: 3100 } }
  store.records[s.id].pendingDeliverables = [pending[1]]
  const missing = { ...s, completedDeliverables: [{ ...pending[0], deliverableKey: 'msg_123' }] }
  store = reconcileSessions(store, [missing], opts).store
  assert.deepEqual(store.records[s.id].pendingDeliverables?.map(d => d.subject), ['u102'])
  const lead = { ...pending[0], deliverableKey: 'item:u108:ctx_108', deliverableVersion: 'ctx_108:5000:aaa',
    sourceKind: 'bot_item_lead' as const, deliveredAt: 5000 }
  const first = session({ turnReviewOwner: 'agent', turnDispatchId: 'ctx_108', completedDeliverables: [lead] })
  store = markCardDone(reconcileSessions(emptyStore(), [first], opts).store, first, 6000)
  const later = { ...first, turnDispatchId: 'ctx_109', completedDeliverables: [{ ...lead, deliverableVersion: 'ctx_108:5000:bbb' }] }
  assert.equal(reconcileSessions(store, [later], opts).store.records[first.id].pendingDeliverables, undefined)
  const revision = { ...later, turnDispatchId: 'ctx_108' }
  assert.equal(reconcileSessions(store, [revision], opts).store.records[first.id].bucket, 'review')
})

describe('default fail-closed: Bot delegated deliverables disabled by default', () => {
  const mkId = (i: number) => '33333333-3333-4333-8333-' + String(i).padStart(12, '0')
  const mkRef = (i: number) => 'orca_session_id:' + mkId(i)
  const defaultOpts = { now: 100_000, seedExistingDoneOnFirstRun: false }
  const botHome = (extra: Partial<LiveSession> = {}) => session({
    id: mkId(1), botName: '主控机器人', title: '主控机器人', repo: 'Bots', workspace: '主控机器人',
    paneKey: 'pane-bot', turnReviewOwner: 'human', turnSubmittedAt: 10_000, updatedAt: 95_000,
    lastAssistantMessage: '已完成汇总请查看', ...extra
  })

  test('default: multi-worker item dispatches stay suppressed when done and roll up under Bot while active', () => {
    const bot = botHome({ rawState: 'done' })
    const doneWorkers = [2, 3, 4].map(n => session({
      id: mkId(n), title: '批量盲测子工' + n, paneKey: 'pane-' + n, worktreeId: 'wt-batch',
      workspace: '研发工作区', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 80_000 + n * 1000,
      lastAssistantMessage: '盲测已回传上级', turnHasDispatchId: true, turnDispatchId: 'ctx_batch_' + n,
      turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id
    }))
    const activeWorker = session({
      id: mkId(5), title: '正在执行的子任务', paneKey: 'pane-5', worktreeId: 'wt-active',
      workspace: '插件工作区', rawState: 'working', turnReviewOwner: 'agent', updatedAt: 96_000,
      turnHasDispatchId: true, turnDispatchId: 'ctx_active_5',
      turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id
    })
    const bindings: ProjectBindings = {
      runs: [{ id: 'run_bot', coordinator_orca_session_id: bot.id }],
      items: [
        ...doneWorkers.map((w, i) => ({
          uid: 'item-batch', chat_id: bot.id, title: '通宵批量研发', number: 201,
          dispatchId: 'ctx_batch_' + (i + 2), handoffs: []
        })),
        { uid: 'item-active', chat_id: bot.id, title: '当前排障任务', number: 202,
          dispatchId: 'ctx_active_5', handoffs: [] }
      ],
      dispatches: [
        ...doneWorkers.map((w, i) => ({
          id: 'ctx_batch_' + (i + 2), status: 'completed', creator_orca_session_id: bot.id,
          creator_dispatch_id: null, assignee_orca_session_id: w.id,
          created_at: 20_000 + i * 1000, completed_at: 80_000 + (i + 2) * 1000, origin_ref: 'bot-item:item-batch'
        })),
        { id: 'ctx_active_5', status: 'dispatched', creator_orca_session_id: bot.id,
          creator_dispatch_id: null, assignee_orca_session_id: activeWorker.id,
          created_at: 96_000, completed_at: null, origin_ref: 'bot-item:item-active' }
      ],
      messages: doneWorkers.map((w, i) => ({
        id: 'msg_batch_' + (i + 2), type: 'worker_done', dispatch_id: 'ctx_batch_' + (i + 2),
        created_at: 80_000 + (i + 2) * 1000, body: '盲测结论已汇报总控'
      }))
    }
    const enriched = applyWorktreeHierarchy(
      [bot, ...doneWorkers, activeWorker],
      [{ repo: 'Bots', bot: '主控机器人', botHome: true, agents: [{ orcaSessionId: bot.id, paneKey: bot.paneKey }] }],
      [], 100_000, [], [], new Map(), bindings
    )
    for (const w of doneWorkers) {
      const hit = enriched.find(s => s.id === w.id)!
      assert.equal(hit.isTopLevelItemLead, undefined)
      assert.equal(hit.completedDeliverables, undefined)
    }
    const liveActive = enriched.find(s => s.id === activeWorker.id)!
    assert.equal(liveActive.isTopLevelItemLead, undefined)
    assert.equal(liveActive.isSupervisedWorker, true)
    assert.equal(liveActive.hasLiveParent, true)
    const liveBot = enriched.find(s => s.id === bot.id)!
    assert.equal(liveBot.activeChildCount, 1)
    assert.deepEqual(liveBot.activeChildIds, [activeWorker.id])

    const res = reconcileSessions(emptyStore(), enriched, defaultOpts)
    const board = buildCards(res.store, enriched, [])
    assert.deepEqual(board.counts, { review: 0, working: 1, done: 0 })
    assert.equal(board.cards[0].id, bot.id)
    assert.deepEqual(board.cards[0].activeChildren?.map(c => c.id), [activeWorker.id])
    for (const w of [...doneWorkers, activeWorker]) {
      assert.equal(res.store.records[w.id].suppressed, true)
    }
  })

  test('default: single worker-start --keep-open stays suppressed after worker_done, but later human follow-up enters review', () => {
    const bot = botHome()
    const worker = session({
      id: mkId(10), title: '补丁执行子工', paneKey: 'pane-10', worktreeId: 'wt-patch',
      workspace: '工作台', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 90_000,
      lastAssistantMessage: '补丁已落盘并回传总控', turnHasDispatchId: true, turnDispatchId: 'ctx_patch',
      turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id
    })
    const bindings: ProjectBindings = {
      runs: [{ id: 'run_bot', coordinator_orca_session_id: bot.id }],
      items: [{ uid: 'item-patch', chat_id: bot.id, title: '应用规则补丁', number: 203, dispatchId: 'ctx_patch', handoffs: [] }],
      dispatches: [{
        id: 'ctx_patch', status: 'completed', creator_orca_session_id: bot.id, creator_dispatch_id: null,
        assignee_orca_session_id: worker.id, created_at: 85_000, completed_at: 90_000, origin_ref: 'bot-item:item-patch'
      }],
      messages: [{ id: 'msg_patch', type: 'worker_done', dispatch_id: 'ctx_patch', created_at: 90_000, body: '已完成补丁' }]
    }
    const poll1 = applyWorktreeHierarchy([bot, worker], [], [], 95_000, [], [], new Map(), bindings)
    const st1 = reconcileSessions(emptyStore(), poll1, { ...defaultOpts, now: 95_000 }).store
    assert.equal(st1.records[worker.id].suppressed, true)
    assert.ok(!buildCards(st1, poll1, []).cards.some(c => c.id === worker.id))

    // User later opens the retained worker chat and sends a direct follow-up question.
    const humanFollowUp: LiveSession = {
      ...worker, rawState: 'done', prompt: '顺便帮我核对一下日志', turnReviewOwner: 'human',
      turnDeliveryId: 'human-turn-2', turnSubmittedAt: 102_000, lastDirectHumanSubmittedAt: 102_000,
      turnHasDispatchId: false, turnDispatchId: undefined, turnSenderRelation: undefined, turnSenderSessionId: undefined,
      lastAssistantMessage: '日志核对完毕，没有报错。', updatedAt: 105_000
    }
    const poll2 = applyWorktreeHierarchy([bot, humanFollowUp], [], [], 106_000, [], [], new Map(), bindings)
    const st2 = reconcileSessions(st1, poll2, { ...defaultOpts, now: 106_000 })
    const card = buildCards(st2.store, poll2, []).cards.find(c => c.id === worker.id)
    assert.equal(card?.bucket, 'review')
    assert.equal(card?.replyPreview, '日志核对完毕，没有报错。')
  })

  test('default: reused persistent coordinator --terminal dispatch stays out of review without disturbing parallel human work or mixed-interleave', () => {
    const bot = botHome()
    const coord = session({
      id: mkId(20), title: '业务主控调度台', paneKey: 'pane-20', worktreeId: 'wt-biz',
      workspace: '业务项目', rawState: 'done', turnReviewOwner: 'human', updatedAt: 91_000,
      prompt: '新建一个分析子会话拉取统计', turnSubmittedAt: 88_000, lastDirectHumanSubmittedAt: 88_000,
      lastAssistantMessage: '子会话正在拉取数据，完成后立刻汇总。'
    })
    const subChild = session({
      id: mkId(21), title: '数据复盘子会话', paneKey: 'pane-21', worktreeId: 'wt-biz-sub',
      workspace: '子任务区', rawState: 'working', turnReviewOwner: 'agent', updatedAt: 92_000
    })
    const bindings: ProjectBindings = {
      runs: [{ id: 'run_bot', coordinator_orca_session_id: bot.id }],
      items: [{ uid: 'item-clean', chat_id: bot.id, title: '清理磁盘目录', number: 204, dispatchId: 'ctx_clean', handoffs: [] }],
      dispatches: [{
        id: 'ctx_clean', status: 'completed', creator_orca_session_id: bot.id, creator_dispatch_id: null,
        assignee_orca_session_id: coord.id, created_at: 85_000, completed_at: 90_000, origin_ref: 'bot-item:item-clean'
      }],
      messages: [{ id: 'msg_clean', type: 'worker_done', dispatch_id: 'ctx_clean', created_at: 90_000, body: 'Cleaned old directories.' }]
    }
    // Coordinator has a completed Bot --terminal dispatch AND an active human task with 1 child -> stays working!
    const poll1 = applyWorktreeHierarchy(
      [bot, coord, subChild],
      [{ agents: [{ orcaSessionId: coord.id, paneKey: coord.paneKey, children: [{ orcaSessionId: subChild.id, state: 'working' }] }] }],
      [], 95_000, [], [], new Map(), bindings
    )
    const st1 = reconcileSessions(emptyStore(), poll1, { ...defaultOpts, now: 95_000 }).store
    const coordCard1 = buildCards(st1, poll1, []).cards.find(c => c.id === coord.id)
    assert.equal(coordCard1?.bucket, 'working')
    assert.deepEqual(coordCard1?.activeChildren?.map(c => c.id), [subChild.id])

    // Mixed-interleave protection: an unconfirmed human review on the coordinator survives a later Bot --terminal dispatch!
    const humanDone = { ...coord, updatedAt: 98_000, turnDeliveryId: 'human-d1', lastAssistantMessage: '统计复盘最终结论已出炉。' }
    const poll2 = applyWorktreeHierarchy([bot, humanDone, { ...subChild, rawState: 'done' }], [], [], 99_000, [], [], new Map(), bindings)
    const st2 = reconcileSessions(st1, poll2, { ...defaultOpts, now: 99_000 }).store
    assert.equal(buildCards(st2, poll2, []).cards.find(c => c.id === coord.id)?.bucket, 'review')

    const botInterleave: LiveSession = {
      ...humanDone, prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_bg',
      isDispatchedWorkerPrompt: true, turnReviewOwner: 'agent', turnDeliveryId: 'bot-d2',
      turnHasDispatchId: true, turnDispatchId: 'ctx_clean_2', turnSenderRelation: 'coordinator', turnSenderSessionId: bot.id,
      lastAssistantMessage: '后台磁盘任务已回传', updatedAt: 105_000
    }
    const poll3 = applyWorktreeHierarchy([bot, botInterleave], [], [], 106_000, [], [], new Map(), bindings)
    const st3 = reconcileSessions(st2, poll3, { ...defaultOpts, now: 106_000 }).store
    const preservedCard = buildCards(st3, poll3, []).cards.find(c => c.id === coord.id)
    assert.equal(preservedCard?.bucket, 'review')
    assert.equal(preservedCard?.replyPreview, '统计复盘最终结论已出炉。')
  })

  test('default: Bot cross-session question and handoff internal checks stay suppressed', () => {
    const bot = botHome()
    const peerMain = session({
      id: mkId(30), title: '治理常驻主控', paneKey: 'pane-30', worktreeId: 'wt-gov',
      workspace: '知识区', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 92_000,
      lastAssistantMessage: '已完成清理前核验并汇报总控'
    })
    const bindings: ProjectBindings = {
      runs: [{ id: 'run_bot', coordinator_orca_session_id: bot.id }],
      drivers: [{ id: bot.id, at: 10_000, human: 1 }],
      messages: [
        { id: 'msg_q1', type: 'question', from_handle: mkRef(1), to_handle: mkRef(30), subject: '清理前核验', created_at: 80_000 },
        { id: 'msg_r1', type: 'status', from_handle: mkRef(30), to_handle: 'run:run_bot', reply_to: 'msg_q1', body: '核验完毕', created_at: 92_000 }
      ]
    }
    const enriched = applyWorktreeHierarchy(
      [bot, peerMain],
      [{ repo: 'Bots', bot: '主控机器人', botHome: true, agents: [{ orcaSessionId: bot.id, paneKey: bot.paneKey }] }],
      [], 100_000, [], [], new Map(), bindings
    )
    assert.equal(enriched[1].completedDeliverables, undefined)
    const st = reconcileSessions(emptyStore(), enriched, defaultOpts).store
    assert.equal(st.records[peerMain.id].suppressed, true)
    assert.ok(!buildCards(st, enriched, []).cards.some(c => c.id === peerMain.id))
  })

  test('upgrade migration: clears persisted v0.2.0 bot_item_lead and bot_handoff cards while preserving human reviews, working state, preservedReview, blocked/waiting, manual reopen, and briefings', () => {
    const itemLead = session({ id: mkId(40), title: '旧子工卡', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 50_000, lastAssistantMessage: '旧子工输出' })
    const handoffCard = session({ id: mkId(41), title: '旧核验卡', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 40_000, lastAssistantMessage: '旧核验输出' })
    const reusedWorking = session({ id: mkId(42), title: '业务主控', rawState: 'done', activeChildCount: 1, turnReviewOwner: 'human', updatedAt: 91_000, lastAssistantMessage: '正在跑子任务' })
    const preservedHuman = session({ id: mkId(43), title: '混合插队主控', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 92_000, lastAssistantMessage: '后台回执' })
    const viewedHuman = session({ id: mkId(44), title: '已看本人对话', rawState: 'done', turnReviewOwner: 'human', turnDeliveryId: 'hd-44', updatedAt: 60_000, lastAssistantMessage: '本人提问已看回复' })
    const blockedWorker = session({ id: mkId(45), title: '阻塞子工', rawState: 'waiting', turnReviewOwner: 'agent', updatedAt: 93_000, lastAssistantMessage: '请授权继续' })
    const reopenedCard = session({ id: mkId(46), title: '手动重开主控', rawState: 'done', turnReviewOwner: 'agent', turnDeliveryId: 'mr-46', updatedAt: 70_000, lastAssistantMessage: '重开检查正文' })
    const corruptGhost = session({ id: mkId(47), title: '缺基线旧卡', rawState: 'done', turnReviewOwner: 'agent', updatedAt: 30_000, lastAssistantMessage: '历史日志' })
    const briefingCard = session({ id: mkId(48), title: '定时简报', rawState: 'done', turnReviewOwner: 'top_level_briefing', turnDeliveryId: 'br-48', updatedAt: 94_000, lastAssistantMessage: '早间简报已生成' })

    const makeDeliv = (key: string, kind: 'bot_item_lead' | 'bot_handoff', at: number) => ({
      deliverableKey: key, deliverableVersion: key + ':v1:' + at, subject: '内部交办', summary: '交办回传正文',
      deliveredAt: at, fromBotName: '主控机器人', fromBotSessionId: mkId(1), sourceKind: kind
    })
    const viewedVer = computeReviewVersion(viewedHuman.id, computeReplyVersion(viewedHuman), [])
    const v020Store: PersistedReviewStore = {
      version: 1, bootstrapped: true, delegationMigrationV3: true,
      records: {
        [itemLead.id]: {
          id: itemLead.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 50_000,
          lastReplyHash: hashText(itemLead.lastAssistantMessage), reviewSinceAt: 50_000, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 90_000,
          approvedDeliverables: { 'item:prev:ctx_prev': { version: 'ctx_prev:1000:msg_prev', approvedAt: 20_000 } },
          pendingDeliverables: [makeDeliv('item:u201:ctx_201', 'bot_item_lead', 50_000)],
          deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
        },
        [handoffCard.id]: {
          id: handoffCard.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 40_000,
          lastReplyHash: hashText(handoffCard.lastAssistantMessage), reviewSinceAt: 40_000, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 90_000,
          pendingDeliverables: [makeDeliv('msg_old_q', 'bot_handoff', 40_000)],
          deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
        },
        [reusedWorking.id]: {
          id: reusedWorking.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 91_000,
          lastReplyHash: hashText(reusedWorking.lastAssistantMessage), reviewSinceAt: 90_000, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 91_000,
          pendingDeliverables: [makeDeliv('item:u204:ctx_204', 'bot_item_lead', 90_000)],
          deliveryBase: { bucket: 'working', reviewSinceAt: null, running: true }
        },
        [preservedHuman.id]: {
          id: preservedHuman.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 92_000,
          lastReplyHash: hashText(preservedHuman.lastAssistantMessage), reviewSinceAt: 91_500, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 92_000,
          reviewOrigin: 'human',
          viewedVersion: 'r:stale-with-delivery',
          viewedAt: 91_800,
          preservedReview: {
            reviewSinceAt: 65_000, replyVersion: 'd:hd-43:orig', replyHash: hashText('用户未确认原回复'),
            replyPreview: '用户未确认原回复', deliveryId: 'hd-43', updatedAt: 65_000
          },
          pendingDeliverables: [makeDeliv('item:u205:ctx_205', 'bot_item_lead', 91_500)],
          deliveryBase: { bucket: 'review', suppressed: false, reviewSinceAt: 65_000, running: false }
        },
        [viewedHuman.id]: {
          id: viewedHuman.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 60_000,
          lastReplyHash: hashText(viewedHuman.lastAssistantMessage), reviewSinceAt: 60_000, reviewOrigin: 'human',
          reviewDeliveryId: 'hd-44', reviewReplyVersion: computeReplyVersion(viewedHuman),
          reviewReplyPreview: viewedHuman.lastAssistantMessage, viewedVersion: viewedVer, viewedAt: 61_000,
          completedAt: null, completedTurnAt: null, completedReplyHash: null, lastSeenAt: 90_000
        },
        [blockedWorker.id]: {
          id: blockedWorker.id, bucket: 'review', suppressed: false, lastRawState: 'waiting', lastUpdatedAt: 93_000,
          lastReplyHash: hashText(blockedWorker.lastAssistantMessage), reviewSinceAt: 93_000, reviewOrigin: 'decision',
          completedAt: null, completedTurnAt: null, completedReplyHash: null, lastSeenAt: 93_000,
          pendingDeliverables: [makeDeliv('item:u206:ctx_206', 'bot_item_lead', 90_000)],
          deliveryBase: { bucket: 'review', suppressed: false, reviewSinceAt: 93_000, running: false }
        },
        [reopenedCard.id]: {
          id: reopenedCard.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 70_000,
          lastReplyHash: hashText(reopenedCard.lastAssistantMessage), reviewSinceAt: 75_000, reviewOrigin: 'manual_reopen',
          manualReopenAt: 75_000, manualReopenDeliveryId: 'mr-46', manualReopenReplyHash: hashText(reopenedCard.lastAssistantMessage),
          completedAt: null, completedTurnAt: null, completedReplyHash: null, lastSeenAt: 90_000,
          pendingDeliverables: [makeDeliv('item:u207:ctx_207', 'bot_item_lead', 68_000)],
          deliveryBase: { bucket: 'review', suppressed: false, reviewSinceAt: 75_000, running: false }
        },
        [corruptGhost.id]: {
          id: corruptGhost.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 30_000,
          lastReplyHash: hashText(corruptGhost.lastAssistantMessage), reviewSinceAt: 30_000, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 90_000,
          pendingDeliverables: [makeDeliv('msg_ghost', 'bot_handoff', 30_000)]
        },
        [briefingCard.id]: {
          id: briefingCard.id, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: 94_000,
          lastReplyHash: hashText(briefingCard.lastAssistantMessage), reviewSinceAt: 94_000, completedAt: null,
          completedTurnAt: null, completedReplyHash: null, lastSeenAt: 94_000,
          pendingDeliverables: [makeDeliv('msg_old_brief', 'bot_handoff', 80_000)],
          deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
        }
      }
    }

    const sessions = [itemLead, handoffCard, reusedWorking, preservedHuman, viewedHuman, blockedWorker, reopenedCard, corruptGhost, briefingCard]
    const migrated = reconcileSessions(v020Store, sessions, defaultOpts)
    const board = buildCards(migrated.store, sessions, [])
    const byId = new Map(board.cards.map(c => [c.id, c]))

    // 1 & 2 & 8: leaked Bot deliverables cleanly suppressed; historical approvals retained!
    assert.equal(byId.has(itemLead.id), false)
    assert.equal(migrated.store.records[itemLead.id].suppressed, true)
    assert.equal(migrated.store.records[itemLead.id].pendingDeliverables, undefined)
    assert.equal(migrated.store.records[itemLead.id].approvedDeliverables?.['item:prev:ctx_prev']?.approvedAt, 20_000)
    assert.equal(byId.has(handoffCard.id), false)
    assert.equal(migrated.store.records[handoffCard.id].suppressed, true)
    assert.equal(byId.has(corruptGhost.id), false)
    assert.equal(migrated.store.records[corruptGhost.id].suppressed, true)

    // 3: reused persistent coordinator returns to working!
    assert.equal(byId.get(reusedWorking.id)?.bucket, 'working')
    assert.equal(migrated.store.records[reusedWorking.id].pendingDeliverables, undefined)

    // 4: preservedReview survives with original human preview, and stale delivery viewedVersion is cleared!
    assert.equal(byId.get(preservedHuman.id)?.bucket, 'review')
    assert.equal(byId.get(preservedHuman.id)?.replyPreview, '用户未确认原回复')
    assert.equal(byId.get(preservedHuman.id)?.viewed, false)
    assert.equal(migrated.store.records[preservedHuman.id].viewedVersion, undefined)

    // 5: pure human viewed card stays untouched (viewed + exact viewedAt)!
    assert.equal(byId.get(viewedHuman.id)?.bucket, 'review')
    assert.equal(byId.get(viewedHuman.id)?.viewed, true)
    assert.equal(byId.get(viewedHuman.id)?.viewedAt, 61_000)

    // 6: blocked/waiting worker remains pinned at top of review!
    assert.equal(board.cards[0].id, blockedWorker.id)
    assert.equal(board.cards[0].needsDecision, true)
    assert.equal(board.cards[0].bucket, 'review')

    // 7: manual reopen stays in review!
    assert.equal(byId.get(reopenedCard.id)?.bucket, 'review')
    assert.equal(migrated.store.records[reopenedCard.id].reviewOrigin, 'manual_reopen')

    // 9: genuine top_level_briefing is NOT falsely swallowed during migration!
    assert.equal(byId.get(briefingCard.id)?.bucket, 'review')
    assert.equal(byId.get(briefingCard.id)?.replyPreview, '早间简报已生成')
  })

  test('upgrade migration with default seedExistingDoneOnFirstRun=true preserves >10m briefings, missing-deliveryBase human replies, and survives an initial unverified poll across reload', () => {
    const now = 10_000_000
    const defaultSeedOpts = { now, seedExistingDoneOnFirstRun: true }
    const makeDeliv = (key: string, at: number) => ({
      deliverableKey: key, deliverableVersion: key + ':v1:' + at, subject: '旧交办', summary: '交办正文',
      deliveredAt: at, fromBotName: '主控机器人', fromBotSessionId: mkId(1), sourceKind: 'bot_handoff' as const
    })

    // Case A: v0.2.0 had a pending bot_handoff and later produced a top_level_briefing 120 minutes ago (deliveryBase was done+suppressed).
    const briefingOld = session({
      id: mkId(50), title: '晨间定时简报', rawState: 'done', turnReviewOwner: 'top_level_briefing',
      turnDeliveryId: 'br-50', updatedAt: now - 120 * 60_000, lastAssistantMessage: '120分钟前的定时简报正文'
    })
    // Case B: corrupt legacy record missing deliveryBase & reviewOrigin whose real owner is human 60 minutes ago.
    const missingBaseHuman = session({
      id: mkId(51), title: '缺基线本人对话', rawState: 'done', turnReviewOwner: 'human',
      turnDeliveryId: 'hm-51', updatedAt: now - 60 * 60_000, lastAssistantMessage: '60分钟前的本人有效回复'
    })
    // Control C: genuine agent worker from 120 minutes ago -> must STILL be suppressed cleanly, with migration flag cleared.
    const oldAgent = session({
      id: mkId(52), title: '旧代理子工', rawState: 'done', turnReviewOwner: 'agent',
      turnDeliveryId: 'ag-52', updatedAt: now - 120 * 60_000, lastAssistantMessage: '已回传上级'
    })

    const v020Store: PersistedReviewStore = {
      version: 1, bootstrapped: true, delegationMigrationV3: true,
      records: {
        [briefingOld.id]: {
          id: briefingOld.id, bucket: 'review', suppressed: false, lastRawState: 'done',
          lastUpdatedAt: briefingOld.updatedAt, lastReplyHash: hashText(briefingOld.lastAssistantMessage),
          reviewSinceAt: now - 150 * 60_000, completedAt: null, completedTurnAt: null, completedReplyHash: null,
          lastSeenAt: now - 10_000,
          pendingDeliverables: [makeDeliv('msg_br_old', now - 150 * 60_000)],
          deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
        },
        [missingBaseHuman.id]: {
          id: missingBaseHuman.id, bucket: 'review', suppressed: false, lastRawState: 'done',
          lastUpdatedAt: missingBaseHuman.updatedAt, lastReplyHash: hashText(missingBaseHuman.lastAssistantMessage),
          reviewSinceAt: missingBaseHuman.updatedAt, completedAt: null, completedTurnAt: null, completedReplyHash: null,
          lastSeenAt: now - 10_000,
          pendingDeliverables: [makeDeliv('msg_hm_old', now - 90 * 60_000)]
        },
        [oldAgent.id]: {
          id: oldAgent.id, bucket: 'review', suppressed: false, lastRawState: 'done',
          lastUpdatedAt: oldAgent.updatedAt, lastReplyHash: hashText(oldAgent.lastAssistantMessage),
          reviewSinceAt: oldAgent.updatedAt, completedAt: null, completedTurnAt: null, completedReplyHash: null,
          lastSeenAt: now - 10_000,
          pendingDeliverables: [makeDeliv('msg_ag_old', oldAgent.updatedAt)],
          deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
        }
      }
    }

    // Direct upgrade poll (ledger readable immediately):
    const direct = reconcileSessions(v020Store, [briefingOld, missingBaseHuman, oldAgent], defaultSeedOpts)
    const directCards = new Map(buildCards(direct.store, [briefingOld, missingBaseHuman, oldAgent], []).cards.map(c => [c.id, c]))
    assert.equal(directCards.get(briefingOld.id)?.bucket, 'review')
    assert.equal(directCards.get(briefingOld.id)?.replyPreview, '120分钟前的定时简报正文')
    assert.equal(direct.store.records[briefingOld.id].migratedFromDeliveryOverlay, undefined)
    assert.equal(directCards.get(missingBaseHuman.id)?.bucket, 'review')
    assert.equal(directCards.get(missingBaseHuman.id)?.replyPreview, '60分钟前的本人有效回复')
    assert.equal(direct.store.records[missingBaseHuman.id].migratedFromDeliveryOverlay, undefined)
    assert.equal(directCards.has(oldAgent.id), false)
    assert.equal(direct.store.records[oldAgent.id].suppressed, true)
    assert.equal(direct.store.records[oldAgent.id].migratedFromDeliveryOverlay, undefined)

    // Case C: First poll after upgrade hits unreadable ledger (`unverified`), persists & reloads, then second poll recovers:
    const unverifiedList = [briefingOld, missingBaseHuman, oldAgent].map(s => ({ ...s, turnReviewOwner: 'unverified' as const }))
    const poll1 = reconcileSessions(v020Store, unverifiedList, defaultSeedOpts).store
    assert.equal(poll1.records[briefingOld.id].pendingDeliverables, undefined)
    assert.equal(poll1.records[briefingOld.id].migratedFromDeliveryOverlay, true)
    assert.equal(poll1.records[missingBaseHuman.id].migratedFromDeliveryOverlay, true)

    const reloaded = normalizeStore(JSON.parse(JSON.stringify(poll1)))
    assert.equal(reloaded.records[briefingOld.id].migratedFromDeliveryOverlay, true)
    assert.equal(reloaded.records[missingBaseHuman.id].migratedFromDeliveryOverlay, true)

    const poll2 = reconcileSessions(reloaded, [briefingOld, missingBaseHuman, oldAgent], { now: now + 5_000, seedExistingDoneOnFirstRun: true })
    const recoveredCards = new Map(buildCards(poll2.store, [briefingOld, missingBaseHuman, oldAgent], []).cards.map(c => [c.id, c]))
    assert.equal(recoveredCards.get(briefingOld.id)?.bucket, 'review')
    assert.equal(recoveredCards.get(missingBaseHuman.id)?.bucket, 'review')
    assert.equal(recoveredCards.has(oldAgent.id), false)
    assert.equal(poll2.store.records[briefingOld.id].migratedFromDeliveryOverlay, undefined)
    assert.equal(poll2.store.records[missingBaseHuman.id].migratedFromDeliveryOverlay, undefined)
    assert.equal(poll2.store.records[oldAgent.id].migratedFromDeliveryOverlay, undefined)
  })

  test('remote paired sessions stay fail-closed when showRemoteUnverified is false and support full lifecycle when opted in', () => {
    const now = 2_000_000
    const localDone = session({
      id: 'local-human',
      rawState: 'done',
      turnReviewOwner: 'human',
      title: '本机任务',
      lastAssistantMessage: '本机回复',
      updatedAt: now - 1000
    })
    const remoteBlocked: LiveSession = {
      ...session({
        id: 'env:studio-mac/r-blocked',
        rawState: 'blocked',
        title: '远端阻塞',
        lastAssistantMessage: '需要确认',
        updatedAt: now - 500
      }),
      turnReviewOwner: undefined,
      host: 'studio-mac',
      ownership: 'remote-unverified'
    }
    const remoteDone: LiveSession = {
      ...session({
        id: 'env:studio-mac/r-done',
        rawState: 'done',
        title: '远端助手',
        chatTitle: '真实支线标题',
        lastAssistantMessage: '远端结论',
        updatedAt: now - 500
      }),
      turnReviewOwner: undefined,
      host: 'studio-mac',
      ownership: 'remote-unverified'
    }
    const remoteWorker: LiveSession = {
      ...session({
        id: 'env:studio-mac/r-worker',
        rawState: 'done',
        title: '远端子工',
        lastAssistantMessage: '回报完成',
        updatedAt: now - 500
      }),
      turnReviewOwner: undefined,
      host: 'studio-mac',
      ownership: 'remote-unverified',
      isSupervisedWorker: true
    }

    const list = [localDone, remoteBlocked, remoteDone, remoteWorker]
    const off = reconcileSessions(emptyStore(), list, {
      now,
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: false
    })
    assert.equal(off.store.records[remoteBlocked.id], undefined)
    assert.equal(off.store.records[remoteDone.id], undefined)
    assert.equal(off.newlyInReview.some((s) => s.host === 'studio-mac'), false)
    const builtOff = buildCards(off.store, list, [], { showRemoteUnverified: false })
    assert.deepEqual(builtOff.cards.map((c) => c.id), ['local-human'])
    assert.equal(builtOff.hiddenRemoteCount, 3)

    const on = reconcileSessions(off.store, list, {
      now: now + 1000,
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: true
    })
    const builtOn = buildCards(on.store, list, [], { showRemoteUnverified: true })
    assert.equal(builtOn.hiddenRemoteCount, 0)
    assert.deepEqual(builtOn.cards.map((c) => c.id), ['env:studio-mac/r-blocked', 'env:studio-mac/r-done', 'local-human'])
    assert.equal(builtOn.cards.find((c) => c.id === remoteDone.id)?.title, '真实支线标题')
    assert.equal(builtOn.cards.find((c) => c.id === remoteWorker.id), undefined)

    // Turning off again preserves frozen remote records without throwing or mutating them.
    const backOff = reconcileSessions(on.store, list, {
      now: now + 2000,
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: false
    })
    assert.equal(backOff.store.records[remoteDone.id]?.bucket, 'review')
    assert.equal(backOff.store.records[remoteDone.id]?.lastSeenAt, now + 2000)
  })

  test('cold-start poll containing only hidden remote sessions does not mark store bootstrapped before local sessions arrive', () => {
    const now = 900_000
    const remoteHidden: LiveSession = {
      ...session({
        id: 'env:studio-mac/r-only',
        rawState: 'done',
        title: '远端历史会话',
        lastAssistantMessage: '远端历史内容',
        updatedAt: now - 5_000
      }),
      turnReviewOwner: undefined,
      host: 'studio-mac',
      ownership: 'remote-unverified'
    }
    const localRecent: LiveSession = session({
      id: 'local-hist',
      rawState: 'done',
      title: '本机首次启用历史对话',
      lastAssistantMessage: '历史回复',
      updatedAt: now - 30_000
    })

    // Poll 1: only hidden remote sessions arrive on an empty store -> bootstrapped MUST stay false!
    const p1 = reconcileSessions(emptyStore(), [remoteHidden], {
      now,
      seedExistingDoneOnFirstRun: true,
      showRemoteUnverified: false
    })
    assert.equal(p1.store.bootstrapped, false)
    assert.equal(Object.keys(p1.store.records).length, 0)

    // Poll 2: local sessions arrive -> still treated as first run so historical done chat is seeded into `done`, not `review`!
    const p2 = reconcileSessions(p1.store, [localRecent, remoteHidden], {
      now: now + 1000,
      seedExistingDoneOnFirstRun: true,
      showRemoteUnverified: false
    })
    assert.equal(p2.store.bootstrapped, true)
    assert.equal(p2.store.records['local-hist']?.bucket, 'done')
    assert.equal(p2.newlyInReview.length, 0)
  })

  test('win32 ledger adaptation: data root resolution, platform gate, file URI formatting, and fail-closed on missing DB', async () => {
    assert.equal(isSupportedLedgerPlatform('darwin'), true)
    assert.equal(isSupportedLedgerPlatform('win32'), true)
    assert.equal(isSupportedLedgerPlatform('linux'), false)

    assert.equal(
      resolveOrcaDataRoot('darwin', {}, '/Users/demo'),
      path.join('/Users/demo', 'Library', 'Application Support', 'orca')
    )
    assert.equal(
      resolveOrcaDataRoot('win32', { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'C:\\Users\\demo'),
      path.join('C:\\Users\\demo\\AppData\\Roaming', 'orca')
    )
    assert.equal(
      resolveOrcaDataRoot('win32', { APPDATA: '   ' }, 'C:\\Users\\demo'),
      path.join('C:\\Users\\demo', 'AppData', 'Roaming', 'orca')
    )
    assert.equal(resolveOrcaDataRoot('linux', {}, '/home/demo'), null)

    const samplePath = process.platform === 'win32'
      ? 'C:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-domain.db'
      : '/tmp/orca dir#1/agent-session-domain.db'
    const uri = sqliteImmutableUri(samplePath)
    assert.match(uri, /^file:\/\/\/.*\?mode=ro&immutable=1$/)
    if (process.platform === 'win32') {
      assert.equal(uri, 'file:///C:/Users/demo/AppData/Roaming/orca/agent-session-domain.db?mode=ro&immutable=1')
    }

    const sId = '33333333-3333-4333-8333-000000000001'
    const liveSess = session({
      id: sId,
      rawState: 'working',
      prompt: 'Windows 本地测试',
      turnReviewOwner: undefined
    })

    // Unsupported platform (linux) stays fail-closed -> unverified without querying.
    let linuxCalled = false
    const linuxReader = createTurnOwnerReader({
      platform: 'linux',
      readReceiptsFn: async () => {
        linuxCalled = true
        return { ok: true, rows: [] }
      }
    })
    const [linuxOut] = await linuxReader([liveSess])
    assert.equal(linuxOut.turnReviewOwner, 'unverified')
    assert.equal(linuxCalled, false)

    // win32 with missing/unreadable DB stays fail-closed -> unverified (never guesses).
    const missingDb = path.join(tmpdir(), 'orca-rb-nonexistent-win32-' + Date.now() + '.db')
    const missingReader = createTurnOwnerReader({ dbPath: missingDb, platform: 'win32' })
    const [missingOut] = await missingReader([liveSess])
    assert.equal(missingOut.turnReviewOwner, 'unverified')

    // win32 project binding reader returns empty on linux and allows win32.
    let bindingReadCalled = false
    const linuxBindings = await createProjectBindingReader({
      platform: 'linux',
      domainDbPath: missingDb,
      orchestrationDbPath: missingDb,
      readRowsFn: async () => {
        bindingReadCalled = true
        return []
      }
    })([sId], [sId])
    assert.deepEqual(linuxBindings, { runs: [], messages: [] })
    assert.equal(bindingReadCalled, false)
  })
})
