import { Buffer } from 'node:buffer'
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import type { BoardSnapshot, LiveSession } from './protocol'
import { applyWorktreeHierarchy, type FocusNativeChatOptions, type OrcaCliAdapter } from './orcaCli'
import { createReviewStore } from './reviewStore'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setCliAdapterOptionsForTests(null)
  workerModule.__setCardOpenTimeoutForTests(null)
  workerModule.__setBackgroundFocusTimeoutForTests(null)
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

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  openPanelResult:
    | { ok: boolean; error?: string }
    | ((panelId: string) => Promise<{ ok: boolean; error?: string }>) = { ok: true }
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  openedPanels: string[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const openedPanels: string[] = []
  return {
    sentReplies,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    openedPanels,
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
    },
    async openOwnPanel(panelId) {
      openedPanels.push(panelId)
      return typeof openPanelResult === 'function' ? openPanelResult(panelId) : openPanelResult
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
      worktreeId: 'project-' + n, workspace: '同名工作区', repo: '示例项目', lastAssistantMessage: '初版' + n,
      ...(n === 2 ? { botName: '助手二' } : {})
    }))
  ]
  const sessions = { list }
  const workspaces = [4, 1, 3].map(n => ({
    id: 'folder:project-' + n, kind: 'folder', project: '示例项目', name: '同名工作区',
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
    { repo: '示例项目', bot, workspaceKind: 'git', agents: [{ orcaSessionId: project, paneKey: 'pp' }] },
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
    sessions.list[1].repo = '示例项目'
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
    assert.ok(worker.logs.some(line => line.includes('工作区切换未确认') && line.includes('目标 id folder') && line.includes('当前 id worktree')))
    assert.ok(worker.logs.every(line => !line.includes('project-1') && !line.includes('project-4')))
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

// PR #1 regression: hostError rejection during background refresh / workspace.changed / settings.onDidChange
test('a host storage.set timeout during a background refresh is logged, not left as an unhandled rejection', async () => {
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [testSession('s-timeout')] }))
  const worker = await mountWorker(workerModule, {
    host: mockHost({
      results: {
        'storage.set': () => {
          throw hostError('timeout', 'storage.set timed out')
        }
      }
    })
  })
  try {
    await worker.emit('agent.status.changed', { workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: Date.now() })
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && !worker.logs.some((line) => line.includes('storage.set timed out'))) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(worker.logs.some((line) => line.includes('storage.set timed out')), worker.logs.join('\n'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('a host storage.get rejection during workspace.changed immediate publish is caught and logged before debounce refresh', async () => {
  const sessions = { list: [testSession('s-ws-err')] }
  const baseCli = makeMockCli(sessions)
  let listCalls = 0
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      listCalls += 1
      return baseCli.listSessions()
    }
  })
  let failGet = false
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        storage: {
          ...orca.storage,
          async get(key) {
            if (failGet) throw hostError('timeout', 'ws publish storage.get timed out')
            return orca.storage.get(key)
          }
        }
      })
    }
  })
  try {
    await worker.request('board.get', { refresh: true })
    assert.equal(listCalls, 1)
    failGet = true
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'w', displayName: '工作区', branch: 'main', terminals: [] }
    })
    // Wait strictly shorter than DEBOUNCE_MS (400ms) so scheduleRefresh has NOT fired yet.
    const deadline = Date.now() + 200
    while (Date.now() < deadline && !worker.logs.some((l) => l.includes('ws publish storage.get timed out'))) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(listCalls, 1, 'failure must come from workspace.changed immediate publish, not debounced refresh')
    assert.ok(worker.logs.some((l) => l.includes('ws publish storage.get timed out')), worker.logs.join('\n'))
  } finally {
    await worker.deactivate()
  }
})

test('a host storage.get rejection during settings.onDidChange publish is caught and logged without triggering refresh', async () => {
  const sessions = { list: [testSession('s-settings-err')] }
  const baseCli = makeMockCli(sessions)
  let listCalls = 0
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessions() {
      listCalls += 1
      return baseCli.listSessions()
    }
  })
  let failGet = false
  let settingsListener: (() => void) | null = null
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        // Ignore the initial workspace.changed replay so no debounced refresh can mask settings.onDidChange.
        events: {
          on(event, handler) {
            if (event === 'workspace.changed') return { dispose() {} }
            return orca.events.on(event, handler)
          }
        },
        storage: {
          ...orca.storage,
          async get(key) {
            if (failGet) throw hostError('timeout', 'settings publish storage.get timed out')
            return orca.storage.get(key)
          }
        },
        settings: {
          ...orca.settings,
          onDidChange(listener) {
            settingsListener = () => listener({} as never)
            return orca.settings.onDidChange(listener)
          }
        }
      })
    }
  })
  try {
    await worker.request('board.get', { refresh: true })
    assert.equal(listCalls, 1)
    failGet = true
    assert.ok(settingsListener)
    settingsListener()
    const deadline = Date.now() + 200
    while (Date.now() < deadline && !worker.logs.some((l) => l.includes('settings publish storage.get timed out'))) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(listCalls, 1, 'settings publish must not fall back to refreshInternal')
    assert.ok(worker.logs.some((l) => l.includes('settings publish storage.get timed out')), worker.logs.join('\n'))
  } finally {
    await worker.deactivate()
  }
})

// PR #2 regressions: status bar `open-board` command, fallback, concurrency, and disposed/reload guards.
test('status bar command open-board opens the board panel, and falls back to toggling the right sidebar on failure or throw', async () => {
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.command('open-board')
    assert.deepEqual(cli.openedPanels, ['review-board'])
    assert.equal(host.callsOf('commands.run').length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }

  const failing = makeMockCli({ list: [] }, { ok: false, error: 'no_workspace' })
  workerModule.__setCliAdapterForTests(failing)
  const host2 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  try {
    await worker2.command('open-board')
    assert.deepEqual(failing.openedPanels, ['review-board'])
    assert.deepEqual(host2.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
    assert.ok(worker2.logs.some((line) => line.includes('no_workspace')))
    assert.deepEqual(worker2.refusals, [])
  } finally {
    await worker2.deactivate()
  }

  const throwing = makeMockCli({ list: [] }, async () => {
    throw new Error('cli spawn failed')
  })
  workerModule.__setCliAdapterForTests(throwing)
  const host3 = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker3 = await mountWorker(workerModule, { host: host3 })
  try {
    await worker3.command('open-board')
    assert.deepEqual(host3.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
    assert.ok(worker3.logs.some((line) => line.includes('cli spawn failed')))
    assert.deepEqual(worker3.refusals, [])
  } finally {
    await worker3.deactivate()
  }
})

test('open-board deduplicates concurrent clicks and never triggers fallback or logs after deactivate/reload', async () => {
  let releaseOpen!: (result: { ok: boolean; error?: string }) => void
  let openCalls = 0
  const cli = makeMockCli({ list: [] }, async () => {
    openCalls += 1
    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      releaseOpen = resolve
    })
  })
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const p1 = worker.command('open-board')
    const p2 = worker.command('open-board')
    assert.equal(openCalls, 1, 'concurrent status-bar clicks must share the in-flight open-board promise')
    releaseOpen({ ok: true })
    await Promise.all([p1, p2])
    assert.equal(host.callsOf('commands.run').length, 0)

    // Deactivate while an open-board call is still in flight -> no fallback commands.run or log after stop.
    const logsBefore = worker.logs.length
    const p3 = worker.command('open-board')
    assert.equal(openCalls, 2)
    await worker.deactivate()
    releaseOpen({ ok: false, error: 'no_workspace' })
    await p3
    assert.equal(host.callsOf('commands.run').length, 0, 'disposed worker must not call commands.run on late open failure')
    assert.equal(worker.logs.length, logsBefore, 'disposed worker must not log after deactivate')
  } finally {
    await worker.deactivate()
  }
})

