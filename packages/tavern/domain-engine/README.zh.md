---
description: "Pure Tavern 角色扮演引擎：SillyTavern 提示词组装、递归世界书、正则脚本、MVU 变量状态、后台结算与 owner 鉴权的资产路由。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-domain-engine

[English](README.md) | 中文

## 概述

用 `dsh-tavern-domain-engine` 把绑定的角色卡变成一次模型请求，并结算角色扮演回复所隐含的变量状态。插件提供 `ctx.tavern` 并挂接四个点：它在 `agent/assemble-request` 上组装出站提示词，在 `agent/request` 上应用预设采样参数，在 `agent/turn-stopping` 上提交内联 `<UpdateVariable>` 命令，并在工作区附接时绑定剧本的默认角色卡。它还挂载 owner 鉴权的 `/api/tavern/*` 路由与两个工具集。提示词组装保留稳定前缀、对话历史与尾部增量，使提供方的 KV Cache 跨轮次存活。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 `dsh-tavern-asset-library` 之后挂载 `dsh-tavern-domain-engine`；它在注入中声明 `tavernAssets`。随附的 base 组合包两者都已挂载。

### 注入模式

`promptMode` 决定角色扮演栈中有多少内容到达模型。`full` 注入四个开关允许的每个模块；`high-freedom` 与 `full` 的差别仅在于去掉 MVU 变量注入；`minimal` 只保留人设与对话历史（含其他插件提交进日志的系统消息），并强制关闭世界书、预设条目、姿势、指引、记忆、演员表与叙事阻尼。四个开关——`injectWorldInfo`、`injectPreset`、`injectPosture`、`injectGuides`——在 `full` 与 `high-freedom` 中生效，在 `minimal` 中被覆盖。

`mvuInjectMode: 'display-only'` 让 MVU 结算继续运行并写入会话日志，同时不把变量摘要放进提示词，因此状态面板仍可工作，而变量不会引导正文。

### 结算一个轮次

助手楼层落定后，`agent/turn-stopping` 解析 `<UpdateVariable>` 与 `<mvu>` 块，把它们应用到当前变量树，并追加 `tavern/state-committed`，其中带新变量、一份摘要与逐路径 diff。它无法应用的命令——越界的数组下标、不可写路径、不安全路径——会记录在 `rejected` 中并写入日志，而不是产生一条从未生效的 diff 条目。`autoCandidates` 打开时，同一个钩子启动后台候选项生成。

### 读写会话状态

`/api/tavern/*` 路由要求 owner 主体。`/ai/assist` 拒绝携带 `llmConfig`、`baseUrl`、`apiKey` 或 `endpoint` 的请求体，防止浏览器调用方重定向模型请求。`GET /api/tavern/sessions/:id/export-story` 写出 Markdown，并丢弃 `<system-reminder>` 块与轮次计时行。

普通请求体超过 15 MiB 时，服务端返回 HTTP 413。以下导入操作单独限额：PNG 和 CHARX 角色卡文件最多 30 MiB（使用 Base64 编码时，整个 JSON 请求体最多 41 MiB），剧本包最多 32 MiB，资产库备份最多 64 MiB。服务端同时检查声明的长度和实际收到的字节数。普通 JSON 角色卡仍受 15 MiB 限制。

### 使用工具集

`creator-tools` 暴露九个工具，用于创作角色卡、世界书、正则规则、故事脚本与已发布剧本；`history-recall-tools` 暴露两个只读回忆工具。两者都是从预设按名称挂载的独立函数插件。

角色扮演会话在 `standard` 预设或无预设下运行，只接收酒馆工具：服务通过 `agent.ctx.tools.restrict` 对每个角色扮演 agent 隐藏全局挂载的 harness 工具 `working_directory` 与 `analyzeImage`。编码预设与 `scenario-creator` 保留 harness 工具目录，酒馆自有工具对角色扮演保持可见。

