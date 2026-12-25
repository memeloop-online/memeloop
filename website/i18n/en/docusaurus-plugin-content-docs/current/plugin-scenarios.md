---
title: Testing the Wiki contribution design against DSH plugins
sidebar_label: Community scenarios
---

The question is whether users can accomplish the same tasks, not whether MemeLoop can load DSH plugins directly. This is a static review of selected source files and manifests at pinned commits. We did not run the third-party plugins in TidGi. The [contribution protocol](./wiki-contributions.md) separates the viewer, the workflow executor and the running Wiki.

| Example and evidence | Existing building blocks | What still needs its own design |
| --- | --- | --- |
| [dsh-context](https://github.com/bowenliang123/dsh-context/blob/b0fe398dc6e293666969719fcb26f3b4ec941566/src/host/index.ts#L63) · Context timeline | Prompt preview traces templates, references and conversation messages | Comparing actual past requests, costs and cache hits requires executor telemetry. Recompilation only predicts the next input. |
| [dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon/blob/7b27c181e88e838516d00f3b2d759bffdd932afa/package.json#L52) · Memory settings (manifest) | Wiki tools retrieve relevant tiddlers; MJS decides when to use them | The workflow owns the ranking, budget and eviction policy for layered memory. |
| [dsh-memory-evolve](https://github.com/csyangwen/dsh-memory-evolve/blob/44b6b3eb65a1d50ceba0afb2c13acdd4a8b81423/lib/index.js#L61) · End-of-turn review | `agent.beforeTurnEnd@1` can request one follow-up based on tool outcome counts | Use explicit jobs for batch cleanup and subagent coordination. Reading full history requires separate authority. |
| [dsh-genui](https://github.com/omdsh-dev/dsh-genui/blob/11d76370d8987565211b1ccb769e074e80046812/src/plugin/index.ts#L170) · Forms and charts | A running Wiki can render data with widgets, WikiText and UI slots | Replayable interactive cards need versioned data, submission receipts and a plain-text fallback. |
| [DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar/blob/3116c5f34f2a6d439efc7deca474c8474c7b0f9a/src/client/builtins/index.ts#L9) · Sidebar and files | TW already supports sidebar tabs and custom views | Displaying remote files requires a read tool authorized by their owner. Native sidebars are a separate host surface. |
| [DS-Bot](https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/app/engine/index.js#L296) · Multi-agent host | Compose inboxes, subagents and script tools | Filesystem roots, durable processes and identity boundaries belong to the executor. |
| [dsh-im](https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/lib/index.js#L78) · IM entry point (partial sample) | Route authorized deliveries to a conversation inbox | Connections that outlive the Wiki, account binding, deduplication and secrets need an always-on host. |
| [dsh-model-router](https://github.com/Alice-Marx/dsh-model-router/blob/141d2ca5bd80497298f7e8777cdb8c8640e75084/package.json#L25) · Routing (manifest) | Reuse the provider catalog and model routing | Custom per-request selection needs an explicit decision point in the workflow. Secrets stay on the provider node. |
| [modlens](https://github.com/liustack/modlens/blob/1eb7a85cc7c38980a0619301e2519062baa8d4b9/dsh/index.js#L190) · Images and paste | The viewer gathers attachments and the executor passes references to vision tools | Clipboard permissions belong to the viewer. Routing images before the first request needs an earlier workflow decision. |

## Choosing a mechanism

Start with the Wiki's own data and views. Describe existing content with a short introduction and an on-demand guide. Offer tools for actions the model can choose. To influence the workflow, subscribe to a Hook declared by the selected MJS. For a new decision point, supply a workflow with its own versioned contribution points.

For example, a citation check can use tool counts at turn end. Choosing a vision model must happen before inference; placing it in the same end-of-turn Hook would waste a request. Persistent IM gateways, operating-system permissions and provider credentials have a host lifecycle independent of the Wiki.