// PR #6 regressions: Orca lists a workspace with an identity key as `identity:<key>`, while a
// session still carries `<repoId>::<path>`. Every id and path here is made up.
const identityId = (key: string) => 'identity:wt2:local:' + key
function identityFixture(path = '/tmp/demo/alpha') {
  const row = (key: string, projectId: string, rowPath: string, name: string) => ({
    id: identityId(key), kind: 'worktree', name, project: '示例项目', projectId, path: rowPath, branch: 'main', hostId: 'local'
  })
  const target = row('a', 'repo-a', path, '甲区')
  const workspaces = [
    row('b', 'repo-a', '/tmp/demo/beta', '乙区'),
    row('c', 'repo-c', path, '丙区'),
    target
  ]
  const session: LiveSession = {
    ...testSession('s1'), rawState: 'done', title: '导航改版', lastAssistantMessage: '初版完成，请查看',
    worktreeId: 'repo-a::' + path, workspace: '甲区', repo: '示例项目'
  }
  const peer: LiveSession = { ...session, id: 's2', paneKey: 'p2', title: '其他对话' }
  const sessions = { list: [session, peer] }
  const context: { workspaceId?: string; displayName: string; branch: string; terminals: never[] } =
    { workspaceId: identityId('b'), displayName: '乙区', branch: 'main', terminals: [] }
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': () => ({ ...context }),
      'workspace.open': ({ workspaceId }: { workspaceId: string }) => {
        const hit = workspaces.find((w) => w.id === workspaceId)
        if (!hit) return { opened: false }
        Object.assign(context, { workspaceId, displayName: hit.name })
        return { opened: true }
      }
    }
  })
  const cli = makeMockCli(sessions)
  workerModule.__setCliAdapterForTests(cli)
  return { sessions, session, peer, workspaces, target, context, host, cli }
}

async function openIdentityCard(f: ReturnType<typeof identityFixture>) {
  const worker = await mountWorker(workerModule, { host: f.host })
  try {
    const before = (await worker.request('board.get', { refresh: true })).cards.find((c) => c.id === 's1')
    const result = await worker.request('card.open', { id: 's1', reviewVersion: before?.reviewVersion })
    const after = (await worker.request('board.get', { refresh: true })).cards.find((c) => c.id === 's1')
    assert.deepEqual(worker.refusals, [])
    return { result, before, after, logs: worker.logs }
  } finally {
    await worker.deactivate()
  }
}

test('identity: a legacy session id opens the matching identity row by its original id and is marked viewed', async () => {
  for (const path of ['/tmp/demo/alpha', '/tmp/示例 目录/甲 区', '/tmp/demo::nested/alpha']) {
    const f = identityFixture(path)
    const { result, before, after } = await openIdentityCard(f)
    assert.equal(before?.viewed, false)
    assert.equal(result.ok, true, `${path}: ${result.message}`)
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
    assert.equal(after?.bucket, 'review')
    assert.equal(after?.viewed, true)
  }
})

test('identity: focus is confirmed when readContext reports the identity id, the original id or no id', async () => {
  for (const reported of [identityId('a'), 'repo-a::/tmp/demo/alpha', 'worktree:repo-a::/tmp/demo/alpha', undefined]) {
    const f = identityFixture()
    f.host.respond('workspace.readContext', {
      ...(reported ? { workspaceId: reported } : {}), displayName: '甲区', branch: 'main', terminals: []
    })
    const { result, after } = await openIdentityCard(f)
    assert.equal(result.ok, true, `${reported}: ${result.message}`)
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
    assert.equal(after?.viewed, true)
  }
})

test('identity: focus landing in another workspace neither clicks nor marks the card viewed', async () => {
  for (const wrong of [
    { workspaceId: identityId('b'), displayName: '甲区' },
    { workspaceId: 'repo-a::/tmp/demo/beta', displayName: '甲区' },
    { workspaceId: 'repo-c::/tmp/demo/alpha', displayName: '甲区' },
    { displayName: '乙区' }
  ]) {
    const f = identityFixture()
    f.host.respond('workspace.readContext', { ...wrong, branch: 'main', terminals: [] })
    const { result, after } = await openIdentityCard(f)
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
    assert.equal(result.ok, false)
    assert.ok(result.message?.includes('未能确认已进入原工作区'), result.message)
    assert.deepEqual(f.cli.focusedTabs, [])
    assert.deepEqual(f.cli.focused, [])
    assert.equal(after?.bucket, 'review')
    assert.equal(after?.viewed, false)
  }
})

test('identity: focus moving away during the click is reported and never marks the card viewed', async () => {
  const f = identityFixture()
  const focus = f.cli.focusNativeChatTab
  f.cli.focusNativeChatTab = async (title, options) => {
    const res = await focus(title, options)
    Object.assign(f.context, { workspaceId: identityId('b'), displayName: '乙区' })
    return res
  }
  const { result, after } = await openIdentityCard(f)
  assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
  assert.equal(result.ok, false)
  assert.ok(result.message?.includes('当前工作区已变化'), result.message)
  assert.equal(after?.viewed, false)
})

test('identity: a duplicate title in the same workspace refuses to click', async () => {
  for (const worktreeId of ['repo-a::/tmp/demo/alpha', 'worktree:repo-a::/tmp/demo/alpha', identityId('a')]) {
    const f = identityFixture()
    f.peer.title = f.session.title
    f.peer.worktreeId = worktreeId
    const { result, after } = await openIdentityCard(f)
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
    assert.equal(result.ok, false)
    assert.ok(result.message?.includes('未能自动定位'), result.message)
    assert.deepEqual(f.cli.focusedTabs, [], worktreeId)
    assert.equal(after?.viewed, false)
  }
})

test('identity: a duplicate title in another workspace does not block the click', async () => {
  for (const worktreeId of ['repo-a::/tmp/demo/beta', 'repo-c::/tmp/demo/alpha']) {
    const f = identityFixture()
    f.peer.title = f.session.title
    f.peer.worktreeId = worktreeId
    const { result } = await openIdentityCard(f)
    assert.equal(result.ok, true, `${worktreeId}: ${result.message}`)
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
    assert.deepEqual(f.cli.focusedTabOptions[0]?.otherTitles, [])
    assert.deepEqual(f.cli.focusedTabOptions[0]?.otherWorkspaceTitles, ['导航改版'])
  }
})

test('identity: a terminal session opens through focusSession only after its workspace is confirmed', async () => {
  const f = identityFixture()
  f.session.kind = 'terminal'
  const { result } = await openIdentityCard(f)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
  assert.deepEqual(f.cli.focused, ['s1'])
  assert.deepEqual(f.cli.focusedTabs, [])
})

test('identity: a Bot session never lists or opens workspaces', async () => {
  const f = identityFixture()
  f.session.botName = 'demo-bot'
  const { result } = await openIdentityCard(f)
  assert.equal(result.ok, true)
  assert.deepEqual(f.cli.focusedBots, [{ botName: 'demo-bot', sessionId: 's1' }])
  assert.equal(f.host.callsOf('workspace.list').length, 0)
  assert.equal(f.host.callsOf('workspace.open').length, 0)
})

test('identity: a truncated listing opens an id hit and refuses when only the names match', async () => {
  const hit = identityFixture()
  hit.host.respond('workspace.list', { workspaces: hit.workspaces, truncated: true })
  const opened = await openIdentityCard(hit)
  assert.equal(opened.result.ok, true, opened.result.message)
  assert.deepEqual(hit.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])

  const legacy = identityFixture()
  legacy.target.id = legacy.session.worktreeId
  legacy.host.respond('workspace.list', { workspaces: legacy.workspaces, truncated: true })
  assert.equal((await openIdentityCard(legacy)).result.ok, true)
  assert.deepEqual(legacy.host.callsOf('workspace.open'), [{ workspaceId: legacy.session.worktreeId }])

  const miss = identityFixture()
  miss.session.worktreeId = 'repo-a::/tmp/demo/gone'
  miss.host.respond('workspace.list', { workspaces: miss.workspaces, truncated: true })
  const refused = await openIdentityCard(miss)
  assert.equal(refused.result.ok, false)
  assert.equal(miss.host.callsOf('workspace.open').length, 0)
  assert.deepEqual(miss.cli.focusedTabs, [])
  assert.equal(refused.after?.viewed, false)
})

test('identity: hosts sharing one id, and rows without projectId or path, are refused without switching', async () => {
  const twins = identityFixture()
  twins.host.respond('workspace.list', {
    workspaces: [twins.target, { ...twins.target, id: identityId('remote'), hostId: 'ssh-1' }], truncated: false
  })
  const partial = identityFixture()
  const { projectId: _projectId, ...noProject } = partial.target
  partial.host.respond('workspace.list', { workspaces: [noProject, { ...partial.target, projectId: null }], truncated: false })
  for (const f of [twins, partial]) {
    workerModule.__setCliAdapterForTests(f.cli)
    const { result, after } = await openIdentityCard(f)
    assert.equal(result.ok, false)
    assert.equal(f.host.callsOf('workspace.open').length, 0)
    assert.deepEqual(f.cli.focusedTabs, [])
    assert.equal(after?.viewed, false)
  }
})

