import { afterEach, assert, mockHost, mount, test, type TestPanel, type TreeSnapshot } from 'orca/testing'
import type { BoardSnapshot } from './protocol'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function sampleSnapshot(showCompleted = false): BoardSnapshot {
  return {
    cards: [
      {
        id: 'c-review',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        needsDecision: false,
        viewed: false, viewedAt: null,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-1',
        title: '首页导航改版',
        replyPreview: '首屏方案已经改好，等你确认。',
        updatedAt: 1796400000000,
        reviewSinceAt: 1796400000000,
        completedAt: null
      },
      {
        id: 'c-working',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        bucket: 'working',
        needsDecision: false,
        viewed: false, viewedAt: null,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-2',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-2',
        title: '自动化部署流水线重构',
        replyPreview: '',
        updatedAt: 1796400100000,
        reviewSinceAt: null,
        completedAt: null
      },
      {
        id: 'c-done',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        bucket: 'done',
        needsDecision: false,
        viewed: false, viewedAt: null,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-3',
        workspace: '运维脚本',
        repo: 'infra-ops',
        paneKey: 'p-3',
        title: '日志采集与告警复测',
        replyPreview: '已完成。',
        updatedAt: 1796390000000,
        reviewSinceAt: null,
        completedAt: 1796395000000
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 0, workingCount: 1 }
    ],
    focusedWorkspace: '前端改版',
    settings: {
      workspaceScope: 'all',
      showCompleted,
      showLastReply: true,
      notifyOnReviewReady: false,
      showRemoteUnverified: false,
      hiddenWorkspaces: []
    },
    counts: { review: 1, working: 1, done: 1 },
    refreshedAt: 1796400100000,
    error: null
  }
}

