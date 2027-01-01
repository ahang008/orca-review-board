import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  applyBotChatTitles,
  bareSessionId,
  botChatLabel,
  buildBotChatTitleMap,
  buildChatFocusCandidates,
  createOrcaCliAdapter,
  findChatElementsInTree,
  formatSessionRef,
  parseRemoteEnvironmentNames,
  parseSavedEnvironments,
  parseScopedSessionId,
  pickOwnPluginKey,
  pickWorkspaceIdForSession,
  raceWithTimeout,
  scopedSessionId,
  sessionDisplayTitle,
  TIMEOUT,
  withEnvironment,
  type ListedPluginEntry,
  type OrcaJsonRunner
} from './orcaCli'
import type { LiveSession } from './protocol'

type FakeCliSpec = {
  /** POSIX shell script body used on non-Windows platforms. */
  sh: string
  /** Node.js ESM body used on Windows via `node --import` (receives `dir`, `args`, `emit`, `logCall`). */
  node: string
}

function withFakeCli(
  spec: FakeCliSpec,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-board-cli-'))
  const saved = {
    cli: process.env.ORCA_CLI_COMMAND,
    home: process.env.HOME,
    key: process.env.ORCA_PLUGIN_KEY,
    nodeOptions: process.env.NODE_OPTIONS
  }
  const restore = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return (async () => {
    try {
      if (process.platform === 'win32') {
        const stub = path.join(dir, 'fake-orca.mjs')
        writeFileSync(
          stub,
          [
            "import { appendFileSync, existsSync, readFileSync, writeSync } from 'node:fs'",
            "import path from 'node:path'",
            `const dir = ${JSON.stringify(dir)}`,
            'const firstArg = process.argv[1] ? path.basename(process.argv[1]) : ""',
            'const args = firstArg ? [firstArg, ...process.argv.slice(2)] : []',
            'const emit = (text) => writeSync(1, text.endsWith("\\n") ? text : `${text}\\n`)',
            'const logCall = () => appendFileSync(path.join(dir, "calls.log"), `${args.join(" ")}\\n`)',
            spec.node,
            'process.exit(0)'
          ].join('\n')
        )
        assert.ok(existsSync(stub))
        process.env.ORCA_CLI_COMMAND = process.execPath
        process.env.NODE_OPTIONS = `--import=${pathToFileURL(stub).href}`
      } else {
        const fake = path.join(dir, 'orca')
        writeFileSync(fake, `#!/bin/sh\n${spec.sh}\n`, { mode: 0o755 })
        assert.ok(existsSync(fake))
        process.env.ORCA_CLI_COMMAND = fake
      }
      process.env.HOME = dir
      delete process.env.ORCA_PLUGIN_KEY
      await fn(dir)
    } finally {
      restore('ORCA_CLI_COMMAND', saved.cli)
      restore('HOME', saved.home)
      restore('ORCA_PLUGIN_KEY', saved.key)
      restore('NODE_OPTIONS', saved.nodeOptions)
      rmSync(dir, { recursive: true, force: true })
    }
  })()
}

test('listSessions keeps the hostId Orca names and adds no field when it is missing or empty', async () => {
  await withFakeCli(
    {
      sh: [
        'case "$1 $2" in',
        '"agent list") cat "$(dirname "$0")/agents.json" ;;',
        `*) echo '{"ok":true,"result":{"worktrees":[],"messages":[],"workers":[],"runs":[]}}' ;;`,
        'esac'
      ].join('\n'),
      node: [
        'if (`${args[0]} ${args[1]}` === "agent list") {',
        '  emit(readFileSync(path.join(dir, "agents.json"), "utf8"))',
        '} else {',
        '  emit(\'{"ok":true,"result":{"worktrees":[],"messages":[],"workers":[],"runs":[]}}\')',
        '}'
      ].join('\n')
    },
    async (dir) => {
      const base = {
        kind: 'chat',
        agent: 'codex',
        state: 'done',
        worktreeId: 'repo-a::/tmp/demo/alpha',
        workspace: '甲区',
        repo: '示例项目'
      }
      const agents = [
        { ...base, orcaSessionId: 'demo-local', paneKey: 'p1', title: '一', hostId: 'local' },
        { ...base, orcaSessionId: 'demo-remote', paneKey: 'p2', title: '二', hostId: 'ssh:demo' },
        { ...base, orcaSessionId: 'demo-absent', paneKey: 'p3', title: '三' },
        { ...base, orcaSessionId: 'demo-null', paneKey: 'p4', title: '四', hostId: null },
        { ...base, orcaSessionId: 'demo-empty', paneKey: 'p5', title: '五', hostId: '' },
        { ...base, orcaSessionId: 'demo-blank', paneKey: 'p6', title: '六', hostId: '   ' }
      ]
      writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ ok: true, result: { agents } }))

      const sessions = await createOrcaCliAdapter().listSessions()
      const hostOf = (id: string) => {
        const session = sessions.find((s) => s.id === id)
        assert.ok(session, id)
        return Object.hasOwn(session, 'hostId') ? { hostId: session.hostId } : 'no field'
      }
      assert.equal(sessions.length, agents.length)
      assert.deepEqual(hostOf('demo-local'), { hostId: 'local' })
      assert.deepEqual(hostOf('demo-remote'), { hostId: 'ssh:demo' })
      for (const id of ['demo-absent', 'demo-null', 'demo-empty', 'demo-blank']) {
        assert.equal(hostOf(id), 'no field', id)
      }
    }
  )
})

