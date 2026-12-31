import { assert, test } from 'orca/testing'
import { applyWorktreeHierarchy, findChatElementsInTree } from './orcaCli'
import { buildCards, emptyStore, markCardDone, markCardViewed, reconcileSessions, reopenCardToReview } from './state'
import type { LiveSession } from './protocol'
import type { DispatchContext, ProjectBindings } from './turnOwner'

const id = (n: number) => n.toString().padStart(8, '0') + '-0000-4000-8000-000000000000'
const session = (n: number, extra: Partial<LiveSession> = {}): LiveSession => ({
  id: id(n), title: '会话' + n, kind: 'chat', agent: 'codex', worktreeId: 'team', workspace: '项目',
  paneKey: 'pane' + n, repo: 'demo', updatedAt: 2000, lastAssistantMessage: '', rawState: 'done',
  turnReviewOwner: 'agent', ...extra
})
const root: DispatchContext = {
  id: 'ctx_root', status: 'completed', creator_orca_session_id: id(1), creator_dispatch_id: null,
  assignee_orca_session_id: id(2), completed_at: 2000, created_at: 1000, origin_ref: 'bot-item:one'
}
const next: DispatchContext = {
  ...root, id: 'ctx_next', status: 'dispatched', created_at: 3000, completed_at: null, follow_up_of_dispatch_id: root.id
}
const bindings = (dispatches: DispatchContext[]): ProjectBindings => ({
  dispatches, runs: [], items: [{ uid: 'one', chat_id: id(1), title: '事项', number: 1, dispatchId: root.id, handoffs: [] }],
  messages: dispatches.filter(d => d.status === 'completed').map(d => ({
    id: 'msg_' + d.id, dispatch_id: d.id, type: 'worker_done', created_at: d.completed_at!,
    body: d.id === root.id ? '早先交付' : '新的最终结果'
  }))
})
const poll = (dispatches: DispatchContext[], patch: Partial<LiveSession> = {}, others: LiveSession[] = []) =>
  applyWorktreeHierarchy([session(2, { turnHasDispatchId: true, turnDispatchId: dispatches.at(-1)?.id,
    turnSenderRelation: 'coordinator', turnSenderSessionId: id(1), ...patch }), ...others],
    [], [], 7000, [], [], new Map(), bindings(dispatches), { includeBotDelegatedDeliverables: true })
const opts = { now: 7000, seedExistingDoneOnFirstRun: false, includeBotDelegatedDeliverables: true }
const first = poll([root])
const initial = reconcileSessions(emptyStore(), first, { ...opts, now: 2200 }).store
const version = buildCards(initial, first, []).cards[0].reviewVersion!
const seen = markCardViewed(initial, id(2), version, 2300)
const done = { ...next, status: 'completed', completed_at: 6000 }
const child: DispatchContext = {
  id: 'ctx_child', status: 'dispatched', creator_orca_session_id: id(2), creator_dispatch_id: next.id,
  assignee_orca_session_id: id(3), created_at: 4000
}

