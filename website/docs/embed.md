---
title: 在应用中嵌入智能体
---

给商品页加一个能查库存的助手。用户问「A1 还剩几件？」，模型请求调用 `lookupStock`，宿主查到 7 件，模型再根据工具结果流式回答。接着在同一个会话里追问，收到第一个文本片段就模拟点击「停止」。

## 1. 先在本地跑通

使用 Node.js 24 或更高版本。示例和 SDK 应取自同一次检出，不能假设 npm 上的版本已支持本页的身份格式。按[仓库说明](https://github.com/memeloop-online/memeloop#repository)构建工作区，再把 [`website/examples/embed.mjs`](https://github.com/memeloop-online/memeloop/blob/master/website/examples/embed.mjs) 复制到空目录。在这个目录中运行，替换为已构建的包路径：

```sh
npm init -y
npm install /path/to/memeloop/packages/memeloop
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

示例在 `toolPolicy.disabledTools` 中禁用 `runToolScript`，让[默认工作流](./workflows.md)走原生调用。开启脚本发现时模型只看到 `runToolScript`，不能沿用本例模拟提供方直接请求 `lookupStock` 的写法。若宿主授权，脚本内可用 `await tools.call('lookupStock', { sku: 'A1' })`。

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

下面的替换会把对话和工具结果发给上游，可能产生费用。仅在可信宿主中安装 `npm install @ai-sdk/openai@^4.0.20`，通过密钥管理器或宿主环境提供 `OPENAI_API_KEY`。用下面的代码替换从 `const route` 到本地 `provider` 定义结束的部分，保留注册和运行时代码：

```js
import { createLLMProviderFromAccount } from 'memeloop/llm-providers';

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

这只是单次调用的接线示范，仍然使用短对话存储。开放给用户前请换成持久化实现，并限制模型请求预算和工具权限。更多参数见 [提供方工厂](pathname:///api/functions/llm-providers.createLLMProviderFromAccount.html) 和 [运行时接口](pathname:///api/interfaces/index.MemeLoopRuntime.html)。
