# Pure Tavern

[English](tavern.md) | 中文

Pure Tavern 是 DSH 内兼容 SillyTavern 的角色扮演能力：绑定到会话的角色卡产生一次模型请求，回复中的内联变量命令结算为持久状态，浏览器面板编辑这两者。它是一个[能力 seam](../capability-seams.zh.md)，包含三种角色——资产仓库（[dsh-tavern-asset-library](../../packages/tavern/asset-library)，`ctx.tavernAssets`）、领域引擎（[dsh-tavern-domain-engine](../../packages/tavern/domain-engine)，`ctx.tavern`）与浏览器面板（[dsh-tavern-client-ui](../../packages/tavern/client-ui)）。资产库负责存储；引擎决定模型看到什么；浏览器负责编辑。包约定：[资产库](../../packages/tavern/asset-library/README.zh.md)、[领域引擎](../../packages/tavern/domain-engine/README.zh.md)、[客户端 UI](../../packages/tavern/client-ui/README.zh.md)。

源码：[`packages/tavern/domain-engine/src/index.ts`](../../packages/tavern/domain-engine/src/index.ts)

## 会话事件

Pure Tavern 在 `SessionEventMap` 中拥有十四种 `tavern/*` 事件类型，声明于 [`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts)。其中 `tavern/greeting` 是表面事件：它直接嵌入一条助手消息，且从不引用 `sourceEventSeqs`。

| 事件 | 载荷 | 写入方 |
|---|---|---|
| `tavern/card-bound` | 角色卡 id、revision、开场白、预设、世界书与正则 id | `executeBindCard`、经典聊天导入、工作区自动绑定 |
| `tavern/greeting` | 角色卡 id、开场白下标、不可变助手消息 | 角色卡绑定与重新绑定 |
| `tavern/swipe-added` | 目标楼层、swipe 下标、轮次、步骤、激活标志、消息 | agent-loop 重新生成结算、经典聊天导入 |
| `tavern/swipe-selected` | 目标楼层、swipe 下标、消息 | `executeSelectSwipe`、重新绑定、fork 种子 |
| `tavern/message-edited` | 目标楼层、swipe 下标、编辑者、消息 | `executeEditMessage`、agent-loop continue 结算 |
| `tavern/state-committed` | 目标楼层、轮次、swipe 下标、变量、摘要、变更 | MVU 结算——前台、后台与手动 |
| `tavern/guide-updated` | 指引列表、时间戳 | `PUT /api/tavern/sessions/:id/guide` |
| `tavern/player-updated` | 玩家称呼、时间戳 | `PATCH /api/tavern/sessions/:id/player-name` |
| `tavern/candidates-ready` | 目标楼层、候选项列表、引导意见 | 后台候选项生成 |
| `tavern/posture-updated` | 目标楼层、摘要、人物姿势 | 后台结算 |
| `tavern/background-status` | 目标楼层、任务、状态、错误 | 后台任务的启动、完成与失败 |
| `tavern/settings-updated` | 行为开关、注入模式与开关、后台模型 | `PATCH /api/tavern/sessions/:id/settings` |
| `tavern/world-timed-state` | 回合编号、按词条记录的 sticky/cooldown 截止回合、时间戳 | `agent/assemble-request`（`onTimedState` 回调） |
| `tavern/floor-speaker` | 目标楼层、swipe 下标、发言角色卡 id、角色卡显示名称快照 | `agent/turn-stopping`（群聊发言人记录） |

其中三种携带[消息投影](../../packages/core/session/src/tavern-projections.ts)：`tavern/swipe-added`、`tavern/swipe-selected` 与 `tavern/message-edited` 改写已有楼层面向模型的消息，而不改变其序列位置。当投影的判定与历史不符时会抛错——负的 swipe 下标、表面上不存在的目标、无法承载 swipe 的楼层类型，或消息角色与目标楼层不一致。

## 一个轮次

1. 用户提交一条消息；会话追加 `user/message`。
2. `agent/assemble-request` 运行。使用 `scenario-creator` 预设的会话原样返回基础消息。否则引擎 await `waitForSettlement(sessionId, 8000)`，以便上一轮的变量已提交，然后解析绑定的角色卡、预设、合并后的世界书条目与正则规则。
3. `assembleTavernMessages` 按结算类型切分 transcript，针对最近历史评估世界书，推导 MVU 投影，并返回稳定前缀、改写后的历史与尾部增量。组装出的消息返回给循环，不追加到会话日志。
4. `agent/request` 把绑定预设的 `temperature`、`maxTokens` 与 `stop` 叠到所选路由上，不改变提供方或模型。
5. 模型回复；循环按该步骤的结算目标把输出结算为 `assistant/message`、`tavern/swipe-added` 或 `tavern/message-edited`。
6. `agent/turn-stopping` 解析该楼层的内联 MVU 命令，追加 `tavern/state-committed`，在正向楼层上推进绑定故事脚本的游标，并启动后台结算与候选项生成。

## 结算类型

[`packages/core/agent/src/runtime-types.ts`](../../packages/core/agent/src/runtime-types.ts) 中的 `TavernStepSettlementTarget` 命名一个步骤可以结算的三种方式：

| 类型 | transcript 切片 | 结果事件 |
|---|---|---|
| ordinary | 整个折叠表面 | `assistant/message` |
| `swipe` | 目标楼层之前的事件 | `tavern/swipe-added` |
| `continue` | 到目标楼层为止的事件 | `tavern/message-edited` |

携带 revision 引导意见的 swipe 也会把目标楼层折叠进来，因此模型能看到它正在修订的草稿。continue 步骤会追加一条系统指令，引用被续写楼层的尾部。当切片只含系统消息时，组装会追加一条用户触发消息，使提供方永远不会收到没有消息的请求。

## 变量状态

MVU 变量是一棵 JSON 树。世界书条目中的 `[initvar]` 块提供初始值，回复中的 `<UpdateVariable>` 或 `<mvu>` 块携带命令。路径同时接受 `/a/b` 与 `a.b` 两种形式，拒绝 `__proto__`、`constructor` 与 `prototype`，并限制在 1024 个字符与 32 个段以内。数组写入不得产生空洞。

`deriveSessionMvuProjection` 通过按序回放 `tavern/state-committed` 重建当前变量，跳过 `swipeIndex` 已不再匹配楼层活动分支的提交。这正是回滚或 swipe 切换会丢弃属于被放弃分支的状态的原因。

## 后台任务

结算与候选项生成在前景路径之外运行，并按会话串行化。每次写入都会重新读取日志，并在追加前把目标楼层与 swipe 下标和最新助手楼层比对，因此中途被回滚或切换的楼层永远不会被过期任务覆盖。

超过十二条已启用非常驻条目的世界书集合会由后台模型预筛；预筛在四秒超时后降级为全集。

## 相关文档

- [Pure Tavern 包映射](../../packages/tavern/README.zh.md)——三个包及其服务边。
- [会话持久化子系统](persistence.zh.md)——这些事件追加到的事件日志。
- [对话参考](conversation.zh.md)——聊天表面如何渲染这些事件产生的楼层。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxtavern--taverndomainservice"></a>

### `ctx.tavern` — `TavernDomainService`

Cordis service integrating SillyTavern prompt orchestration, MVU settlement, and asset routes natively into DSH's event-sourced session & agent lifecycle.

Source: [`packages/tavern/domain-engine/src/index.ts`](../../packages/tavern/domain-engine/src/index.ts)

<a id="ctxtavernassets--tavernassetlibraryservice"></a>

### `ctx.tavernAssets` — `TavernAssetLibraryService`

Cordis Service exposing the local SillyTavern asset store (`cards`, `presets`, `worldbooks`, `regex`, `themes`, `quickReplies`, `scripts`, `memories`, `cast`, and `userProfile`).

Source: [`packages/tavern/asset-library/src/index.ts`](../../packages/tavern/asset-library/src/index.ts)
<!-- END GENERATED cordis-surface -->
