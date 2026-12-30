---
description: "The browser panels for Pure Tavern: the scenario library, quick-start and scenario dialogs, the right-hand status panel, the composer dock, and the asset studio tabs."
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-client-ui

English | [中文](README.zh.md)

## Summary

Use `dsh-tavern-client-ui` to give the DSH web shell its roleplay surfaces. The plugin fills sidebar, main, hero, dock, overlay, and context-menu slots with the scenario library page, the quick-start and scenario dialogs, the right-hand status panel, the composer dock, and the asset studio tabs. It talks to the domain engine over `/api/tavern` and to the session controller over the typed `sessions.tavern` remotes, and it owns the locale dictionary for every string it renders.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `dsh-tavern-client-ui` from the web-app bundle; the profile row names the package and the manifest declares it. The plugin declares eleven services and contributes only through `ctx.slots.inject` and `ctx.effect`.

### Occupied slots

| Slot | Component |
|---|---|
| `main` (keyed `SCENARIOS_PANEL_ID`) | `TavernScenariosPage` (unified Scenarios / Cards / Creator Workbench lobby) |
| `sidebar.panellist` | `TavernScenariosNavIcon` |
| `sidebar.workspaces` (Card-mode takeover) | `TavernCardHistorySidebar` |
| `sidebar.newSession` | `TavernNewGameButton` (Play / Card dual-mode toggle & launcher) |
| `sidebar.right.tab.guide` | `TavernRightGuide` (Pure Tavern 6-tool right-sidebar hub + quick actions) |
| `sidebar.right.pane.tab` (keyed studio) | `TavernStudioPanel` |
| `sidebar.right.pane.tab` (keyed mvu) | `TavernMvuPanel` (Live MVU Status HUD, auto-opened once on wide Play sessions) |
| `conversation.session.header.actions` | `TavernSessionHeaderActions` (Tavern Status + clean story export) |
| `conversation.hero.options` | `TavernHeroOptions` |
| `conversation.composer.dock` | `TavernComposerDock` (action candidates, quick replies, inline rewrite) |
| `conversation.hero.brand.mark`, `sidebar.brand.mark`, `sidebar.brand.name` | `TavernBrandMark`, `TavernSidebarBrandName` |
| `shell.overlay` (four ids) | `TavernScenarioEditOverlay`, `TavernQuickStartOverlay`, `TavernNewGameOverlay`, `TavernCardWorkbenchOverlay` |
| `sidebar.workspaces.group.hover` | `TavernScenarioHoverBadge` |
| `sidebar.workspaces.directoryFlow`, `conversation.hero.workspace.directoryFlow`, `workspace.picker.directoryFlow` | `TavernScenarioCreateModal` |

The two right-hand tabs register a keyed title slot alongside each tab, and the registration key equals the tab definition id so `ctx.sidebarRight.openTabIn` reaches the component's `useTabInfo()`.

### Start a session

`TavernQuickStartModal` lists imported cards, switches between a card's greetings, takes a player name, and calls `sessions.tavern.bindCard` with the chosen greeting index. `TavernComposerDock` shows the action-candidate pill and the quick replies; a candidate fills the draft or submits directly, and a `/`-prefixed quick reply runs as an STscript command.

### Edit assets and session state

With a session open, changing the script position in the status panel or studio affects only that session. Without a session, the studio changes the script’s default position.

When you import a classic chat from the start screen or Studio, the browser opens the session returned by the server.

If ongoing guides fail to load, the status panel keeps the last list it loaded for this session.

Select **Refresh** to retry. You can add, toggle, or delete guides again once the list loads.

`TavernStudioPanel` hosts five tabs: cards, presets, World Info and regex, story and cast, and profile and theme. Presets can be created, edited, and deleted; the preset form covers the main and jailbreak prompts, penalties, stop strings, and World Info depth. World Info books can be expanded to edit or delete individual entries, and regex rules can be edited with placement and stage flags. Story scripts can be renamed and deleted, memories can be edited with their kind and pin flag, and cast members expose all nine fields with delete support. Themes can be edited and deleted; deleting the active theme also clears the variables and stylesheet it applied. Cards can be edited in place: the inline editor covers name, creator, tags, greetings (one per line), description, personality, scenario, system prompt, post-history instructions, message examples and creator notes, and saves through `PATCH /api/tavern/cards/:id`. `TavernMvuPanel` edits the player name, the behavior toggles, the injection mode and its four switches, the background settlement model (picked from the session model directory when available), ongoing guides, and MVU variables, and it exports the story as Markdown.

