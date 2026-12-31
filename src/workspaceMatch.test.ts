import { assert, describe, test } from 'orca/testing'
import {
  findSessionWorkspaces,
  normalizeWorkspaceId,
  workspaceMatchesId,
  type WorkspaceRow
} from './workspaceMatch'

const IDENTITY_A = 'identity:wt2:local:00000000-0000-4000-8000-00000000000a'
const IDENTITY_B = 'identity:wt2:local:00000000-0000-4000-8000-00000000000b'

function row(over: Partial<WorkspaceRow> = {}): WorkspaceRow {
  return {
    id: IDENTITY_A,
    name: '甲区',
    project: '示例项目',
    projectId: 'repo-a',
    path: '/tmp/demo/alpha',
    branch: 'main',
    hostId: 'local',
    ...over
  }
}

const ids = (rows: WorkspaceRow[]) => rows.map((r) => r.id)

describe('normalizeWorkspaceId', () => {
  test('trims whitespace and strips only folder: and worktree: prefixes', () => {
    assert.equal(normalizeWorkspaceId('  repo-a::/tmp/demo/alpha \n'), 'repo-a::/tmp/demo/alpha')
    assert.equal(normalizeWorkspaceId('folder:box-1'), 'box-1')
    assert.equal(normalizeWorkspaceId(' worktree:repo-a::/tmp/demo/alpha '), 'repo-a::/tmp/demo/alpha')
    assert.equal(normalizeWorkspaceId(IDENTITY_A), IDENTITY_A)
    assert.equal(normalizeWorkspaceId('repo-a::/tmp/folder:x/worktree:y'), 'repo-a::/tmp/folder:x/worktree:y')
  })
})

describe('workspaceMatchesId', () => {
  test('an identity row matches its own id and the projectId::path id, with or without a worktree: prefix', () => {
    assert.equal(workspaceMatchesId(row(), IDENTITY_A), true)
    assert.equal(workspaceMatchesId(row(), ` ${IDENTITY_A} `), true)
    assert.equal(workspaceMatchesId(row(), 'repo-a::/tmp/demo/alpha'), true)
    assert.equal(workspaceMatchesId(row(), 'worktree:repo-a::/tmp/demo/alpha'), true)
    assert.equal(workspaceMatchesId(row(), IDENTITY_B), false)
  })

  test('rows without an identity keep matching legacy, folder: and worktree: ids on either side', () => {
    const legacy = row({ id: 'repo-a::/tmp/demo/alpha' })
    assert.equal(workspaceMatchesId(legacy, 'repo-a::/tmp/demo/alpha'), true)
    assert.equal(workspaceMatchesId(legacy, 'worktree:repo-a::/tmp/demo/alpha'), true)
    const folder = row({ id: 'folder:box-1', projectId: null })
    assert.equal(workspaceMatchesId(folder, 'box-1'), true)
    assert.equal(workspaceMatchesId(folder, 'folder:box-1'), true)
    assert.equal(workspaceMatchesId(folder, 'folder:box-2'), false)
    assert.equal(workspaceMatchesId(row({ id: 'worktree:wt-1' }), 'wt-1'), true)
  })

  test('an empty id never matches, not even a row whose own fields are empty', () => {
    for (const id of [undefined, null, '', '   ']) {
      assert.equal(workspaceMatchesId(row(), id), false)
      assert.equal(workspaceMatchesId(row({ id: '', projectId: '', path: '' }), id), false)
    }
  })

  test('a row missing projectId or path never matches a derived id', () => {
    for (const projectId of [undefined, null, '']) {
      const partial = row({ projectId })
      for (const id of ['undefined::/tmp/demo/alpha', 'null::/tmp/demo/alpha', '::/tmp/demo/alpha', 'repo-a::/tmp/demo/alpha']) {
        assert.equal(workspaceMatchesId(partial, id), false, `${projectId} ${id}`)
      }
      assert.equal(workspaceMatchesId(partial, IDENTITY_A), true)
    }
    for (const path of [undefined, '']) {
      const partial = row({ path })
      for (const id of ['repo-a::undefined', 'repo-a::null', 'repo-a::', 'repo-a']) {
        assert.equal(workspaceMatchesId(partial, id), false, `${path} ${id}`)
      }
      assert.equal(workspaceMatchesId(partial, IDENTITY_A), true)
    }
    const bare: WorkspaceRow = { id: IDENTITY_A, name: '甲区', branch: null }
    assert.equal(workspaceMatchesId(bare, 'undefined::undefined'), false)
    assert.equal(workspaceMatchesId(bare, IDENTITY_A), true)
  })

  test('paths with spaces, Chinese characters and "::" are compared whole', () => {
    for (const path of ['/tmp/demo space/alpha one', '/tmp/示例 目录/甲区', '/tmp/demo::nested/alpha::two']) {
      assert.equal(workspaceMatchesId(row({ path }), `repo-a::${path}`), true, path)
      assert.equal(workspaceMatchesId(row({ path }), `repo-a::${path}/child`), false, path)
      assert.equal(workspaceMatchesId(row({ path }), `repo-b::${path}`), false, path)
    }
    assert.equal(workspaceMatchesId(row({ path: '/tmp/demo::nested' }), 'repo-a::/tmp/demo'), false)
    assert.equal(workspaceMatchesId(row({ path: '/tmp/demo' }), 'repo-a::/tmp/demo::nested'), false)
  })
})

