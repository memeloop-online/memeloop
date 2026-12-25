# Reusing instructions

Core does not extract skills from conversations or prompt trees. It has no runtime skill registry or plugin skill registration API.

Choose the mechanism that owns the behavior:

- For reusable instructions, edit a [Persona](WORKFLOWS.md) from `getBuiltinPersonas()`. The workflow chooses which named prompt trees to include.
- For workspace-specific guidance, maintain [Wiki content](../website/i18n/en/docusaurus-plugin-content-docs/current/wiki.md) in the host.
- For executable behavior, use a [plugin](PLUGINS.md). A host can register a prompt handler to modify the main tree during compilation.
