# Sidecar View 功能演进分析报告：基于 Antigravity 开放插件 API

> **评估基准**：Sidecar View (`v1.5.2`，Commit `72add9e`) · 评估维度覆盖 Antigravity 官方开放的 5 大插件能力面：**Sidecar SDK**、**ConversationService HTTP+JSON API**、**Lifecycle Hooks (`hooks.json`)**、**MCP Server / MCP Apps (`SEP-1865`)** 与 **Skills / Rules / Agents**。

---

## 1. 现状盘点：已使用 vs 未充分挖掘的 Antigravity 开放 API

Sidecar View 目前是一个体验很成熟的「离线文档工作台 + 文件管理器 + 只读轨迹查看器」，但在插件架构上仅使用了 **Sidecar SDK + 1 个 Skill + 1 条 Rule**，Antigravity 平台开放的另外几大核心能力面几乎尚未启用。

```mermaid
flowchart LR
    Host["Antigravity Host Platform"]
    Host --> SDK["Sidecar SDK (preload.js / index.mjs)"]
    Host --> ConvAPI["ConversationService (HTTP+JSON)"]
    Host --> Hooks["Lifecycle Hooks (hooks.json)"]
    Host --> MCP["MCP Server + MCP Apps (SEP-1865)"]
    Host --> Custom["Skills / Rules / Agents"]

    SDK --> Done1["✅ 已用: workspace监听 / sendMessage / toggleAuxPane"]
    SDK --> Gap1["🔶 未用: startConversation / toggleConversation / 多视图"]
    ConvAPI --> Gap2["🆕 未用: 会话列表 / 状态 / 置顶星标标签 / 派生新会话"]
    Hooks --> Gap3["🆕 未用: PostToolUse 毫秒级推送 / PreToolUse 写冲突护栏 / Stop 变更汇总"]
    MCP --> Gap4["🔥 未用: updateModelContext 原生输入框引用胶囊 / 对话内联卡片 / Agent 主动驱动面板"]
    Custom --> Gap5["🔶 部分已用: 可扩展内置文档审校 Subagent"]
```

### API 能力覆盖矩阵

| 开放能力面 | 具体 API / 机制 | Sidecar View 现状 | 可解锁的高价值能力 |
| :--- | :--- | :--- | :--- |
| **Sidecar SDK** | `window.sidecar.agent.startConversation` | 未接入 | 针对单个文件/批注/代码评审一键派生独立新会话，不污染主对话上下文 |
| **Sidecar SDK** | `window.sidecar.ui.toggleConversation` | 未接入 | 在侧边栏内浏览并一键切换历史/派生会话 |
| **Sidecar SDK** | `sidecar.json` 的 `file_extensions` / 多 `views[]` | 仅绑定 7 种文档后缀 | 补充 `.mp4`/图片后缀关联；提供独立轻量视图 |
| **ConversationService** | `ListConversations` / `GetConversation` / `UpdateConversation` / `CreateConversation` / `DeleteConversation` | 未接入 | 项目级会话浏览器、实时运行状态（`RUNNING`/`IDLE`）、置顶/星标/打标签/归档、历史会话产物回溯 |
| **Lifecycle Hooks** | `SessionStart` / `PreToolUse` / `PostToolUse` / `PreInvocation` / `PostInvocation` / `Stop` | 未接入 | Agent 改文件毫秒级通知刷新、未保存文档防覆写护栏、每轮产出 Diff 摘要 |
| **MCP Apps (SEP-1865)** | `app.updateModelContext()` | 未接入 | **突破 Sidecar iframe 限制**：原生向用户下一条消息挂载 `text` / `resource_link` 引用胶囊（pill） |
| **MCP Apps (SEP-1865)** | `INLINE` / `aux_pane` / `global` 入口 + `tools/call` | 未接入 | Agent 调用工具主动打开并定位预览指定文档、在对话流中内联渲染交互式审阅卡片、全屏文件工作台 |
| **Plugin Agents** | `agents/<name>.md` | 未接入 | 内置只读/专用文档审校与排版子代理，与侧边栏一键联动 |

