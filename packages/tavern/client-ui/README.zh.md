---
description: "Pure Tavern 的浏览器面板：剧本库、快速开始与剧本对话框、右侧状态面板、composer dock 与资产工作室页签。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-client-ui

[English](README.md) | 中文

## 概述

用 `dsh-tavern-client-ui` 为 DSH Web 外壳提供角色扮演界面。插件用剧本库页面、快速开始与剧本对话框、右侧状态面板、composer dock 与资产工作室页签填充侧栏、主区、hero、dock、浮层与上下文菜单 slot。它经 `/api/tavern` 与领域引擎通信，经类型化的 `sessions.tavern` remote 与会话控制器通信，并拥有它渲染的每个字符串的本地化词典。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

从 web-app 组合包挂载 `dsh-tavern-client-ui`；profile 行按名称声明该包，manifest 也声明它。插件声明十一个服务，并只通过 `ctx.slots.inject` 与 `ctx.effect` 做贡献。

### 占据的 slot

| Slot | 组件 |
|---|---|
| `main`（以 `SCENARIOS_PANEL_ID` 为键） | `TavernScenariosPage`（一体化剧本大厅 / 角色卡大厅 / 制卡工坊） |
| `sidebar.panellist` | `TavernScenariosNavIcon` |
| `sidebar.workspaces`（卡片模式高优先级接管） | `TavernCardHistorySidebar` |
| `sidebar.newSession` | `TavernNewGameButton`（游玩 / 卡片双模式切换与入口） |
| `sidebar.right.tab.guide` | `TavernRightGuide`（纯酒馆右侧 6 工具箱 + 快捷操作） |
| `sidebar.right.pane.tab`（以 studio 为键） | `TavernStudioPanel` |
| `sidebar.right.pane.tab`（以 mvu 为键） | `TavernMvuPanel`（宽屏游玩会话首进自动展开的实时 MVU HUD） |
| `conversation.session.header.actions` | `TavernSessionHeaderActions`（酒馆状态 + 纯净小说导出） |
| `conversation.hero.options` | `TavernHeroOptions` |
| `conversation.composer.dock` | `TavernComposerDock`（行动候选项、快捷回复与行内带意见重写） |
| `conversation.hero.brand.mark`、`sidebar.brand.mark`、`sidebar.brand.name` | `TavernBrandMark`、`TavernSidebarBrandName` |
| `shell.overlay`（四个 id） | `TavernScenarioEditOverlay`、`TavernQuickStartOverlay`、`TavernNewGameOverlay`、`TavernCardWorkbenchOverlay` |
| `sidebar.workspaces.group.hover` | `TavernScenarioHoverBadge` |
| `sidebar.workspaces.directoryFlow`、`conversation.hero.workspace.directoryFlow`、`workspace.picker.directoryFlow` | `TavernScenarioCreateModal` |

两个右侧页签各自连同一个具名标题 slot 一起注册，注册键等于页签定义 id，因此 `ctx.sidebarRight.openTabIn` 能到达组件的 `useTabInfo()`。

### 开始一个会话

`TavernQuickStartModal` 列出已导入角色卡，在角色卡的多条开场白之间切换，接收玩家称呼，并带着所选开场白下标调用 `sessions.tavern.bindCard`。`TavernComposerDock` 显示行动候选项胶囊与快捷回复；候选项会填入草稿或直接提交，以 `/` 开头的快捷回复则作为 STscript 命令运行。

### 编辑资产与会话状态

打开会话后，在状态面板或工作室切换剧本分幕只会改变本局进度。未打开会话时，工作室修改的是剧本的默认进度。

从开局栏或工作室导入经典聊天记录后，浏览器会打开服务端返回的会话。

持续指引读取失败时，状态面板保留本会话上次成功读取的列表。

点击**刷新状态**重试。列表加载成功后，即可继续添加、切换或删除指引。

`TavernStudioPanel` 承载五个页签：角色卡、预设、世界书与正则、剧本与演员表、人设与主题。预设可新建、编辑与删除，表单覆盖主提示词与越狱提示词、惩罚项、停止词和世界书深度。世界书可展开后编辑或删除单条词条，正则规则可编辑投放位置与阶段开关。剧目标题可改可删，记忆可连同类型与置顶标记编辑，NPC 档案展示全部九个字段并支持删除。主题可编辑与删除，删除当前激活主题时同时清除它写入文档的变量与样式表。角色卡可在原位编辑：内联编辑器覆盖名称、作者、标签、开场白（每行一条）、描述、性格、场景、系统提示词、历史后指令、对话示例与作者备注，通过 `PATCH /api/tavern/cards/:id` 保存。`TavernMvuPanel` 编辑玩家称呼、行为开关、注入模式及其四个开关、后台结算模型（模型目录可用时从中选择）、持续指引与 MVU 变量，并把故事导出为 Markdown。

