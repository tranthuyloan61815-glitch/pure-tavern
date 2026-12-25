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

-----

<a id="use-this-package"></a>
## 使用本包

从 web-app 组合包挂载 `dsh-tavern-client-ui`；profile 行按名称声明该包，manifest 也声明它。插件声明十一个服务，并只通过 `ctx.slots.inject` 与 `ctx.effect` 做贡献。

### 占据的 slot

| Slot | 组件 |
|---|---|
| `main`（以 `SCENARIOS_PANEL_ID` 为键） | `TavernScenariosPage` |
| `sidebar.panellist` | `TavernScenariosNavIcon` |
| `sidebar.right.pane.tab`（以 studio 为键） | `TavernStudioPanel` |
| `sidebar.right.pane.tab`（以 mvu 为键） | `TavernMvuPanel` |
| `conversation.hero.options` | `TavernHeroOptions` |
| `conversation.composer.dock` | `TavernComposerDock` |
| `conversation.hero.brand.mark`、`sidebar.brand.mark`、`sidebar.brand.name` | `TavernBrandMark`、`TavernSidebarBrandName` |
| `shell.overlay`（两个 id） | `TavernScenarioEditOverlay`、`TavernQuickStartOverlay` |
| `sidebar.workspaces.group.hover` | `TavernScenarioHoverBadge` |
| `sidebar.workspaces.directoryFlow`、`conversation.hero.workspace.directoryFlow`、`workspace.picker.directoryFlow` | `TavernScenarioCreateModal` |

两个右侧页签各自连同一个具名标题 slot 一起注册，注册键等于页签定义 id，因此 `ctx.sidebarRight.openTabIn` 能到达组件的 `useTabInfo()`。

### 开始一个会话

`TavernQuickStartModal` 列出已导入角色卡，在角色卡的多条开场白之间切换，接收玩家称呼，并带着所选开场白下标调用 `sessions.tavern.bindCard`。`TavernComposerDock` 显示行动候选项胶囊与快捷回复；候选项会填入草稿或直接提交，以 `/` 开头的快捷回复则作为 STscript 命令运行。

### 编辑资产与会话状态

`TavernStudioPanel` 承载五个页签：角色卡、预设、世界书与正则、剧本与演员表、人设与主题。预设可新建、编辑与删除，表单覆盖主提示词与越狱提示词、惩罚项、停止词和世界书深度。世界书可展开后编辑或删除单条词条，正则规则可编辑投放位置与阶段开关。剧目标题可改可删，记忆可连同类型与置顶标记编辑，NPC 档案展示全部九个字段并支持删除。主题可编辑与删除，删除当前激活主题时同时清除它写入文档的变量与样式表。角色卡可在原位编辑：内联编辑器覆盖名称、作者、标签、开场白（每行一条）、描述、性格、场景、系统提示词、历史后指令、对话示例与作者备注，通过 `PATCH /api/tavern/cards/:id` 保存。`TavernMvuPanel` 编辑玩家称呼、行为开关、注入模式及其四个开关、后台结算模型（模型目录可用时从中选择）、持续指引与 MVU 变量，并把故事导出为 Markdown。

补充的工作室与状态工具：角色卡支持从零新建（`POST /api/tavern/cards`）、关键词搜索与标签筛选、更换 PNG 头像（`POST /api/tavern/cards/:id/avatar`，JPEG/WebP 在浏览器内转码为 PNG）、导出 V2 JSON（`GET /api/tavern/cards/:id/export`）以及宽屏双列编辑弹窗。预设与世界书支持 JSON 导入导出（SillyTavern 数字 `position` `0`–`6` 与数字 `role` `0`–`2` 会被正确映射；导入同名世界书会先弹确认框，取消则另存为新副本而非静默覆盖原书）。预设页提供可视化提示词块编排器，剧本支持分幕正文编辑与逐幕定位游标。外观工坊保存 `--tavern-*` 变量（强调色、对白高亮色、正文字体、`--tavern-bubble-radius` 气泡圆角、背景图/模糊/透明度）并调用 `ctx.theme.setTheme` 按主题 `mode` 同步切换明暗底色。`TavernMvuPanel` 新增剧情楼层检索（`GET /api/tavern/sessions/:id/history-search`）、仅对明确百分比类变量名显示的 0–100 进度条、出站提示词完整正文透视（弹窗请求 `previewLimit=0` 拉全量；摘要接口默认每条最多预览 20000 字）。会话 settings `PATCH`/`PUT` 遇到非法字段值现在返回 HTTP 400 而非静默忽略。会话结束后的资产列表刷新只在 `scenario-creator` 会话完成时触发；聊天流角色卡横幅与开场白楼层显示头像。

