---
description: "Package map for Pure Tavern: the local SillyTavern asset repository, the roleplay engine that assembles prompts and settles variable state, and the browser panels that drive them."
kind: "package-group"
---

# tavern/ — Pure Tavern roleplay

English | [中文](README.zh.md)

## Summary

The tavern group turns SillyTavern character cards into a roleplay session inside DSH. Its asset package parses cards and owns the local asset directory; its domain engine assembles the outbound prompt, evaluates World Info and regex rules, settles MVU variable state, and mounts the asset routes; its client package renders the scenario library, status panel, composer dock, and asset studio. The three packages form one capability seam: the asset library stores, the engine decides what the model sees, and the browser edits. Each package README owns its own contract.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)

-----

<a id="packages"></a>
## Packages

| Package | Role | ctx key |
|---|---|---|
| [`asset-library/`](asset-library/README.md) | Parses PNG/JSON/CHARX cards, owns the local asset directory, and serves typed asset reads and writes | `ctx.tavernAssets` |
| [`domain-engine/`](domain-engine/README.md) | Assembles the roleplay prompt, evaluates World Info and regex, settles MVU state, runs background tasks, and mounts `/api/tavern/*` | `ctx.tavern` |
| [`client-ui/`](client-ui/README.md) | Scenario library, quick-start and scenario dialogs, status panel, composer dock, and asset studio slots | — |

The engine declares `tavernAssets` in its injections, so mounting order follows the service edge rather than the row order. The client package reaches the engine over HTTP and the session controller over typed remotes; it declares no service edge to either.

## Related documentation

- [Pure Tavern subsystem](../../docs/subsystems/tavern.md) — the session event model, the turn data flow, and the generated service API.
- [Session persistence subsystem](../../docs/subsystems/persistence.md) — the event log the `tavern/*` events are appended to.
