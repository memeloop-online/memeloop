import { expect, it } from 'vitest';
import { ToolRegistry } from '../../runtime/toolRegistry.js';
import type { ITerminalSessionManager } from '../../terminal/index.js';
import { registerFileTools } from '../fileSystem.js';
import { registerGenericNodeTools } from '../genericNodeTools.js';
import { registerScreenshotTool } from '../screenshot.js';
import { registerTerminalTools } from '../terminal.js';
import { registerVscodeTools } from '../vscodeCli.js';

it('resolves nonempty descriptions for registered CLI environment tools', () => {
  const registry = new ToolRegistry();
  registerFileTools(registry, undefined, { nodeId: 'node' });
  registerGenericNodeTools(registry);
  registerScreenshotTool(registry);
  registerTerminalTools(registry, {} as ITerminalSessionManager);
  registerVscodeTools(registry);

  const ids = registry.listTools();
  expect(ids).toContain('file-list');
  for (const id of ids) {
    expect(registry.getToolMetadata(id)?.description?.trim(), id).toBeTruthy();
  }
});
