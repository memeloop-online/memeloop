---
slug: /
title: MemeLoop 开发指南
---

安装 `memeloop` 后，可以直接运行 JavaScript，也可以在智能体对话里用同一套工具接口编排任务。

```sh
npm install memeloop
```

要在应用中嵌入智能体，先跟着[完整示例](./embed.md)运行一次工具调用，再接上自己的模型和界面。开发 TiddlyWiki 插件时，可跟着 [Wiki 可编程客户端实战](./wiki.md)安装野餐看板，定制聊天布局、工作流和工具。

| 调用者 | 入口 | 工具来源与结果 |
| --- | --- | --- |
| 应用代码 | `runScript({ script, input, tools, signal })` | 宿主传入工具，直接获得 JS 返回值 |
| 对话中的模型 | `runToolScript({ source })` | 智能体运行时提供会话工具，按父子调用记录过程，将脚本返回值交给模型 |

两者复用同一个脚本执行器。脚本本身可以只做计算，调用子代理、图像生成等工具时相应服务仍会计量。

## 选择工作流

身份配置中的 `loopId` 选择工作流 MJS 能用的 `ctx` API，`scriptReference` 指向实际运行的脚本。例如，沿用默认工作流，只在本会话禁用图片生成：

```json
{
  "loopId": "agent-tool-loop",
  "scriptReference": { "kind": "builtin", "id": "builtin:agent-tool-loop/default" },
  "agentFrameworkConfig": {
    "prompts": [{ "id": "system", "role": "system", "text": "Help with research." }],
    "plugins": [],
    "disabledTools": ["generateImage"]
  }
}
```

`agent-tool-loop` 提供单次模型与工具交互的 `ctx.runIteration(state)`。默认 MJS 自己写 `while`，每次用 `yield* ctx.runIteration(state)` 转发步骤，再决定继续还是结束。要改循环策略，可以保留 `loopId`，只换兼容的脚本。需要 `ctx.runAgent()` 等子代理 API 时，才改用 `agent-agent-loop` 和对应脚本。

## 独立执行脚本

`runScript` 直接返回脚本的结果，模型请求数为零。把 `AbortController` 保存在调用方，用户点停止时调用 `stop.abort()`。

```ts
import { runScript } from 'memeloop/scripts';

const stop = new AbortController();
const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({input}) => input.reduce((sum, n) => sum + n, 0)`,
  signal: stop.signal,
});
console.log(total); // 10
```

自包含 MJS 源码在独立 Worker 中运行，停止时可中断同步循环。直接传入已导入的函数时，函数在调用线程执行，需要主动响应 `signal`。Worker 用于独立调度，运行代码时应考虑宿主权限。

要提供工具，宿主传入 `tools: { list, call }`。宿主的 `list()` 同步返回授权工具的定义，`call(name, args, signal)` 执行操作并传递取消信号。脚本内使用下面的异步接口。

## 在对话中发现工具

默认 MJS 声明 `toolDisclosure: 'script'`。当 `runToolScript` 已启用且有可用的 Worker 时，模型只看到这一个原生工具。模型传入的 `source` 是另一个模块，接收 `tools`，不是工作流的 `ctx`。例如，先查宿主是否提供 `wikiRead`，再取它的参数定义：

```js
export default async ({ tools }) => {
  const matches = await tools.search('wiki');
  const read = matches.find(tool => tool.name === 'wikiRead');
  if (!read) return matches;
  return await tools.describe(read.name);
};
```

四个方法都是异步的。`await tools.list()` 和 `await tools.search(query)` 只返回名称和简短说明；`await tools.describe(name)` 才返回完整说明和宿主提供的 `parameters`。已知签名时可直接 `await tools.call('wikiRead', { title: 'Home' })`，工具名按返回值原样使用。

`agentFrameworkConfig.disabledTools` 存实际工具或工具组 ID，不存显示名。禁用组也会禁用宿主登记的调用别名；之前发现过的工具也要重新校验。脚本模式下，增删 Wiki 工具或禁用子工具只改变可发现、可调用的目录，不改写模型请求前缀。

需要让模型直接调用各个工具时，在自定义工作流 MJS 中导出 `export const capabilities = { toolDisclosure: 'native' };`。此时模型会收到各工具的参数定义，目录变化可能改变请求前缀。脚本入口不可用时也走原生路径。

## 在对话中并行委派

如果当前目录提供 `spawnAgent`，可将下面的模块作为 `runToolScript` 的 `source`。`definitionId` 取自宿主安装的智能体定义。

```js
export default async ({ tools }) => {
  const tasks = ['归纳实现思路', '列出测试覆盖范围'];
  const reports = await Promise.all(tasks.map(message =>
    tools.call('spawnAgent', { definitionId: 'memeloop:general-assistant', message })
  ));
  return reports.map(({ summary, conversationRef }) => ({
    summary, conversationId: conversationRef.conversationId
  }));
};
```

`Promise.all` 按发起顺序返回；需要保留个别失败时使用 `Promise.allSettled`。依赖前一步结果的调用放在 `await` 之后。Core 按模型轮次收集最后的回复，脚本拿到摘要和会话引用，完整过程保存在子会话。父模型只看到脚本返回值。每个子代理的模型请求单独计量。

## API 参考

见 [TypeScript API 索引](pathname:///api/index.html) 和 [runScript 函数签名](pathname:///api/functions/scripts.runScript.html)。各模块来自发布时编译的 TypeScript 入口。
`scripts` 对应 `memeloop/scripts`，`loop-api` 对应 `memeloop/loop-api`，`index` 对应 `memeloop`。
