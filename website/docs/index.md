---
slug: /
title: MemeLoop 使用指南
---

想让助手分配任务、交付文件，先看[工作流、子代理与制品](./workflows.md)。在 TidGi 里定制对话界面，从 [Wiki 野餐看板](./wiki.md)开始。要在自己的应用里接入模型、保存会话并处理停止操作，运行[离线库存助手](./embed.md)。

版本以本仓库为准。若注册表中没有对应版本，请用匹配的本地包。

## 直接执行脚本

步骤确定时，无需先请求模型。安装 `npm install memeloop@0.10.0`，把下面的代码保存为 `total.mjs`，再用 `node total.mjs` 运行：

```js
import { runScript } from 'memeloop/scripts';

const stop = new AbortController();
const total = await runScript({
  input: [2, 3, 5],
  script: `export default ({ input }) => input.reduce((sum, n) => sum + n, 0)`,
  signal: stop.signal,
});
console.log(total); // 10
```

宿主可以传入 `tools: { list, call }`。宿主的 `ScriptTools.list()` 同步列出允许的工具；`call(name, args, signal)` 校验参数和权限，向操作传递取消信号。脚本里用 `await tools.tree()` 看分组和数量，用 `await tools.tree(root)` 或 `(await tools.search(query)).items` [查工具摘要](./workflows.md)，已知名称和参数可直接 `await tools.call(name, args)`。脚本返回值交给调用方。计算本身不请求模型，委派或生图等工具仍可能产生费用。

用户点停止时调用 `stop.abort()`。自包含模块源码由独立 Worker 执行，可中断同步循环。直接传入已导入的函数时，函数在调用线程执行，需要主动响应 `signal`。Worker 不是安全沙箱。

## 开发参考

[适配器](./adapters.md) · [包与 API](./reference.md) · [开发指南](./developer/overview.md)

[TypeScript API](pathname:///api/index.html) 从包入口生成。`scripts` 对应 [`memeloop/scripts`](pathname:///api/functions/scripts.runScript.html)，`loop-api` 对应 `memeloop/loop-api`，`index` 对应 `memeloop`。宿主作者可查阅[接入与存储约定](https://github.com/memeloop-online/memeloop/blob/master/docs/HOST_INTEGRATION.md)。