describe('findSessionWorkspaces', () => {
  test('a legacy session id finds only the identity row with the same repo and path', () => {
    const rows = [
      row({ id: IDENTITY_B, path: '/tmp/demo/beta' }),
      row({ id: 'identity:wt2:local:other-repo', projectId: 'repo-b' }),
      row()
    ]
    const found = findSessionWorkspaces(rows, false, { worktreeId: 'repo-a::/tmp/demo/alpha' })
    assert.equal(found.length, 1)
    assert.equal(found[0], rows[2])
    assert.deepEqual(findSessionWorkspaces(rows, false, { worktreeId: 'repo-a::/tmp/demo/gamma' }), [])
    assert.deepEqual(findSessionWorkspaces(rows, false, { worktreeId: 'repo-c::/tmp/demo/alpha' }), [])
  })

  test('direct ids win over derived ids regardless of row order', () => {
    const direct = row({ id: 'repo-a::/tmp/demo/alpha', path: '/tmp/demo/moved' })
    const derived = row()
    for (const rows of [
      [direct, derived],
      [derived, direct]
    ]) {
      assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: 'repo-a::/tmp/demo/alpha' })), [direct.id])
    }
  })

  test('folder: and worktree: prefixes and identity session ids still resolve', () => {
    const rows = [
      row(),
      row({ id: 'folder:box-1', projectId: null, path: '/tmp/box' }),
      row({ id: 'repo-b::/tmp/legacy', projectId: undefined, path: undefined })
    ]
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: 'box-1' })), ['folder:box-1'])
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: 'folder:box-1' })), ['folder:box-1'])
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: 'worktree:repo-b::/tmp/legacy' })), ['repo-b::/tmp/legacy'])
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: 'worktree:repo-a::/tmp/demo/alpha' })), [IDENTITY_A])
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { worktreeId: IDENTITY_A })), [IDENTITY_A])
  })

  test('an unknown id never falls back to a matching workspace and repo name', () => {
    const ref = { worktreeId: 'repo-a::/tmp/demo/gone', workspace: '甲区', repo: '示例项目' }
    assert.deepEqual(findSessionWorkspaces([row()], false, ref), [])
    assert.deepEqual(findSessionWorkspaces([row({ projectId: undefined, path: undefined })], false, ref), [])
  })

  test('several hosts with the same id are separated by hostId for direct and derived hits', () => {
    const pairs = [
      { worktreeId: 'repo-a::/tmp/demo/alpha', a: row({ hostId: 'local' }), b: row({ id: IDENTITY_B, hostId: 'ssh-1' }) },
      {
        worktreeId: 'repo-a::/tmp/demo/alpha',
        a: row({ id: 'repo-a::/tmp/demo/alpha', hostId: 'local' }),
        b: row({ id: 'repo-a::/tmp/demo/alpha', hostId: 'ssh-1' })
      }
    ]
    for (const { worktreeId, a, b } of pairs) {
      const local = findSessionWorkspaces([a, b], false, { worktreeId, hostId: 'local' })
      assert.equal(local.length, 1)
      assert.equal(local[0], a)
      const remote = findSessionWorkspaces([a, b], false, { worktreeId, hostId: 'ssh-1' })
      assert.equal(remote.length, 1)
      assert.equal(remote[0], b)
      // Without a host on the session both rows come back, so the caller refuses.
      assert.equal(findSessionWorkspaces([a, b], false, { worktreeId }).length, 2)
    }
  })

  test('hosts that cannot be told apart never collapse to one row', () => {
    const worktreeId = 'repo-a::/tmp/demo/alpha'
    const sameHost = [row(), row({ id: IDENTITY_B })]
    assert.equal(findSessionWorkspaces(sameHost, false, { worktreeId, hostId: 'local' }).length, 2)
    for (const hostId of [null, undefined, '']) {
      const unknown = row({ id: IDENTITY_B, hostId })
      // A row without a host is not evidence for the requested host.
      assert.notEqual(findSessionWorkspaces([row({ hostId: 'ssh-1' }), unknown], false, { worktreeId, hostId: 'local' }).length, 1)
      assert.notEqual(findSessionWorkspaces([unknown, { ...unknown }], false, { worktreeId, hostId: 'local' }).length, 1)
      const exact = findSessionWorkspaces([unknown, row()], false, { worktreeId, hostId: 'local' })
      assert.deepEqual(ids(exact), [IDENTITY_A])
    }
  })

  test('a truncated listing still accepts an id hit and stays empty without one', () => {
    const legacy = row({ id: 'repo-b::/tmp/demo/beta', projectId: 'repo-b', path: '/tmp/demo/beta' })
    const rows = [row(), legacy]
    const named = { workspace: '甲区', repo: '示例项目' }
    assert.deepEqual(ids(findSessionWorkspaces(rows, true, { ...named, worktreeId: legacy.id })), [legacy.id])
    assert.deepEqual(ids(findSessionWorkspaces(rows, true, { ...named, worktreeId: 'repo-a::/tmp/demo/alpha' })), [IDENTITY_A])
    assert.deepEqual(findSessionWorkspaces(rows, true, { ...named, worktreeId: 'repo-a::/tmp/demo/gone' }), [])
  })

  test('without a worktreeId, only an untruncated listing with both repo and workspace matches by name', () => {
    const rows = [row(), row({ id: IDENTITY_B, project: '其他项目' })]
    const ref = { workspace: '甲区', repo: '示例项目' }
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, ref)), [IDENTITY_A])
    assert.deepEqual(ids(findSessionWorkspaces(rows, false, { ...ref, worktreeId: '' })), [IDENTITY_A])
    assert.deepEqual(findSessionWorkspaces(rows, true, ref), [])
    assert.deepEqual(findSessionWorkspaces(rows, false, { workspace: '甲区' }), [])
    assert.deepEqual(findSessionWorkspaces(rows, false, { repo: '示例项目' }), [])
    assert.deepEqual(findSessionWorkspaces([row({ project: null })], false, { workspace: '甲区', repo: '' }), [])
    assert.equal(findSessionWorkspaces([row(), row({ id: IDENTITY_B })], false, ref).length, 2)
  })

  test('inputs are left unchanged', () => {
    const rows = [row({ id: IDENTITY_B, hostId: 'ssh-1' }), row()]
    const ref = { worktreeId: 'worktree:repo-a::/tmp/demo/alpha', hostId: 'local' }
    const before = JSON.stringify([rows, ref])
    findSessionWorkspaces(rows, false, ref)
    assert.equal(JSON.stringify([rows, ref]), before)
  })
})
