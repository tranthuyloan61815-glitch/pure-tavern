# Agent Note: Pure Tavern 上游侵入清单

Status: implemented

[English](2026-12-08-pure-tavern-upstream-invasion-inventory.md) | 中文

## 问题

Pure Tavern 是构建在 DeepSeek Harness `0.2.2-rc.5` 的一个 fork 之上的角色扮演产品。`packages/tavern/` 下的三个新包承载了它的大部分代码，但该功能同时改动了上游包：会话事件类型、消息投影、agent-loop 结算、LLM 消息来源、session-controller 命令，以及聊天节点渲染器。一个没有远端、只有一个基线提交的 fork 会无声地带着这份分歧——树里没有任何东西说明哪些上游改动不可避免、哪些本可以做成插件、以及 fork 下次同步时每一处会冲突多少。到那时，一次未来的合并只能靠失败来发现冲突集合，而每处改动为何存在则毫无记录。

## 决策

本 Agent Note 就是这份清单。Pure Tavern 改动过的每个上游文件都列在下方，并附其分类以及它位于该处的理由。

### 无法外置

这些改动触及闭合 union 或声明合并无法扩展的核心语义。

| 文件 | 行数 | 为何在上游 |
|---|---|---|
| `packages/core/session/src/types.ts` | +169 | `SessionEventMap` 携带十二个 `tavern/*` 事件；`SurfaceEventType` 新增 `tavern/greeting`；`SurfaceIntent` 在其上禁止 `sourceEventSeqs`。`SurfaceEventType` 是闭合 union。 |
| `packages/core/session/src/known-event-types.ts` | +15 | 注册这十二个事件类型以及其中三个携带投影的事件类型，使缺失的投影仍能被检测到。 |
| `packages/core/session/src/surface.ts` | +11/-4 | `SURFACE_EVENT_TYPES` 与 `deriveEventMessage` 认识 `tavern/greeting`；`planSurfaceEvent` 与 `_assertProjections` 回退到内置的 tavern 投影。 |
| `packages/core/session/src/fork.ts` | +38 | `TavernSwipeForkSelection` 与 `buildSwipeForkSeed` 把 `tavern/swipe-selected` 追加到 fork 种子。种子构造属于核心。 |
| `packages/core/session/src/index.ts` | +61/-7 | `SessionStore.forkAt` 接受 swipe 选择；`assertMessageEventShape` 接纳 `tavern-greeting`、`tavern-edit` 与 `tavern-import` 来源。 |
| `packages/core/session/src/tavern-projections.ts` | +156 | 新增：三个消息投影与 `findBuiltinTavernProjection`。 |
| `packages/llm/llm/src/message.ts` | +68/-4 | 三个 MessageSource 变体加入闭合的 `AssistantMessageSource`／`SystemMessageSource` union，另有 `createTavernGreetingMessage`。 |
| `packages/session/session-persistence-jsonl/src/storage.ts` | +122/-6 | 带 generation 检查的 `truncateTo` 与 `SessionTruncationConflictError`。物理截断属于后端约定。 |
| `packages/session/session-persistence-jsonl/src/index.ts` | +61/-4 | 暴露 truncate 接口与 generation。 |
| `packages/session/session-persistence/src/handle.ts`, `errors.ts` | +41 | 每个后端共享的截断冲突错误与句柄约定。 |
| `packages/session/session-format-catalog/src/message-projections.ts` | +5/-1 | 静态目录必须列出 tavern 投影。 |

### 本可做成插件，但目前位于上游

这些是同步必须预期的冲突面。每一条都点明了它所折损的规则。

