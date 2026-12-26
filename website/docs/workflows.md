---
title: 工作流、子代理与制品
---

想让助手用不同标准审稿，改身份预设（Persona）里的提示词。想让两名子代理分别审稿、等两份意见都回来再交付，改工作流（Workflow）的执行步骤。多个身份可以共用一个工作流。两者都不能代替宿主授予文件或设备权限。

## 从内置 Persona 创建审稿助手

用 `getBuiltinPersonas()` 列出身份，或用 `getBuiltinPersona(id)` 取出一份可编辑的预设。下面的审稿身份沿用通用助手的 `workflow`，即 `builtin:agent-tool-loop/default`。它提供一棵主提示词树、一棵名为 `rules` 的树和一个上下文压缩阈值。

```ts
import { getBuiltinPersona, type AgentDefinition, type Persona } from 'memeloop';

const base = getBuiltinPersona('memeloop:general-assistant');
if (!base?.workflow) throw new Error('Missing general assistant workflow');

const reviewer: Persona = {
  id: 'team:reviewer',
  name: 'Reviewer',
  description: 'Check reports against their sources.',
  version: '1.0.0',
  workflow: base.workflow,
  contributions: {
    prompts: [{
      id: 'review', role: 'system', text: 'Review the report.',
      children: [{ id: 'scope', text: '\nFlag unsupported claims.' }],
    }],
    promptTrees: {
      rules: [{ id: 'cite', role: 'system', text: 'Cite a source for each finding.' }],
    },
    settings: { threshold: 0.8 },
  },
};

const definition: AgentDefinition = {
  ...reviewer,
  toolPolicy: { disabledTools: ['conversation_send'] },
};
```

