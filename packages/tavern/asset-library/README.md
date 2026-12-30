---
description: "The local SillyTavern asset repository for Pure Tavern: character card parsing, on-disk storage, and read APIs for cards, presets, World Info books, regex rules, scripts, scenarios, memories, cast, themes, quick replies, and user profiles."
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-asset-library

English | [中文](README.zh.md)

## Summary

Use `dsh-tavern-asset-library` to parse SillyTavern character cards and persist Pure Tavern assets on the local filesystem. It reads PNG (`tEXt`/`iTXt`/`zTXt`), raw JSON, and CHARX ZIP containers into one normalized card shape, computes a deterministic `cardRevisionId`, and stores every asset under a configured directory. The `ctx.tavernAssets` service exposes typed reads and writes for cards, presets, World Info books, regex rules, themes, quick replies, story scripts, scenario profiles, memories, cast, and user profiles.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `dsh-tavern-asset-library` wherever a composition needs local SillyTavern assets. The plugin provides `ctx.tavernAssets`; its `store` is a `TavernAssetStore` bound to one directory.

### Configure the storage directory

`dataDir` overrides the default `~/.dsh/tavern-assets`. The shipped base bundle passes `dshHomePath('tavern-assets')` so a profile's assets follow its `DSH_HOME`:

```text
- name: '@deepseek-ai/dsh-tavern-asset-library'
  config:
    dataDir: !!js dshHomePath('tavern-assets')
```

`Service.init` calls `ensureReady()`, which creates the directory layout and seeds a built-in default preset and theme when the library is empty.

### Import a character card

`parseCharacterCardBuffer(buf, filename)` returns a normalized `TavernParsedCard` for PNG, JSON, or CHARX, plus the avatar PNG for CHARX.

`store.importCardBuffer(buf, filename, { cardId })` accepts an explicit id. The third argument may also be the id string.

Generated ids fit 96 characters: up to 89 from the name, a hyphen, and six digest characters.

```text
const { card, avatarBuffer } = parseCharacterCardBuffer(buf, 'vesper.charx')
const record = await ctx.tavernAssets.store.importCardBuffer(buf, 'vesper.charx')
```

`cardRevisionId` is a SHA-256 prefix over the normalized `spec`, `specVersion`, `data`, and avatar bytes, so the same file always produces the same revision and a re-exported card produces a different one.

### Read and write assets

World books, presets, regex rules, themes, and quick replies get numbered suffixes when distinct names derive the same file.

Use the returned `id` for edits. Different external ids cannot overwrite each other.

`patchCastMember` merges a change under the cast file lock. It returns `null` if the member has been deleted.

The store exposes one read and one write per asset kind, all asynchronous and directory-scoped:

```text
const cards = await ctx.tavernAssets.store.listCards()
const book = await ctx.tavernAssets.store.upsertWorldBook({ name: 'Global Lore', entries: [] })
const merged = mergeWorldInfoEntries(globalEntries, cardEntries)
```

Session-scoped assets key on `sessionId`: `listMemories`, `listCast`, and `getSessionUserProfile`. `freezeUserProfileForSession(sessionId)` snapshots the confirmed global profile for one session.

`resolveScriptForSession(scriptId, sessionId)` uses the global cursor until `setSessionScriptCursor` saves a position for that session and script. Position 0 is an explicit override. If the script gets shorter, reads clamp the position to its last remaining chunk.

### Restore an original card

Every import writes one immutable backup per card id under `cards-original/<cardId>.json`. `restoreCardOriginal(cardId)` copies that backup back over the working record and returns it, or `null` when no backup exists. `deleteCard` removes the working record, the avatar, and the backup together.

