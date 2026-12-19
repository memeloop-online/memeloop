---
title: 为 Wiki 聊天界面添加功能
---

以下示例面向新版 `tidgi-language-model` 的 Wiki 插槽。React 负责会话、消息窗口和流式渲染，TW-React 在可见区域嵌入真正的 TiddlyWiki Widget。开发时请先在测试 Wiki 里创建普通条目；打包为插件后，同样的条目可作为影子条目使用。

## 在消息旁添加按钮

创建一个 WikiText 条目，填入以下字段和正文。点击按钮时它会弹出当前消息的 ID，便于验证上下文。

```text
title: $:/plugins/example/show-message
tags: $:/tags/AI/UI/MessageActions

<$button>
显示消息编号
<$action-sendmessage $message="tm-notify" $param="$:/plugins/example/notice" id=<<messageId>>/>
</$button>
```

再创建 `$:/plugins/example/notice`，正文填 `<<id>>`。`conversationId` 标识会话，`turnId` 标识本轮，`messageId` 标识消息，`messageRole` 表示发言者。插件可以通过同样的方式打开看板、添加引用或定位到来源条目。

## 在加号菜单添加操作

`ComposerActions` 的每个条目对应一项可搜索的操作。正文是由用户点击时调用的 Action Widget，`draft` 是当前输入内容。下面的例子把草稿存入一个临时条目。

```text
title: $:/plugins/example/capture
caption: 暂存草稿
description: 把输入内容留在当前 Wiki
tags: $:/tags/AI/UI/ComposerActions

<$action-setfield $tiddler="$:/temp/example/draft" text=<<draft>> source=<<conversationId>>/>
```

## 按类型显示消息和工具结果

同一个位置可以有多个贡献。用 `list-before`、`list-after` 排序。以下名称都以 `$:/tags/AI/UI/` 开头。

| 名称 | 行为 |
| --- | --- |
| `ChatHeader`、`ChatEmpty` | 标题旁的操作和空会话内容 |
| `ChatToolbar`、`ComposerSelectors`、`ComposerFooter` | 输入工具栏、选择器旁和输入区下方 |
| `MessageHeader`、`MessageActions`、`MessageFooter` | 在可见消息的正文前后插入内容 |
| `MessageBodyFilter` | 过滤器返回正文模板标题；模板可通过 `<$text text=<<messageText>>/>` 展示文本 |
| `ToolResultFilter` | `tool` 字段指定工具名，过滤器返回已展开结果的模板标题 |

例如，假设宿主为 `board` 工具提供了结构化结果投影 `{"done":3}`。新建以下过滤器，再创建 `BoardCard` 模板，正文为 `<$text text=<<toolResult>>/>`。

```text
title: $:/plugins/example/choose-board-card
tags: $:/tags/AI/UI/ToolResultFilter
tool: board

[<toolName>match[board]then[BoardCard]]
```

模板按顺序取第一个匹配项。`toolResult` 是用于显示的 JSON；完整执行记录由运行时管理。这个卡片只改变显示方式，模型继续收到原来的工具结果。给插件添加说明时，可参考 [TW5 #9378](https://github.com/TiddlyWiki/TiddlyWiki5/issues/9378) 提议的 `Describe`、`DataSource` 和 `Actions` 标签。提示词负责解释操作，UI 标签负责展示。