<a id="understand-the-implementation"></a>
## 理解实现

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`TavernDomainService`、四个生命周期钩子与 HTTP 挂载 |
| [`src/prompt-assembler.ts`](src/prompt-assembler.ts) | 提示词组装主流程、动态预算裁剪、自动回忆、出站结构透视与单前缀 System 归一化 |
| [`src/prompt-helpers.ts`](src/prompt-helpers.ts) | Transcript 切片、单前缀 System 归一化与出站提示词预览格式化（自 `prompt-assembler.ts` 拆出） |
| [`src/session-state.ts`](src/session-state.ts) | 会话事件流单趟扫描、资产加载、MVU 投影/提交构建与楼层消息解析 |
| [`src/prompt-budget.ts`](src/prompt-budget.ts) | Author's Note 间隔规则与基于 Token 预算的历史/世界书/记忆裁剪 |
| [`src/mvu-engine.ts`](src/mvu-engine.ts) | MVU 命令解析（含 `[initvar]`/`[mvu_update]` 与 `$.` 路径）、安全遍历、应用与 diff |
| [`src/mvu-rules.ts`](src/mvu-rules.ts) | MVU 约束钳制、阈值里程碑、楼层变量时间轴提取与不可变快照回滚 |
| [`src/world-info.ts`](src/world-info.ts) | 带 sticky、cooldown 与 delay 计时的递归世界书评估 |
| [`src/preset-engine.ts`](src/preset-engine.ts) | 预设 slot 编译、采样覆盖、世界书合并、叙事阻尼 |
| [`src/regex-engine.ts`](src/regex-engine.ts) | 按 placement 执行 SillyTavern 正则脚本与 ReDoS 灾难回溯防护 |
| [`src/macro-slash.ts`](src/macro-slash.ts) | 模板扫描、作用域 `{{if}}` 解析、展开顺序与 STscript 命令（含 `/an`、群聊指令） |
| [`src/macro-templates.ts`](src/macro-templates.ts) | 仅解析受支持的作用域 `{{if}}` 条件块与 Mini-EJS 表达式，不执行模板代码（自 `macro-slash.ts` 拆出） |
| [`src/macro-registry.ts`](src/macro-registry.ts) | 每个宏一个 handler、变量简写表达式、骰子与比较 |
| [`src/st-template.ts`](src/st-template.ts) | 展示层只读 ST 模板沙盒引擎（`{{#when}}`、`{{#each}}`、确定性骰子与防污染边界） |
| [`src/sandbox-eval.ts`](src/sandbox-eval.ts) | 宏 / ST 模板 / 正则 / HTML 净化只读调试沙盒求值器 |
| [`src/sanitizer.ts`](src/sanitizer.ts) | 分离 Markdown 与角色卡 HTML，清理 HTML 并提取样式块 |
| [`src/sanitizer-css.ts`](src/sanitizer-css.ts) | 过滤 CSS 声明，限定选择器作用域，并按背景明暗补充文字颜色 |
| [`src/history-bm25.ts`](src/history-bm25.ts) | 零依赖 CJK+拉丁 BM25 历史全文检索与按会话槽位缓存的索引 |
| [`src/group-chat.ts`](src/group-chat.ts) | 多角色群聊发言导演（轮询/自然权重/点名/随机） |
| [`src/swipe-diff.ts`](src/swipe-diff.ts) | 浏览器安全的多分支 Swipe 逐句差异对比引擎 |
| [`src/cast-profile.ts`](src/cast-profile.ts) | 增量 NPC 人物档案、关系阶段与在场筛选 |
| [`src/writing-skills.ts`](src/writing-skills.ts) | 分场景写作技巧（6 套内置 + 自定义）动态匹配注入 |
| [`src/scenario-bundle.ts`](src/scenario-bundle.ts) | 校验并导入剧本包和全局资产库备份 |
| [`src/scenario-bundle-format.ts`](src/scenario-bundle-format.ts) | 定义并导出 `.tavern-scenario.json` 剧本包和资产库备份 |
| [`src/story-exporter.ts`](src/story-exporter.ts) | 纯净 Markdown / TXT 小说导出 |
| [`src/theme-presets.ts`](src/theme-presets.ts) | 策展视觉主题预设与自定义 CSS 净化器 |
| [`src/background-runner.ts`](src/background-runner.ts) | 单次合并后台结算（MVU/姿势/NPC/候选项）、演员表自动建档、首章提前摘要与可配世界书预筛 |
| [`src/background-helpers.ts`](src/background-helpers.ts) | 后台模型最低推理挡位解析、人物自动建档与缓存化摘要提取辅助（自 `background-runner.ts` 拆出） |
| [`src/http-routes.ts`](src/http-routes.ts) | 验证所有者权限，将 `/api/tavern/*` 请求分派给[路由处理器](src/routes/) |
| [`src/routes/asset-cards.ts`](src/routes/asset-cards.ts) | 角色卡创建、导入、编辑与导出路由处理器 |
| [`src/routes/session-story.ts`](src/routes/session-story.ts) | 会话剧情导出、历史检索、后台任务与诊断路由处理器 |
| [`src/routes/preset-input.ts`](src/routes/preset-input.ts) | 读取预设提示词、采样参数和世界书设置 |
| [`src/creator-tools.ts`](src/creator-tools.ts) | 剧本与角色卡创作工具集（辅以 `src/creator-tools-helpers.ts`） |
| [`src/creator-tools-authoring.ts`](src/creator-tools-authoring.ts) | 角色卡、世界书、正则、剧本正文、写作技巧与原文恢复六个写入工具（自 `creator-tools.ts` 拆出） |
| [`src/history-recall-tools.ts`](src/history-recall-tools.ts) | 历史楼层与变量状态只读回忆工具集 |
| [`src/preset-ids.ts`](src/preset-ids.ts) | 共享的 `scenario-creator` Agent Preset id |