## Understand the implementation

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `TavernAssetLibraryService`, `Config`, and the `ctx.tavernAssets` declaration |
| [`src/types.ts`](src/types.ts) | Asset data model, `TAVERN_REGEX_PLACEMENT`, and `stripTavernPreviewMarkup` |
| [`src/card-parser.ts`](src/card-parser.ts) | PNG (UTF-8/base64 `tEXt`/`iTXt`/`zTXt`), JSON, and CHARX parsing with decompression bounds and `cardRevisionId` |
| [`src/card-exporter.ts`](src/card-exporter.ts) | Lossless V2/V3 PNG (`chara`/`ccv3` CRC32 chunks + valid `IEND` synthesis) and JSON card export |
| [`src/library-store.ts`](src/library-store.ts) | `TavernAssetStore` facade and directory-scoped write serialization |
| [`src/global-assets-store.ts`](src/global-assets-store.ts) | Directory CRUD helpers for presets, World Info books, regex rules, themes, and quick replies (extracted from `library-store.ts`) |
| [`src/store-io.ts`](src/store-io.ts) | Atomic writes, stem-collision guards, and promise-queue file locks |
| [`src/cards-store.ts`](src/cards-store.ts) | Character card, avatar, and `cards-original` backup persistence |
| [`src/scenarios-scripts-store.ts`](src/scenarios-scripts-store.ts) | Scenario profiles, 10-chunk story scripts, and cursor persistence |
| [`src/session-assets-store.ts`](src/session-assets-store.ts) | Per-session memories, cast, bookmarks, Author's Note, context budget, and group config storage |
| [`src/writing-skills-store.ts`](src/writing-skills-store.ts) | Per-scene writing skills CRUD storage |
| [`src/jsonl.ts`](src/jsonl.ts) | Lossless SillyTavern JSONL chat transcript import and export (including header-only and multi-swipe files) |

### Storage layout

`rootDir` holds one directory per asset kind: `cards`, `avatars`, `presets`, `worldbooks`, `regex`, `themes`, `quick-replies`, `scripts`, `scenarios`, `memories`, `cast`, `profile`, and `session-profiles`, plus the lazily created `cards-original`. Files are named `<safeId>.json` except avatars (`<cardId>.png`), the global profile (`default.json`), and the per-session arrays and snapshots.

`atomicWriteFile` writes a `<file>.<pid>.<uuid>.tmp` sibling and renames it into place. A `EPERM` or `EACCES` rename failure falls back to a direct `writeFile` after removing the temporary file, so a file held open by another process on Windows still gets written.

### Entry identity

`normalizeWorldInfoEntry` keeps a SillyTavern numeric `uid` as its decimal text. An entry with no usable id falls back to `wi-card-<index>`, which is card-scoped so a card book cannot collide with a global book numbered from zero.

## Model Experience

None, as the package parses and stores caller-supplied assets and registers no prompt, tool, or session event; the domain engine owns every model-visible use of an asset.

#### KV Cache effect

None; the store never assembles or sends provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits describe current storage and parsing constraints, not a task backlog.

- **Cards round-trip back to SillyTavern V2/V3 PNG and JSON** — `card-exporter.ts` rewrites `chara`/`ccv3` chunks while preserving avatar pixels and synthesizing a valid `IEND` chunk; World Info books and presets support JSON import/export; portable `.tavern-scenario.json` scenario bundles and full library backups live in `domain-engine/src/scenario-bundle.ts`.
- **A derived stem refuses a colliding id rather than overwriting** — `safeId` is lossy, so `"a b"` and `"a-b"` share a file and on a case-insensitive filesystem `Foo` and `foo` share one too. Every upsert that derives its id rejects a write that would land on another record's stem; a record written before `sourceId` existed falls back to its stem, so an existing library keeps loading.
- **Read-modify-write cycles are serialized per store instance** — memory, cast, and card writes queue per file on the store that owns them. Two store instances rooted at one directory are not a supported shape: a lock directory on disk was tried for it and lost writes under parallel load, so the queue covers the one store production builds.
- **A corrupt JSON file reads as absent in a listing** — directory listings and the startup baseline scan skip an unparsable file so one truncated asset cannot stop the library from loading. An id lookup still reports it.
- **`cards-original` seeds a `backfilled` baseline for pre-existing cards** — a card imported before the backup existed gets its current working copy recorded, so `restoreCardOriginal` has something to restore, and the `backfilled` kind says the seed is not the import-time bytes.
- **CHARX parsing reads no ZIP64 record** — an archive with more than 65535 entries or a central directory past 4 GB fails, and entries using a compression method other than store or deflate are skipped. SillyTavern's own `charx.js` does not handle ZIP64 either; it reads through a full ZIP library.

-----

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
