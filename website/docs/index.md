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

要提供工具，传入 `tools: { list, call }`。`list()` 返回工具名、说明和参数定义；`call(name, args, signal)` 负责实际操作，并把取消信号传给底层任务。

## 在对话中并行委派

智能体调用 `runToolScript` 时，把下面的模块源码作为 `source` 参数。`tools.list()` 返回当前会话开放给脚本的工具和参数定义。这个例子使用 Core 的 `spawnAgent`，实际 `definitionId` 取自宿主安装的智能体定义。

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
