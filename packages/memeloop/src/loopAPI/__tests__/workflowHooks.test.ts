import { describe, expect, it, vi } from 'vitest';
import type { WorkflowContributionPoints, WorkflowHookHandler } from '../types.js';
import { createWorkflowHooks } from '../workflowHooks.js';

const point = 'research.beforePublish@1';
const declaration = { mode: 'bail', input: {}, output: {}, onError: 'fail' } as const;
const handler = (id: string, invoke: WorkflowHookHandler['invoke']): WorkflowHookHandler => ({ id, point, invoke });

describe('workflow contribution points', () => {
  it('requires a version, a supported contract and synchronous JSON schemas', () => {
    const invalid = {
      'research.beforePublish': declaration,
      'research.beforePublish@0': declaration,
      'research.invalid@1': { ...declaration, mode: 'parallel' },
      'research.invalid@2': { ...declaration, onError: 'ignore' },
      'research.invalid@3': { ...declaration, input: { type: 'invalid' } },
      'research.invalid@4': { ...declaration, output: { $async: true } },
    };
    for (const [name, spec] of Object.entries(invalid)) {
      const contributionPoints = { [name]: spec } as WorkflowContributionPoints;
      expect(() => createWorkflowHooks({ contributionPoints, handlers: [{ point: name, id: 'test', invoke: vi.fn() }] })).toThrow(name);
    }
  });

  it('rejects undeclared calls and invalid input before dispatch, even for report', async () => {
    const invoke = vi.fn();
    const input = { type: 'object', required: ['count'], properties: { count: { type: 'integer' } }, additionalProperties: false };
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { ...declaration, input, onError: 'report' } },
      handlers: [handler('check', invoke)],
    });
    await expect(hooks.call('research.beforePublish@2', { count: 2 })).rejects.toThrow('Undeclared');
    await expect(hooks.call(point, { count: '2' })).rejects.toThrow('Invalid input');
    await expect(hooks.call(point, { count: 2, extra: true })).rejects.toThrow('Invalid input');
    await expect(hooks.call(point, { count: 2, callback: invoke })).rejects.toThrow('Invalid input');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses empty-chain defaults and matches only the exact declared version', async () => {
    const invoke = vi.fn();
    const unused = {
      get type(): string {
        throw new Error('Should not inspect an unused schema');
      },
    };
    const hooks = createWorkflowHooks({
      contributionPoints: {
        [point]: { ...declaration, input: unused },
        'research.notify@1': { ...declaration, mode: 'series' },
        'research.prepare@1': { ...declaration, mode: 'waterfall' },
      },
      handlers: [{ point: 'research.beforePublish@2', id: 'newer', invoke }],
    });
    await expect(hooks.call(point, null)).resolves.toBeUndefined();
    await expect(hooks.call('research.notify@1', false)).resolves.toBeUndefined();
    const original = { text: 'original' };
    await expect(hooks.call('research.prepare@1', original)).resolves.toBe(original);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { $schema: 'http://json-schema.org/draft-07/schema#', type: 'array', items: [{ type: 'integer' }] },
    { $schema: 'https://json-schema.org/draft/2019-09/schema', type: 'array', contains: { type: 'integer' }, minContains: 2 },
    { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'array', prefixItems: [{ type: 'integer' }] },
  ])('reuses $schema across turns without pinning changed declarations', async schema => {
    const input = { ...schema, $id: 'https://example.org/schema', maxItems: 2 };
    const options = { contributionPoints: { [point]: { ...declaration, input } }, handlers: [handler('accept', () => true)] };
    const first = createWorkflowHooks(options);
    const second = createWorkflowHooks(options);
    input.maxItems = 1;
    const changed = createWorkflowHooks(options);
    await expect(first.call(point, [1, 2])).resolves.toBe(true);
    await expect(second.call(point, ['x', 2])).rejects.toThrow('Invalid input');
    await expect(changed.call(point, [1, 2])).rejects.toThrow('Invalid input');
  });

  it('awaits series in the original host order and ignores returned values', async () => {
    const order: string[] = [];
    const handlers = [
      handler('z', async () => {
        await Promise.resolve();
        order.push('z');
        return false;
      }),
      handler('a', input => {
        expect(input).toBe('original');
        order.push('a');
      }),
    ];
    const spec = { ...declaration, mode: 'series' as const, input: { type: 'string' } };
    const hooks = createWorkflowHooks({ contributionPoints: { [point]: spec }, handlers });
    handlers.reverse();
    spec.input.type = 'number';
    await expect(hooks.call(point, 'original')).resolves.toBeUndefined();
    expect(order).toEqual(['z', 'a']);
  });

  it.each([false, null, 0, ''])('bails on %j after undefined, including across an RPC adapter', async value => {
    const later = vi.fn();
    const remote = async () => JSON.parse(JSON.stringify({ kind: 'value', value })) as { kind: 'pass' | 'value'; value?: unknown };
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { ...declaration, output: { enum: [false, null, 0, ''] } } },
      handlers: [
        handler('pass', () => undefined),
        handler('remote', async () => {
          const reply = await remote();
          return reply.kind === 'pass' ? undefined : reply.value;
        }),
        handler('later', later),
      ],
    });
    await expect(hooks.call(point, {})).resolves.toBe(value);
    expect(later).not.toHaveBeenCalled();
  });

  it('keeps the last valid waterfall value through pass, a failed mutation and a malformed result', async () => {
    const onDiagnostic = vi.fn();
    const schema = { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } };
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { mode: 'waterfall', input: schema, output: schema, onError: 'report' } },
      handlers: [
        handler('first', async () => ({ count: 2 })),
        handler('pass', () => undefined),
        handler('offline', input => {
          (input as { count: number }).count = 99;
          throw new Error('Wiki closed');
        }),
        handler('invalid', () => ({ count: '3' })),
        handler('last', input => ({ count: (input as { count: number }).count + 1 })),
      ],
      onDiagnostic,
    });
    await expect(hooks.call(point, { count: 1 })).resolves.toEqual({ count: 3 });
    expect(onDiagnostic.mock.calls).toEqual([
      [{ point, handlerId: 'offline', stage: 'invoke', message: 'Wiki closed' }],
      [{ point, handlerId: 'invalid', stage: 'output', message: expect.stringContaining('/count') }],
    ]);
  });

  it.each(['fail', 'report'] as const)('applies %s before passing incompatible waterfall output to another handler', async onError => {
    const onDiagnostic = vi.fn();
    const last = vi.fn(() => 'final');
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { mode: 'waterfall', input: { type: 'integer' }, output: { type: 'string' }, onError } },
      handlers: [handler('first', () => 'not an integer'), handler('last', last)],
      onDiagnostic,
    });
    const result = hooks.call(point, 1);
    if (onError === 'fail') {
      await expect(result).rejects.toThrow('input schema');
      expect(last).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toBe('final');
      expect(last).toHaveBeenCalledWith(1, expect.anything());
    }
    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    expect(onDiagnostic).toHaveBeenCalledWith({ point, handlerId: 'first', stage: 'output', message: expect.stringContaining('input schema') });
  });

  it.each([
    {
      stage: 'invoke',
      invoke: async () => {
        throw new Error('Version changed');
      },
    },
    { stage: 'output', invoke: () => null },
    { stage: 'output', invoke: () => ({ callback: () => true }) },
  ])('stops and diagnoses $stage errors under fail', async ({ stage, invoke }) => {
    const later = vi.fn();
    const onDiagnostic = vi.fn();
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { ...declaration, output: { type: 'object' } } },
      handlers: [handler('check', invoke), handler('later', later)],
      onDiagnostic,
    });
    await expect(hooks.call(point, {})).rejects.toThrow(`${point} (check, ${stage})`);
    expect(onDiagnostic).toHaveBeenCalledWith({ point, handlerId: 'check', stage, message: expect.any(String) });
    expect(later).not.toHaveBeenCalled();
  });

  it('does not dispatch after cancellation or swallow cancellation of a pending host under report', async () => {
    const controller = new AbortController();
    const reason = new Error('User stopped');
    const onDiagnostic = vi.fn();
    const pending = vi.fn(() => new Promise<never>(() => {}));
    const later = vi.fn();
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: { ...declaration, onError: 'report' } },
      handlers: [handler('waiting', pending), handler('later', later)],
      signal: controller.signal,
      onDiagnostic,
    });
    const call = hooks.call(point, {});
    await Promise.resolve();
    expect(pending).toHaveBeenCalledWith({}, controller.signal);
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
    await expect(hooks.call(point, {})).rejects.toBe(reason);
    expect(pending).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
    expect(onDiagnostic).not.toHaveBeenCalled();
  });

  it('prioritizes a synchronous abort over a bail value', async () => {
    const controller = new AbortController();
    const hooks = createWorkflowHooks({
      contributionPoints: { [point]: declaration },
      handlers: [handler('stop', (_, signal) => {
        expect(signal).toBe(controller.signal);
        controller.abort();
        return false;
      })],
      signal: controller.signal,
    });
    await expect(hooks.call(point, null)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
