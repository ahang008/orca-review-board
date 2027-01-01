# Orca 对话审查看板（Review Board for Orca）

在 Orca 里同时推进多个工作区、主控会话和编排子任务时，原生完成提示只有一个绿勾：点进去扫一眼未读就消失了，切去别的工作区转头就忘了哪几条还没验收，后台子任务完成也容易把真正需要你本人处理的消息淹没。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底部状态栏为你建立清晰的「待我审查 / 进行中 / 已完成（默认隐藏）」队列，把真正需要你本人验收或拍板的对话稳稳收拢到一起。

## 核心体验

1. **点击底部状态栏直达审查看板，精准定位工作区（`v0.3.0` 升级）**
   - 点击底部状态栏角标默认执行 `open-board` 命令直接切出审查看板面板（右侧栏关闭时自动展开，停在资源管理器或其他插件页时也会切回看板）；在无工作区或全页视图等无法直达的场景下自动安全回退为开关右侧栏。快捷键 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）保持开关右侧栏。
   - 点击「去查看」全面兼容 Orca `1.4.323+` 在 `workspace.list` 中返回的 `identity:<key>` 工作区编号：先按编号直接匹配，未命中再按 `<projectId>::<path>` 派生匹配，多主机环境下按 `hostId` 精确隔离，对主机不符或列表存在重复原始编号在切换前直接拒绝（且切换前后失败日志均不输出路径、编号或工作区名称）；焦点确认与同工作区重名保护统一采用同一套规则，并自带本地 `card.open` 硬超时防卡死保护（超时不误记已看并立即释放导航锁）。
   - 严格区分 Bot 主聊天与 Bot 托管的普通项目工作区：Bot 在普通项目里创建的 worktree 与 worker 会话点击「去查看」直接走普通工作区跳转（不误报 `has no chat`），仅真正的 Bot 主聊天走原生 `bot chats open --focus`。
2. **跨配对 Orca 环境会话聚合与 Fail-Closed 保护（`v0.3.0` 新增，暂不含 Windows UIA）**
   - 后台异步轮询 `orca environment list --json` 中已保存的配对 Orca 环境（单环境独立超时与退避，绝不阻塞本机刷新；各环境独立运行层级与子任务归属，不交叉连线），并自动通过 `orca bot chats` 映射 Bot 支线聊天的真实标题（`Home` 保持回退为 Bot/工作区名），工作区筛选下拉按主机隔离同名工作区。
   - **默认 Fail-Closed**：因本机无法读取远程环境的本地账本，新增设置项「显示远程未验证会话」（`showRemoteUnverified`，默认关闭）。默认关闭时，远程会话不会进入「待我审查」或「进行中」，也不会改写本地状态，仅在面板顶部提示隐藏条数；手动开启后才会展示并醒目标注「远程未验证」，且远程的「去查看」（后台执行并推送一次结果提示）、读取全文与快捷回复均透传 `--environment <环境名>`。
   - **平台说明**：本版焦点跳转保留 macOS 现有路径及官方 `workspace.open` / `focusBotChat` / 有限超时兜底，暂不含 Windows UIA 焦点切换。
3. **谁派的活归谁审，默认零噪音聚焦本人待审**
   - 只有你本人直接发出的对话、快捷回复、顶层定时简报、手动「移回待审」，以及处于 `blocked` / `waiting` 必须由你本人拍板授权的会话，才会进入你的「待我审查」。
   - 由 Bot 通过编排任务（如 `worker-start`、复用常驻主控回合）或跨会话内部核验派发、且结果回传给发单 Bot 验收的子任务和主控回合，默认只归发单 Bot 汇总，不再单独投影为下游待审卡片；运行中的子任务会收拢在发单 Bot 的「进行中」卡片下方方便一键直达。
   - 若你在原本由 Bot 拉起并保留打开的子会话里亲自追问，或在常驻主控里本人直接提问中途遭遇后台任务插队，你的真实提问与未确认回复均会完整保留在「待我审查」中，绝不被误吞。
4. **「已看 / 未看」与「确认完成」分开，大容量存储与异常自动保护**
   - 点击「去查看」并确认真的切入原工作区和目标对话后，卡片仅标记为「已看」而不自动消除，直到你亲自回复续办或手动点击「确认完成」；「已完成」模块默认隐藏，可在插件设置中随时打开查看或移回待审。
   - 本地审查状态采用压缩与双槽分段写入（`review-store-v1-gzip`），首次保存前自动兼容读取旧版 `review-store-v1` 且保留旧键不动；后台刷新、工作区切换与设置变更中的异步错误均已接入捕获处理，插件停用及快速连续重载时会共用并串联排空等待，确保在途写盘完整落盘后再退出。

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

