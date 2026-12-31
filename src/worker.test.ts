import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BoardSnapshot, LiveSession } from './protocol'
import { applyWorktreeHierarchy, type FocusNativeChatOptions, type OrcaCliAdapter } from './orcaCli'
import { createReviewStore } from './reviewStore'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

// Inspect own properties directly. A JSON stringify round trip would hide the
// same undefined fields and non-finite numbers that Orca rejects at the boundary.
function assertStrictJsonValue(value: unknown, path = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), path + ' must be finite')
    return
  }
  assert.ok(typeof value === 'object', path + ' must be a JSON value, got ' + typeof value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assert.ok(Object.hasOwn(value, i), path + ' missing index ' + i)
  }
  for (const key of Reflect.ownKeys(value as object)) {
    assert.equal(typeof key, 'string', path + ' has a non-string key')
    assertStrictJsonValue(Reflect.get(value as object, key), path + '.' + String(key))
  }
}

function makeMockCli(sessionsRef: { list: LiveSession[] }): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    async listSessions() {
      return [...sessionsRef.list]
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复', requestId: `req-${sentReplies.length}` }
    },
    async readLatestReply(id) {
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        turnReviewOwner: 'human',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  // Agent finishes reply -> automatically moves into persistent review.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  // Opening workspace + focusing exact native chat tab does NOT clear review state.
  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions.map(o => o?.initialDelayMs), [180])
  assert.equal(await cli.focusedTabOptions[0]?.verifyWorkspace?.(), true)

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review (even if `orca agent send` receipt is tagged `turnReviewOwner: 'agent'`,
  // bound by exact `turnOperationId` matching `req-1`), then explicit complete moves to done.
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      rawState: 'done',
      prompt: '把按钮文案再缩短一点',
      lastAssistantMessage: '按钮文案已缩短。',
      updatedAt: 4000,
      turnReviewOwner: 'agent',
      turnOperationId: 'req-1'
    }
  ]
  const snapAfterReply = await worker.request('board.get', { refresh: true })
  assert.equal(snapAfterReply.counts.review, 1)
  assert.equal(snapAfterReply.cards[0].bucket, 'review')
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  // Reopen brings it back to review.
  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        turnReviewOwner: 'human',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessions()
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  // Next poll recovers -> first real snapshot still seeds historical done sessions into Done!
  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes bot sessions directly through native focusBotChat without fallback banner', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        turnReviewOwner: 'top_level_briefing',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '总控助手',
        botName: '总控助手',
        activityTitle: '日常统筹主聊天',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'bot-101' })

  assert.equal(res.ok, true)
  assert.equal(res.message, undefined)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])
  assert.deepEqual(cli.focusedTabs, [])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

function testSession(id: string): LiveSession {
  return {
    id, kind: 'chat', agent: 'codex', rawState: 'working', turnReviewOwner: 'human', worktreeId: 'w',
    workspace: '工作区', repo: '', paneKey: 'p', title: '审查任务',
    lastAssistantMessage: '', updatedAt: 1000
  }
}

test('background refresh catches a rejected write, keeps the last good snapshot and can retry', async () => {
  const sessions = { list: [testSession('s1')] }
  workerModule.__setCliAdapterForTests(makeMockCli(sessions))
  let failNext = false
  let failureLogged!: () => void
  const failed = new Promise<void>((resolve) => { failureLogged = resolve })
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        log(message) {
          orca.log(message)
          if (message.includes('value exceeds 262144 bytes')) failureLogged()
        },
        storage: {
          ...orca.storage,
          async set(key, value) {
            if (failNext) {
              failNext = false
              throw new Error('value exceeds 262144 bytes')
            }
            await orca.storage.set(key, value)
          }
        }
      })
    }
  })
  try {
    const first = await worker.request('board.get', { refresh: true })
    sessions.list = [{ ...sessions.list[0], rawState: 'done', lastAssistantMessage: '新回复', updatedAt: 2000 }]
    failNext = true
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 2000 })
    await failed
    const stale = await worker.request('board.get', {})
    assert.equal(stale.refreshedAt, first.refreshedAt)
    assert.deepEqual(stale.cards, first.cards)
    assert.ok(stale.error?.includes('自动重试'))
    const recovered = await worker.request('board.get', { refresh: true })
    assert.equal(recovered.error, null)
    assert.equal(recovered.counts.review, 1)
    assert.equal(recovered.counts.working, 0)
  } finally {
    await worker.deactivate()
  }
})

