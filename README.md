# Orca 对话审查看板（Review Board for Orca）

在 Orca 里同时推进多个工作区、主控会话和编排子任务时，原生完成提示只有一个绿勾：点进去扫一眼未读就消失了，切去别的工作区转头就忘了哪几条还没验收，后台子任务完成也容易把真正需要你本人处理的消息淹没。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底部状态栏为你建立清晰的「待我审查 / 进行中 / 已完成（默认隐藏）」队列，把真正需要你本人验收或拍板的对话稳稳收拢到一起。

## 核心体验

1. **同一任务续办自动退出待审**
   - **总控自动修订与多跳续办**：总控在同一事项上发起新一轮修订或续办时，只挂起该对应事项的旧交付；如果该主控当前没有其他待审事项，卡片会自动离开「待我审查」并切回「进行中」，不再需要你先手动点「确认完成」。若同一主控下还有其他独立待审交付，卡片继续留在「待我审查」，等你确认当前待审项后，仍在执行的修订会自动回到「进行中」。
   - **本人直接续发或快捷回复**：你在同一主控对话直接发送新消息或通过看板快捷回复时，会移除该会话中严格早于发送时间的旧待审交付，仅保留同时或更晚到达的并行交付；若无剩余待审则立刻进入「进行中」。
   - 单纯点开查看、空草稿、发送失败、定时巡检或无关后台回执都不会误清待审。
2. **「进行中」子助手逐项直达，主控空闲可随时对话**
   - 正在运行的主控卡片下会逐条列出每个活跃子助手的名称、状态（进行中 / 待启动 / 需你拍板）、所用助手与跨工作区来源（同名子助手自动附短编号区分），每条都有独立的「去查看」按钮，点一下直接跳进对应子助手会话。
   - 跳转前会重新核对子助手归属与目标工作区，避免误跳或点进已结束的旧行；当主控本身空闲而子助手仍在执行时，卡片会显示「可对话」标记与「和主控说话」快捷回复入口，随时可以继续和主控沟通。
3. **新回传与独立待审不丢**
   - 续办或修订完成后，新的正式回传或交付会以「未看」状态重新回到「待我审查」。
   - 同一主控下的并行交付、其他独立待审、标红置顶的「需你拍板」阻塞项，以及你手动「移回待审」的记录都会完整保留，互不干扰；同一会话里多项待修订任务同时推进时各自独立收口，短暂漏读也不会让已确认的旧版复活或吞掉新一轮结果。
4. **「已看 / 未看」与「确认完成」分开，待审保持主控单卡聚焦**
   - 点击「去查看」并确认真的切入原工作区和目标对话后，卡片仅标记为「已看」而不自动消除，直到你回复续办或手动点击「确认完成」；「已完成」模块默认隐藏，可在插件设置中随时打开查看或移回待审。
   - 「待我审查」保持每个负责主控一张简洁卡片，不堆叠下级明细；卡片摘要仅在预览层过滤内部流程日志与本机目录前缀，点击「看全文」优先展示未经预览裁剪的交付正文或对话最新回复（普通超长回复会截断至 4000 字并提示点「去查看」回原对话阅读；极少数历史记录无完整正文时仅展示已保存摘要）。
5. **大容量本地存储与刷新失败自动恢复**
   - 本地审查状态改用压缩与双槽分段写入（`review-store-v1-gzip`），首次保存前自动兼容读取旧版 `review-store-v1` 且保留旧键不动，避免历史会话增长触及 256 KiB 单值存储限制；超大面板快照推送自动降级为短通知拉取。
   - 后台刷新、工作区切换与设置变更中的异步错误均已接入捕获处理：同步或写入失败时会记录日志并保留上一次成功视图，后续轮询或手动刷新会重试恢复；若再次读取时错误仍未恢复，面板顶部会显示错误提示。

## 安装与更新（无需 npx，无需手动编译）

要求 Orca 版本 `>= 1.4.248`。不需要运行 `npx` 或 `npm install`，直接通过 Orca 原生插件机制安装与即时编译：

### 方式一：直接在 Orca 里跟任意 Agent 说一句话（最省事）

打开任意 Orca 对话框，直接发送：

> 帮我安装并启用 Orca 插件 `ahang008/orca-review-board`

Agent 会调用 Orca 官方插件命令列出本插件申请的 6 项本地权限并请你确认，确认后即可自动安装启用。

### 方式二：终端一行命令安装或更新

```bash
# 安装最新正式版本标签
orca plugin install ahang008/orca-review-board

# 指定安装 v0.2.0
orca plugin install ahang008/orca-review-board@v0.2.0
```

首次安装包含后台状态同步进程的插件时，Orca 会先安全拦截并打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后执行该确认命令即可启用。

**已有用户更新**：

```bash
orca plugin update ahang008.review-board
```

`v0.2.0` 与 `v0.1.0` 保持完全相同的 6 项本地权限、执行级别、命令、快捷键与面板声明。通过 Git 版本标签从 `ahang008/orca-review-board` 安装的用户运行上述更新命令可在既有授权下直接升级；如果是通过本地开发目录、文件夹安装或锁定具体提交安装，请按对应安装方式手动更新。

### 方式三：图形界面安装