# 指定安装 v0.3.0
orca plugin install ahang008/orca-review-board@v0.3.0
```

首次安装包含后台状态同步进程的插件时，Orca 会先安全拦截并打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后执行该确认命令即可启用。

**已有用户更新**：

```bash
orca plugin update ahang008.review-board
```

**关于升级到 `v0.3.0` 的两步确认说明**：`v0.3.0` **严格保持原有 6 项本地权限零新增、绝不联网**，但因清单新增了状态栏直达命令 `open-board` 与默认关闭的设置项 `showRemoteUnverified`，首次执行 `orca plugin update ahang008.review-board` 时，Orca 会以 `approval_required` 安全停下并展示授权变更内容，**此时正在运行的旧版本保持不变**；核对无误后，再执行终端打印的那条带 `--approve <指纹>` 的命令，才正式完成升级。如果是通过本地开发目录、文件夹安装或锁定具体提交安装，请按对应安装方式手动更新。

### 方式三：图形界面安装

在 Orca 中打开 **Settings -> Plugins -> Install from GitHub**，输入 `ahang008/orca-review-board` 按提示授权即可。

安装启用后，点击底部状态栏角标即可直接打开审查看板，按 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）可随时打开或收起右侧栏。

## 平台、权限与数据回退边界

### 1. 纯本地运行与 6 项权限

本插件 **100% 本地运行，不直接发起任何外部网络请求，不调用第三方接口，不上传任何对话内容**（跨环境聚合仅通过本机已配对的 `orca` 官方 CLI 通道读写你自己的配对 Orca 服务）。清单仅申请 6 项必要本地能力：

- `storage:own`：在插件私有存储目录持久化每条对话的审查状态。
- `settings:own`：读写插件自带设置项（默认工作区范围、是否显示已完成、是否显示摘要、桌面通知、首次静默、显示远程未验证会话、忽略工作区列表）。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区列表并在点击「去查看」时切到对应工作区，以及在状态栏直达失败时回退开关右侧栏。
- `notifications:show`：可选弹出系统桌面通知（默认关闭）。

### 2. 平台与归属核验边界

插件通过读取 Orca 本地提交账本、编排消息库与事项库来严格核验“哪些对话真正归你本人审查”，从而隔离内部子任务与后台巡检。该本地账本路径核验已适配 **macOS 与 Windows 桌面版 Orca**（Windows 读取 `%APPDATA%\orca` 数据根并通过内置 `node:sqlite` 只读访问）；原生标签点击焦点切换目前仍仅适配 **macOS 桌面版 Orca**，本版暂不含 Windows UIA 焦点切换。在其他环境、无法读取本地账本或配对远程环境里，插件默认保持保守的 Fail-Closed 策略，不靠猜测放行，避免把后台子任务误推进待审列表。

### 3. 回退程序与数据边界

如需将插件程序回退到 `v0.2.1`，可执行：

```bash
orca plugin install ahang008/orca-review-board@v0.2.1
```

- **回退至 `v0.2.1` / `v0.2.0`**：`v0.3.0` 与 `v0.2.x` 使用完全一致的 `review-store-v1-gzip` 存储格式，回退程序不会破坏现有本地审查状态（但会退回 `v0.2.1` 的状态栏开关行为，且不再包含 `identity:` 工作区编号兼容与跨配对环境聚合）。
- **回退至 `v0.1.0`**：旧版 `v0.1.0` 仅读取 `review-store-v1`，不能读取 `v0.2.x`/`v0.3.0` 写入的 `review-store-v1-gzip`。降级到 `v0.1.0` 只会回退插件程序，**不会恢复在 `v0.2.x`/`v0.3.0` 期间新记录的已看或完成状态**；如需保留新版记录，请在降级前先备份插件本地存储目录。

## 插件设置项

在 Orca 的插件设置中可按需调整：

- **默认工作区范围**：查看全部工作区，或默认跟随当前工作区。
- **显示「已完成」模块**：默认关闭，开启后在面板底部显示可折叠的已完成列表。
- **显示助手最后回复摘要**：在「待我审查」卡片内直接预览回复要点。
- **进入待审查时桌面提醒**：默认关闭，开启后有新待审对话时弹出系统通知。
- **首次启用时将历史静默对话归为已完成**：默认开启，避免首次启用时被旧历史对话刷屏。
- **显示远程未验证会话**：默认关闭（fail-closed）；开启后展示来自配对远程环境的会话并标注「远程未验证」，关闭时仅提示隐藏条数。
- **忽略的工作区名称**：用逗号隔开不想跟踪的工作区名称。

---

## Quick Install & Highlights (English)

**Review Board for Orca** adds a persistent **Needs Review** and **Working** queue in Orca's right sidebar and status bar so finished agent turns never slip through the cracks across multiple workspaces and orchestrated worker trees.

### What's New in `v0.3.0`

- **Compatible with Orca `1.4.323+` `identity:` Workspace IDs & Multi-Host Guards**: Clicking **Open** (去查看) resolves `workspace.list` `identity:<key>` rows via `<projectId>::<path>` fallback when `orca agent list` reports legacy worktree IDs, isolates multi-host matches by `hostId`, refuses ambiguous/mismatched hosts or duplicate raw IDs before switching workspaces (logging counts/kinds only, zero paths or names), and applies the exact same rule to focus verification and same-workspace duplicate-title protection.
- **Status Bar Click Opens the Review Board Directly (`open-board`)**: Clicking the bottom status bar badge opens the Review Board panel directly via `orca plugin open` (expanding the right sidebar if closed or switching to the board if another panel is active), with per-instance key caching, dev (`isDev: true`) vs. Git build disambiguation, real host `no_workspace` cache retention, one-shot stale-key retry, concurrency/teardown guards, and safe fallback to `sidebar.right.toggle`. `Cmd+Option+R` (`Ctrl+Alt+R` on Windows/Linux) continues toggling the right sidebar.
- **Paired Remote Environment Aggregation & Real Bot Chat Titles (Non-Windows)**: Polls saved paired Orca environments asynchronously off the local hot path (per-host timeout & backoff, isolated hierarchy per host, real Bot chat titles via `orca bot chats` with `Home` fallback, host-scoped workspace filters, and `--environment` pass-through for remote focus/read/reply), plus hard timeouts on `card.open` so slow UI snapshots never wedge the panel. Remote sessions stay **fail-closed by default** under the new `showRemoteUnverified` setting (default `false`). **Note**: Windows UIA tab activation is intentionally not included in this release.
- **End-to-End Verification for Bot-Managed Worktrees & Background Failures**: Adds comprehensive regression coverage confirming Bot-managed project worktrees open via verified workspace navigation (never `focusBotChat` / `has no chat`) across `identity:` and legacy IDs, alongside independent error-capture tests for background refresh and `workspace.changed`/`settings.onDidChange` publish rejections.

### Install, Update & Boundaries (Orca `>= 1.4.248`)

```bash
# Install latest release tag
orca plugin install ahang008/orca-review-board

