---
description: "Pure Tavern 的本地 SillyTavern 资产仓库：角色卡解析、磁盘存储，以及角色卡、预设、世界书、正则规则、脚本、剧本、记忆、演员表、主题、快捷回复与用户档案的读取 API。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tavern-asset-library

[English](README.md) | 中文

## 概述

用 `dsh-tavern-asset-library` 解析 SillyTavern 角色卡，并把 Pure Tavern 资产持久化到本地文件系统。它把 PNG（`tEXt`/`iTXt`/`zTXt`）、原始 JSON 与 CHARX ZIP 容器读入同一种规范化角色卡形态，计算确定性的 `cardRevisionId`，并把每项资产存放在一个配置好的目录下。`ctx.tavernAssets` 服务为角色卡、预设、世界书、正则规则、主题、快捷回复、故事脚本、剧本档案、记忆、演员表与用户档案提供类型化的读写。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在任何组合需要本地 SillyTavern 资产的地方挂载 `dsh-tavern-asset-library`。插件提供 `ctx.tavernAssets`；它的 `store` 是一个绑定到单个目录的 `TavernAssetStore`。

### 配置存储目录

`dataDir` 覆盖默认的 `~/.dsh/tavern-assets`。随附的 base 组合包传入 `dshHomePath('tavern-assets')`，因此 profile 的资产跟随它的 `DSH_HOME`：

```text
- name: '@deepseek-ai/dsh-tavern-asset-library'
  config:
    dataDir: !!js dshHomePath('tavern-assets')
```

`Service.init` 调用 `ensureReady()`，它创建目录布局，并在资产库为空时写入内置的默认预设与主题。

### 导入角色卡

`parseCharacterCardBuffer(buf, filename)` 接受 PNG、JSON 与 CHARX 字节，返回规范化的 `TavernParsedCard`，对 CHARX 还返回解出的头像 PNG。`store.importCardBuffer(buf, filename, explicitCardId?)` 把它持久化。未显式给 id 的角色卡命名为 `<slug>-<revision digest>`；显式 id 会取代该推导。

```text
const { card, avatarBuffer } = parseCharacterCardBuffer(buf, 'vesper.charx')
const record = await ctx.tavernAssets.store.importCardBuffer(buf, 'vesper.charx')
```

`cardRevisionId` 是对规范化后的 `spec`、`specVersion`、`data` 与头像字节取的 SHA-256 前缀，因此同一个文件总是产生同一个 revision，而重新导出的角色卡会产生另一个。

### 读写资产

store 为每种资产提供一次读与一次写，全部异步且限定在目录范围内：

```text
const cards = await ctx.tavernAssets.store.listCards()
const book = await ctx.tavernAssets.store.upsertWorldBook({ name: 'Global Lore', entries: [] })
const merged = mergeWorldInfoEntries(globalEntries, cardEntries)
```

会话范围的资产以 `sessionId` 为键：`listMemories`、`listCast` 与 `getSessionUserProfile`。`freezeUserProfileForSession(sessionId)` 为一个会话快照已确认的全局档案。

### 恢复原版角色卡

每次导入都会在 `cards-original/<cardId>.json` 下为每个角色卡 id 写一份不可变备份。`restoreCardOriginal(cardId)` 把该备份复制回工作记录并返回它；没有备份时返回 `null`。`deleteCard` 同时移除工作记录、头像与备份。

<a id="understand-the-implementation"></a>
## 理解实现

### 源码映射

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`TavernAssetLibraryService`、`Config` 与 `ctx.tavernAssets` 声明 |
| [`src/types.ts`](src/types.ts) | 资产数据模型、`TAVERN_REGEX_PLACEMENT` 与 `stripTavernPreviewMarkup` |
| [`src/card-parser.ts`](src/card-parser.ts) | PNG/JSON/CHARX 解析、词条规范化与 `cardRevisionId` |
| [`src/library-store.ts`](src/library-store.ts) | 目录布局、原子写入与每项资产读写 |
| [`src/jsonl.ts`](src/jsonl.ts) | SillyTavern JSONL 聊天 transcript（文本记录）的导入与导出 |

### 存储布局

`rootDir` 为每种资产保留一个目录：`cards`、`avatars`、`presets`、`worldbooks`、`regex`、`themes`、`quick-replies`、`scripts`、`scenarios`、`memories`、`cast`、`profile` 与 `session-profiles`，另有惰性创建的 `cards-original`。文件名均为 `<safeId>.json`，头像（`<cardId>.png`）、全局档案（`default.json`）以及按会话的数组与快照除外。

`atomicWriteFile` 先写一个 `<file>.<pid>.<uuid>.tmp` 同目录文件，再把它重命名到位。`EPERM` 或 `EACCES` 的重命名失败会在删除临时文件后回退为直接 `writeFile`，因此 Windows 上被其他进程占用的文件仍能写入。

### 词条身份

`normalizeWorldInfoEntry` 把 SillyTavern 的数值 `uid` 保留为十进制文本。没有可用 id 的词条回退为 `wi-card-<index>`，该 id 是角色卡范围的，因此角色卡世界书不会与从零编号的全局世界书冲突。

<a id="model-experience"></a>
## 模型体验

无，因为本包解析并存储调用方提供的资产，不注册任何提示词、工具或会话事件；资产面向模型的每一次使用都由领域引擎拥有。

#### KV Cache 影响

无；store 从不组装或发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制描述当前的存储与解析约束，不是任务积压。

- **资产无法回写到 SillyTavern 格式**——导入接受 PNG、JSON 与 CHARX 角色卡以及 JSONL transcript，但唯一的导出是领域引擎的 Markdown 故事。没有角色卡、世界书或正则规则导出，因此在 Pure Tavern 内编辑过的角色卡无法写回 SillyTavern PNG。
- **派生 stem 会拒绝冲突的 id，而不是覆盖**——`safeId` 是有损映射，因此 `"a b"` 与 `"a-b"` 共用一个文件，在大小写不敏感的文件系统上 `Foo` 与 `foo` 也是。每个派生 id 的 upsert 都会拒绝会落到他人 stem 上的写入；在 `sourceId` 字段存在之前写下的记录回落到其 stem，因此存量库照常加载。
- **读-改-写周期按 store 实例串行化**——记忆、演员表与角色卡写入在拥有它们的 store 上按文件排队。指向同一目录的两个 store 实例不是受支持的形态：曾为它试过磁盘锁目录，在并行负载下会丢写，因此队列覆盖的是生产实际构建的那一个 store。
- **损坏的 JSON 文件在列举中读作不存在**——目录列举与启动基线扫描会跳过无法解析的文件，使单个截断资产不会阻止整个库加载。按 id 读取仍会报告它。
- **`cards-original` 为存量角色卡补 `backfilled` 基线**——在备份存在之前导入的角色卡会记录其当前工作副本，使 `restoreCardOriginal` 有可恢复的内容，而 `backfilled` 标记说明该种子不是导入时的字节。
- **CHARX 解析不读 ZIP64 记录**——条目超过 65535 个或中央目录超过 4 GB 的归档会失败，使用 store 或 deflate 以外压缩方法的条目会被跳过。SillyTavern 自身的 `charx.js` 也不处理 ZIP64，它通过完整的 ZIP 库读取。