补充的工作室与状态工具：角色卡支持从零新建（`POST /api/tavern/cards`）、关键词搜索与标签筛选、更换 PNG 头像（`POST /api/tavern/cards/:id/avatar`，JPEG/WebP 在浏览器内转码为 PNG）、导出 V2 JSON（`GET /api/tavern/cards/:id/export`）以及宽屏双列编辑弹窗。预设与世界书支持 JSON 导入导出（SillyTavern 数字 `position` `0`–`6` 与数字 `role` `0`–`2` 会被正确映射；导入同名世界书会先弹确认框，取消则另存为新副本而非静默覆盖原书）。预设页提供可视化提示词块编排器，剧本支持分幕正文编辑与逐幕定位游标。外观工坊保存 `--tavern-*` 变量（强调色、对白高亮色、正文字体、`--tavern-bubble-radius` 气泡圆角、背景图/模糊/透明度）并调用 `ctx.theme.setTheme` 按主题 `mode` 同步切换明暗底色。`TavernMvuPanel` 新增剧情楼层检索（`GET /api/tavern/sessions/:id/history-search`）、仅对明确百分比类变量名显示的 0–100 进度条、出站提示词完整正文透视（弹窗请求 `previewLimit=0` 拉全量；摘要接口默认每条最多预览 20000 字）。会话 settings `PATCH`/`PUT` 遇到非法字段值现在返回 HTTP 400 而非静默忽略。会话结束后的资产列表刷新只在 `scenario-creator` 会话完成时触发；聊天流角色卡横幅与开场白楼层显示头像。

<a id="understand-the-implementation"></a>
## 理解实现

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Node 半部入口；一个空操作的 `apply` |
| [`src/client/index.ts`](src/client/index.ts) | 浏览器入口：slot 注册、快照 store、宽屏 MVU HUD 自动展开、书签平行分叉接线与打开事件 |
| [`src/client/boot-helpers.ts`](src/client/boot-helpers.ts) | 后台模型路由加载与小说阅读模式持久化恢复辅助（自 `src/client/index.ts` 拆出） |
| [`src/client/tavern-shortcuts.ts`](src/client/tavern-shortcuts.ts) | 5 项 Pure Tavern 可选键盘快捷键注册（MVU、工作室、新开局、资料库、阅读模式） |
| [`src/client/api.ts`](src/client/api.ts) | `/api/tavern` 请求包装、经典聊天解析、自定义气泡与主题应用 |
| [`src/client/locales.ts`](src/client/locales.ts) | 8 语种词典桶出口，聚合 `src/client/locales/{zh,en,ja,es,fr,de,ru,pt}.ts` |
| [`src/client/tavern-tokens.css`](src/client/tavern-tokens.css) | 浅纸 / 深酒馆双色语义 Design Tokens |
| [`src/client/tavern-ui.module.css`](src/client/tavern-ui.module.css) | 共享面板、弹窗与工作室基础样式（辅以 `TavernRightGuide.module.css`、`TavernMvuExtras.module.css`、`TavernCardHistorySidebar.module.css`、`TavernWorkbenchViews.module.css`、`TavernQuickStartModal.module.css`、`TavernDockControls.module.css`） |
| [`src/client/TavernScenariosPage.tsx`](src/client/TavernScenariosPage.tsx) | 一体化剧本工作台主页（配套 `TavernWorkbenchViews.tsx` 与 `TavernWorkbenchViews.module.css`） |
| [`src/client/TavernCardLobbyView.tsx`](src/client/TavernCardLobbyView.tsx) | 双栏角色卡大厅视图，支持搜索、预览与快速开局 |
| [`src/client/TavernCardHistorySidebar.tsx`](src/client/TavernCardHistorySidebar.tsx) | 卡片工作台模式隔离历史侧栏（配套 `TavernCardHistorySidebar.module.css`） |
| [`src/client/TavernGroupChatSection.tsx`](src/client/TavernGroupChatSection.tsx) | 多人群聊剧场导演 UI：群聊模式、发言策略、成员管理与下一轮点名发言人 |
| [`src/client/TavernCardWorkbenchModal.tsx`](src/client/TavernCardWorkbenchModal.tsx) | 制卡/改卡/抽卡工作台向导弹窗 |
| [`src/client/TavernNewGameModal.tsx`](src/client/TavernNewGameModal.tsx) | 游玩/卡片双模式切换器与 3:4 角色卡开局弹窗 |
| [`src/client/TavernScenarioModal.tsx`](src/client/TavernScenarioModal.tsx) | 剧本创建与编辑对话框 |
| [`src/client/TavernQuickStartModal.tsx`](src/client/TavernQuickStartModal.tsx) | 角色卡、开场白与玩家称呼的快速开始 |
| [`src/client/TavernMvuPanel.tsx`](src/client/TavernMvuPanel.tsx) | 实时 MVU 状态 HUD（含 `MvuVariableTree.tsx`、`TavernSceneRadar.tsx`、`TavernScriptProgressCard.tsx`、`TavernMvuExtras.tsx`） |
| [`src/client/mvu-polling.ts`](src/client/mvu-polling.ts) | 后台结算或候选项生成仍在运行时，轮询刷新 MVU 状态面板 |
| [`src/client/TavernMvuDevTools.tsx`](src/client/TavernMvuDevTools.tsx) | 开发者提示词预览弹窗、手动 MVU 脚本与 STscript 执行器（自 `TavernMvuPanel.tsx` 拆出） |
| [`src/client/TavernMvuSettingsSection.tsx`](src/client/TavernMvuSettingsSection.tsx) | 会话设置、注入开关、后台模型选择、历史检索与 Author's Note 折叠区（自 `TavernMvuPanel.tsx` 拆出） |
| [`src/client/TavernRightGuide.tsx`](src/client/TavernRightGuide.tsx) | 右侧栏「+」纯酒馆 6 项高频工具箱与快捷操作 |
| [`src/client/TavernSessionHeaderActions.tsx`](src/client/TavernSessionHeaderActions.tsx) | 对话顶栏「酒馆状态」与「导出」快捷操作 |
| [`src/client/TavernDockControls.tsx`](src/client/TavernDockControls.tsx) | Hero 选项、行动候选项胶囊、快捷回复与行内重写栏 |
| [`src/client/TavernStudioPanel.tsx`](src/client/TavernStudioPanel.tsx) | 工作室页签宿主与 `TavernSandboxCard.tsx` 只读沙盒 |
| [`src/client/studio/`](src/client/studio) | 五个工作室页签、Prompt 透视、分场景写作技巧、`CardEmbeddedBookSection.tsx`（角色卡内置世界书编辑与提升为全局书）及 `ThemeVisualWorkshop.tsx`（后端策展主题预设、小说阅读模式与本地化氛围预设） |
| [`src/client/studio/StoryScriptsSection.tsx`](src/client/studio/StoryScriptsSection.tsx) | 剧本导入、分幕编辑与游标操作 |
| [`src/client/studio/CardEditorSection.tsx`](src/client/studio/CardEditorSection.tsx) | 共享角色卡表单模型（`CardForm`）及内嵌世界书编辑字段 |
| [`src/client/studio/RegexRulesSection.tsx`](src/client/studio/RegexRulesSection.tsx) | 全局正则规则增删改与浏览器端内置实时预览沙盒 |