[身份（Persona）](pathname:///api/interfaces/index.Persona.html)只要求 `id`、`name` 和 `description`。可执行的预设用 `workflow` 指定一个 MJS；由宿主注入脚本或不用 MJS 时可省略。`version` 和 `contributions` 也可省略。覆盖身份时，不传某棵树表示继承，传 `[]` 表示清空这棵树。

`AgentDefinition` 在身份上补充宿主字段。上例仅在这个宿主禁用发信，分享 `reviewer` 不会带走这条策略。会话填写的文本放在 `workflowInputs`，与 `toolPolicy`、`contributions` 同级。身份和宿主定义按各自的字段直接读写。

`settings` 只保存工作流声明的字符串、有限数字或布尔值。在 MJS 中，`ctx.persona?.contributions?.settings?.threshold` 读取身份保存的阈值，不是宿主补齐默认值后的结果。修改这份副本不会改变运行中的身份。

要通过[运行时插件](https://github.com/memeloop-online/memeloop/blob/master/docs/PLUGINS.md#register-a-persona)提供这份身份，在 `manifest.exports.personas` 声明 `team:reviewer`，激活时调用 `api.registerPersona(definition)`。宿主用 [`resolvePersonaCapabilities`](pathname:///api/functions/index.resolvePersonaCapabilities.html) 检查所需工具是否存在。这个检查不会授予权限。

## 为什么没有看到审稿规则？

默认 MJS 的 `capabilities.promptTemplate` 是 `['persona', 'toolGuides']`，所以只保存 `rules` 不会让它进入请求。要使用它，在自定义工作流 MJS 中声明下面的顺序，并让身份的 `workflow` 指向这个模块：

```js
export const capabilities = {
  promptTemplate: ['persona', 'persona:rules', 'toolGuides'],
};
```

1. `persona` 取 `contributions.prompts`，必须出现一次。模板是 `PromptNode` 树：节点在树内有唯一的 `id`；无 `role` 的子节点把文字接到父消息，有 `role` 的子节点单独成条。禁用节点也会跳过其子树。
2. `persona:rules` 取 `contributions.promptTrees.rules`。没有对应树时该段为空，未选中的树也不会自动追加。
3. `toolGuides` 在原生模式下放入已获准的工具指南；脚本发现模式下为空，由脚本按需查询。每个片段最多出现一次。

组装模型请求时，所有 `system` 消息（包括保留的压缩摘要）仍排在最前。因此即使主树里有 `user` 示例，后面的 `system` 审稿规则也会排在示例前。调整片段顺序不会改变消息角色或工具权限。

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

宿主在 `toolPolicy.allowedTools` 里选择原生工具，在 `toolPolicy.options` 里按实际工具 ID 提供参数。`toolPolicy.disabledTools` 排除工具或工具组及其已登记的调用别名，对发现、原生调用和脚本调用都有效。会话勾选和单次审批不能解除宿主禁用。脚本发现保持开启时，增删 Wiki 工具或禁用子工具只改变目录，不改写模型请求前缀。

需要让模型直接调用各个工具时，在自定义工作流 MJS 中导出 `export const capabilities = { toolDisclosure: 'native' };`。此时模型会收到各工具的参数定义，目录变化可能改变请求前缀。脚本入口不可用时也走原生路径。

## 委派给子代理

核心工作流和编排工作流的 MJS 都能使用 `ctx.tools`。先用 `await ctx.tools.list()` 查看本次运行的目录。只有宿主提供子代理执行能力且权限允许时，才能用 `await ctx.tools.call('runChildAgent', { profileId, prompt })` 委派。脚本决定顺序、并行和复核策略，宿主通过运行时管理取消和恢复。见[开发者示例](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md)。

在普通对话里委派任务无需切换工作流。模型提供的 `runToolScript` 模块使用自己的 `tools` 目录，不会自动获得工作流的 `runChildAgent`。如果该目录有 `spawnAgent`，可以把下面的模块作为 `source`。`definitionId` 取自宿主安装的智能体定义。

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

`Promise.all` 按发起顺序返回，但一个请求失败不会自动取消其他请求。需要分别处理失败时用 `Promise.allSettled`。依赖前一步结果的调用放在 `await` 之后。子会话保留工作记录；脚本拿到摘要和会话引用，返回给主模型的是脚本结果。子代理的模型请求单独计量。

## 把制品交付给用户

在需要显示文件的主会话里，用 `await tools.describe('submitArtifact')` 确认工具可用。当前默认工作流已列入此工具，实际可用性取决于版本、宿主和会话设置。子代理返回的摘要、路径或哈希本身不会把文件交给主会话。

每次提交一个非空附件。引用的文件最大为 **2 GiB 减 1 字节**（2,147,483,647 字节）。这是引用上限，上传、导入、预览和模型输入可能有更低的限制。以下来源二选一：

- `contentHash`：复用**当前会话已引用、执行端已有**的附件，原样传入 `sha256:` 加 64 位小写十六进制的引用。仅在子会话出现过的哈希不够。
- `path`：执行端须支持文件导入，并授权读取该工作区内的非空文件。例如 `await tools.call('submitArtifact', { path: 'reports/review.pdf', filename: 'review.pdf' })`。远端执行时，路径不指向发起端的磁盘。

如果当前会话也能使用 `generateImage`，可以在一个工具脚本里生成并交付图片：

```js
export default async ({ tools }) => {
  const image = await tools.call('generateImage', { prompt: 'A blue cat' });
  await tools.call('submitArtifact', {
    contentHash: image.attachments[0].contentHash,
    caption: '蓝猫插图'
  });
  return '已交付插图';
};
```

`filename` 是可选的展示文件名，不能写路径；`caption` 是可选说明，最长 2,000 个字符。提交成功会新增一条带附件的独立 `assistant` 消息，不会覆盖原回答。即使没有说明文字，附件也能单独成条。上例的 `return` 只把执行结果告诉模型。

主会话同步只传可见文字和附件引用，不传文件内容。需要文件时，从持有文件的已配对设备按需获取；接收端须获该会话的读取授权。桌面和移动宿主可选择启用本地缓存，同步本身不会开启缓存。哈希只用于校验内容，不是访问凭证。若只能看到文字，检查来源设备是否在线、文件是否还在、授权是否仍有效。

## 升级和备份 CLI

首次打开旧库时，CLI 会分块迁移并校验附件。升级前请保留备份，并预留一份附件副本所需的磁盘空间。SQLite 以后只保存元信息、引用和分块进度，数据库文件不会因此自动缩小。

备份前先停止写入并关闭 CLI，再一起复制数据库和旁边的同名 `.attachments` 目录。例如，`agent.sqlite` 与 `agent.sqlite.attachments/` 必须成对恢复。主会话同步只复制引用，不能替代文件备份。

## 展示内容、添加交互，还是交付文件？

| 目的 | 做法与边界 |
| --- | --- |
| 在消息里展示排版好的报告 | Web 聊天将 `contentType: 'text/html'` 的正文放在沙箱 iframe 中静态预览。消息脚本不会执行，表单不能提交；链接由宿主处理。 |
| 用 Wiki 语法展示内容 | `text/vnd.tiddlywiki` 消息的 WikiText 预览需要活跃 Wiki 提供渲染器。无法渲染时显示源码；渲染结果仍是静态预览。 |
| 在 Wiki 聊天里添加按钮或菜单 | 使用 [Wiki 界面插槽](./wiki.md)，例如消息旁的 `MessageActions` 或输入区的 `ComposerActions`。交互由运行中的 Wiki 提供，不靠消息里的脚本。 |
| 交付可保存的 HTML 报告 | 用 `submitArtifact` 提交 `report.html`。用户通过宿主提供的附件操作打开或保存文件；它不会在消息里运行，也不会安装 Wiki 插槽。打开外部文件前请核实来源，消息预览的沙箱不适用于下载后的文件。 |