const REMOTE = 'ssh:demo'
const LEGACY_ID = 'repo-a::/tmp/demo/alpha'

function assertRefusedBeforeOpen(
  f: ReturnType<typeof identityFixture>, { result, after }: Awaited<ReturnType<typeof openIdentityCard>>, label: string
) {
  assert.equal(result.ok, false, label)
  assert.ok(result.message?.includes('无法唯一确认原工作区'), `${label}: ${result.message}`)
  assert.equal(f.host.callsOf('workspace.open').length, 0, label)
  assert.deepEqual(f.cli.focusedTabs, [], label)
  assert.deepEqual(f.cli.focused, [], label)
  assert.equal(after?.bucket, 'review', label)
  assert.equal(after?.viewed, false, label)
}

test('host: a session is never opened through the only listed row when that row is on another host', async () => {
  for (const id of [identityId('a'), LEGACY_ID]) {
    for (const truncated of [false, true]) {
      for (const peerTitle of ['导航改版', '其他对话']) {
        const f = identityFixture()
        f.target.id = id
        f.session.hostId = REMOTE
        Object.assign(f.peer, { hostId: 'local', title: peerTitle })
        f.host.respond('workspace.list', { workspaces: f.workspaces, truncated })
        assertRefusedBeforeOpen(f, await openIdentityCard(f), `${id} ${truncated} ${peerTitle}`)
      }
    }
  }
})

test('host: terminal sessions and name-only matches also refuse a row on another host', async () => {
  for (const over of [{ kind: 'terminal' as const }, { worktreeId: '' }]) {
    const f = identityFixture()
    Object.assign(f.session, { hostId: REMOTE, ...over })
    assertRefusedBeforeOpen(f, await openIdentityCard(f), JSON.stringify(over))
  }
})

test('host: identity rows for one path on two hosts open the row on the session host', async () => {
  for (const [hostId, otherHost, expected] of [['local', REMOTE, 'a'], [REMOTE, 'local', 'remote']]) {
    const f = identityFixture()
    f.workspaces.push({ ...f.target, id: identityId('remote'), hostId: REMOTE })
    f.host.respond('workspace.list', { workspaces: f.workspaces, truncated: false })
    f.session.hostId = hostId
    Object.assign(f.peer, { hostId: otherHost, title: f.session.title })
    const { result, after } = await openIdentityCard(f)
    assert.equal(result.ok, true, `${hostId}: ${result.message}`)
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId(expected) }])
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
    assert.deepEqual(f.cli.focusedTabOptions[0]?.otherTitles, [])
    assert.deepEqual(f.cli.focusedTabOptions[0]?.otherWorkspaceTitles, ['导航改版'])
    assert.equal(after?.viewed, true)
  }
})

test('host: two rows with exactly the same id are refused before switching, even when the host picks one', async () => {
  for (const id of [LEGACY_ID, identityId('a')]) {
    for (const hostId of ['local', REMOTE, undefined]) {
      const f = identityFixture()
      f.target.id = id
      f.workspaces.push({ ...f.target, hostId: REMOTE })
      f.host.respond('workspace.list', { workspaces: f.workspaces, truncated: false })
      if (hostId) f.session.hostId = hostId
      assertRefusedBeforeOpen(f, await openIdentityCard(f), `${id} ${hostId}`)
    }
  }
})

test('host: a same-title session on the same or an unnamed host refuses to click', async () => {
  for (const [sessionHost, peerHost, targetHost] of [
    ['local', 'local', 'local'],
    ['local', undefined, 'local'],
    [undefined, 'local', 'local'],
    [REMOTE, 'local', null]
  ]) {
    const f = identityFixture()
    f.host.respond('workspace.list', {
      workspaces: f.workspaces.map((w) => (w === f.target ? { ...w, hostId: targetHost ?? null } : w)), truncated: false
    })
    if (sessionHost) f.session.hostId = sessionHost
    f.peer.title = f.session.title
    if (peerHost) f.peer.hostId = peerHost
    const { result, after } = await openIdentityCard(f)
    const label = JSON.stringify([sessionHost, peerHost, targetHost])
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }], label)
    assert.equal(result.ok, false, label)
    assert.ok(result.message?.includes('未能自动定位'), `${label}: ${result.message}`)
    assert.deepEqual(f.cli.focusedTabs, [], label)
    assert.equal(after?.viewed, false, label)
  }
})

test('host: same-title peers are compared with the opened row, not with a session that names no host', async () => {
  const f = identityFixture()
  Object.assign(f.peer, { title: f.session.title, hostId: REMOTE })
  const { result } = await openIdentityCard(f)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
  assert.deepEqual(f.cli.focusedTabOptions[0]?.otherWorkspaceTitles, ['导航改版'])
})

test('host: a row or session that names no host does not block opening', async () => {
  for (const [sessionHost, targetHost] of [['local', null], [REMOTE, null], [undefined, 'local'], [undefined, null]]) {
    const f = identityFixture()
    f.host.respond('workspace.list', {
      workspaces: [{ ...f.target, hostId: targetHost }], truncated: false
    })
    if (sessionHost) f.session.hostId = sessionHost
    const { result, after } = await openIdentityCard(f)
    const label = JSON.stringify([sessionHost, targetHost])
    assert.equal(result.ok, true, `${label}: ${result.message}`)
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }], label)
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'], label)
    assert.equal(after?.viewed, true, label)
  }
})

test('host: a session without a worktreeId keeps matching by repo and workspace name', async () => {
  const f = identityFixture()
  Object.assign(f.session, { worktreeId: '', hostId: 'local' })
  const { result, after } = await openIdentityCard(f)
  assert.equal(result.ok, true, result.message)
  assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
  assert.equal(after?.viewed, true)

  const repeated = identityFixture()
  repeated.session.worktreeId = ''
  repeated.host.respond('workspace.list', {
    workspaces: [repeated.target, { ...repeated.target, name: '另一台', hostId: REMOTE }], truncated: false
  })
  assertRefusedBeforeOpen(repeated, await openIdentityCard(repeated), 'duplicate raw id even without worktreeId')

  const truncated = identityFixture()
  truncated.session.worktreeId = ''
  truncated.host.respond('workspace.list', { workspaces: truncated.workspaces, truncated: true })
  assertRefusedBeforeOpen(truncated, await openIdentityCard(truncated), 'truncated')

  const twice = identityFixture()
  twice.session.worktreeId = ''
  twice.host.respond('workspace.list', {
    workspaces: [twice.target, { ...twice.target, id: identityId('d'), path: '/tmp/demo/delta' }], truncated: false
  })
  assertRefusedBeforeOpen(twice, await openIdentityCard(twice), 'same name twice')
})

test('host: a focused id that fits rows on two hosts does not confirm the switch', async () => {
  const f = identityFixture()
  f.session.hostId = 'local'
  f.host.respond('workspace.list', {
    workspaces: [f.target, { ...f.target, id: identityId('remote'), hostId: REMOTE }], truncated: false
  })
  f.host.respond('workspace.readContext', { workspaceId: LEGACY_ID, displayName: '甲区', branch: 'main', terminals: [] })
  const { result, after } = await openIdentityCard(f)
  assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
  assert.equal(result.ok, false)
  assert.ok(result.message?.includes('未能确认已进入原工作区'), result.message)
  assert.deepEqual(f.cli.focusedTabs, [])
  assert.equal(after?.viewed, false)
})