describe('pickOwnPluginKey', () => {
  const mk = (pluginKey: string, over: Partial<ListedPluginEntry> = {}): ListedPluginEntry => ({
    pluginKey,
    status: 'running',
    isDev: pluginKey.startsWith('local.'),
    needsReconsent: false,
    panels: [{ id: 'review-board' }],
    ...over
  })

  test('matches single local dev, Git-installed, or forked review-board plugin key', () => {
    assert.deepEqual(pickOwnPluginKey([mk('local.review-board')], 'review-board'), {
      ok: true,
      pluginKey: 'local.review-board'
    })
    assert.deepEqual(pickOwnPluginKey([mk('ahang008.review-board')], 'review-board'), {
      ok: true,
      pluginKey: 'ahang008.review-board'
    })
    assert.deepEqual(pickOwnPluginKey([mk('forkuser.review-board', { status: 'idle' })], 'review-board'), {
      ok: true,
      pluginKey: 'forkuser.review-board'
    })
  })

  test('ignores unrelated plugins, missing panel ids, malformed keys, disabled/pending/reconsent plugins', () => {
    assert.equal(pickOwnPluginKey([mk('other.plugin')], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('.review-board')], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board', { panels: [{ id: 'other' }] })], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board', { status: 'disabled' })], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board', { status: 'pending' })], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board', { status: 'errored' })], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board', { needsReconsent: true })], 'review-board').ok, false)
    assert.equal(pickOwnPluginKey([mk('local.review-board')], '  ').ok, false)
  })

  test('prefers running instance when dev and Git builds coexist', () => {
    const devRunning = mk('local.review-board', { status: 'running', isDev: true })
    const gitDisabled = mk('ahang008.review-board', { status: 'disabled', isDev: false })
    const gitIdle = mk('ahang008.review-board', { status: 'idle', isDev: false })
    assert.deepEqual(pickOwnPluginKey([gitDisabled, devRunning], 'review-board'), {
      ok: true,
      pluginKey: 'local.review-board'
    })
    assert.deepEqual(pickOwnPluginKey([gitIdle, devRunning], 'review-board'), {
      ok: true,
      pluginKey: 'local.review-board'
    })
  })

  test('disambiguates co-running dev and Git builds via envPluginKey, source.reference, runtimePath segment, or unique isDev', () => {
    const devNoSource = mk('local.review-board', {
      status: 'running',
      isDev: true
    })
    const localWithRef = mk('local.review-board', {
      status: 'running',
      isDev: true,
      source: { kind: 'local-path', reference: '/tmp/demo/plugin' }
    })
    const gitBuild = mk('ahang008.review-board', {
      status: 'running',
      isDev: false,
      source: { kind: 'git', reference: 'ahang008/orca-review-board@v0.3.0' }
    })
    assert.deepEqual(
      pickOwnPluginKey([gitBuild, devNoSource], 'review-board', { envPluginKey: 'local.review-board' }),
      { ok: true, pluginKey: 'local.review-board' }
    )
    // Real host shape: dev plugin has `isDev: true` and NO `source`; running from a local dev checkout picks it.
    assert.deepEqual(
      pickOwnPluginKey([gitBuild, devNoSource], 'review-board', { runtimePath: '/tmp/dev-checkout/plugin/src/orcaCli.ts' }),
      { ok: true, pluginKey: 'local.review-board' }
    )
    // Running from an installed Git plugin directory containing `/ahang008.review-board/` picks the Git build.
    assert.deepEqual(
      pickOwnPluginKey([devNoSource, gitBuild], 'review-board', {
        runtimePath: '/Users/demo/.orca/plugins/ahang008.review-board/src/orcaCli.ts'
      }),
      { ok: true, pluginKey: 'ahang008.review-board' }
    )
    assert.deepEqual(
      pickOwnPluginKey([gitBuild, localWithRef], 'review-board', { runtimePath: '/tmp/demo/plugin/src/orcaCli.ts' }),
      { ok: true, pluginKey: 'local.review-board' }
    )
    // Prefix boundary: /tmp/demo/plugin2 must NOT match /tmp/demo/plugin; falls back to unique isDev here,
    // and when neither is dev falls back to preferred ahang008.review-board.
    const nonDevLocal = mk('local.review-board', {
      status: 'running',
      isDev: false,
      source: { kind: 'local-path', reference: '/tmp/demo/plugin' }
    })
    assert.deepEqual(
      pickOwnPluginKey([nonDevLocal, gitBuild], 'review-board', { runtimePath: '/tmp/demo/plugin2/src/orcaCli.ts' }),
      { ok: true, pluginKey: 'ahang008.review-board' }
    )
  })
})

