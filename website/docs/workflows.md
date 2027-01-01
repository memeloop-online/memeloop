---
title: 工作流、子代理与制品
---

想让助手用不同标准审稿，改身份预设（Persona）里的提示词。想让两名子代理分别审稿、等两份意见都回来再交付，改工作流（Workflow）的执行步骤。多个身份可以共用一个工作流。两者都不能代替宿主授予文件或设备权限。

## 从内置 Persona 创建审稿助手

用 `getBuiltinPersonas()` 列出身份，或用 `getBuiltinPersona(id)` 取出一份可编辑的预设。下面的审稿身份沿用通用助手的 `workflow`，即 `builtin:agent-tool-loop/default`。它提供一棵主提示词树、一棵名为 `rules` 的树和一个上下文压缩阈值。

```ts
import { getBuiltinPersona, type AgentDefinition, type Persona } from "memeloop";

const base = getBuiltinPersona("memeloop:general-assistant");
if (!base?.workflow) throw new Error("Missing general assistant workflow");

const reviewer: Persona = {
  id: "team:reviewer",
  name: "Reviewer",
  description: "Check reports against their sources.",
  version: "1.0.0",
  workflow: base.workflow,
  contributions: {
    prompts: [
      {
        id: "review",
        role: "system",
        text: "Review the report.",
        children: [{ id: "scope", text: "\nFlag unsupported claims." }],
      },
    ],
    promptTrees: {
      rules: [{ id: "cite", role: "system", text: "Cite a source for each finding." }],
    },
    settings: { threshold: 0.8 },
  },
};

const definition: AgentDefinition = {
  ...reviewer,
  toolPolicy: { disabledTools: ["conversation-send"] },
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
  promptTemplate: ["persona", "persona:rules", "toolGuides"],
};
```

1. `persona` 取 `contributions.prompts`，必须出现一次。模板是 `PromptNode` 树：节点在树内有唯一的 `id`；无 `role` 的子节点把文字接到父消息，有 `role` 的子节点单独成条。禁用节点也会跳过其子树。
2. `persona:rules` 取 `contributions.promptTrees.rules`。没有对应树时该段为空，未选中的树也不会自动追加。
3. `toolGuides` 在原生模式下放入已获准的工具指南；脚本发现模式下为空，由脚本按需查询。每个片段最多出现一次。

组装模型请求时，所有 `system` 消息（包括保留的压缩摘要）仍排在最前。因此即使主树里有 `user` 示例，后面的 `system` 审稿规则也会排在示例前。调整片段顺序不会改变消息角色或工具权限。

### 用知识库恢复上下文

默认工作流按每次请求的估算输入预算判断，默认阈值为 85%。达到阈值时，在将被替换的原始请求前缀末尾追加摘要指令。保留的近期消息和工具回执不参与摘要，恢复后仍使用原文。手动「压缩后发送」优先使用宿主的标题小模型。两种摘要都留在会话中，不写入知识库。

开启 `noteHandoff` 后，工作流会在接近阈值时提前提醒智能体整理知识库。可用 `knowledgeWorkspaceId` 指定交接库，省略时使用当前会话的笔记工具默认库。智能体自己检索、分类、更新有关联的小条目，已有笔记足够时可以不写。最后在同一脚本中用 `tiddler-read` 读回入口，确认后 `return {resumeFrom: title}`。工作流核对工具结果、库 ID 和标题，下一段按实际读到的库 ID 恢复，不另发摘要请求。整理和读笔记本身仍消耗词元。无法验证时，到阈值走普通摘要，不另选知识库。

通用身份在 `contributions.promptTrees` 下有三棵按需使用的树：`beforeContextReset` 指导整理，`afterContextReset` 指导恢复，`compaction` 补充普通摘要要求。它们不常驻请求前缀。插件可以在 `agent.beforeContextReset@1` 钩子中追加提醒，例如：

```js
exports.execute = input => ({
  ...input,
  prompts: [...input.prompts, '请检查项目看板上的已验证结果和未完成事项。'],
});
```