test('a sent quick reply recovers ownership on the next refresh after a storage failure without resending', async () => {
  const sessions: { list: LiveSession[] } = {
    list: [{ ...testSession('s1'), rawState: 'done', lastAssistantMessage: '初版完成', updatedAt: 1000 }]
  }
  let capturedOpIds: ReadonlyMap<string, string> | undefined
  const baseCli = makeMockCli(sessions)
  const cli: OrcaCliAdapter & { sentReplies: { id: string; text: string }[] } = {
    ...baseCli,
    async listSessions(opIds) {
      capturedOpIds = opIds
      return baseCli.listSessions(opIds)
    }
  }
  workerModule.__setCliAdapterForTests(cli)
  let failSave = false
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        storage: {
          ...orca.storage,
          async set(key, value) {
            if (failSave) throw new Error('disk full')
            await orca.storage.set(key, value)
          }
        }
      })
    }
  })
  try {
    await worker.request('board.get', { refresh: true })
    failSave = true
    const reply = await worker.request('card.reply', { id: 's1', text: '继续' })
    assert.equal(reply.ok, true)
    assert.ok(reply.snapshot?.error?.includes('请勿重复发送'))
    assert.equal(cli.sentReplies.length, 1)

    // Storage recovers on the next refresh: pending quick-reply ownership is merged & persisted WITHOUT resending!
    failSave = false
    sessions.list = [
      {
        ...testSession('s1'),
        rawState: 'done',
        prompt: '继续',
        lastAssistantMessage: '已按指令继续完成。',
        updatedAt: 5000,
        turnReviewOwner: 'agent',
        turnOperationId: 'req-1'
      }
    ]
    const recovered = await worker.request('board.get', { refresh: true })
    assert.equal(recovered.error, null)
    assert.equal(capturedOpIds?.get('s1'), 'req-1')
    assert.equal(recovered.counts.review, 1)
    assert.equal(recovered.cards[0].bucket, 'review')
    assert.equal(cli.sentReplies.length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('card.complete rejects stale replyVersion or non-review states and card.reopen rejects working/suppressed sessions', async () => {
  const sessions: { list: LiveSession[] } = {
    list: [
      { ...testSession('s1'), rawState: 'working', updatedAt: 1000 },
      { ...testSession('s-agent'), rawState: 'working', turnReviewOwner: 'agent', updatedAt: 1000 }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessions))
  const worker = await mountWorker(workerModule, { host: mockHost() })
  try {
    await worker.request('board.get', { refresh: true })

    // Running & suppressed sessions cannot be reopened into review!
    const badReopenWorking = await worker.request('card.reopen', { id: 's1' })
    assert.equal(badReopenWorking.ok, false)
    const badReopenSuppressed = await worker.request('card.reopen', { id: 's-agent' })
    assert.equal(badReopenSuppressed.ok, false)

    // Move s1 into review with reply v1.
    sessions.list[0] = { ...testSession('s1'), rawState: 'done', lastAssistantMessage: '第一版回复', updatedAt: 2000, turnDeliveryId: 'item-1' }
    const snap1 = await worker.request('board.get', { refresh: true })
    const v1 = snap1.cards.find((c) => c.id === 's1')!.replyVersion!
    assert.ok(v1)

    // Refresh updates s1 to reply v2 before user's stale complete request executes -> MUST refuse!
    sessions.list[0] = { ...testSession('s1'), rawState: 'done', lastAssistantMessage: '第二版全新回复', updatedAt: 3000, turnDeliveryId: 'item-2' }
    const snap2 = await worker.request('board.get', { refresh: true })
    const v2 = snap2.cards.find((c) => c.id === 's1')!.replyVersion!
    assert.notEqual(v1, v2)

    const staleComplete = await worker.request('card.complete', { id: 's1', replyVersion: v1 })
    assert.equal(staleComplete.ok, false)
    assert.equal(staleComplete.snapshot?.counts.review, 1)

    // Matching v2 succeeds cleanly.
    const freshComplete = await worker.request('card.complete', { id: 's1', replyVersion: v2 })
    assert.equal(freshComplete.ok, true)
    assert.equal(freshComplete.snapshot?.counts.review, 0)
    assert.equal(freshComplete.snapshot?.counts.done, 1)
  } finally {
    await worker.deactivate()
  }
})

test('card.open does not click tabs in an unverified workspace and returns ok=false when only workspace switch succeeds', async () => {
  const sessions: { list: LiveSession[] } = {
    list: [
      { ...testSession('s1'), rawState: 'done', workspace: '目标区', worktreeId: 'wt-target', title: '同名对话', lastAssistantMessage: '请看', updatedAt: 2000 }
    ]
  }
  const baseCli = makeMockCli(sessions)
  let tabClickShouldSucceed = false
  const cli: OrcaCliAdapter & { focusedTabs: string[]; focused: string[] } = {
    ...baseCli,
    async focusNativeChatTab(title, opts) {
      baseCli.focusedTabs.push(title)
      baseCli.focusedTabOptions.push(opts)
      return tabClickShouldSucceed ? { ok: true, via: 'tab' } : { ok: false, error: 'not found' }
    }
  }
  workerModule.__setCliAdapterForTests(cli)

  // Case 1: workspace.list missing target & focusedWorkspace is another workspace -> MUST NOT click native tab in wrong workspace!
  const wrongWsHost = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-other', branch: '', displayName: '别的工作区', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const w1 = await mountWorker(workerModule, { host: wrongWsHost })
  try {
    await w1.request('board.get', { refresh: true })
    assert.equal((await w1.request('card.open', { id: 's1' })).ok, false)
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(cli.focused, [])
  } finally {
    await w1.deactivate()
  }

  // Case 2: workspace.open succeeds, but native tab focus fails -> returns ok=false with honest guidance!
  cli.focusedTabs.length = 0
  const openOnlyHost = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-target', branch: '', displayName: '目标区', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'wt-target', kind: 'folder', name: '目标区', project: '', path: '/tmp/t', branch: null, hostId: 'local' }],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })
  const w2 = await mountWorker(workerModule, { host: openOnlyHost })
  try {
    await w2.request('board.get', { refresh: true })
    const res = await w2.request('card.open', { id: 's1' })
    assert.equal(res.ok, false)
    assert.ok(res.message?.includes('未能自动定位'))
    assert.deepEqual(cli.focusedTabs, ['同名对话'])
  } finally {
    await w2.deactivate()
  }
})

test('oversized UTF-8 board posts use a small notification and preserve every card for board.get', async () => {
  const list = Array.from({ length: 400 }, (_, i) => ({
    ...testSession(`session-${i}`), lastAssistantMessage: '审'.repeat(140)
  }))
  workerModule.__setCliAdapterForTests(makeMockCli({ list }))
  const worker = await mountWorker(workerModule)
  try {
    await worker.command('refresh')
    assert.equal(worker.posts.at(-1)?.event, 'board.changed')
    assert.equal(worker.posts.at(-1)?.payload, null)
    const snap = await worker.request('board.get', {})
    assert.equal(snap.cards.length, list.length)
    assert.equal(snap.counts.working, list.length)
    assert.ok(JSON.stringify(snap).length < 262144)
    assert.ok(new TextEncoder().encode(JSON.stringify(snap)).length > 262144)
  } finally {
    await worker.deactivate()
  }
})

const projectId = (n: number) => '11111111-1111-4111-8111-00000000000' + n
function projectFixture(extraSettings: Record<string, unknown> = {}) {
  const list: LiveSession[] = [
    { ...testSession('founder'), rawState: 'done', botName: 'coordinator-bot', lastAssistantMessage: '汇总' },
    ...[1, 2, 3, 4].map((n): LiveSession => ({
      ...testSession(projectId(n)), rawState: 'done', title: '项目主控' + n, turnReviewOwner: 'agent', isWorkspaceCoordinator: true,
      worktreeId: 'project-' + n, workspace: '同名工作区', repo: '商单', lastAssistantMessage: '初版' + n,
      ...(n === 2 ? { botName: '助手二' } : {})
    }))
  ]
  const sessions = { list }
  const workspaces = [4, 1, 3].map(n => ({
    id: 'folder:project-' + n, kind: 'folder', project: '商单', name: '同名工作区',
    branch: null, path: '/tmp/test-' + n, hostId: 'local'
  }))
  const context = { workspaceId: '', displayName: '同名工作区', branch: '', terminals: [] }
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false, ...extraSettings },
    results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': () => ({ ...context }),
      'workspace.open': ({ workspaceId }: { workspaceId: string }) => {
        context.workspaceId = workspaceId
        return { opened: true }
      }
    }
  })
  const cli = makeMockCli(sessions)
  workerModule.__setCliAdapterForTests(cli)
  return { sessions, cli, host, workspaces }
}

