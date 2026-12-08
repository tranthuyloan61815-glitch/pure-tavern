---
description: "Pure Tavern 的包映射：本地 SillyTavern 资产仓库、组装提示词并结算变量状态的角色扮演引擎，以及驱动二者的浏览器面板。"
kind: "package-group"
---

# tavern/：Pure Tavern 角色扮演

[English](README.md) | 中文

## 概述

tavern 组把 SillyTavern 角色卡变成 DSH 内的一个角色扮演会话。它的资产包解析角色卡并拥有本地资产目录；它的领域引擎组装出站提示词、评估世界书与正则规则、结算 MVU 变量状态并挂载资产路由；它的客户端包渲染剧本库、状态面板、composer dock 与资产工作室。三个包构成一个能力 seam：资产库负责存储，引擎决定模型看到什么，浏览器负责编辑。每个包的 README 拥有自己的约定。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)

-----

<a id="packages"></a>
## 包

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`asset-library/`](asset-library/README.zh.md) | 解析 PNG/JSON/CHARX 角色卡，拥有本地资产目录，并提供类型化的资产读写 | `ctx.tavernAssets` |
| [`domain-engine/`](domain-engine/README.zh.md) | 组装角色扮演提示词，评估世界书与正则，结算 MVU 状态，运行后台任务，并挂载 `/api/tavern/*` | `ctx.tavern` |
| [`client-ui/`](client-ui/README.zh.md) | 剧本库、快速开始与剧本对话框、状态面板、composer dock 与资产工作室 slot | — |

引擎在注入中声明 `tavernAssets`，因此挂载顺序遵循服务边，而不是行序。客户端包经 HTTP 到达引擎、经类型化 remote 到达会话控制器；它对两者都不声明服务边。

<a id="related-documentation"></a>
## 相关文档

- [Pure Tavern 子系统](../../docs/subsystems/tavern.zh.md)——会话事件模型、轮次数据流与生成的服务 API。
- [会话持久化子系统](../../docs/subsystems/persistence.zh.md)——`tavern/*` 事件追加到的事件日志。