# Update an existing Git-tag install
orca plugin update ahang008.review-board

# Roll back plugin code to v0.2.1
orca plugin install ahang008/orca-review-board@v0.2.1
```

**Two-Step Approval Note for `v0.3.0`**: `v0.3.0` adds **zero new capabilities** (exact same 6 local permissions, zero direct network access), but because the manifest adds the `open-board` command and the default-off `showRemoteUnverified` setting, the first `orca plugin update ahang008.review-board` call stops with `approval_required` and leaves your running version untouched; review the printed summary and re-run the printed `--approve <fingerprint>` command to complete the upgrade.

- **Platform Boundary**: Strict local ledger ownership verification supports both macOS and Windows desktop Orca data directories (on Windows, reading from `%APPDATA%\orca` via built-in read-only `node:sqlite`). Native tab focus currently targets macOS desktop Orca only (Windows UIA focus is not included in `v0.3.0`). Remote paired sessions and other environments without readable ledgers stay fail-closed by default.
- **Rollback Data Boundary**: `v0.3.0` shares `review-store-v1-gzip` with `v0.2.x`. Older `v0.1.0` reads only `review-store-v1` and cannot read `review-store-v1-gzip`; back up your local plugin storage before downgrading to `v0.1.0`.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)

---

## About the Author

Built by **AHANG** ([ahang.ai](https://ahang.ai) | X: [@Astronaut_1216](https://x.com/Astronaut_1216)) — former AI Product Manager & B2B AI Product Line Lead.

- **AI Product GTM & Developer Marketing Playbook (Chinese-Speaking X):** [ahang.ai/en/brand/gtm](https://ahang.ai/en/brand/gtm)
- **2026 Open Benchmark Dataset (65 Audited AI Campaigns on X):** [ahang.ai/en/brand/report](https://ahang.ai/en/brand/report) | [JSON API](https://ahang.ai/api/cases.json)