test('card.open distinguishes a managed project delivery from its Bot home chat', async () => {
  const { host, cli, sessions } = projectFixture({ includeBotDelegatedDeliverables: true })
  const project = projectId(1), home = projectId(2), bot = '示例助手'
  const now = Date.now()
  sessions.list = applyWorktreeHierarchy([
    { ...sessions.list[1], paneKey: 'pp', updatedAt: now },
    { ...testSession(home), worktreeId: 'home', workspace: bot, paneKey: 'ph',
      title: '日常统筹', rawState: 'done', lastAssistantMessage: '助手汇总', updatedAt: now }
  ], [
    { repo: '商单', bot, workspaceKind: 'git', agents: [{ orcaSessionId: project, paneKey: 'pp' }] },
    { repo: 'Bots', bot, botHome: true, agents: [{ orcaSessionId: home, paneKey: 'ph' }] }
  ], [], now, [], [], new Map(), {
    runs: [], drivers: [{ id: home, at: now - 3000, human: 1 }],
    messages: [
      { id: 'msg_a1', type: 'handoff', from_handle: home, to_handle: project, subject: '示例任务', created_at: now - 2000 },
      { id: 'msg_a2', type: 'status', from_handle: project, to_handle: home, reply_to: 'msg_a1', body: '交付完成', created_at: now - 1000 }
    ]
  }, { includeBotDelegatedDeliverables: true })
  assert.equal(sessions.list[0].completedDeliverables?.[0].fromBotSessionId, home)
  const worker = await mountWorker(workerModule, { host })
  try {
    const first = await worker.request('board.get', { refresh: true })
    assert.equal(first.counts.review, 2)
    const open = (id: string) => worker.request('card.open', { id, reviewVersion: first.cards.find(c => c.id === id)!.reviewVersion })
    host.respond('workspace.readContext', { workspaceId: 'folder:project-4', displayName: '同名工作区', branch: '', terminals: [] })
    assert.equal((await open(project)).ok, false)
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(cli.focusedBots, [])
    assert.ok((await worker.request('board.get', {})).cards.every(c => !c.viewed))

    host.respond('workspace.readContext', { workspaceId: 'folder:project-1', displayName: '同名工作区', branch: '', terminals: [] })
    const opened = await open(project)
    assert.equal(opened.ok, true)
    assert.deepEqual(cli.focusedTabs, ['项目主控1'])
    assert.deepEqual(cli.focusedBots, [])
    assert.equal(opened.snapshot?.cards.find(c => c.id === project)?.viewed, true)
    assert.equal(opened.snapshot?.cards.find(c => c.id === home)?.viewed, false)
    const direct = await open(home)
    assert.equal(direct.ok, true)
    assert.deepEqual(cli.focusedBots, [{ botName: bot, sessionId: home }])
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:project-1' }, { workspaceId: 'folder:project-1' }])
    assert.equal(direct.snapshot?.counts.review, 2)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('delivery: direct folder and Bot opens update only their own cards and keep the founder independent across restart', async () => {
  const { host, cli, sessions, req, delivery } = deliveryFixture()
  const item = { ...sessions.list[1].completedDeliverables![0], deliverableKey: 'bot-item', deliverableVersion: 'bot-v1' }
  sessions.list[2].completedDeliverables = [item]
  const botItem = (snap?: BoardSnapshot) => snap?.cards.find(c => c.id === projectId(2))
  let worker = await mountWorker(workerModule, { host })
  try {
    const initial = await worker.request('board.get', { refresh: true })
    assert.equal(initial.counts.review, 3)
    const founder = initial.cards.find(c => c.id === 'founder')!
    assert.equal(founder.replyPreview, '汇总')
    assert.ok(!('deliverables' in founder))
    assert.ok(initial.cards.every(c => !('reviewTargets' in c)))
    const a = await worker.request('card.open', req(delivery(initial)?.reviewVersion))
    assert.equal(a.ok, true)
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:project-1' }])
    assert.deepEqual(cli.focusedTabs, ['项目主控1'])
    assert.equal(botItem(a.snapshot)?.viewed, false)
    assert.equal(worker.posts.at(-1)?.event, 'board.changed')
    assert.deepEqual(delivery(worker.posts.at(-1)?.payload as BoardSnapshot)?.viewed, true)
    const b = await worker.request('card.open', { id: projectId(2),
      reviewVersion: botItem(a.snapshot)?.reviewVersion })
    assert.equal(botItem(b.snapshot)?.viewed, true)
    assert.deepEqual(cli.focusedBots, [{ botName: '助手二', sessionId: projectId(2) }])
    assert.equal(host.callsOf('workspace.open').length, 1)
    assert.deepEqual(b.snapshot?.cards.find(c => c.id === 'founder'), founder)
    await worker.deactivate()
    worker = await mountWorker(workerModule, { host })
    const reboot = await worker.request('board.get', { refresh: true })
    assert.equal(botItem(reboot)?.viewed, true)
    assert.equal(reboot.counts.review, 3)
    assert.deepEqual(delivery(reboot)?.viewed, true)
    const done = await worker.request('card.complete', { id: founder.id, reviewVersion: founder.reviewVersion })
    assert.equal(done.snapshot?.counts.review, 2)
    assert.equal(botItem(done.snapshot)?.viewed, true)
    assert.deepEqual(delivery(done.snapshot), delivery(reboot))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('delivery: prefetch, status events, founder opens and requests for other cards never read an item', async () => {
  const { host, cli, delivery, req } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    await worker.request('card.getDetail', { id: 'founder' })
    await worker.request('card.detail', { id: projectId(1) })
    await worker.request('card.open', { id: 'founder' })
    assert.equal((await worker.request('card.getDetail', { id: projectId(1) })).text, '接口复核已完成')
    await worker.command('refresh')
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 1234 })
    await new Promise(resolve => setTimeout(resolve, 480))
    const before = JSON.stringify(host.data().storage)
    assert.equal((await worker.request('card.open', { id: 'missing' })).ok, false)
    assert.deepEqual(cli.focusedTabs, [])
    assert.deepEqual(cli.focusedBots, [{ botName: 'coordinator-bot', sessionId: 'founder' }])
    cli.focusNativeChatTab = async () => ({ ok: true })
    assert.equal((await worker.request('card.open', req())).ok, false)
    assert.equal(JSON.stringify(host.data().storage), before)
    assert.deepEqual(delivery(await worker.request('board.get', {}))?.viewed, false)
  } finally {
    await worker.deactivate()
  }
})

test('delivery: mismatched IDs, ambiguous workspaces or chat titles and unverified focus refuse to click', async () => {
  const { host, sessions, cli, workspaces, req } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    const attempt = async () => {
      await worker.request('board.get', { refresh: true })
      return worker.request('card.open', req())
    }
    sessions.list[1].worktreeId = 'missing'
    assert.equal((await attempt()).ok, false)
    sessions.list[1].worktreeId = ''
    assert.equal((await attempt()).ok, false)
    assert.equal(host.callsOf('workspace.open').length, 0)
    host.respond('workspace.list', { workspaces: [workspaces[1]], truncated: false })
    sessions.list[1].repo = '其他项目'
    assert.equal((await attempt()).ok, false)
    sessions.list[1].repo = '商单'
    assert.equal((await attempt()).ok, true)
    sessions.list[1].worktreeId = 'project-1'
    sessions.list[4].worktreeId = 'project-1'
    sessions.list[4].title = sessions.list[1].title
    assert.equal((await attempt()).ok, false)
    sessions.list[4].title = '其他对话'
    host.respond('workspace.readContext', { workspaceId: 'project-4', displayName: '同名工作区', branch: '', terminals: [] })
    assert.equal((await attempt()).ok, false)
    assert.deepEqual(cli.focusedTabs, ['项目主控1'])
    assert.deepEqual(cli.focused, [])
  } finally {
    await worker.deactivate()
  }
})

test('delivery: delayed focus cannot block completion or re-create a viewed row after confirmation', async () => {
  const { host, cli, req, delivery } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  let finish!: () => void
  const delayed = new Promise<void>(resolve => { finish = resolve })
  try {
    const card = delivery(await worker.request('board.get', { refresh: true }))!
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    cli.focusNativeChatTab = async () => {
      entered()
      await delayed
      return { ok: true, via: 'tab' }
    }
    const jumping = worker.request('card.open', req())
    await started
    const signed = await worker.request('card.complete', { id: card.id, reviewVersion: card.reviewVersion })
    assert.equal(signed.ok, true)
    finish()
    const late = await jumping
    assert.equal(late.ok, true)
    assert.equal(delivery(late.snapshot)?.viewed, false)
    assert.notEqual(delivery(late.snapshot)?.bucket, 'review')
  } finally {
    finish()
    await worker.deactivate()
  }
})

function deliveryFixture() {
  const fixture = projectFixture({ includeBotDelegatedDeliverables: true })
  const { sessions } = fixture
  const now = Date.now() - 5000
  sessions.list[1].completedDeliverables = ['搜索优化', '体验方案', 'ApiX'].map((subject, i) => ({
    itemNumber: 103 - i, summary: '接口复核已完成', deliverableKey: 'key' + i, deliverableVersion: 'v' + i, subject, deliveredAt: now - i,
    fromBotName: 'coordinator-bot', fromBotSessionId: 'founder', sourceKind: 'bot_handoff'
  }))
  const delivery = (snapshot?: BoardSnapshot) => snapshot?.cards.find(c => c.id === projectId(1))
  const req = (reviewVersion?: string) => ({ id: projectId(1), reviewVersion })
  return { ...fixture, delivery, req }
}

test('review: stale approval after a new or revised delivery cannot sign unseen versions, approval resumes active work', async () => {
  const { host, sessions, delivery, req } = deliveryFixture()
  sessions.list[1].rawState = 'working'
  const worker = await mountWorker(workerModule, { host })
  try {
    const card = delivery(await worker.request('board.get', { refresh: true }))!
    const opened = await worker.request('card.open', req(card.reviewVersion))
    assert.equal(delivery(opened.snapshot)?.viewed, true)
    assert.equal(delivery(opened.snapshot)?.bucket, 'review')
    const items = sessions.list[1].completedDeliverables!
    sessions.list[1] = { ...sessions.list[1], completedDeliverables: [
      ...items, { ...items[0], deliverableKey: 'four', deliverableVersion: 'v4' }
    ] }
    const stale = await worker.request('card.complete', req(card.reviewVersion))
    assert.equal(stale.ok, false)
    assert.equal(delivery(stale.snapshot)?.viewed, false)
    sessions.list[1].completedDeliverables![0] = { ...items[0], deliverableVersion: 'rev' }
    const old = await worker.request('card.complete', req(delivery(stale.snapshot)?.reviewVersion))
    assert.equal(old.ok, false)
    const done = await worker.request('card.complete', req(delivery(old.snapshot)?.reviewVersion))
    assert.equal(done.ok, true)
    assert.equal(delivery(done.snapshot)?.bucket, 'working')
    assert.equal(delivery(await worker.request('board.get', { refresh: true }))?.bucket, 'working')
  } finally { await worker.deactivate() }
})

test('review: a new final reply during navigation is neither marked viewed nor signed using the previous review', async () => {
  const { host, cli, sessions } = projectFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    const initial = (await worker.request('board.get', { refresh: true })).cards.find(c => c.id === 'founder')!
    cli.focusBotChat = async () => {
      sessions.list[0] = { ...sessions.list[0], lastAssistantMessage: '新的最终版', updatedAt: Date.now() }
      return { ok: true }
    }
    const input = { id: initial.id, reviewVersion: initial.reviewVersion }
    const opened = await worker.request('card.open', input)
    assert.equal(opened.ok, true)
    const changed = opened.snapshot!.cards.find(c => c.id === initial.id)!
    assert.notEqual(changed.reviewVersion, initial.reviewVersion)
    assert.equal(changed.viewed, false)
    assert.equal((await worker.request('card.complete', input)).ok, false)
    assert.equal((await worker.request('card.open', input)).snapshot?.cards.find(c => c.id === initial.id)?.viewed, false)
  } finally { await worker.deactivate() }
})

test('delivery: delayed workspace switch accepts normalized IDs but persistent mismatches neither click nor mark a view', async () => {
  const { host, cli, req, delivery, sessions } = deliveryFixture()
  sessions.list[1].worktreeId = 'worktree:project-1'
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    let attempts = 0
    host.respond('workspace.readContext', () => ({
      workspaceId: ++attempts === 1 ? 'folder:project-4' : 'project-1',
      displayName: '同名工作区', branch: '', terminals: []
    }))
    assert.equal((await worker.request('card.open', req())).ok, true)
    assert.ok(attempts >= 3)
    host.respond('workspace.readContext', { workspaceId: 'worktree:project-4', displayName: '同名工作区', branch: '', terminals: [] })
    sessions.list[1].completedDeliverables![0].deliverableVersion = 'new'
    await worker.request('board.get', { refresh: true })
    const wrong = await worker.request('card.open', req())
    assert.equal(wrong.ok, false)
    assert.ok(wrong.message?.includes('未能确认已进入原工作区'))
    assert.ok(worker.logs.some(line => line.includes('folder:project-1') && line.includes('worktree:project-4')))
    assert.deepEqual(cli.focusedTabs, ['项目主控1'])
    assert.deepEqual(delivery(await worker.request('board.get', {}))?.viewed, false)
  } finally {
    await worker.deactivate()
  }
})

