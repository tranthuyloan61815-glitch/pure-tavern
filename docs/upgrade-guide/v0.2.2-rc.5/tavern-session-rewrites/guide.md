---
kind: upgrade-guide
description: "Older readers reject rewritten Session logs, and Tavern rollback now requires a storage backend with rewriteFrom."
---

# Upgrade readers and storage before rolling back Tavern sessions

English | [中文](guide.zh.md)

## Change

Tavern now replaces the retained history and its later edits together. After a rollback, the V4 log header records `truncationGeneration`. An older reader may report an invalid header even when the file is intact. Readers without Tavern also reject required Tavern events. See the [compatibility record](../../../persistence-changes/2026-12-30-tavern-session-rewrites.md).

## Migration

1. Upgrade every host that opens the same Session directory before rolling back a conversation. Existing logs without the field need no conversion. If an older reader rejects a rewritten file, reopen it with the upgraded host and leave the header intact.
2. If you provide custom storage, implement `SessionHandle.rewriteFrom` before enabling `truncateToFloor`. A backend that only implements `truncateTo` can no longer perform Tavern rollbacks.
3. Roll back a disposable conversation with an edited reply. Reopen it and verify that the edit remains, the removed floors are absent and the returned `generation` advances once.
