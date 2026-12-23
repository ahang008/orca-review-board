// Render check scenarios for `orca plugin check` and `orca plugin shot`.
import { defineCheck } from 'orca/testing'
import type { BoardSnapshot } from './protocol'

const now = Date.UTC(2026, 11, 5, 1, 10, 0)

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    cards: [],
    workspaces: [
      { name: '后端接口服务', repo: 'acme-platform', reviewCount: 2, workingCount: 1 },
      { name: '前端改版', repo: 'web-client', reviewCount: 1, workingCount: 0 }
    ],
    focusedWorkspace: '后端接口服务',
    settings: {
      workspaceScope: 'all',
      showCompleted: false,
      showLastReply: true,
      notifyOnReviewReady: false,
      showRemoteUnverified: false,
      hiddenWorkspaces: []
    },
    counts: { review: 0, working: 0, done: 0 },
    refreshedAt: now,
    error: null,
    ...overrides
  }
}

export default defineCheck({
  empty: {
    requests: {
      'board.get': () => makeSnapshot()
    }
  },
  review_queue: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 's-1',
              kind: 'chat',
              agent: 'antigravity',
              rawState: 'waiting',
              bucket: 'review',
              needsDecision: true,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-1',
              workspace: '前端改版',
              repo: 'web-client',
              paneKey: 'p-1',
              title: '首页导航与交互方案确认',
              replyPreview: '已整理好两版首屏导航文案和按钮层级，请确认采用方案一还是方案二后再推送上线。',
              updatedAt: now - 3 * 60 * 1000,
              reviewSinceAt: now - 3 * 60 * 1000,
              completedAt: null
            },
            {
              id: 's-2',
              kind: 'chat',
              agent: 'antigravity',
              rawState: 'done',
              bucket: 'review',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-2',
              title: '登录鉴权中间件重构',
              replyPreview: '已完成会话刷新与权限中间件拆分，42 项集成测试全部通过，可以开始代码审查。',
              updatedAt: now - 12 * 60 * 1000,
              reviewSinceAt: now - 12 * 60 * 1000,
              completedAt: null
            },
            {
              id: 's-3',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'working',
              needsDecision: false,
              activeChildCount: 2,
              waitingForChildren: true,
              worktreeId: 'wt-2',
              workspace: '后端接口服务',
              repo: 'acme-platform',
              paneKey: 'p-3',
              title: '多路并发压测与日志排查',
              replyPreview: '',
              updatedAt: now - 45 * 1000,
              reviewSinceAt: null,
              completedAt: null
            },
            {
              id: 's-4',
              kind: 'chat',
              agent: 'claude',
              rawState: 'done',
              bucket: 'done',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-3',
              workspace: '运维脚本',
              repo: 'infra-ops',
              paneKey: 'p-4',
              title: '容器镜像构建提速排查',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000
            }
          ],
          counts: { review: 2, working: 1, done: 1 }
        })
    }
  },
  with_completed_enabled: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          settings: {
            workspaceScope: 'all',
            showCompleted: true,
            showLastReply: true,
            notifyOnReviewReady: false,
            showRemoteUnverified: false,
            hiddenWorkspaces: []
          },
          cards: [
            {
              id: 's-4',
              kind: 'chat',
              agent: 'claude',
              rawState: 'done',
              bucket: 'done',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'wt-3',
              workspace: '运维脚本',
              repo: 'infra-ops',
              paneKey: 'p-4',
              title: '容器镜像构建提速排查',
              replyPreview: '构建耗时已从 8 分钟降到 90 秒。',
              updatedAt: now - 2 * 60 * 60 * 1000,
              reviewSinceAt: null,
              completedAt: now - 60 * 60 * 1000
            }
          ],
          counts: { review: 0, working: 0, done: 1 }
        })
    }
  }
})