在 Orca 中打开 **Settings -> Plugins -> Install from GitHub**，输入 `ahang008/orca-review-board` 按提示授权即可。

安装启用后，点击底部状态栏角标或按 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）即可打开或收起审查看板。

## 平台、权限与数据回退边界

### 1. 纯本地运行与 6 项权限

本插件 **100% 本地运行，不发起任何外部网络请求，不调用第三方接口，不上传任何对话内容**。清单仅申请 6 项必要本地能力：

- `storage:own`：在插件私有存储目录持久化每条对话的审查状态。
- `settings:own`：读写插件自带设置项（默认工作区范围、是否显示已完成、是否显示摘要、桌面通知、忽略工作区列表）。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区列表并在点击「去查看」时切到对应工作区。
- `notifications:show`：可选弹出系统桌面通知（默认关闭）。

### 2. 平台与归属核验边界

插件通过读取 Orca 本地提交账本、编排消息库与事项库来严格核验“哪些对话真正归你本人审查”，从而隔离内部子任务与后台巡检。该本地账本路径核验当前适配 **macOS 桌面版 Orca**；在无法读取本地账本的环境里，插件会保持保守的待核实策略，不靠猜测放行，避免把后台子任务误推进待审列表。

### 3. 回退程序与数据边界

如需将插件程序回退到 `v0.1.0`，可执行：

```bash
orca plugin install ahang008/orca-review-board@v0.1.0
```

**注意区分程序回退与数据恢复**：`v0.2.0` 将新的审查记录写入 `review-store-v1-gzip`（保留升级前的 `review-store-v1` 不改写），而旧版 `v0.1.0` 仅读取 `review-store-v1`，不能读取 `review-store-v1-gzip`。因此，降级到 `v0.1.0` 只会回退插件程序，**不会恢复在 `v0.2.0` 期间新记录的已看或完成状态**（升级前留在 `review-store-v1` 中的旧状态不受影响）。如需保留新版记录，请在降级前先备份插件本地存储目录，或等待后续前向修复版本升级。

## 插件设置项

在 Orca 的插件设置中可按需调整：

- **默认工作区范围**：查看全部工作区，或默认跟随当前工作区。
- **显示「已完成」模块**：默认关闭，开启后在面板底部显示可折叠的已完成列表。
- **显示助手最后回复摘要**：在「待我审查」卡片内直接预览回复要点。
- **进入待审查时桌面提醒**：默认关闭，开启后有新待审对话时弹出系统通知。
- **首次启用时将历史静默对话归为已完成**：默认开启，避免首次启用时被旧历史对话刷屏。
- **忽略的工作区名称**：用逗号隔开不想跟踪的工作区名称。

---

## Quick Install & Highlights (English)

**Review Board for Orca** adds a persistent **Needs Review** and **Working** queue in Orca's right sidebar and status bar so finished agent turns never slip through the cracks across multiple workspaces and orchestrated worker trees.

### What's New in `v0.2.0`

- **Same-Task Follow-Ups Retire Old Reviews Automatically**: Coordinator revisions and multi-hop follow-ups suspend only the matching item's prior delivery (leaving the card in Needs Review if other pending deliveries remain, then returning to Working once those are signed). Direct human follow-ups or board quick replies retire earlier pending deliveries in the same session while keeping concurrent or newer deliveries intact. Passive views, empty drafts, failed sends, and background pings never clear your queue.
- **Direct Per-Child Jump in Working View**: Working coordinator cards list every active sub-agent with its status, agent type, workspace tag, and its own **Open** button (re-verifying membership and workspace before jumping). When the coordinator is idle while sub-agents run, you can chat with the coordinator directly from the card.
- **New Replies & Independent Reviews Never Dropped**: New deliveries return unread to Needs Review while parallel items, unrelated reviews, explicit decision blockers, and manual reopens stay intact. Concurrent revisions on the same session close independently in either order.
- **Viewed vs. Completed & Recoverable Storage**: Opening a conversation verifies focus and marks it **Viewed** without auto-completing. State uses compressed double-buffered chunks (`review-store-v1-gzip`, migrating legacy `review-store-v1` on first save); background refresh errors are caught and logged while preserving the last good snapshot for later polling or manual refresh recovery.

### Install, Update & Boundaries (Orca `>= 1.4.248`)

```bash
# Install latest release tag
orca plugin install ahang008/orca-review-board

# Update an existing Git-tag install (same 6 local permissions as v0.1.0)
orca plugin update ahang008.review-board

# Roll back plugin code to v0.1.0 (program rollback only)
orca plugin install ahang008/orca-review-board@v0.1.0
```

Approve the listed 6 local permissions with the `--approve` command printed by Orca, then press `Cmd+Option+R` (`Ctrl+Alt+R` on Windows/Linux) or click the status bar badge.

- **Platform Boundary**: Strict local ledger ownership verification currently targets macOS desktop Orca data directories; environments without readable ledgers stay conservative rather than guessing.
- **Rollback Data Boundary**: `v0.1.0` reads only `review-store-v1` and cannot read `review-store-v1-gzip` written by `v0.2.0`. Downgrading restores plugin code only and does not restore review states recorded under `v0.2.0`.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
