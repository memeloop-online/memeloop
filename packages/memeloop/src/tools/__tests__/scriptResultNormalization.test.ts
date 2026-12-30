import { describe, expect, it, vi } from 'vitest';
import { canonicalJsonString } from '../../encoding/canonicalJson.js';
import { canonicalizeScriptResult, canonicalizeToolResult } from '../structuredToolResult.js';

describe('final run-tool-script result', () => {
  it('preserves tuple positions and omits absent optional fields on the last Wiki page', () => {
    const pages = [[0, 25, 32, 25], [25, 7, 32, undefined]];
    const raw = { pages, nextOffset: undefined, meta: { a: 1, b: undefined, c: null } };
    expect(canonicalizeScriptResult(raw)).toStrictEqual({
      isError: false,
      summary: '{"meta":{"a":1,"c":null},"pages":[[0,25,32,25],[25,7,32,null]]}',
      payload: { pages: [[0, 25, 32, 25], [25, 7, 32, null]], meta: { a: 1, c: null } },
    });
    expect(pages[1][3]).toBeUndefined();
    expect(canonicalizeScriptResult(undefined)).toStrictEqual({ summary: 'null', payload: null, isError: false });
    for (const value of [[undefined], { optional: undefined }]) {
      expect(() => canonicalJsonString(value)).toThrow();
      expect(() => canonicalizeToolResult({ result: value })).toThrow('tool_result_unsafe_result');
    }
  });

  it('rejects unsafe values without invoking user code', () => {
    const hook = vi.fn();
    const accessor = Object.defineProperty({}, 'optional', { enumerable: true, get: hook });
    const cycle: unknown[] = [undefined];
    cycle.push(cycle);
    for (const value of [accessor, { toJSON: hook }, cycle, Array(1), { constructor: undefined }, [undefined, NaN]]) {
      expect(() => canonicalizeScriptResult(value)).toThrow('tool_result_unsafe_result');
    }
    expect(hook).not.toHaveBeenCalled();
  });

  it('charges omitted keys and values against the original budgets', () => {
    const many = Object.fromEntries(Array.from({ length: 2047 }, (_, i) => [i, undefined]));
    let deep: unknown = undefined;
    for (let i = 0; i < 32; i++) deep = { nested: deep };
    for (const value of [many, deep, { ['a'.repeat(34000)]: undefined, z: 'z'.repeat(34000) }]) {
      expect(() => canonicalizeScriptResult(value)).toThrow('tool_result_result_too_large');
    }
  });
});
