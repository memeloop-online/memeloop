---
title: 在应用中嵌入智能体
---

给商品页加一个能查库存的助手。用户问「A1 还剩几件？」，模型请求调用 `lookupStock`，宿主查到 7 件，模型再根据工具结果流式回答。接着在同一个会话里追问，收到第一个文本片段就模拟点击「停止」。

如果应用已经在运行 TiddlyWiki，或想用 Node 创建一个真实的内存 Wiki，可以直接看[嵌入 Wiki](#wiki-host)。

[适配器](./adapters.md) · [包与 API](./reference.md) · [开发指南](./developer/overview.md)

版本以本仓库为准。若注册表中没有对应版本，请用匹配的本地包。

## 1. 先在本地跑通

使用 Node.js 24 或更高版本。将 [`website/examples/embed.mjs`](https://github.com/memeloop-online/memeloop/blob/master/website/examples/embed.mjs) 复制到空目录。在这个目录中运行：

```sh
npm init -y
npm install memeloop@0.11.0
node embed.mjs
```

安装依赖后可以断网运行，不需要密钥。示例使用真实的 MemeLoop 运行时、内存存储和按固定顺序响应的本地模型提供方。成功时看到：

```text
A1: 7 left. [completed]
Checking... [cancelled]
OK: 1 tool call, 3 model requests, 1 conversation
```

三个请求分别用于选择工具、根据结果回答、处理追问。把工具返回的 `'7'` 改成 `'8'` 再运行，第二次请求的断言就会失败：示例检查的是模型实际收到的结果。下文的代码片段都对应这个文件，除非注明替换，否则不必再粘进去。

## 2. 让宿主决定模型和工具

`persona.workflow` 选定默认 MJS，`persona.contributions.prompts` 保存库存助手的系统节点。宿主在 `definition` 中展开这份身份，再加上 `toolPolicy`。`storage.getAgentDefinition(id)` 按 ID 返回该定义。模型由宿主在创建运行时时绑定：

```js
const route = { modelId: 'stock', wireModelId: 'local-stock-v1', apiMode: 'chat-completions' };
const modelProviderRegistry = new ProviderRegistry();
modelProviderRegistry.register({ kind: 'host', ownerId: 'shop' }, provider, { models: [route] });
const storage = createStorage();
const runtime = createMemeLoopRuntime({
  localNodeId: 'shop-demo', storage, tools, modelProviderRegistry,
  defaultModelConfig: { providerId: provider.name, modelId: route.modelId },
}, { allowEphemeralRunState: true });
```

助手没有指定模型，因此使用 `defaultModelConfig`。`providerId` 选中已注册的提供方，`modelId` 是应用内的名称，`wireModelId` 是上游实际接受的模型名，`apiMode` 指定请求协议。只改一个显示名称不会切换模型。

示例在 `toolPolicy.disabledTools` 中禁用 `run-tool-script`，让[默认工作流](./workflows.md)走原生调用。开启脚本发现时模型只看到 `run-tool-script`，不能沿用本例模拟提供方直接请求 `lookupStock` 的写法。若宿主授权，脚本内可用 `await tools.call('lookupStock', { sku: 'A1' })`。

原生示例中有三处要对齐：`definition.toolPolicy.allowedTools` 选择 `lookupStock`，`tools.getToolParameterSchema` 提供参数结构，`tools.getTool` 返回宿主执行的函数。观察一次调用：

1. `provider.chat(request)` 在 `request.tools` 里找到工具，发出结构化调用，然后以 `tool-calls` 结束本轮生成。

   ```js
   yield { type: 'tool-call', toolCallId: 'stock-1', toolName: 'lookupStock', input: { sku: 'A1' } };
   yield { type: 'finish', finishReason: 'tool-calls' };
   ```

2. 运行时调用宿主函数。它只接受一个值为 `A1` 的 `sku` 字段，返回 `{ result: '7' }`。换成数据库时，用登录用户的权限查询其店铺；不要相信模型传来的店铺 ID。参数结构不能代替校验和授权。
3. 运行时再次调用模型。最后一条消息的 `role` 是 `tool`，`content[0]` 是带同一 `toolCallId` 的 `tool-result`。示例从 `output.value` 取库存，发出两段 `text-delta`，再以 `stop` 结束。界面无需解析工具指令或再次执行工具。

## 3. 保存会话，区分一次发送和一次模型请求

```js
const { conversationId } = await runtime.createAgent({ definitionId: definition.id });
// send 是示例里的宿主函数，会等到运行结束。
const first = await send(conversationId, 'How many A1 are left?', {
  signal: AbortSignal.timeout(5000),
  onText: text => process.stdout.write(text),
});
const page = await storage.getFullContentMessagePage(conversationId, {
  limit: 10, maxBytes: 65536,
});
console.log(first.state, page.items.map(m => m.role));
```

第一条提问只产生一个 `runId`，却请求了两次模型。存下来的四条消息依次是 `user → assistant → tool → assistant`。第一条助手消息包含工具调用，最后一条才是回答。追问时复用 `conversationId`，不要重新创建助手或把整个聊天记录拼进问题。示例会检查第三次模型请求里是否包含上一次回答。

`createStorage()` 只实现这个单节点、两轮短对话需要的部分：写入元数据和消息事件，按会话维护时钟和分页视图。两轮都能放进最近消息窗口，所以压缩查询返回空页。进程退出后历史和运行状态都会丢失。

上线时，把会话 ID 与用户绑定，持久化稳定的 `localNodeId`。实现完整的 [FullAgentStorage](pathname:///api/interfaces/browser.FullAgentStorage.html)，在隔离测试库上运行 `memeloop/testing` 的 `assertStorageConformance(storage)`。把第二个参数改成 `{ runStateStore }`，提供持久化的 [AgentRunStateStore](pathname:///api/interfaces/index.AgentRunStateStore.html)。只保存聊天记录不能恢复运行状态；需要原子重试时，还要让两种写入共享事务。

## 4. 把流式回答和停止按钮接到界面

让 Node 服务端或桌面主进程持有 `runtime`。示例的 `send` 将 [运行时更新](pathname:///api/types/index.MemeLoopRuntimeUpdate.html) 转换成文本回调和最终状态：

- 先调用 `subscribeToUpdates(conversationId, receive)`，再 `await runtime.sendMessage({ conversationId, message })`。返回的句柄只表示请求已受理。先暂存早到的更新，拿到句柄后只处理同一 `runId`。
- 对 `agent-step`，只把 `step.type === 'message'` 且 `step.data.type === 'text-delta'` 的 `step.data.text` 追加到临时气泡。不要把原始事件、推理内容或工具参数转发给界面。
- 每次发送用新的 `AbortController`。停止按钮触发 `abort()`，宿主的 `send` 将信号转成 `runtime.cancelRun(handle.runId)`。自定义提供方要把 `request.signal` 传给底层请求。取消不能撤销已经完成的写入。
- 收到 `agent-done`、`agent-error` 或 `cancelled` 后结束订阅。取消可能晚于完成，以 `getRunStatus(runId)` 为准。用存储中的最终消息替换临时气泡，避免重复显示。用 `finally` 清理监听器，宿主退出时再 `await runtime.dispose()`。

跨进程时，界面只发送问题和会话引用。宿主对发送、订阅、停止都校验会话归属，每个会话只允许一次在途发送。把控制器留在宿主，按用户和本次发送的 ID 查找，断开连接也要清理。通过 SSE 或受限 IPC 发送文本和状态，前端用 `textContent` 渲染；向用户显示本地化的错误提示，不透传异常。对修改库存等有副作用的工具，执行前另做确认和幂等检查。

## 5. 可选：接入真实提供方

下面的替换会把对话和工具结果发给上游，可能产生费用。仅在可信宿主中安装 `npm install @memeloop/ai-sdk@0.2.0`，通过密钥管理器或宿主环境提供 `OPENAI_API_KEY`。用下面的代码替换从 `const route` 到本地 `provider` 定义结束的部分，保留注册和运行时代码：

```js
import { createLLMProviderFromAccount } from '@memeloop/ai-sdk';

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error('Missing OPENAI_API_KEY');
const route = { modelId: 'stock', wireModelId: 'gpt-4o-mini', apiMode: 'chat-completions' };
const provider = await createLLMProviderFromAccount({
  providerId: 'shop-openai', providerType: 'openai', models: [route],
}, { apiKey });
```

选择账户可用、支持工具调用的模型。密钥单独传入，不写进账户配置、提示词、前端包或日志。真实模型不保证调用次数、分段和措辞，因此还要把文件末尾的整个 `try ... finally` 测试替换为：

```js
try {
  const { conversationId } = await runtime.createAgent({ definitionId: definition.id });
  const status = await send(conversationId, 'Use lookupStock for A1. How many are left?', {
    signal: AbortSignal.timeout(30000),
    onText: text => process.stdout.write(text),
  });
  console.log(status.state);
} finally {
  await runtime.dispose();
}
```

这只是单次调用的接线示范，仍然使用短对话存储。开放给用户前请换成持久化实现，并限制模型请求预算和工具权限。更多参数见 [提供方工厂](./adapters.md) 和 [运行时接口](pathname:///api/interfaces/index.MemeLoopRuntime.html)。

## 6. 嵌入 TiddlyWiki {#wiki-host}

### 用 Node 验证一次查询和一次写入

这个独立测试不需要模型、Desktop 或库存示例。在第 1 步的空目录里安装两个包和 TW。接口详见 [Wiki 适配器 TypeScript API](pathname:///wiki-api/index.html)。

```sh
npm install memeloop@0.11.0 @memeloop/tiddlywiki@0.5.0 tiddlywiki@^5.3.8
```

将以下代码保存为 `wiki-check.mjs`，运行 `node wiki-check.mjs`。`bootWiki` 在启动前载入普通条目。这里的查询和写入都由 TW 执行，没有模拟过滤器或动作。

```js
import assert from 'node:assert/strict';
import { createWikiHost, createWikiTools } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';

const instance = await bootWiki({ tiddlers: [
  { title: 'Picnic/Map', tags: ['Picnic'], status: 'todo', text: 'Draw the map' },
  {
    title: 'Picnic/Done', tags: ['$:/tags/AI/Prompt/DataSource'], language: 'en',
    caption: 'Completed tasks', description: 'List completed picnic task titles.',
    filter: '[tag[Picnic]status[done]]', text: '',
  },
  {
    title: 'Picnic/FinishMap', tags: ['$:/tags/AI/Prompt/Actions'], language: 'en',
    caption: 'Finish the map', description: 'Mark the map done. Set reviewer to a name.',
    text: '<$action-setfield $tiddler="Picnic/Map" status="done" reviewer=<<reviewer>>/>',
  },
] });
const host = createWikiHost({ instance, workspaceId: 'picnic', access: 'trusted' });
const scope = { conversationId: 'demo', runId: 'check' };
const notes = createWikiTools({
  handlers: {
    'tiddler-read': ({ title, workspaceId = 'picnic' }, invocation) => {
      if (invocation?.conversationId !== 'demo' || workspaceId !== 'picnic' || title !== 'Picnic/Map') {
        throw new Error('Not allowed');
      }
      const note = instance.wiki.getTiddler(title);
      return { title, reviewer: note.getFieldString('reviewer', '') };
    },
  },
});
const catalog = [...await host.resolveConversationTools(scope.conversationId, scope.runId), ...notes];
const call = (name, args) => {
  const tool = catalog.find(t => t.name === name);
  assert.ok(tool, `Unavailable: ${name}`);
  return tool.execute(args, scope);
};

const groups = await call('wiki-catalog', {});
const local = groups.items.find(group => group.root === 'local');
assert.ok(local);
const branch = await call('wiki-catalog', local.next);
const data = branch.items.find(entry => entry.role === 'DataSource');
const action = branch.items.find(entry => entry.role === 'Actions');
const details = await call('wiki-catalog', { operation: 'read', root: local.root, title: action.title });
assert.match(details.description, /reviewer/);
const query = { title: data.title, offset: 0, limit: 10 };
assert.equal((await call('wiki-run-query', query)).items.length, 0);
await call('wiki-run-action', { title: action.title, variables: { reviewer: 'Pip' } });
const done = await call('wiki-run-query', query);
assert.equal(done.items.length, 1);
assert.equal(done.items[0], 'Picnic/Map');
assert.equal((await call('tiddler-read', { title: done.items[0] })).reviewer, 'Pip');
console.log(done.items);
```

预期输出 `[ 'Picnic/Map' ]`。动作收到的是具名字符串变量 `<<reviewer>>`。动作被调用不代表写入成功，所以上例重新运行查询并读取实际字段。这个 Wiki 只存在于内存里。要加载可信的文件夹 Wiki，改用 `const instance = await bootWiki({ path: '/path/to/wiki' })`，指向含 `tiddlywiki.info` 的目录；存储和同步由宿主管理。

### 发布目录与普通笔记工具 {#wiki-tools}

`createWikiHost` 发现带协议标签的条目；`wiki-catalog` 用 `{}` 列分组，用 `local.next`（本例为 `{ operation: 'browse', root: 'local' }`）展开，再按 `title` 读说明。执行查询或动作只传条目 ID 和对应参数，不传 `root`、过滤器或动作源码。目录为空时不提供目录工具。

`Picnic/Map` 是普通笔记，不是目录条目。示例用 `createWikiTools({ handlers })` 只提供 `tiddler-read`，并只允许读取这一张卡。这个工厂校验参数、调用宿主实现，不负责授权或存储。`createWikiToolSchemas()` 只返回参数定义。宿主还可实现 `tiddler-search`（默认关键词）、`tiddler-list`、`tiddler-put`、`tiddler-patch` 等；只声明已支持的 `searchModes` 和 `listOptions`，不要给不可信 Wiki 开放任意过滤器。用 `tools.describe` 核对本轮实际参数。

### 将已有的 `$tw` 接入会话

应用已有启动完成的 `$tw` 时，只导入主入口，不需要 `bootWiki` 或 Node 入口。下面的 `context` 是宿主已经配置好模型、存储和工具的 `WorkflowContext`。在创建运行时之前展开 `createWikiHost` 的返回值：

```js
import { createMemeLoopRuntime } from 'memeloop';
import { createWikiHost } from '@memeloop/tiddlywiki';

export function startWikiRuntime(context, options, $tw, workspaceId) {
  const wiki = createWikiHost({ instance: $tw, workspaceId, access: 'read' });
  return createMemeLoopRuntime({ ...context, ...wiki }, options);
}
```

`resolveConversationTools` 提供会话工具，`resolveWorkflowHookHandlers` 提供[工作流处理函数](./wiki-contributions.md)。已有同名 resolver 时，请在宿主中按会话组合或选择，直接展开会覆盖原实现。上面的单工作区示例假设所有会话都已获准访问该 Wiki。多用户宿主应先核对会话和工作区绑定，切换或关闭 Wiki 时停止使用旧实例；不要让模型选择文件系统路径。

- `read`：可浏览、搜索和读取可见的目录条目，不开放已发布的过滤器、动作、JS 工具执行或 Hook。它限制的是适配器提供的能力，不能隔离 TW 启动时加载的代码。
- `trusted`：仅用于信任其代码的 Wiki。根据现有条目提供原生查询、动作、已注册的 `ai-tool` 和匹配的 `ai-hook`。工作流仍须声明并调用对应贡献点。Desktop 的视图、`kind: action` 和 `kind: mjs` 需要 Desktop 宿主。

上面的直接 `execute` 仅用于测试自己创建的条目。接入模型时让运行时负责调用，沿用宿主的会话授权、工具策略和写入确认。第 2 步库存示例只放行 `lookupStock`，不能直接用它的白名单和固定响应测试 Wiki。默认脚本模式下，先[发现目录工具](./wiki.md#wiki-directory)，再按需读取条目，不必把所有插件正文放进系统提示。

## 7. 网页连接后端 Wiki 智能体 {#session-bridge}

下载 [wiki.mjs](https://github.com/memeloop-online/memeloop/blob/master/website/examples/wiki.mjs)，在第 6 步的目录运行 `node wiki.mjs`。它用真实的 `Request` 和 `Response` 在进程内模拟同源路由，离线完成预约和追问。第一轮用 `tools.tree()` 展开日历插件，按动作声明的 `caption` 参数创建日程并查询验证；第二轮用 `(await tools.search('calendar')).items` 直接找到同一查询。查询必填 `category`，用 `nextOffset` 分两页读完 32 条日程（25 + 7）。两轮之间会修改插件说明，并断言模型收到的消息前缀与工具定义不变、脚本却能读到新说明。

后端持有 `runtime`，将下面的 `handle` 挂到同源 `/api/session`。`authorize` 是应用自己的函数，每次按登录身份和操作校验权限，返回服务端选定的 `{ conversationId, requestPeerId }` 或 `null`。不要从问题正文接受这些 ID。

```js
import { createSessionBridgeHandler } from 'memeloop';
const handle = createSessionBridgeHandler({ runtime, authorize });
```

网页只需要会话客户端：

```js
import { createSessionBridgeClient } from 'memeloop';
const client = createSessionBridgeClient({ endpoint: '/api/session' });
const run = await client.send({ requestId: crypto.randomUUID(), message: '今天有哪些日程？' });
for await (const event of client.watch(run)) {
  if (event.type === 'text') output.textContent += event.text;
  else if (event.type === 'notice') showIncompleteReply(event.reason);
  else showState(event.state);
}
```

`output`、`showIncompleteReply` 和 `showState` 由应用提供。重试同一次发送时复用 `requestId` 和原文；停止用 `client.stop(run)`，断线后用 `client.status(run)` 核对。每次 `watch` 从头回放，先清空临时气泡。回放受限、文本被拦截或宿主重启时会收到 `notice`；继续接收状态，最终内容从宿主已授权的消息存储读取。桥接不开放文件系统、通用工具调用或完整历史。