test('host: every refusal before and after switching is logged without ids, paths, names or titles', async () => {
  const cases: Record<string, (f: ReturnType<typeof identityFixture>) => void> = {
    'no match': (f) => { f.session.worktreeId = 'repo-a::/tmp/demo/gone' },
    'identity session id': (f) => { f.session.worktreeId = identityId('gone') },
    'other host': (f) => { f.session.hostId = REMOTE },
    'same id twice': (f) => {
      f.session.hostId = 'local'
      f.host.respond('workspace.list', { workspaces: [f.target, { ...f.target, hostId: REMOTE }], truncated: false })
    }
  }
  for (const [label, arrange] of Object.entries(cases)) {
    const f = identityFixture()
    arrange(f)
    const outcome = await openIdentityCard(f)
    assertRefusedBeforeOpen(f, outcome, label)
    assert.ok(outcome.logs.some((line) => line.includes('匹配失败')), label + ' is not logged')
    const text = outcome.logs.join('\n')
    for (const secret of ['repo-a', '/tmp', 'alpha', 'gone', 'wt2:', 's1', REMOTE, '甲区', '示例项目', '导航改版', '其他对话']) {
      assert.ok(!text.includes(secret), `${label} leaks ${secret}: ${text}`)
    }
  }

  // Post-open focus mismatch log must also omit ids, paths, and workspace names.
  const mismatch = identityFixture()
  mismatch.host.respond('workspace.readContext', {
    workspaceId: 'repo-a::/tmp/demo/secret-path',
    displayName: '保密区',
    branch: 'main',
    terminals: []
  })
  const mismatchOutcome = await openIdentityCard(mismatch)
  assert.equal(mismatchOutcome.result.ok, false)
  assert.ok(mismatchOutcome.logs.some((line) => line.includes('工作区切换未确认')), mismatchOutcome.logs.join('\n'))
  const mismatchText = mismatchOutcome.logs.join('\n')
  for (const secret of ['repo-a', '/tmp', 'alpha', 'secret-path', 'wt2:', '甲区', '保密区', '示例项目', '导航改版']) {
    assert.ok(!mismatchText.includes(secret), `focus mismatch log leaks ${secret}: ${mismatchText}`)
  }
})

// PR #7 / Issue #4 regressions: Bot-managed project worktrees open via regular workspace navigation,
// while Bot home chats continue routing through native focusBotChat.
function botWorkerFixture(repo = '示例项目', botHome?: boolean) {
  const f = identityFixture()
  const list = f.cli.listSessions
  f.cli.listSessions = async () => applyWorktreeHierarchy(await list(), [
    {
      repo,
      bot: '演示助手',
      ...(botHome !== undefined ? { botHome } : {}),
      workspaceKind: repo === 'Bots' ? 'folder-workspace' : 'git',
      displayName: '甲区',
      agents: [{ orcaSessionId: 's1', paneKey: 'p', state: 'done' }]
    }
  ])
  return f
}

test('bot worker: a chat or terminal in a Bot-managed project worktree opens its workspace, not a Bot chat', async () => {
  for (const kind of ['chat', 'terminal'] as const) {
    for (const [sessionId, rowId] of [
      [LEGACY_ID, identityId('a')], [identityId('a'), identityId('a')], ['worktree:' + LEGACY_ID, LEGACY_ID]
    ]) {
      const f = botWorkerFixture('示例项目')
      f.session.kind = kind
      f.session.worktreeId = sessionId
      f.target.id = rowId
      const { result, before, after } = await openIdentityCard(f)
      const label = `${kind} ${sessionId}`
      assert.equal(result.ok, true, `${label}: ${result.message}`)
      assert.deepEqual(f.cli.focusedBots, [], label)
      assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: rowId }], label)
      assert.deepEqual(f.cli.focusedTabs, kind === 'chat' ? ['导航改版'] : [], label)
      assert.deepEqual(f.cli.focused, kind === 'terminal' ? ['s1'] : [], label)
      assert.equal(before?.viewed, false, label)
      assert.equal(after?.viewed, true, label)
      assert.equal(after?.reviewVersion, before?.reviewVersion, label)
    }
  }
})

test('bot worker: a chat in the Bot home still opens through focusBotChat without listing workspaces', async () => {
  for (const botHome of [true, undefined]) {
    const f = botWorkerFixture('Bots', botHome)
    const { result, after } = await openIdentityCard(f)
    assert.equal(result.ok, true, result.message)
    assert.deepEqual(f.cli.focusedBots, [{ botName: '演示助手', sessionId: 's1' }])
    assert.equal(f.host.callsOf('workspace.list').length, 0)
    assert.equal(f.host.callsOf('workspace.open').length, 0)
    assert.deepEqual(f.cli.focusedTabs, [])
    assert.equal(after?.viewed, true)
  }
})

test('bot worker: every refused or failed open leaves the card unviewed and never falls back to a Bot chat', async () => {
  const cases: [string, string, number, (f: ReturnType<typeof identityFixture>) => void][] = [
    ['same title in the workspace', '未能自动定位', 1, (f) => { f.peer.title = f.session.title }],
    ['workspace not listed', '无法唯一确认原工作区', 0, (f) => { f.session.worktreeId = 'repo-a::/tmp/demo/gone' }],
    ['other host', '无法唯一确认原工作区', 0, (f) => { f.session.hostId = REMOTE }],
    ['focus elsewhere', '未能确认已进入原工作区', 1, (f) => {
      f.host.respond('workspace.readContext', { workspaceId: identityId('b'), displayName: '乙区', branch: 'main', terminals: [] })
    }],
    ['tab not found', '未能自动定位', 1, (f) => { f.cli.focusNativeChatTab = async () => ({ ok: false }) }],
    ['terminal not found', '未能定位原终端', 1, (f) => {
      f.session.kind = 'terminal'
      f.cli.focusSession = async () => ({ ok: false, message: '未能定位原终端' })
    }]
  ]
  for (const [label, message, opens, arrange] of cases) {
    const f = botWorkerFixture('示例项目')
    arrange(f)
    const { result, after } = await openIdentityCard(f)
    assert.equal(result.ok, false, label)
    assert.ok(result.message?.includes(message), `${label}: ${result.message}`)
    assert.equal(f.host.callsOf('workspace.open').length, opens, label)
    assert.deepEqual(f.cli.focusedBots, [], label)
    assert.deepEqual(f.cli.focusedTabs, [], label)
    assert.equal(after?.bucket, 'review', label)
    assert.equal(after?.viewed, false, label)
  }
})

test('bot worker: a child link opens the worker in its workspace and marks nothing viewed', async () => {
  const f = botWorkerFixture('示例项目')
  Object.assign(f.session, { rawState: 'working', hasLiveParent: true, turnReviewOwner: 'agent' })
  Object.assign(f.peer, { rawState: 'working', worktreeId: 'repo-a::/tmp/demo/beta', workspace: '乙区' })
  const list = f.cli.listSessions
  f.cli.listSessions = async () => (await list()).map((s) =>
    s.id === 's2' ? { ...s, activeChildIds: ['s1'], activeChildCount: 1 } : s)
  const worker = await mountWorker(workerModule, { host: f.host })
  try {
    const board = await worker.request('board.get', { refresh: true })
    assert.deepEqual(board.cards.find((c) => c.id === 's2')?.activeChildren?.map((c) => c.id), ['s1'])
    const stored = JSON.stringify(board.cards.map((c) => [c.id, c.viewed]))
    const result = await worker.request('card.open', { id: 's1', parentId: 's2' })
    assert.equal(result.ok, true, result.message)
    assert.deepEqual(f.cli.focusedBots, [])
    assert.deepEqual(f.host.callsOf('workspace.open'), [{ workspaceId: identityId('a') }])
    assert.deepEqual(f.cli.focusedTabs, ['导航改版'])
    const after = await worker.request('board.get', { refresh: true })
    assert.equal(JSON.stringify(after.cards.map((c) => [c.id, c.viewed])), stored)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('bot worker: replies and details still work cleanly with strict JSON payloads and zero extra stored fields', async () => {
  const f = botWorkerFixture('示例项目')
  const worker = await mountWorker(workerModule, { host: f.host })
  try {
    const payloads: unknown[] = [await worker.request('board.get', { refresh: true })]
    payloads.push(await worker.request('card.open', { id: 's1' }))
    const detail = await worker.request('card.getDetail', { id: 's1' })
    assert.deepEqual(detail, { ok: true, text: '初版完成，请查看' })
    const replied = await worker.request('card.reply', { id: 's1', text: '再短一点' })
    assert.equal(replied.ok, true)
    assert.equal(replied.snapshot?.cards.find((c) => c.id === 's1')?.bucket, 'working')
    assert.deepEqual(f.cli.sentReplies, [{ id: 's1', text: '再短一点' }])
    payloads.push(detail, replied, ...worker.posts.map((p) => p.payload))
    assert.ok(worker.posts.length > 0)
    for (const payload of payloads) {
      assertStrictJsonValue(payload)
    }
    const storage = f.host.data().storage
    const { loadStore } = createReviewStore({ get: async (key) => (storage[key] ?? null) as JsonValue, set: async () => {} })
    const saved = await loadStore()
    assert.ok(saved.records.s1)
  } finally {
    await worker.deactivate()
  }
})

test('deactivate disposes registered commands (open-board and refresh)', async () => {
  workerModule.__setCliAdapterForTests(makeMockCli({ list: [] }))
  const disposedCommands: string[] = []
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
        commands: {
          register(commandId, handler) {
            const inner = orca.commands.register(commandId, handler)
            return {
              dispose() {
                disposedCommands.push(commandId)
                inner.dispose()
              }
            }
          }
        }
      })
    }
  })
  await worker.deactivate()
  assert.ok(disposedCommands.includes('open-board'), `open-board was not disposed: ${disposedCommands.join(',')}`)
  assert.ok(disposedCommands.includes('refresh'), `refresh was not disposed: ${disposedCommands.join(',')}`)
})

