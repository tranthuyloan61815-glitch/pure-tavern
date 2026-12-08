# Agent Note: Pure Tavern upstream invasion inventory

Status: implemented

English | [中文](2026-12-08-pure-tavern-upstream-invasion-inventory.zh.md)

## Problem

Pure Tavern is a roleplay product built on a fork of DeepSeek Harness `0.2.2-rc.5`. Three new packages under `packages/tavern/` hold most of its code, but the feature also edits upstream packages: session event types, message projections, agent-loop settlement, LLM message sources, session-controller commands, and chat node renderers. A fork with no remote and a single baseline commit carries that divergence silently — nothing in the tree says which upstream edits are unavoidable, which could have been plugins, or how much each one will conflict when the fork next syncs. A future merge then discovers the conflict set by failing, with no record of what each edit was for.

## Decision

This note is the inventory. Every upstream file Pure Tavern changed is listed below with its classification and the reason it lives there.

### Cannot be externalized

These edit closed unions or core semantics that declaration merging cannot extend.

| File | Lines | Why upstream |
|---|---|---|
| `packages/core/session/src/types.ts` | +169 | `SessionEventMap` carries twelve `tavern/*` events; `SurfaceEventType` gains `tavern/greeting`; `SurfaceIntent` forbids `sourceEventSeqs` on it. `SurfaceEventType` is a closed union. |
| `packages/core/session/src/known-event-types.ts` | +15 | Registers the twelve event types and the three projection-bearing ones, so a missing projection is still detected. |
| `packages/core/session/src/surface.ts` | +11/-4 | `SURFACE_EVENT_TYPES` and `deriveEventMessage` learn `tavern/greeting`; `planSurfaceEvent` and `_assertProjections` fall back to the builtin tavern projections. |
| `packages/core/session/src/fork.ts` | +38 | `TavernSwipeForkSelection` and `buildSwipeForkSeed` append `tavern/swipe-selected` to a fork seed. Seed construction is core. |
| `packages/core/session/src/index.ts` | +61/-7 | `SessionStore.forkAt` accepts a swipe selection; `assertMessageEventShape` admits the `tavern-greeting`, `tavern-edit`, and `tavern-import` sources. |
| `packages/core/session/src/tavern-projections.ts` | +156 | New: the three message projections and `findBuiltinTavernProjection`. |
| `packages/llm/llm/src/message.ts` | +68/-4 | Three MessageSource variants join the closed `AssistantMessageSource`/`SystemMessageSource` unions, plus `createTavernGreetingMessage`. |
| `packages/session/session-persistence-jsonl/src/storage.ts` | +122/-6 | `truncateTo` with generation checks and `SessionTruncationConflictError`. Physical truncation is a backend contract. |
| `packages/session/session-persistence-jsonl/src/index.ts` | +61/-4 | Exposes the truncate surface and generation. |
| `packages/session/session-persistence/src/handle.ts`, `errors.ts` | +41 | The truncation conflict error and handle contract every backend shares. |
| `packages/session/session-format-catalog/src/message-projections.ts` | +5/-1 | The static catalog must list the tavern projections. |

### Could be plugins, but currently live upstream

These are the conflict surface a sync must expect. Each names the rule it bends.

