# Orca 对话审查看板（Review Board for Orca）

在 Orca 里同时跑 5 到 10 个 Agent 对话和编排子任务时，原生的完成状态只有一个绿勾：点进去看一眼未读就没了，或者刚切去别的工作区就忘了哪几个回复还没验收。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底栏为你增加一个持久化的「待我审查」中间态，把真正需要你本人拍板或验收的对话干净地收拢到一起。

## 为什么用起来顺手

1. **三态分离，点开看也不误消**
   - **进行中**：正在运行，或正在等待下游子任务收尾的对话。
   - **待我审查**：助手回复完成，或遇到权限/决策阻塞（标红置顶「需你拍板」）时自动进入。无论点进去看多少次、重启 Orca，只要你没回复也没手动点「确认完成」，卡片就会一直留在队列里。
   - **已完成**：手动点「确认完成」后归档，默认完全隐藏，保持右侧栏零噪音（可在插件设置中随时打开查看或移回待审）。
2. **听得懂 Orca 多层编排，谁派的活归谁审**
   - 自动解析 `orca_session_id:`、`bot:`、`run:`、`structworker_`、`dispatch:` 及 `agent launch` 委托关系。
   - 凡是 Bot 或主控派出去、完工后回传给上游的子会话，自动归由上游主控审查，不再把你的「待我审查」刷屏。
   - 凡是主控下面还有活跃子任务（支持跨多层多跳传播），主控会一直停在「进行中（等 N 个子任务）」，等全部子任务收口并吐出最终总结后，才一次性进入「待我审查」。
   - 如果你在某个常驻会话里亲自提了问，中途被其他 Agent 插队发消息，看板会严格保留你的直接提问，绝不误吞。
3. **一步直达，也能在侧栏直接看完、直接回**
   - 点击「去查看」直接跳进对应工作区的目标对话标签页或 Bot 主聊天窗。
   - 点击「看全文」在右侧栏直接展开 Markdown 完整回复；点击「回复」原地发出追问，状态立刻切回「进行中」。
   - 底部状态栏实时显示待审查与进行中数量，点击或按 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）随时呼出或收起。

## 安装方式（无需 npx，无需手动编译）

要求 Orca 版本 `>= 1.4.248`。不需要跑 `npx` 或 `npm install`，Orca 原生内置插件安装与即时编译：

### 方式一：直接在 Orca 里跟任意 Agent 说一句话（最省事）

打开任意 Orca 对话框，直接发送：

> 帮我安装并启用 Orca 插件 `ahang008/orca-review-board`

Agent 会调用 Orca 官方插件命令列出本插件申请的 6 项本地权限并请你确认，确认后即可自动安装启用。

### 方式二：终端一行命令安装

```bash
orca plugin install ahang008/orca-review-board
```

首次安装因为插件包含后台状态同步进程，Orca 会先安全拦截并打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后复制执行那条命令即可启用。后续升级只需运行：

```bash
orca plugin update ahang008.review-board
```

### 方式三：图形界面安装

在 Orca 中打开 **Settings -> Plugins -> Install from GitHub**，输入 `ahang008/orca-review-board` 按提示授权即可。

## 权限与隐私说明

本插件 **100% 本地运行，不发起任何外部网络请求，不调用第三方接口，不上传任何对话内容**。清单仅申请 6 项必要本地能力：

- `storage:own`：在插件私有存储目录持久化每条对话的审查状态。
- `settings:own`：读写插件自带设置项（默认工作区范围、是否显示已完成、是否显示摘要、桌面通知、忽略工作区列表、是否显示远程未验证会话）。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区列表并在点击「去查看」时切到对应工作区。
- `notifications:show`：可选弹出系统桌面通知（默认关闭）。

## 远程环境会话与归属模型

看板会同时读取本机以及已在 Orca 中保存的配对远程环境（`orca environment list`）中的对话：

- **来源标记（fail-closed）**：本机会话标记为「本地」；来自配对远程环境的会话标记为 `remote-unverified`，其来源与归属无法在本机核验。**默认隐藏**：不进入「待我审查」或「进行中」，也不会创建或推进审查状态，只在面板顶部提示隐藏了多少条。可在插件设置中显式开启 **显示远程未验证会话**，开启后这些卡片会带有「远程未验证」标记，由你自行判断是否回复或确认完成。
- **慢主机/离线主机隔离**：远程环境在后台按主机分别轮询，单主机有独立超时、失败退避和上次成功缓存；一台离线或卡住的远程主机不会阻塞本机刷新、「确认完成」「回复」「去查看」等操作。
- **跨主机隔离**：工作区筛选键包含主机名，不同主机上的同名工作区不会混淆；打开工作区时会校验会话所属主机，不会误开另一台主机上的同名工作区。
- **面板推送上限**：Orca 会丢弃超过 256 KiB 的 `board.changed` 推送；看板在超限时会自动裁剪回复摘要或卡片，并附带「已裁剪」提示，而不是静默丢失更新。

## 插件设置项

在 Orca 的插件设置中可按需调整：

- **默认工作区范围**：查看全部工作区，或默认跟随当前工作区。
- **显示「已完成」模块**：默认关闭，开启后在面板底部显示可折叠的已完成列表。
- **显示助手最后回复摘要**：在「待我审查」卡片内直接预览回复要点。
- **进入待审查时桌面提醒**：默认关闭，开启后有新待审对话时弹出系统通知。
- **首次启用时将历史静默对话归为已完成**：默认开启，避免首次打开被历史对话刷屏。
- **显示远程未验证会话**：默认关闭（fail-closed）；开启后才展示来自配对远程环境、无法在本机核验归属的会话，并在卡片上标注「远程未验证」。
- **忽略的工作区名称**：用逗号隔开不想跟踪的工作区名称。

## Windows 快速跳转与降级路径

在 Windows 上点击「去查看」时，插件会优先用系统自带的 UI Automation 程序集（`UIAutomationClient` / `UIAutomationTypes`）在临时 `.ps1` 脚本中按可访问的控件类型与名称查找并激活对话标签/侧栏项：

- 不使用 `-EncodedCommand`，不在运行时编译 C#（无额外 `Add-Type` 代码），不依赖 Orca 内部的 CSS 类名；最小化窗口通过 UIA 自带的 `WindowPattern` 恢复。
- 若 UIA 未找到元素或失败，会回退到公开的 `orca computer get-app-state` / `orca computer click` 路径；若 UIA 超时或两条路径都失败，则优雅返回提示（如已打开工作区但需手动点击标签），不会卡住看板其他操作。
- 其他平台直接走公开的 `orca computer` 路径；临时脚本在进程退出或插件停用时清理。

---

## Quick Install (English)

**Review Board for Orca** adds a persistent **Needs Review** queue in Orca's right sidebar and status bar so finished agent turns never slip through the cracks across multiple workspaces and orchestrated worker trees.

No `npx` or build step required (Orca `>= 1.4.248`). Either ask any agent inside Orca:

> Install and enable Orca plugin `ahang008/orca-review-board`

Or install directly via the Orca CLI:

```bash
orca plugin install ahang008/orca-review-board
```

Approve the listed local permissions with the `--approve` command printed by Orca, then press `Cmd+Option+R` (or click the status bar badge) to toggle the board.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