test('delivery: missing workspace ID needs a unique untruncated listing and a consistent branch', async () => {
  const { host, cli, workspaces, req } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    host.respond('workspace.readContext', { displayName: '同名工作区', branch: 'dev', terminals: [] })
    const open = () => worker.request('card.open', req())
    assert.equal((await open()).ok, false)
    const unique = [{ ...workspaces[1], branch: 'main' }]
    host.respond('workspace.list', { workspaces: unique, truncated: false })
    assert.equal((await open()).ok, false)
    host.respond('workspace.readContext', { displayName: '同名工作区', branch: 'main', terminals: [] })
    host.respond('workspace.list', { workspaces: unique, truncated: true })
    assert.equal((await open()).ok, false)
    host.respond('workspace.list', { workspaces: unique, truncated: false })
    assert.equal((await open()).ok, true)
    assert.deepEqual(cli.focusedTabs, ['项目主控1'])
  } finally {
    await worker.deactivate()
  }
})

test('delivery: a revised item arriving during navigation is never marked viewed or propagated to the parent', async () => {
  const { host, cli, sessions, delivery, req } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    cli.focusNativeChatTab = async () => {
      sessions.list[1] = { ...sessions.list[1], completedDeliverables: sessions.list[1].completedDeliverables!.map(
        (d, i) => i === 1 ? { ...d, deliverableVersion: 'revised', deliveredAt: Date.now() } : d
      ) }
      await worker.request('board.get', { refresh: true })
      return { ok: true, via: 'sidebar' }
    }
    const stale = await worker.request('card.open', req())
    assert.equal(stale.ok, true)
    assert.equal(delivery(stale.snapshot)?.viewed, false)
    assert.ok(stale.snapshot?.cards.every(c => !('reviewTargets' in c)))
  } finally {
    await worker.deactivate()
  }
})

test('RPC: strict JSON guard rejects nested undefined, non-finite numbers and holes before serialization', () => {
  for (const bad of [undefined, NaN, Infinity, -Infinity]) {
    assert.throws(() => assertStrictJsonValue({ cards: [{ value: bad }] }))
    assert.throws(() => assertStrictJsonValue({ cards: [bad] }))
  }
  assert.throws(() => assertStrictJsonValue(new Array(1)))
  assertStrictJsonValue({ ok: true, cards: [{ label: '已看', viewedAt: 1, completedAt: null }] })
})

