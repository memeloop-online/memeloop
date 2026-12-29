import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { type BackgroundDelivery, type BackgroundResume, BackgroundTaskService, MemoryBackgroundTaskStore } from '../agent-management/backgroundTasks.js';
import { ProviderRegistry } from '../llm/providerRegistry.js';
import type { PortableLlmMessage } from '../llm/request.js';
import { MemoryAgentRunStateStore } from '../runState.js';
import { createMemeLoopRuntime } from '../runtime.js';
import type { ILLMProvider } from '../types.js';
import { createTestStorage } from './testStorage.js';

const conversationId = 'parent';
const nodeId = 'executor';
const profileId = 'memeloop:general-assistant';
const resume = 'Compare the finished job with the plan.';
const backgroundPrompt = 'Run the background check.';
const foregroundPrompt = 'Wait for the foreground check.';
const otherPrompt = 'Run an independent check.';
const summary = 'Background report: 37 checks passed.';
const foregroundSummary = 'Foreground complete.';

function childScript(prompt: string, background?: boolean | BackgroundResume) {
  return `export default ({tools}) => tools.call('agent-delegate', ${JSON.stringify({ profileId, prompt, background })})`;
}

function nestedScript(background?: true | BackgroundResume) {
  return `export default ({tools}) => tools.call('run-tool-script', ${JSON.stringify({ source: childScript(backgroundPrompt, background) })})`;
}

function gate(text: string) {
  let release!: () => void;
  const pending = new Promise<void>(resolve => {
    release = resolve;
  });
  return { pending, release, text };
}

type Batch = Array<{ id: string; source: string }>;