test('remote paired sessions stay fail-closed by default, appear on live showRemoteUnverified toggle, and focus in background without blocking', async () => {
  const now = Date.now()
  const localSess: LiveSession = {
    ...testSession('local-1'),
    rawState: 'done',
    title: '本机待审任务',
    lastAssistantMessage: '本机完成',
    updatedAt: now - 2000
  }
  const remoteSess: LiveSession = {
    ...testSession('env:studio-mac/remote-1'),
    rawState: 'done',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    hostId: 'runtime:env-1',
    ownership: 'remote-unverified',
    worktreeId: 'folder:bot-remote',
    workspace: '远端工作区',
    title: '远端助手',
    chatTitle: '跨端联调讨论',
    lastAssistantMessage: '远端回复完成',
    updatedAt: now - 1000
  }
  const remoteWorker: LiveSession = {
    ...testSession('env:studio-mac/remote-sub'),
    rawState: 'done',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    hostId: 'runtime:env-1',
    ownership: 'remote-unverified',
    isSupervisedWorker: true,
    hasLiveParent: true,
    title: '远端子工',
    lastAssistantMessage: '子工回报',
    updatedAt: now - 500
  }
  const sessions = { list: [localSess, remoteSess, remoteWorker] }
  let releaseRemoteFocus!: (res: { ok: boolean; message?: string }) => void
  const baseCli = makeMockCli(sessions)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusSession(s) {
      if (s.host) {
        return new Promise((resolve) => { releaseRemoteFocus = resolve })
      }
      return baseCli.focusSession(s)
    }
  })

  const hostSettings: Record<string, unknown> = { seedExistingDoneOnFirstRun: false, showRemoteUnverified: false }
  let settingsListener: (() => void) | null = null
  const host = mockHost({ settings: hostSettings })
  const worker = await mountWorker({
    ...workerModule,
    default(orca) {
      workerModule.default({
        ...orca,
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
    // 1. Default OFF (fail-closed): remote sessions stay hidden, counted in hiddenRemoteCount, and never persisted.
    const snapOff = await worker.request('board.get', { refresh: true })
    assert.deepEqual(snapOff.cards.map((c) => c.id), ['local-1'])
    assert.equal(snapOff.hiddenRemoteCount, 2)
    const storageOff = host.data().storage
    const persistedOff = await createReviewStore({
      get: async (k) => (storageOff[k] ?? null) as JsonValue,
      set: async () => {}
    }).loadStore()
    assert.equal(persistedOff.records[remoteSess.id], undefined)
    assert.equal((await worker.request('card.reopen', { id: remoteSess.id })).ok, false)

    // 2. Toggle ON: remote session appears with real chatTitle & ownership, while remote supervised worker stays filtered!
    hostSettings.showRemoteUnverified = true
    assert.ok(settingsListener)
    settingsListener()
    await new Promise((r) => setTimeout(r, 40))
    const snapOn = await worker.request('board.get', {})
    assert.equal(snapOn.hiddenRemoteCount, undefined)
    const remoteCard = snapOn.cards.find((c) => c.id === remoteSess.id)
    assert.ok(remoteCard, 'remote non-worker card must show when showRemoteUnverified is true')
    assert.equal(remoteCard.title, '跨端联调讨论')
    assert.equal(remoteCard.host, 'studio-mac')
    assert.equal(remoteCard.ownership, 'remote-unverified')
    assert.equal(snapOn.cards.some((c) => c.id === remoteWorker.id), false, 'remote supervised worker stays suppressed')

    // 3. Remote card.open returns immediately without marking viewed, and pushes one focusNotice when done.
    const openRes = await worker.request('card.open', { id: remoteSess.id, reviewVersion: remoteCard.reviewVersion })
    assert.equal(openRes.ok, true)
    assert.ok(openRes.message?.includes('正在切换 studio-mac'))
    assert.equal((await worker.request('board.get', {})).cards.find((c) => c.id === remoteSess.id)?.viewed, false)

    const postsBefore = worker.posts.length
    releaseRemoteFocus({ ok: true, message: '已在本机 Orca 切到 studio-mac 的会话「跨端联调讨论」' })
    await workerModule.__waitForBackgroundFocusForTests()
    const pushed = worker.posts.slice(postsBefore).map((p) => p.payload as BoardSnapshot | null).find((p) => p?.focusNotice)
    assert.ok(pushed?.focusNotice, 'expected focusNotice push after background remote focus')
    assert.equal(pushed.focusNotice.tone, 'success')
    assert.ok(pushed.focusNotice.text.includes('studio-mac'))
    assertStrictJsonValue(pushed)

    // 4. Toggle back OFF -> remote card hides again immediately.
    hostSettings.showRemoteUnverified = false
    settingsListener()
    await new Promise((r) => setTimeout(r, 40))
    const snapBackOff = await worker.request('board.get', {})
    assert.deepEqual(snapBackOff.cards.map((c) => c.id), ['local-1'])
    assert.equal(snapBackOff.hiddenRemoteCount, 2)
  } finally {
    await worker.deactivate()
  }
})

test('local card.open enforces hard deadline without marking viewed and releases navigation lock for the next click', async () => {
  workerModule.__setCardOpenTimeoutForTests(40)
  const f = identityFixture()
  let hangFirst = true
  const baseFocusTab = f.cli.focusNativeChatTab
  f.cli.focusNativeChatTab = async (title, options) => {
    if (hangFirst) {
      hangFirst = false
      return new Promise(() => {})
    }
    return baseFocusTab(title, options)
  }
  const worker = await mountWorker(workerModule, { host: f.host })
  try {
    const before = (await worker.request('board.get', { refresh: true })).cards.find((c) => c.id === 's1')!
    const timedOut = await worker.request('card.open', { id: 's1', reviewVersion: before.reviewVersion })
    assert.equal(timedOut.ok, false)
    assert.ok(timedOut.message?.includes('超时'), timedOut.message)
    const afterTimeout = (await worker.request('board.get', {})).cards.find((c) => c.id === 's1')!
    assert.equal(afterTimeout.viewed, false, 'timed-out open must NEVER mark the card viewed')

    // Navigation lock was released, so a subsequent click succeeds immediately.
    const retried = await worker.request('card.open', { id: 's1', reviewVersion: before.reviewVersion })
    assert.equal(retried.ok, true, retried.message)
    assert.equal((await worker.request('board.get', {})).cards.find((c) => c.id === 's1')?.viewed, true)
  } finally {
    await worker.deactivate()
  }
})

test('local card.open timeout cancels stale tab click in same workspace so a later click is never hijacked', async () => {
  workerModule.__setCardOpenTimeoutForTests(260)
  const now = Date.now()
  let enteredSnapA = false
  let releaseSnapA!: () => void
  const snapAHung = new Promise<void>((resolve) => {
    releaseSnapA = resolve
  })
  const clickedElements: string[] = []
  workerModule.__setCliAdapterOptionsForTests({
    disableBackgroundRemotePoll: true,
    tabFocusBudgetMs: 400,
    runJson: async (args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 's-a',
                kind: 'chat',
                agent: 'codex',
                state: 'waiting',
                worktreeId: 'folder:ws-shared',
                workspace: '共享工作区',
                repo: 'demo',
                paneKey: 'pk-a',
                title: '对话甲',
                lastAssistantMessage: '甲等待拍板',
                updatedAt: now - 2000
              },
              {
                orcaSessionId: 's-b',
                kind: 'chat',
                agent: 'codex',
                state: 'waiting',
                worktreeId: 'folder:ws-shared',
                workspace: '共享工作区',
                repo: 'demo',
                paneKey: 'pk-b',
                title: '对话乙',
                lastAssistantMessage: '乙等待拍板',
                updatedAt: now - 1000
              }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
      if (args[0] === 'orchestration') return { ok: true, result: { messages: [], workers: [], runs: [] } }
      if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      if (args[0] === 'computer' && args[1] === 'get-app-state') {
        const query = args.find((a) => a.startsWith('--query=')) || ''
        if (query.includes('对话甲')) {
          enteredSnapA = true
          await snapAHung
          return { ok: true, result: { snapshot: { treeText: '11 sortable 对话甲 关闭选项卡 对话甲' } } }
        }
        return { ok: true, result: { snapshot: { treeText: '22 sortable 对话乙 关闭选项卡 对话乙' } } }
      }
      if (args[0] === 'computer' && args[1] === 'click') {
        const idx = args[args.indexOf('--element-index') + 1]
        clickedElements.push(idx)
        return { ok: true, result: {} }
      }
      return { ok: true, result: {} }
    }
  })

  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'folder:ws-shared', kind: 'folder', name: '共享工作区', project: 'demo', path: '/tmp/demo', branch: null, hostId: 'local' }],
        truncated: false
      },
      'workspace.open': { opened: true },
      'workspace.readContext': { workspaceId: 'folder:ws-shared', branch: '', displayName: '共享工作区', terminals: [] }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    const snap = await worker.request('board.get', { refresh: true })
    const cardA = snap.cards.find((c) => c.id === 's-a')!
    const cardB = snap.cards.find((c) => c.id === 's-b')!
    assert.ok(cardA && cardB)

    // 1. Click A -> enters computer get-app-state and times out while hung.
    const resA = await worker.request('card.open', { id: 's-a', reviewVersion: cardA.reviewVersion })
    assert.equal(resA.ok, false)
    assert.ok(resA.message?.includes('超时'))
    assert.equal(enteredSnapA, true, 'click A must actually have entered computer get-app-state before timing out')

    // 2. Click B -> succeeds and marks B viewed.
    workerModule.__setCardOpenTimeoutForTests(800)
    const resB = await worker.request('card.open', { id: 's-b', reviewVersion: cardB.reviewVersion })
    assert.equal(resB.ok, true, resB.message)
    assert.deepEqual(clickedElements, ['22'])
    assert.equal((await worker.request('board.get', {})).cards.find((c) => c.id === 's-b')?.viewed, true)

    // 3. Release hung A -> stale task MUST be cancelled and NEVER click element 11!
    releaseSnapA()
    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(clickedElements, ['22'], 'stale timed-out open must never click its tab after a newer click')
  } finally {
    releaseSnapA()
    await worker.deactivate()
  }
})