> [!IMPORTANT]
> **关键发现（解决“把文件添加到输入框引用”的根本方案）**：
> 此前我们验证了 Sidecar iframe 无法通过 `window.sidecar.ui.addArtifactComment` 或拖拽把项目文件注入 Antigravity 输入框的 `@引用` 区。但 Antigravity 的 **MCP Apps (`mcp-app-development`) 原生开放了 `app.updateModelContext()`**——它可以把 `text` 与 `resource_link` 作为**待发上下文胶囊（pill）直接挂载到用户下一条消息上**，并由 MCP Server 提供对应的资源读取能力。这是 Antigravity 平台官方支持的、唯一真正实现“侧边栏选文件 → 挂载到输入框下一条消息胶囊”的合规路径。

---

## 2. 可扩展功能蓝图（按优先级分层）

### P0：高价值、低改造成本（基于现有 Sidecar 架构即可快速落地）

#### 1. 基于当前文档/目录一键派生专题新对话（`startConversation` + `ConversationService.CreateConversation`）
- **痛点**：在开发主对话中，用户常想顺手让 AI 审阅某份单独的文档（如合同 `.docx`、财务表 `.xlsx` 或某段代码），直接发给当前对话会污染主会话上下文。
- **实现方式**：
  - 在文件树右键菜单、预览区顶栏与「待发批注篮」增加 **「在新对话中讨论」**；
  - 后端调用 `ConversationService/CreateConversation`（传入当前 `projectId`、`title`、`tags: ["sidecar-view"]`、可选模型层级 `flash`/`pro` 及初始 `prompt`），创建后前端调用 `window.sidecar.ui.toggleConversation(newConvId)` 一键跳转。
- **工程成本**：低（半天，后端 1 个代理路由 + 前端按钮/弹窗）。

#### 2. 项目级「会话 & 历史产物」管理器（`ConversationService` + `toggleConversation`）
- **痛点**：目前「对话轨迹」和顶部产出标签栏只能看**当前单个会话**；跨会话查找之前生成过的 Word/PPT/PDF 或回看历史轨迹必须反复切窗口。
- **实现方式**：
  - 在顶部导航或轨迹视图左侧增加**项目会话切换器**（调用 `ListConversations({ projectId })`）：
    - 展示当前项目全部会话的标题/摘要、实时运行状态徽章（`RUN_STATE_RUNNING` 呼吸灯 / `IDLE` / `CANCELLING`）、更新时间；
    - 支持一键**置顶（`pinned`）、星标（`starred`）、改名（`title`）、打标签（`tags`）、归档（`archived`）**（`UpdateConversation`）；
    - 点击会话的「跳转」调用 `toggleConversation(id)` 切过去；点击「仅查看轨迹/产物」可在不切对话的情况下浏览该历史会话的只读轨迹与产出文档。
- **工程成本**：中低（1–1.5 天，纯新增后端代理 + 轻量列表面板）。

#### 3. Hook 驱动的毫秒级事件联动与防覆写护栏（`hooks.json`）
- **痛点**：
  1. 目前产出文档靠 3.5 秒轮询 `transcript.jsonl`，文件刷新靠 2 秒轮询 `stat`，响应偏慢；
  2. 当用户在 Sidecar View 原位编辑 `.docx`/`.xlsx`/`.md` 尚未保存时，若 Agent 同步改写同一文件，容易触发保存冲突。
- **实现方式**：在插件根目录增加 `hooks.json`（配合轻量 Node 脚本）：
  - **`PostToolUse`（匹配 `write_file|edit_file|mcp_.*apply_edits`）**：提取刚被 Agent 写入/修改的文件路径，通知本地 Sidecar 后端，通过 SSE **毫秒级推送**前端自动打开或刷新对应文档，并在文件树中高亮「本轮 AI 已修改」标记；
  - **`PreToolUse`（写文件工具）**：检查 Sidecar 后端记录的当前“前端未保存脏文件列表”，若命中同一路径，通过 Hook 返回预警提示 Agent 暂停或先确认，彻底避免用户手动编辑成果被覆盖；
  - **`Stop`**：回合结束时汇总本轮所有被修改/新建的文件清单，在工作台呈现「本轮变更回溯卡片」（一键对比 Diff / 预览）。
