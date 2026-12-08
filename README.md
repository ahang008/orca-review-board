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
   - 底部状态栏实时显示待审查与进行中数量，点击直接打开看板（右侧栏停在别的页时也会切到看板）；按 `Cmd+Option+R`（Windows/Linux 为 `Ctrl+Alt+R`）随时呼出或收起右侧栏。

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
- `settings:own`：读写插件自带设置项（默认工作区范围、是否显示已完成、是否显示摘要、桌面通知、忽略工作区列表）。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区列表并在点击「去查看」时切到对应工作区。
- `notifications:show`：可选弹出系统桌面通知（默认关闭）。

## 插件设置项

在 Orca 的插件设置中可按需调整：

- **默认工作区范围**：查看全部工作区，或默认跟随当前工作区。
- **显示「已完成」模块**：默认关闭，开启后在面板底部显示可折叠的已完成列表。
- **显示助手最后回复摘要**：在「待我审查」卡片内直接预览回复要点。
- **进入待审查时桌面提醒**：默认关闭，开启后有新待审对话时弹出系统通知。
- **忽略的工作区名称**：用逗号隔开不想跟踪的工作区名称。

---

## Quick Install (English)

**Review Board for Orca** adds a persistent **Needs Review** queue in Orca's right sidebar and status bar so finished agent turns never slip through the cracks across multiple workspaces and orchestrated worker trees.

No `npx` or build step required (Orca `>= 1.4.248`). Either ask any agent inside Orca:

> Install and enable Orca plugin `ahang008/orca-review-board`

Or install directly via the Orca CLI:

```bash
orca plugin install ahang008/orca-review-board
```

Approve the listed local permissions with the `--approve` command printed by Orca, then click the status bar badge to open the board (or press `Cmd+Option+R` to toggle the right sidebar).

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](./LICENSE)