test('same item follow-up removes only the old delivery, survives reload, then returns the new owner result unread', () => {
  for (const rawState of ['working', 'done'] as const) {
    const worker = session(3, { rawState: 'working', turnDispatchId: child.id })
    const other = session(4, { turnReviewOwner: 'human', lastAssistantMessage: '独立待审' })
    const rows = poll([root, child, next], { rawState, updatedAt: 4001 }, [worker, other])
    const active = reconcileSessions(seen, rows, { ...opts, now: 4100 })
    const board = buildCards(active.store, rows, [])
    assert.deepEqual(board.counts, { working: 1, review: 1, done: 0 })
    assert.equal(board.cards[0].id, other.id)
    assert.equal(board.cards[1].id, id(2))
    assert.equal(board.cards[1].activeChildren?.[0].id, worker.id)
    assert.equal(board.cards[1].canTalkToMain, rawState === 'done' ? true : undefined)
    assert.equal(active.store.records[id(2)].viewedVersion, version)
    assert.equal(active.store.records[id(2)].approvedDeliverables, undefined)
    assert.equal(active.store.records[id(2)].pendingDeliverables, undefined)
    assert.ok(!active.newlyInReview.some(s => s.id === id(2)))
    const reload = JSON.parse(JSON.stringify(active.store))
    const partial = reconcileSessions(reload, first, opts).store
    assert.ok(!buildCards(partial, first, []).cards.some(c => c.bucket === 'review'))
    const end = poll([root, done], { updatedAt: 6100 })
    const final = reconcileSessions(partial, end, opts)
    const card = buildCards(final.store, end, []).cards[0]
    assert.equal(card.bucket, 'review')
    assert.equal(card.replyPreview, '新的最终结果')
    assert.equal(card.viewed, false)
    assert.notEqual(card.reviewVersion, version)
    assert.equal(final.store.records[id(2)].pendingDeliverables?.length, 1)
    assert.equal(final.newlyInReview.length, 1)
    assert.equal(reconcileSessions(final.store, end, opts).newlyInReview.length, 0)
    const approved = markCardDone(final.store, end[0], 7100)
    assert.equal(reconcileSessions(approved, end, opts).store.records[id(2)].bucket, 'done')
  }
})
test('follow-up without children and multi-hop continuation are working even during the handoff gap', () => {
  const third = { ...next, id: 'ctx_third', follow_up_of_dispatch_id: done.id, created_at: 6500 }
  for (const dispatches of [[root, next], [root, done, third]]) {
    const rows = poll(dispatches)
    const result = reconcileSessions(seen, rows, opts)
    assert.equal(result.store.records[id(2)].bucket, 'working')
    assert.equal(result.newlyInReview.length, 0)
    const failed = poll([...dispatches.slice(0,-1), { ...dispatches.at(-1)!, status: 'failed' }])
    const after = reconcileSessions(result.store, failed, opts)
    assert.equal(buildCards(after.store, failed, []).counts.review, 0)
  }
})
test('an explicit decision wins, unrelated review and its read time survive a partial replacement', () => {
  const parallel = { ...first[0].completedDeliverables![0], deliverableKey: 'item:two:ctx_peer',
    deliverableVersion: 'ctx_peer:2100:msg_peer', deliveredAt: 2100, summary: '其他交付' }
  const both = [{ ...first[0], completedDeliverables: [...first[0].completedDeliverables!, parallel] }]
  const before = reconcileSessions(emptyStore(), both, opts).store
  const read = markCardViewed(before, id(2), buildCards(before, both, []).cards[0].reviewVersion!, 2400)
  const active = poll([root, next], { rawState: 'working' })
  const after = reconcileSessions(read, active, opts).store
  const card = buildCards(after, active, []).cards[0]
  assert.equal(card.bucket, 'review')
  assert.equal(card.replyPreview, '其他交付')
  assert.equal(card.viewedAt, 2400)
  for (const rawState of ['blocked', 'waiting'] as const) {
    const rows = poll([root, next], { rawState, lastAssistantMessage: '请确认' })
    const result = buildCards(reconcileSessions(seen, rows, opts).store, rows, [])
    assert.equal(result.cards[0].needsDecision, true)
    assert.equal(result.cards[0].bucket, 'review')
    assert.equal(result.cards[0].replyPreview, '请确认')
  }
  const manual = reopenCardToReview(markCardDone(seen, first[0], 2300), first[0], 2400)
  assert.equal(reconcileSessions(manual, first, opts).store.records[id(2)].reviewOrigin, 'manual_reopen')
})
test('same title, unrelated item, wrong sender, nested dispatch, missing lineage and branching never retire another delivery', () => {
  for (const list of [[{ ...next, follow_up_of_dispatch_id: null }], [{ ...next, origin_ref: 'bot-item:two' }],
    [{ ...next, creator_orca_session_id: id(4) }], [{ ...next, creator_dispatch_id: 'ctx_parent' }],
    [{ ...next, assignee_orca_session_id: id(4) }], [next, { ...next, id: 'ctx_other' }]]) {
    const rows = poll([root, ...list], { rawState: 'working' })
    const result = reconcileSessions(seen, rows, opts)
    assert.equal(result.store.records[id(2)].bucket, 'review')
    assert.equal(buildCards(result.store, rows, []).cards[0].viewed, true)
  }
})
test('nested same-name sessions keep unique links, completed commands and workers never leak, hidden workspace excluded', () => {
  const team = session(2, { turnReviewOwner: 'human', rawState: 'working' })
  const members = [3,4,5,6,7,8].map(n => session(n, {
    title: '复核', rawState: n === 8 ? 'done' : 'working', workspace: n === 7 ? '隐藏' : '项目',
    turnHasDispatchId: true, turnSenderRelation: 'coordinator', turnSenderSessionId: id(n === 4 ? 3 : 2)
  }))
  const rows = applyWorktreeHierarchy([team, ...members], [{ agents: [
    { orcaSessionId: team.id, children: [
      { orcaSessionId: id(3), state: 'working' }, { orcaSessionId: id(3), state: 'working' },
      { orcaSessionId: id(8), state: 'working' }, { state: 'working', kind: 'command' },
      { state: 'working', membership: 'completed' }] },
    { orcaSessionId: id(4), parentPaneKey: 'pane3' }
  ] }])
  const board = buildCards(reconcileSessions(emptyStore(), rows, opts).store, rows, ['隐藏'])
  assert.equal(board.counts.working, 1)
  assert.equal(board.workspaces[0].workingCount, 1)
  assert.equal(board.cards[0].backgroundCount, 1)
  assert.deepEqual(board.cards[0].activeChildren?.map(c => c.id), [3,4,5,6].map(id))
})
test('identical titles require a unique row excerpt and ambiguous matches refuse to click', () => {
  const tree = '1 sortable 复核\n2 outline row 工作中 复核 - 正在整理第一份材料\n3 outline row 工作中 复核 - 正在整理第二份材料'
  const options = { otherTitles: ['复核'], uniquePreview: '正在整理第二份材料' }
  assert.deepEqual(findChatElementsInTree(tree, '复核', options), [{ index: 3, via: 'sidebar' }])
  assert.deepEqual(findChatElementsInTree(tree + '\n4 outline row 复核 - 正在整理第二份材料', '复核', options), [])
})