| 文件 | 行数 | 折损的规则 | 外置需要什么 |
|---|---|---|---|
| `packages/core/agent-loop/src/agent.ts` | +151/-21 | "Plugins, not loop changes" | swipe / continue / 普通结算分支位于循环体内。一个携带结算目标的全新 `agent/settle` waterfall 可以让循环只暴露事实，由插件决定事件。 |
| `packages/core/agent/src/runtime-types.ts` | +32/-2 | 核心表面上承载业务类型 | `TavernStepSettlementTarget` 与新的 `agent/assemble-request` waterfall。waterfall 本身是正当的扩展点；以 tavern 命名的类型不是。 |
| `packages/core/agent/src/types.ts` | +14 | — | `tavern-trigger` MessageSource。这一条是合规的声明合并。 |
| `packages/api/session-controller/src/tavern-commands.ts` | +732 | "Keep business rules in their own package" | 八个 `execute*` 命令作为控制器内的新文件。它们可以是一个独立插件，把 `@Remote` 方法注册进同一个 typert 命名空间。 |
| `packages/api/session-controller/src/types.ts` | +143 | 同上 | 八组 request/value 对与 `session/tavern-target-not-found`。 |
| `packages/api/session-controller/src/index.ts` | +76/-1 | 同上 | 八个 `@Remote` 声明与新的 `api-session/workspace-attached` 事件。 |
| `packages/api/session-controller/src/commands.ts` | +69 | 同上 | 命令委派。 |
| `packages/api/session-controller/src/client/**` | +206/-13 | — | `ctx.sessions.tavern` 上的 `TavernClientActions`。 |
| `packages/client/ui-chat/src/client/chat/TavernNodes.tsx` | +539 | 客户端导出与分层纪律 | 上游新增文件。节点键已经使用声明合并，因此该文件可以放在 `packages/tavern/client-ui`。 |
| `packages/client/ui-chat/src/client/conversation-nodes/tavern.ts` | +455 | 同上 | 三个 `ConversationNodeDefinition` 与 `TavernFloorProjector`。 |
| `packages/client/ui-chat/src/client/chat/AssistantMarkdown.tsx` | +97/-2 | "A feature plugin MUST NOT runtime-import another feature plugin" | 从领域引擎导入 `sanitizeTavernRichContent`。该 sanitizer 浏览器安全且无状态，因此应归入共享的静态所有者。 |
| `packages/client/ui-chat/package.json` | +1 | 同上 | 声明 tavern 领域引擎为依赖。 |
| `packages/client/tsdown.client.ts` | +1/-1 | 构建门禁侵入 | `INLINE_SAFE` 加入 tavern 子路径，使该导入通过纯净度门禁。 |
| `packages/client/ui-chat/src/client/locale.ts` | +208 | — | 八个 locale 下共 24 个 `tavern.*` 键。 |
| `packages/client/ui-chat/src/client/chat/MessageItem.tsx`, `TurnTailNodeView.tsx`, `register-node-renderers.ts` | +99/-12 | — | tavern 节点的渲染器接线。 |
| `packages/bundle/base/cordis.patch.yml`, `packages/bundle/web-app/cordis.patch.yml` | — | 仅装配 | 挂载三个 tavern 插件并禁用 `ui-brand-official`、`ui-deliverables`、`ui-goal`、`ui-plan`。合并概率最高，语义权重最低。 |

### 门禁与脚本改动

`scripts/plugin-entry-existing-exports.ts` 记录了 fork 新增的上游导出（`buildSwipeForkSeed`、四个 tavern 投影、`createTavernGreetingMessage`）；`scripts/verify-package-readme-model-experience.ts` 记录了两项经审计的 Model Experience 分类。二者都是同步时必须重新核对的白名单增补。

## 曾考虑的替代方案

**只把清单留在交接文档里。** 工作区根目录的 `AGENTS.md` 记录了 fork 的状态，但该文件位于仓库之外，不属于任何评审的一部分。同步发生在仓库内部，所以清单必须位于冲突发生的地方。

**把每处上游改动都标为「必须改上游」，让未来的同步自行重新发现其余部分。** 这会丢掉同步真正需要的区分：闭合 union 的改动必须手工重新套用，而 agent-loop 分支是可以靠从插件意图重新推导分支来解决的合并冲突。把两者混为一谈会让两边都更难处理。

**在这一轮就把插件形状的改动外置。** 把 agent-loop 结算、session-controller 命令与 ui-chat 节点移出上游会消除大部分冲突面，但那是在 13,800 行未提交工作之上做架构变更——没有远端，只有一个回滚点。清单记录目标，以便该变更可以在已提交的树上规划。

## 后果

与上游的同步现在可以规划，而不是被撞见。不可避免的一组是 11 个文件；插件形状的一组是 14 个文件，约 2,900 行改动，主要来自 `tavern-commands.ts` (732)、`TavernNodes.tsx` (539)、`tavern.ts` (455) 与 `agent.ts` (151)。

fork 仍然没有远端，因此这些都没有异地备份。只有存在可据以同步的带标签提交时，这份清单才有用。

这里记录了两处改动作为已接受的技术债而非已修复：`agent/assemble-request` 钩子是 tavern 所依赖的上游扩展点，`packages/client/tsdown.client.ts` 带有一项 tavern 特有的纯净度门禁放行。只要上游改动同样的行，二者都会冲突。