### 数据流

`apply` 通过注入的 `hooks` 将 `createSnapshotStore` 句柄传给组件。

输入栏在轮次前后轮询 `GET /api/tavern/sessions/:id/background`，获取行动候选项。

会话从运行转为空闲时，`TavernMvuPanel` 自动刷新。每次刷新在首次读取后最多再读取 15 次，每次间隔 1.5 秒。

再次刷新会取代上一轮轮询。切换会话或卸载面板后，原有轮询停止。

MVU 时间轴与回滚、命名存档点、上下文预算与自动回忆只在展开相应区域时加载。

### 本地化

`locales.ts` 汇总 `locales/{zh,en,ja,es,fr,de,ru,pt}.ts` 八份独立翻译词典。中文词典是键集合的真源，其余七种语言均以类型严格对齐并通过 `pnpm run check:i18n` 校验单花括号 ICU 占位符一致性。

<a id="model-experience"></a>
## 模型体验

无，因为这些面板在浏览器中渲染并编辑角色扮演资产与会话状态，不注册任何提示词、工具或会话事件；它们所编辑内容面向模型的每一次使用都由领域引擎拥有。

#### KV Cache 影响

无；这些面板从不组装或发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制描述当前的浏览器行为，不是任务积压。

- **品牌 slot 会输给官方 profile**——三个品牌注册使用 `priority: 50`，而 slot 遮蔽渲染最低优先级。随附的 web-app 组合包禁用了 `ui-brand-official`，因此酒馆标记目前可见，但启用官方 profile 会静默替换它们。
- **输入栏轮询参数固定**：每次间隔 1.5 秒，首次读取后最多再查 20 次，其中包括轮次结束后即使没有任务运行也会执行的最多 3 次轮询。
- **自定义主题 CSS 未沙箱注入**——`applyTavernThemeToDocument` 把主题的 `customCss` 写入页面中的一个 `<style>` 元素。它应用的变量名记录在文档根元素上，因此切换主题会移除上一个主题的自定义属性，但 CSS 本身仍在页面自身的源中运行。
- **`--tavern-surface` 在样式表中没有消费方**——酒馆样式表读取 `--tavern-accent` 与 `--tavern-card-border`，而主题的 `--tavern-surface` 只被写到文档根元素。主题记录没有配套的前景色，把种子里的深色表面色铺在外壳浅色模式的文字后面会让文字不可读；该令牌继续存储，但当前未使用。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
