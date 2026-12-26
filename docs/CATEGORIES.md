# Category System

The category system is a roadmap feature for semantic routing. It is not implemented in core `memeloop` today.

If a host wants category routing, use trusted metadata to resolve categories to [delegation profiles](AGENTS.md) before calling the optional `task` tool. Do not treat a category as a permission grant. For workflow-level orchestration see [workflow execution](WORKFLOWS.md).

```typescript
const profileByCategory: Record<string, string> = {
  build: "memeloop:build",
  plan: "memeloop:plan",
  explore: "memeloop:explore",
  oracle: "memeloop:oracle",
  librarian: "memeloop:librarian",
};

export function taskArguments(category: string, prompt: string) {
  if (!Object.hasOwn(profileByCategory, category)) throw new Error("Unknown category");
  return { agent: profileByCategory[category], prompt };
}
```

## Possible Future Shape

A future category system should define:

- persistent category metadata,
- category-to-profile resolution rules,
- conflict handling when multiple categories match,
- host/cloud ownership of category data,
- how category routing composes with per-profile permissions.

Until those semantics are stable, category routing remains outside core `memeloop`.
