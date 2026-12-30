---
title: 模型接入与 ACP 代理
---

版本以本仓库为准。若注册表中没有对应版本，请用匹配的本地包。

运行时使用 `memeloop@0.10.0`。接入厂商账号时加装 `@memeloop/ai-sdk@0.1.0`。连接代理会话时，在 Node.js 24+ 上使用 `@memeloop/acp@0.1.0` 或 `memeloop-cli@0.9.0`。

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
