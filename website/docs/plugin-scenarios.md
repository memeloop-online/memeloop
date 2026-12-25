---
title: 从 DSH 社区插件检验 Wiki 贡献协议
sidebar_label: 社区插件案例
---

这里对照的是**用户能做什么**，而非加载 DSH 插件的二进制兼容性。下表链接固定到调研时的源码或清单；这是静态抽样，未在太记运行这些第三方插件。[贡献协议](./wiki-contributions.md)区分查看端、工作流执行端和运行中的 Wiki。下表用这个边界判断还缺什么。

| 样本与证据 | 可以复用的能力 | 仍需单独解决的部分 |
| --- | --- | --- |
| [dsh-context](https://github.com/bowenliang123/dsh-context/blob/b0fe398dc6e293666969719fcb26f3b4ec941566/src/host/index.ts#L63) · 上下文时间线 | 提示词预览能定位模板、引用和历史消息 | 对比多次实际请求、显示费用与缓存命中，需要执行端的请求观测；事后重编译只能预测下一次输入 |
| [dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon/blob/7b27c181e88e838516d00f3b2d759bffdd932afa/package.json#L52) · 记忆配置（清单） | Wiki 工具检索相关条目，MJS 决定何时使用 | 多层记忆的排序、预算和淘汰由具体工作流负责 |
| [dsh-memory-evolve](https://github.com/csyangwen/dsh-memory-evolve/blob/44b6b3eb65a1d50ceba0afb2c13acdd4a8b81423/lib/index.js#L61) · 轮末复查 | `agent.beforeTurnEnd@1` 可按工具结果统计提出一次提醒 | 批量整理、子代理协调宜用显式任务；需要完整历史的插件另行请求授权 |
| [dsh-genui](https://github.com/omdsh-dev/dsh-genui/blob/11d76370d8987565211b1ccb769e074e80046812/src/plugin/index.ts#L170) · 表单与图表 | 运行中的 Wiki 可以用原生 Widget、WikiText 和 UI 插槽展示数据 | 历史交互卡片还需版本化数据、提交回执和纯文本后备视图 |
| [DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar/blob/3116c5f34f2a6d439efc7deca474c8474c7b0f9a/src/client/builtins/index.ts#L9) · 侧栏、文件视图 | TW 已有侧栏标签页；用 Wiki 本身的界面机制 | 查看远端文件需经远端授权的读取工具；原生侧栏是另一类宿主界面 |
| [DS-Bot](https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/app/engine/index.js#L296) · 多智能体宿主 | 会话收件箱、子代理和脚本工具可组合任务 | 磁盘目录、常驻进程和身份边界属于执行节点 |
| [dsh-im](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/lib/index.js#L78) · 即时消息入口（局部样本） | 收件箱可承接已鉴权的会话投递 | Wiki 休眠后仍需工作的连接、账号绑定、去重和凭证保管应留给常驻宿主 |
| [dsh-model-router](https://github.com/Alice-Marx/dsh-model-router/blob/141d2ca5bd80497298f7e8777cdb8c8640e75084/package.json#L25) · 模型路由（清单） | 复用提供商目录和模型路由 | 自定义按请求选型需要工作流显式开放选择时机；凭证留在提供商节点 |
| [modlens](https://github.com/liustack/modlens/blob/1eb7a85cc7c38980a0619301e2519062baa8d4b9/dsh/index.js#L190) · 图像与粘贴 | 查看端收集附件，执行节点按附件引用调用视觉工具 | 剪贴板权限跟随查看端；首次请求前的视觉分流需要更早的工作流决策 |

## 插件作者如何选择

先用 Wiki 自带的视图和数据机制。要让模型认识已有内容，提供简短说明和按需读取的操作指南。要让模型主动执行动作，提供工具。要调整工作流，订阅选中的 MJS 已声明的 Hook；若需要全新的决策时机，提供自己的 MJS 和版本化贡献点。

例如，检查引用是否齐全只需在轮末读取工具统计；按图像内容选模型则必须在模型请求前做决定。把两者都塞进轮末 Hook 会额外产生一次请求。常驻 IM 网关、操作系统权限和模型凭证属于宿主能力，即使 Wiki 已关闭也有自己的生命周期。