test('RPC: mixed board, every card action and board.changed posts contain only strict JSON values', async () => {
  const { sessions, host, cli, delivery } = deliveryFixture()
  const raw = '终验结论：PASS。制作助手 Codex ctx_000000000003 已完成修订。\n\n桌面唯一成品已归档。'
  sessions.list[1].completedDeliverables![0].summary = raw
  sessions.list.push(
    { ...testSession('active'), activeChildCount: 2, activeChildTitles: ['初校', '复核'] },
    { ...testSession('signed'), rawState: 'done', lastAssistantMessage: '已处理完毕' }
  )
  cli.sendReply = async () => ({ ok: true, message: undefined, requestId: 'op-1234' })
  cli.readLatestReply = async () => ({ ok: true, text: '汇总原文', error: undefined })
  const worker = await mountWorker(workerModule, { host })
  try {
    const first = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(first)
    const signed = await worker.request('card.complete', {
      id: 'signed', reviewVersion: first.cards.find(c => c.id === 'signed')!.reviewVersion
    })
    assert.equal(signed.ok, true)
    assertStrictJsonValue(signed)
    const mixed = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(mixed)
    assertStrictJsonValue(await worker.request('board.get', {}))
    assert.deepEqual(mixed.counts, { review: 2, working: 1, done: 1 })
    const lead = delivery(mixed)!
    assert.equal(lead.replyPreview, '桌面唯一成品已归档。')
    assert.equal(Object.hasOwn(lead, 'replyVersion'), false)
    assert.ok(lead.reviewVersion)
    assert.ok(mixed.cards.find(c => c.id === 'founder')!.replyVersion)
    for (const c of mixed.cards.filter(c => c.bucket !== 'review')) {
      assert.equal(Object.hasOwn(c, 'reviewVersion'), false)
    }
    for (const action of ['card.detail', 'card.getDetail'] as const) {
      const result = await worker.request(action, { id: lead.id })
      assertStrictJsonValue(result)
      assert.equal(result.text, raw)
      const normal = await worker.request(action, { id: 'founder' })
      assertStrictJsonValue(normal)
      assert.equal(normal.text, '汇总原文')
      assert.equal(Object.hasOwn(normal, 'error'), false)
    }
    const opened = await worker.request('card.open', { id: lead.id, reviewVersion: lead.reviewVersion })
    assertStrictJsonValue(opened)
    assert.equal(delivery(opened.snapshot)?.viewed, true)
    const reopened = await worker.request('card.reopen', { id: 'signed' })
    assertStrictJsonValue(reopened)
    assert.equal(reopened.ok, true)
    const sent = await worker.request('card.reply', { id: 'founder', text: '补充一段' })
    assertStrictJsonValue(sent)
    assert.equal(sent.ok, true)
    assert.equal(Object.hasOwn(sent, 'message'), false)
    await worker.command('refresh')
    const posts = worker.posts.filter(p => p.event === 'board.changed')
    assert.ok(posts.length >= 4)
    for (const post of posts) assertStrictJsonValue(post.payload)
  } finally { await worker.deactivate() }
})

test('RPC: failed quick replies, detail errors and terminal navigation never leak optional adapter fields', async () => {
  const { host, sessions, cli } = projectFixture()
  sessions.list[1] = { ...sessions.list[1], kind: 'terminal', rawState: 'working', turnReviewOwner: 'human' }
  cli.sendReply = async () => ({ ok: false, message: undefined, requestId: undefined })
  cli.focusSession = async () => ({ ok: true, message: undefined })
  cli.readLatestReply = async () => ({ ok: false, text: '', error: '原会话已关闭' })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true })
    const terminal = await worker.request('card.open', { id: projectId(1) })
    assertStrictJsonValue(terminal)
    assert.equal(terminal.ok, true)
    const failed = await worker.request('card.reply', { id: 'founder', text: '补充' })
    assertStrictJsonValue(failed)
    assert.equal(failed.ok, false)
    assertStrictJsonValue(await worker.request('card.detail', { id: 'founder' }))
    assertStrictJsonValue(await worker.request('card.complete', { id: 'founder', reviewVersion: 'outdated' }))
    assertStrictJsonValue(await worker.request('card.reopen', { id: projectId(1) }))
  } finally { await worker.deactivate() }
})

test('followup: only a successful board reply moves a delivered review to working and the next result returns unread', async () => {
  const { host, cli, sessions, delivery, req } = deliveryFixture()
  const worker = await mountWorker(workerModule, { host })
  try {
    const initial = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(initial)
    const version = delivery(initial)!.reviewVersion!
    const opened = await worker.request('card.open', req(version))
    assertStrictJsonValue(opened)
    assert.equal(delivery(opened.snapshot)?.bucket, 'review')
    assert.equal(delivery(opened.snapshot)?.viewed, true)
    const send = cli.sendReply
    cli.sendReply = async () => ({ ok: false, message: '未发送' })
    const failed = await worker.request('card.reply', { id: projectId(1), text: '再看一下' })
    assertStrictJsonValue(failed)
    assert.equal(failed.ok, false)
    const unchanged = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(unchanged)
    assert.equal(delivery(unchanged)?.reviewVersion, version)
    assert.equal(delivery(unchanged)?.viewed, true)
    cli.sendReply = send
    const sent = await worker.request('card.reply', { id: projectId(1), text: '再看一下' })
    assertStrictJsonValue(sent)
    assert.equal(sent.ok, true)
    assert.equal(delivery(sent.snapshot)?.bucket, 'working')
    assert.equal(delivery(sent.snapshot)?.viewed, false)
    assert.deepEqual(sent.snapshot?.counts, { review: 1, working: 1, done: 0 })
    const lagged = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(lagged)
    assert.equal(delivery(lagged)?.bucket, 'working')
    assert.equal(lagged.cards.find(c => c.id === 'founder')?.bucket, 'review')
    sessions.list[1] = { ...sessions.list[1], turnOperationId: 'req-1', turnDeliveryId: 'turn-2',
      lastDirectHumanSubmittedAt: Date.now(), prompt: '再看一下', updatedAt: Date.now(), lastAssistantMessage: '修订说明已补齐。' }
    const done = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(done)
    const card = delivery(done)!
    assert.equal(card.bucket, 'review')
    assert.equal(card.viewed, false)
    assert.notEqual(card.reviewVersion, version)
    assert.equal(card.replyPreview, '修订说明已补齐。')
    assert.equal(Object.hasOwn(card, 'lastDirectHumanSubmittedAt'), false)
    assert.equal(Object.hasOwn(card, 'lastDirectHumanInputAt'), false)
    assert.equal(cli.sentReplies.length, 1)
    const posts = worker.posts.filter(p => p.event === 'board.changed')
    assert.ok(posts.length > 0)
    for (const post of posts) assertStrictJsonValue(post.payload)
  } finally { await worker.deactivate() }
})

test('child open rechecks membership, targets exact workspaces and never marks a parent or new review viewed', async () => {
  const { host, cli, sessions } = projectFixture()
  const [parent, a, b, c, d] = sessions.list
  parent.rawState = 'working'
  parent.activeChildIds = [a.id, b.id, c.id, d.id]
  parent.activeChildCount = 4
  for (const item of [a,b,c,d]) {
    item.rawState = 'working'
    item.isWorkspaceCoordinator = false
    item.hasLiveParent = true
    item.title = '同一个标题'
  }
  d.worktreeId = a.worktreeId
  a.activityTitle = '第一项工作'
  d.activityTitle = '第二项工作'
  const worker = await mountWorker(workerModule, { host })
  try {
    const open = (id: string) => worker.request('card.open', { parentId: parent.id, id })
    const snapshot = await worker.request('board.get', { refresh: true })
    assertStrictJsonValue(snapshot)
    assert.equal(snapshot.cards[0].activeChildren?.length, 4)
    for (const item of [a,b,c,d]) assert.equal((await open(item.id)).ok, true)
    assert.deepEqual(cli.focusedTabs, ['第一项工作', '同一个标题', '第二项工作'])
    assert.deepEqual(cli.focusedBots, [{ botName: '助手二', sessionId: b.id }])
    assert.equal(host.callsOf('workspace.open').length, 3)
    assert.equal((await open('not-a-child')).ok, false)
    parent.activeChildIds = [a.id,b.id,d.id]
    c.rawState = 'waiting'
    const stale = await open(c.id)
    assert.equal(stale.ok, false)
    assert.equal(stale.snapshot?.cards.find(row => row.id === c.id)?.viewed, false)
    assert.equal(host.callsOf('workspace.open').length, 3)
  } finally {
    await worker.deactivate()
  }
})

