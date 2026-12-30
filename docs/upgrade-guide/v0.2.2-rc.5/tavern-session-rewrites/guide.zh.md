---
kind: upgrade-guide
description: "旧版读取器会拒绝重写后的会话日志，酒馆回滚也要求存储后端实现 rewriteFrom。"
---

# 回滚酒馆会话前升级读取端和存储后端

[English](guide.md) | 中文

## 变更

酒馆现在一次替换保留的历史记录及其后续修订。回滚后，V4 日志头会记录 `truncationGeneration`。即使文件完好，旧版读取器也可能提示会话头无效。缺少酒馆事件定义的读取器还会拒绝必需的酒馆事件。详见[兼容性记录](../../../persistence-changes/2026-12-30-tavern-session-rewrites.zh.md)。

## 迁移

1. 回滚前，先升级所有访问同一会话目录的宿主。未包含该字段的旧日志无需转换。若旧版读取器拒绝重写后的文件，请用升级后的宿主重新打开，保留原始日志头。
2. 如果使用自定义存储，请先实现 `SessionHandle.rewriteFrom`，再启用 `truncateToFloor`。仅实现 `truncateTo` 的后端无法再执行酒馆回滚。
3. 在测试会话中编辑一条回复，再回滚到保留该回复的位置。重新打开会话，确认编辑仍在、删除的楼层没有恢复，且返回的 `generation` 只增加了一次。
