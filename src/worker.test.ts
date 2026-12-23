import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import type { FocusNativeChatOptions, OrcaCliAdapter } from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setCardOpenTimeoutForTests(null)
  workerModule.__setBackgroundFocusTimeoutForTests(null)
})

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
      return { ok: true, message: '已发送回复' }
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
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 180 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  // Quick reply moves it back to working.
  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  // Next reply moves back to review, then explicit complete moves to done.
  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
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

test('card.open routes remote sessions through the paired CLI focusSession without local focus hacks', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'env:studio-mac/remote-201',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-remote',
        title: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac',
        lastAssistantMessage: '远端任务已完成。',
        updatedAt: 6000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'folder:remote-folder', kind: 'folder', name: 'demo-bot', project: null, path: '/Users/demo/.orca/bots/demo-bot', branch: null, hostId: null }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'env:studio-mac/remote-201' })

  assert.equal(res.ok, true)
  assert.deepEqual(cli.focused, ['env:studio-mac/remote-201'])
  assert.deepEqual(cli.focusedBots, [])
  assert.deepEqual(cli.focusedTabs, [])
  assert.equal(host.callsOf('workspace.open').length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open returns immediately for remote sessions, runs focus in the background, and pushes the outcome', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'env:studio-mac/remote-hang',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-hang',
        title: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac',
        chatTitle: '调研短信/来电转发飞书方案',
        lastAssistantMessage: '远端任务已完成。',
        updatedAt: 7000
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  let focusCalls = 0
  let releaseFocus: (() => void) | null = null
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusSession() {
      focusCalls += 1
      await new Promise<void>((resolve) => {
        releaseFocus = resolve
      })
      return { ok: true, message: '已在本机 Orca 切到 studio-mac 的会话「调研短信/来电转发飞书方案」' }
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { showRemoteUnverified: true } }) })
  await worker.request('board.get', { refresh: true })
  const started = Date.now()
  const res = await worker.request('card.open', { id: 'env:studio-mac/remote-hang' })
  const elapsed = Date.now() - started
  assert.equal(res.ok, true)
  assert.match(res.message || '', /正在切换/)
  assert.match(res.message || '', /调研短信\/来电转发飞书方案/)
  assert.ok(elapsed < 1000, `remote card.open should return immediately, took ${elapsed}ms`)
  assert.equal(focusCalls, 1)

  // The board stays responsive while the background focus is still running.
  const snap = await worker.request('board.get', {})
  assert.equal(snap.cards.length, 1)
  assert.equal(worker.posts.length, 0)

  // Once the background focus settles, the worker posts one board.changed carrying the focusNotice.
  releaseFocus?.()
  await workerModule.__waitForBackgroundFocusForTests()
  assert.equal(worker.posts.length, 1)
  assert.equal(worker.posts[0].event, 'board.changed')
  const pushed = worker.posts[0].payload as { focusNotice?: { tone: string; text: string } }
  assert.equal(pushed.focusNotice?.tone, 'success')
  assert.match(pushed.focusNotice?.text || '', /已在本机 Orca 切到 studio-mac 的会话/)
  assert.ok(worker.logs.some((line) => line.includes('remote focus scheduled')))
  assert.ok(worker.logs.some((line) => line.includes('remote focus done')))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a hanging background remote focus is reported as timed out without blocking the worker', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'env:studio-mac/remote-hang',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-hang',
        title: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac',
        chatTitle: '调研短信/来电转发飞书方案',
        lastAssistantMessage: '远端任务已完成。',
        updatedAt: 7000
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusSession() {
      return new Promise(() => {}) // never resolves
    }
  })
  workerModule.__setBackgroundFocusTimeoutForTests(150)

  const worker = await mountWorker(workerModule, { host: mockHost({ settings: { showRemoteUnverified: true } }) })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 'env:studio-mac/remote-hang' })
  assert.equal(res.ok, true)
  assert.match(res.message || '', /正在切换/)

  await workerModule.__waitForBackgroundFocusForTests()
  assert.equal(worker.posts.length, 1)
  const pushed = worker.posts[0].payload as { focusNotice?: { tone: string; text: string } }
  assert.equal(pushed.focusNotice?.tone, 'warning')
  assert.match(pushed.focusNotice?.text || '', /超时/)
  assert.match(pushed.focusNotice?.text || '', /调研短信\/来电转发飞书方案/)

  // A later board request still works while the old focus promise is stuck.
  const snap = await worker.request('board.get', {})
  assert.equal(snap.cards.length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a newer remote card.open supersedes an older background focus run', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'env:studio-mac/remote-a',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-a',
        title: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac',
        chatTitle: '旧会话',
        lastAssistantMessage: '旧。',
        updatedAt: 6000
      },
      {
        id: 'env:studio-mac/remote-b',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-b',
        title: 'demo-bot',
        botName: 'demo-bot',
        host: 'studio-mac',
        chatTitle: '新会话',
        lastAssistantMessage: '新。',
        updatedAt: 6500
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  const releases: Record<string, () => void> = {}
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusSession(s) {
      const title = s.chatTitle || s.id
      await new Promise<void>((resolve) => {
        releases[title] = resolve
      })
      return { ok: true, message: `已在本机 Orca 切到 studio-mac 的会话「${title}」` }
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  await worker.request('board.get', { refresh: true })
  await worker.request('card.open', { id: 'env:studio-mac/remote-a' })
  await worker.request('card.open', { id: 'env:studio-mac/remote-b' })

  // The older run finishes first: it is superseded and must not post a notice.
  releases['旧会话']?.()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(worker.posts.length, 0)

  releases['新会话']?.()
  await workerModule.__waitForBackgroundFocusForTests()
  assert.equal(worker.posts.length, 1)
  const pushed = worker.posts[0].payload as { focusNotice?: { text: string } }
  assert.match(pushed.focusNotice?.text || '', /新会话/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('local card.open only tries the primary chat title once and avoids looping all fallback titles', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-local-chat',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'wt-local',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-local',
        title: '首页导航改版',
        activityTitle: '接口迁移',
        lastAssistantMessage: '已改好。',
        updatedAt: 8000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  let tabAttempts = 0
  workerModule.__setCliAdapterForTests({
    ...cli,
    async focusNativeChatTab() {
      tabAttempts += 1
      return { ok: false, error: '未在当前窗口找到对应对话标签' }
    }
  })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-local', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-local', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.open', { id: 's-local-chat' })
  assert.equal(res.ok, true)
  assert.equal(tabAttempts, 1)
  assert.ok(worker.logs.some((line) => line.includes('focusNativeChatTab failed')))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('remote-unverified sessions stay hidden and counted by default, and appear badged on explicit opt-in', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'local-1',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'done',
        worktreeId: 'wt-local',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-local',
        title: '本地会话',
        lastAssistantMessage: '本地回复。',
        updatedAt: 8000
      },
      {
        id: 'env:studio-mac/remote-1',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'waiting',
        worktreeId: 'folder:remote-folder',
        workspace: 'demo-bot',
        repo: 'Bots',
        paneKey: 'p-remote',
        title: 'demo-bot',
        host: 'studio-mac',
        hostId: 'runtime:demo-env-id',
        ownership: 'remote-unverified',
        lastAssistantMessage: '远端等你确认。',
        updatedAt: 9000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const defaultWorker = await mountWorker(workerModule, { host: mockHost() })
  const hiddenSnap = await defaultWorker.request('board.get', { refresh: true })
  assert.deepEqual(hiddenSnap.cards.map((c) => c.id), ['local-1'])
  assert.equal(hiddenSnap.hiddenRemoteCount, 1)
  assert.equal(hiddenSnap.settings.showRemoteUnverified, false)
  await defaultWorker.deactivate()

  const optInWorker = await mountWorker(workerModule, {
    host: mockHost({ settings: { showRemoteUnverified: true } })
  })
  const shownSnap = await optInWorker.request('board.get', { refresh: true })
  assert.equal(shownSnap.hiddenRemoteCount, undefined)
  assert.equal(shownSnap.settings.showRemoteUnverified, true)
  const remoteCard = shownSnap.cards.find((c) => c.id === 'env:studio-mac/remote-1')
  assert.equal(remoteCard?.ownership, 'remote-unverified')
  assert.equal(remoteCard?.host, 'studio-mac')
  assert.equal(remoteCard?.bucket, 'review')
  assert.equal(remoteCard?.needsDecision, true)
  assert.equal(shownSnap.cards.find((c) => c.id === 'local-1')?.ownership, 'local')
  assert.deepEqual(optInWorker.refusals, [])
  await optInWorker.deactivate()
})

test('oversized board.changed posts are trimmed with a visible notice instead of being silently dropped', async () => {
  const sessions: LiveSession[] = []
  for (let i = 0; i < 1400; i += 1) {
    sessions.push({
      id: `bulk-${i}`,
      kind: 'chat',
      agent: 'dsh',
      rawState: i % 2 === 0 ? 'done' : 'working',
      worktreeId: `wt-${i}`,
      workspace: `workspace-${i % 7}`,
      repo: 'bulk-repo',
      paneKey: `pane-${i}`,
      title: `批量会话 ${i}`,
      lastAssistantMessage: '这是一段用于撑大快照体积的回复摘要，包含中文字符以便触发字节上限检查。'.repeat(2),
      updatedAt: 1000 + i
    })
  }
  const sessionsRef = { list: sessions }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const worker = await mountWorker(workerModule, { host: mockHost() })

  const snap = await worker.request('board.get', { refresh: true })
  assert.ok(snap.cards.length > 100, 'request snapshots may still return the full card list')

  // Trigger a push (publish path) with the same oversized data and verify the pushed payload is capped/trimmed.
  await worker.request('card.complete', { id: snap.cards[0].id })
  assert.ok(worker.posts.length >= 1, 'expected a board.changed push')
  const pushed = worker.posts[worker.posts.length - 1].payload as {
    cards: unknown[]
    truncatedNotice?: string
    counts: { review: number; working: number; done: number }
  }
  const bytes = Buffer.byteLength(JSON.stringify(pushed))
  assert.ok(bytes <= 256 * 1024, `pushed snapshot must stay under 256 KiB, was ${bytes}`)
  assert.ok(pushed.truncatedNotice && pushed.truncatedNotice.length > 0)
  assert.ok(Array.isArray(pushed.cards))
  assert.ok(pushed.counts && typeof pushed.counts.review === 'number')

  await worker.deactivate()
})

test('slow remote host polling does not block local board actions', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'local-fast',
        kind: 'chat',
        agent: 'dsh',
        rawState: 'working',
        worktreeId: 'wt-local',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p-local',
        title: '本地快速会话',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    // Simulates an adapter whose background remote poll is still pending; listSessions returns local sessions
    // immediately and getCachedSessions exposes the local cache without waiting on the slow host.
    getCachedSessions() {
      return {
        local: [...sessionsRef.list],
        localBotChatTitles: new Map(),
        localBotTitleRefreshAt: 0,
        remotes: {},
        remoteEnvNames: ['studio-mac'],
        fetchedAt: Date.now(),
        remoteGeneration: 0
      }
    },
    async refreshRemoteHosts() {
      // Never resolves: simulates a paired host whose poll is still pending without leaving a timer alive.
      await new Promise<void>(() => {})
      return { changed: false }
    },
    isRemoteRefreshInFlight() {
      return true
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const started = Date.now()
  const snap = await worker.request('board.get', { refresh: true })
  const elapsed = Date.now() - started
  assert.equal(snap.cards.length, 1)
  assert.ok(elapsed < 2000, `board.get should not wait on slow remote hosts, took ${elapsed}ms`)

  const reply = await worker.request('card.reply', { id: 'local-fast', text: '继续' })
  assert.equal(reply.ok, true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