test('local card.open timeout cancels stale workspace.list so a later workspace switch is never hijacked', async () => {
  workerModule.__setCardOpenTimeoutForTests(40)
  const now = Date.now()
  const sessA: LiveSession = {
    ...testSession('s-ws-a'),
    worktreeId: 'folder:ws-a',
    workspace: '工作区甲',
    title: '任务甲',
    updatedAt: now - 2000
  }
  const sessB: LiveSession = {
    ...testSession('s-ws-b'),
    worktreeId: 'folder:ws-b',
    workspace: '工作区乙',
    title: '任务乙',
    updatedAt: now - 1000
  }
  const cli = makeMockCli({ list: [sessA, sessB] })
  workerModule.__setCliAdapterForTests(cli)

  let releaseFirstList!: () => void
  const firstListHung = new Promise<void>((resolve) => {
    releaseFirstList = resolve
  })
  let listCount = 0
  const openedWorkspaces: string[] = []
  let activeWs = 'folder:ws-b'
  const baseHost = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    workspaces: [
      { id: 'folder:ws-a', name: '工作区甲' },
      { id: 'folder:ws-b', name: '工作区乙' }
    ],
    activeWorkspace: activeWs
  })
  const worker = await mountWorker(
    {
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          host: {
            ...orca.host,
            call: (async (method: string, params?: unknown) => {
              if (method === 'workspace.list') {
                listCount += 1
                if (listCount === 1) await firstListHung
                return {
                  workspaces: [
                    { id: 'folder:ws-a', name: '工作区甲' },
                    { id: 'folder:ws-b', name: '工作区乙' }
                  ],
                  truncated: false
                }
              }
              if (method === 'workspace.open') {
                const wsId = (params as { workspaceId: string }).workspaceId
                openedWorkspaces.push(wsId)
                activeWs = wsId
                return { opened: true }
              }
              if (method === 'workspace.readContext') {
                return { workspaceId: activeWs, displayName: activeWs === 'folder:ws-a' ? '工作区甲' : '工作区乙' }
              }
              return orca.host.call(method as never, params as never)
            }) as typeof orca.host.call
          }
        })
      }
    },
    { host: baseHost }
  )

  try {
    const snap = await worker.request('board.get', { refresh: true })
    const cardA = snap.cards.find((c) => c.id === 's-ws-a')!
    const cardB = snap.cards.find((c) => c.id === 's-ws-b')!

    // 1. Click A -> hangs on workspace.list until deadline expires.
    const resA = await worker.request('card.open', { id: 's-ws-a', reviewVersion: cardA.reviewVersion })
    assert.equal(resA.ok, false)
    assert.ok(resA.message?.includes('超时'))

    // 2. Click B -> enters workspace B and succeeds.
    workerModule.__setCardOpenTimeoutForTests(500)
    const resB = await worker.request('card.open', { id: 's-ws-b', reviewVersion: cardB.reviewVersion })
    assert.equal(resB.ok, true, resB.message)
    assert.deepEqual(openedWorkspaces, ['folder:ws-b'])

    // 3. Release A's hung workspace.list -> A MUST NOT call workspace.open('folder:ws-a')!
    releaseFirstList()
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(openedWorkspaces, ['folder:ws-b'], 'stale workspace.list must never switch window back to ws-a')
    assert.equal(activeWs, 'folder:ws-b')
  } finally {
    releaseFirstList()
    await worker.deactivate()
  }
})

