---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-30-tavern-session-rewrites

[English](2026-12-30-tavern-session-rewrites.md) | 中文

## 概述

记录 14 种酒馆事件，涵盖角色卡绑定、开场白、编辑、候选回复、发言人和剧情状态。不同角色的消息来源按需增加 tavern-trigger、tavern-greeting、tavern-edit 和 tavern-import，收件箱和标题请求内嵌的消息也沿用这些类型。SessionHeader 和 JsonlHeaderLine 增加可选字段 truncationGeneration。重写时一次发布保留前缀与替换事件，代次只加一。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

写入格式仍为 V4。已有消息、事件及来源元数据的含义不变。未写代次表示第 0 代，从 V0–V3 迁移的会话也如此；这些旧格式仍拒绝新字段。V4 显式代次必须是正安全整数。旧版 V4 JSONL 读取器在扫描事件和修复尾部之前逐一检查头字段，会以通用的会话头无效错误拒绝重写后的日志，原文件保持不变。未安装酒馆事件定义的读取器在接纳日志或追加事件前拒绝未知的必需事件。用户和开发者消息保留来源元数据；旧版核心要求普通助手和系统消息分别使用 model 和 system-prompt 来源。编辑和开场白使用必需的酒馆事件，导入的助手回复保留模型来源。没有降级转换。使用这些功能前，应升级所有共享日志的读取端。

<a id="verification"></a>
## 验证

V2→V3 迁移、V3→V4 编解码和校验、格式目录共 195 项测试通过，覆盖省略代次、合法正值、非法值、严格与可恢复模式及历史输入不变性。Vitest 的 storage-contract、current-event-admission、truncate、tavern-commands-import 和 tavern-fork-reopen 共 61 项通过，覆盖拒绝未知必需事件时原文件不变、普通和 zstd 日志重开、旧代次写入、导入和分叉。另核对了 d62aff2c 的 V4 头字段白名单及扫描器初始化顺序。

<a id="dev-note"></a>
## 开发备注

无。