- **工程成本**：中（1 天，需注意 Hook 超时控制与 Sidecar 未运行时的静默降级）。

---

### P1：架构跃升（引入配套 MCP Server / MCP App，打通“双向驱动”与“原生输入框引用胶囊”）

> 一个 Antigravity 插件可以同时包含 `sidecars/` 与 `mcp_config.json`，共享同一个本地逻辑层与 `${PLUGIN_DATA}` 目录。

#### 4. 原生「输入框引用胶囊」文件选择器（MCP App `updateModelContext`）
- **痛点**：当前点击「引用」只能复制到剪贴板或放进侧边栏自有暂存篮，无法直接出现在 Antigravity 输入框的上下文胶囊里。
- **实现方式**：
  - 随插件附带一个纯 JS 零依赖的本地 MCP Server（`mcp_config.json`），暴露一个轻量级 **MCP App 文件引用视图**（支持 `aux_pane` 和 `INLINE`）；
  - 用户勾选项目文件或目录后，调用 **`app.updateModelContext({ content: [{ type: 'resource_link', uri: 'workspace://...', name: '...' }] })`**；
  - Antigravity 宿主会在用户下一条消息上自动显示**原生上下文胶囊（pill）**，并在用户发送消息时由 MCP Server 按安全边界直接向模型提供文件内容。
- **工程成本**：中高（2–3 天，需打包单文件 HTML 供 `ui://` 资源返回，且遵守无 `localStorage` 持久化至服务端原则）。

#### 5. Agent 主动驱动侧边栏预览与交互审阅（MCP Tools + `aux_pane` / `INLINE`）
- **痛点**：目前 Agent 只能在回复里输出一个 `sidecar://` 胶囊让用户手动点开，无法在完成报告/图表生成后主动帮用户打开预览或跳转到指定页码/章节。
- **实现方式**：
  - 暴露供模型调用的 MCP 工具，例如：
    - `sidecar_open_preview(path, { page?, line?, section? })`：直接打开或刷新侧边栏预览指定文件并滚动到指定页/行（利用 MCP App 重复调用同一 `aux_pane` 工具自动刷新面板的特性）；
    - `sidecar_get_staged_comments()`：允许用户直接对 AI 说*“按我侧边栏暂存的批注改一下”*，Agent 主动拉取暂存篮内容与图片标注坐标，无需用户手动点发送；
    - `sidecar_preview_card(path)`：在对话流中直接内联（`INLINE`）渲染一张交互式数据表/PDF 摘要/图片对比卡片（最高 800px 自适应高度）。
- **工程成本**：中（2 天，复用现有 `lib/` 与预览器核心）。

#### 6. 左侧导航栏「全屏文档工作台」入口（MCP App `global` Entrypoint）
- **痛点**：目前 Sidecar View 只能停靠在右侧窄辅栏（`AUX_PANE`），看宽幅 Excel 财务表、复杂 PPT、多栏 PDF 或大型代码 Diff 时空间受限。
- **实现方式**：
  - 利用 MCP App 的 `com.google.antigravity/ui.entrypoints: [{ type: "global", title: "Sidecar View" }]` 声明全局全屏视图入口（注意按规范隐藏依赖单会话的 `sendMessage` / `updateModelContext` 按钮）；
  - 让用户可在右侧辅栏与全屏大屏工作台之间自由切换。
- **工程成本**：中（1.5 天，需适配宽屏布局与多标签分屏）。

---

### P2：纯工作台生产力增强（结合现有本地后端即可落地，不依赖新宿主 API）

#### 7. 工作区全文内容搜索（Ripgrep / 纯 JS 流式检索）与 Git 状态徽标
- **现状**：文件树目前仅支持按**文件名/路径**模糊搜索，且只做了 `.gitignore` 灰显，尚未展示 Git 修改状态（`M` 修改 / `U` 未跟踪 / `A` 新增）及行内 Diff 预览。
- **扩展方向**：
  - 在 `lib/workspace.mjs` 增加 `git status --porcelain`（带短缓存 + 防大仓卡顿超时）并在文件树行尾显示 `M` / `U` / `D` 彩色角标，支持点击一键查看「Git Diff 视图」；
  - 增加侧边栏「全文搜索」Tab，支持正则/大小写/文件类型过滤，点击命中行直接打开预览并高亮定位到对应行号。

