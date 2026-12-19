---
title: Extend chat inside a Wiki
---

These examples target the new slots in `tidgi-language-model`. React owns the session, windowed history and streaming output. TW-React mounts real TiddlyWiki widgets inside the visible rows. Try the examples as ordinary tiddlers in a test Wiki first. The same tiddlers can ship as plugin shadows.

## Add an action beside a message

Create this WikiText tiddler to show the selected message identifier in a notification:

```text
title: $:/plugins/example/show-message
tags: $:/tags/AI/UI/MessageActions

<$button>
Show message ID
<$action-sendmessage $message="tm-notify" $param="$:/plugins/example/notice" id=<<messageId>>/>
</$button>
```

Create `$:/plugins/example/notice` with `<<id>>` as its body. Each template has access to `conversationId`, `turnId`, `messageId` and `messageRole`. Use the same pattern to open a board, save a reference or navigate to a source tiddler.

## Add a searchable composer action

Each `ComposerActions` tiddler contributes a menu entry. Its Action Widgets run on click. The current input is passed as the `draft` variable. This example saves it in a temporary tiddler.

```text
title: $:/plugins/example/capture
caption: Save draft
description: Keep the draft in this Wiki
tags: $:/tags/AI/UI/ComposerActions

<$action-setfield $tiddler="$:/temp/example/draft" text=<<draft>> source=<<conversationId>>/>
```

## Render messages and tool results by type

Order contributions with `list-before` or `list-after`. All names below use the `$:/tags/AI/UI/` prefix.

| Name | Behavior |
| --- | --- |
| `ChatHeader`, `ChatEmpty` | Actions next to the title and empty conversation content |
| `ChatToolbar`, `ComposerSelectors`, `ComposerFooter` | Composer toolbar, selector area and footer |
| `MessageHeader`, `MessageActions`, `MessageFooter` | Add content around each visible message |
| `MessageBodyFilter` | Return the title of a body template; use `<$text text=<<messageText>>/>` to display text |
| `ToolResultFilter` | Use the `tool` field to identify a tool, and return the title of a template for the expanded result |

For example, suppose the host projects `{"done":3}` for the `board` tool. Create the following filter, then create `BoardCard` with `<$text text=<<toolResult>>/>` as its body.

```text
title: $:/plugins/example/choose-board-card
tags: $:/tags/AI/UI/ToolResultFilter
tool: board

[<toolName>match[board]then[BoardCard]]
```

The first matching template wins. `toolResult` contains the JSON projection for display. The runtime keeps the complete record. The template changes the view while the model receives the original result. To describe how a plugin works, see the `Describe`, `DataSource` and `Actions` tags proposed in [TW5 #9378](https://github.com/TiddlyWiki/TiddlyWiki5/issues/9378). Prompts explain operations; UI tags control presentation.