describe('openOwnPanel', () => {
  test('caches resolved key per adapter instance, retries with fresh key on plugin_not_found, and preserves cache on real host no_workspace shape', async () => {
    await withFakeCli(
      {
        sh: [
          'DIR="$(dirname "$0")"',
          'echo "$*" >> "$DIR/calls.log"',
          'case "$1 $2" in',
          '"plugin list") cat "$DIR/plugins.json" ;;',
          '"plugin open")',
          '  KEY="$3"',
          '  MODE="$(cat "$DIR/mode.txt" 2>/dev/null || echo ok)"',
          '  if [ "$MODE" = "no_workspace" ]; then',
          // Exact host 1.4.326 shape: code is `invalid_argument`, real reason is in `data.reason`.
          `    echo '{"ok":false,"error":{"code":"invalid_argument","message":"Open a workspace first.","data":{"reason":"no_workspace"}}}'`,
          '  elif [ "$MODE" = "only_git" ] && [ "$KEY" = "local.review-board" ]; then',
          `    echo '{"ok":false,"error":{"code":"plugin_not_found","message":"No valid plugin local.review-board"}}'`,
          '  else',
          `    echo '{"ok":true,"result":{"pluginKey":"'"$KEY"'","kind":"panel","panelId":"review-board"}}'`,
          '  fi ;;',
          `*) echo '{"ok":false,"error":{"message":"unexpected"}}' ;;`,
          'esac'
        ].join('\n'),
        node: [
          'logCall()',
          'const cmd = `${args[0]} ${args[1]}`',
          'if (cmd === "plugin list") {',
          '  emit(readFileSync(path.join(dir, "plugins.json"), "utf8"))',
          '} else if (cmd === "plugin open") {',
          '  const key = args[2]',
          '  const modeFile = path.join(dir, "mode.txt")',
          '  const mode = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "ok"',
          '  if (mode === "no_workspace") {',
          '    emit(\'{"ok":false,"error":{"code":"invalid_argument","message":"Open a workspace first.","data":{"reason":"no_workspace"}}}\')',
          '  } else if (mode === "only_git" && key === "local.review-board") {',
          '    emit(\'{"ok":false,"error":{"code":"plugin_not_found","message":"No valid plugin local.review-board"}}\')',
          '  } else {',
          '    emit(JSON.stringify({ ok: true, result: { pluginKey: key, kind: "panel", panelId: "review-board" } }))',
          '  }',
          '} else {',
          '  emit(\'{"ok":false,"error":{"message":"unexpected"}}\')',
          '}'
        ].join('\n')
      },
      async (dir) => {
        const listOf = (key: string) =>
          JSON.stringify({
            ok: true,
            result: {
              plugins: [{ pluginKey: key, status: 'running', needsReconsent: false, panels: [{ id: 'review-board' }] }]
            }
          })
        writeFileSync(path.join(dir, 'plugins.json'), listOf('local.review-board'))
        writeFileSync(path.join(dir, 'mode.txt'), 'ok')

        const adapter1 = createOrcaCliAdapter()
        assert.deepEqual(await adapter1.openOwnPanel('review-board'), { ok: true })
        // Second call uses instance cache without another `plugin list`.
        assert.deepEqual(await adapter1.openOwnPanel('review-board'), { ok: true })

        // Repeated real host `no_workspace` failures must NOT invalidate cached key or re-run `plugin list`.
        writeFileSync(path.join(dir, 'mode.txt'), 'no_workspace')
        assert.equal((await adapter1.openOwnPanel('review-board')).ok, false)
        assert.equal((await adapter1.openOwnPanel('review-board')).ok, false)

        // Switching install from local.review-board -> ahang008.review-board invalidates cache, re-lists, and succeeds on retry.
        writeFileSync(path.join(dir, 'plugins.json'), listOf('ahang008.review-board'))
        writeFileSync(path.join(dir, 'mode.txt'), 'only_git')
        assert.deepEqual(await adapter1.openOwnPanel('review-board'), { ok: true })
        // Now cached as ahang008.review-board.
        assert.deepEqual(await adapter1.openOwnPanel('review-board'), { ok: true })

        // A new adapter instance (e.g. after plugin reload) starts with an empty cache and queries fresh.
        writeFileSync(path.join(dir, 'plugins.json'), listOf('local.review-board'))
        writeFileSync(path.join(dir, 'mode.txt'), 'ok')
        const adapter2 = createOrcaCliAdapter()
        assert.deepEqual(await adapter2.openOwnPanel('review-board'), { ok: true })

        const calls = (await import('node:fs')).readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n')
        const listCalls = calls.filter((c) => c.startsWith('plugin list'))
        const openCalls = calls.filter((c) => c.startsWith('plugin open'))
        // List called 3 times total: adapter1 initial, adapter1 retry after plugin_not_found, adapter2 initial.
        assert.equal(listCalls.length, 3, calls.join('\n'))
        assert.deepEqual(openCalls, [
          'plugin open local.review-board --panel review-board --json',
          'plugin open local.review-board --panel review-board --json',
          'plugin open local.review-board --panel review-board --json',
          'plugin open local.review-board --panel review-board --json',
          'plugin open local.review-board --panel review-board --json',
          'plugin open ahang008.review-board --panel review-board --json',
          'plugin open ahang008.review-board --panel review-board --json',
          'plugin open local.review-board --panel review-board --json'
        ])
      }
    )
  })

  test('does not cache a key when the very first open fails', async () => {
    await withFakeCli(
      {
        sh: [
          'DIR="$(dirname "$0")"',
          'echo "$*" >> "$DIR/calls.log"',
          'case "$1 $2" in',
          '"plugin list") cat "$DIR/plugins.json" ;;',
          `"plugin open") echo '{"ok":false,"error":{"code":"invalid_argument","message":"Open a workspace first.","data":{"reason":"no_workspace"}}}' ;;`,
          'esac'
        ].join('\n'),
        node: [
          'logCall()',
          'const cmd = `${args[0]} ${args[1]}`',
          'if (cmd === "plugin list") {',
          '  emit(readFileSync(path.join(dir, "plugins.json"), "utf8"))',
          '} else if (cmd === "plugin open") {',
          '  emit(\'{"ok":false,"error":{"code":"invalid_argument","message":"Open a workspace first.","data":{"reason":"no_workspace"}}}\')',
          '}'
        ].join('\n')
      },
      async (dir) => {
        writeFileSync(
          path.join(dir, 'plugins.json'),
          JSON.stringify({
            ok: true,
            result: {
              plugins: [{ pluginKey: 'ahang008.review-board', status: 'running', panels: [{ id: 'review-board' }] }]
            }
          })
        )
        const adapter = createOrcaCliAdapter()
        assert.equal((await adapter.openOwnPanel('review-board')).ok, false)
        assert.equal((await adapter.openOwnPanel('review-board')).ok, false)
        const calls = (await import('node:fs')).readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n')
        assert.equal(calls.filter((c) => c.startsWith('plugin list')).length, 2)
      }
    )
  })
})

