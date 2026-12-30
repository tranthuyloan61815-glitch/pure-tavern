---
description: "The Pure Tavern roleplay engine: SillyTavern prompt assembly, recursive World Info, regex scripts, MVU variable state, background settlement, and owner-authenticated asset routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-domain-engine

English | [中文](README.zh.md)

## Summary

Use `dsh-tavern-domain-engine` to turn a bound character card into a model request and to settle the variable state a roleplay reply implies. The plugin provides `ctx.tavern` and hooks four points: it assembles the outbound prompt on `agent/assemble-request`, applies preset sampling parameters on `agent/request`, commits inline `<UpdateVariable>` commands on `agent/turn-stopping`, and binds a scenario's default card when a workspace attaches. It also mounts owner-authenticated `/api/tavern/*` routes and two tool sets. Prompt assembly keeps a stable prefix, the conversation history, and a tail increment so provider KV caches survive across turns.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `dsh-tavern-domain-engine` after `dsh-tavern-asset-library`; it declares `tavernAssets` in its injections. The shipped base bundle mounts both.

### Injection modes

`promptMode` selects how much of the roleplay stack reaches the model. `full` injects every module the four switches allow; `high-freedom` differs from `full` only by dropping MVU variable injection; `minimal` keeps the persona and the conversation history — including system messages another plugin committed to the log — and forces off World Info, preset entries, posture, guides, memories, cast, and the narrative damper. The four switches — `injectWorldInfo`, `injectPreset`, `injectPosture`, `injectGuides` — apply in `full` and `high-freedom` and are overridden in `minimal`.

`mvuInjectMode: 'display-only'` keeps MVU settlement running and written to the session log while withholding the variable summary from the prompt, so the state panel still works without the variables steering the prose.

### Settle a turn

After an assistant floor lands, `agent/turn-stopping` parses `<UpdateVariable>` and `<mvu>` blocks, applies them to the current variable tree, and appends `tavern/state-committed` with the new variables, a summary, and a per-path diff. A command it cannot apply — an out-of-range array index, an unwritable path, an unsafe path — is recorded in `rejected` and logged instead of producing a diff entry that never took effect. When `autoCandidates` is on, the same hook starts background candidate generation.

### Read and write session state

The `/api/tavern/*` routes require an owner principal. `/ai/assist` refuses bodies carrying `llmConfig`, `baseUrl`, `apiKey`, or `endpoint` so browser callers cannot redirect model requests. `GET /api/tavern/sessions/:id/export-story` writes Markdown and drops `<system-reminder>` blocks and turn-timing lines.

Requests over 15 MiB return HTTP 413 except for these imports: PNG and CHARX cards allow 30 MiB per file (41 MiB for the JSON body with Base64), scenario bundles allow 32 MiB, and library backups allow 64 MiB. The server checks both declared and received bytes. Plain JSON cards still use the 15 MiB limit.

### Use the tool sets

`creator-tools` exposes nine tools for authoring cards, World Info books, regex rules, story scripts, and published scenarios; `history-recall-tools` exposes two read-only recall tools. Both are separate function plugins mounted by name from a preset.

Roleplay sessions run under the `standard` preset or no preset and receive only the tavern tools: the service hides the globally mounted harness tools `working_directory` and `analyzeImage` from each roleplay agent through `agent.ctx.tools.restrict`. Coding presets and `scenario-creator` keep the harness catalog, and the tavern's own tools stay visible to roleplay.