test('a missing dispatch poll between approval and a later completion does not sign or hide the new result', () => {
  const approved = markCardDone(seen, first[0], 2300)
  const current = poll([root, done], { updatedAt: 6100 })
  const gap = reconcileSessions(approved, [session(2, { updatedAt: 6100 })], { ...opts, now: 6200 }).store
  const recovered = reconcileSessions(gap, current, opts).store
  const repeat = reconcileSessions(recovered, current, opts).store
  for (const store of [recovered,repeat]) {
    assert.equal(store.records[id(2)].bucket, 'review')
    assert.equal(store.records[id(2)].approvedDeliverables?.['item:one:ctx_next'], undefined)
    assert.equal(buildCards(store, current, []).cards[0].replyPreview, '新的最终结果')
  }
  const lateSign = markCardDone(seen, first[0], 6500)
  assert.equal(buildCards(reconcileSessions(lateSign, current, opts).store, current, []).counts.review, 0)
})
test('manual reopen stays visible in the dispatch gap and signing a parallel card resumes active work', () => {
  const manual = reopenCardToReview(markCardDone(seen, first[0], 2300), first[0], 2400)
  const active = poll([root, next])
  const result = reconcileSessions(manual, active, opts).store.records[id(2)]
  assert.equal(result.reviewOrigin, 'manual_reopen')
  assert.equal(result.bucket, 'review')
  const separate = { ...first[0].completedDeliverables![0], deliverableKey: 'item:other:ctx_peer',
    deliverableVersion: 'ctx_peer:2100:msg_peer', deliveredAt: 2100, summary: '其他交付' }
  active[0].completedDeliverables = [separate]
  const mixed = reconcileSessions(seen, active, opts).store
  assert.equal(mixed.records[id(2)].bucket, 'review')
  const signed = markCardDone(mixed, active[0], 7200)
  assert.equal(signed.records[id(2)].bucket, 'working')
  assert.equal(signed.records[id(2)].approvedDeliverables?.[separate.deliverableKey]?.approvedAt, 7200)
  assert.equal(signed.records[id(2)].approvedDeliverables?.['item:one:ctx_root'], undefined)
})
test('a missing live child keeps its owner busy without a stale or duplicate link', () => {
  const missing = { orcaSessionId: id(3), state: 'running' }
  const rows = applyWorktreeHierarchy([session(2, { turnReviewOwner: 'human', lastAssistantMessage: '中间结果' })],
    [{ agents: [{ orcaSessionId: id(2), children: [missing, missing] }] }])
  const board = buildCards(reconcileSessions(emptyStore(), rows, opts).store, rows, [])
  assert.equal(board.cards[0].bucket, 'working')
  assert.equal(board.cards[0].backgroundCount, 1)
  assert.deepEqual(board.cards[0].activeChildren, [])
})
test('verified internal handoff revision suspends only the matching version until the new reply arrives', () => {
  const bot = session(1, { botName: '总控', turnReviewOwner: 'human' })
  const lead = session(2, { title: '项目主控' })
  const original = { id: 'msg_a1', type: 'handoff', from_handle: bot.id, to_handle: lead.id, created_at: 1000 }
  const reply = { id: 'msg_a2', type: 'status', from_handle: lead.id, to_handle: bot.id,
    created_at: 2000, body: '交付原稿', reply_to: original.id }
  const revision = { ...original, id: 'msg_a3', created_at: 3000 }
  const final = { ...reply, id: 'msg_a4', created_at: 5000, reply_to: revision.id, body: '交付新稿' }
  function step(n: number, direct = false) {
    const b: ProjectBindings = {
      messages: [original, reply, revision, final].slice(0,n), runs: [],
      drivers: [{ id: bot.id, at: 500, human: 1 }],
      triggers: [{ id: bot.id, at: 2200, human: direct ? 1 : 0, callback: 1, triggerFromSessionId: lead.id }]
    }
    return applyWorktreeHierarchy([bot, lead, session(3, {
      rawState: n === 3 ? 'working' : 'done', turnHasDispatchId: true, turnSenderSessionId: lead.id
    })], [], [], opts.now, [], [], new Map(), b, { includeBotDelegatedDeliverables: true })
  }
  const prev = reconcileSessions(emptyStore(), step(2), opts).store
  assert.equal(prev.records[lead.id].pendingDeliverables?.length, 1)
  const running = reconcileSessions(prev, step(3), opts).store
  assert.equal(running.records[lead.id].bucket, 'working')
  assert.equal(running.records[lead.id].pendingDeliverables, undefined)
  assert.equal(reconcileSessions(prev, step(3, true), opts).store.records[lead.id].bucket, 'review')
  const gap = step(3).slice(0, 2).map(s => ({ ...s, activeChildCount: 0, activeChildIds: [] }))
  const interim = reconcileSessions(running, gap, opts).store
  assert.equal(interim.records[lead.id].bucket, 'working')
  assert.equal(interim.records[lead.id].pendingDeliverables, undefined)
  const finish = reconcileSessions(interim, step(4), opts).store
  assert.equal(finish.records[lead.id].pendingDeliverables?.length, 1)
  assert.equal(finish.records[lead.id].pendingDeliverables?.[0].summary, '交付新稿')
  const signed = markCardDone(finish, step(4)[1], 7200)
  const unrelated = { ...step(4)[1], rawState: 'working' as const, isWorkspaceCoordinator: false,
    turnSenderSessionId: id(6), updatedAt: 8000, turnSubmittedAt: 7900 }
  assert.ok(!unrelated.activeFollowUp)
  assert.equal(unrelated.openHandoffRevisions, undefined)
  assert.equal(reconcileSessions(signed, [unrelated], { ...opts, now: 8100 }).store.records[lead.id].suppressed, true)
})