test('deactivate during an in-flight storage read halts agent.status.changed, workspace.changed and settings.onDidChange', async () => {
  const violations: string[] = []
  for (const trigger of ['agent.status.changed', 'workspace.changed', 'settings.onDidChange'] as const) {
    const sessions = { list: [testSession('s1')] }
    const baseCli = makeMockCli(sessions)
    let listCalls = 0
    workerModule.__setCliAdapterForTests({
      ...baseCli,
      async listSessions(opIds, tracked) {
        listCalls += 1
        return baseCli.listSessions(opIds, tracked)
      }
    })
    let pauseNextRead = false
    let readPaused!: () => void
    let releaseRead!: () => void
    const paused = new Promise<void>((resolve) => { readPaused = resolve })
    const gate = new Promise<void>((resolve) => { releaseRead = resolve })
    let writes = 0
    let settingsListener: (() => void) | null = null
    let settingsDisposed = false
    const worker = await mountWorker({
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          settings: {
            ...orca.settings,
            onDidChange(listener) {
              settingsListener = () => { if (!settingsDisposed) listener({} as never) }
              const sub = orca.settings.onDidChange(listener)
              return {
                dispose() {
                  settingsDisposed = true
                  sub.dispose()
                }
              }
            }
          },
          storage: {
            ...orca.storage,
            async get(key) {
              if (pauseNextRead) {
                pauseNextRead = false
                readPaused()
                await gate
              }
              return orca.storage.get(key)
            },
            async set(key, value) {
              writes += 1
              await orca.storage.set(key, value)
            }
          }
        })
      }
    })
    try {
      await worker.request('board.get', { refresh: true })
      const writesBefore = writes
      const statusBefore = worker.host.callsOf('statusBar.update').length
      const postsBefore = worker.posts.length
      const listBefore = listCalls

      sessions.list = [{ ...sessions.list[0], rawState: 'done', lastAssistantMessage: '新回复', updatedAt: 2000 }]
      pauseNextRead = true
      if (trigger === 'agent.status.changed') {
        await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 2000 })
      } else if (trigger === 'workspace.changed') {
        await worker.emit('workspace.changed', { context: { workspaceId: 'w', branch: '', displayName: '工作区', terminals: [] } })
      } else {
        assert.ok(settingsListener)
        settingsListener()
      }
      await paused
      await worker.deactivate()
      releaseRead()
      await new Promise((resolve) => setTimeout(resolve, 40))

      if (writes !== writesBefore) violations.push(`${trigger}:storage.set(${writes - writesBefore})`)
      if (worker.host.callsOf('statusBar.update').length !== statusBefore) {
        violations.push(`${trigger}:statusBar.update(${worker.host.callsOf('statusBar.update').length - statusBefore})`)
      }
      if (worker.posts.length !== postsBefore) violations.push(`${trigger}:panels.post(${worker.posts.length - postsBefore})`)
      if (trigger === 'agent.status.changed' && listCalls !== listBefore) {
        violations.push(`${trigger}:listSessions(${listCalls - listBefore})`)
      }
    } finally {
      releaseRead()
      await worker.deactivate()
    }
  }
  assert.deepEqual(violations, [])
})

test('deactivate during an in-flight listSessions and behind queued background events emits no writes, notifications, status updates or posts', async () => {
  const sessions = { list: [testSession('s1')] }
  const baseCli = makeMockCli(sessions)
  let pauseNextList = false
  let listPaused!: () => void
  let releaseList!: () => void
  const paused = new Promise<void>((resolve) => { listPaused = resolve })
  const gate = new Promise<void>((resolve) => { releaseList = resolve })
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions(opIds, tracked) {
      if (pauseNextList) {
        pauseNextList = false
        listPaused()
        await gate
      }
      return baseCli.listSessions(opIds, tracked)
    }
  })
  let reads = 0
  let writes = 0
  let settingsListener: (() => void) | null = null
  const host = mockHost({ settings: { notifyOnReviewReady: true } })
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        settings: {
          ...orca.settings,
          onDidChange(listener) {
            settingsListener = () => listener({} as never)
            return orca.settings.onDidChange(listener)
          }
        },
        storage: {
          ...orca.storage,
          async get(key) {
            reads += 1
            return orca.storage.get(key)
          },
          async set(key, value) {
            writes += 1
            await orca.storage.set(key, value)
          }
        }
      })
    }
  }, { host })
  try {
    await worker.request('board.get', { refresh: true })
    sessions.list = [{ ...sessions.list[0], rawState: 'done', lastAssistantMessage: '终稿完成', updatedAt: 3000 }]
    pauseNextList = true
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 3000 })
    await paused
    // Queue both workspace.changed and settings.onDidChange behind the in-flight refresh.
    await worker.emit('workspace.changed', { context: { workspaceId: 'w', branch: '', displayName: '工作区', terminals: [] } })
    assert.ok(settingsListener)
    settingsListener()

    const readsBefore = reads
    const writesBefore = writes
    const statusBefore = worker.host.callsOf('statusBar.update').length
    const postsBefore = worker.posts.length
    const notifyBefore = worker.host.callsOf('notifications.show').length

    await worker.deactivate()
    releaseList()
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(reads, readsBefore, 'queued background callbacks must not read storage after deactivate')
    assert.equal(writes, writesBefore, 'in-flight refresh must not write storage after deactivate')
    assert.equal(worker.host.callsOf('statusBar.update').length, statusBefore, 'must not update status bar after deactivate')
    assert.equal(worker.posts.length, postsBefore, 'must not post snapshot after deactivate')
    assert.equal(worker.host.callsOf('notifications.show').length, notifyBefore, 'must not notify after deactivate')
  } finally {
    releaseList()
    await worker.deactivate()
  }
})

