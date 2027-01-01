---
title: 实战：把 Wiki 变成可编程的聊天客户端
sidebar_label: Wiki 可编程客户端
---

本页用一个测试 Wiki 演示 TidGi Desktop 的聊天界面和插件。要在自己的应用里接入正在运行的 TiddlyWiki（TW），先看 [SDK 嵌入示例](./embed.md#wiki-host)。要给默认工作流添加一次回合结束提醒，见 [Wiki 插件贡献与工作流 Hook](./wiki-contributions.md)。请使用支持对应接口的 Desktop、Core 和 CLI。

从三张虚构的野餐任务卡开始。让助手列出任务，把一张卡改为已完成，再核对前后两次结果。过程中会用到两种不同的作用域：

- **界面看当前视图。** `tidgi-language-model` 从显示聊天的 Wiki 读取布局和插槽。React 管理会话、消息窗口和流式正文，TW-React 在其中挂载 Widget。
- **执行看会话绑定。** Desktop 从会话保存的主 Wiki 工作区发现工作流、说明、工具和模型提供商。打开另一个 Wiki 标签页不会重定向调用。初次验证时让显示端和绑定工作区指向同一个 Wiki，并选择本机执行。

应用接入使用 `@memeloop/tiddlywiki@0.5.0` 和 `memeloop@0.11.0`。浏览器和 React Native 从 `@memeloop/tiddlywiki/web` 导入共享请求校验和类型。厂商账号接入见[模型适配器](./adapters.md)。Desktop 功能取决于宿主版本。

## 跑通野餐看板

1. 使用支持这些扩展的 TidGi Desktop、可用的模型和一个测试用文件夹 Wiki。安装 `tw-react` 和 `tidgi-language-model`。普通浏览器版 TW 可以显示看板，但没有 Desktop 的会话和授权服务。
2. 停止 Wiki。把 [tidgi-language-model 仓库](https://github.com/tiddly-gittly/tidgi-language-model) 中的 `examples/board` 整个复制到 `<wiki>/plugins/board`，确保 `plugin.info` 就在该目录内，保留所有 `.meta`。无需修改 `tiddlywiki.info`。重启 Wiki 并刷新视图。
3. 打开 `$:/plugins/linonetwo/board/readme`。确认有 `map`、`signs`、`water` 三张卡。在 **MemeLoop Agent** 或侧边栏 **MemeLoop** 打开已保存的会话，选中这个工作区。等会话空闲，在「工作流」选择「Picnic board / 野餐看板」。先检查来源和代码，再决定是否授权。
4. 发送「调用 `board_list`，把返回的 cards 传给 `board_summary`，不要修改」。逐项核对工具授权。初始数量为 `todo: 1, doing: 1, done: 1`。
5. 发送「用 `board_set_status` 把 map 改为 done，然后重新列出和汇总」。动作返回 `map:done`，新数量为 `0, 1, 2`。展开旧的列表结果，旧卡片仍应显示 `todo`；点击链接查看的是当前看板。
6. 保持实时看板打开，发送「用 `board_highlight` 高亮 map」。预期返回 `map`，只有地图卡旁出现 ★。刷新绑定视图即可清除星标，不改变卡片状态。

这些工具只操作示例数据。要恢复初始值，在插件仍安装时，仅删除自己创建的 `$:/plugins/linonetwo/board/Card/<id>` 本地覆盖条目，让影子条目重新生效。卸载前先切回原工作流，再停机移出插件目录。

## 布局：安排三个区域

在普通条目中放 `<$memeloopAgentChat mode="full" layout="PicnicLayout"/>`，或用 `mode="sidebar"`。`agentId` 可指定会话；`tiddler` 用于从指定条目的 `memeloop-relatedChats` 列表读取关联会话，**不负责绑定工作区**。创建以下 WikiText 条目：

```text
title: PicnicLayout

<$memeloop.header/>

[[打开当前看板|$:/plugins/linonetwo/board/readme]]

<$memeloop.messages/>

<$memeloop.composer/>
```

也可以将 `$:/config/AI/UI/Layout` 的正文设为 `PicnicLayout`，作为整个 Wiki 的默认布局。Widget 的 `layout` 属性优先；显式 `layout=""` 使用标准界面。模板能读 `conversationId`。三个占位 Widget 由宿主在布局作用域导入，各出现一次；不要嵌套另一个聊天 Widget。标题为空或条目不存在时用标准界面；区域缺失或重复时回退到标题、消息、输入区的顺序。移动区域复用同一个会话和输入框，不会创建第二个消息读取器。

## 13 个界面插槽

给普通条目或插件影子条目添加 `$:/tags/AI/UI/` 加下表后缀。忽略草稿，遵循 TW 标签顺序，可用标签条目的 `list` 或贡献条目的 `list-before`、`list-after` 排序。每次挂载都有独立的 `conversationId`。消息插槽及两个过滤器还可读 `messageId`、`turnId`、`messageRole`。

| 后缀 | 放什么 |
| --- | --- |
| `ChatHeader` | 标题操作区的链接或控件 |
| `ConversationMenu` | 标题栏「会话菜单」弹层内容 |
| `Settings` | 标题栏「会话设置」弹层内容；不会自动保存设置 |
| `ChatEmpty` | 空会话提示 |
| `ChatToolbar` | 内置输入工具栏控件之前的内容 |
| `ComposerSelectors` | 内置选择器之后的内容 |
| `ComposerActions` | 加号菜单项；`caption`、`description` 为标签和说明，点击时以 `draft` 变量执行正文动作 |
| `ComposerFooter` | 输入框下方的内容 |
| `MessageHeader` | 消息正文之前的内容 |
| `MessageActions` | 正文之后的按钮 |
| `MessageFooter` | 消息操作之后的内容 |
| `MessageBodyFilter` | 对非流式正文按 `messageText` 选择替换模板 |
| `ToolResultFilter` | `tool` 字段精确匹配工具名；可读 `toolName`、`toolCallId`、`toolResult` |

显示型条目可以直接写 WikiText，或用 `widget` 字段指定已注册的 TW Widget 名。后者随 Wiki 启动加载，修改 JS 后要重启。菜单和设置有贡献时才显示相应按钮。

### 在消息旁添加按钮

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

### 在加号菜单添加操作

`ComposerActions` 的每个条目对应一项可搜索的操作。正文是由用户点击时调用的 Action Widget，`draft` 是当前输入内容。下面的例子把草稿存入一个临时条目。

```text
title: $:/plugins/example/capture
caption: 暂存草稿
description: 把输入内容留在当前 Wiki
tags: $:/tags/AI/UI/ComposerActions

<$action-setfield $tiddler="$:/temp/example/draft" text=<<draft>> source=<<conversationId>>/>
```

### 只改显示，不改模型历史

过滤器条目的正文返回模板标题，不是模板本身。依次检查每个过滤器的首项，首个存在的模板获胜，否则保留默认显示。示例 `ui/ToolResultFilter.tid` 只接管有卡片数组的 `board_list` 结果：

```text
title: $:/plugins/linonetwo/board/ToolResultFilter
tags: $:/tags/AI/UI/ToolResultFilter
tool: board_list

[<toolResult>jsontype[cards]match[array]then[$:/plugins/linonetwo/board/Result]]
```

`toolResult` 是展示用 `payload` 的 JSON 字符串，不是完整执行记录；没有投影时是空串。`toolCallId` 无法可靠配对时也可能为空。模板用 `<$text text=<<toolResult>>/>`、`<$text text=<<messageText>>/>` 或 `jsonget` 配合 `$text` 显示不可信内容，不要把内容拼成 WikiText 执行。

## 工作流：定制会话的执行步骤

`Workflow.mjs.meta` 提供条目字段，`Workflow.mjs` 提供正文。声明条目必须同时带有 `$:/tags/AI/Workflow` 标签和 `ai-workflow: mjs@1` 字段。即使 `entry` 指向另一条源码，标记也要放在声明条目的字段中，只写在 JSON 正文里不会生效。这不是 TW 的 `module-type` 模块。也可以把下面的示例直接存成一个条目：

```text
title: $:/plugins/example/picnic/Workflow.mjs
tags: $:/tags/AI/Workflow
ai-workflow: mjs@1
type: application/javascript
caption: 野餐工作流
description: 通过当前会话工具处理任务
version: 1.0.0
permissions: 模型请求和会话工具

export const capabilities = { inbox: true, promptTemplate: ['persona', 'toolGuides'] };
export default async function* run(ctx) {
  const state = ctx.createState();
  state.workflowSettings = ctx.input.workflowSettings ?? {};
  try {
    const start = await ctx.startTurn(state);
    if (start.step) yield start.step;
    if (start.action === 'stop') return;
    for (;;) {
      await ctx.freezeInbox(state);
      const iteration = yield* ctx.runIteration(state);
      if (iteration.action === 'stop') return;
    }
  } catch (error) {
    await ctx.stopTurn(state, ctx.isCancelled() ? 'cancelled' : 'error');
    throw error;
  } finally {
    await ctx.stopTurn(state);
  }
}
```

选中条目后，宿主把已确认的源码作为本会话的 `workflow`。这段 MJS 自己控制循环：`yield*` 把步骤交还宿主，脚本根据迭代结果决定何时结束。示例没有声明 `toolDisclosure`，因此使用原生工具。要像[默认工作流](./workflows.md)一样按需发现工具，给 `capabilities` 加上 `toolDisclosure: 'script'`。示例沿用宿主的模型调用和工具审批，不复制内置工作流的目标、压缩策略或全部发送模式。切换工作流本身不会执行 `board_set_status`。

**试用回合结束提醒时，先切回内置默认工作流。** 上面的脚本在 `stop` 时直接返回，既没声明也没调用 `agent.beforeTurnEnd@1`。添加 Wiki 条目不会给任意工作流自动插入 Hook。默认工作流才会在拿到最终回复且未取消时检查一次；处理函数只收到本轮工具的名称与成功、失败次数。见[声明、模块和验证步骤](./wiki-contributions.md)。

- **入口。** `entry` 可指向另一条源码条目，默认是声明自身。`type: application/json` 的声明正文是清单，需另指非 JSON 源码。`metadata` 引用的条目只需正文为 JSON 对象，例如 `{"entry":"Program"}`，即使类型是 `text/plain` 也会解析。声明字段优先于清单，清单优先于元数据。选择器跟踪元数据及最终生效的入口；改指其他入口后，后续修改新源码会触发刷新。标签名取 `caption`、`name` 或标题。
- **发现。** 宿主按标题分页读取已保存的声明，复核已选工作流时直接按标题定位。入口和元数据使用 Wiki 标题，最长 512 个字符，方括号和控制字符除外。源码上限 512 KiB。工作流选择器去重后有多种选择时才显示。
- **授权。** 发现只读字段。选择 Wiki 工作流时保留当前身份的提示词树、宿主工具策略和会话历史，绑定该会话、工作区、来源和源码快照。`permissions` 仅供审阅，不是权限授予。已固定的运行继续用原快照；源码、覆盖来源或声明变化后，下一次运行需重新选择确认，或恢复身份自带的工作流。空闲时切换工作区或身份会解除绑定。Wiki 选择器不切换远端执行中的工作流。

## Prompt：先说明用途，按需给细节

**身份提示词树和插件说明是两种输入。** 主树在 `contributions.prompts`，具名树在 `contributions.promptTrees`，由[工作流](./workflows.md)选择。预览和执行共用模板编译器。会话覆盖省略主树时继承身份的主树，设为 `[]` 时只清空主树，不会删除历史、禁用工具或移除其他已选树。

CLI 先合并会话覆盖。若主树中有生效的系统文本且没有 `cli:project-memory` 节点，CLI 会把项目记忆追加到主树。默认读取启动目录的 `memeloop.md`；`projectMemory: ''` 关闭读取，自带 `getAgentDefinition` 的宿主需要显式提供记忆。这个节点不写回身份，但会随请求发给模型，不要放入密钥。

### 用普通条目发布插件说明 {#wiki-directory}

[TW5 #9378 提案](https://github.com/TiddlyWiki/TiddlyWiki5/issues/9378) 用普通条目描述插件。可以只写一条简介，也可以直接给已有的查询或动作添加标签和字段。用 `language` 标注说明的语言（如 `zh-Hans`、`en`）。无需另装技能系统或增加技能标签。

| 标签 | 作者填写的内容 |
| --- | --- |
| `$:/tags/AI/Prompt/Describe` | 正文简述插件用途 |
| `$:/tags/AI/Prompt/DataSource` | `caption` 命名查询，`description` 说明结果和默认范围，`filter` 存 TW 过滤器。正文可补充字段和例子 |
| `$:/tags/AI/Prompt/Actions` | `caption` 命名动作，`description` 说明改动和变量名、格式。正文放实际的 WikiText 动作 Widget，可附说明 |
| `$:/tags/AI/Tool` | 在 JavaScript 模块上声明工具。目录按 `name` 搜索，读取只返回元数据和 `parameters`，不返回源码 |

TW 的 `shadowsource[]`（JS 中的 `getShadowSource()`）决定插件来源，标题前缀或自填的 `plugin` 字段不能证明归属。草稿不参与发现，本地覆盖替代影子条目，只计一次。没有 `Describe` 仍可浏览、搜索。切换 Wiki、编辑条目、变更插件或权限后要重新获取目录。是否缓存是宿主策略；缓存不能替代对当前来源、修订和权限的复核。

### 从工具目录找到 Wiki 目录

提案建议一开始就给出所有可见语言的简介及来源。MemeLoop 的**默认脚本模式**保留渐进披露：模型先看到 `run-tool-script`，`toolGuides` 为空。脚本中 `await tools.tree()` 只给工具分组和数量；`await tools.tree('wiki')` 按名称列出组内短摘要，默认 20 条。`await tools.describe(name)` 才给完整说明和宿主提供的 `parameters`。`wiki-catalog` 是宿主按权限提供的普通工具，没有它就不能靠写死名字访问 Wiki。原生模式下，模板中的 `toolGuides` 可把获准的简介作为 `user` 引用放入请求，不新建用户回合。

`tools.search` 跨组查找**可调用工具**，默认在 `items` 中按相关度列出 10 条短摘要。获准的 `Actions`、`DataSource` 和 JS 模块都可以直接搜到；普通笔记用 `tiddler-search`。插件在 `tools.tree()` 里有独立的 `wiki:plugin:` 分组，直接把返回的 `root` 交给 `tools.tree(root)` 展开。`source.type` 表示贡献类型，`source.pluginTitle` 和 `source.tiddlerTitle` 分别是插件和贡献条目的完整标题。`name` 是调用标识，可能含转义，不要自己拼。

例如，[日历插件的动作](https://github.com/tiddly-gittly/tiddlywiki-calendar/blob/55d4564dcdcf9e5e3078297b34285e952040512e/src/tiddlywiki-calendar/agent/Actions.tid)在正文中说明了三个变量，没有声明 JSON Schema。下面的脚本适用于已加载该插件及其日期过滤器的测试 Wiki：

```js
export default async function ({ tools }) {
  const { items: hits } = await tools.search('新建日程');
  const entry = hits.find(t => t.source?.tiddlerTitle === '$:/plugins/linonetwo/tw-calendar/agent/Actions');
  if (!entry) return hits;
  const tool = await tools.describe(entry.name);
  if (!tool.parameters?.properties?.variables) return tool;
  return tools.call(tool.name, {
    variables: { caption: 'Breakfast', startDate: '2026-05-07T08:00:00+08:00', endDate: '2026-05-07T08:30:00+08:00' },
  });
}
```

`invoked: true` 表示动作被调用，不代表条件成立或已经写入；用查询核对实际结果。若条目提供了宿主支持的 `parameters` 对象 Schema，则按 `tools.describe` 返回的字段直接传参。目录仍适合阅读文档、查看多语言介绍和浏览未开放执行的条目。下面的示例只展开野餐看板。

```js
export default async ({ tools }) => {
  const { items: matches } = await tools.search('wiki 目录', { offset: 0, limit: 10 });
  const catalog = matches.find(tool => tool.name === 'wiki-catalog');
  if (!catalog) return matches;
  const { parameters } = await tools.describe(catalog.name);
  if (!parameters?.properties?.root) return parameters;
  const browse = async args => {
    const page = await tools.call(catalog.name, args);
    return typeof page === 'string' ? JSON.parse(page) : page;
  };
  const groups = await browse({});
  const board = groups.items.find(group => group.root === '$:/plugins/linonetwo/board');
  return board ? await browse(board.next) : groups;
};
```

**`root` 选分组，`title` 选条目，`name` 调用 JS 工具。** 根页的每一项都有 `type`（`plugin` 或 `local`）、`root`、`count`、`introductions` 和下一步参数 `next`。例如本地组的 `next` 是 `{ operation: 'browse', root: 'local' }`。只显示有可见条目的分组，不要根据条目标题猜插件名。

| 目的 | `wiki-catalog` 的参数示例 |
| --- | --- |
| 列出插件和本地分组，默认操作为 `browse` | `{}` |
| 展开本地条目或指定插件，查看角色、标题、说明和语言 | `{ root: 'local' }` 或 `{ root: '$:/plugins/linonetwo/board' }` |
| 在所有分组搜索标题、名称、`caption`、说明和简介 | `{ operation: 'search', query: 'picnic' }` |
| 只在一个分组搜索，并包含可读正文 | `{ operation: 'search', root: 'local', query: 'picnic', fullText: true, limit: 10 }` |
| 读取一个条目，查询的 `filter` 单独返回 | `{ operation: 'read', root: '$:/plugins/linonetwo/board', title: '$:/plugins/linonetwo/board/DataSource' }` |

`search` 必须给非空 `query`，只有它接受 `fullText`。`read` 必须给准确的 `title`，不接受分页参数。两者都可省略 `root`；指定后只在该组查找。`browse`、`search` 和 `wiki-run-query` 每页默认 25 项，`limit` 为 1–100；保留原参数，把返回的 `nextOffset` 作为下一页的 `offset`。没有 `nextOffset` 即已读完。

**同一种语言，两个统计范围。** 用 `calendar` 分别搜索，`tools.search` 的 `missedByLanguage.en` 可能是 3，`wiki-catalog` 的却是 5。前者统计本轮获准且可搜索的工具，后者统计目录范围内的条目（含说明，不含分组）。两者都按来源语言统计，不按搜索词语言统计；未知语言归入 `und`。`total` 是所有命中数，`missed` 只算未命中项，其他页的命中不算漏项。

`text/plain` 原样读取，可信 WikiText 可转成纯文本；纯动作条目可能没有可读正文。

浏览、搜索、读取都不会运行已发布的查询或动作。只要说明足够且工具获准，就可以跳过 `read`，直接用 `await tools.call('wiki-run-query', { title: '$:/plugins/linonetwo/board/DataSource', offset: 0, limit: 10 })` 调用 TW 原生过滤器。结果是标题，不是 `board_list` 的卡片对象。可在 TW 高级搜索中验证看板的过滤器，修改状态前后都应返回三条：

```text
[all[tiddlers+shadows]prefix[$:/plugins/linonetwo/board/Card/]tag[$:/plugins/linonetwo/board/Card]sort[title]]
```

对发布了动作 Widget 的条目，`wiki-run-action` 按完整标题调用原始 WikiText，`variables` 的值都必须是字符串。仅写一段如何使用工具的文字不会执行该工具。见[可验证写入的内存 Wiki 示例](./embed.md#wiki-host)。看板的 `board_set_status` 则是下面介绍的 Desktop 工具，有自己的参数、模板和授权。

### 带参数的 DataSource 分页

假设查询的 `parameters` 声明必填字符串 `category`，`filter` 为 `[tag<category>sort[title]]`。直接调用时按 `tools.describe` 的声明传参。下面的 `name` 是发现的查询工具名；如有 32 个匹配标题，默认第一页返回 25 个，`nextOffset` 为 25，第二页返回 7 个。

```js
async function listEvents(tools, name) {
  const titles = [];
  let offset = 0;
  do {
    const page = await tools.call(name, { category: 'Event', offset });
    titles.push(...page.items);
    offset = page.nextOffset;
  } while (offset != null);
  return titles;
}
```

如果插件声明了 `offset` 或 `limit`，直接调用时同名字段是插件变量。要独立分页，改用 `wiki-run-query`，用 `source.tiddlerTitle` 作 `title`，把所有插件参数放入 `variables`。例如另一个查询还声明了字符串 `limit`，则可以这样取第二页（顶层参数只控制分页）：

```js
await tools.call('wiki-run-query', {
  title, variables: { category: 'Event', limit: '50' }, offset: 25, limit: 25,
});
```

## Tool：谁运行代码，谁能写入

### JavaScript：模块本身就是工具

看板的 `tools/list.js` 和 `tools/list.js.meta` 合起来是**同一个条目**。将以下字段放在 `list.js.meta`，不要再创建 `Tools/List` 条目或用 `module` 字段指向脚本：

```text
title: $:/plugins/linonetwo/board/list.js
type: application/javascript
module-type: ai-tool
tags: $:/tags/AI/Tool
name: board_list
description: Read the three picnic cards from this Wiki. Returns {cards:[{id,caption,assignee,status}]}.
language: en
parameters: {"type":"object","properties":{},"additionalProperties":false}
```

`list.js` 导出 `exports.execute = (args, { $tw, workspaceId, signal }) => …`。它检查取消信号，从 `$tw.wiki.getTiddler()` 读取三张卡，返回 `{result:{cards}}`。Core 取内层 `{cards}` 供结果模板显示。TW 在启动时注册模块，改动后请重启。工具名用 1–64 个 ASCII 字母、数字、下划线或连字符，避免重名；`parameters` 是根为 `type: "object"` 的 JSON Schema 字符串。

### Desktop：固定动作与 MJS 脚本

Desktop 还支持 `kind: action` 和 `kind: mjs`。它们保留自己的声明和执行位置，不是 `ai-tool` 模块。下面的 `tools/SetStatus.tid` 只允许修改指定卡片的状态：

```text
title: $:/plugins/linonetwo/board/Tools/SetStatus
tags: $:/tags/AI/Tool
name: board_set_status
description: 更新一张野餐示例卡的状态
kind: action
location: wiki
parameters: {"type":"object","properties":{"id":{"type":"string","enum":["map","signs","water"]},"status":{"type":"string","enum":["todo","doing","done"]}},"required":["id","status"],"additionalProperties":false}
action: $:/plugins/linonetwo/board/SetStatus
result: $:/plugins/linonetwo/board/StatusResult
```

| `kind` / `location` | 入口和返回值 |
| --- | --- |
| `action` / `wiki` | Wiki 进程执行 `action` 指定的固定 WikiText。读取 `<<arg-id>>`、`<<arg-status>>`、完整 JSON `<<args>>`、`<<workspaceId>>`；`currentTiddler` 为声明标题。执行后把 `result` 指定模板渲染成纯文本，未指定返回 `null`。不是浏览器 DOM 操作 |
| `action` / `client` | 在会话绑定工作区的主 Wiki 视图执行固定动作，并在同一视图渲染可选结果模板。变量和返回规则同上。`action` 省略 `location` 时默认在 `wiki` 执行 |
| `mjs` / `client` | 声明正文是自包含 `export default async ({ input, tools }) => …`。接收调用的 Desktop 宿主通过 `runScript` 在独立 Worker 执行，不是网页，也不直接提供 `$tw`。用 `await tools.tree()` 查看子工具分组和数量，`await tools.tree(root)` 展开短摘要，`await tools.call(name, args)` 仅能调用获授权的子工具 |

`tools/Highlight.tid` 声明 `kind: action`、`location: client`，只接受 `map`、`signs`、`water` 三种 `id`。`HighlightAction.tid` 用 `<<arg-id>>` 设置 `$:/temp/linonetwo/board/highlight`，`HighlightResult.tid` 读回该值。Desktop 完成授权、版本和参数检查后才通过 `wikiOperationInBrowser` 发送。视图会在写入前复核工作区、声明及两个模板的来源和内容。视图缺失或不同步时调用失败，不会改发到当前标签页或服务端。切换执行位置会改变修订，需要重新授权。

同为 `client`，`board_summary` 是 `kind: mjs`，由 Wiki 宿主的独立 Worker 运行。它可以接收 `{cards}` 独立计算。子工具目录包含 `board_list` 时，传入 `{}` 即可自动读取。它是插件作者提供的固定脚本；[模型主动调用的 `run-tool-script`](./workflows.md) 则在智能体执行端编排本轮工具。

工具目录按会话取快照。Desktop 在授权前后检查绑定，按会话、工作区、调用端和修订确认权限；执行前复查声明、来源、固定模板或模块并校验参数。过期描述符不能运行。动作只接受变量，不把模型输入拼进代码。停止可终止 MJS Worker，服务端 JS 要主动响应 `signal`，已发生的写入不会回滚。只安装可信插件，独立线程不是权限沙箱。

远程执行端必须已获设备授权且与会话指定的执行节点一致。Wiki 宿主核对工具名和修订，并按会话、对端、运行和调用 ID 记录回执。重复请求可复用已完成结果；若上次写入结果不明，先查原条目，不要用新 ID 盲目重试。配对不意味着任意设备可控制当前屏幕。

### 把计算交给配对的 CLI

1. 在装有看板的桌面端绑定工作区，先选用执行端已有的工作流。在「执行位置」选择已配对且支持智能体执行的 CLI。桌面端负责提供 Wiki，CLI 负责运行这一轮对话。
2. 从桌面端的 Wiki 发送「只调用一次 `board_summary`，传入空对象，告诉我各状态数量」。首次使用时，按提示分别确认汇总脚本和读取卡片的工具。
3. 展开 `board_summary`，应能看到它自己的 `board_list` 子调用。两端支持嵌套调用时，脚本的 `tools.call` 会回到执行端检查权限、分配父子调用 ID，再调用对应的宿主。给模型的下一次请求只包含汇总结果。较早的设备可先显式调用 `board_list`，再把 `cards` 交给汇总工具。

子调用目录只在这次父调用期间有效。停止会沿调用链传播。脚本源码留在 Wiki 宿主；CLI 获得工具名、说明、参数结构、修订和可选指南摘要，调用时双方还会交换参数和结果。另一个对话无法复用这次调用的授权。

若 CLI 运行默认工作流，配对的 Desktop 还可提供回合结束 Hook。它在来源 Wiki 中执行，`exports.execute({ tools })` 里的 `tools` 是计数数组，不是 `board_summary` 的 `tools.call`。授权处理函数不会自动授权写卡片。提醒只要求助手复核；是否需要更新、调用哪个工具，仍取决于任务和本轮可用的工具。

对照会话记录和最近一次模型请求：提醒在原回合中是带 `metadata.workflowInput` 的 `agent` 步骤；续行时 provider 只收到这条提醒的 `user` 角色和正文，不接收 `hidden: true` 或工作流元数据。

## Provider：声明模型路由，凭证留在宿主

以下是可选的独立条目，**不随看板安装**。示例地址不可用，请改为你控制且已在 Desktop 配置的 OpenAI 兼容端点。

```text
title: $:/plugins/example/models/Route
tags: $:/tags/AI/Provider
type: application/json

{"plugin":"$:/plugins/example/models","id":"team","name":"Team models","baseUrl":"https://models.example.invalid/v1","models":[{"modelId":"notes","wireModelId":"team-notes-v1","apiMode":"chat-completions"}]}
```

1. 正文是严格 JSON。`modelId` 是选择器使用的逻辑名，`wireModelId` 是线上模型名，`apiMode` 为 `chat-completions` 或 `responses`。每条声明列出 1–128 个模型。宿主按标题排序，每次读取 64 条声明，直到读完整个目录。授权窗口可逐页查看模型路由，再选择本机账号。密钥和请求头由宿主管理。
2. 使用 HTTPS；仅 `localhost`、`127.0.0.1`、`[::1]` 可用 HTTP。地址不得含用户信息、查询串或片段。先在宿主启用相同规范化端点且有密钥的本地 OpenAI 兼容账号。会话选择本机或已配对的执行设备时，可在绑定工作区的模型选择器中选择该模型并确认绑定。可在当前 Wiki 提供商的加号菜单操作中管理或撤销授权。
3. **账号绑定**按工作区和提供商身份保存。身份包含工作区、插件、`id`、规范化端点和模型路由，改显示名不变，改路由需重新授权。密钥只留在宿主，不写入 Wiki，也不发给执行设备。
4. **模型转发按对话授权**，不会把提供商发布成全局设备模型。远程执行端必须是本地配对、通过设备授权且由该活动对话指定的节点。模型所有者核对对话当前选择的所有者、提供商、模型和本地凭证。实际推理还需证明该回合由所有者发起、仍在运行且未取消。仅配对或绑定账号不能让其他对话或其他设备借用模型。

**找不到扩展时**，先检查会话是否已保存、未关闭且不处于预览，是否绑定了已启动的主 Wiki 而非子 Wiki 或休眠工作区。再检查 `.meta`、标签、工具名、Schema、覆盖条目和模块重启情况。普通模板随 TW 刷新；不要用界面已更新来判断服务器代码已重载。