Additional studio and status tools: cards can be created from scratch (`POST /api/tavern/cards`), searched and tag-filtered, given a new PNG avatar (`POST /api/tavern/cards/:id/avatar`; JPEG/WebP uploads are converted in the browser), exported as V2 JSON (`GET /api/tavern/cards/:id/export`), and edited in a wide two-column modal. Presets and World Info books import and export JSON (SillyTavern numeric `position` codes `0`–`6` and numeric roles `0`–`2` are mapped; importing over an existing book's name asks before overwriting and otherwise saves a fresh copy). The preset tab also provides a visual prompt-block manager. Script chunks can be edited and cursors jumped per chunk. The Visual Theme Workshop saves `--tavern-*` variables (accent, quote color, narrative font, `--tavern-bubble-radius`, backdrop image/blur/opacity) and calls `ctx.theme.setTheme` with the theme's `mode` so light/dark base palettes switch together. `TavernMvuPanel` adds story-floor search (`GET /api/tavern/sessions/:id/history-search`), meter bars restricted to 0–100 gauge-named variables, and full outbound prompt inspection (`previewLimit=0`, whereas the summary endpoint defaults to 20,000 characters per message). Session settings `PATCH`/`PUT` now returns HTTP 400 for invalid field values instead of ignoring them. Client metadata refresh on session completion only runs for `scenario-creator` sessions, and chat banner/greeting nodes display card avatars.

<a id="understand-the-implementation"></a>
## Understand the implementation

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Node-half entry; a no-op `apply` |
| [`src/client/index.ts`](src/client/index.ts) | Browser entry: slot registrations, snapshot stores, wide-viewport MVU HUD auto-open, bookmark fork wiring, and open events |
| [`src/client/boot-helpers.ts`](src/client/boot-helpers.ts) | Background model directory loader and persisted reader-mode restoration helpers (extracted from `src/client/index.ts`) |
| [`src/client/tavern-shortcuts.ts`](src/client/tavern-shortcuts.ts) | Optional keyboard shortcut registrations for five Pure Tavern actions (MVU, Studio, New Game, Library, Reader Mode) |
| [`src/client/api.ts`](src/client/api.ts) | `/api/tavern` request wrapper, classic-chat parsing, bubble & theme application |
| [`src/client/locales.ts`](src/client/locales.ts) | Barrel exporting 8 independent locale dictionaries (`locales/{zh,en,ja,es,fr,de,ru,pt}.ts`) |
| [`src/client/tavern-tokens.css`](src/client/tavern-tokens.css) | Paper / Dark semantic design tokens |
| [`src/client/tavern-ui.module.css`](src/client/tavern-ui.module.css) | Shared panel/dialog styles (plus `TavernRightGuide.module.css`, `TavernMvuExtras.module.css`, `TavernCardHistorySidebar.module.css`, `TavernWorkbenchViews.module.css`, `TavernQuickStartModal.module.css`, `TavernDockControls.module.css`) |
| [`src/client/TavernScenariosPage.tsx`](src/client/TavernScenariosPage.tsx) | Unified Scenario / Card / Creator Workbench page (with `TavernWorkbenchViews.tsx`) |
| [`src/client/TavernCardLobbyView.tsx`](src/client/TavernCardLobbyView.tsx) | Dual-pane character card lobby view with search, preview, and quick launch |
| [`src/client/TavernCardHistorySidebar.tsx`](src/client/TavernCardHistorySidebar.tsx) | Isolated Card-mode sidebar history (`TavernCardHistorySidebar.module.css`) |
| [`src/client/TavernGroupChatSection.tsx`](src/client/TavernGroupChatSection.tsx) | Group Cast Director UI: multi-character group mode, speaker strategy, members, and next-speaker override |
| [`src/client/TavernCardWorkbenchModal.tsx`](src/client/TavernCardWorkbenchModal.tsx) | Card / Script / Resource workbench launcher dialog |
| [`src/client/TavernNewGameModal.tsx`](src/client/TavernNewGameModal.tsx) | Play / Card mode switcher and 3:4 card launcher modal |
| [`src/client/TavernScenarioModal.tsx`](src/client/TavernScenarioModal.tsx) | Scenario create and edit dialogs |
| [`src/client/TavernQuickStartModal.tsx`](src/client/TavernQuickStartModal.tsx) | Card, greeting, and player-name quick start |
| [`src/client/TavernMvuPanel.tsx`](src/client/TavernMvuPanel.tsx) | Live MVU Status HUD (`MvuVariableTree`, `TavernSceneRadar`, `TavernScriptProgressCard`, `TavernMvuExtras`) |
| [`src/client/mvu-polling.ts`](src/client/mvu-polling.ts) | Polls the MVU panel while settlement or candidate generation is running |
| [`src/client/TavernMvuDevTools.tsx`](src/client/TavernMvuDevTools.tsx) | Developer prompt preview modal, manual MVU script and STscript runner (extracted from `TavernMvuPanel.tsx`) |
| [`src/client/TavernMvuSettingsSection.tsx`](src/client/TavernMvuSettingsSection.tsx) | Session settings, injection controls, background model picker, history search, and Author's Note disclosure fold (extracted from `TavernMvuPanel.tsx`) |
| [`src/client/TavernRightGuide.tsx`](src/client/TavernRightGuide.tsx) | Pure Tavern right-sidebar 6-tool hub and quick actions |
| [`src/client/TavernSessionHeaderActions.tsx`](src/client/TavernSessionHeaderActions.tsx) | Conversation header status & export buttons |
| [`src/client/TavernDockControls.tsx`](src/client/TavernDockControls.tsx) | Hero options, action candidates, quick replies, and inline rewrite |
| [`src/client/TavernStudioPanel.tsx`](src/client/TavernStudioPanel.tsx) | Studio tab host and `TavernSandboxCard` read-only evaluator |
| [`src/client/studio/`](src/client/studio) | Five studio tabs, Prompt Inspector, Writing Skills, `CardEmbeddedBookSection.tsx` (embedded character book editor & promote-to-global), and `ThemeVisualWorkshop.tsx` (curated backend theme presets, Novel Reader Mode, localized atmosphere presets) |
| [`src/client/studio/StoryScriptsSection.tsx`](src/client/studio/StoryScriptsSection.tsx) | Script import, chunk editor and cursor jumps |
| [`src/client/studio/CardEditorSection.tsx`](src/client/studio/CardEditorSection.tsx) | Shared character card form model (`CardForm`) and editor fields with embedded World Info support |
| [`src/client/studio/RegexRulesSection.tsx`](src/client/studio/RegexRulesSection.tsx) | Global regex rules CRUD and client-side live preview sandbox |

### Data flow

`apply` passes `createSnapshotStore` handles to components through the injected `hooks`.

The dock polls `GET /api/tavern/sessions/:id/background` for action candidates around turn boundaries.

`TavernMvuPanel` refreshes when a session goes idle. It waits 1.5 seconds between reads and makes at most 15 follow-up reads per refresh.

A new refresh replaces the previous poll. Switching sessions or unmounting the panel stops further polls.

The MVU timeline and rollback, named bookmarks, context budget and auto-recall load only when you expand their sections.

### Localization

`locales.ts` re-exports eight dedicated locale dictionaries under `locales/{zh,en,ja,es,fr,de,ru,pt}.ts`. Chinese (`zh.ts`) is the key source of truth; the other seven locales are strictly typed against it and verified by `pnpm run check:i18n` for single-brace ICU placeholder parity.

<a id="model-experience"></a>
## Model Experience

None, as the panels render and edit roleplay assets and session state in the browser and register no prompt, tool, or session event; the domain engine owns every model-visible use of what they edit.

#### KV Cache effect

None; the panels never assemble or send provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits describe current browser behavior, not a task backlog.

- **The brand slots lose to an official profile** — the three brand registrations use `priority: 50`, and slot shadowing renders the lowest priority. The shipped web-app bundle disables `ui-brand-official`, so the tavern marks show today, but enabling the official profile silently replaces them.
- **Dock polling is fixed** — 1.5 seconds between reads, up to 20 follow-ups, including up to three after a turn even if no task is running.
- **Custom theme CSS is injected unsandboxed** — `applyTavernThemeToDocument` writes a theme's `customCss` into a `<style>` element in the page. The variable names it applied are recorded on the document root so switching themes removes the previous theme's custom properties, but the CSS itself runs in the page's own origin.
- **`--tavern-surface` has no consumer in the stylesheet** — the tavern stylesheet reads `--tavern-accent` and `--tavern-card-border`, but a theme's `--tavern-surface` value is only applied to the document root. The theme record has no companion foreground colour, so painting the seeded dark surface behind the shell's light-mode labels would make them unreadable; the token stays stored but unused.

-----

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