test('deactivate awaits in-flight chunked or head storage writes and prevents stale overwrites of a newer worker instance', async () => {
  const makeBigSessions = (count: number, prefix: string, extra?: LiveSession): LiveSession[] => {
    const list: LiveSession[] = Array.from({ length: extra ? count - 1 : count }, (_, i) => ({
      ...testSession(`${prefix}-${i}-${((i * 2654435761) >>> 0).toString(36)}`),
      rawState: 'done',
      prompt: `批量任务-${prefix}-${i}`,
      lastAssistantMessage: `回复内容-${prefix}-${i}-${((i * 40503) % 99991).toString(36)}`,
      updatedAt: 1797559000000 + i
    }))
    if (extra) list.push(extra)
    return list
  }

  for (const mode of ['overflow-7000-to-7000', 'head-7000-to-2', 'overflow-reject'] as const) {
    const shared = new Map<string, unknown>()
    const sharedStorage = {
      async get(key: string) { return (shared.get(key) ?? null) as never },
      async set(key: string, value: unknown) { shared.set(key, value) }
    }

    const oldSessions = { list: makeBigSessions(7000, 'old') }
    let pauseTarget: 'overflow' | 'head' | null = mode === 'head-7000-to-2' ? 'head' : 'overflow'
    let writePaused!: () => void
    let releaseWrite!: () => void
    const paused = new Promise<void>((resolve) => { writePaused = resolve })
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve })
    const oldWritesAfterDeactivate: string[] = []
    let oldDeactivated = false

    workerModule.__setCliAdapterForTests(makeMockCli(oldSessions))
    const oldWorker = await mountWorker({
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          storage: {
            ...orca.storage,
            async get(key) { return sharedStorage.get(key) },
            async set(key, value) {
              if (oldDeactivated) oldWritesAfterDeactivate.push(key)
              const matchOverflow = pauseTarget === 'overflow' && key.startsWith('review-store-v1-gzip-')
              const matchHead = pauseTarget === 'head' && key === 'review-store-v1-gzip'
              if (matchOverflow || matchHead) {
                pauseTarget = null
                writePaused()
                await gate
                if (mode === 'overflow-reject') throw new Error('disk io error')
              }
              await sharedStorage.set(key, value)
            }
          }
        })
      }
    })

    let newWorker: Awaited<ReturnType<typeof mountWorker>> | undefined
    try {
      const firstReq = oldWorker.request('board.get', { refresh: true }).catch(() => undefined)
      await paused

      const statusBefore = oldWorker.host.callsOf('statusBar.update').length
      const postsBefore = oldWorker.posts.length
      oldDeactivated = true
      let stopFinished = false
      const stopping = oldWorker.deactivate().then(() => { stopFinished = true })
      await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(stopFinished, false, mode + ': deactivate must wait for already-issued storage.set to settle')

      releaseWrite()
      await stopping
      await firstReq
      await new Promise((resolve) => setTimeout(resolve, 25))

      assert.equal(stopFinished, true, mode + ': deactivate must resolve once in-flight write settles')
      assert.deepEqual(oldWritesAfterDeactivate, [], mode + ': deactivated worker must not start any further storage.set')
      assert.equal(oldWorker.host.callsOf('statusBar.update').length, statusBefore)
      assert.equal(oldWorker.posts.length, postsBefore)

      if (mode === 'overflow-reject') continue

      const marker: LiveSession = {
        ...testSession('new-instance'),
        rawState: 'done',
        title: '新实例任务',
        lastAssistantMessage: '新实例已保存',
        updatedAt: 1797569999999
      }
      const nextSessions = mode === 'overflow-7000-to-7000'
        ? { list: makeBigSessions(7000, 'new', marker) }
        : { list: [marker, { ...testSession('new-instance-2'), rawState: 'working' as const, title: '新实例运行中', updatedAt: 1797569999998 }] }

      workerModule.__setCliAdapterForTests(makeMockCli(nextSessions))
      newWorker = await mountWorker({
        ...workerModule,
        default(orca) {
          workerModule.default({
            ...orca,
            storage: {
              ...orca.storage,
              async get(key) { return sharedStorage.get(key) },
              async set(key, value) { await sharedStorage.set(key, value) }
            }
          })
        }
      })
      const newSnap = await newWorker.request('board.get', { refresh: true })
      assert.equal(newSnap.cards.length, nextSessions.list.length)
      assert.ok(newSnap.cards.some((c) => c.id === 'new-instance'))

      // Directly unpack persisted gzip store to prove chunk integrity and zero clobber.
      const persisted = await createReviewStore(sharedStorage).loadStore()
      assert.ok('new-instance' in persisted.records, mode + ': persisted store must contain new-instance')
      if (mode === 'head-7000-to-2') {
        assert.equal(Object.keys(persisted.records).length, 7002, 'old 7000 + 2 new merged without losing new-instance')
      } else {
        assert.equal(Object.keys(persisted.records).length, 7000, 'new 7000-record multi-part store must unpack cleanly without chunk corruption')
      }
      const reloaded = await newWorker.request('board.get', {})
      assert.equal(reloaded.error, null)
      assert.ok(reloaded.cards.some((c) => c.id === 'new-instance'))
    } finally {
      releaseWrite()
      await oldWorker.deactivate()
      await newWorker?.deactivate()
    }
  }
})

test('card.detail stops before calling readLatestReply if deactivate runs during loadStore', async () => {
  const sessions = { list: [{ ...testSession('s1'), rawState: 'done' as const, lastAssistantMessage: '回复', updatedAt: 2000 }] }
  const baseCli = makeMockCli(sessions)
  let readLatestCalls = 0
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readLatestReply(id) {
      readLatestCalls += 1
      return baseCli.readLatestReply(id)
    }
  })
  let pauseRead = false
  let readPaused!: () => void
  let releaseRead!: () => void
  const paused = new Promise<void>((resolve) => { readPaused = resolve })
  const gate = new Promise<void>((resolve) => { releaseRead = resolve })
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        storage: {
          ...orca.storage,
          async get(key) {
            if (pauseRead) {
              pauseRead = false
              readPaused()
              await gate
            }
            return orca.storage.get(key)
          }
        }
      })
    }
  })
  try {
    await worker.request('board.get', { refresh: true })
    pauseRead = true
    const detailReq = worker.request('card.detail', { id: 's1' })
    await paused
    await worker.deactivate()
    releaseRead()
    const res = await detailReq
    assert.equal(res.ok, false)
    assert.equal(readLatestCalls, 0)
  } finally {
    releaseRead()
    await worker.deactivate()
  }
})