## Understand the implementation

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `TavernDomainService`, the four lifecycle hooks, and HTTP mounting |
| [`src/prompt-assembler.ts`](src/prompt-assembler.ts) | Outbound prompt assembly, token-budget trimming, auto-recall, prompt inspection, and single-leading-system normalization |
| [`src/prompt-helpers.ts`](src/prompt-helpers.ts) | Transcript slicing, single-leading-system normalization, and outbound prompt preview formatting (extracted from `prompt-assembler.ts`) |
| [`src/session-state.ts`](src/session-state.ts) | Single-pass session event resolvers, asset loaders, MVU projection/commit builders, and floor message helpers |
| [`src/prompt-budget.ts`](src/prompt-budget.ts) | Author's Note interval evaluation and token-budget trimming for history, World Info, and memories |
| [`src/mvu-engine.ts`](src/mvu-engine.ts) | MVU command parsing (including `[initvar]`/`[mvu_update]` and `$.` paths), safe path traversal, application, and diffing |
| [`src/mvu-rules.ts`](src/mvu-rules.ts) | MVU constraints, threshold milestones, floor-aligned timeline extraction, and immutable snapshot revert |
| [`src/world-info.ts`](src/world-info.ts) | Recursive World Info evaluation with sticky, cooldown, and delay timing |
| [`src/preset-engine.ts`](src/preset-engine.ts) | Preset slot compilation, sampling overrides, World Info merge, narrative damper |
| [`src/regex-engine.ts`](src/regex-engine.ts) | SillyTavern regex script execution by placement with ReDoS catastrophic-backtracking guard |
| [`src/macro-slash.ts`](src/macro-slash.ts) | Template scanning, scoped `{{if}}` resolution, expansion order, and STscript commands (including `/an` and group commands) |
| [`src/macro-templates.ts`](src/macro-templates.ts) | Evaluates scoped `{{if}}` blocks and Mini-EJS expressions without executing template code (extracted from `macro-slash.ts`) |
| [`src/macro-registry.ts`](src/macro-registry.ts) | One handler per macro, variable-shorthand expressions, dice, and comparison |
| [`src/st-template.ts`](src/st-template.ts) | Sandboxed display-layer ST template engine (`{{#when}}`, `{{#each}}`, deterministic dice, prototype-pollution guards) |
| [`src/sandbox-eval.ts`](src/sandbox-eval.ts) | Read-only macro / ST template / regex / HTML sanitization sandbox evaluator |
| [`src/sanitizer.ts`](src/sanitizer.ts) | Separates Markdown from card HTML, sanitizes the HTML, and extracts style blocks |
| [`src/sanitizer-css.ts`](src/sanitizer-css.ts) | Filters CSS declarations, scopes selectors, and supplies contrasting text colors |
| [`src/history-bm25.ts`](src/history-bm25.ts) | Zero-dependency CJK+Latin BM25 history search with per-session cache slots |
| [`src/group-chat.ts`](src/group-chat.ts) | Multi-character group room speaker director (round-robin, natural weighted, manual, random) |
| [`src/swipe-diff.ts`](src/swipe-diff.ts) | Browser-safe sentence/line swipe diff engine |
| [`src/cast-profile.ts`](src/cast-profile.ts) | Incremental NPC cast profiles, relationship stages, and in-scene selection |
| [`src/writing-skills.ts`](src/writing-skills.ts) | Per-scene writing skills (6 built-ins + custom) dynamic matching |
| [`src/scenario-bundle.ts`](src/scenario-bundle.ts) | Validates and imports scenario bundles and global library backups |
| [`src/scenario-bundle-format.ts`](src/scenario-bundle-format.ts) | Defines and exports `.tavern-scenario.json` and library backups |
| [`src/story-exporter.ts`](src/story-exporter.ts) | Clean Markdown / TXT story exporter |
| [`src/theme-presets.ts`](src/theme-presets.ts) | Curated visual theme presets and custom CSS sanitizer |
| [`src/background-runner.ts`](src/background-runner.ts) | Single-pass aftermath (MVU/posture/cast/candidates), auto-seeded cast discovery, early chapter summaries, and configurable World Info prescreening |
| [`src/background-helpers.ts`](src/background-helpers.ts) | Background LLM minimum-reasoning resolution, cast update/discovery helpers, and cached transcript extraction (extracted from `background-runner.ts`) |
| [`src/http-routes.ts`](src/http-routes.ts) | Checks owner access and sends `/api/tavern/*` requests to [route handlers](src/routes/) |
| [`src/routes/asset-cards.ts`](src/routes/asset-cards.ts) | Character card create, import, edit, and export route handlers |
| [`src/routes/session-story.ts`](src/routes/session-story.ts) | Session story export, history search, background task, and diagnostic route handlers |
| [`src/routes/preset-input.ts`](src/routes/preset-input.ts) | Reads preset prompts, sampling parameters, and World Info settings |
| [`src/creator-tools.ts`](src/creator-tools.ts) | Scenario & card authoring tool set (with `src/creator-tools-helpers.ts`) |
| [`src/creator-tools-authoring.ts`](src/creator-tools-authoring.ts) | Six asset-writing tools for cards, World Info books, regex rules, story scripts, writing skills, and original restore (extracted from `creator-tools.ts`) |
| [`src/history-recall-tools.ts`](src/history-recall-tools.ts) | Read-only history floor and state recall tool set |
| [`src/preset-ids.ts`](src/preset-ids.ts) | Shared `scenario-creator` Agent Preset id |