#### 8. 补全 `sidecar.json` 文件关联与多格式预览增强
- **现状**：[sidecar.json](../sidecars/view/sidecar.json) 的 `file_extensions` 仅列出 `.docx/.xlsx/.xls/.csv/.pptx/.pdf/.md`，遗漏了已支持的 `.mp4`、`.png/.jpg/.jpeg/.webp/.svg`。
- **扩展方向**：
  - 补全音视频与图片扩展名声明；
  - 结合 `text-viewer.js` 增加 **JSON / YAML 树形结构化浏览**、**Mermaid 离线渲染**（引入纯 JS 离线包）、**CSV/Excel 数据透视与快速图表**。

#### 9. 插件内嵌专用子代理（`agents/`）
- **实现方式**：在插件目录新增 `agents/doc-reviewer.md`（只读文档审校/数据核验专家），配合预览区顶栏「一键审校当前文档」按钮，直接通过 `startConversation` 或消息指令唤起专业审查流程。

---

## 3. 优先级与投入产出评估

| 优先级 | 功能模块 | 依赖的 Antigravity API | 开发周期 | 架构风险 | 用户价值 |
| :---: | :--- | :--- | :---: | :---: | :---: |
| **P0** | 一键派生专题新对话 | `ConversationService/CreateConversation` + `toggleConversation` | 0.5 天 | 极低 | ⭐⭐⭐⭐⭐ |
| **P0** | 文件树 Git 状态徽标（`M`/`U`）+ Diff 预览 | 现有本地后端 | 0.5–1 天 | 极低 | ⭐⭐⭐⭐⭐ |
| **P0** | Hooks 毫秒级变更推送 + 脏数据防覆写护栏 | `hooks.json` (`PreToolUse`/`PostToolUse`/`Stop`) | 1 天 | 低 | ⭐⭐⭐⭐☆ |
| **P0** | 项目级会话浏览器（状态/置顶/星标/历史产物） | `ConversationService` (`List`/`Get`/`Update`) + `toggleConversation` | 1–1.5 天 | 低 | ⭐⭐⭐⭐☆ |
| **P1** | 配套 MCP App：原生输入框引用胶囊（pill） | MCP Apps `app.updateModelContext()` | 2–3 天 | 中（引入 MCP Server） | ⭐⭐⭐⭐⭐ |
| **P1** | Agent 主动驱动预览 + 拉取暂存批注工具 | MCP Tools + `aux_pane` / `INLINE` | 2 天 | 中 | ⭐⭐⭐⭐☆ |
| **P1** | 左侧栏全屏大屏工作台入口 | MCP Apps `global` Entrypoint | 1.5 天 | 中 | ⭐⭐⭐⭐☆ |
| **P2** | 全文内容检索 + 文件关联补全 + Mermaid/JSON 视图 | 现有本地后端 + `sidecar.json` | 1–2 天 | 极低 | ⭐⭐⭐⭐☆ |

---

## 4. 推荐演进路线

1. **阶段一（稳固 Sidecar 核心体验，1–2 天）**：优先落地 **文件树 Git 状态徽标（`M`/`U`）与 Diff 查看** + **基于文件/批注一键派生专题新对话（`ConversationService`）** + **补全 `sidecar.json` 文件关联**。全部零新依赖、沿用现有零构建架构。
2. **阶段二（打通 Agent 生命周期，1–2 天）**：接入 **`hooks.json`**，将轮询升级为 `PostToolUse` 毫秒级变更通知，并加上 `PreToolUse` 未保存文档防覆写保护与 `Stop` 本轮变更清单。
3. **阶段三（Sidecar + MCP App 混合架构，3–4 天）**：在插件内新增轻量纯 JS MCP Server，启用 **`app.updateModelContext()` 原生输入框引用胶囊**、**Agent 主动驱动预览工具**以及 **`global` 全屏大屏入口**，将 Sidecar View 从“被动查看工具”升级为与 Agent 深度双向协同的原生工作台。
