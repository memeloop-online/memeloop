---
title: 设计：Wiki 插件贡献与工作流 Hook
sidebar_label: 插件与工作流设计
---

**状态：重构设计。** 下文的字段、调用和跨设备行为是实施目标。已发布的用法见[野餐看板实战](./wiki.md)。

## 先确定谁在运行

假设你在手机上看对话，Windows 的「项目」Wiki 存着看板，MWC CLI 负责运行智能体。三者各自回答一个问题：

| 角色 | 谁决定 | 负责什么 |
| --- | --- | --- |
| 执行节点 | 会话的执行位置 | 运行选中的 MJS 主循环，调用模型，使用节点本地工具，记录运行状态 |
| 会话 Wiki | 会话绑定的设备和工作区 | 从运行中的 TW 实例提供工具、使用说明、提供商、工作流和 Hook 处理函数 |
| 查看端 | 每个打开对话的视图 | 展示同一份历史；在 Wiki 里查看时，由这个视图的 Wiki 提供 UI 贡献 |

这些是角色，**用户只选执行位置和工作区**。三者可以位于同一设备。转发流量的设备只负责传输。打开另一个视图、切到手机或换一条网络路径，都保留原有会话绑定。

| 查看方式 | 显示的 UI | MWC 调用 `board_set_status` 时 |
| --- | --- | --- |
| 手机原生聊天，Wiki 已关闭 | 共享聊天 UI | 调用 Windows 项目 Wiki |
| 手机原生聊天，另一个 Wiki 在运行 | 同上 | 同上 |
| 手机 Wiki 侧边栏 | 手机当前 Wiki 的插槽、按钮和渲染器 | 同上；本机界面按钮可以单独操作手机视图 |
| 两个客户端同时查看 | 各自渲染 | 同一次调用只更新一次看板 |
| Windows 只做中继，会话绑定 MWC 的 Wiki | 由当前视图决定 | 使用 MWC 的 Wiki |

“在这里打开笔记”是查看端 UI 动作。“修改项目卡片”是会话工具。需要真实页面的工具绑定到**指定 Wiki 的视图**，例如现有 `location: client`。切换查看端时，工具目标保持原样。原视图关闭时，返回该视图已关闭的结果。跨设备 RPC 复用现有会话和运行授权；中继身份、本地同名 Wiki、同步副本均不能代替绑定的实例。

## 只使用运行中的 Wiki

1. **安装一次。** 社区插件使用 TW 插件格式，通过 Wiki 插件管理器或服务器的 `tw-cpl` 安装。目录插件和插件条目的加载、影子条目覆盖、禁用、排序与刷新全交给 TW。宿主读取已启动实例的有效条目。取消独立插件扫描、清单索引和后台预加载。npm 仍用于分发 SDK。
2. **默认工作区是通用偏好。** 桌面首次创建的主 Wiki 成为默认值，已有用户首次迁移时取列表首个主 Wiki，随后保存稳定 ID。移动端复用 `defaultWorkspaceId`，发现列表标注“此设备的默认工作区”，同步后由用户决定是否设为本机默认。CLI 可指定本机 Wiki；纯计算节点可直接运行内置工作流。
3. **一个会话只绑定一个来源。** 新建时优先采用显式选择或发起会话的 Wiki，其次是本机默认工作区；显式“无工作区”优先。将选定来源随会话保存。更换默认值只影响后续选择。切换执行位置保留来源，并重新检查连接与权限。
4. **运行中才提供能力。** 在发起新一轮时向绑定的 TW 实例查询有效贡献。休眠、关闭或尚未加载时只列出可用的宿主能力。保留绑定，避免悄悄改用另一个工作区。用户正常打开 Wiki 后，下一轮重新发现贡献。移动端无需常驻 Node、隐藏 Wiki 或另写文件解析器。
5. **运行期间以本轮为准。** 本轮固定选用的工作流版本、工具描述和处理函数标识，调用时核对来源与版本。Wiki 退出后停止向它发起调用；已经分发的调用沿用取消和结果回执。必需能力缺失时明确指出需要打开哪个 Wiki，选用其他工作流由用户决定。可选贡献留到下一轮重新发现。历史结果按保存的内容显示。

桌面、移动端和 CLI 共用这套规则。浏览器 UI 只在页面存在时生效；TW JS 模块遵循 TW 启动和刷新规则，WikiText 插槽随视图刷新。手机作为查看端时，关闭手机 Wiki 只影响其本地贡献。若会话恰好绑定手机 Wiki，远端也会失去该来源提供的能力。

## 工作流和处理函数分开

**执行位置菜单只列执行节点。** 工作流菜单列出执行节点提供的工作流，以及会话 Wiki 中与该节点兼容的工作流，标明来源。首版采用两条路径：

- 内置工作流或执行节点运行中的 Wiki 已提供的工作流，直接按标识和版本选择。选用节点本地 Wiki 的行为插件时，将该 Wiki 设为会话来源。
- 从绑定的 Wiki 选中一份可移植 MJS 时，执行节点在授权后仅接收本轮选中的、自包含的工作流源码与版本。它通过 `ctx` 使用工具。引用 `$tw`、DOM、本机路径或平台专用模块的脚本留在兼容宿主。选中的整份工作流运行至本轮结束，下一轮再检查来源。

