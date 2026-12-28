import { expect, it } from 'vitest';

import { ToolRegistry } from '../../runtime/toolRegistry.js';
import { TerminalSessionManager } from '../../terminal/sessionManager.js';
import { registerNodeEnvironmentTools } from '../registerNodeEnvironmentTools.js';

it('does not expose an unmanaged service launcher, implicit screenshot launcher or separate stop route', () => {
  const registry = new ToolRegistry();
  const dispose = registerNodeEnvironmentTools(registry, { nodeId: 'demo', terminalManager: new TerminalSessionManager() });
  try {
    expect(registry.listTools()).toEqual(expect.arrayContaining(['terminal-start', 'web-screenshot']));
    expect(registry.listTools().filter(id => id.startsWith('demo.') || id === 'bash' || id === 'terminal.execute')).toEqual([]);
  } finally {
    dispose();
  }
});