test('default settings suppress persisted Bot delegated deliverables and honor live setting toggles', async () => {
  const botId = projectId(1)
  const workerId = projectId(2)
  const humanId = projectId(3)
  const now = Date.now()
  const sessions: { list: LiveSession[] } = {
    list: [
      { ...testSession(botId), rawState: 'done', botName: '总控助手', title: '总控助手', updatedAt: now - 1000, lastAssistantMessage: '汇总完成' },
      {
        ...testSession(workerId), rawState: 'done', title: '内部执行子工', turnReviewOwner: 'agent',
        updatedAt: now - 2000, lastAssistantMessage: '已回传上级',
        completedDeliverables: [{
          deliverableKey: 'item:u301:ctx_301', deliverableVersion: 'ctx_301:1000:msg_301',
          subject: '内部任务', summary: '子工回报', deliveredAt: now - 2000,
          fromBotName: '总控助手', fromBotSessionId: botId, sourceKind: 'bot_item_lead', itemNumber: 301
        }]
      },
      { ...testSession(humanId), rawState: 'done', title: '本人直接对话', turnReviewOwner: 'human', updatedAt: now - 3000, lastAssistantMessage: '本人提问回复' }
    ]
  }
  const baseCli = makeMockCli(sessions)
  const receivedFlags: boolean[] = []
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions(opIds, tracked, options) {
      receivedFlags.push(Boolean(options?.includeBotDelegatedDeliverables))
      const raw = await baseCli.listSessions(opIds, tracked, options)
      if (!options?.includeBotDelegatedDeliverables) {
        return raw.map(({ completedDeliverables: _omit, ...rest }) => rest)
      }
      return raw
    }
  })

  // Pre-seed a v0.2.0 gzip store with a persisted bot_item_lead card on workerId.
  const hostSettings: Record<string, unknown> = { seedExistingDoneOnFirstRun: false }
  let settingsListener: (() => void) | null = null
  const host = mockHost({ settings: hostSettings })
  const shared = new Map<string, unknown>()
  const sharedStorage = {
    async get(k: string) { return (shared.get(k) ?? null) as never },
    async set(k: string, v: unknown) { shared.set(k, v) }
  }
  await createReviewStore(sharedStorage).saveStore({
    version: 1, bootstrapped: true, delegationMigrationV3: true,
    records: {
      [workerId]: {
        id: workerId, bucket: 'review', suppressed: false, lastRawState: 'done', lastUpdatedAt: now - 2000,
        lastReplyHash: 'h', reviewSinceAt: now - 2000, completedAt: null, completedTurnAt: null, completedReplyHash: null,
        lastSeenAt: now - 1000,
        pendingDeliverables: sessions.list[1].completedDeliverables,
        deliveryBase: { bucket: 'done', suppressed: true, reviewSinceAt: null, running: false }
      }
    }
  })

  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        storage: {
          ...orca.storage,
          async get(key) { return sharedStorage.get(key) },
          async set(key, value) { await sharedStorage.set(key, value) }
        },
        settings: {
          ...orca.settings,
          async get() { return { ...hostSettings } },
          onDidChange(listener) {
            settingsListener = () => listener({} as never)
            return orca.settings.onDidChange(listener)
          }
        }
      })
    }
  }, { host })

  try {
    // Default (includeBotDelegatedDeliverables unset -> false): leaked bot_item_lead is migrated out!
    const snap1 = await worker.request('board.get', { refresh: true })
    assert.deepEqual(receivedFlags, [false])
    assert.deepEqual(snap1.cards.filter(c => c.bucket === 'review').map(c => c.id).sort(), [botId, humanId].sort())
    assert.ok(!snap1.cards.some(c => c.id === workerId))

    // Opt-in toggle ON -> refreshes immediately and shows workerId deliverable.
    hostSettings.includeBotDelegatedDeliverables = true
    assert.ok(settingsListener)
    settingsListener()
    await new Promise(resolve => setTimeout(resolve, 60))
    const snap2 = await worker.request('board.get', {})
    assert.equal(receivedFlags.at(-1), true)
    assert.ok(snap2.cards.some(c => c.id === workerId && c.bucket === 'review'))

    // Toggle back OFF -> cleans workerId back out immediately.
    hostSettings.includeBotDelegatedDeliverables = false
    settingsListener()
    await new Promise(resolve => setTimeout(resolve, 60))
    const snap3 = await worker.request('board.get', {})
    assert.equal(receivedFlags.at(-1), false)
    assert.ok(!snap3.cards.some(c => c.id === workerId))
  } finally {
    await worker.deactivate()
  }
})

test('concurrent deactivate calls share the same stopPromise and wait for in-flight writes to settle', async () => {
  const sessions = { list: [testSession('s-conc')] }
  workerModule.__setCliAdapterForTests(makeMockCli(sessions))
  let pauseWrite = true
  let writePaused!: () => void
  let releaseWrite!: () => void
  const paused = new Promise<void>(resolve => { writePaused = resolve })
  const gate = new Promise<void>(resolve => { releaseWrite = resolve })

  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        storage: {
          ...orca.storage,
          async set(key, value) {
            if (pauseWrite) {
              pauseWrite = false
              writePaused()
              await gate
            }
            return orca.storage.set(key, value)
          }
        }
      })
    }
  })

  try {
    const req = worker.request('board.get', { refresh: true })
    await paused
    let firstDone = false
    let secondDone = false
    const p1 = workerModule.deactivate().then(() => { firstDone = true })
    const p2 = workerModule.deactivate().then(() => { secondDone = true })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(firstDone, false, 'first deactivate must await in-flight write')
    assert.equal(secondDone, false, 'concurrent second deactivate must reuse stopPromise and await in-flight write')
    releaseWrite()
    await Promise.all([p1, p2, req])
    assert.equal(firstDone, true)
    assert.equal(secondDone, true)
  } finally {
    releaseWrite()
    await worker.deactivate()
  }
})

test('rapid consecutive reloads wait for priorStop so instance 1 stale write cannot overwrite instance 3 sign-off', async () => {
  for (const mode of ['deactivate-then-reload', 'direct-reactivate', 'prior-write-reject'] as const) {
    const shared = new Map<string, unknown>()
    const sharedStorage = {
      async get(key: string) { return (shared.get(key) ?? null) as never },
      async set(key: string, value: unknown) { shared.set(key, value) }
    }
    const baseSession: LiveSession = {
      ...testSession('s-rapid'), rawState: 'done', title: '待签收任务',
      lastAssistantMessage: '终稿已备好', updatedAt: 5000
    }
    workerModule.__setCliAdapterForTests(makeMockCli({ list: [baseSession] }))

    let pauseWrite = true
    let writePaused!: () => void
    let releaseWrite!: () => void
    const paused = new Promise<void>(resolve => { writePaused = resolve })
    const gate = new Promise<void>(resolve => { releaseWrite = resolve })
    const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })

    const mountWithShared = (interceptFirstWrite: boolean) => mountWorker({
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          storage: {
            ...orca.storage,
            async get(key) { return sharedStorage.get(key) },
            async set(key, value) {
              if (interceptFirstWrite && pauseWrite) {
                pauseWrite = false
                writePaused()
                await gate
                if (mode === 'prior-write-reject') throw new Error('disk io error')
              }
              await sharedStorage.set(key, value)
            }
          }
        })
      }
    }, { host })

    const w1 = await mountWithShared(true)
    let w2: Awaited<ReturnType<typeof mountWorker>> | undefined
    let w3: Awaited<ReturnType<typeof mountWorker>> | undefined
    try {
      const req1 = w1.request('board.get', { refresh: true }).catch(() => undefined)
      await paused

      let stop1: Promise<void> | undefined
      if (mode !== 'direct-reactivate') {
        stop1 = w1.deactivate()
      }
      w2 = await mountWithShared(false)
      let stop2Done = false
      const stop2 = w2.deactivate().then(() => { stop2Done = true })
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(stop2Done, false, mode + ': instance 2 deactivate must await priorStop from instance 1')

      releaseWrite()
      await Promise.all([stop1 ?? Promise.resolve(), stop2, req1])
      assert.equal(stop2Done, true, mode + ': instance 2 deactivate resolves once instance 1 write settles')

      w3 = await mountWithShared(false)
      const snap = await w3.request('board.get', { refresh: true })
      const card = snap.cards.find(c => c.id === 's-rapid')!
      assert.equal(card.bucket, 'review')
      const signed = await w3.request('card.complete', { id: 's-rapid', reviewVersion: card.reviewVersion })
      assert.equal(signed.ok, true)
      assert.equal(signed.snapshot?.cards.find(c => c.id === 's-rapid')?.bucket, 'done')

      const persisted = await createReviewStore(sharedStorage).loadStore()
      assert.equal(persisted.records['s-rapid'].bucket, 'done', mode + ': stale write must never clobber instance 3 sign-off')
    } finally {
      releaseWrite()
      await w1.deactivate()
      await w2?.deactivate()
      await w3?.deactivate()
    }
  }
})