### Prompt structure

`assembleTavernMessages` builds three regions in order. The stable prefix carries the frozen player profile and `before_char` World Info. The history is the folded surface transcript with MVU protocol blocks stripped from assistant turns and macro and regex rewriting applied. The tail increment carries guides, posture, the scenario block, memories, cast, MVU variables, and the narrative damper. Story instructions that come after the history (post-history preset slots, card post-history instructions, the narrative damper, and regenerate or continue notes) are delivered as trailing `user`-role turns, never as system messages after the conversation: strict gateways such as WorkBuddy/Tencent accept only one leading system message and turn any later system instruction into an upstream content refusal. For the same reason an `at_depth` World Info entry keeps its requested depth, but an entry authored with `role: 'system'` is delivered as a `user`-role instruction instead of injecting another system message into the middle of the history.

`buildSlicedTranscript` applies edits and swipe changes before slicing history. A rewrite uses earlier floors and, with guidance, the draft.

A continuation includes the current draft. Ordinary steps use all visible floors.

Assembly drops empty leading system messages, merges the rest of the prefix, and adds a user trigger if only system messages remain.

Story export, summaries, and history search retain edited player floors. Only active greeting edits change initial variables.

### Background settlement

Settlement and candidates require the same active floor, swipe, and revision. A manual variable update skips only the duplicate MVU write. The latest assistant floor keeps posture and action suggestions separately for each swipe. Switching to an unsettled swipe clears both until results arrive. Records without a swipe index serve only as a fallback for swipe 0.

Concurrent chapter summaries share a request within one live session. The next chapter starts after the last floor included in the prompt. After rollback the prompt excludes summaries that extend beyond visible floors or no longer match their recorded source. Notes and pinned memories remain available.

`waitForSettlement(sessionId, 8000)` is awaited before every prompt assembly, so the next request sees the previous turn's variables. Every background write re-reads the log and compares the target floor and swipe index through `isFloorTargetStillCurrent`, so a floor that was rolled back or switched mid-flight is never overwritten. `prescreenWorldInfo` asks the background model to narrow a World Info set larger than twelve enabled non-constant entries and degrades to the full set on a four-second timeout.

## Model Experience

### Dynamic roleplay prompt

#### What the model sees

A leading system message (one structured message when the preset merges system slots) carrying the enabled preset slots, the frozen player profile, activated World Info entries in their `before_char`/`after_char`/`before_an`/`after_an`/`at_depth` buckets, and the conversation history with MVU protocol blocks removed. After the history come trailing user-role instructions carrying post-history preset slots, the card's post-history instructions, ongoing guides, character posture, the scenario synopsis, the top memories and cast profiles, the current MVU variable summary, and the narrative damper instruction. In `full` and `high-freedom` the leading system message also carries the card's `system_prompt`, and it always carries the system and developer messages other plugins committed to the log. Host runtime snapshots injected as user messages (`runtime-context` and `time-context`) are skipped in roleplay history: they stay in the durable session log but do not reach the roleplay model as story turns. The web bundle also disables the coding file-reference guidance (`deliverable-file-references`), so no harness-produced system prompt section remains in a roleplay request.

##### Tail increment