这个钩子按顺序传递 `{used, budget, prompts}`。它能提醒智能体，但不能代替智能体确认写入，也不直接接收会话正文。详见[工作流策略接口](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md#context-decisions-belong-to-the-workflow)。

## 在对话中发现工具

默认 MJS 声明 `toolDisclosure: 'script'`。当 `run-tool-script` 已启用且有可用的 Worker 时，模型只看到这一个原生工具。模型传入的 `source` 是另一个模块，接收 `tools`，不是工作流的 `ctx`。例如，先看有哪些工具组，有 `file` 组时再展开第一页：

```js
export default async ({ tools }) => {
  const groups = await tools.tree();
  if (!groups.some(group => group.root === 'file')) return groups;
  return tools.tree('file', { offset: 0, limit: 20 });
};
```

四个方法都是异步的。已知工具名和参数时，直接用 `await tools.call('file-read', { path: 'notes.txt' })`。需要完整说明和宿主提供的 `parameters` 时，用 `await tools.describe(name)`。

**不兼容变更：** `tools.search` 现在始终返回 JSON 对象 `{ items, total, nextOffset?, missed, missedByLanguage }`，不再返回数组。对 `(await tools.search(query)).items` 使用 `find` 或 `map`。

- `await tools.tree()` 返回授权工具的分组和数量 `[{ root, count }, …]`。用返回的 `root` 调用 `tools.tree(root, { offset, limit })`，按名称浏览短摘要，默认每页 20 条。
- `await tools.search(query, { offset, limit })` 在 `items` 中按相关度列出短摘要，默认每页 10 条。搜索支持 Unicode，忽略大小写和全半角差异，能识别中英文及简繁体关键词，如 `file read`、`读取文件`、`讀取檔案`。空查询的 `items` 为 `[]`，`total` 为 0。

两种摘要都含 `name` 和可选的简短 `description`。分页参数可省略，`offset` 从 0 开始，`limit` 为 1–100 的整数。调用时使用准确的 `name`，不能把搜索词当作别名。工作流的 `ctx.tools` 也用这套方法，但可见工具可能不同。只有宿主内部的 `ScriptTools` 接口保留同步的 `list()`。

宿主在 `toolPolicy.allowedTools` 里选择原生工具，在 `toolPolicy.options` 里按实际工具 ID 提供参数。`toolPolicy.disabledTools` 排除工具或工具组及其已登记的调用别名，对发现、原生调用和脚本调用都有效。会话勾选和单次审批不能解除宿主禁用。脚本发现保持开启时，增删 Wiki 工具或禁用子工具只改变目录，不改写模型请求前缀。

需要让模型直接调用各个工具时，在自定义工作流 MJS 中导出 `export const capabilities = { toolDisclosure: 'native' };`。此时模型会收到各工具的参数定义，目录变化可能改变请求前缀。脚本入口不可用时也走原生路径。

### 在脚本里查阅 Wiki {#wiki-script}

下面是传给 `run-tool-script` 的 `source`。`tools.search` 查本轮工具，`wiki-catalog` 的 `search` 查 Wiki 发布的条目。知道关键词时可以直接跨组搜索；不确定有哪些插件时先传 `{}`，再用返回的 `root` 限定搜索。

```js
export default async ({ tools }) => {
  const { items: hits } = await tools.search('wiki-catalog');
  const catalog = hits.find(hit => hit.name === 'wiki-catalog');
  if (!catalog) return { available: hits.map(hit => hit.name) };
  const lookup = async args => {
    const result = await tools.call(catalog.name, args);
    return typeof result === 'string' ? JSON.parse(result) : result;
  };
  const query = 'calendar';
  const found = await tools.search(query);
  const page = await lookup({ operation: 'search', query });
  const missedEn = { tools: found.missedByLanguage.en ?? 0, entries: page.missedByLanguage.en ?? 0 };
  const entry = page.items.find(item => item.role === 'DataSource');
  if (!entry) return { missedEn, matches: page.total, nextOffset: page.nextOffset ?? null };
  const { title, root } = entry;
  const details = await lookup({ operation: 'read', root, title });
  return { missedEn, title, root, description: details.description };
};
```

这段脚本只读说明。运行不带变量的已发布查询时，先确认本轮有 `wiki-run-query`，再用 `await tools.call('wiki-run-query', { title })`。需要读普通笔记时用宿主提供的 `tiddler-read`。详见[目录参数](./wiki.md#wiki-directory)和[两轮离线示例](./embed.md#session-bridge)。

## 委派给子代理

工作流 MJS 的 `ctx.tools` 和模型脚本的 `tools` 各有目录，委派时都查找 `agent-delegate`。旧脚本里的 `spawnAgent`、`task` 和 `remoteAgent` 要改用 `profileId`、`prompt`，指定远端执行节点时再加 `nodeId`。目标节点必须有相应身份、执行能力和授权。例子以同一版 SDK 和宿主为准，先查本次运行的目录。

**这一步就要用答案**时，显式传 `background: false`。下面的 `run-tool-script` 模块拿到有长度限制的摘要和子会话引用。工作流调用 `ctx.tools.call` 等待时还可读 `text` 和 `steps`，见[开发者示例](https://github.com/memeloop-online/memeloop/blob/master/docs/WORKFLOWS.md)。

```js
export default async ({ tools }) => {
  const { summary, conversationRef } = await tools.call("agent-delegate", {
    profileId: "memeloop:general-assistant",
    prompt: "Check the examples.",
    background: false,
  });
  return { summary, conversationId: conversationRef.conversationId };
};
```

## 后台运行，完成后只汇总一次

宿主提供后台任务服务时，省略 `background` 或传 `true` 表示**登记后分离**。`await` 只等回执，`taskId` 不是成功证明，正常完成也不会自动唤醒父会话。没有该服务时，模型脚本不能分离；工作流适配器目前在省略参数时会等待。需要等待就明确传 `false`。

单个任务可传 `background: { resume: '检查结果并报告失败项', yield: true }`。多项任务只需一次汇总时，先分别登记，不给成员设置 `resume`，再把已有的 ID 交给 `background-task-on-finish`。这不是日历定时任务。以下脚本需要宿主支持完成通知：

```js
export default async ({ tools }) => {
  const receipts = await Promise.all(
    ["Check the examples", "Check the links"].map((prompt) =>
      tools.call("agent-delegate", { profileId: "memeloop:general-assistant", prompt }),
    ),
  );
  const afterTasks = receipts.map((receipt) => receipt.taskId);
  await tools.call("background-task-on-finish", {
    afterTasks,
    resume: "Combine both reviews. Report any failures.",
    yield: true,
  });
  return afterTasks;
};
```

`yield: true` 请求工具循环在处理完工具后结束本轮，不会中断脚本。汇总只接受当前会话的 1–128 个普通任务，不可嵌套。所有成员完成或取消后才请求后续轮次；`finished` 还要看 `ok`，`needsRepair` 仍未解决。撤销汇总不会停止成员。父会话正等待输入或审批时，投递可能延后。

部分登记失败不会取消其他调用。为避免重复启动，先用 `background-task-read` 查询当前会话的任务。传 `{}` 可按从新到旧的顺序读取第一页；`cursor` 和 `limit` 均可省略，每页默认 32 条，最多 100 条。将返回的 `nextCursor` 作为下一页的 `cursor`。只传 `{ taskId }` 可立即查看单个任务的状态、结果摘要和资源引用，不能同时传 `cursor` 或 `limit`。

`background-task-update` 和 `background-task-cancel` 需要 `taskId` 和最新的 `revision`，冲突后重新读取。可编辑的任务可改 `label`，或用 `resume: null` 移除唤醒。

## 启动命令

在提供终端管理器的 CLI 节点上，统一用 `terminal-start` 启动。下面两个调用展示不同的参数写法，按需选一种：

```js
await tools.call("terminal-start", { command: "node", args: ["--version"], background: false });
await tools.call("terminal-start", { shell: "bash", command: "node --version", background: false });
```

直接执行时不会拆分 `command`，含空格的程序路径也要显式传 `args: []`。只有 `shell: 'bash'` 会把命令当作 Bash 文本解析，此时不能传 `args`，执行端也必须有 Bash。旧的 `terminal.execute` 和 `bash` 调用要改写。

`background` 与子代理的等待选项相同。`mode` 只选 `interactive` 或 `service`，也可省略。有后台服务时用 `taskId` 管任务；用 `terminal-list` 查当前会话的终端，以 `sessionId` 调用 `terminal-follow`、`terminal-respond` 等。`maxWaitMs` 只限制观察时间；启动时的 `timeoutMs` 才是命令时限。没有后台服务时，分离的终端只有会话语义，不支持 `resume`。文件工具的根目录不是终端沙箱。

## 换设备或重启后怎么办？

为新子代理选择 `nodeId`、同步聊天记录、把已有任务交给新执行端是三件事。只有两端都支持并授权[执行权交接](https://github.com/memeloop-online/memeloop/blob/master/docs/HOST_INTEGRATION.md#moving-work-between-executors)时，才能冻结源端的会话及关联子任务，让目标端接收清单，确认源端释放后再激活。清单不搬运运行中的进程、工作区文件或登录环境。定时任务还要有单独的宿主适配。连接中断时先确认哪一端持有执行权。

持久化宿主重启后可根据已保存的完成记录核对结果。不明确的任务可能进入 `needsRepair` 并产生恢复提醒。先检查命令是否已经生效，再决定是否重做。CLI 的 `safeToRestart: true` 只用于用户明确允许重放且参数不含秘密的直接命令；它不保证重启，不能用来恢复 Bash 文本、环境覆盖或交互会话。目标端仍须核对依赖和权限。

## 在执行端读写文件

CLI 用 `file-read`、`file-edit`、`file-write` 代替 `read_file`、`edit_file`、`write_file`。路径相对于执行端授权的工作区。`file-list`、`file-find`、`file-tail`、`grep` 和 `glob` 也可用于定位内容。超过 16 MiB 的文件只读。

**整文件写入。** `file-write` 只接受 `{ path, content }`，按 UTF-8 写入，自动创建缺失的父目录。文件已存在时会**覆盖全部内容**。只想改一部分时，用以下两种 `file-edit` 调用之一：

- 精确替换：`await tools.call('file-edit', { path: 'notes.txt', oldString: 'Status: draft', newString: 'Status: reviewed' })`。`oldString` 必须非空，包含原有空白且只匹配一次；要替换所有匹配，另传 `replaceAll: true`。
- 按行编辑：传 `{ anchor, edits }`，不再传 `path`。锚点来自 `file-read` 或 `file-search`，标识整个文件的内容。

**读取行号和锚点。** `await tools.call('file-read', { path: 'notes.txt', offset: 0, limit: 20 })` 默认显示可编辑文件的头部（如 `[notes.txt#A1B2C3D4]`），随后是 `1:…`、`2:…` 等编号行。`#` 后是 8 位大写十六进制数。读取的 `offset` 从 **0** 开始，显示和编辑的行号从 **1** 开始。

脚本传 `format: 'json'` 可取得不带方括号的 `anchor`、起始行号 `startLine`、不带编号的原文 `content` 和 `fileUri`。若返回 `nextByteOffset`，下一页把它作为 `byteOffset`，不要同时传 `offset`。只需要链接时用 `mode: 'reference'`。

以下 `run-tool-script` 示例会新建或覆盖 `demo/lines.txt`，请在临时工作区运行：

```js
export default async ({ tools }) => {
  const path = 'demo/lines.txt';
  const content = '1\n2\n3\n4\n5\n6\n7\n8\n';
  await tools.call('file-write', { path, content });
  const page = await tools.call('file-read', { path, format: 'json' });
  if (!page.anchor || page.content !== content) throw Error('Unexpected demo file');
  return tools.call('file-edit', {
    anchor: page.anchor,
    edits: [
      { at: '3-5', text: 'new' },
      { at: '>6', text: 'inserted' },
      { at: '8', text: null },
    ],
  });
};
```

所有 `at` 都引用**修改前**的行号：上例替换第 3 至 5 行（含两端），在原第 6 行后插入，再删除原第 8 行。结果是六行：`1`、`2`、`new`、`6`、`inserted`、`7`。

`'<N'`、`'>N'`、`'>$'` 分别在第 N 行前、行后、文件末尾插入。替换时 `text: null` 删除整行或范围，`text: ''` 留一个空行。范围重叠、行号越界或锚点失效都会拒绝整批修改。文件已变化时，先核对最新内容和行号再重试。

**从搜索结果直接编辑。** `await tools.call('file-search', { path: 'src', pattern: 'TODO', maxMatches: 20, format: 'json' })` 用 `maxMatches` 限制跨文件的结果行数（默认 50）。在预算内，可编辑文本文件的完整匹配行可附带锚点。JSON 的 `anchors` 是按文件去重的字符串数组，默认显示模式用 `[路径#哈希]` 头。按路径选取目标锚点，不要按匹配行的下标取。`onlyMatching: true`、`maxColumns` 预览或压缩文件搜索不提供锚点；需要行编辑但缺少锚点时，对可编辑原文件调用 `file-read`。

## 向用户提问

宿主接好问答通道后，用 `ask-question` 代替 `askUserQuestion`。每次问一个问题，等待字符串答案。用户回答不等于授予工具权限。

```js
export default async ({ tools }) =>
  tools.call("ask-question", {
    question: "Which report do you want?",
    inputType: "single-select",
    options: [{ label: "Summary" }, { label: "Full report" }],
    allowFreeform: false,
    timeoutMs: 60000,
  });
```

`inputType` 默认 `text`，也可用 `single-select` 或 `multi-select`。选项用 `label` 和可选的 `description`。`allowFreeform` 默认开启。`timeoutMs` 可省略，设置时为 1–3,600,000 毫秒。没有问答通道时直接在回复中提问，不要把超时当作同意。

## 把制品交付给用户

在需要显示文件的主会话里，用 `await tools.describe('artifact-submit')` 确认工具可用。当前默认工作流已列入此工具，实际可用性取决于版本、宿主和会话设置。子代理返回的摘要、路径或哈希本身不会把文件交给主会话。

每次提交一个非空附件。引用的文件最大为 **2 GiB 减 1 字节**（2,147,483,647 字节）。这是引用上限，上传、导入、预览和模型输入可能有更低的限制。以下来源二选一：

- `contentHash`：复用**当前会话已引用、执行端已有**的附件，原样传入 `sha256:` 加 64 位小写十六进制的引用。仅在子会话出现过的哈希不够。
- `path`：执行端须支持文件导入，并授权读取该工作区内的非空文件。例如 `await tools.call('artifact-submit', { path: 'reports/review.pdf', filename: 'review.pdf' })`。远端执行时，路径不指向发起端的磁盘。

如果当前会话也能使用 `image-generate`，可以在一个工具脚本里生成并交付图片：

```js
export default async ({ tools }) => {
  const image = await tools.call("image-generate", { prompt: "A blue cat" });
  await tools.call("artifact-submit", {
    contentHash: image.attachments[0].contentHash,
    caption: "蓝猫插图",
  });
  return "已交付插图";
};
```

`filename` 是可选的展示文件名，不能写路径；`caption` 是可选说明，最长 2,000 个字符。提交成功会新增一条带附件的独立 `assistant` 消息，不会覆盖原回答。即使没有说明文字，附件也能单独成条。上例的 `return` 只把执行结果告诉模型。

主会话同步只传可见文字和附件引用，不传文件内容。需要文件时，从持有文件的已配对设备按需获取；接收端须获该会话的读取授权。桌面和移动宿主可选择启用本地缓存，同步本身不会开启缓存。哈希只用于校验内容，不是访问凭证。若只能看到文字，检查来源设备是否在线、文件是否还在、授权是否仍有效。

## 升级和备份 CLI

首次打开旧库时，CLI 会分块迁移并校验附件。升级前请保留备份，并预留一份附件副本所需的磁盘空间。SQLite 以后只保存元信息、引用和分块进度，数据库文件不会因此自动缩小。

备份前先停止写入并关闭 CLI，再一起复制数据库和旁边的同名 `.attachments` 目录。例如，`agent.sqlite` 与 `agent.sqlite.attachments/` 必须成对恢复。主会话同步只复制引用，不能替代文件备份。

## 展示内容、添加交互，还是交付文件？

| 目的                         | 做法与边界                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 在消息里展示排版好的报告     | Web 聊天将 `contentType: 'text/html'` 的正文放在沙箱 iframe 中静态预览。消息脚本不会执行，表单不能提交；链接由宿主处理。                                                                   |
| 用 Wiki 语法展示内容         | `text/vnd.tiddlywiki` 消息的 WikiText 预览需要活跃 Wiki 提供渲染器。无法渲染时显示源码；渲染结果仍是静态预览。                                                                             |
| 在 Wiki 聊天里添加按钮或菜单 | 使用 [Wiki 界面插槽](./wiki.md)，例如消息旁的 `MessageActions` 或输入区的 `ComposerActions`。交互由运行中的 Wiki 提供，不靠消息里的脚本。                                                  |
| 交付可保存的 HTML 报告       | 用 `artifact-submit` 提交 `report.html`。用户通过宿主提供的附件操作打开或保存文件；它不会在消息里运行，也不会安装 Wiki 插槽。打开外部文件前请核实来源，消息预览的沙箱不适用于下载后的文件。 |