function revisions(now: number, omit: string[] = [], secondRevision = false) {
  const bot = session(1, { botName: '总控', turnReviewOwner: 'human' })
  const lead = session(2, { turnSenderSessionId: bot.id, updatedAt: now })
  const request = (id: string, created_at: number, subject: string) => ({
    id, created_at, subject, type: 'handoff', from_handle: bot.id, to_handle: lead.id
  })
  const result = (id: string, created_at: number, reply_to: string, body: string) => ({
    id, created_at, reply_to, body, type: 'status', from_handle: lead.id, to_handle: bot.id
  })
  const messages = [
    request('msg_a1', 1000, '甲'), result('msg_a2', 4000, 'msg_a1', '甲初稿'),
    request('msg_a3', 9000, '甲修改'), request('msg_b1', 12000, '乙'),
    result('msg_b2', 16000, 'msg_b1', '乙交付'),
    ...(secondRevision ? [request('msg_b3', 17100, '乙修改'), result('msg_b4', 21000, 'msg_b3', '乙新稿')] : []),
    result('msg_a4', 19000, 'msg_a3', '甲新稿'),
    request('msg_a5', 24000, '甲再改'), result('msg_a6', 26000, 'msg_a5', '甲终稿')
  ].filter(m => m.created_at <= now && !omit.includes(m.id))
  const b: ProjectBindings = {
    messages, runs: [],
    items: [
      { uid: 'one', chat_id: bot.id, title: '甲', number: 1, handoffs: ['msg_a1', 'msg_a3', 'msg_a5'] },
      { uid: 'two', chat_id: bot.id, title: '乙', number: 2, handoffs: ['msg_b1', 'msg_b3'] }
    ],
    drivers: [{ id: bot.id, at: 500, human: 1 }],
    triggers: [20000, 16500, 5000].filter(t => t <= now).map(at =>
      ({ id: bot.id, at, human: 0, callback: 1, triggerFromSessionId: lead.id }))
  }
  return applyWorktreeHierarchy([bot, lead], [], [], now, [], [], new Map(), b, { includeBotDelegatedDeliverables: true })[1]
}