```markdown
[Ongoing Direction]
Keep the scene in the candlelit cellar.

[Active Cast Profiles]
- Elena: innkeeper, dry wit (clipped, formal)
```

#### Token effect

Every enabled module adds tokens to the request. The assembled prompt is rebuilt each step and is not written to the session log, so replaying the log reproduces the durable messages but not the dynamic blocks. `promptMode: 'minimal'` removes the World Info, preset, guide, posture, memory, cast, damper, and card `system_prompt` contributions; `high-freedom` removes only the MVU variable summary.

#### KV Cache effect

The stable prefix and the history precede every per-turn block, so a turn that changes only guides, posture, MVU variables, or the damper leaves the prefix cacheable. Three mechanisms break that for a given turn: a `before_char` World Info entry that activates or deactivates rewrites the prefix, an `at_depth` entry splices into the middle of the history, and a `{{random::}}`, `{{pick::}}`, or `{{time}}` macro rewrites history text each call. A scoped `{{if}}` resolves before those passes and expands only its taken branch, so an untaken branch leaves no trace in the prefix.

### Scenario authoring tools

#### What the model sees

Nine tools — `tavern_read_session_materials`, `tavern_list_assets`, `tavern_upsert_character_card`, `tavern_upsert_worldbook`, `tavern_upsert_regex`, `tavern_import_story_script`, `tavern_publish_scenario`, and the recall pair — with JSON schemas describing each asset field and, for regex rules, the SillyTavern placement numbers.

#### Token effect

Each tool schema is present for the whole authoring session; a tool result returns the saved asset's id, name, and entry summary rather than the full stored text.

#### KV Cache effect

The tool schemas and the authoring persona are stable for the session, so a long authoring conversation keeps the system prefix cached.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits describe current engine behavior, not a task backlog.

- **The dynamic prompt is not reconstructable from the session log** — assembly runs on `agent/assemble-request` and returns messages without appending events, so a replay reproduces the durable conversation but not the World Info, preset, guide, or MVU blocks that were actually sent.
- **World Info sticky and cooldown windows count completed floors, not assembly calls** — a turn that calls tools assembles the prompt once per step, and the windows are measured against the number of assistant floors the log holds, so the same turn re-assembling keeps its window and a restart reproduces it from the logged `tavern/world-timed-state`.
- **An inherited system message is re-sent on every step** — a system or developer message another plugin committed to the log is carried into each roleplay request as standing context, so a long conversation pays for it repeatedly.
- **Only the newest turn may assign variables through a macro** — `{{.counter++}}` in an older message expands read-only, because a multi-step turn assembles the same history on every step and an assignment there would apply once per step.
- **A macro variable assignment commits as a `tavern/state-committed` event** — `{{.counter++}}` cannot edit the derived snapshot, so the expansion reports its mutations and the caller appends them. A card that assigns during prompt assembly therefore changes durable state, and replaying the log reproduces it.
- **A global variable cannot be written through a macro** — Pure Tavern's MVU variables are one session-scoped tree, so there is no cross-session store to commit `{{$g = 7}}` into. Reads, comparisons, and the `getglobalvar` family work; a global assignment is refused rather than landing in the session tree, where it would change what the next read of `$g` returns.
- **SillyTavern's macro language is covered except its extension points** — scoped `{{if}}` with `!` inversion, `.var`/`$var` shorthands, nested conditions, and ST's `''`/`false`/`0`/`off` falsy set; the fifteen variable operators including the assign variants; comparison macros; the `setvar`/`addvar`/`incvar`/`decvar`/`deletevar`/`hasvar`/`getvar`/`getvarkey`/`setvarkey` family with their global read counterparts; `\{{` escaping; `{{//}}` comments; and the `space`/`newline`/`noop` utility macros. Not covered: pre/post processors, runtime dynamic macros, macro aliases, and argument type validation, which SillyTavern's engine provides as extension points. `{{each}}` is not among them — SillyTavern 1.19.1 does not register it either.
- **Card-provided HTML is sanitized, not sandboxed** — `sanitizeTavernRichContent` scopes CSS and strips active content, but the rendered panel still shares the page's DOM.

-----

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