test('clicking a local card cancels an in-flight remote background focus before workspace.open or tab click', async () => {
  const now = Date.now()
  let releaseRemoteList!: () => void
  const remoteListHung = new Promise<void>((resolve) => {
    releaseRemoteList = resolve
  })
  const openedWorkspaces: string[] = []
  const clickedTabs: string[] = []
  let activeWs = 'folder:ws-local'

  workerModule.__setCliAdapterOptionsForTests({
    disableBackgroundRemotePoll: false,
    hostPoll: { timeoutMs: 200, backoffBaseMs: 5_000, maxBackoffMs: 20_000 },
    runJson: async (args) => {
      const envIdx = args.indexOf('--environment')
      const env = envIdx >= 0 ? args[envIdx + 1] : undefined
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-1', name: 'studio-mac' }] } }
      }
      if (env === 'studio-mac') {
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'r-slow',
                  kind: 'chat',
                  agent: 'codex',
                  state: 'done',
                  worktreeId: 'folder:ws-remote',
                  workspace: '远端工作区',
                  repo: 'demo',
                  paneKey: 'pk-r',
                  title: '远端缓慢对话',
                  lastAssistantMessage: '远端结果',
                  updatedAt: now - 500
                }
              ]
            }
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
        if (args[0] === 'orchestration') return { ok: true, result: { messages: [], workers: [], runs: [] } }
        if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'l-target',
                kind: 'chat',
                agent: 'codex',
                state: 'waiting',
                worktreeId: 'folder:ws-local',
                workspace: '本机工作区',
                repo: 'demo',
                paneKey: 'pk-l',
                title: '本机对话乙',
                lastAssistantMessage: '等待拍板',
                updatedAt: now - 1000
              }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
      if (args[0] === 'orchestration') return { ok: true, result: { messages: [], workers: [], runs: [] } }
      if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      if (args[0] === 'computer' && args[1] === 'get-app-state') {
        const query = args.find((a) => a.startsWith('--query=')) || ''
        if (query.includes('本机对话乙')) {
          return { ok: true, result: { snapshot: { treeText: '33 sortable 本机对话乙 关闭选项卡 本机对话乙' } } }
        }
        return { ok: true, result: { snapshot: { treeText: '44 sortable 远端缓慢对话 关闭选项卡 远端缓慢对话' } } }
      }
      if (args[0] === 'computer' && args[1] === 'click') {
        clickedTabs.push(args[args.indexOf('--element-index') + 1])
        return { ok: true, result: {} }
      }
      return { ok: true, result: {} }
    }
  })

  let listCall = 0
  const baseHost = mockHost({
    settings: { seedExistingDoneOnFirstRun: false, showRemoteUnverified: true },
    workspaces: [
      { id: 'folder:ws-local', name: '本机工作区' },
      { id: 'folder:ws-remote', name: '远端工作区', hostId: 'runtime:env-1' } as never
    ],
    activeWorkspace: activeWs
  })
  const worker = await mountWorker(
    {
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          host: {
            ...orca.host,
            call: (async (method: string, params?: unknown) => {
              if (method === 'workspace.list') {
                listCall += 1
                if (listCall === 1) await remoteListHung
                return {
                  workspaces: [
                    { id: 'folder:ws-local', name: '本机工作区' },
                    { id: 'folder:ws-remote', name: '远端工作区', hostId: 'runtime:env-1' }
                  ],
                  truncated: false
                }
              }
              if (method === 'workspace.open') {
                const wsId = (params as { workspaceId: string }).workspaceId
                openedWorkspaces.push(wsId)
                activeWs = wsId
                return { opened: true }
              }
              if (method === 'workspace.readContext') {
                return { workspaceId: activeWs, displayName: activeWs === 'folder:ws-local' ? '本机工作区' : '远端工作区' }
              }
              return orca.host.call(method as never, params as never)
            }) as typeof orca.host.call
          }
        })
      }
    },
    { host: baseHost }
  )

  try {
    await worker.request('board.get', { refresh: true })
    // Wait for background remote poll + 150ms scheduleRemotePush debounce.
    await new Promise((r) => setTimeout(r, 240))
    const snap = await worker.request('board.get', {})
    const remoteCard = snap.cards.find((c) => c.id === 'env:studio-mac/r-slow')
    const localCard = snap.cards.find((c) => c.id === 'l-target')
    assert.ok(remoteCard && localCard)

    // 1. Click remote card -> starts background focus (hung on workspace.list #1).
    const openRemote = await worker.request('card.open', { id: remoteCard.id, reviewVersion: remoteCard.reviewVersion })
    assert.equal(openRemote.ok, true)

    // 2. Immediately click local card -> cancels remote background focus and opens local card!
    const openLocal = await worker.request('card.open', { id: localCard.id, reviewVersion: localCard.reviewVersion })
    assert.equal(openLocal.ok, true, openLocal.message)
    assert.deepEqual(openedWorkspaces, ['folder:ws-local'])
    assert.deepEqual(clickedTabs, ['33'])

    // 3. Release remote's hung workspace.list -> remote MUST NOT open ws-remote, click tab 44, or post notice!
    const postsBefore = worker.posts.length
    releaseRemoteList()
    await workerModule.__waitForBackgroundFocusForTests()
    assert.deepEqual(openedWorkspaces, ['folder:ws-local'])
    assert.deepEqual(clickedTabs, ['33'])
    assert.equal(
      worker.posts.slice(postsBefore).some((p) => Boolean((p.payload as BoardSnapshot | null)?.focusNotice)),
      false
    )
  } finally {
    releaseRemoteList()
    await worker.deactivate()
  }
})

test('remote session transitioning from working to done via background remote push sends desktop notification', async () => {
  const now = Date.now()
  let remoteState: 'working' | 'done' = 'working'
  let remoteReply = ''

  workerModule.__setCliAdapterOptionsForTests({
    disableBackgroundRemotePoll: false,
    hostPoll: { timeoutMs: 200, backoffBaseMs: 5_000, maxBackoffMs: 20_000 },
    runJson: async (args) => {
      const envIdx = args.indexOf('--environment')
      const env = envIdx >= 0 ? args[envIdx + 1] : undefined
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-1', name: 'studio-mac' }] } }
      }
      if (env === 'studio-mac') {
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'r-notify',
                  kind: 'chat',
                  agent: 'codex',
                  state: remoteState,
                  worktreeId: 'folder:r-notify',
                  workspace: '远端提醒区',
                  repo: 'demo',
                  paneKey: 'pk-rn',
                  title: '远端验收任务',
                  lastAssistantMessage: remoteReply,
                  updatedAt: Date.now()
                }
              ]
            }
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
        if (args[0] === 'orchestration') return { ok: true, result: { messages: [], workers: [], runs: [] } }
        if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'l-seed',
                kind: 'chat',
                agent: 'codex',
                state: 'waiting',
                worktreeId: 'folder:l',
                workspace: '本机区',
                repo: 'demo',
                paneKey: 'pk-l',
                title: '本机基准',
                lastAssistantMessage: '待确认',
                updatedAt: now - 5000
              }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') return { ok: true, result: { worktrees: [] } }
      if (args[0] === 'orchestration') return { ok: true, result: { messages: [], workers: [], runs: [] } }
      if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      return { ok: true, result: {} }
    }
  })

  const notifications: { title: string; body: string }[] = []
  const baseHost = mockHost({
    settings: {
      seedExistingDoneOnFirstRun: false,
      showRemoteUnverified: true,
      notifyOnReviewReady: true
    }
  })
  const worker = await mountWorker(
    {
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          host: {
            ...orca.host,
            call: (async (method: string, params?: unknown) => {
              if (method === 'notifications.show') {
                notifications.push(params as { title: string; body: string })
                return undefined
              }
              return orca.host.call(method as never, params as never)
            }) as typeof orca.host.call
          }
        })
      }
    },
    { host: baseHost }
  )

  try {
    // Poll 1: remote session is working -> appears in `working` via scheduleRemotePush, no remote review notification.
    await worker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 240))
    const snap1 = await worker.request('board.get', {})
    assert.equal(snap1.cards.find((c) => c.id === 'env:studio-mac/r-notify')?.bucket, 'working')
    notifications.length = 0

    // Poll 2: remote transitions working -> done and arrives via background remote poll + scheduleRemotePush!
    remoteState = 'done'
    remoteReply = '远端任务已经交付，等待确认。'
    await worker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 240))

    const snap2 = await worker.request('board.get', {})
    assert.equal(snap2.cards.find((c) => c.id === 'env:studio-mac/r-notify')?.bucket, 'review')
    assert.equal(notifications.length, 1, 'remote session entering review via scheduleRemotePush must send desktop notification')
    assert.ok(notifications[0].title.includes('远端验收任务'), notifications[0].title)
  } finally {
    await worker.deactivate()
  }
})

