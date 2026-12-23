import { describe, expect, it } from 'vitest';

import { flattenPrompts } from '../promptConcat.js';
import type { PromptNode } from '../types.js';

describe('flattenPrompts', () => {
  it('flattens simple prompt tree into model messages', () => {
    const prompts: PromptNode[] = [
      {
        id: 'root',
        role: 'system',
        text: 'You are an assistant.',
        children: [
          { id: 'child1', text: ' Please help the user.' },
          { id: 'disabled', enabled: false, text: 'disabled text', children: [{ id: 'nested', role: 'user', text: 'also disabled' }] },
          { id: 'child2', role: 'user', text: 'Hello' },
        ],
      },
    ];

    const result = flattenPrompts(prompts);
    expect(result).toEqual([
      { role: 'system', content: 'You are an assistant. Please help the user.' },
      { role: 'user', content: 'Hello' },
    ]);
  });
});
