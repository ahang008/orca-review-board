# Orca 对话审查看板（Review Board for Orca）

在 Orca 里同时推进多个工作区、主控会话和编排子任务时，原生完成提示只有一个绿勾：点进去扫一眼未读就消失了，切去别的工作区转头就忘了哪几条还没验收，后台子任务完成也容易把真正需要你本人处理的消息淹没。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底部状态栏为你建立清晰的「待我审查 / 进行中 / 已完成（默认隐藏）」队列，把真正需要你本人验收或拍板的对话稳稳收拢到一起。

## 核心体验

1. **谁派的活归谁审，默认零噪音聚焦本人待审（`v0.2.1` 强化）**
   - 只有你本人直接发出的对话、快捷回复、顶层定时简报、手动「移回待审」，以及处于 `blocked` / `waiting` 必须由你本人拍板授权的会话，才会进入你的「待我审查」。
   - 由 Bot 通过编排任务（如 `worker-start`、复用常驻主控回合）或跨会话内部核验派发、且结果回传给发单 Bot 验收的子任务和主控回合，默认只归发单 Bot 汇总，不再单独投影为下游待审卡片；运行中的子任务会收拢在发单 Bot 的「进行中」卡片下方方便一键直达。
   - 若你在原本由 Bot 拉起并保留打开的子会话里亲自追问，或在常驻主控里本人直接提问中途遭遇后台任务插队，你的真实提问与未确认回复均会完整保留在「待我审查」中，绝不被误吞。
   - 升级到 `v0.2.1` 后，此前因 Bot 派发交付投影滞留在本地存储中的非本人待审卡片会在首次刷新时自动清出，同时完整保留你本人的未审回复、已看记录、阻塞置顶与手动移回待审状态。
2. **「进行中」子助手逐项直达，主控空闲可随时对话**
   - 正在运行的主控或 Bot 卡片下会逐条列出每个活跃子助手的名称、状态（进行中 / 待启动 / 需你拍板）、所用助手与跨工作区来源（同名子助手自动附短编号区分），每条都有独立的「去查看」按钮，点一下直接跳进对应子助手会话。
   - 跳转前会重新核对子助手归属与目标工作区，区分普通托管项目工作区与 Bot 主聊天，避免误跳或点进已结束的旧行；当主控本身空闲而子助手仍在执行时，卡片会显示「可对话」标记与「和主控说话」快捷回复入口。
3. **「已看 / 未看」与「确认完成」分开，续办自动退出待审**
   - 点击「去查看」并确认真的切入原工作区和目标对话后，卡片仅标记为「已看」而不自动消除，直到你亲自回复续办或手动点击「确认完成」；「已完成」模块默认隐藏，可在插件设置中随时打开查看或移回待审。
   - 你在同一对话直接发送新消息或通过看板快捷回复时，卡片立即切回「进行中」，新回复到达后重新以「未看」回到「待我审查」；单纯点开查看、空草稿、发送失败或无关后台日志都不会误清待审。
   - 卡片摘要仅在预览层过滤内部流程日志与本机目录前缀，点击「看全文」优先展示未经预览裁剪的正文（超长普通回复会截断至 4000 字并提示点「去查看」回原对话阅读）。
4. **大容量本地存储与停用/刷新失败自动保护**
   - 本地审查状态采用压缩与双槽分段写入（`review-store-v1-gzip`），首次保存前自动兼容读取旧版 `review-store-v1` 且保留旧键不动，避免历史会话增长触及 256 KiB 单值存储限制；超大面板快照推送自动降级为短通知拉取。
   - 后台刷新、工作区切换与设置变更中的异步错误均已接入捕获处理：同步或写入失败时会记录日志并保留上一次成功视图，后续轮询或手动刷新会重试恢复；插件停用及快速连续重载时会共用并串联排空等待，确保在途写盘完整落盘后再退出。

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