test('hidden remote-unverified sessions are refused by all 5 card RPCs without CLI calls or storage writes', async () => {
  const now = Date.now()
  const remoteSess: LiveSession = {
    ...testSession('env:studio-mac/r-hidden'),
    rawState: 'done',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    hostId: 'runtime:env-1',
    ownership: 'remote-unverified',
    worktreeId: 'folder:r-hidden',
    workspace: '远端隐藏区',
    title: '隐藏远端对话',
    lastAssistantMessage: '远端内容',
    updatedAt: now - 1000
  }
  const remoteParent: LiveSession = {
    ...testSession('env:studio-mac/r-parent'),
    rawState: 'working',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    hostId: 'runtime:env-1',
    ownership: 'remote-unverified',
    worktreeId: 'folder:r-hidden',
    workspace: '远端隐藏区',
    title: '远端主控',
    activeChildCount: 1,
    activeChildren: [{ id: 'env:studio-mac/r-child', title: '远端子助手' }],
    updatedAt: now - 800
  }
  const remoteChild: LiveSession = {
    ...testSession('env:studio-mac/r-child'),
    rawState: 'working',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    hostId: 'runtime:env-1',
    ownership: 'remote-unverified',
    worktreeId: 'folder:r-hidden',
    workspace: '远端隐藏区',
    title: '远端子助手',
    hasLiveParent: true,
    isSupervisedWorker: true,
    updatedAt: now - 500
  }
  const sessions = { list: [remoteSess, remoteParent, remoteChild] }
  const cli = makeMockCli(sessions)
  let listCalls = 0
  let detailCalls = 0
  const baseList = cli.listSessions
  cli.listSessions = async (...args) => {
    listCalls += 1
    return baseList(...args)
  }
  const baseReadLatest = cli.readLatestReply
  cli.readLatestReply = async (id) => {
    detailCalls += 1
    return baseReadLatest(id)
  }
  workerModule.__setCliAdapterForTests(cli)

  const hostSettings: Record<string, unknown> = { seedExistingDoneOnFirstRun: false, showRemoteUnverified: false }
  let settingsListener: (() => void) | null = null
  let storageSets = 0
  const host = mockHost({ settings: hostSettings })
  const worker = await mountWorker(
    {
      ...workerModule,
      default(orca) {
        workerModule.default({
          ...orca,
          storage: {
            ...orca.storage,
            set: (async (key, value) => {
              storageSets += 1
              return orca.storage.set(key, value)
            }) as typeof orca.storage.set
          },
          settings: {
            ...orca.settings,
            async get() {
              return { ...hostSettings }
            },
            onDidChange(listener) {
              settingsListener = () => listener({} as never)
              return orca.settings.onDidChange(listener)
            }
          }
        })
      }
    },
    { host }
  )

  try {
    // 1. Default OFF (no persisted record yet): ALL 5 RPCs + child link must refuse with 0 CLI calls and 0 storage writes.
    await worker.request('board.get', { refresh: true })
    const listBeforeOff = listCalls
    const setsBeforeOff = storageSets
    const compOff = await worker.request('card.complete', { id: remoteSess.id })
    assert.equal(compOff.ok, false)
    assert.ok(compOff.message?.includes('隐藏状态'), compOff.message)
    const reopenOff = await worker.request('card.reopen', { id: remoteSess.id })
    assert.equal(reopenOff.ok, false)
    assert.ok(reopenOff.message?.includes('隐藏状态'), reopenOff.message)
    const replyOff = await worker.request('card.reply', { id: remoteSess.id, text: '不该发出' })
    assert.equal(replyOff.ok, false)
    assert.ok(replyOff.message?.includes('隐藏状态'), replyOff.message)
    const openOff = await worker.request('card.open', { id: remoteSess.id })
    assert.equal(openOff.ok, false)
    assert.ok(openOff.message?.includes('隐藏状态'), openOff.message)
    const childOpenOff = await worker.request('card.open', { id: remoteChild.id, parentId: remoteParent.id })
    assert.equal(childOpenOff.ok, false)
    assert.ok(childOpenOff.message?.includes('隐藏状态'), childOpenOff.message)
    const detailOff = await worker.request('card.detail', { id: remoteSess.id })
    assert.equal(detailOff.ok, false)
    assert.ok(detailOff.error?.includes('隐藏状态'), detailOff.error)
    const uncachedDetailOff = await worker.request('card.getDetail', { id: 'env:studio-mac/uncached-id' })
    assert.equal(uncachedDetailOff.ok, false)
    assert.ok(uncachedDetailOff.error?.includes('隐藏状态'), uncachedDetailOff.error)

    assert.equal(listCalls, listBeforeOff, 'hidden remote RPCs (including child link) must NEVER trigger CLI listSessions')
    assert.equal(storageSets, setsBeforeOff, 'hidden remote RPCs (including child link) must NEVER write storage')
    assert.equal(cli.sentReplies.length, 0, 'hidden remote card.reply must NEVER call sendReply')
    assert.equal(cli.focused.length, 0, 'hidden remote card.open must NEVER call focusSession')
    assert.equal(detailCalls, 0, 'hidden remote card.detail must NEVER call readLatestReply')
    const storeOff = await createReviewStore({
      get: async (k) => (host.data().storage[k] ?? null) as JsonValue,
      set: async () => {}
    }).loadStore()
    assert.equal(storeOff.records[remoteSess.id], undefined)

    // 2. Toggle ON so remoteSess becomes a real `review` record (and remoteParent has child link), then toggle OFF again:
    // card.complete / card.reopen / card.reply / card.open (including child link) / card.detail must STILL refuse
    // with exact hidden-state reason, 0 CLI calls, and 0 storage writes!
    hostSettings.showRemoteUnverified = true
    settingsListener!()
    await new Promise((r) => setTimeout(r, 40))
    const snapOn = await worker.request('board.get', {})
    const cardOn = snapOn.cards.find((c) => c.id === remoteSess.id)!
    assert.equal(cardOn.bucket, 'review')

    hostSettings.showRemoteUnverified = false
    settingsListener!()
    await new Promise((r) => setTimeout(r, 40))

    const listBeforeFrozen = listCalls
    const setsBeforeFrozen = storageSets
    const compFrozen = await worker.request('card.complete', { id: remoteSess.id, reviewVersion: cardOn.reviewVersion })
    assert.equal(compFrozen.ok, false, 'card.complete must refuse hidden remote session even when a persisted review record exists')
    assert.ok(compFrozen.message?.includes('隐藏状态'), compFrozen.message)
    const reopenFrozen = await worker.request('card.reopen', { id: remoteSess.id })
    assert.equal(reopenFrozen.ok, false)
    assert.ok(reopenFrozen.message?.includes('隐藏状态'), reopenFrozen.message)
    const replyFrozen = await worker.request('card.reply', { id: remoteSess.id, text: '隐藏态禁发' })
    assert.equal(replyFrozen.ok, false)
    assert.ok(replyFrozen.message?.includes('隐藏状态'), replyFrozen.message)
    const openFrozen = await worker.request('card.open', { id: remoteSess.id, reviewVersion: cardOn.reviewVersion })
    assert.equal(openFrozen.ok, false)
    assert.ok(openFrozen.message?.includes('隐藏状态'), openFrozen.message)
    const childOpenFrozen = await worker.request('card.open', { id: remoteChild.id, parentId: remoteParent.id })
    assert.equal(childOpenFrozen.ok, false)
    assert.ok(childOpenFrozen.message?.includes('隐藏状态'), childOpenFrozen.message)
    const detailFrozen = await worker.request('card.detail', { id: remoteSess.id })
    assert.equal(detailFrozen.ok, false)
    assert.ok(detailFrozen.error?.includes('隐藏状态'), detailFrozen.error)

    assert.equal(listCalls, listBeforeFrozen, 'hidden remote child link must refuse before refreshInternal (0 CLI calls)')
    assert.equal(storageSets, setsBeforeFrozen, 'hidden remote child link must refuse before refreshInternal (0 storage writes)')
    assert.equal(cli.sentReplies.length, 0)
    assert.equal(cli.focused.length, 0)
    assert.equal(detailCalls, 0)

    const storeFrozen = await createReviewStore({
      get: async (k) => (host.data().storage[k] ?? null) as JsonValue,
      set: async () => {}
    }).loadStore()
    assert.equal(storeFrozen.records[remoteSess.id]?.bucket, 'review')
  } finally {
    await worker.deactivate()
  }
})

test('oversized snapshot (>256 KiB) carries one-shot focusNotice to the next board.get and clears it afterward', async () => {
  const now = Date.now()
  const fillerSessions: LiveSession[] = Array.from({ length: 120 }, (_, i) => ({
    ...testSession(`big-${i}`),
    rawState: 'done' as const,
    workspace: `工作区-${i}-${'x'.repeat(200)}`,
    title: `超长标题-${i}-${'y'.repeat(1800)}`,
    lastAssistantMessage: `回复内容-${i}-${'z'.repeat(200)}`,
    updatedAt: now - 5000 - i
  }))
  const remoteSess: LiveSession = {
    ...testSession('env:studio-mac/r-big'),
    rawState: 'done',
    turnReviewOwner: undefined,
    host: 'studio-mac',
    ownership: 'remote-unverified',
    workspace: '远端大快照区',
    title: '远端大快照对话',
    lastAssistantMessage: '远端完成',
    updatedAt: now - 100
  }
  const baseCli = makeMockCli({ list: [remoteSess, ...fillerSessions] })
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusSession() {
      return { ok: true, message: '已在本机 Orca 切到 studio-mac 的会话「远端大快照对话」' }
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, showRemoteUnverified: true } })
  const worker = await mountWorker(workerModule, { host })
  try {
    const initial = await worker.request('board.get', { refresh: true })
    assert.ok(Buffer.byteLength(JSON.stringify(initial)) > 256 * 1024, 'fixture must exceed 256 KiB post cap')
    const postsBefore = worker.posts.length
    const openRes = await worker.request('card.open', { id: remoteSess.id })
    assert.equal(openRes.ok, true)
    await workerModule.__waitForBackgroundFocusForTests()

    // Because snapshot > 256 KiB, board.changed posts `null` and stores one-shot pendingFocusNotice.
    const postPayloads = worker.posts.slice(postsBefore).map((p) => p.payload)
    assert.ok(postPayloads.includes(null), 'oversized focusNotice snapshot must post null')

    // First board.get receives the carried focusNotice once; second board.get sees undefined.
    const pulled1 = await worker.request('board.get', {})
    assert.ok(pulled1.focusNotice?.text.includes('远端大快照对话'))
    const pulled2 = await worker.request('board.get', {})
    assert.equal(pulled2.focusNotice, undefined)
  } finally {
    await worker.deactivate()
  }
})
