// Matches agent-list workspace ids to `workspace.list` rows. Pure functions, no side effects.
// The host lists a worktree as `identity:<key>` once it has one, while `orca agent list`
// names the same worktree `<projectId>::<path>`.

export type WorkspaceRow = {
  id: string
  name: string
  project?: string | null
  projectId?: string | null
  path?: string
  branch: string | null
  hostId?: string | null
}

export type WorkspaceRef = { worktreeId?: string; workspace?: string; repo?: string; hostId?: string }

/** `identity:` stays: it is the key itself, not a kind prefix. */
export function normalizeWorkspaceId(id: string): string {
  return id.trim().replace(/^(?:folder|worktree):/, '')
}

function matchesDirectly(row: WorkspaceRow, id: string): boolean {
  return normalizeWorkspaceId(row.id) === id
}

function matchesByPath(row: WorkspaceRow, id: string): boolean {
  return Boolean(row.projectId && row.path) && `${row.projectId}::${row.path}`.trim() === id
}

export function workspaceMatchesId(row: WorkspaceRow, id?: string | null): boolean {
  const wanted = normalizeWorkspaceId(id ?? '')
  return Boolean(wanted) && (matchesDirectly(row, wanted) || matchesByPath(row, wanted))
}

/** Every row the reference may mean; the caller must refuse anything but exactly one. */
export function findSessionWorkspaces(rows: WorkspaceRow[], truncated: boolean, ref: WorkspaceRef): WorkspaceRow[] {
  if (!ref.worktreeId) {
    if (truncated || !ref.repo || !ref.workspace) return []
    return rows.filter((row) => row.name === ref.workspace && row.project === ref.repo)
  }
  const id = normalizeWorkspaceId(ref.worktreeId)
  if (!id) return []
  const direct = rows.filter((row) => matchesDirectly(row, id))
  const hits = direct.length ? direct : rows.filter((row) => matchesByPath(row, id))
  // A row without a host is no evidence for any particular host.
  return hits.length > 1 && ref.hostId ? hits.filter((row) => row.hostId === ref.hostId) : hits
}
