import { createHash } from 'node:crypto';
import { afterEach, vi } from 'vitest';
import type { WorkflowReference } from '../loopAPI/types.js';

// Only extend source lookup in the test module graph. The real builtin digest
// allowlist stays unchanged, so each fixture still passes through the host gate.
const scripts = vi.hoisted(() => new Map<string, string>());
vi.mock('../loops/agent-agent-loop/builtinLoopSources.js', async importOriginal => {
  const bundled = await importOriginal<typeof import('../loops/agent-agent-loop/builtinLoopSources.js')>();
  return {
    ...bundled,
    getBuiltinAgentAgentLoopSource: (id: string) => scripts.get(id) ?? bundled.getBuiltinAgentAgentLoopSource(id),
  };
});
afterEach(() => {
  scripts.clear();
});

export function inlineWorkflow(source: string): WorkflowReference {
  return { kind: 'source', source };
}

export function orchestrationWorkflow(source: string): WorkflowReference {
  const id = `builtin:agent-agent-loop/test-${createHash('sha256').update(source).digest('hex')}`;
  scripts.set(id, source);
  return { kind: 'builtin', id };
}

export const workflowFixtures = [
  { engine: 'agent-tool-loop', workflow: inlineWorkflow },
  { engine: 'agent-agent-loop', workflow: orchestrationWorkflow },
];
