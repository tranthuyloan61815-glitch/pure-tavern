# Agent Note: Pure Tavern macro and asset semantics that diverge from SillyTavern

Status: implemented

English | [中文](2026-12-09-pure-tavern-macro-asset-semantics.zh.md)

## Problem

Pure Tavern evaluates SillyTavern's macro language and stores its cards, but it runs on a session log and a prompt-assembly pipeline that SillyTavern does not have. Several places where the two look alike are not: a SillyTavern rule carries placements that name channels Pure Tavern does not implement, a SillyTavern variable assignment mutates a store in place where Pure Tavern derives its variables from committed events, and a SillyTavern asset path is one a card may name freely. Copying the upstream behavior verbatim produced rules that never ran, assignments that replayed on every assembly step, and prompts that could not show a macro example without the example resolving.

Twenty-nine rounds of defect work converged on four decisions about how these two systems meet. Each one is a place where following SillyTavern exactly is wrong for Pure Tavern, so each needs its rationale where a later change will see it.

## Decision

### The prompt stage matches every SillyTavern placement, not one number

`applyTavernRegex` takes the placement a caller is running at. Prompt assembly passes `TAVERN_PROMPT_PLACEMENT` (100), a value outside SillyTavern's number space on purpose so an imported rule can never claim it.

The executor originally required a rule's placement list to contain the caller's value exactly. An imported rule carries SillyTavern's own numbers, so no imported rule ever matched and every card's embedded regex scripts were inert. The prompt stage now matches any SillyTavern target plus the Pure Tavern one. A specific stage still filters exactly, so the preview and the creator tools are unaffected.

### A display rule migrates without SillyTavern's channel flags

SillyTavern migrates `MD_DISPLAY` (0) on load by dropping the placement, widening it to every live target, and setting `markdownOnly` and `promptOnly` — because it has a display channel that runs such a rule. Pure Tavern has only the prompt channel, and its executor skips a `markdownOnly` rule whenever the caller is assembling a prompt, which is every caller. Carrying the flags over made every display rule a no-op. The migration drops the placement and widens it, and leaves the flags as the card wrote them.

### Only the newest turn may assign through a macro

A macro assignment cannot edit the derived variable snapshot, so `expandDynamicMacros` collects MVU commands and the assembler hands them to the caller, which appends a `tavern/state-committed` event. The projection reads the whole current state rather than truncating at the anchor floor, so a commit that already landed for that floor is not dropped.

A turn that calls tools assembles the prompt once per step. Letting every history message collect mutations re-applied an older `{{.counter++}}` on each step. Only the newest transcript message passes the mutation list; older turns and the card's static `system_prompt` expand read-only.

A global assignment through `$` is refused. Pure Tavern's variables are one session-scoped tree, so there is no cross-session store to commit into and writing there would change what the next read of `$name` returns. Reads and comparisons work.

### Asset writes queue on the store instance, and a derived stem refuses a collision

`safeId` is lossy, so two different source ids can derive one file. Every upsert that derives its id now rejects a write that would land on another record's stem; records keep the source id they were written under, and one written before that field existed falls back to its stem.

Read-modify-write cycles for memory, cast, and card files queue per file on the store instance that owns them. Card import, delete, and restore share one cycle keyed by the card id, so a delete cannot race an import's baseline write and leave a backup that restores a removed card.

An unclosed block, an unbalanced tag, and an unparsable asset each degrade locally rather than disabling what surrounds them: the tree builder keeps blocks that already paired, the preview stripper pairs nested braces in a tag's argument, and a directory listing skips an unparsable file while an id lookup still reports it.

## Alternatives considered

**Match SillyTavern's placement numbers exactly and require imported rules to carry the Pure Tavern value.** This is what the executor did first, and it made every imported card's regex scripts dead rules. The prompt stage is a stage, not a target; requiring a card author to know a Pure Tavern-specific number would make compatibility a property of the card rather than of the importer.

**Carry SillyTavern's `markdownOnly` + `promptOnly` migration verbatim.** It is the faithful reading of the upstream migration and it made every display rule a no-op, because the flags describe a channel Pure Tavern does not have. The flags are left as the card wrote them instead.

**Let every history message collect macro mutations.** That is what a single-pass expander does naturally, and it re-applied an older assignment on every step of a tool-calling turn. The newest-turn rule costs one index comparison and keeps the durable effect equal to what the card wrote.

**Serialize asset writes with a lock directory on disk.** `mkdir` claims a name atomically, so it would also serialize two store instances and two processes. It lost writes under the full suite's parallel load and a crash could strand the directory, leaving that file unwritable until someone removed it by hand. Production builds one store per asset root, so the instance queue covers what actually runs; two instances at one root is not a supported shape.

**Add a `sendDate` field to `TavernImportMessageInput` so the asset library's JSONL parser can carry it.** The import path turns each message into events in order and never reads a timestamp, so the field would have widened a cross-package API for a value nothing consumes. The client delegates to the library parser and maps its normalized messages onto the RPC shape, which removed the duplicate parser that had drifted in the first place.

## Consequences

A card's regex scripts run at the prompt stage whatever SillyTavern placement they carry, and a display rule runs there too. A prompt can show an escaped `{{if}}` example beside a working conditional without the example resolving or disabling its neighbour.

A macro assignment takes effect once per turn rather than once per assembly step, and the commit it produces is a durable event a replay reproduces. A global assignment is refused rather than silently landing in the session tree.

Asset ids that would collide on a derived stem are rejected instead of overwriting, and concurrent writes to one file cannot lose an update within a store. Two store instances at one root can still interleave, and that is recorded as unsupported rather than defended.

The placement stage semantics, the newest-turn rule, and the stem guard each have direct tests. The routes that reject an invalid request field are covered for presets, themes, regex rules, and the profile, including a control that an absent field is not an invalid one.