### 提示词结构

`assembleTavernMessages` 依次构建三个区域。稳定前缀承载冻结的玩家档案与 `before_char` 世界书。历史是折叠后的表面 transcript，其中助手轮次的 MVU 协议块已被剥离，并应用了宏与正则改写。尾部增量承载指引、姿势、剧本块、记忆、演员表、MVU 变量与叙事阻尼。历史之后的剧情指令（历史后预设槽位、角色卡后置指令、叙事阻尼，以及重生成或续写提示）以尾随 `user` 角色轮次投递，而不是在对话之后再发送 system 消息：WorkBuddy/腾讯等严格网关只接受一条位于开头的 system 消息，会把之后任何 system 指令当作上游内容拦截。同理，`at_depth` 世界书条目保留其请求的插入深度，但声明了 `role: 'system'` 的条目会以 `user` 角色指令投递，而不是往历史中间再插入一条 system 消息。

`buildSlicedTranscript` 先回放完整日志中的候选切换与编辑，再截取正文。改写使用目标楼层之前的历史，并在有指引时附上当前稿；续写包含目标楼层的当前稿，普通步骤使用全部可见楼层。

组装时会过滤开头的空系统消息，并将其余连续的系统指令合并为一条。当结果只含系统消息时，组装会追加一条用户触发消息。

正文导出、章节摘要和历史检索均保留玩家编辑后的楼层。只有当前开场白的编辑会改变其初始变量。

### 后台结算

结算与候选生成会复核楼层、激活候选和正文修订序号。前台手动更新变量后，后台仅跳过重复的 MVU 写入。最新助手楼层的每个候选分别保存人物姿势和行动建议。切换到尚未结算的候选后，两者暂时清空，直到结算结果返回。缺少候选索引的旧记录只作为候选 0 的后备。

同一活跃会话的并发章节摘要共享一次请求。下一章从提示词实际纳入的最后一楼之后开始。回溯后，提示词会排除超出可见楼层或与已记录来源不符的章节摘要，手写笔记和置顶记忆仍可使用。

每次提示词组装前都会 await `waitForSettlement(sessionId, 8000)`，因此下一次请求能看到上一轮的变量。每次后台写入都重新读取日志，并通过 `isFloorTargetStillCurrent` 比对目标楼层与 swipe 下标，因此中途被回滚或切换的楼层永远不会被覆盖。`prescreenWorldInfo` 让后台模型收窄超过十二条已启用非常驻条目的世界书集合，并在四秒超时后降级为全集。

<a id="model-experience"></a>
## 模型体验

### 动态角色扮演提示词

#### 模型看到什么

一条位于开头的 system 消息（预设启用合并 system 槽位时为一条结构化消息），承载已启用预设 slot、冻结的玩家档案、按 `before_char`/`after_char`/`before_an`/`after_an`/`at_depth` 分桶的已激活世界书条目，以及已移除 MVU 协议块的对话历史。历史之后是尾随的 user 角色指令，承载历史后预设槽位、角色卡后置指令、持续指引、人物姿势、剧本梗概、最重要的记忆与演员档案、当前 MVU 变量摘要与叙事阻尼指令。在 `full` 与 `high-freedom` 下开头的 system 消息还包含角色卡的 `system_prompt`，并始终包含其他插件提交进日志的系统与 developer 消息。以用户消息形式注入的主机运行时快照（`runtime-context` 与 `time-context`）在角色扮演历史中会被跳过：它们保留在持久会话日志里，但不会作为剧情轮次到达角色扮演模型。Web bundle 同时禁用了编码文件引用指引（`deliverable-file-references`），因此角色扮演请求里不再残留任何 harness 生成的系统提示段。

##### 尾部增量