| File | Lines | Rule bent | What externalizing would take |
|---|---|---|---|
| `packages/core/agent-loop/src/agent.ts` | +151/-21 | "Plugins, not loop changes" | The swipe / continue / ordinary settlement branches live in the loop body. A new `agent/settle` waterfall carrying the settlement target would let the loop expose the fact and a plugin decide the event. |
| `packages/core/agent/src/runtime-types.ts` | +32/-2 | Business type on a core surface | `TavernStepSettlementTarget` and the new `agent/assemble-request` waterfall. The waterfall itself is a legitimate extension point; the tavern-named type is not. |
| `packages/core/agent/src/types.ts` | +14 | — | The `tavern-trigger` MessageSource. This one is a compliant declaration merge. |
| `packages/api/session-controller/src/tavern-commands.ts` | +732 | "Keep business rules in their own package" | Eight `execute*` commands as a new file inside the controller. They could be a separate plugin registering `@Remote` methods into the same typert namespace. |
| `packages/api/session-controller/src/types.ts` | +143 | Same | The eight request/value pairs and `session/tavern-target-not-found`. |
| `packages/api/session-controller/src/index.ts` | +76/-1 | Same | The eight `@Remote` declarations and the new `api-session/workspace-attached` event. |
| `packages/api/session-controller/src/commands.ts` | +69 | Same | Command delegation. |
| `packages/api/session-controller/src/client/**` | +206/-13 | — | `TavernClientActions` on `ctx.sessions.tavern`. |
| `packages/client/ui-chat/src/client/chat/TavernNodes.tsx` | +539 | Client export and layering discipline | New file upstream. The node keys already use declaration merging, so the file could live in `packages/tavern/client-ui`. |
| `packages/client/ui-chat/src/client/conversation-nodes/tavern.ts` | +455 | Same | Three `ConversationNodeDefinition`s and `TavernFloorProjector`. |
| `packages/client/ui-chat/src/client/chat/AssistantMarkdown.tsx` | +97/-2 | "A feature plugin MUST NOT runtime-import another feature plugin" | Imports `sanitizeTavernRichContent` from the domain engine. The sanitizer is browser-safe and stateless, so it belongs in a shared static owner. |
| `packages/client/ui-chat/package.json` | +1 | Same | Declares the tavern domain engine as a dependency. |
| `packages/client/tsdown.client.ts` | +1/-1 | Build-gate invasion | `INLINE_SAFE` gains the tavern subpaths so that import passes the purity gate. |
| `packages/client/ui-chat/src/client/locale.ts` | +208 | — | 24 `tavern.*` keys across eight locales. |
| `packages/client/ui-chat/src/client/chat/MessageItem.tsx`, `TurnTailNodeView.tsx`, `register-node-renderers.ts` | +99/-12 | — | Renderer wiring for the tavern nodes. |
| `packages/bundle/base/cordis.patch.yml`, `packages/bundle/web-app/cordis.patch.yml` | — | Assembly only | Mounts the three tavern plugins and disables `ui-brand-official`, `ui-deliverables`, `ui-goal`, `ui-plan`. Highest merge probability, lowest semantic weight. |

### Gate and script edits

`scripts/plugin-entry-existing-exports.ts` records the fork's new upstream exports (`buildSwipeForkSeed`, the four tavern projections, `createTavernGreetingMessage`); `scripts/verify-package-readme-model-experience.ts` records two audited Model Experience classifications. Both are allowlist additions that a sync must re-check.

## Alternatives considered

**Keep the inventory only in the handover document.** The workspace root `AGENTS.md` records the fork's state, but that file sits outside the repository and is not part of any review. A sync happens inside the repository, so the inventory has to live where the conflict is.

**Mark every upstream edit as "must change upstream" and let a future sync rediscover the rest.** That loses the distinction the sync actually needs: a closed-union edit must be re-applied by hand, while an agent-loop branch is a merge conflict that can be resolved by re-deriving the branch from the plugin's intent. Collapsing the two makes both harder.

**Externalize the plugin-shaped edits in this pass.** Moving the agent-loop settlement, the session-controller commands, and the ui-chat nodes out of upstream would remove most of the conflict surface, but it is an architecture change on top of 13,800 lines of uncommitted work with no remote and one rollback point. The inventory records the target so the change can be planned against a committed tree.

## Consequences

A sync against upstream can now be planned rather than discovered. The unavoidable set is 11 files; the plugin-shaped set is 14 files carrying roughly 2,900 changed lines, dominated by `tavern-commands.ts` (732), `TavernNodes.tsx` (539), `tavern.ts` (455), and `agent.ts` (151).

The fork still has no remote, so none of this is backed up off-machine. The inventory is only useful once a tagged commit exists to sync from.

Two edits are recorded here as accepted technical debt rather than fixed: the `agent/assemble-request` hook is an upstream extension point the tavern depends on, and `packages/client/tsdown.client.ts` carries a tavern-specific purity-gate allowance. Both will conflict on any upstream change to the same lines.