describe('paired remote environments & bot chat titles', () => {
  test('scopes/parses session ids, formats refs, and parses saved environments', () => {
    assert.equal(scopedSessionId('abc-1', undefined), 'abc-1')
    assert.equal(scopedSessionId('abc-1', 'local'), 'abc-1')
    assert.equal(scopedSessionId('abc-1', 'studio-mac'), 'env:studio-mac/abc-1')
    assert.deepEqual(parseScopedSessionId('env:studio-mac/abc-1'), { environment: 'studio-mac', rawId: 'abc-1' })
    assert.deepEqual(parseScopedSessionId('abc-1'), { rawId: 'abc-1' })
    assert.equal(bareSessionId('env:studio-mac/orca_session_id:ABC-1'), 'abc-1')
    assert.equal(formatSessionRef('env:studio-mac/abc-1'), 'orca_session_id:abc-1')
    assert.deepEqual(withEnvironment(['agent', 'list', '--json'], 'studio-mac'), [
      'agent', 'list', '--json', '--environment', 'studio-mac'
    ])
    assert.deepEqual(withEnvironment(['agent', 'list', '--json'], ''), ['agent', 'list', '--json'])

    const raw = {
      environments: [
        { id: 'env-1', name: 'studio-mac' },
        { id: 'env-local', name: 'local' },
        { id: 'env-dup', name: 'studio-mac' },
        { id: 'env-empty', name: '  ' },
        { id: 'env-2', name: 'build-linux' }
      ]
    }
    assert.deepEqual(parseRemoteEnvironmentNames(raw), ['studio-mac', 'build-linux'])
    assert.deepEqual(parseSavedEnvironments(raw), [
      { id: 'env-1', name: 'studio-mac', hostId: 'runtime:env-1' },
      { id: 'env-2', name: 'build-linux', hostId: 'runtime:env-2' }
    ])
  })

  test('maps real bot chat titles, preserves Home fallback, builds focus candidates, and matches side-chat tabs', () => {
    const map = buildBotChatTitleMap(
      [
        { id: 'chat-home', title: 'Home', home: true },
        { id: 'chat-side', title: '接口性能排查', home: false }
      ],
      'studio-mac'
    )
    assert.equal(map.get('env:studio-mac/chat-home'), 'Home')
    assert.equal(map.get('env:studio-mac/chat-side'), '接口性能排查')

    const base: LiveSession = {
      id: 'env:studio-mac/chat-side', kind: 'chat', agent: 'codex', rawState: 'done',
      worktreeId: 'folder:bot-1', workspace: '协调助手', repo: 'Bots', paneKey: 'p1',
      title: '协调助手', lastAssistantMessage: '已完成', updatedAt: 1000, botName: '协调助手'
    }
    const [titled] = applyBotChatTitles([base], [{ id: 'chat-side', title: '接口性能排查' }], 'studio-mac')
    assert.equal(titled.chatTitle, '接口性能排查')
    assert.equal(botChatLabel('Home'), '')
    assert.equal(botChatLabel('接口性能排查'), '接口性能排查')
    assert.equal(sessionDisplayTitle(titled), '接口性能排查')
    assert.equal(sessionDisplayTitle({ ...base, chatTitle: 'Home' }), '协调助手')
    assert.deepEqual(buildChatFocusCandidates({ ...base, chatTitle: 'Home' }), ['主聊天', 'Home Chat', 'Home', '协调助手'])
    assert.deepEqual(buildChatFocusCandidates(titled), ['接口性能排查', '协调助手'])

    const sideChatTree = `
      812 sortable 接口性能排查, 支线聊天：与此 bot 讨论另一个话题
      815 sortable Release Notes, Side chat: another topic
    `
    assert.deepEqual(findChatElementsInTree(sideChatTree, '接口性能排查'), [{ index: 812, via: 'tab' }])
    assert.deepEqual(findChatElementsInTree(sideChatTree, 'Release Notes'), [{ index: 815, via: 'tab' }])
  })

  test('pickWorkspaceIdForSession respects host isolation and refuses another host workspace with the same name', () => {
    const localRow = {
      id: 'identity:wt2:local:1', name: '甲区', project: '示例项目', projectId: 'repo-a',
      path: '/tmp/demo/alpha', branch: 'main', hostId: 'local'
    }
    const remoteRow = {
      id: 'identity:wt2:remote:1', name: '甲区', project: '示例项目', projectId: 'repo-a',
      path: '/tmp/demo/alpha', branch: 'main', hostId: 'runtime:env-1'
    }
    const session = {
      worktreeId: 'repo-a::/tmp/demo/alpha', workspace: '甲区', repo: '示例项目',
      host: 'studio-mac', hostId: 'runtime:env-1'
    }
    assert.equal(pickWorkspaceIdForSession(session, [localRow, remoteRow]), 'identity:wt2:remote:1')
    assert.equal(pickWorkspaceIdForSession(session, [localRow]), null)
    // Paired Bot home folder not in local workspace.list still opens by `folder:<id>`, unless owned by local.
    assert.equal(
      pickWorkspaceIdForSession({ ...session, worktreeId: 'folder:bot-remote' }, [localRow]),
      'folder:bot-remote'
    )
    assert.equal(
      pickWorkspaceIdForSession(
        { ...session, worktreeId: 'folder:bot-local' },
        [{ ...localRow, id: 'folder:bot-local', hostId: 'local' }]
      ),
      null
    )
  })

  test('aggregates paired environments off the local hot path, isolates offline timeouts, maps bot chat titles, and passes --environment on actions', async () => {
    const calls: string[][] = []
    let releaseHung!: () => void
    const hung = new Promise<void>((resolve) => { releaseHung = resolve })

    const runJson: OrcaJsonRunner = async (args) => {
      calls.push(args)
      const envIdx = args.indexOf('--environment')
      const env = envIdx >= 0 ? args[envIdx + 1] : undefined
      if (env === 'offline-host') {
        await hung
        return { ok: false, error: 'timed out' }
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            environments: [
              { id: 'env-ok', name: 'studio-mac' },
              { id: 'env-bad', name: 'offline-host' }
            ]
          }
        }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        if (env === 'studio-mac') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'r-bot-1', kind: 'chat', agent: 'codex', state: 'done',
                  worktreeId: 'folder:remote-bot', workspace: '远端助手', repo: 'Bots',
                  paneKey: 'rp1', title: '远端助手', lastAssistantMessage: '远端结论', updatedAt: 5000
                }
              ]
            }
          }
        }
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'l-1', kind: 'chat', agent: 'antigravity', state: 'done',
                worktreeId: 'wt-local', workspace: '本地工作区', repo: '示例项目',
                paneKey: 'lp1', title: '本地任务', lastAssistantMessage: '本地完成', updatedAt: 4000
              }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (env === 'studio-mac') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  repo: 'Bots', bot: '远端助手', botHome: true, workspaceKind: 'folder-workspace',
                  displayName: '远端助手', agents: [{ orcaSessionId: 'r-bot-1', paneKey: 'rp1', state: 'done' }]
                }
              ]
            }
          }
        }
        return { ok: true, result: { worktrees: [] } }
      }
      if (args[0] === 'bot' && args[1] === 'list') {
        if (env === 'studio-mac') {
          // Real Orca `bot list` omits `server` field; collectBotNamesForEnv must still pick it up.
          return { ok: true, result: { bots: [{ id: 'b1', name: '远端助手' }] } }
        }
        return { ok: true, result: { bots: [] } }
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { ok: true, result: { chats: [{ id: 'r-bot-1', title: '跨端联调讨论', home: false }] } }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return { ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: '远端全文内容' }] } }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { ok: true, result: { requestId: 'req-remote-1' } }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return { ok: true, result: { focused: false } }
      }
      return { ok: true, result: { messages: [], workers: [], runs: [] } }
    }

    const logs: string[] = []
    let notified = 0
    const openedWorkspaces: string[] = []
    const adapter = createOrcaCliAdapter({
      runJson,
      log: (m) => logs.push(m),
      hostPoll: { timeoutMs: 120, backoffBaseMs: 5000, maxBackoffMs: 20000 },
      focusBudgetMs: 800,
      tabFocusBudgetMs: 200,
      disableBackgroundRemotePoll: true,
      onRemoteUpdated: () => { notified += 1 },
      host: {
        async listWorkspaces() {
          return { workspaces: [], truncated: false }
        },
        async openWorkspace(workspaceId) {
          openedWorkspaces.push(workspaceId)
          return { opened: true }
        }
      }
    })

    try {
      // Local listSessions finishes quickly without waiting on offline-host.
      const t0 = Date.now()
      const localOnly = await adapter.listSessions()
      assert.ok(Date.now() - t0 < 500)
      assert.equal(localOnly.length, 1)
      assert.equal(localOnly[0].ownership, 'local')

      // Explicit remote refresh: studio-mac succeeds with real bot chat title; offline-host times out into backoff.
      const res = await adapter.refreshRemoteHosts!(false)
      assert.equal(res.changed, true)
      const cache = adapter.getCachedSessions!()
      assert.equal(cache.remotes['studio-mac']?.sessions.length, 1)
      const remoteSess = cache.remotes['studio-mac'].sessions[0]
      assert.equal(remoteSess.id, 'env:studio-mac/r-bot-1')
      assert.equal(remoteSess.host, 'studio-mac')
      assert.equal(remoteSess.hostId, 'runtime:env-ok')
      assert.equal(remoteSess.ownership, 'remote-unverified')
      assert.equal(remoteSess.chatTitle, '跨端联调讨论')
      assert.equal(cache.remotes['offline-host']?.consecutiveFailures, 1)
      assert.ok(cache.remotes['offline-host']?.retryAfter > Date.now())
      assert.ok(logs.some((l) => l.includes('remote environment poll failed')))

      // Remote readLatestReply and sendReply propagate `--environment studio-mac`.
      const detail = await adapter.readLatestReply('env:studio-mac/r-bot-1')
      assert.deepEqual(detail, { ok: true, text: '远端全文内容' })
      const sent = await adapter.sendReply(remoteSess, '继续检查')
      assert.equal(sent.ok, true)
      assert.ok(calls.some((c) => c[0] === 'agent' && c[1] === 'read' && c.includes('--environment') && c.includes('studio-mac')))
      assert.ok(calls.some((c) => c[0] === 'agent' && c[1] === 'send' && c.includes('--environment') && c.includes('studio-mac')))

      // Remote focusSession opens paired Bot folder in local window when remote is headless.
      const focused = await adapter.focusSession(remoteSess)
      assert.equal(focused.ok, true)
      assert.deepEqual(openedWorkspaces, ['folder:remote-bot'])
      assert.equal(notified, 0)
    } finally {
      releaseHung()
      adapter.dispose!()
    }
  })

  test('raceWithTimeout resolves TIMEOUT when work hangs and passes through errors', async () => {
    const timed = await raceWithTimeout(new Promise<string>(() => {}), 25)
    assert.equal(timed, TIMEOUT)
    await assert.rejects(
      () => raceWithTimeout(Promise.reject(new Error('boom')), 200),
      /boom/
    )
  })

  test('scopedSessionId and parseScopedSessionId round-trip environment names containing slashes', async () => {
    const scoped = scopedSessionId('s-slash-1', 'team/mac')
    assert.equal(scoped, 'env:team%2Fmac/s-slash-1')
    assert.deepEqual(parseScopedSessionId(scoped), { environment: 'team/mac', rawId: 's-slash-1' })
    assert.equal(bareSessionId(scoped), 's-slash-1')

    const calls: string[][] = []
    const adapter = createOrcaCliAdapter({
      disableBackgroundRemotePoll: true,
      runJson: async (args) => {
        calls.push(args)
        if (args[0] === 'agent' && args[1] === 'read') {
          return { ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: '斜杠环境回复' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { ok: true, result: { requestId: 'req-slash' } }
        }
        return { ok: true, result: {} }
      }
    })
    try {
      const detail = await adapter.readLatestReply(scoped)
      assert.deepEqual(detail, { ok: true, text: '斜杠环境回复' })
      const sent = await adapter.sendReply(
        {
          id: scoped,
          kind: 'chat',
          agent: 'codex',
          rawState: 'done',
          worktreeId: 'folder:ws',
          host: 'team/mac',
          ownership: 'remote-unverified',
          workspace: '斜杠工作区',
          repo: 'demo',
          paneKey: 'pk-1',
          title: '斜杠会话',
          lastAssistantMessage: '旧回复',
          updatedAt: Date.now()
        },
        '继续执行'
      )
      assert.equal(sent.ok, true)
      const readCall = calls.find((c) => c[0] === 'agent' && c[1] === 'read')
      const sendCall = calls.find((c) => c[0] === 'agent' && c[1] === 'send')
      assert.ok(readCall && readCall.includes('--environment') && readCall[readCall.indexOf('--environment') + 1] === 'team/mac')
      assert.ok(readCall && readCall.includes('orca_session_id:s-slash-1'))
      assert.ok(sendCall && sendCall.includes('--environment') && sendCall[sendCall.indexOf('--environment') + 1] === 'team/mac')
      assert.ok(sendCall && sendCall.includes('orca_session_id:s-slash-1'))
    } finally {
      adapter.dispose!()
    }
  })

  test('remote orchestration worker-list failure reuses prior valid snapshot and cold-start failure enters backoff without leaking workers', async () => {
    const now = Date.now()
    const mainId = 'a0000001-1111-4111-8111-000000000001'
    const workerId = 'a0000002-1111-4111-8111-000000000002'
    let failWorkerList = true
    const runJson: OrcaJsonRunner = async (args) => {
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-1', name: 'studio-mac' }] } }
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: mainId,
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:main',
                workspace: '远端主区',
                repo: 'demo',
                paneKey: 'pk-main',
                title: '远端主对话',
                lastAssistantMessage: '主结果',
                updatedAt: now
              },
              {
                orcaSessionId: workerId,
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:worker',
                workspace: '远端主区',
                repo: 'demo',
                paneKey: 'pk-worker',
                title: '远端派工子助手',
                lastAssistantMessage: '子工回报',
                updatedAt: now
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
                name: '远端主区',
                agents: [
                  { orcaSessionId: mainId, paneKey: 'pk-main', state: 'done' },
                  { orcaSessionId: workerId, paneKey: 'pk-worker', state: 'done' }
                ]
              }
            ]
          }
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      if (args[0] === 'orchestration' && args[1] === 'run-list') {
        return { ok: true, result: { runs: [{ id: 'run-r1', coordinator_handle: `orca_session_id:${mainId}` }] } }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        if (failWorkerList) return { ok: false, error: 'rpc timeout' }
        return {
          ok: true,
          result: {
            workers: [
              {
                dispatchId: 'ctx_r1',
                runId: 'run-r1',
                workerState: 'succeeded',
                dispatchStatus: 'completed',
                resource: { endpointIncarnation: `structured:${workerId}`, ownerDispatchId: 'ctx_r1' }
              }
            ]
          }
        }
      }
      if (args[0] === 'bot' && args[1] === 'list') return { ok: true, result: { bots: [] } }
      return { ok: true, result: {} }
    }

    const adapter = createOrcaCliAdapter({
      runJson,
      disableBackgroundRemotePoll: true,
      hostPoll: { timeoutMs: 200, backoffBaseMs: 5_000, maxBackoffMs: 20_000 }
    })
    try {
      // Cold start: worker-list fails -> must fail closed and enter backoff without leaking workerId!
      await adapter.refreshRemoteHosts!(false)
      const cold = adapter.getCachedSessions!().remotes['studio-mac']
      assert.equal(cold.sessions.length, 0)
      assert.equal(cold.consecutiveFailures, 1)
      assert.ok(cold.retryAfter > Date.now())

      // Recovery: worker-list succeeds -> workerId is recognized as supervised worker.
      failWorkerList = false
      await adapter.refreshRemoteHosts!(true)
      const warm = adapter.getCachedSessions!().remotes['studio-mac']
      assert.equal(warm.consecutiveFailures, 0)
      const warmWorker = warm.sessions.find((s) => s.id === `env:studio-mac/${workerId}`)
      assert.equal(warmWorker?.isSupervisedWorker, true)

      // Transient single failure: worker-list fails once -> reuses prior valid snapshot so workerId stays filtered!
      failWorkerList = true
      await adapter.refreshRemoteHosts!(true)
      const transient = adapter.getCachedSessions!().remotes['studio-mac']
      assert.equal(transient.consecutiveFailures, 0)
      const stillWorker = transient.sessions.find((s) => s.id === `env:studio-mac/${workerId}`)
      assert.equal(stillWorker?.isSupervisedWorker, true)
    } finally {
      adapter.dispose!()
    }
  })

  test('attachBotChatTitles caches untitled bot sessions and failed fetches within TTL without spamming bot chats', async () => {
    const now = Date.now()
    let includeExtraBot = false
    const botChatCalls: string[] = []
    const makeRunner = (failAll: boolean): OrcaJsonRunner => async (args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'b-titled',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:bot-a',
                workspace: 'BotA',
                repo: 'Bots',
                paneKey: 'pk-ba',
                title: 'BotA',
                lastAssistantMessage: 'A 回复',
                updatedAt: now
              },
              {
                orcaSessionId: 'b-untitled',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:bot-b',
                workspace: 'BotB',
                repo: 'Bots',
                paneKey: 'pk-bb',
                title: 'BotB',
                lastAssistantMessage: 'B 回复',
                updatedAt: now
              },
              ...(includeExtraBot
                ? [
                    {
                      orcaSessionId: 'b-new',
                      kind: 'chat',
                      agent: 'codex',
                      state: 'done',
                      worktreeId: 'folder:bot-c',
                      workspace: 'BotC',
                      repo: 'Bots',
                      paneKey: 'pk-bc',
                      title: 'BotC',
                      lastAssistantMessage: 'C 回复',
                      updatedAt: now
                    }
                  ]
                : [])
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          ok: true,
          result: {
            worktrees: [
              { name: 'BotA', botHome: true, agents: [{ orcaSessionId: 'b-titled', paneKey: 'pk-ba', state: 'done' }] },
              { name: 'BotB', botHome: true, agents: [{ orcaSessionId: 'b-untitled', paneKey: 'pk-bb', state: 'done' }] },
              ...(includeExtraBot
                ? [{ name: 'BotC', botHome: true, agents: [{ orcaSessionId: 'b-new', paneKey: 'pk-bc', state: 'done' }] }]
                : [])
            ]
          }
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
      if (args[0] === 'orchestration' && args[1] === 'run-list') return { ok: true, result: { runs: [] } }
      if (args[0] === 'bot' && args[1] === 'list') {
        return { ok: true, result: { bots: [{ name: 'BotA' }, { name: 'BotB' }] } }
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botName = args[args.indexOf('--bot') + 1]
        botChatCalls.push(botName)
        if (failAll) return { ok: false, error: 'bot chats failed' }
        if (botName === 'BotA') return { ok: true, result: { chats: [{ id: 'b-titled', title: '已知支线标题' }] } }
        if (botName === 'BotC') return { ok: true, result: { chats: [{ id: 'b-new', title: '新支线标题' }] } }
        return { ok: true, result: { chats: [] } }
      }
      return { ok: true, result: {} }
    }

    // 1. One bot session has no title -> consecutive refreshes must hit the 60s cache with ZERO extra `bot chats` calls.
    const a1 = createOrcaCliAdapter({
      runJson: makeRunner(false),
      disableBackgroundRemotePoll: true,
      hostPoll: { botTitleTtlMs: 60_000 }
    })
    try {
      const r1 = await a1.listSessions()
      assert.equal(r1.find((s) => s.id === 'b-titled')?.chatTitle, '已知支线标题')
      assert.equal(r1.find((s) => s.id === 'b-untitled')?.chatTitle, undefined)
      assert.deepEqual(botChatCalls, ['BotA', 'BotB'])

      await a1.listSessions()
      await a1.listSessions()
      await a1.listSessions()
      assert.equal(botChatCalls.length, 2, 'untitled bot session must stay cached within TTL')

      // A brand-new bot session appearing mid-TTL probes ONLY its bot once, then caches again.
      includeExtraBot = true
      const rNew = await a1.listSessions()
      assert.equal(rNew.find((s) => s.id === 'b-new')?.chatTitle, '新支线标题')
      assert.deepEqual(botChatCalls, ['BotA', 'BotB', 'BotC'])
      await a1.listSessions()
      assert.equal(botChatCalls.length, 3)
    } finally {
      a1.dispose!()
    }

    // 2. All `bot chats` queries fail -> still records attempt timestamp so subsequent polls within TTL do NOT spam.
    includeExtraBot = false
    botChatCalls.length = 0
    const a2 = createOrcaCliAdapter({
      runJson: makeRunner(true),
      disableBackgroundRemotePoll: true,
      hostPoll: { botTitleTtlMs: 60_000 }
    })
    try {
      await a2.listSessions()
      assert.deepEqual(botChatCalls, ['BotA', 'BotB'])
      await a2.listSessions()
      await a2.listSessions()
      assert.equal(botChatCalls.length, 2, 'failed bot chats fetch must still honor TTL')
    } finally {
      a2.dispose!()
    }
  })

  test('remote focusSession verifies workspace focus and peer titles before clicking tabs, and honors cancellation', async () => {
    const remoteSess: LiveSession = {
      id: 'env:studio-mac/r-chat-1',
      kind: 'chat',
      agent: 'codex',
      rawState: 'done',
      worktreeId: 'folder:remote-ws',
      host: 'studio-mac',
      hostId: 'runtime:env-1',
      ownership: 'remote-unverified',
      workspace: '远端项目',
      repo: 'demo',
      paneKey: 'pk-r1',
      title: '同名任务',
      lastAssistantMessage: '远端已完成',
      updatedAt: Date.now()
    }
    const peerSameWs: LiveSession = {
      ...remoteSess,
      id: 'env:studio-mac/r-chat-2',
      paneKey: 'pk-r2',
      title: '同名任务'
    }

    let focusedCtx: { workspaceId?: string; displayName?: string } | null = {
      workspaceId: 'folder:local-other',
      displayName: '本机其他区'
    }
    let clickCount = 0
    let snapCount = 0
    const runJson: OrcaJsonRunner = async (args) => {
      if (args[0] === 'computer' && args[1] === 'get-app-state') {
        snapCount += 1
        return {
          ok: true,
          result: { snapshot: { treeText: '12 sortable 同名任务 关闭选项卡 同名任务' } }
        }
      }
      if (args[0] === 'computer' && args[1] === 'click') {
        clickCount += 1
        return { ok: true, result: {} }
      }
      return { ok: true, result: {} }
    }

    const openedWorkspaces: string[] = []
    const adapter = createOrcaCliAdapter({
      runJson,
      disableBackgroundRemotePoll: true,
      host: {
        async listWorkspaces() {
          return {
            workspaces: [{ id: 'folder:remote-ws', name: '远端项目', hostId: 'runtime:env-1' }],
            truncated: false
          }
        },
        async openWorkspace(workspaceId) {
          openedWorkspaces.push(workspaceId)
          return { opened: true }
        },
        async readWorkspaceContext() {
          return focusedCtx
        }
      }
    })
    try {
      // A. Workspace focus NOT confirmed (still on local workspace) -> MUST NOT snap/click or claim focused!
      const unverified = await adapter.focusSession(remoteSess)
      assert.equal(unverified.ok, true)
      assert.ok(unverified.message?.includes('手动点击'), unverified.message)
      assert.equal(snapCount, 0)
      assert.equal(clickCount, 0)

      // B. Workspace focus confirmed, but same remote workspace has duplicate title -> refuses to click!
      focusedCtx = { workspaceId: 'folder:remote-ws', displayName: '远端项目' }
      const dup = await adapter.focusSession(remoteSess, { peerSessions: [remoteSess, peerSameWs] })
      assert.equal(dup.ok, true)
      assert.ok(dup.message?.includes('手动点击'), dup.message)
      assert.equal(clickCount, 0)

      // C. Workspace focus confirmed and title unique -> clicks tab and confirms success!
      const ok = await adapter.focusSession(remoteSess, { peerSessions: [remoteSess] })
      assert.equal(ok.ok, true)
      assert.ok(ok.message?.includes('已在本机 Orca 切到'), ok.message)
      assert.equal(clickCount, 1)

      // D. Cancelled before start -> does not open workspace or click!
      const openedBefore = openedWorkspaces.length
      const cancelled = await adapter.focusSession(remoteSess, { isCancelled: () => true })
      assert.equal(cancelled.ok, false)
      assert.equal(openedWorkspaces.length, openedBefore)
      assert.equal(clickCount, 1)
    } finally {
      adapter.dispose!()
    }
  })

  test('failed remote poll retains prior snapshot and slow background remote poll never blocks local listSessions', async () => {
    const now = Date.now()
    let remotePhase: 'ok' | 'fail' | 'hang' = 'ok'
    let releaseHungRemote!: () => void
    const hungRemote = new Promise<void>((resolve) => {
      releaseHungRemote = resolve
    })
    let notified = 0
    const runJson: OrcaJsonRunner = async (args) => {
      const envIdx = args.indexOf('--environment')
      const env = envIdx >= 0 ? args[envIdx + 1] : undefined
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-1', name: 'studio-mac' }] } }
      }
      if (env === 'studio-mac') {
        if (remotePhase === 'hang' && args[0] === 'agent' && args[1] === 'list') {
          await hungRemote
        }
        if (remotePhase === 'fail' && args[0] === 'agent' && args[1] === 'list') {
          return { ok: false, error: 'host unreachable' }
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'r-keep',
                  kind: 'chat',
                  agent: 'codex',
                  state: 'done',
                  worktreeId: 'folder:r',
                  workspace: '远端项目',
                  repo: 'demo',
                  paneKey: 'pk-r',
                  title: '远端持久会话',
                  lastAssistantMessage: '远端回复',
                  updatedAt: now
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
                orcaSessionId: 'l-fast',
                kind: 'chat',
                agent: 'codex',
                state: 'done',
                worktreeId: 'folder:l',
                workspace: '本机项目',
                repo: 'demo',
                paneKey: 'pk-l',
                title: '本机快速会话',
                lastAssistantMessage: '本机回复',
                updatedAt: now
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

    const adapter = createOrcaCliAdapter({
      runJson,
      hostPoll: { timeoutMs: 300, backoffBaseMs: 5_000, maxBackoffMs: 20_000 },
      onRemoteUpdated: () => {
        notified += 1
      }
    })
    try {
      // 1. Remote hangs -> local listSessions returns quickly without waiting on remote!
      remotePhase = 'hang'
      const t0 = Date.now()
      const localFast = await adapter.listSessions()
      assert.ok(Date.now() - t0 < 250, 'local listSessions must not wait on hung remote poll')
      assert.equal(localFast.some((s) => s.id === 'l-fast'), true)

      // Release hung remote -> background poll finishes and triggers onRemoteUpdated.
      remotePhase = 'ok'
      releaseHungRemote()
      await new Promise((r) => setTimeout(r, 80))
      assert.ok(notified >= 1)
      assert.deepEqual(
        adapter.getCachedSessions!().remotes['studio-mac'].sessions.map((s) => s.id),
        ['env:studio-mac/r-keep']
      )

      // 2. Subsequent remote failure retains the previously cached snapshot instead of clearing it!
      remotePhase = 'fail'
      await adapter.refreshRemoteHosts!(true)
      const retained = adapter.getCachedSessions!().remotes['studio-mac']
      assert.equal(retained.consecutiveFailures, 1)
      assert.deepEqual(
        retained.sessions.map((s) => s.id),
        ['env:studio-mac/r-keep']
      )
    } finally {
      releaseHungRemote()
      adapter.dispose!()
    }
  })
})
