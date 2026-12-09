# Agent Note: Pure Tavern macro and asset semantics that diverge from SillyTavern

Status: implemented

[English](2026-12-09-pure-tavern-macro-asset-semantics.md) | 中文

## Problem

Pure Tavern 求值 SillyTavern 的宏语言并存储它的角色卡，但它运行在 SillyTavern 没有的会话日志与提示词组装管线之上。两套系统看似相同的地方其实并不相同：SillyTavern 规则携带的 placement 指向 Pure Tavern 未实现的通道；SillyTavern 的变量赋值原地修改存储，而 Pure Tavern 的变量由已提交事件派生；SillyTavern 的资产路径可以由角色卡自由命名。逐字照搬上游行为产生了永不运行的规则、在每个装配步骤重放的赋值，以及无法展示宏示例而不让示例被求值的提示词。

二十九轮缺陷修复收敛到四个关于这两套系统如何对接的决策。每一处都是「严格照 SillyTavern 做对 Pure Tavern 是错的」的地方，因此每一处都需要在后续变更能看到的位置留下理由。

## Decision

### prompt 阶段匹配所有 SillyTavern placement，而非某个数字

`applyTavernRegex` 接收调用方所处的 placement。提示词组装传入 `TAVERN_PROMPT_PLACEMENT`（100），该值刻意落在 SillyTavern 的数字空间之外，使导入的规则永远无法声称它。

执行器最初要求规则的 placement 列表精确包含调用方的值。导入的规则携带的是 SillyTavern 自己的数字，因此没有导入规则能匹配，角色卡内嵌的正则脚本全部失效。prompt 阶段现在匹配任何 SillyTavern 目标加上 Pure Tavern 专有的那个。具体阶段仍精确过滤，因此预览与创作工具不受影响。

### 显示类规则迁移时不带 SillyTavern 的通道标志

SillyTavern 在加载时迁移 `MD_DISPLAY`（0）：丢弃该 placement、扩展到所有有效目标，并设置 `markdownOnly` 与 `promptOnly`——因为它有运行这类规则的显示通道。Pure Tavern 只有 prompt 通道，而其执行器在调用方组装提示词时（也就是每一次）跳过 `markdownOnly` 规则。照搬这些标志让每条显示规则都变成 no-op。迁移现在丢弃 placement 并扩展它，标志保持角色卡写的样子。

### 只有最新回合能通过宏赋值

宏赋值无法编辑派生的变量快照，因此 `expandDynamicMacros` 收集 MVU 命令，assembler 把它们交给调用方，由调用方追加 `tavern/state-committed` 事件。投影读取完整的当前状态，而非在锚点楼层截断，因此该楼层已落下的提交不会被丢弃。

调用工具的回合每步装配一次提示词。让每条历史消息都收集变更，会在每一步重新应用较旧的 `{{.counter++}}`。现在只有最新的 transcript 消息传入变更列表；较旧回合与角色卡的静态 `system_prompt` 以只读方式展开。

通过 `$` 的全局赋值被拒绝。Pure Tavern 的变量是单棵会话级树，没有跨会话存储可提交，写在那里会改变下一次读取 `$name` 的结果。读取与比较正常工作。

### 资产写入在 store 实例上排队，派生 stem 拒绝冲突

`safeId` 是有损映射，因此两个不同的源 id 可能派生同一个文件。每个派生 id 的 upsert 现在都会拒绝会落到他人 stem 上的写入；记录保留它被写入时的源 id，在该字段存在之前写下的记录回落到其 stem。

记忆、演员表与角色卡文件的读-改-写周期在拥有它们的 store 实例上按文件排队。角色卡的导入、删除与恢复共享一个以卡 id 为键的周期，因此删除无法与导入的基线写入竞态并留下会复活已删卡的备份。

未闭合的块、不平衡的标签与无法解析的资产各自局部降级，而不会让周围的部分失效：树构建器保留已配对的块，预览剥离器配平标签参数中嵌套的花括号，目录列举跳过无法解析的文件而按 id 读取仍会报告它。

## Alternatives considered

**精确匹配 SillyTavern 的 placement 数字，并要求导入规则携带 Pure Tavern 的值。** 这是执行器最初的做法，它让每张导入卡的正则脚本都成了死规则。prompt 阶段是一个阶段而非一个目标；要求角色卡作者知道一个 Pure Tavern 专有数字，会让兼容性成为角色卡的属性而非导入器的属性。

**逐字照搬 SillyTavern 的 `markdownOnly` + `promptOnly` 迁移。** 这是对上游迁移最忠实的解读，它让每条显示规则都变成 no-op，因为这些标志描述的是 Pure Tavern 没有的通道。标志保持角色卡写的样子。

**让每条历史消息都收集宏变更。** 这是单遍展开器自然的行为，它会在调用工具的回合的每一步重新应用较旧的赋值。最新回合规则只多一次索引比较，却让持久效果等于角色卡写的内容。

**用磁盘上的锁目录串行化资产写入。** `mkdir` 原子占名，因此它也能串行化两个 store 实例与两个进程。它在全套测试的并行负载下丢写，且崩溃可能留下该目录，使那个文件在有人手工删除之前不可写。生产为每个资产根构建一个 store，因此实例队列覆盖了实际运行的情况；同一根下的两个实例不是受支持的形态。

**给 `TavernImportMessageInput` 加 `sendDate` 字段，让资产库的 JSONL 解析器能携带它。** 导入路径把每条消息按顺序转成事件且从不读时间戳，因此该字段会为一个无人消费的值扩大跨包 API。客户端改为委托库解析器并把其规范化消息映射到 RPC 形态，这也消除了那个最初已经漂移的重复解析器。

## Consequences

角色卡的正则脚本无论携带哪个 SillyTavern placement 都会在 prompt 阶段运行，显示类规则也是如此。提示词可以在一个可用的条件旁边展示转义的 `{{if}}` 示例，而示例不会求值、也不会让邻居失效。

宏赋值每回合生效一次而非每装配步骤一次，它产生的提交是重放可重现的持久事件。全局赋值被拒绝，而不是静默落进会话树。

会在派生 stem 上冲突的资产 id 被拒绝而不是覆盖，对同一文件的并发写入在单个 store 内不会丢失更新。同一根下的两个 store 实例仍可能交错，这被记录为不受支持而非加以防御。

placement 阶段语义、最新回合规则与 stem 守卫各有直接测试。拒绝非法请求字段的路由在预设、主题、正则规则与档案上都有覆盖，其中包含一个对照用例：缺失字段不算非法字段。