<a id="understand-the-implementation"></a>
## 理解实现

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Node 半部入口；一个空操作的 `apply` |
| [`src/client/index.ts`](src/client/index.ts) | 浏览器入口：slot 注册、快照 store 与两个打开事件 |
| [`src/client/api.ts`](src/client/api.ts) | `/api/tavern` 请求包装、经典聊天解析、主题应用 |
| [`src/client/locales.ts`](src/client/locales.ts) | 中英文的 `tavernClientUi` 词典 |
| [`src/client/tavern-ui.module.css`](src/client/tavern-ui.module.css) | 全部面板、对话框与 dock 样式 |
| [`src/client/TavernScenariosPage.tsx`](src/client/TavernScenariosPage.tsx) | 剧本库：搜索、启动、编辑、删除 |
| [`src/client/TavernScenarioModal.tsx`](src/client/TavernScenarioModal.tsx) | 剧本创建与编辑对话框 |
| [`src/client/TavernQuickStartModal.tsx`](src/client/TavernQuickStartModal.tsx) | 角色卡、开场白与玩家称呼的快速开始 |
| [`src/client/TavernMvuPanel.tsx`](src/client/TavernMvuPanel.tsx) | 会话状态、指引、MVU 变量、导出 |
| [`src/client/TavernDockControls.tsx`](src/client/TavernDockControls.tsx) | Hero 选项与 composer dock |
| [`src/client/TavernStudioPanel.tsx`](src/client/TavernStudioPanel.tsx) | 工作室页签宿主 |
| [`src/client/studio/`](src/client/studio) | 五个工作室页签 |

### 数据流

六个 `createSnapshotStore` 句柄存活在 `apply` 中，并通过注入的 `hooks` 舱室到达组件。dock 每 1.5 秒轮询一次 `GET /api/tavern/sessions/:id/background`，最多二十次，并在轮次结束后再多轮询三次，因此交接给候选项生成的结算不会被漏掉。状态面板与工作室不轮询；它们在挂载、显式刷新以及 `apply` 观察到的三个事件时重新加载。

### 本地化

`locales.ts` 持有一个按前缀分键的扁平命名空间。中文词典是键集合的真源，英文词典以它为类型基准，因此只存在于一种语言的键无法通过编译。其余六个随附 locale 别名到英文。

<a id="model-experience"></a>
## 模型体验

无，因为这些面板在浏览器中渲染并编辑角色扮演资产与会话状态，不注册任何提示词、工具或会话事件；它们所编辑内容面向模型的每一次使用都由领域引擎拥有。

#### KV Cache 影响

无；这些面板从不组装或发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制描述当前的浏览器行为，不是任务积压。

- **品牌 slot 会输给官方 profile**——三个品牌注册使用 `priority: 50`，而 slot 遮蔽渲染最低优先级。随附的 web-app 组合包禁用了 `ui-brand-official`，因此酒馆标记目前可见，但启用官方 profile 会静默替换它们。
- **候选项轮询间隔固定在源码中**——1.5 秒间隔、二十次上限与三次额外轮询都是常量，不是配置。
- **自定义主题 CSS 未沙箱注入**——`applyTavernThemeToDocument` 把主题的 `customCss` 写入页面中的一个 `<style>` 元素。它应用的变量名记录在文档根元素上，因此切换主题会移除上一个主题的自定义属性，但 CSS 本身仍在页面自身的源中运行。
- **`--tavern-surface` 在样式表中没有消费方**——酒馆样式表读取 `--tavern-accent` 与 `--tavern-card-border`，而主题的 `--tavern-surface` 只被写到文档根元素。主题记录没有配套的前景色，把种子里的深色表面色铺在外壳浅色模式的文字后面会让文字不可读；该令牌继续存储，但当前未使用。
