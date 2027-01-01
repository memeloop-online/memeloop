---
title: 模型接入与 ACP 代理
---

版本以本仓库为准。若注册表中没有对应版本，请用匹配的本地包。

运行时使用 `memeloop@0.11.0`。接入厂商账号时加装 `@memeloop/ai-sdk@0.2.0`。连接代理会话时，在 Node.js 24+ 上使用 `@memeloop/acp@0.1.0` 或 `memeloop-cli@0.10.0`。

## 自定义模型还是内置模型？

自定义模型只需核心包 `memeloop`。直接实现 `{ name, chat(request) }`；类型 `ILLMProvider` 和通用 HTTP 工厂 `createFetchLLMProvider` 来自 `memeloop/llm-providers`。使用工厂时自己提供 `encode` 和 `decode`。

内置厂商和账号路由需要配套的 `@memeloop/ai-sdk`。从旧版迁移时移除 `memeloop/mobile/providers` 导入。

| 旧导入或用法 | 新导入 |
| --- | --- |
| `memeloop/llm-providers` → `createLLMProviderFromAccount`, `createLLMProviderFromAccountRoute`, `LLMProviderId` | `@memeloop/ai-sdk` |
| `memeloop` / `memeloop/mobile/providers` → `resolveFetchLLMCallSettings` | `@memeloop/ai-sdk` |
| `memeloop` / `memeloop/mobile/providers` → `createFetchLLMProvider` (`createModel`), `FetchLLMProviderConfig` | `createAiSdkProvider` (`AiSdkProviderConfig`) · `@memeloop/ai-sdk/provider` |

[库存示例](./embed.md)演示如何用真实账号替换本地模型。核心 HTTP 工具不接受 `createModel`。

## 通过 ACP 连接代理

ACP 传输会话，不提供模型。在支持 ACP 的 CLI 中，从可信工作区启动本地 stdio 服务，只连接可信客户端。服务端只能恢复已保存的 ACP 会话。

Node 宿主可从 `@memeloop/acp/client` 导入 `connectAgent` 或 `createAcpDelegate` 调用代理，从 `@memeloop/acp/agent` 导入 `serveAgent` 提供服务。CLI 服务端命令：

```sh
memeloop acp
```

反过来，要让 CLI 调用 Codex，先在调用项目或 CLI 旁单独安装 `@agentclientprotocol/codex-acp@2.18.0`。在另一终端运行第一行，从 NDJSON 输出取会话 ID，替换第二行的 `SESSION_ID`。

```sh
memeloop acp run --agent codex --prompt "Explain this workspace" --json
memeloop acp run --agent codex --resume SESSION_ID --prompt "Summarize"
```

`acp run --json` 每行输出一个 JSON 对象：`sessionId`、会话通知、带 `stopReason` 的最终结果。`--agent codex` 启动独立的 `codex-acp` 适配器，不是 `codex app-server`。其他 ACP 程序使用 `--agent PATH`，每个参数各用一次 `--arg`。

CLI 默认拒绝权限请求，但这不是沙箱。代理仍可使用自己的账号和工具，产生费用。

## 绑定宿主工具

以下 API 来自工作区源码，尚待发布。`mcpServers` 不会自动启动服务。宿主审批可执行文件、参数和工作区绝对路径 `cwd`，绑定会话并执行权限检查。发现工具不会自动注册；审核服务和参数 Schema 后，示例只将 `lookup` 映射到本地 ID。

```js
import { connectStdio } from "@memeloop/mcp/node";
import { createMcpToolSource } from "@memeloop/mcp";
import { ToolRegistry } from "memeloop-cli/runtime";

async function withCatalog(source, signal, run) {
  const tools = await source.listTools({ signal });
  const lookup = tools.find(t => t.name === "lookup");
  if (!lookup) throw new Error("Missing lookup");

  const name = "catalog-lookup";
  const registry = new ToolRegistry({ allowlist: [name], blocklist: [] });
  const remove = registry.registerOwnedTool({
    name, description: "Look up a catalog entry",
    parameters: lookup.parameters, effect: lookup.effect,
    execute: (input, ctx) => lookup.execute(input, { signal: ctx?.signal ?? signal }),
  });
  try {
    registry.setToolScriptAccess(name, false);
    return await run(registry, signal);
  } finally {
    remove();
  }
}

export async function withServer({ command, args, cwd }, signal, run) {
  signal.throwIfAborted();
  const source = await connectStdio({ command, args, cwd });
  try {
    return await withCatalog(source, signal, run);
  } finally {
    await source.dispose();
  }
}

export function withClient(client, signal, run) {
  return withCatalog(createMcpToolSource({ client }), signal, run);
}
```