```markdown
[Ongoing Direction]
Keep the scene in the candlelit cellar.

[Active Cast Profiles]
- Elena: innkeeper, dry wit (clipped, formal)
```

#### Token 影响

每个已启用模块都会向请求增加 token。组装后的提示词每一步重新构建且不写入会话日志，因此回放日志能重现持久消息，却无法重现动态块。`promptMode: 'minimal'` 移除世界书、预设、指引、姿势、记忆、演员表、阻尼与角色卡 `system_prompt` 的贡献；`high-freedom` 只移除 MVU 变量摘要。

#### KV Cache 影响

稳定前缀与历史位于每个按轮次变化的块之前，因此只改动指引、姿势、MVU 变量或阻尼的轮次仍让前缀可缓存。三种机制会在某个轮次打破这一点：激活或失活的 `before_char` 世界书条目会改写前缀，`at_depth` 条目会插入历史中间，`{{random::}}`、`{{pick::}}` 或 `{{time}}` 宏每次调用都会改写历史文本。作用域 `{{if}}` 在这些阶段之前求值，且只展开被选中的分支，因此未选中的分支不会在前缀中留下痕迹。

### 剧本创作工具

#### 模型看到什么

九个工具——`tavern_read_session_materials`、`tavern_list_assets`、`tavern_upsert_character_card`、`tavern_upsert_worldbook`、`tavern_upsert_regex`、`tavern_import_story_script`、`tavern_publish_scenario`，以及那对回忆工具——附带描述每个资产字段的 JSON Schema，对正则规则还附带 SillyTavern placement 编号。

#### Token 影响

每个工具 schema 在整个创作会话期间都存在；工具结果返回已保存资产的 id、名称与条目摘要，而不是完整存储文本。

#### KV Cache 影响

工具 schema 与创作人设在会话内保持稳定，因此长篇创作对话能让系统前缀保持缓存。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制描述当前的引擎行为，不是任务积压。

- **动态提示词无法从会话日志重建**——组装在 `agent/assemble-request` 上运行并返回消息而不追加事件，因此回放能重现持久对话，却无法重现实际发送的世界书、预设、指引或 MVU 块。
- **世界书 sticky 与 cooldown 窗口按已完成楼层计数，而非按装配次数**——调用工具的回合每步装配一次提示词，而窗口是相对日志中的 assistant 楼层数衡量的，因此同一回合重复装配会保持窗口，重启也能从落日志的 `tavern/world-timed-state` 重现它。
- **继承的系统消息每一步都会重发**——其他插件提交进日志的 system 或 developer 消息会作为常驻上下文带入每次角色扮演请求，因此长对话会反复为它付出 token。
- **只有最新回合能通过宏赋值**——较旧消息中的 `{{.counter++}}` 以只读方式展开，因为多步回合每步都会装配同一份历史，那里的赋值会每步生效一次。
- **宏内的变量赋值会作为 `tavern/state-committed` 事件提交**——`{{.counter++}}` 无法编辑派生快照，因此展开会报告它的变更，由调用方追加事件。在提示词组装期间赋值的角色卡因此会改变持久状态，重放日志也能重现它。
- **宏无法写入全局变量**——Pure Tavern 的 MVU 变量是单棵会话级树，没有跨会话存储可提交 `{{$g = 7}}`。读取、比较与 `getglobalvar` 系列正常工作；全局赋值会被拒绝，而不是落进会话树后改变下一次读取 `$g` 的结果。
- **SillyTavern 的宏语言除扩展点外均已覆盖**——作用域 `{{if}}`（含 `!` 取反、`.var`/`$var` 简写、嵌套条件与 ST 的 `''`/`false`/`0`/`off` 假值集合）、十五个变量操作符（含各自的赋值变体）、比较宏、`setvar`/`addvar`/`incvar`/`decvar`/`deletevar`/`hasvar`/`getvar`/`getvarkey`/`setvarkey` 系列及其全局读取版本、`\{{` 转义、`{{//}}` 注释，以及 `space`/`newline`/`noop` 工具宏。未覆盖的是 SillyTavern 引擎作为扩展点提供的部分：预/后处理器、运行时动态宏、宏别名与参数类型校验。`{{each}}` 不在其中——SillyTavern 1.19.1 自身也没有注册它。
- **角色卡提供的 HTML 只做清理，不做沙箱隔离**——`sanitizeTavernRichContent` 限定 CSS 作用域并剥离活动内容，但渲染出的面板仍与页面共享 DOM。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
