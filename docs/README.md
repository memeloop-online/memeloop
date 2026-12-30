# Documentation map

Start with the [guide](../website/i18n/en/docusaurus-plugin-content-docs/current/index.md) · [中文使用指南](../website/docs/index.md). The guides describe tasks; this directory explains the contracts a host or contributor must preserve. For a particular release, check its exported types and installed tools. The default branch can describe changes not yet on npm.

These guides target this checkout: `memeloop@0.10.0`, `@memeloop/ai-sdk@0.1.0`, `@memeloop/acp@0.1.0`, `memeloop-cli@0.9.0` and `@memeloop/tiddlywiki@0.4.0`. Check registry availability separately.

[Adapters](https://memeloop-online.github.io/memeloop/en/adapters) · [Package reference](https://memeloop-online.github.io/memeloop/en/reference) · [Developer guides](https://memeloop-online.github.io/memeloop/en/developer)

See the [changelog](../CHANGELOG.md) for earlier versions. When upgrading, check stored tool IDs, arguments and permissions against the [tool migration table](WORKFLOWS.md#update-existing-tool-calls). In particular, a background receipt is not a completed result.

| Question                                                        | Maintain the answer here                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| How do I select tools, delegate or deliver a file?              | [Workflows, subagents and artifacts](../website/i18n/en/docusaurus-plugin-content-docs/current/workflows.md) · [中文](../website/docs/workflows.md)                                                                      |
| How do I connect a provider and handle Stop?                    | [Embedding tutorial](../website/i18n/en/docusaurus-plugin-content-docs/current/embed.md) · [中文](../website/docs/embed.md)                                                                                              |
| Which package owns a change?                                    | [Architecture](ARCHITECTURE.md)                                                                                                                                                                                          |
| Should I edit a Persona or change the workflow?                 | [Persona API, prompt trees and workflow execution](WORKFLOWS.md)                                                                                                                                                         |
| Who owns cancellation, recovery, storage and attachment access? | [Host integration](HOST_INTEGRATION.md)                                                                                                                                                                                  |
| How do I register a Persona or a role for `agent-delegate`?      | [Persona plugins and tool checks](PLUGINS.md#register-a-persona) · [Delegation profiles](AGENTS.md)                                                                                                                      |
| How do I request one follow-up for several jobs?                | [Completion and cancellation](WORKFLOWS.md#request-one-follow-up) · [Recovery and handoff](HOST_INTEGRATION.md#background-task-ownership)                                                                                |
| How do I extend the runtime?                                    | [Plugins](PLUGINS.md) and [lifecycle hooks](HOOKS.md)                                                                                                                                                                    |
| How do I contribute Wiki content or handlers?                   | [Wiki client](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki.md) and [workflow hooks](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki-contributions.md) · [中文](../website/docs/wiki.md) |
| How do I run a node or embed the UI?                            | [CLI](../packages/memeloop-cli/README.md) and [React UI](../packages/memeloop-react-ui/README.md)                                                                                                                        |

Link to the relevant page instead of copying examples into plans or package overviews. See [site maintenance](../website/README.md) for translation and API reference sources.

## Design records

The [orchestration plan](AGENT_ORCHESTRATION_PLAN.md) and [network plan](LIBP2P_NETWORK_PLAN.md) preserve proposals and dated implementation evidence. They are not current installation instructions or guarantees about a host. [Categories](CATEGORIES.md) and [skills](SKILLS.md) explain where host-specific conventions belong.