test('hides Completed module by default and completes a review card on button press', async () => {
  let completedCalled: string | null = null
  const snap = sampleSnapshot(false)
  const host = mockHost({
    requests: {
      'board.get': () => snap,
      'card.complete': (input: unknown) => {
        const { id } = input as { id: string }
        completedCalled = id
        const next: BoardSnapshot = {
          ...snap,
          cards: snap.cards.map((c) => (c.id === id ? { ...c, bucket: 'done', completedAt: 1796400200000 } : c)),
          counts: { review: 0, working: 1, done: 2 }
        }
        return { ok: true, message: '已确认完成', snapshot: next }
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Defaults to Review view (hides Working until switched, hides Completed by default).
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)
  assert.equal(panel.find({ text: /日志采集与告警复测/ }), null)
  assert.equal(panel.find({ text: /已完成（/ }), null)

  // Clicking 进行中 switches immediately to the Working list; clicking 待审 switches back.
  await panel.press({ role: 'button', text: /^进行中 1$/ })
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  assert.equal(panel.find({ text: /首页导航改版/ }), null)

  await panel.press({ role: 'button', text: /^待审 1$/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)

  // Press 确认完成 -> disappears from Review without leaving a stale banner.
  await panel.press({ role: 'button', text: /确认完成/ })
  assert.equal(completedCalled, 'c-review')
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.equal(panel.find({ text: /已确认完成/ }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('an oversized board notification reads the latest snapshot without triggering a second poll', async () => {
  const requests: (boolean | undefined)[] = []
  const host = mockHost({
    requests: {
      'board.get': ({ refresh }) => {
        requests.push(refresh)
        const snapshot = sampleSnapshot()
        if (!refresh) snapshot.cards[0].title = '已同步最新回复'
        return snapshot
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.post('board.changed', null)
  assert.deepEqual(requests, [true, false])
  assert.ok(panel.find({ text: /已同步最新回复/ }))
  assert.deepEqual(panel.errors, [])
})

test('filters cards by workspace selection and shows Completed only when enabled', async () => {
  const snap = sampleSnapshot(true)
  const host = mockHost({
    requests: {
      'board.get': () => snap
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /已完成（1）/ }))

  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.ok(panel.find({ text: /首页导航改版/ }))
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)

  // Selecting a workspace with 0 review cards shows quick jump back to all workspaces.
  await panel.select({ label: '筛选工作区' }, '后端接口服务')
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  // Switching to 进行中 under that same workspace shows its running card immediately.
  await panel.press({ role: 'button', text: /^进行中 1$/ })
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))
  // Filtering to a workspace with 0 working cards shows quick jump back to all workspaces too.
  await panel.select({ label: '筛选工作区' }, '前端改版')
  assert.equal(panel.find({ text: /自动化部署流水线重构/ }), null)
  assert.ok(panel.find({ role: 'button', text: /查看全部工作区（1）/ }))
  await panel.press({ role: 'button', text: /查看全部工作区（1）/ })
  assert.ok(panel.find({ text: /自动化部署流水线重构/ }))

  // Switch back to 待审 and verify review card is shown.
  await panel.press({ role: 'button', text: /^待审 1$/ })
  assert.ok(panel.find({ text: /首页导航改版/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('delayed reply response on card A never clears an open draft typed on card B', async () => {
  const base = sampleSnapshot(false)
  const twoCards: BoardSnapshot = {
    ...base,
    cards: [
      { ...base.cards[0], id: 'card-a', title: '任务甲' },
      { ...base.cards[0], id: 'card-b', title: '任务乙' }
    ],
    counts: { review: 2, working: 0, done: 0 }
  }
  let resolveReplyA!: (val: { ok: boolean; snapshot: BoardSnapshot }) => void
  const sent: { id: string; text: string }[] = []
  const host = mockHost({
    requests: {
      'board.get': () => twoCards,
      'card.reply': (input: unknown) => {
        const req = input as { id: string; text: string }
        sent.push(req)
        return new Promise((resolve) => {
          resolveReplyA = resolve
        })
      }
    }
  })

  panel = await mount(panelModule, { host })

  // Open reply on card A, type draft A, and start sending (stays in-flight).
  const replyButtons1 = panel.findAll({ role: 'button', text: /^回复$/ })
  await panel.press(replyButtons1[0])
  await panel.type({ label: '快捷回复' }, '给甲的回复')
  const sendPromise = panel.press({ role: 'button', text: /^发送$/ })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(sent, [{ id: 'card-a', text: '给甲的回复' }])

  // While card A's request is still in-flight, user opens card B and types draft B.
  const replyButtons2 = panel.findAll({ role: 'button', text: /^回复$/ })
  const openBPromise = panel.press(replyButtons2[0])
  await new Promise((r) => setTimeout(r, 10))
  const typeBPromise = panel.type({ label: '快捷回复' }, '给乙的未发草稿')
  await new Promise((r) => setTimeout(r, 10))

  // Card A's delayed response completes -> card B MUST remain open with its exact unsent draft!
  resolveReplyA({
    ok: true,
    snapshot: {
      ...twoCards,
      cards: [
        { ...twoCards.cards[0], bucket: 'working', rawState: 'working' },
        twoCards.cards[1]
      ],
      counts: { review: 1, working: 1, done: 0 }
    }
  })
  await Promise.all([sendPromise, openBPromise, typeBPromise])

  const inputB = panel.find({ label: '快捷回复' })
  assert.ok(inputB, 'card B reply input must remain open')
  assert.equal(panel.valueOf({ label: '快捷回复' }), '给乙的未发草稿')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('working card with active sub-agents shows sub-agent marker, can-talk badge, child names, and inline reply to main coordinator', async () => {
  const base = sampleSnapshot(false)
  const workingWithSubs: BoardSnapshot = {
    ...base,
    cards: [
      {
        ...base.cards[1],
        id: 'main-alpha',
        rawState: 'done',
        bucket: 'working',
        activeChildCount: 5,
        waitingForChildren: true,
        canTalkToMain: true,
        activeChildTitles: ['第二步总装', '外设同步接入', '外设-卡固件'],
        workspace: 'demo-workspace',
        title: '主控协调台'
      }
    ],
    counts: { review: 0, working: 1, done: 0 }
  }
  const sent: { id: string; text: string }[] = []
  const host = mockHost({
    requests: {
      'board.get': () => workingWithSubs,
      'card.reply': (input: unknown) => {
        sent.push(input as { id: string; text: string })
        return { ok: true, snapshot: workingWithSubs }
      }
    }
  })

  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: /^进行中 1$/ })

  assert.ok(panel.find({ text: /^可对话$/ }))
  assert.ok(panel.find({ text: /5 个子助手执行中/ }))
  assert.ok(panel.find({ text: /主控空闲，随时可聊/ }))
  assert.ok(panel.find({ text: /第二步总装、外设同步接入、外设-卡固件 等 5 项/ }))

  await panel.press({ role: 'button', text: /^和主控说话$/ })
  await panel.type({ label: '快捷回复' }, '顺便帮我查一下设备同步状态')
  await panel.press({ role: 'button', text: /^发送$/ })
  assert.deepEqual(sent, [{ id: 'main-alpha', text: '顺便帮我查一下设备同步状态' }])
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

function independentCards() {
  const snap = sampleSnapshot()
  const founder = { ...snap.cards[0], id: 'founder', title: 'coordinator-bot', workspace: '协调工作区',
    replyPreview: '请确认明天的优先顺序', reviewVersion: 'summary' }
  const food = { ...snap.cards[0], id: 'food', title: '甲项主控台', workspace: '甲项',
    replyPreview: '接口试验已完成', reviewVersion: 'food-v1' }
  // Even a notification sent by the old worker must not render the retired list.
  for (const [card, count] of [[founder, 5], [food, 1]] as const) {
    Object.assign(card, { deliverables: [{ subject: '被淘汰的条目' }], reviewTargets: Array.from({ length: count }, (_, i) => ({
      title: '旧版下级主控' + i, workspace: '旧工作区', targetSessionId: 'old-' + i, viewed: false
    })) })
  }
  snap.cards = [founder, food]
  snap.counts = { review: 2, working: 0, done: 0 }
  snap.workspaces = snap.cards.map(c => ({ name: c.workspace, repo: c.repo, reviewCount: 1, workingCount: 0 }))
  return snap
}

test('delivery: a founder with five assignments and a lead with one show no nested list or empty container and retain standard actions', async () => {
  const snap = independentCards()
  const calls: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => snap,
    'card.open': input => {
      calls.push(input)
      return { ok: true, snapshot: { ...snap, cards: [{ ...snap.cards[0], viewed: true, viewedAt: 123 }, snap.cards[1]] } }
    },
    'card.detail': input => { calls.push(input); return { ok: true, text: '总控完整回复' } },
    'card.reply': input => { calls.push(input); return { ok: true } },
    'card.complete': input => {
      calls.push(input)
      return { ok: true, snapshot: { ...snap, cards: [snap.cards[1]], counts: { ...snap.counts, review: 1 } } }
    }
  } })
  panel = await mount(panelModule, { host })
  assert.equal(panel.find({ text: /直达原主控|旧版下级主控|旧工作区/ }), null)
  function cardBlocks(node: TreeSnapshot | string | null, key: string): TreeSnapshot[] {
    if (!node || typeof node === 'string') return []
    if (node.key === key) {
      return (node.children ?? []).filter((child): child is TreeSnapshot => typeof child !== 'string' && child.type === 'Box')
    }
    return (node.children ?? []).flatMap(child => cardBlocks(child, key))
  }
  assert.equal(cardBlocks(panel.tree(), 'founder').length, 0)
  assert.equal(cardBlocks(panel.tree(), 'food').length, 0)
  assert.equal(panel.find({ text: /待看成果|直达原主控|去原主控|通过|来自|另有任务执行中|被淘汰的条目/ }), null)
  assert.equal(panel.findAll({ text: '未看' }).length, 2)
  const buttons = (text: string) => panel!.findAll({ role: 'button', text })
  for (const label of ['确认完成', '去查看', '回复', '看全文']) assert.equal(buttons(label).length, 2)
  await panel.press(buttons('去查看')[0])
  assert.equal(panel.findAll({ text: '已看' }).length, 1)
  assert.equal(panel.findAll({ text: '未看' }).length, 1)
  assert.equal(buttons('确认完成').length, 2)
  await panel.press(buttons('看全文')[0])
  assert.ok(panel.find({ role: 'button', text: '收起摘要' }))
  await panel.press(buttons('收起摘要')[0])
  await panel.press(buttons('回复')[1])
  await panel.type({ label: '快捷回复' }, '请补充试阅结果')
  await panel.press({ role: 'button', text: '发送' })
  await panel.press(buttons('确认完成')[0])
  assert.equal(panel.find({ text: '请确认明天的优先顺序' }), null)
  assert.ok(panel.find({ text: '接口试验已完成' }))
  assert.deepEqual(calls, [{ id: 'founder', reviewVersion: 'summary' }, { id: 'founder' }, { id: 'food', text: '请补充试阅结果' },
    { id: 'founder', reviewVersion: 'summary' }])
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('review: compact cards use one status badge and one entry, failed navigation cannot mark a view', async () => {
  const snap = independentCards()
  snap.cards[0] = { ...snap.cards[0], title: '内容写作主控', rawState: 'working', activeChildCount: 3 }
  snap.cards.push({ ...snap.cards[1], id: 'decision', title: '需确认', needsDecision: true, viewed: true, viewedAt: 10 },
    { ...snap.cards[1], id: 'video', title: '视频封面制作', viewed: true, viewedAt: 10 })
  snap.counts.review = 4
  const host = mockHost({ requests: {
    'board.get': () => snap,
    'card.open': () => ({ ok: false, message: '未能核实原工作区' })
  } })
  panel = await mount(panelModule, { host })
  let checked = 0
  function inspect(node: TreeSnapshot | string | null) {
    if (!node || typeof node === 'string') return
    if (snap.cards.some(c => c.id === node.key)) {
      checked++
      const children = (node.children ?? []).filter((c): c is TreeSnapshot => typeof c !== 'string')
      assert.deepEqual(children.map(c => c.type), ['Row', 'Row', 'Text', 'Row'])
      const header = JSON.stringify(children[0])
      assert.equal(header.match(/"type":"Badge"/g)?.length, 1)
      assert.match(header, node.key === 'decision' ? /需你拍板/ : node.key === 'video' ? /已看/ : /未看/)
      assert.match(header, /"minWidth":0/)
      assert.match(header, /"shrink":false/)
    }
    for (const child of node.children ?? []) inspect(child)
  }
  inspect(panel.tree())
  assert.equal(checked, 4)
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 4)
  assert.equal(panel.findAll({ role: 'button', text: '确认完成' }).length, 3)
  assert.equal(panel.find({ text: /待看成果|直达原主控|去原主控|通过|来自|另有任务执行中/ }), null)
  await panel.press(panel.findAll({ role: 'button', text: '去查看' })[0])
  assert.ok(panel.find({ text: '未能核实原工作区' }))
  assert.equal(panel.findAll({ text: '未看' }).length, 2)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('working view renders every worker, including duplicate titles, and each button sends the correct session and owner', async () => {
  const snap = sampleSnapshot()
  const parent = snap.cards[1]
  parent.activeChildCount = 5
  parent.activeChildren = ['核对', '核对', '校对', '排版', '核验所有生成文件与原始订单编号是否一致'].map((title, i) => ({
    title, id: 'agent-' + i, agent: 'codex', workspace: i === 3 ? '其他工作区' : parent.workspace, state: 'working'
  }))
  const opens: unknown[] = []
  const host = mockHost({ requests: {
    'board.get': () => snap,
    'card.open': (input: unknown) => { opens.push(input); return { ok: true } }
  } })
  panel = await mount(panelModule, { host })
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 1)
  await panel.press({ role: 'button', text: '进行中 1' })
  assert.equal(panel.findAll({ text: '核对' }).length, 2)
  assert.ok(panel.find({ text: /核验所有生成文件与原始订单编号是否一致/ }))
  assert.equal(panel.findAll({ role: 'button', text: '去查看' }).length, 6)
  for (let i = 0; i < 6; i++) await panel.press(panel.findAll({ role: 'button', text: '去查看' })[i])
  assert.deepEqual(opens, [...parent.activeChildren.map(c => ({ id: c.id, parentId: parent.id })), { id: parent.id }])
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('remote paired sessions: shows hiddenRemoteCount hint when off, renders remote badge/host filter and focusNotice when opted in', async () => {
  const hiddenSnap: BoardSnapshot = {
    ...sampleSnapshot(false),
    hiddenRemoteCount: 2
  }
  const host = mockHost({
    requests: {
      'board.get': () => hiddenSnap
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /另有 2 条远程会话因来源无法在本地核验而默认隐藏/ }))
  assert.equal(panel.find({ text: /^远程未验证$/ }), null)

  // Opted in: same-named workspace on local vs remote host stays separated in selector, and focusNotice displays cleanly.
  const remoteSnap: BoardSnapshot = {
    ...sampleSnapshot(false),
    settings: { ...sampleSnapshot(false).settings, showRemoteUnverified: true },
    cards: [
      sampleSnapshot(false).cards[0],
      {
        ...sampleSnapshot(false).cards[0],
        id: 'env:studio-mac/r-1',
        host: 'studio-mac',
        ownership: 'remote-unverified',
        workspace: '前端改版',
        title: '跨端接口联调'
      }
    ],
    workspaces: [
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 },
      { name: '前端改版', repo: 'web-client', host: 'studio-mac', reviewCount: 1, workingCount: 0 }
    ],
    counts: { review: 2, working: 0, done: 0 },
    focusNotice: { at: 1796400300000, tone: 'success', text: '已在本机 Orca 切到 studio-mac 的会话「跨端接口联调」' }
  }
  await panel.post('board.changed', remoteSnap)
  assert.ok(panel.find({ text: /^远程未验证$/ }))
  assert.ok(panel.find({ text: /跨端接口联调 · studio-mac/ }))
  assert.ok(panel.find({ text: /已在本机 Orca 切到 studio-mac/ }))

  await panel.select({ label: '筛选工作区' }, 'studio-mac::前端改版')
  assert.ok(panel.find({ text: /跨端接口联调 · studio-mac/ }))
  assert.equal(panel.find({ text: /首页导航改版/ }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})
