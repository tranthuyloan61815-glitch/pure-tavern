# Pure Tavern

English | [中文](tavern.zh.md)

Pure Tavern is the SillyTavern-compatible roleplay capability inside DSH: a character card bound to a session produces a model request, the reply's inline variable commands settle into durable state, and the browser panels edit both. It is a [capability seam](../capability-seams.md) with three roles — the asset repository ([dsh-tavern-asset-library](../../packages/tavern/asset-library), `ctx.tavernAssets`), the domain engine ([dsh-tavern-domain-engine](../../packages/tavern/domain-engine), `ctx.tavern`), and the browser panels ([dsh-tavern-client-ui](../../packages/tavern/client-ui)). The asset library stores; the engine decides what the model sees; the browser edits. Package contracts: [asset library](../../packages/tavern/asset-library/README.md), [domain engine](../../packages/tavern/domain-engine/README.md), [client UI](../../packages/tavern/client-ui/README.md).

Source: [`packages/tavern/domain-engine/src/index.ts`](../../packages/tavern/domain-engine/src/index.ts)

## Session events

Pure Tavern owns fourteen `tavern/*` event types in `SessionEventMap`, declared in [`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts). One of them, `tavern/greeting`, is a surface event: it embeds an assistant message directly and never cites `sourceEventSeqs`.

| Event | Payload | Written by |
|---|---|---|
| `tavern/card-bound` | card id, revision, greetings, preset, World Info and regex ids | `executeBindCard`, classic-chat import, workspace auto-bind |
| `tavern/greeting` | card id, greeting index, immutable assistant message | card binding and rebinding |
| `tavern/swipe-added` | target floor, swipe index, turn, step, activate flag, message | agent-loop regenerate settlement, classic-chat import |
| `tavern/swipe-selected` | target floor, swipe index, message | `executeSelectSwipe`, rebinding, fork seed |
| `tavern/message-edited` | target floor, swipe index, editor, message | `executeEditMessage`, agent-loop continue settlement |
| `tavern/state-committed` | target floor, turn, swipe index, variables, summary, changes | MVU settlement — foreground, background, and manual |
| `tavern/guide-updated` | guide list, timestamp | `PUT /api/tavern/sessions/:id/guide` |
| `tavern/player-updated` | player name, timestamp | `PATCH /api/tavern/sessions/:id/player-name` |
| `tavern/candidates-ready` | target floor, candidate list, guidance | background candidate generation |
| `tavern/posture-updated` | target floor, summary, character postures | background settlement |
| `tavern/background-status` | target floor, task, status, error | background task start, completion, and failure |
| `tavern/settings-updated` | behavior toggles, injection mode and switches, background model | `PATCH /api/tavern/sessions/:id/settings` |
| `tavern/world-timed-state` | turn, per-entry sticky/cooldown deadline turns, timestamp | `agent/assemble-request` (`onTimedState` callback) |
| `tavern/floor-speaker` | target floor, swipe index, speaker card id, speaker card name snapshot | `agent/turn-stopping` (group chat speaker tracking) |

Three of these carry a [message projection](../../packages/core/session/src/tavern-projections.ts): `tavern/swipe-added`, `tavern/swipe-selected`, and `tavern/message-edited` rewrite an existing floor's model-visible message without changing its sequence position. A projection throws when its decision does not fit the history — a negative swipe index, a target absent from the surface, a floor type that cannot carry a swipe, or a message whose role disagrees with the target floor.

## One turn

1. The user submits a message; the session appends `user/message`.
2. `agent/assemble-request` runs. A session on the `scenario-creator` preset returns the base messages untouched. Otherwise the engine awaits `waitForSettlement(sessionId, 8000)` so the previous turn's variables are committed, then resolves the bound card, preset, merged World Info entries, and regex rules.
3. `assembleTavernMessages` slices the transcript by settlement kind, evaluates World Info against the recent history, derives the MVU projection, and returns a stable prefix, the rewritten history, and a tail increment. The assembled messages are returned to the loop and are not appended to the session log.
4. `agent/request` layers the bound preset's `temperature`, `maxTokens`, and `stop` over the selected route without changing provider or model.
5. The model replies; the loop settles the output as `assistant/message`, `tavern/swipe-added`, or `tavern/message-edited` according to the step's settlement target.
6. `agent/turn-stopping` parses the floor's inline MVU commands, appends `tavern/state-committed`, advances a bound story script's cursor on a forward floor, and starts background settlement plus candidate generation.

## Settlement kinds

`TavernStepSettlementTarget` in [`packages/core/agent/src/runtime-types.ts`](../../packages/core/agent/src/runtime-types.ts) names the three ways a step can settle:

| Kind | Transcript slice | Result event |
|---|---|---|
| ordinary | whole folded surface | `assistant/message` |
| `swipe` | events before the target floor | `tavern/swipe-added` |
| `continue` | events through the target floor | `tavern/message-edited` |

A swipe that carries revision guidance also folds the target floor through, so the model sees the draft it is revising. A continue step appends a system instruction quoting the tail of the floor being continued. When a slice would contain only system messages, assembly appends a user trigger so the provider never receives a message-less request.

## Variable state

MVU variables are a JSON tree. `[initvar]` blocks in World Info entries supply the initial values, and `<UpdateVariable>` or `<mvu>` blocks in a reply carry the commands. Paths accept both `/a/b` and `a.b` forms, reject `__proto__`, `constructor`, and `prototype`, and are bounded to 1024 characters and 32 segments. Array writes may not create holes.

`deriveSessionMvuProjection` rebuilds the current variables by replaying `tavern/state-committed` in order, skipping a commit whose `swipeIndex` no longer matches the floor's active branch. This is what makes a rollback or a swipe switch drop the state that belonged to the abandoned branch.

## Background tasks

Settlement and candidate generation run off the foreground path, serialized per session. Every write re-reads the log and compares the target floor and swipe index against the latest assistant floor before appending, so a floor that was rolled back or switched mid-flight is never overwritten by a stale task.

World Info sets with more than twelve enabled non-constant entries are prescreened by the background model; the prescreen degrades to the full set on a four-second timeout.

## Related documentation

- [Pure Tavern package map](../../packages/tavern/README.md) — the three packages and their service edges.
- [Session persistence subsystem](persistence.md) — the event log these events are appended to.
- [Conversation reference](conversation.md) — how the chat surface renders the floors these events produce.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxtavern--taverndomainservice"></a>

### `ctx.tavern` — `TavernDomainService`

Cordis service integrating SillyTavern prompt orchestration, MVU settlement, and asset routes natively into DSH's event-sourced session & agent lifecycle.

Source: [`packages/tavern/domain-engine/src/index.ts`](../../packages/tavern/domain-engine/src/index.ts)

<a id="ctxtavernassets--tavernassetlibraryservice"></a>

### `ctx.tavernAssets` — `TavernAssetLibraryService`

Cordis Service exposing the local SillyTavern asset store (`cards`, `presets`, `worldbooks`, `regex`, `themes`, `quickReplies`, `scripts`, `memories`, `cast`, and `userProfile`).

Source: [`packages/tavern/asset-library/src/index.ts`](../../packages/tavern/asset-library/src/index.ts)
<!-- END GENERATED cordis-surface -->
