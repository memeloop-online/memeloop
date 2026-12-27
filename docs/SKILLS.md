# Reusing instructions

Core does not extract skills from conversations or prompt trees. It has no runtime skill registry or plugin skill registration API.

Choose the mechanism that owns the behavior:

- For reusable instructions, edit a [Persona](WORKFLOWS.md) from `getBuiltinPersonas()`. The workflow chooses which named prompt trees to include.
- For workspace-specific guidance, use [ordinary Wiki tiddlers](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki.md) with the existing `Describe`, `DataSource` or `Actions` prompt tags. The [Wiki host](PLUGINS.md) exposes instructions on demand; no skill tag, registry or cache protocol is required.
- For executable behavior, use a [plugin](PLUGINS.md). A host can register a prompt handler to modify the main tree during compilation.
