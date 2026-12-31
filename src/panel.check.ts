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
  coordinator_deliverables: {
    requests: {
      'board.get': () => makeSnapshot({
        cards: [{
          id: 'writing', kind: 'chat', agent: 'codex', rawState: 'working', bucket: 'review',
          needsDecision: false, activeChildCount: 1, waitingForChildren: false,
          worktreeId: 'writing', workspace: '内容写作', repo: '内容写作', paneKey: 'writing',
          title: '内容写作主控', replyPreview: '长文已按原稿重排，保留了开头的个人经历。',
          updatedAt: now, reviewSinceAt: now, completedAt: null,
          viewed: false, viewedAt: null, reviewVersion: 'writing-v1'
        }],
        workspaces: [{ name: '内容写作', repo: '内容写作', reviewCount: 1, workingCount: 0 }],
        focusedWorkspace: '内容写作', counts: { review: 1, working: 0, done: 0 }
      })
    }
  },
  multi_project_review: {
    requests: {
      'board.get': () => makeSnapshot({
        cards: [{
          viewed: false, viewedAt: null, reviewVersion: 'founder-v1',
          id: 'founder', kind: 'chat', agent: 'codex', rawState: 'done', bucket: 'review',
          needsDecision: false, activeChildCount: 0, waitingForChildren: false,
          worktreeId: 'home', workspace: '协调工作区', repo: 'Bots', paneKey: 'founder',
          title: 'coordinator-bot', replyPreview: '已整理本周安排，请确认明天的优先顺序。',
          updatedAt: now, reviewSinceAt: now, completedAt: null
        }, {
          id: 'food', kind: 'chat', agent: 'codex', rawState: 'working', bucket: 'review',
          needsDecision: false, activeChildCount: 1, waitingForChildren: false,
          worktreeId: 'fx', workspace: '甲项', repo: '甲项', paneKey: 'food',
          title: '甲项主控台', replyPreview: '接口试验已完成，建议先保留按次查询。',
          updatedAt: now, reviewSinceAt: now, completedAt: null,
          viewed: false, viewedAt: null, reviewVersion: 'food-v1'
        }, {
          id: 'video', kind: 'chat', agent: 'codex', rawState: 'done', bucket: 'review',
          needsDecision: false, activeChildCount: 0, waitingForChildren: false,
          worktreeId: 'video', workspace: '视频封面制作', repo: '视频', paneKey: 'video',
          title: '横竖封面制作', replyPreview: '封面已交付，请核对标题和构图。',
          updatedAt: now, reviewSinceAt: now, completedAt: null,
          viewed: true, viewedAt: now, reviewVersion: 'video-v1'
        }],
        workspaces: [
          { name: '协调工作区', repo: 'Bots', reviewCount: 1, workingCount: 0 },
          { name: '甲项', repo: '甲项', reviewCount: 1, workingCount: 0 },
          { name: '视频封面制作', repo: '视频', reviewCount: 1, workingCount: 0 }
        ],
        focusedWorkspace: '协调工作区', counts: { review: 3, working: 0, done: 0 }
      })
    }
  },
  review_queue: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          cards: [
            {
              id: 's-1', viewed: false, viewedAt: null, reviewVersion: 'decision',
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
              id: 's-unread', kind: 'chat', agent: 'codex', rawState: 'done', bucket: 'review',
              viewed: false, viewedAt: null, reviewVersion: 'doc-v1', needsDecision: false,
              activeChildCount: 0, waitingForChildren: false, worktreeId: 'wt-2', workspace: '后端接口服务',
              repo: 'acme-platform', paneKey: 'p-doc', title: '接口文档核对', replyPreview: '示例和返回字段已核对。',
              updatedAt: now, reviewSinceAt: now, completedAt: null
            },
            {
              id: 's-2', viewed: true, viewedAt: now, reviewVersion: 'auth-v1',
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
              replyPreview: '已完成会话刷新与权限中间件拆分，42 项集成测试均符合预期，可以开始代码审查。',
              updatedAt: now - 12 * 60 * 1000,
              reviewSinceAt: now - 12 * 60 * 1000,
              completedAt: null
            },
            {
              id: 's-3', viewed: false, viewedAt: null,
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
              id: 's-4', viewed: false, viewedAt: null,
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
          counts: { review: 3, working: 1, done: 1 }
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
              id: 's-4', viewed: false, viewedAt: null,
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
  },
  remote_unverified: {
    requests: {
      'board.get': () =>
        makeSnapshot({
          settings: {
            workspaceScope: 'all',
            showCompleted: false,
            showLastReply: true,
            notifyOnReviewReady: false,
            showRemoteUnverified: true,
            hiddenWorkspaces: []
          },
          cards: [
            {
              id: 'env:studio-mac/r-1',
              viewed: false,
              viewedAt: null,
              reviewVersion: 'remote-v1',
              kind: 'chat',
              agent: 'codex',
              rawState: 'done',
              bucket: 'review',
              needsDecision: false,
              activeChildCount: 0,
              waitingForChildren: false,
              worktreeId: 'folder:bot-demo',
              workspace: '远端工作区',
              repo: 'Bots',
              paneKey: 'p-r1',
              title: '跨端联调讨论',
              host: 'studio-mac',
              ownership: 'remote-unverified',
              chatTitle: '跨端联调讨论',
              replyPreview: '远端环境已整理完最新结果，请核对。',
              updatedAt: now,
              reviewSinceAt: now,
              completedAt: null
            }
          ],
          workspaces: [
            { name: '远端工作区', repo: 'Bots', host: 'studio-mac', reviewCount: 1, workingCount: 0 }
          ],
          counts: { review: 1, working: 0, done: 0 }
        })
    }
  }
})