/** Only the provider controls timing. Both the parent and spawned children run the default workflow. */
async function setup(batches: Batch[]) {
  const background = gate(summary);
  const foreground = gate(foregroundSummary);
  const other = gate('Independent check complete.');
  const gates = new Map([[backgroundPrompt, background], [foregroundPrompt, foreground], [otherPrompt, other]]);
  const requests: PortableLlmMessage[][] = [];
  const children: string[] = [];
  const advertised: string[][] = [];
  const provider: ILLMProvider = {
    name: 'counting',
    async *chat(request) {
      if (request.conversationId !== conversationId) {
        const prompt = request.messages.at(-1)?.content;
        const child = typeof prompt === 'string' && gates.get(prompt);
        if (!child) throw new Error('Unexpected child request');
        children.push(prompt);
        await child.pending;
        yield { type: 'text-delta', id: 'child', text: child.text };
      } else {
        requests.push(structuredClone(request.messages));
        advertised.push(request.tools?.map(tool => tool.name) ?? []);
        const batch = batches[requests.length - 1];
        if (batch) {
          for (const { id, source } of batch) {
            yield { type: 'tool-call', toolCallId: id, toolName: 'run-tool-script', input: { source } };
          }
          yield { type: 'finish', finishReason: 'tool-calls' };
          return;
        }
        yield { type: 'text-delta', id: 'parent', text: `Parent reply ${requests.length}` };
      }
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const providers = new ProviderRegistry();
  providers.register({ kind: 'host', ownerId: 'test:counting' }, provider, {
    models: [{ modelId: 'counter', wireModelId: 'counter', apiMode: 'chat-completions' }],
  });
  const storage = createTestStorage();
  const runs = new MemoryAgentRunStateStore();
  const deliveries: BackgroundDelivery[] = [];
  const tasks = new BackgroundTaskService({
    nodeId,
    store: new MemoryBackgroundTaskStore(),
    deliver(event) {
      deliveries.push(structuredClone(event));
      return runtime.deliverBackgroundEvent(event);
    },
  });
  const runtime = createMemeLoopRuntime({
    localNodeId: nodeId,
    backgroundTasks: tasks,
    storage,
    modelProviderRegistry: providers,
    defaultModelConfig: { providerId: provider.name, modelId: 'counter' },
    // No host tool implementations or script worker substitutes.
    tools: { registerTool: vi.fn(), getTool: () => undefined, listTools: () => [] },
  }, { runStateStore: runs });
  onTestFinished(async () => {
    for (const child of gates.values()) child.release();
    await tasks.shutdown();
    await runtime.dispose();
  });
  await runtime.createAgent({ conversationId, definitionId: profileId });
  const parent = () => storage.state.messages.filter(message => message.conversationId === conversationId);
  const send = (message: string) => runtime.sendMessage({ conversationId, message });
  const completed = (requestId: string) =>
    vi.waitFor(async () => {
      const run = await runs.getByRequest(nodeId, requestId);
      expect(run?.state, JSON.stringify(run?.error)).toBe('completed');
    }, { timeout: 4000 });
  const task = async () => {
    const { items } = await tasks.list(conversationId);
    expect(items).toHaveLength(1);
    return items[0];
  };
  return { runtime, tasks, runs, deliveries, task, parent, send, completed, requests, advertised, children, background, foreground, other };
}

function expectStablePrefix(requests: PortableLlmMessage[][]) {
  for (let i = 1; i < requests.length; i++) {
    const previous = requests[i - 1];
    expect(requests[i].length).toBeGreaterThan(previous.length);
    expect(requests[i].slice(0, previous.length)).toEqual(previous);
  }
}

/** Nested calls stay in the audit log. Only a complete outer batch may reach the provider. */
function expectBatch(messages: PortableLlmMessage[], ids: string[]) {
  const [assistant, ...tools] = messages;
  expect(assistant.role).toBe('assistant');
  const calls = typeof assistant.content === 'string' ? [] : assistant.content.flatMap(part => part.type === 'tool-call' ? [part.toolCallId] : []);
  expect(calls).toEqual(ids);
  expect(tools.every(message => message.role === 'tool')).toBe(true);
  const results = tools.flatMap(message => message.role === 'tool' ? message.content : []);
  expect(results.map(part => part.toolCallId).sort()).toEqual([...ids].sort());
  expect(results.every(part => part.toolName === 'run-tool-script' && !part.output.type.startsWith('error'))).toBe(true);
}

describe('background work through the default script workflow', () => {
  it('queues a completion between a native two-call batch and its results without splitting the batch', async () => {
    const test = await setup([
      [{ id: 'start', source: nestedScript({ resume }) }],
      [
        { id: 'blocking', source: childScript(foregroundPrompt, false) },
        { id: 'other', source: "export default async ({tools}) => (await tools.tree('agent')).map(tool => tool.name)" },
      ],
    ]);
    const handle = await test.send('Start a job and run a second batch.');
    await vi.waitFor(() => {
      expect(test.children).toEqual(expect.arrayContaining([backgroundPrompt, foregroundPrompt]));
    }, { timeout: 4000 });
    const { taskId } = await test.task();
    const occurrenceId = `background:${taskId}`;
    test.background.release();
    await vi.waitFor(async () => {
      expect(await test.task()).toMatchObject({ delivery: 'accepted' });
    });
    expect(await test.runs.getByRequest(nodeId, occurrenceId)).toMatchObject({ state: 'accepted', pendingSend: { delivery: 'queue' } });
    expect((await test.runtime.getRunStatus(handle.runId))?.state).toBe('running');
    expect(test.requests).toHaveLength(2);
    expect(test.parent().some(message => message.role === 'agent')).toBe(false);
    test.foreground.release();
    await test.completed(handle.requestId);
    await test.completed(occurrenceId);
    expect(test.requests).toHaveLength(4);
    const [first, second, third, resumed] = test.requests;
    expectBatch(second.slice(first.length), ['start']);
    expectBatch(third.slice(second.length), ['blocking', 'other']);
    expect(JSON.stringify(third)).not.toContain(summary);
    expect(resumed.slice(third.length)).toMatchObject([
      { role: 'assistant', content: 'Parent reply 3' },
      { content: expect.stringContaining(summary) },
    ]);
    expect(test.deliveries).toHaveLength(1);
    expectStablePrefix(test.requests);
  });

  it.each([undefined, true] as const)('finishes silently for background=%s, even after a drain and restore', async background => {
    const test = await setup([[{ id: 'silent', source: nestedScript(background) }]]);
    const handle = await test.send('Launch a job and continue.');
    await test.completed(handle.requestId);
    expect(test.requests).toHaveLength(2);
    expectBatch(test.requests[1].slice(test.requests[0].length), ['silent']);
    expect(await test.task()).toMatchObject({ state: 'active' });
    const before = structuredClone(test.parent());
    test.background.release();
    await vi.waitFor(async () => {
      expect(await test.task()).toMatchObject({ state: 'finished', ok: true });
    });
    await test.tasks.drain(conversationId);
    await test.tasks.restore();
    expect(test.deliveries).toEqual([]);
    expect(test.children).toEqual([backgroundPrompt]);
    expect(test.parent()).toEqual(before);
    expect(await test.runs.listActive()).toEqual([]);
    await test.completed((await test.send('Continue manually.')).requestId);
    expect(test.requests).toHaveLength(3);
    expect(JSON.stringify(test.requests[2])).not.toContain(summary);
    expectStablePrefix(test.requests);
  });

  it('resumes once for the selected Promise.all children while the unselected child is still running', async () => {
    const prompts = [backgroundPrompt, otherPrompt, foregroundPrompt];
    const source = `export default async ({tools}) => {
      const [first, other, last] = await Promise.all(${JSON.stringify(prompts)}.map(prompt =>
        tools.call('agent-delegate', {profileId: ${JSON.stringify(profileId)}, prompt})));
      await tools.call('background-task-on-finish', {
        afterTasks: [first.taskId, last.taskId], resume: ${JSON.stringify(resume)}, yield: true
      });
      return {taskIds: [first.taskId, other.taskId, last.taskId]};
    }`;
    const test = await setup([[{ id: 'join', source }]]);
    await test.completed((await test.send('Wait for just the first and last checks.')).requestId);
    await vi.waitFor(() => {
      expect([...test.children].sort()).toEqual([...prompts].sort());
    });
    const { items } = await test.tasks.list(conversationId);
    expect(items).toHaveLength(4);
    const ids = Object.fromEntries(items.map(item => [item.label, item.taskId]));
    const [first, other, last] = prompts.map(prompt => ids[prompt]);
    const joinId = ids[resume];
    const result = test.parent().flatMap(message => message.parts).find(part => part.type === 'tool-result' && part.toolCallId === 'join');
    expect(result).toMatchObject({ payload: { taskIds: [first, other, last] } });
    expect(test.requests).toHaveLength(1);
    const get = (id: string) => test.tasks.get(conversationId, id);
    test.foreground.release();
    await vi.waitFor(async () => {
      expect(await get(last)).toMatchObject({ state: 'finished', ok: true });
    });
    expect(await get(joinId)).toMatchObject({ kind: 'join', state: 'active', afterTasks: [first, last] });
    expect(test.deliveries).toEqual([]);
    expect(test.requests).toHaveLength(1);

    test.background.release();
    const occurrenceId = `background:${joinId}`;
    await test.completed(occurrenceId);
    expect(await get(other)).toMatchObject({ state: 'active' });
    expect(test.deliveries).toMatchObject([{
      occurrenceId,
      prompt: resume,
      results: [
        { taskId: first, result: { ok: true, summary } },
        { taskId: last, result: { ok: true, summary: foregroundSummary } },
      ],
    }]);
    expect(test.requests).toHaveLength(2);
    expectBatch(test.requests[1].slice(test.requests[0].length, -1), ['join']);
    for (const text of [resume, summary, foregroundSummary]) expect(test.requests[1].at(-1)?.content).toContain(text);

    test.other.release();
    await vi.waitFor(async () => {
      expect(await get(other)).toMatchObject({ state: 'finished', ok: true });
    });
    await test.tasks.drain(conversationId);
    await test.completed((await test.send('Next question.')).requestId);
    expect(test.deliveries).toHaveLength(1);
    expect(test.requests).toHaveLength(3);
    expectStablePrefix(test.requests);
  });

  it('propagates yield through nested scripts and resumes exactly once with the completed child result', async () => {
    const test = await setup([[{ id: 'delegate', source: nestedScript({ resume, yield: true }) }]]);
    const handle = await test.send('Delegate, then yield.');
    await test.completed(handle.requestId);
    expect(test.advertised).toEqual([['run-tool-script']]);
    const task = await test.task();
    expect(task).toMatchObject({ kind: 'agent', state: 'active' });
    const prefix = structuredClone(test.parent());
    const results = prefix.flatMap(message => message.parts).filter(part => part.type === 'tool-result');
    expect(results.map(part => [part.toolName, part.toolCallId, part.parentCallId])).toEqual([
      ['agent-delegate', 'delegate:child:1:child:1', 'delegate:child:1'],
      ['run-tool-script', 'delegate:child:1', 'delegate'],
      ['run-tool-script', 'delegate', undefined],
    ]);
    expect(results.at(-1)?.payload).toMatchObject({ taskId: task.taskId });
    expect(test.deliveries).toEqual([]);
    test.background.release();
    const occurrenceId = `background:${task.taskId}`;
    await test.completed(occurrenceId);
    expect(test.children).toEqual([backgroundPrompt]);
    expect(await test.task()).toMatchObject({ state: 'finished', delivery: 'accepted', ok: true });
    expect(test.deliveries).toMatchObject([{ occurrenceId, prompt: resume, results: [{ taskId: task.taskId, result: { ok: true, summary } }] }]);
    expect(test.parent().slice(0, prefix.length)).toEqual(prefix);
    expect(test.parent().slice(prefix.length)).toMatchObject([
      { role: 'agent', turnId: occurrenceId, messageId: occurrenceId },
      { role: 'assistant', turnId: occurrenceId },
    ]);
    expect(test.requests).toHaveLength(2);
    expectBatch(test.requests[1].slice(test.requests[0].length, -1), ['delegate']);
    const tail = test.requests[1].at(-1)?.content;
    for (const text of [resume, summary, occurrenceId]) expect(tail).toContain(text);
    await test.tasks.restore();
    await test.tasks.drain(conversationId);
    expect(await test.runtime.deliverBackgroundEvent(test.deliveries[0])).toBe(true);
    await test.completed((await test.send('Next question.')).requestId);
    expect(test.deliveries).toHaveLength(1);
    expect(test.requests).toHaveLength(3);
    expectStablePrefix(test.requests);
  });
});