# 指定安装 v0.2.1
orca plugin install ahang008/orca-review-board@v0.2.1
```

首次安装包含后台状态同步进程的插件时，Orca 会先安全拦截并打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后执行该确认命令即可启用。

**已有用户更新**：

```bash
orca plugin update ahang008.review-board
```

`v0.2.1` 与 `v0.2.0`、`v0.1.0` 保持完全相同的 6 项本地权限、执行级别、命令、快捷键、面板与设置项声明，不会触发重新授权。通过 Git 版本标签从 `ahang008/orca-review-board` 安装的用户运行上述更新命令可在既有授权下直接升级；如果是通过本地开发目录、文件夹安装或锁定具体提交安装，请按对应安装方式手动更新。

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

如需将插件程序回退到 `v0.2.0`，可执行：

```bash
orca plugin install ahang008/orca-review-board@v0.2.0
```

- **回退至 `v0.2.0`**：`v0.2.1` 与 `v0.2.0` 使用同一套 `review-store-v1-gzip` 存储格式，且 `v0.2.1` 升级清理时保留了历史已签收记录（`approvedDeliverables`）；回退到 `v0.2.0` 后会恢复 `v0.2.0` 默认将 Bot 派发交付投影到待审的行为。
- **回退至 `v0.1.0`**：旧版 `v0.1.0` 仅读取 `review-store-v1`，不能读取 `v0.2.x` 写入的 `review-store-v1-gzip`。降级到 `v0.1.0` 只会回退插件程序，**不会恢复在 `v0.2.x` 期间新记录的已看或完成状态**；如需保留新版记录，请在降级前先备份插件本地存储目录。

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

### What's New in `v0.2.1`

- **Strict "Whoever Dispatched It Reviews It" by Default**: Bot-dispatched workers (including multi-worker item runs, retained `--keep-open` workers, reused persistent coordinator `--terminal` turns, and cross-session Bot internal check/question handoffs) are no longer projected into your personal **Needs Review** queue by default. Active workers roll up cleanly under their issuing Bot's **Working** card instead of creating separate top-level cards.
- **Automatic Cleanup of Stale Delegated Cards on Upgrade**: Upgrading from `v0.2.0` automatically retires previously persisted `bot_item_lead` / `bot_handoff` overlay entries back to their underlying conversation state while strictly preserving direct human reviews, viewed timestamps, `preservedReview` (mixed-interleave protection), human follow-ups in retained chats, pinned `blocked`/`waiting` decision cards, manual reopens, and top-level scheduled briefings.
- **Accurate Bot Home vs. Managed Project Routing**: Only verified Bot home workspaces are treated as Bot chats when opening cards or attributing Bot handles, preventing managed project workspaces from misrouting to `bot chats open`.
- **Concurrent Deactivation & Rapid-Reload Hardening**: Concurrent `deactivate()` calls share the same drain promise and consecutive reloads chain onto `priorStop` so in-flight chunked storage writes finish cleanly before a later instance commits state.

### Install, Update & Boundaries (Orca `>= 1.4.248`)

```bash
# Install latest release tag
orca plugin install ahang008/orca-review-board

# Update an existing Git-tag install (identical 6 local permissions & manifest contributions, no re-approval)
orca plugin update ahang008.review-board

# Roll back plugin code to v0.2.0
orca plugin install ahang008/orca-review-board@v0.2.0
```

Approve the listed 6 local permissions with the `--approve` command printed by Orca, then press `Cmd+Option+R` (`Ctrl+Alt+R` on Windows/Linux) or click the status bar badge.

- **Platform Boundary**: Strict local ledger ownership verification currently targets macOS desktop Orca data directories; environments without readable ledgers stay conservative rather than guessing.
- **Rollback Data Boundary**: `v0.2.1` shares `review-store-v1-gzip` with `v0.2.0` (preserving prior delivery approval history). Older `v0.1.0` reads only `review-store-v1` and cannot read `review-store-v1-gzip`; back up your local plugin storage before downgrading to `v0.1.0`.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
