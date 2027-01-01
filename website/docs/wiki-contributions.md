---
title: Wiki 插件贡献与工作流 Hook
sidebar_label: 插件与工作流 Hook
---

如果助手在调用工具失败后仍给出了最终答复，可以请它在结束前复核一次。下面用两个 TiddlyWiki（TW）条目实现这个提醒，不需要修改工作流、安装看板或向模型开放新工具。

**当前实现**：Core 提供调用协议。每个 MJS 可以声明自己的版本化贡献点，Desktop 从已加载的 Wiki 收集对应的处理函数。内置工作流 `builtin:agent-tool-loop/default` 声明了 `agent.beforeTurnEnd@1`。支持配对 Hook 的 CLI 也能运行该工作流，处理函数仍在来源 Desktop 上执行。其他工作区和副本策略见文末规划。

**嵌入式宿主**可用 [`@memeloop/tiddlywiki` 的 `createWikiHost`](./embed.md#wiki-host) 将真实 TW 实例接入 `WorkflowContext`。`access: 'trusted'` 时，`resolveWorkflowHookHandlers` 为本轮声明的贡献点提供处理函数；`read` 不提供。下面的 Hook 仍用 `ai-entry` 指向 `ai-hook` 模块。只有 [JavaScript 工具](./wiki.md#wiki-directory)把工具声明直接放在 `ai-tool` 模块上。

## 给默认工作流加一个提醒

在测试用的可写主 Wiki 中保存以下两条。第一条是声明，正文留空。`ai-entry` 必须是第二条的完整标题，不是文件路径、包名或一段脚本。

```text
title: $:/plugins/example/review/CheckFailures
tags: $:/tags/AI/Hook
ai-hook: agent.beforeTurnEnd@1
ai-entry: $:/plugins/example/review/check.js
```

第二条是 TW JavaScript 模块。下面是插件目录中 `check.js` 的完整内容。如果用条目编辑器创建，把头部三个字段填入对应字段，正文从 `exports.execute` 开始。

```js
/*\
title: $:/plugins/example/review/check.js
type: application/javascript
module-type: ai-hook
\*/
exports.execute = function ({ tools }) {
  if (!tools.some(tool => tool.failed > 0)) return;
  return {
    action: 'continue',
    prompt: '本轮有工具调用失败。请核对它是否影响结论，必要时更正答复。不要自动重试写入。',
  };
};
```

1. 重启该 Wiki，让 TW 注册模块。打开已保存的活动会话，绑定此 Wiki，选择本机执行，使用带内置默认工作流的身份。[野餐看板实战](./wiki.md)里的精简 MJS 没有调用这个 Hook。
2. 先发一条无需工具的消息。若弹出授权，核对工作区、调用设备、处理条目、贡献点和修订。授权发生在执行处理函数**之前**，即使它最终不返回提醒。
3. 在测试环境让一个无副作用的工具返回失败，随后让助手正常答复。检查同一回合的后续模型请求：原答复之后应多一条复核提示。若整轮因异常或取消而中止，没有最终回复，就不会走这条路径。

处理函数的第一个参数形如 `{"tools":[{"name":"lookup","succeeded":2,"failed":1}]}`。这里的 `tools` 是本轮已记录的工具结果按名称汇总的计数，包含脚本子调用，**不是**可调用的工具目录。没有调用时是空数组。它不含参数、结果正文、聊天记录或可用性标志。成功次数也不能证明某个目标已写入或同步。项目插件可自行判断哪些工具与任务有关，工作流无需知道项目类型。

## 一次提醒如何生效

工作流导出 `contributionPoints` 声明接口，执行时主动调用 `ctx.hooks.call('agent.beforeTurnEnd@1', { tools: ctx.toolActivity() })`。仅给条目打标签不会改变其他 MJS 的控制流。

- **触发**：默认工作流在迭代返回 `stop`、存在 `finalMessageId` 且未取消时检查一次，不在每批工具之后检查。处理函数按 TW 标签列表顺序执行；省略返回值让下一个处理函数继续。第一个符合格式的 `{ action: 'continue', prompt: '非空白文本' }` 结束这次 `bail` 调用。都没有建议就正常结束。
- **记录**：Core 在调用处理函数前用原 `turnId` 和贡献点名构造消息 ID，检查本次运行已消费的 ID，以及存储支持查询时已保存的消息。已有记录就跳过。提醒是原回合中的一个 `agent` 步骤，`metadata.workflowInput` 记录贡献点名。它不新建用户回合，也不覆盖先前答复或工具调用与结果。
- **模型请求**：检查续行的实际请求时，提醒应只有 `{ role: 'user', content: '提醒正文' }`。这里的 `user` 是模型接口的输入角色，不代表用户发送了这段话。不要把提醒标为 `hidden: true`，也绝不能把 `hidden` 或 `metadata.workflowInput` 传给 provider。
- **上限**：每个回合在这个贡献点最多追加一次提醒，所有处理函数共享这一次机会。续行可包含多次模型或工具调用，但不会再次触发这次复核。去重针对提醒消息，不保证插件副作用只发生一次。提醒应只返回建议；写入仍需走正常工具授权。

## 来源、授权与数据边界

**本机。** Desktop 从会话绑定且已运行的可写主 Wiki 发现贡献，不唤醒休眠工作区，不跟随前台标签。草稿、未注册模块或与启动时源码不一致的条目不参与发现。每轮绑定处理函数，调用时复核工作区、会话、执行设备和修订。修订包含声明与模块的来源、贡献点和模块正文。即使正文不变，本地覆盖影子条目也可能使旧授权失效。修改模块后重启 Wiki，再开始新一轮。

**配对执行。** 由持有 Wiki 的 Desktop 发起这一轮，选择已配对且可信的普通 CLI 执行。CLI 从运行记录的 `requestPeerId` 找来源；来源端核对设备授权、会话指定的执行端和仍在运行且未取消的请求。发现时交换的是处理条目标题、贡献点和修订。调用另带会话、运行、调用 ID、预期修订及输入，返回 `pass` 或 `value`。不会把处理模块发给 CLI，也不会因配对而授予任意 Wiki 的访问权。

**代码与数据。** TW 调用 `exports.execute({ tools }, { $tw, workspaceId, signal })`。第二个参数是来源端的本地上下文，不经 RPC 传输。模块能访问真实 Wiki，只安装可信代码；异步操作应响应 `signal`。取消不能回滚写入。返回的提醒会进入持久历史和模型请求，不要把凭证、私有正文或未经检查的工具输出塞进提醒。

**提示词。** [身份提示词树](./workflows.md)和[插件指南](./wiki.md)与回合提醒是不同的输入。提醒写入历史，预览不会执行结束 Hook。不要把提醒再复制到每次请求的系统提示中。

默认工作流启用[脚本发现](./workflows.md#wiki-script)时，预览请求的 `tools` 里只有 `run-tool-script`。即使 MJS 的 `capabilities.promptTemplate` 包含 `toolGuides`，该片段也为空。脚本调用 `(await tools.search('wiki')).items` 找工具，`await tools.describe('wiki-catalog')` 取参数和附带的简介，`await tools.call('wiki-catalog', {})` 列分组。把某组的 `next` 传给同一工具即可展开。目录变动不会改写请求前缀。这里的 `tools` 是脚本 API；上面 Hook 的 `tools` 是计数数组，不能执行这些调用。

原生模式下，`['persona', 'toolGuides']` 把获准的指南放在身份模板和示例之后、历史之前。用 `['toolGuides', 'persona']` 可把指南放在示例之前，`['persona']` 则省略指南，工具权限保持原样。`persona` 必须出现一次，每个片段最多一次。系统消息和压缩记忆始终在前，指南是带来源的 `user` 引用，无法借排序提升权限。

### 在提示词编辑器里核对模型请求

在支持请求检查的宿主中，打开会话的 **+ → 预览提示词**。可选项取决于查看端和执行端的版本；能预览下一次请求，不代表能查看上次请求。

- **下一次请求**按执行设备当前可读的模板、历史和草稿编译。预览只读；正式发送若触发压缩，模型会收到压缩后的历史。只有正式运行期间才授权的远端工具和指南，要等本轮开始后才能确定。
- **上次请求**查看执行设备交给模型适配器的最后一份输入，包括模型选择、消息、工具定义和工具选择策略。它与当前草稿、修改后的模板无关。这里查看的是适配器输入，HTTP 头、密钥和服务商的缓存统计属于其他层。

树形视图按来源定位，消息视图按模型收到的顺序阅读。比如 `user` 角色也可能是工作区引用或工作流提醒。原始请求按需分块读取；打开后，切换执行设备仍从原节点读取这一份，重新打开才解析新位置。快照只留在执行设备内存里，每个会话只保留最新一份。桌面和 CLI 默认保留最近三个会话，手机保留一个；进程重启后从下一次发送重新记录。

嵌入应用时，直接向当前执行会话的 `runtime` 请求预览。它使用已安装的工具参数、插件和工作流，读取历史但不提交草稿。`prepared.request` 是模型适配器的输入，`prepared.provenance` 按相同顺序说明每条消息的来源。

```ts
import type { MemeLoopRuntime } from 'memeloop';

export async function preview(runtime: MemeLoopRuntime, conversationId: string, draft: string, signal: AbortSignal) {
  const { prepared } = await runtime.preparePromptPreview({ conversationId, inputText: draft, signal });
  return prepared;
}
```

## 在服务器 CLI 上使用本地 Wiki

使用 `memeloop-cli@0.10.0`（Node.js 24+）。在 CLI 读取的 `memeloop-cli.yaml` 中配置已有 Wiki 的**父目录**：

```yaml
wikiPath: /srv/wikis
wikiAccess: read
```

此例读取 `/srv/wikis/default/tiddlywiki.info`。没有配置时不会另建一个后台 Wiki。只加载可信来源的 Wiki，`read` 不会隔离 TW 自身的启动代码。

CLI 笔记工具按显式 `workspaceId`、当前对话在该设备上的选择、设备默认库的顺序取用。`wiki-list` 列出已知知识库，`tiddler-list` 才列出条目。默认库尚未创建时读到的是空集合，第一次 `tiddler-put` 才落盘。用 `wiki-create` 指定项目 Wiki 的绝对目录，已有 `tiddlywiki.info` 时可复用；将返回的 `workspaceId` 原样传给 `conversation-update` 的 `wiki`，传 `null` 恢复默认。ID 仅对所属设备有意义。选择笔记库不会切换插件目录。

- `read`：有可见贡献时提供 `wiki-catalog`。CLI 还为本地会话提供普通笔记工具，如 `tiddler-search`（关键词）、`tiddler-read`、`tiddler-list`、`tiddler-backlinks`、`tiddler-recent` 和 `wiki-list`。技能说明也是普通条目，例如 `await tools.call('tiddler-read', { title: 'Skills/Notes' })`。
- `trusted`：还可提供已发布的 `wiki-run-query`、`wiki-run-action`、JS 工具和工作流 Hook。CLI 支持 `tiddler-put`，并按宿主实现提供 `tiddler-patch`、`wiki-list-plugins`。以本轮实际发现及授权为准；[嵌入其他宿主](./embed.md#wiki-tools)时需自行提供普通笔记工具。

配置模型后，可将下面的标题换成已有条目，验证一次性问答。`--print` 将智能体的可见回答写入标准输出，不会把工具参数或工具回执当成回复。

```sh
memeloop chat --print --prompt "读取普通条目 Skills/Notes，总结其中的操作步骤。"
```

CLI 代表配对客户端执行时，按本轮请求方解析工具和 Hook；远端来源不可用时不改用服务器的 Wiki。要给自己的 Web 应用提供后端 Wiki，可以不用 CLI，直接使用 [Node 适配器与会话桥](./embed.md#session-bridge)。

## Core 的调用约定

自定义工作流可以声明其他带版本的贡献点，但还需宿主提供匹配的处理函数。声明包含 `mode`、`input` 和 `output` JSON Schema、`onError`。调用未声明的名称会报错。没有处理函数时，仅 `waterfall` 返回输入，另两种模式返回 `undefined`。

| 模式 | 处理函数返回有效值时 |
| --- | --- |
| `series` | 校验结果，继续按顺序调用，最终返回 `undefined` |
| `waterfall` | 将新值交给下一位，最终返回最后一个有效值 |
| `bail` | 立即将值交回工作流，由工作流决定是否继续本轮 |

有处理函数时，Core 校验输入并传入独立的 JSON 快照。仅 `undefined` 表示跳过；`false`、`0`、空串和 `null` 都要按输出 Schema 校验。默认贡献点用 `report`：调用抛错或输出无效时记录诊断，继续尝试下一位。`fail` 把错误抛回工作流。输入不合法和取消不会被 `report` 吞掉。必须执行的权限检查应留在宿主，不能依赖一个可能缺席的处理函数。

## 规划：项目副本与工作流分发

**以下是设计目标，不是当前路由或可用性承诺。** 当前配对执行依赖本轮已授权的来源，不会在它离线时自动换副本，也不会把选中的 Wiki 工作流源码自动部署到另一台设备。

### 先确定谁在运行

假设你在手机上看对话，Windows 的「项目」Wiki 存着看板，MWC CLI 负责运行智能体。三者各自回答一个问题：

| 角色 | 谁决定 | 负责什么 |
| --- | --- | --- |
| 执行节点 | 会话的执行位置 | 运行选中的 MJS 工作流，调用模型，使用节点本地工具，记录运行状态 |
| 项目 Wiki | 会话绑定的逻辑工作区及其授权副本 | 从运行中的 TW 实例提供工具、使用说明、提供商、工作流和 Hook 处理函数 |
| 查看端 | 每个打开对话的视图 | 展示同一份历史；在 Wiki 里查看时，由这个视图的 Wiki 提供 UI 贡献 |

这些是角色，**用户只选执行位置和工作区**。三者可以位于同一设备。转发流量的设备只负责传输。打开另一个视图、切到手机或换一条网络路径，都保留原有会话绑定。

| 查看方式 | 显示的 UI | MWC 调用 `board_set_status` 时 |
| --- | --- | --- |
| 手机原生聊天，Wiki 已关闭 | 共享聊天 UI | 调用 Windows 项目 Wiki |
| 手机原生聊天，另一个 Wiki 在运行 | 同上 | 同上 |
| 手机上另一个 Wiki 的侧边栏 | 手机当前 Wiki 的插槽、按钮和渲染器 | 同上；本机按钮可以单独操作手机视图 |
| 手机发起本轮，同一项目的 Wiki 已载入 | 原生聊天或项目 Wiki 侧边栏 | 优先该在线、可写且具备看板工具的副本 |
| 两个客户端同时查看 | 各自渲染 | 同一次调用只更新一次看板 |
| Windows 只做中继，会话绑定 MWC 的 Wiki | 由当前视图决定 | 使用 MWC 的 Wiki |

“在这里打开笔记”是查看端 UI 动作。“修改项目卡片”是会话工具。需要真实页面的工具绑定到**指定 Wiki 的视图**，例如现有 `location: client`。原视图关闭时，返回该视图已关闭的结果。跨设备 RPC 复用现有会话和运行授权。中继身份、同名目录或相同 Git 地址都不能证明两份 Wiki 可以互换。

### 两个用途，沿用一个工作区选择器

**选择器选项目，不选写入设备。** 目标由宿主解析，并在工具说明中写明用途和 Wiki 名称。模型使用已绑定的工具，不猜设备 ID。

- **项目内容**：用户指定的笔记、项目看板与交付物。会话保存逻辑工作区 ID、首选副本及明确的用户选择。指定某台设备时只向该设备写入。由用户发起的一轮，优先使用发起端上同一项目的活跃副本。定时任务从会话首选副本开始。只读查看、打开别的 Wiki 或切换网络路径都不改变正在执行的调用。
- **执行记忆**：执行节点上明确启用、授权的本地记忆 Wiki。默认提示词引导智能体先搜索，再用短小、带证据的条目记录决定和未决问题；用 `[[链接]]`、标签和反向链接组织。压缩前保留入口条目和下一步，恢复后沿相关链接按需读取。只有宿主提供相应工具时才使用。私有记忆与项目看板各走自己的工具；两种用途可以指向同一 Wiki。
- **界面动作**只影响当前查看端。手机原生聊天即使有另一个活跃 Wiki，也使用会话已绑定的项目。需要切换项目时复用已有工作区选择器；多副本状态放在工作区详情中。

#### 写入和离线

每次写入只选一个目标。可切换的仅限声明支持副本写入的项目数据工具。设备专用工具、视图动作和插件处理函数始终跟随其来源。普通 Git 克隆需先确认逻辑工作区身份和同步关系；相同插件、权限、目标卡片和预期版本都匹配后，才可用作备用副本。

1. **发出前已知离线**：手机 Wiki 未载入、休眠或明确因离线而未接收时，按会话首选副本、执行节点的同项目副本依次检查。所有副本均不可用时返回“需要打开项目 Wiki”，保留进度供用户重试。权限拒绝直接呈现给用户。
2. **已发送，回执丢失**：为同一操作保留稳定的操作 ID，先向原副本查询回执或读取目标版本。结果未知时显示“待确认”。单机回执只能在原设备去重，跨副本重试需要可共享的幂等记录或明确的未执行证明。普通写入超时后直接换设备会产生重复副作用。
3. **已提交**：记录目标副本、条目与版本，向查看端返回新状态。手机在线时可立即显示工具结果，Wiki 文件在下一次正常同步中到达。把“已写入 Windows”与“已同步到手机”分开显示。

Git 可以合并不同文件的改动，却可能在同一卡片上产生冲突。建议每张卡一个条目，进度记录用操作 ID 命名的独立条目，看板按查询汇总。修改卡片状态时检查原版本；版本变化后先读最新内容，再决定是否仍需更新。避免每次都改写整张看板或共用的列表字段。

### 只使用运行中的 Wiki

1. **安装一次。** 社区插件使用 TW 插件格式，通过 Wiki 插件管理器或服务器的 `tw-cpl` 安装。目录插件和插件条目的加载、影子条目覆盖、禁用、排序与刷新全交给 TW。宿主读取已启动实例的有效条目。取消独立插件扫描、清单索引和后台预加载。npm 仍用于分发 SDK。
2. **默认工作区是通用偏好。** 桌面首次创建的主 Wiki 成为默认值，已有用户首次迁移时取列表首个主 Wiki，随后保存稳定 ID。移动端复用 `defaultWorkspaceId`，发现列表标注“此设备的默认工作区”，同步后由用户决定是否设为本机默认。CLI 可指定本机 Wiki；纯计算节点可直接运行内置工作流。
3. **一个会话绑定一个项目。** 新建时优先采用显式选择或发起会话的 Wiki，其次是本机默认工作区；显式“无工作区”优先。将选定项目随会话保存。更换默认值只影响后续选择。切换执行位置保留项目，并重新检查连接与权限。执行记忆随执行节点解析。
4. **运行中才提供能力。** 在发起新一轮时向绑定项目的在线 TW 实例查询有效贡献。休眠、关闭或尚未加载的副本停止贡献。所有副本都休眠时保留项目绑定，只列出宿主能力。用户正常打开 Wiki 后，下一轮重新发现贡献。移动端无需常驻 Node、隐藏 Wiki 或另写文件解析器。
5. **运行期间以本轮为准。** 本轮固定选用的工作流版本、工具描述和处理函数标识，调用时核对来源与版本。Wiki 退出后停止向它发起调用；已经分发的调用沿用取消和结果回执。必需能力缺失时明确指出需要打开哪个 Wiki，选用其他工作流由用户决定。可选贡献留到下一轮重新发现。历史结果按保存的内容显示。

桌面、移动端和 CLI 共用这套规则。浏览器 UI 只在页面存在时生效；TW JS 模块遵循 TW 启动和刷新规则，WikiText 插槽随视图刷新。手机作为查看端时，关闭手机 Wiki 只影响其本地贡献。若会话恰好绑定手机 Wiki，远端也会失去该来源提供的能力。

### 工作流和处理函数分开

**执行位置菜单只列执行节点。** 工作流菜单列出执行节点提供的工作流，以及会话 Wiki 中与该节点兼容的工作流，标明来源。首版采用两条路径：

- 内置工作流或执行节点运行中的 Wiki 已提供的工作流，直接按标识和版本选择。选用节点本地 Wiki 的行为插件时，将该 Wiki 设为会话来源。
- 从绑定的 Wiki 选中一份可移植 MJS 时，执行节点在授权后仅接收本轮选中的、自包含的工作流源码与版本。它通过 `ctx` 使用工具。引用 `$tw`、DOM、本机路径或平台专用模块的脚本留在兼容宿主。选中的整份工作流运行至本轮结束，下一轮再检查来源。

插件其他代码留在原 Wiki。尤其是 Windows 截屏处理函数：MWC 只发送约定的输入，Windows 运行函数并返回结果。若目标是操作 MWC 的文件，应调用执行节点的文件工具。设备专属操作通过工具绑定实际设备，避免把 `portable`、`client` 或“当前设备”列成执行位置。首版省去插件包推送、远程自动安装、跨设备脚本缓存以及离线回放。

## 动作回执

`wiki-run-action` 的 `invoked: true` 仅表示已调用。用 TW 原生消息在实际执行的分支内同步报告一次：

```text
<$action-createtiddler $basetitle="Note" text="Hello">
  <$action-sendmessage $message="tm-ai-action-result" status="success" message="Saved" createdTitle=<<createTiddler-title>>/>
</$action-createtiddler>
```

失败分支可改发 `<$action-sendmessage $message="tm-ai-action-result" status="failure" message="Missing input"/>`。`outcome` 为动作自报的 `success` 或 `failure`；可选 `message`（最多 1024 个 UTF-16 单元）和 `createdTitle`（非空，最多 256 个单元）。未报告、重复、格式错误或超限时为 `unknown`。`title` 仍是动作名。按 `createdTitle` 回读并核对字段；没有标题时按业务键查询，重试前先确认是否已写入。

## 分层检索与 CLI 交接

先用 `tools.search(query)` 查工具名和说明，再用 `wiki-catalog` 的 `operation: "search"` 查条目元数据；需要时加 `fullText: true` 搜可读文档（不搜 JS 源码）。读取每页 `.items`，若有 `nextOffset`，将它作为下一次的 `offset`，保持查询条件不变。工具搜索的分页选项放在第二个参数中。

启用 `noteHandoff: true` 后，CLI 可沿用当前对话的可读写知识库，也可以用 `knowledgeWorkspaceId` 显式指定交接库。工作流会记录实际读回的入口及其库 ID。缺少必要工具或未验证入口时回退到常规上下文压缩。用 `tiddler-recent` 的 `.tiddlers` 找最近修改的标题，再用 `tiddler-read` 核对。用 `[[链接]]` 串联笔记，无需新增标签。
