---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-30-tavern-session-rewrites

English | [中文](2026-12-30-tavern-session-rewrites.zh.md)

## Summary

Records 14 Tavern event types for card binding, greetings, edits, alternative replies, speaker and story state. Message sources include tavern-trigger, tavern-greeting, tavern-edit and tavern-import in their applicable roles, including messages nested in inbox and title records. SessionHeader and JsonlHeaderLine gain an optional truncationGeneration. A rewrite publishes the retained prefix and replacement events together and increments the generation once.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-30-tavern-session-rewrites
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-09-11-initial"
    after: "1af33f66c42983f9ccc815399aece558e81708ca0f164f88ed4186c9e85aa3f4"
    decision: same-version
  - root: "SessionHeader"
    previous: "2026-09-16-session-format-v4"
    after: "fde10280668dd3e2ff9bbf0b8a63357b330c44b48dd1d462b6b770ae58ddd551"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-10-27-retry-control-input"
    after: "0e9e586b19d2d19e123cb5414297d40922479b50de95fe5175dbb6de85165fa3"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "1f7e8c658d3ed84ad07d200d0d4b0dda4947b3d9b8ae5fda48fd3f2e40d64d0f"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-10-27-retry-control-input"
    after: "0eeaa2f3251c37305f781e01172f5ecc6b6842ac46810d910b527fb3797ddf5e"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-10-27-retry-control-input"
    after: "d62fe69513a0916a5716b86f3c051c3c8ac59d05d09db1da61c6173e04fdd69f"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-09-16-session-format-v4"
    after: "421533dd9f2e3e9d0847f5385ac2faa804383068669c3f1b4abfac66275396a4"
    decision: same-version
  - root: "event:tavern/background-status"
    previous: null
    after: "c0c28f51e78816f2da691445c3cd140c318cc4d8dd32a9368e147222bc18cfad"
    decision: same-version
  - root: "event:tavern/candidates-ready"
    previous: null
    after: "2a1950d3ff85b7718ee94ff8a03218f49ce007b6a1df1331c27fddaee48b965a"
    decision: same-version
  - root: "event:tavern/card-bound"
    previous: null
    after: "2c728900c004cf4b1889b72c7968e45b71bd86739f664670dd394770f62b5a5c"
    decision: same-version
  - root: "event:tavern/floor-speaker"
    previous: null
    after: "dc9840ed69c70420f726a26e2cdb15d5d7d52db567823c6e056fc15b4e859f81"
    decision: same-version
  - root: "event:tavern/greeting"
    previous: null
    after: "e9a34496cb297b868b46a7e95467afecbf517adc7ba6b2da2d8ae96e4fd55480"
    decision: same-version
  - root: "event:tavern/guide-updated"
    previous: null
    after: "5f46af8e5895cf8e6f7cb225adb0e5dd51ab7ebdedf61102ed8e036053f946fb"
    decision: same-version
  - root: "event:tavern/message-edited"
    previous: null
    after: "ca0460d6f642411bed2fd8b9c3bdc35c38058a267e2f068bed4222560cf00db6"
    decision: same-version
  - root: "event:tavern/player-updated"
    previous: null
    after: "421f2caa9882ea7fdecce231b1b17943adbbc892c2ee2078b042a9ed2a5035e0"
    decision: same-version
  - root: "event:tavern/posture-updated"
    previous: null
    after: "1fa8f750956a7ae068deacb97103753208f418c163a849b529cefbfc2762ea56"
    decision: same-version
  - root: "event:tavern/settings-updated"
    previous: null
    after: "407d7846694fe7370b047ed83225a4460b21c03ee59d346051a9305abf5c0b46"
    decision: same-version
  - root: "event:tavern/state-committed"
    previous: null
    after: "e143fa64e4d4b1cf135ad9f71a8af1865ca6eeb319a298c31ede47f00138dabd"
    decision: same-version
  - root: "event:tavern/swipe-added"
    previous: null
    after: "23420c7523e9dafc26fc11b402d1bfe8453d4623cc1e362a96e94dd8193f541e"
    decision: same-version
  - root: "event:tavern/swipe-selected"
    previous: null
    after: "5448c0425b15738f1eac1c6524c16f1b5df9375574deca65d5bd71006ded8923"
    decision: same-version
  - root: "event:tavern/world-timed-state"
    previous: null
    after: "fe5a11585cfa5af4f6bf8974de12ecaba2d0c43845c5df7da6497c85aebc8641"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-10-27-retry-control-input"
    after: "76cf674f36bc4f883cb4845ddf99948971338189ad16223c397c0d9d96ae041c"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The writer stays at V4. Existing messages, event variants and source metadata retain their meaning. A missing generation means zero, including after migration from V0–V3; those older formats still reject the new field. An explicit V4 value must be a positive safe integer. The previous V4 JSONL reader checks every header key before scanning rows or repairing a tail. It rejects a rewritten log with a generic invalid-header diagnostic and leaves it intact. Readers without Tavern reject unrecognized required events before adopting the log or appending. User and developer attribution is preserved as metadata; older core readers require model and system-prompt sources on ordinary assistant and system messages. Edits and greetings use required Tavern events, and imported assistant replies retain model attribution. There is no downgrade conversion. Upgrade all readers of a shared log before using these features.

<a id="verification"></a>
## Verification

The V2→V3 migration, V3→V4 codec and validation, and format catalog suites passed 195 cases including omitted, positive and invalid generations, strict and recoverable restores, and historical input preservation. Vitest passed storage-contract, current-event-admission, truncate, tavern-commands-import and tavern-fork-reopen (61 cases). These cover unknown required events without file mutation, plain and zstd reopen, stale writers, imports and forks. Inspected the pre-change V4 header allowlist and scanner construction at d62aff2c.

<a id="dev-note"></a>
## Dev Note

None.
