import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import {
  applyBotChatTitles,
  applyWorktreeHierarchy,
  buildBotChatTitleMap,
  buildChatFocusCandidates,
  createOrcaCliAdapter,
  extractSessionIdFromPaneKey,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  parseRemoteEnvironmentNames,
  parseSavedEnvironments,
  parseDelegatedLaunchPrompt,
  parseInterAgentPrompt,
  parseScopedSessionId,
  pickOrcaComputerApp,
  pickWorkspaceIdForSession,
  raceWithTimeout,
  scopedSessionId,
  sessionDisplayTitle,
  shouldFallbackToNextClickCandidate,
  shouldRetryClickWithRestoreWindow,
  TIMEOUT,
  withEnvironment
} from './orcaCli'
import {
  buildCards,
  compactReply,
  emptyStore,
  isRemoteUnverified,
  markCardDone,
  markCardWorking,
  parseHiddenWorkspaces,
  reconcileSessions,
  reopenCardToReview,
  sessionOwnership
} from './state'
import { WINDOWS_UIA_FOCUS_SCRIPT } from './uiaFocus'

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

  test('subordinate dispatched worker finishing goes to done while blocked subordinate surfaces in review', () => {
    const workerRunning = session({ id: 'sub-1', rawState: 'working', hasLiveParent: true, updatedAt: 1000 })
    const s1 = reconcileSessions(emptyStore(), [workerRunning], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(s1.store.records['sub-1'].bucket, 'working')

    // Subordinate finishes and hands back to live coordinator -> should NOT spam user review queue.
    const workerDone = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 2000, lastAssistantMessage: '已交卷' })
    const s2 = reconcileSessions(s1.store, [workerDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(s2.store.records['sub-1'].bucket, 'done')
    assert.equal(s2.newlyInReview.length, 0)

    // Subordinate hits permission block -> MUST surface in review immediately.
    const workerBlocked = session({ id: 'sub-1', rawState: 'blocked', hasLiveParent: true, updatedAt: 3000 })
    const s3 = reconcileSessions(s2.store, [workerBlocked], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(s3.store.records['sub-1'].bucket, 'review')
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
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'working', updatedAt: 1_005_000 })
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
    assert.equal(r1.store.records[leadId].bucket, 'working')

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
          updatedAt: 1_650_000,
          lastAssistantMessage: '官网主控已经按清单完成合流。'
        }),
        session({
          id: siteId,
          paneKey: 'p-site',
          workspace: '文档站',
          title: '文档站改版盘点',
          rawState: 'done',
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
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'done', updatedAt: 2_005_000 })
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
        session({ id: workerCoordId, paneKey: 'p-wc', title: '路由模块主控', rawState: 'done', updatedAt: 3_084_000 }),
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
    const sub = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 1000 })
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
          updatedAt: now - 2000,
          lastAssistantMessage: '测试环境已保留，结果已交给主控。'
        }),
        session({
          id: preambleWorkerId,
          paneKey: 'p-pw',
          workspace: '运维脚本',
          title: '隔离验收工具升级任务',
          rawState: 'done',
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
        session({ id: subCoordId, paneKey: `structured-agent-session-${subCoordId}:new-sub`, workspace: '后端接口服务', title: '多路集成测试协调者', rawState: 'done', updatedAt: 10_010_000 }),
        session({ id: leafWorkerId, paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`, workspace: '后端接口服务', title: '独立代码审查工', rawState: 'working', updatedAt: 10_020_000 })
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
    assert.equal(r1.store.records[subCoordId].bucket, 'working')
    assert.equal(r1.store.records[leafWorkerId].bucket, 'working')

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
          updatedAt: 10_100_000,
          lastAssistantMessage: '已向总控助手回传完整结果。'
        }),
        session({
          id: leafWorkerId,
          paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
          workspace: '后端接口服务',
          title: '独立代码审查工',
          rawState: 'done',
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
        session({ id: workerId, paneKey: 'p-w', title: '演示文稿子工', rawState: 'done', updatedAt: 11_090_000 }),
        session({ id: subLeafId, paneKey: 'p-leaf', title: '孙子工', rawState: 'done', updatedAt: 11_080_000 })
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
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_300_000 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_300_000 })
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

  test('remote environment helpers scope ids, parse env list, and append --environment flags', () => {
    assert.equal(scopedSessionId('abc-123'), 'abc-123')
    assert.equal(scopedSessionId('abc-123', 'local'), 'abc-123')
    assert.equal(scopedSessionId('abc-123', 'studio-mac'), 'env:studio-mac/abc-123')
    assert.deepEqual(parseScopedSessionId('abc-123'), { rawId: 'abc-123' })
    assert.deepEqual(parseScopedSessionId('env:studio-mac/abc-123'), { environment: 'studio-mac', rawId: 'abc-123' })
    assert.equal(formatSessionRef('env:studio-mac/abc-123'), 'orca_session_id:abc-123')
    assert.deepEqual(withEnvironment(['agent', 'list', '--json'], undefined), ['agent', 'list', '--json'])
    assert.deepEqual(withEnvironment(['agent', 'list', '--json'], 'studio-mac'), [
      'agent',
      'list',
      '--json',
      '--environment',
      'studio-mac'
    ])
    assert.deepEqual(
      parseRemoteEnvironmentNames({
        environments: [
          { name: 'local' },
          { name: 'studio-mac' },
          { name: '' },
          { name: 'studio-mac' },
          { name: ' win-box ' }
        ]
      }),
      ['studio-mac', 'win-box']
    )
  })

  test('remote sessions keep their host tag through per-environment hierarchy enrichment', () => {
    const remoteSessions: LiveSession[] = [
      session({
        id: 'env:studio-mac/11111111-1111-4111-8111-111111111111',
        worktreeId: 'folder:22222222-2222-4222-8222-222222222222',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-11111111-1111-4111-8111-111111111111:conv-1',
        host: 'studio-mac'
      })
    ]
    const enriched = applyWorktreeHierarchy(
      remoteSessions,
      [
        {
          worktreeId: 'folder:22222222-2222-4222-8222-222222222222',
          repo: 'Bots',
          bot: 'demo-bot',
          displayName: 'demo-bot',
          agents: [
            {
              orcaSessionId: '11111111-1111-4111-8111-111111111111',
              paneKey: 'structured-agent-session-11111111-1111-4111-8111-111111111111:conv-1',
              state: 'done',
              children: []
            }
          ]
        }
      ],
      [],
      Date.now() - 1000
    )
    assert.equal(enriched[0].host, 'studio-mac')
    assert.equal(enriched[0].botName, 'demo-bot')
    assert.equal(enriched[0].activeChildCount, 0)
  })

  test('pickOrcaComputerApp resolves the Orca desktop app on Windows/macOS and pickWorkspaceIdForSession matches local or folder workspaces', () => {
    const apps = [
      { name: 'Feishu', bundleId: 'Feishu', isRunning: true },
      { name: 'Orca', bundleId: 'Orca', isRunning: true }
    ]
    assert.equal(pickOrcaComputerApp(apps, 'win32'), 'Orca')
    assert.equal(pickOrcaComputerApp(apps, 'darwin'), 'com.stablyai.orca')
    assert.equal(pickOrcaComputerApp([], 'win32'), 'Orca')

    const workspaces = [
      { id: 'identity:wt2:local:abc', name: 'main', project: 'demo', path: '/repo', hostId: 'local' }
    ]
    assert.equal(
      pickWorkspaceIdForSession({ worktreeId: 'identity:wt2:local:abc', workspace: 'main', repo: 'demo' }, workspaces),
      'identity:wt2:local:abc'
    )
    assert.equal(
      pickWorkspaceIdForSession({ worktreeId: 'folder:remote-folder', workspace: 'demo-bot', repo: 'Bots' }, workspaces),
      'folder:remote-folder'
    )
    assert.equal(
      pickWorkspaceIdForSession({ worktreeId: 'remote::/path', workspace: 'other', repo: 'other' }, workspaces),
      null
    )

    // Bot chat tabs show a summary suffix (`<title>, 支线聊天：…`) instead of `关闭选项卡`.
    const botTabTree = '141 sortable 日常统筹主聊天, 支线聊天：与此 bot 讨论另一个话题'
    assert.deepEqual(findChatElementInTree(botTabTree, '日常统筹主聊天'), { index: 141, via: 'tab' })
  })

  test('bot chat titles map to scoped session ids and drive focus candidates and duplicate tab matching', () => {
    const remoteChats = [
      { id: '11111111-1111-4111-8111-111111111111', title: '调研短信/来电转发飞书方案', home: false, closed: false },
      { id: '22222222-2222-4222-8222-222222222222', title: 'Home', home: true, closed: false },
      { id: '33333333-3333-4333-8333-333333333333', title: '', home: false, closed: false }
    ]
    const titleMap = buildBotChatTitleMap(remoteChats, 'studio-mac')
    assert.equal(
      titleMap.get('env:studio-mac/11111111-1111-4111-8111-111111111111'),
      '调研短信/来电转发飞书方案'
    )
    assert.equal(titleMap.get('env:studio-mac/22222222-2222-4222-8222-222222222222'), 'Home')
    assert.equal(titleMap.size, 2)
    assert.equal(buildBotChatTitleMap(remoteChats, undefined).get('11111111-1111-4111-8111-111111111111'), '调研短信/来电转发飞书方案')

    // Remote bot sessions (all titled `demo-bot` by agent list) get their real chat title attached.
    const remoteSessions: LiveSession[] = [
      session({
        id: 'env:studio-mac/11111111-1111-4111-8111-111111111111',
        title: 'demo-bot',
        workspace: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac'
      }),
      session({
        id: 'env:studio-mac/22222222-2222-4222-8222-222222222222',
        title: 'demo-bot',
        workspace: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac'
      }),
      session({ id: 'env:studio-mac/99999999-9999-4999-8999-999999999999', title: 'demo-bot', workspace: 'demo-bot', botName: 'demo-bot', host: 'studio-mac' })
    ]
    const withTitles = applyBotChatTitles(remoteSessions, remoteChats, 'studio-mac')
    assert.equal(withTitles[0].chatTitle, '调研短信/来电转发飞书方案')
    assert.equal(withTitles[0].title, 'demo-bot')
    assert.equal(withTitles[1].chatTitle, 'Home')
    assert.equal(withTitles[2].chatTitle, undefined)

    // Candidate order: real chat title first, deduped fallbacks (activityTitle, title, botName, workspace).
    assert.deepEqual(
      buildChatFocusCandidates({
        chatTitle: '调研短信/来电转发飞书方案',
        activityTitle: '',
        title: 'demo-bot',
        botName: 'demo-bot',
        workspace: 'demo-bot'
      }),
      ['调研短信/来电转发飞书方案', 'demo-bot']
    )
    // Home maps to the UI label `主聊天` first, keeping `Home` as fallback.
    assert.deepEqual(
      buildChatFocusCandidates({ chatTitle: 'Home', title: 'demo-bot', botName: 'demo-bot', workspace: 'demo-bot' }),
      ['主聊天', 'Home Chat', 'Home', 'demo-bot']
    )
    // Without a chat title, old fallback order is preserved.
    assert.deepEqual(
      buildChatFocusCandidates({
        title: '登录鉴权中间件重构',
        activityTitle: '接口迁移',
        botName: undefined,
        workspace: '后端接口服务'
      }),
      ['接口迁移', '登录鉴权中间件重构', '后端接口服务']
    )
    assert.equal(sessionDisplayTitle({ chatTitle: '调研短信/来电转发飞书方案', title: 'demo-bot', workspace: 'demo-bot' }), '调研短信/来电转发飞书方案')
    assert.equal(sessionDisplayTitle({ chatTitle: 'Home', title: 'demo-bot', workspace: 'demo-bot' }), 'demo-bot')
    assert.equal(sessionDisplayTitle({ title: '', workspace: 'demo-bot' }), 'demo-bot')

    // Several tabs share the generic `demo-bot` title; the real chat title selects the exact tab,
    // and matching a generic name returns all duplicate tab candidates (already ordered by index).
    const duplicateTabs = [
      '131 sortable demo-bot 关闭选项卡 demo-bot',
      '137 sortable 调研短信/来电转发飞书方案, 支线聊天：与此 bot 讨论另一个话题',
      '143 sortable 启动好了跟我说, 支线聊天：与此 bot 讨论另一个话题'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(duplicateTabs, '调研短信/来电转发飞书方案'), { index: 137, via: 'tab' })
    assert.deepEqual(findChatElementsInTree(duplicateTabs, 'demo-bot'), [{ index: 131, via: 'tab' }])
    assert.deepEqual(findChatElementsInTree(duplicateTabs, '启动好了跟我说'), [{ index: 143, via: 'tab' }])
  })

  test('raceWithTimeout resolves TIMEOUT or the value and rethrows errors', async () => {
    assert.equal(
      await raceWithTimeout(new Promise<number>((resolve) => setTimeout(() => resolve(7), 5)), 100),
      7
    )
    assert.equal(
      await raceWithTimeout(new Promise<number>((resolve) => setTimeout(() => resolve(7), 80)), 10),
      TIMEOUT
    )
    let rejected = false
    try {
      await raceWithTimeout(Promise.reject(new Error('boom')), 100)
    } catch (err) {
      rejected = (err as Error).message === 'boom'
    }
    assert.equal(rejected, true)
  })

  test('remote focusSession has a total time budget, tries only the primary chat title, and fails fast when snapshots time out', async () => {
    const calls: string[][] = []
    const slowComputer = async (args: string[]): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
      calls.push(args)
      if (args[0] === 'computer' && args[1] === 'list-apps') {
        return { ok: true, result: { apps: [{ name: 'Orca', bundleId: 'Orca', isRunning: true }] } }
      }
      if (args[0] === 'computer' && args[1] === 'get-app-state') {
        // Simulate a hung accessibility snapshot that ignores its CLI timeout.
        return new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'Computer use timed out' }), 4000))
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return { ok: true, result: { focused: false } }
      }
      return { ok: true, result: { workspaces: [] } }
    }
    const opened: string[] = []
    const adapter = createOrcaCliAdapter({
      log: () => {},
      runJson: slowComputer,
      host: {
        listWorkspaces: async () => [
          {
            id: 'folder:remote-folder',
            kind: 'folder',
            name: 'demo-bot',
            project: null,
            path: '/Users/demo/.orca/bots/demo-bot'
          }
        ],
        openWorkspace: async (workspaceId) => {
          opened.push(workspaceId)
        }
      },
      focusBudgetMs: 900,
      tabFocusBudgetMs: 500
    })
    const remoteSession: LiveSession = session({
      id: 'env:studio-mac/11111111-1111-4111-8111-111111111111',
      kind: 'chat',
      title: 'demo-bot',
      workspace: 'demo-bot',
      worktreeId: 'folder:remote-folder',
      botName: 'demo-bot',
      host: 'studio-mac',
      chatTitle: '调研短信/来电转发飞书方案'
    })
    const started = Date.now()
    const res = await adapter.focusSession(remoteSession)
    const elapsed = Date.now() - started
    assert.equal(res.ok, true)
    assert.match(res.message || '', /超时/)
    assert.equal(opened.length, 1)
    assert.ok(elapsed < 1500, `focusSession should honor its ~900ms budget, took ${elapsed}ms`)
    // Only the primary real chat title is tried; `demo-bot` / activity / workspace fallbacks are not looped.
    const snapshots = calls.filter((a) => a[0] === 'computer' && a[1] === 'get-app-state')
    assert.equal(snapshots.length, 1)
    assert.ok(snapshots[0].some((arg) => arg.includes('调研短信/来电转发飞书方案')))
    assert.equal(calls.some((a) => a[0] === 'computer' && a[1] === 'click'), false)
  })

  test('tryClickNativeChat fails fast on a failed snapshot and caches computer list-apps failures', async () => {
    const calls: string[][] = []
    let listAppsCalls = 0
    const adapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 2000,
      runJson: async (args) => {
        calls.push(args)
        if (args[0] === 'computer' && args[1] === 'list-apps') {
          listAppsCalls += 1
          return { ok: false, error: 'list-apps failed' }
        }
        if (args[0] === 'computer' && args[1] === 'get-app-state') {
          return {
            ok: false,
            error: 'Command failed: orca computer get-app-state --app Orca --query=demo'
          }
        }
        return { ok: true, result: null }
      }
    })
    const first = await adapter.focusNativeChatTab('一个很长很长的对话标签标题')
    assert.equal(first.ok, false)
    // Failed snapshot ends the attempt: no per-prefix query retries.
    assert.equal(calls.filter((a) => a[1] === 'get-app-state' && a[0] === 'computer').length, 1)
    assert.equal(calls.some((a) => a[1] === 'click'), false)
    assert.equal(listAppsCalls, 1)
    // Second call reuses the cached list-apps failure instead of waiting another 2.5s.
    await adapter.focusNativeChatTab('另一个对话标题')
    assert.equal(listAppsCalls, 1)
    assert.equal(calls.filter((a) => a[1] === 'get-app-state' && a[0] === 'computer').length, 2)
  })

  test('tryClickNativeChat stops at its deadline even if the CLI runner hangs and reports timedOut', async () => {
    const adapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 300,
      runJson: async (args) => {
        if (args[0] === 'computer' && args[1] === 'list-apps') {
          return { ok: true, result: { apps: [{ name: 'Orca', bundleId: 'Orca', isRunning: true }] } }
        }
        return new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: {} }), 2000))
      }
    })
    const started = Date.now()
    const res = await adapter.focusNativeChatTab('挂起的标签')
    const elapsed = Date.now() - started
    assert.equal(res.ok, false)
    assert.equal(res.timedOut, true)
    assert.ok(elapsed < 900, `tab focus should time out near 300ms, took ${elapsed}ms`)
  })

  test('tryClickNativeChat uses the fast UIA path first and skips slow computer snapshots on success', async () => {
    const calls: string[][] = []
    const uiaCalls: { title: string; timeoutMs: number }[] = []
    const adapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 6000,
      runJson: async (args) => {
        calls.push(args)
        return { ok: false, error: 'snapshot should not be called' }
      },
      runUiaFocus: async (title, timeoutMs) => {
        uiaCalls.push({ title, timeoutMs })
        return { ok: true, via: 'tab' }
      }
    })
    const res = await adapter.focusNativeChatTab('测试会话', { initialDelayMs: 0 })
    assert.equal(res.ok, true)
    assert.equal(res.via, 'tab')
    assert.equal(uiaCalls.length, 1)
    assert.equal(uiaCalls[0].title, '测试会话')
    assert.ok(uiaCalls[0].timeoutMs > 3000)
    assert.equal(calls.length, 0, 'no orca computer snapshot/click should run after UIA succeeded')
  })

  test('tryClickNativeChat reports already-active chat without invoking computer snapshots', async () => {
    const calls: string[][] = []
    const adapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 4000,
      runJson: async (args) => {
        calls.push(args)
        return { ok: false, error: 'unexpected' }
      },
      runUiaFocus: async () => ({ ok: true, via: 'tab', alreadyActive: true, elapsedMs: 300 })
    })
    const res = await adapter.focusNativeChatTab('主聊天')
    assert.equal(res.ok, true)
    assert.equal(res.via, 'tab')
    assert.equal(calls.length, 0)
  })

  test('tryClickNativeChat falls back to the computer snapshot when UIA finds no element, but not when it times out', async () => {
    const calls: string[][] = []
    const adapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 5000,
      runJson: async (args) => {
        calls.push(args)
        if (args[0] === 'computer' && args[1] === 'list-apps') {
          return { ok: true, result: { apps: [{ name: 'Orca', bundleId: 'Orca', isRunning: true }] } }
        }
        if (args[0] === 'computer' && args[1] === 'get-app-state') {
          return {
            ok: true,
            result: { snapshot: { treeText: '10 sortable 测试会话, 支线聊天：与此 bot 讨论另一个话题' } }
          }
        }
        if (args[0] === 'computer' && args[1] === 'click') return { ok: true, result: {} }
        return { ok: true, result: null }
      },
      runUiaFocus: async () => ({ ok: false, error: 'chat_element_not_found', elapsedMs: 400 })
    })
    const res = await adapter.focusNativeChatTab('测试会话')
    assert.equal(res.ok, true)
    assert.equal(res.via, 'tab')
    assert.equal(calls.filter((a) => a[1] === 'get-app-state').length, 1)
    assert.equal(calls.filter((a) => a[1] === 'click').length, 1)

    // A UIA timeout leaves no budget for a 4-20s snapshot: fail fast with timedOut.
    const timedOutCalls: string[][] = []
    const timedAdapter = createOrcaCliAdapter({
      log: () => {},
      tabFocusBudgetMs: 800,
      runJson: async (args) => {
        timedOutCalls.push(args)
        return { ok: true, result: null }
      },
      runUiaFocus: async () => ({ ok: false, error: 'uia_timeout:700ms', elapsedMs: 700 })
    })
    const timed = await timedAdapter.focusNativeChatTab('慢会话')
    assert.equal(timed.ok, false)
    assert.equal(timed.timedOut, true)
    assert.equal(timedOutCalls.length, 0)
  })

  test('remote focusSession uses UIA after workspace.open and succeeds without computer snapshots', async () => {
    const calls: string[][] = []
    const uiaCalls: string[] = []
    const adapter = createOrcaCliAdapter({
      log: () => {},
      runJson: async (args) => {
        calls.push(args)
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
          return { ok: true, result: { focused: false } }
        }
        return { ok: true, result: { workspaces: [] } }
      },
      host: {
        listWorkspaces: async () => [
          {
            id: 'folder:remote-folder',
            kind: 'folder',
            name: 'demo-bot',
            project: null,
            path: '/Users/demo/.orca/bots/demo-bot'
          }
        ],
        openWorkspace: async () => {}
      },
      runUiaFocus: async (title) => {
        uiaCalls.push(title)
        return { ok: true, via: 'sidebar', elapsedMs: 2900 }
      },
      focusBudgetMs: 9000,
      tabFocusBudgetMs: 6000
    })
    const remoteSession: LiveSession = session({
      id: 'env:studio-mac/11111111-1111-4111-8111-111111111111',
      kind: 'chat',
      title: 'demo-bot',
      workspace: 'demo-bot',
      worktreeId: 'folder:remote-folder',
      botName: 'demo-bot',
      host: 'studio-mac',
      chatTitle: '调研短信/来电转发飞书方案'
    })
    const started = Date.now()
    const res = await adapter.focusSession(remoteSession)
    const elapsed = Date.now() - started
    assert.equal(res.ok, true)
    assert.match(res.message || '', /调研短信\/来电转发飞书方案/)
    assert.deepEqual(uiaCalls, ['调研短信/来电转发飞书方案'])
    assert.equal(calls.some((a) => a[0] === 'computer'), false, 'fast UIA path should not call slow orca computer snapshots')
    assert.ok(elapsed < 3000, `UIA path should complete quickly, took ${elapsed}ms`)
  })

  test('local listSessions returns immediately while remote polling is isolated, cached, and backed off on failure', async () => {
    let remoteMode: 'ok' | 'fail' = 'ok'
    const envCalls: string[][] = []
    const runJson = async (args: string[]): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
      const envIdx = args.indexOf('--environment')
      const env = envIdx >= 0 ? args[envIdx + 1] : undefined
      if (args[0] === 'environment' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            environments: [
              { id: 'env-id-1', name: 'studio-mac' },
              { id: 'env-id-2', name: 'offline-box' }
            ]
          }
        }
      }
      if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      if (env) {
        envCalls.push(args)
        if (env === 'offline-box' || remoteMode === 'fail') {
          await new Promise((resolve) => setTimeout(resolve, 60))
          return { ok: false, error: 'host unreachable' }
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'remote-1',
                  kind: 'chat',
                  agent: 'dsh',
                  state: 'waiting',
                  worktreeId: 'folder:remote-folder',
                  workspace: 'demo-bot',
                  repo: 'Bots',
                  paneKey: 'pane-remote',
                  title: 'demo-bot',
                  lastAssistantMessage: '远端等你确认。',
                  updatedAt: 5000
                }
              ]
            }
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:remote-folder',
                  repo: 'Bots',
                  bot: 'demo-bot',
                  displayName: 'demo-bot',
                  hostId: 'runtime:env-id-1',
                  agents: []
                }
              ]
            }
          }
        }
        if (args[0] === 'orchestration') {
          if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
          if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
          if (args[1] === 'run-list') return { ok: true, result: { runs: [] } }
        }
        if (args[0] === 'bot' && args[1] === 'chats') return { ok: true, result: { chats: [] } }
        return { ok: true, result: {} }
      }
      // Local host
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'local-1',
                kind: 'chat',
                agent: 'dsh',
                state: 'done',
                worktreeId: 'wt-local',
                workspace: '前端改版',
                repo: 'web-client',
                paneKey: 'pane-local',
                title: '本地会话',
                lastAssistantMessage: '本地回复。',
                updatedAt: 4000
              }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
      if (args[0] === 'orchestration') {
        if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
        if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
        if (args[1] === 'run-list') return { ok: true, result: { runs: [] } }
      }
      if (args[0] === 'bot' && args[1] === 'chats') return { ok: true, result: { chats: [] } }
      return { ok: true, result: {} }
    }
    const logs: string[] = []
    const adapter = createOrcaCliAdapter({
      log: (m) => logs.push(m),
      runJson,
      hostPoll: { timeoutMs: 100, backoffBaseMs: 60_000, maxBackoffMs: 60_000, botTitleTtlMs: 0 }
    })
    const started = Date.now()
    const first = await adapter.listSessions()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 250, `listSessions must not wait on remote hosts, took ${elapsed}ms`)
    assert.equal(first.length, 1)
    assert.equal(first[0].id, 'local-1')
    assert.equal(first[0].ownership, 'local')

    // Let the background poll finish, then read the cache / next listSessions result.
    await adapter.refreshRemoteHosts?.(false)
    const second = await adapter.listSessions()
    const remote = second.find((s) => s.id === 'env:studio-mac/remote-1')
    assert.ok(remote, 'cached remote session should be included on the next poll')
    assert.equal(remote.host, 'studio-mac')
    assert.equal(remote.hostId, 'runtime:env-id-1')
    assert.equal(remote.ownership, 'remote-unverified')
    const cache = adapter.getCachedSessions?.()
    assert.equal(cache?.remoteEnvNames.includes('studio-mac'), true)
    assert.equal(cache?.remotes['offline-box']?.consecutiveFailures, 1)
    assert.ok((cache?.remotes['offline-box']?.retryAfter ?? 0) > Date.now())
    assert.ok(logs.some((line) => line.includes('remote environment offline-box poll failed')))

    // A successful remote host that later fails keeps its last good sessions cached.
    remoteMode = 'fail'
    await adapter.refreshRemoteHosts?.(true)
    const third = await adapter.listSessions()
    assert.ok(third.some((s) => s.id === 'env:studio-mac/remote-1'), 'failed remote keeps last good cached sessions')
    const afterFail = adapter.getCachedSessions?.()
    assert.equal(afterFail?.remotes['studio-mac']?.consecutiveFailures, 1)
    assert.equal(afterFail?.remotes['studio-mac']?.sessions.length, 1)

    // Respect backoff: a non-forced refresh before retryAfter does not call the offline host again.
    const callsBefore = envCalls.filter((a) => a.includes('offline-box')).length
    await adapter.refreshRemoteHosts?.(false)
    const callsAfter = envCalls.filter((a) => a.includes('offline-box')).length
    assert.equal(callsAfter, callsBefore, 'offline host must be skipped until its backoff expires')
  })

  test('remote-unverified sessions are fail-closed by default and opt-in shows them with visible ownership', () => {
    assert.equal(sessionOwnership(session({ id: 'local-1' })), 'local')
    assert.equal(sessionOwnership(session({ id: 'env:studio-mac/abc', host: 'studio-mac' })), 'remote-unverified')
    assert.equal(sessionOwnership(session({ id: 'env:studio-mac/abc' })), 'remote-unverified')
    assert.equal(
      sessionOwnership(session({ id: 'explicit-local', ownership: 'local', host: 'studio-mac' })),
      'local'
    )
    assert.equal(isRemoteUnverified(session({ id: 'env:studio-mac/abc' })), true)
    assert.equal(isRemoteUnverified(session({ id: 'local-1' })), false)

    const remote = session({
      id: 'env:studio-mac/remote-1',
      host: 'studio-mac',
      hostId: 'runtime:studio-mac',
      rawState: 'waiting',
      updatedAt: 4000
    })
    const local = session({ id: 'local-1', updatedAt: 3000 })

    // Default reconcile: remote session creates no record and never enters review.
    const hidden = reconcileSessions(emptyStore(), [local, remote], { now: 5000, seedExistingDoneOnFirstRun: false })
    assert.equal(hidden.store.records['env:studio-mac/remote-1'], undefined)
    assert.equal(hidden.store.records['local-1'].bucket, 'review')
    assert.equal(hidden.newlyInReview.length, 0)

    // Default buildCards: remote card hidden and counted.
    const hiddenCards = buildCards(hidden.store, [local, remote], [])
    assert.deepEqual(hiddenCards.cards.map((c) => c.id), ['local-1'])
    assert.equal(hiddenCards.hiddenRemoteCount, 1)
    assert.equal(hiddenCards.cards[0].ownership, 'local')

    // Explicit opt-in: remote session enters review and is visibly marked.
    const shown = reconcileSessions(emptyStore(), [local, remote], {
      now: 5000,
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: true
    })
    assert.equal(shown.store.records['env:studio-mac/remote-1'].bucket, 'review')
    const shownCards = buildCards(shown.store, [local, remote], [], { showRemoteUnverified: true })
    assert.equal(shownCards.hiddenRemoteCount, 0)
    const remoteCard = shownCards.cards.find((c) => c.id === 'env:studio-mac/remote-1')
    assert.equal(remoteCard?.ownership, 'remote-unverified')
    assert.equal(remoteCard?.host, 'studio-mac')
    const localCard = shownCards.cards.find((c) => c.id === 'local-1')
    assert.equal(localCard?.ownership, 'local')

    // With opt-in off, a previously recorded remote session stays frozen (no new card, count reported).
    const frozen = reconcileSessions(shown.store, [remote, { ...remote, rawState: 'done', updatedAt: 9000 }], {
      now: 10_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(frozen.store.records['env:studio-mac/remote-1'].bucket, 'review')
    const frozenCards = buildCards(frozen.store, [remote], [])
    assert.equal(frozenCards.cards.length, 0)
    assert.equal(frozenCards.hiddenRemoteCount, 1)
  })

  test('same-named workspaces on different hosts never collide and workspace pick validates hostId', () => {
    const local = session({ id: 'local-1', workspace: 'demo-bot', worktreeId: 'folder:local-folder', updatedAt: 3000 })
    const remote = session({
      id: 'env:studio-mac/remote-1',
      workspace: 'demo-bot',
      host: 'studio-mac',
      hostId: 'runtime:studio-mac',
      worktreeId: 'folder:remote-folder',
      rawState: 'working',
      updatedAt: 4000
    })
    const reconciled = reconcileSessions(emptyStore(), [local, remote], {
      now: 5000,
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: true
    })
    const { cards, workspaces } = buildCards(reconciled.store, [local, remote], [], { showRemoteUnverified: true })
    assert.equal(cards.length, 2)
    assert.equal(workspaces.length, 2)
    assert.deepEqual(
      workspaces.map((w) => ({ name: w.name, host: w.host ?? null, review: w.reviewCount, working: w.workingCount })),
      [
        { name: 'demo-bot', host: null, review: 1, working: 0 },
        { name: 'demo-bot', host: 'studio-mac', review: 0, working: 1 }
      ]
    )

    const rows = [
      { id: 'folder:local-folder', name: 'demo-bot', project: 'Bots', hostId: 'local' },
      { id: 'folder:remote-folder', name: 'demo-bot', project: 'Bots', hostId: 'runtime:studio-mac' }
    ]
    assert.equal(pickWorkspaceIdForSession(local, rows), 'folder:local-folder')
    assert.equal(pickWorkspaceIdForSession(remote, rows), 'folder:remote-folder')
    // A remote session must never resolve to a local same-named workspace.
    assert.equal(
      pickWorkspaceIdForSession({ ...remote, worktreeId: '' }, rows),
      'folder:remote-folder'
    )
    assert.equal(
      pickWorkspaceIdForSession(
        { ...remote, worktreeId: 'folder:local-folder' },
        rows
      ),
      'folder:remote-folder'
    )
    assert.equal(
      pickWorkspaceIdForSession(
        { ...remote, worktreeId: 'folder:local-folder' },
        [{ id: 'folder:local-folder', name: 'demo-bot', project: 'Bots', hostId: 'local' }]
      ),
      null,
      'an explicit other-host row must never be opened'
    )
    // Sessions without host info keep the legacy host-agnostic matching.
    assert.equal(
      pickWorkspaceIdForSession({ worktreeId: '', workspace: 'demo-bot', repo: 'Bots' }, rows),
      'folder:local-folder'
    )
    // Paired bot home folders with no row on this host still open by folder:<id>.
    assert.equal(
      pickWorkspaceIdForSession({ ...remote, worktreeId: 'folder:paired-bot-home' }, [
        { id: 'folder:unrelated', name: 'other', project: 'other', hostId: 'local' }
      ]),
      'folder:paired-bot-home'
    )
  })

  test('parseSavedEnvironments derives stable runtime host ids and skips local/dupes', () => {    assert.deepEqual(
      parseSavedEnvironments({
        environments: [
          { id: 'local-id', name: 'local' },
          { id: '11111111-1111-4111-8111-111111111111', name: 'studio-mac' },
          { name: 'win box' },
          { id: '22222222-2222-4222-8222-222222222222', name: 'studio-mac' },
          { name: '' }
        ]
      }),
      [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'studio-mac',
          hostId: 'runtime:11111111-1111-4111-8111-111111111111'
        },
        { name: 'win box', hostId: 'runtime:win%20box' }
      ]
    )
  })

  test('Windows UIA focus script avoids EncodedCommand, runtime C# Add-Type, and internal CSS class selectors', () => {
    assert.equal(/-EncodedCommand/i.test(WINDOWS_UIA_FOCUS_SCRIPT), false)
    assert.equal(/Add-Type\s+@"/.test(WINDOWS_UIA_FOCUS_SCRIPT), false)
    assert.equal(/Add-Type\s+-TypeDefinition/i.test(WINDOWS_UIA_FOCUS_SCRIPT), false)
    assert.equal(/user32\.dll|DllImport|P\/Invoke/i.test(WINDOWS_UIA_FOCUS_SCRIPT), false)
    assert.equal(/bg-pill-active-bg|h-pill|bot-chat|w-full group relative/i.test(WINDOWS_UIA_FOCUS_SCRIPT), false)
    assert.match(WINDOWS_UIA_FOCUS_SCRIPT, /Add-Type -AssemblyName UIAutomationClient/)
    assert.match(WINDOWS_UIA_FOCUS_SCRIPT, /WindowPattern/)
    assert.match(WINDOWS_UIA_FOCUS_SCRIPT, /ControlType\.Button/)
    assert.match(WINDOWS_UIA_FOCUS_SCRIPT, /关闭选项卡\|Close tab/)
  })
})