插件其他代码留在原 Wiki。尤其是 Windows 截屏处理函数：MWC 只发送约定的输入，Windows 运行函数并返回结果。若目标是操作 MWC 的文件，应调用执行节点的文件工具。设备专属操作通过工具绑定实际设备，避免把 `portable`、`client` 或“当前设备”列成执行位置。首版省去插件包推送、远程自动安装、跨设备脚本缓存以及离线回放。

## 谁声明、谁调用、谁返回

沿用 [VS Code 的 Contribution Points](https://code.visualstudio.com/api/references/contribution-points) 术语：

- **贡献点（Contribution Point）**：宿主或工作流声明的接口。声明包含稳定名称、版本、调用方式、输入和输出格式、出错时的行为。
- **贡献（Contribution）**：插件提供的一项具体内容，例如工具、按钮或处理函数。TW 标签和字段承担声明职责。
- **Hook**：运行时可调用的贡献点。工作流决定在什么时机调用它。**Handler** 是响应该调用的函数。声明本身不会触发调用。

宿主提供 UI、工作流发现、工具、提示词和模型提供商等贡献点。Core 负责分发、权限、取消、结果记录和运行状态。工作流决定模型请求、压缩、任务目标和工具批次等行为。官方 MJS 提供可复用的标准 Hook 定义；第三方 MJS 可以复用其中一部分，或声明自己命名空间下的 Hook。只匹配选中工作流声明的名称和兼容版本。

### 返回值与流程控制

借用 [Tapable](https://github.com/webpack/tapable#hook-types) 的串行语义。一个异步调用入口 `ctx.hooks.call` 即可，模式由声明决定。按 TW 的列表顺序执行，跨设备也遵循相同顺序。

| 模式 | 如何使用返回值 | 示例 |
| --- | --- | --- |
| `series` | 等待每个处理函数完成，收集诊断 | 工具批次完成后刷新看板 |
| `waterfall` | 按顺序传递新值，最终值交回 MJS | 逐步补充本次模型输入 |
| `bail` | 第一个明确返回的结果结束本次 Hook 调用 | 决定是否需要用户确认 |

本地处理函数省略返回值表示继续；跨设备将其编码为 `pass`，有返回值编码为 `value`。`false`、`0`、空字符串和允许的 `null` 都是有效结果。空列表时，`series` 直接完成，`waterfall` 返回原值，`bail` 返回 `pass`。只传声明涉及的数据，保留模型历史前缀和完整工具调用配对。

下面是一个来自研究工作流的例子，**设计示例，尚待实现**。工作流声明并调用 Hook：

```js
export const contributionPoints = {
  'research.beforePublish@1': {
    mode: 'bail',
    input: { type: 'object', required: ['sourceCount'], properties: { sourceCount: { type: 'integer' } } },
    output: { type: 'object', required: ['action'], properties: { action: { enum: ['ask', 'stop'] } } },
    onError: 'fail',
  },
};

// 由工作流在发布前调用，actions 是这个工作流自己的操作。
async function publishReport(ctx, sourceCount, actions) {
  const decision = await ctx.hooks.call('research.beforePublish@1', { sourceCount });
  if (decision?.action === 'ask') return actions.requestConfirmation();
  if (decision?.action === 'stop') return actions.finishTurn();
  return actions.publish();
}
```

Wiki 插件贡献一个处理函数：

```text
title: $:/plugins/example/citations/Check
tags: $:/tags/AI/Hook
point: research.beforePublish@1
entry: $:/plugins/example/citations/check.mjs
```

```js
export default async function check({ sourceCount }) {
  if (sourceCount === 0) return { action: 'ask' };
}
```

`bail` 只结束这次处理函数链。MJS 可以根据结果继续、请求确认或正常结束本轮。上例在缺少引用时请求确认；插件抛出异常则停止发布。必须执行的检查应由工作流本身或宿主负责，因为插件可以随 Wiki 关闭而缺席。

插件用 `throw` 报告故障。宿主记录插件、贡献点、阶段和简短原因；RPC 传递结构化错误。声明为 `fail` 的调用终止本轮并显示原因，`report` 记录后继续，转换型调用保留上一个有效值。返回值格式错误、已选处理函数的来源关闭和版本变更遵循同一规则。用户停止始终优先，`AbortSignal` 传到处理函数与 RPC。宿主权限检查独立于插件返回值。

## 实施与验收

1. 统一默认工作区和在线 Wiki 查询，复用 TW 现有模块与条目机制。迁移 CLI 文件插件的实际使用者后，移除 `memeloop-plugin.json` 和目录扫描。保留宿主通过代码注入工具的 API。
2. 将 `HookRegistry`、提示词 `HookSlot` 中需要对外开放的行为接入同一个 Promise 调用入口。现有 `PreToolUse` 等执行检查继续覆盖脚本子调用。CLI 的终端 UI 回调属于内部实现。Tapable 只作语义参考，移动端与服务端共用普通异步函数。
3. 在同一组本地和 RPC 测试中验证排序、空返回、`false`、转换、提前返回、抛错、取消及重复请求。断言工作流只接收一次结果，处理函数只产生一次副作用。
4. 用真实 Wiki 验证安装、禁用、覆盖、刷新、休眠、唤醒。再以 MWC 为执行端、Windows 为会话 Wiki、手机为查看端，分别验证原生聊天、Wiki 侧栏、双端同时查看、手机退后台、Windows 中继和会话 Wiki 关闭。切换查看端时对比执行节点、工具来源和看板写入次数。
