import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { disabledBuiltinToolIds, isConversationInboxDisabled } from '../tools-entry.js';

describe('memeloop/tools public entry', () => {
  it('declares the browser-safe package subpath', async () => {
    const packageJson = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports?: Record<string, unknown> };

    expect(packageJson.exports?.['./tools']).toEqual({
      types: './dist/tools/index.d.ts',
      import: './dist/tools.js',
      require: './dist/tools.cjs',
    });
  });

  it('exports detached host exclusions without importing the runtime entry', () => {
    const disabledTools = ['conversation-send', 'conversation-read-messages'];
    const selection = { toolPolicy: { allowedTools: ['conversation-send'], disabledTools } };
    const exclusions = disabledBuiltinToolIds(selection);
    expect(exclusions).toEqual(new Set(disabledTools));
    exclusions.clear();
    expect(isConversationInboxDisabled(selection)).toBe(true);
    expect(isConversationInboxDisabled({ toolPolicy: { disabledTools: ['conversation-send'] } })).toBe(false);
    expect(disabledBuiltinToolIds({})).toEqual(new Set());
  });
});