test('another item in the same conversation cannot close a revision while waiting for its return', () => {
  let store = emptyStore()
  for (const now of [4000, 9000, 11000, 12000, 16000, 18000, 19000]) {
    const lead = revisions(now)
    store = reconcileSessions(store, [lead], { ...opts, now }).store
    const rec = store.records[lead.id]
    const expected = now === 4000 ? '甲初稿' : now === 16000 ? '乙交付' : now === 19000 ? '甲新稿' : undefined
    assert.equal(rec.bucket, expected ? 'review' : 'working', 'at ' + now)
    assert.ok(!rec.suppressed)
    assert.deepEqual(rec.pendingDeliverables?.map(d => d.summary) ?? [], expected ? [expected] : [])
    if (now === 16000) {
      store = markCardDone(store, lead, 17000)
      assert.equal(store.records[lead.id].bucket, 'working')
      assert.deepEqual(Object.keys(store.records[lead.id].approvedDeliverables!), ['item:two:msg_b1'])
    }
    if (now === 19000) assert.equal(buildCards(store, [lead], []).cards[0].viewed, false)
  }
})

test('a partial ledger missing the final return cannot revive a signed revision or suppress a later request', () => {
  const finish = revisions(19000)
  const current = reconcileSessions(emptyStore(), [finish], { ...opts, now: 19000 }).store
  const partial = revisions(19500, ['msg_a4'])
  const seen = markCardViewed(current, finish.id, buildCards(current, [finish], []).cards[0].reviewVersion!, 19100)
  const retained = reconcileSessions(seen, [partial], { ...opts, now: 19500 }).store
  assert.equal(buildCards(retained, [partial], []).cards[0].viewedAt, 19100)
  assert.equal(markCardDone(retained, partial, 19501).records[finish.id].bucket, 'done')
  let store = markCardDone(current, finish, 19500)
  for (const omit of [['msg_a4'], [], ['msg_a4', 'msg_b1', 'msg_b2']]) {
    const row = revisions(20000, omit)
    store = reconcileSessions(JSON.parse(JSON.stringify(store)), [row], { ...opts, now: 20000 }).store
    const board = buildCards(store, [row], [])
    assert.equal(board.counts.working, 0)
    assert.equal(board.counts.review, 0)
  }
  const next = revisions(24000)
  store = reconcileSessions(store, [next], { ...opts, now: 24000 }).store
  assert.equal(buildCards(store, [next], []).counts.working, 1)
  const result = revisions(26000)
  store = reconcileSessions(store, [result], { ...opts, now: 26000 }).store
  assert.deepEqual(store.records[result.id].pendingDeliverables?.map(d => d.summary), ['甲终稿'])
  assert.equal(buildCards(store, [result], []).cards[0].viewed, false)
})

test('two pending revisions on the same session close independently, in either order', () => {
  for (const first of ['msg_a4', 'msg_b4']) {
    const later = first === 'msg_a4' ? 'msg_b4' : 'msg_a4'
    const row = revisions(21000, [later], true)
    const store = reconcileSessions(emptyStore(), [row], { ...opts, now: 21000 }).store
    assert.deepEqual(store.records[row.id].pendingDeliverables?.map(d => d.summary), [first === 'msg_a4' ? '甲新稿' : '乙新稿'])
    const signed = markCardDone(store, row, 21100)
    assert.equal(signed.records[row.id].bucket, 'working')
    const again = reconcileSessions(signed, [row], { ...opts, now: 21200 }).store
    assert.equal(buildCards(again, [row], []).counts.working, 1)
    const both = revisions(22000, [], true)
    const complete = reconcileSessions(again, [both], { ...opts, now: 22000 }).store
    assert.deepEqual(complete.records[row.id].pendingDeliverables?.map(d => d.summary), [later === 'msg_a4' ? '甲新稿' : '乙新稿'])
  }
})