传入 `AbortSignal` 和等待所有调用结束的宿主回调 `run(registry, signal)`。调用控制器的 `abort()` 取消发现或执行；单次调用的信号优先。`withServer` 负责关闭连接；`withClient` 借用已连接的客户端，由原所有者关闭。

权限按本地 ID 判断。`allowlist: undefined` 不限制范围，`allowlist: []` 全部拒绝，`blocklist` 优先。仅在单独审核后用 `setToolScriptAccess(name, true)` 开放脚本调用，不能借此绕过拒绝规则。

上例仅供宿主直接调用。要让默认工作流通过 `tools.call("catalog-lookup", input)` 调用，还要把 `run-tool-script` 加入白名单。替换工具后需要重新授权。不传自定义注册表时，也可以在 `createNodeRuntime` 的 `configureTools` 回调内直接用 `registry.registerTool(descriptor)`，描述、参数和执行函数一起生效。

默认可选择工作区。`tools.call("tiddler-read", { title: "进度" })` 读取默认 Wiki，传入 `{ workspaceId: "notes", title: "进度" }` 则读取 `notes`，不会改变下一次调用的默认值。用 `tools.call("wiki-list", {})` 查看可用 ID。CLI 的 `read` 和 `trusted` 控制可用操作，不决定工作区。

只有应用本身只提供一个项目时，才需要显式选 `single`。此时宿主将 `readAuthorizedTitle` 绑定到该项目，工具不声明也不接受 `workspaceId`。设置默认 Wiki 不需要这个选项。

```js
import { createWikiTools } from "@memeloop/tiddlywiki";

export function wikiReaders(readAuthorizedTitle) {
  return createWikiTools({
    workspaceSelection: "single",
    handlers: { "tiddler-read": ({ title }) => readAuthorizedTitle(title) },
  });
}
```

## 从一个空会话发现项目

在 `run-tool-script` 里先调用 `await tools.devices()`。`local: true` 表示正在执行本轮工作流的设备，未必是打开聊天窗口的电脑。选择返回的 `nodeId`，只把这次查询发给它：

```js
export default async ({ tools }) => {
  const devices = await tools.devices();
  const target = devices.find(device => device.displayName === "Build Mac");
  if (!target) return devices;
  const host = tools.on(target.nodeId);
  const [folders, wikis] = await Promise.all([
    host.call("folder-list", {}),
    host.call("wiki-list", {}),
  ]);
  return { folders, wikis };
};
```

`folder-list` 不传 `path` 从当前目录开始。传 `parent` 的值作为 `path` 可向上浏览，传 `nextOffset` 的值作为 `offset` 可翻页。`wiki-list` 列出知识库；`tiddler-list` 列出库内条目。`host.tree()`、`host.search()`、`host.describe()` 用于核对目标设备实际提供的工具。断线不会自动换一台机器重试。

当前执行端用 `await tools.call("conversation-get", {})` 查看会话选择和设备默认值。附加位置仅提供线索。要持续使用发现的项目，调用 `await tools.call("conversation-update", { folder, wiki: workspaceId })`。`folder` 是该设备的目录，`wiki` 是在该设备上查到的 ID。需要新库时，先显式调用 `wiki-create`，参数为 `{ folder }`，再绑定返回的 `workspaceId`。未传的字段不变，传 `null` 恢复设备默认。后续命令的 `cwd` 和条目工具的 `workspaceId` 可以单次覆盖，不会改变会话。

## 连接运行中的 Wiki

在绑定的主 Wiki 中用 `$:/tags/AI/Provider` 标记严格 JSON 声明。按 [Wiki 路由与账号绑定示例](./wiki.md) 填写插件、标识和端点。下面是 `models` 数组中的一项：

```json
{"modelId":"notes","wireModelId":"team-notes-v1","apiMode":"chat-completions","limit":{"context":8192}}
```

`modelId` 是本地名称，`wireModelId` 是上游标识，`apiMode` 也可为 `responses`，`limit.context` 表示上下文窗口大小（token）。

可选的 `ai-entry` 是条目字段，不是 JSON 属性。它指向 `module-type: ai-provider` 的 JavaScript 模块完整标题。只有 `access: 'trusted'` 的宿主才能加载，所有者还需单独批准当前修订。修改模块后重启 Wiki 服务并重新授权。

密钥只保存在模型所有者端，不写入 Wiki，也不发给执行设备。路由变化后重新确认绑定；转发仅限获授权会话中正在运行且未取消的回合。

[嵌入宿主](./embed.md#wiki-host)通过 `host.providers.list()` 读取当前声明，用 `resolve(selection, authorize)` 校验账号和会话授权。工作区关闭时调用 `host.providers.dispose()`。

[包与 API](./reference.md) · [开发指南](./developer/overview.md)
