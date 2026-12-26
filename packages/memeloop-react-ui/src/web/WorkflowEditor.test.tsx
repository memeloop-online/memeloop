// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type AgentDefinition, type AgentLoopRuntime, BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID, createAgentAgentLoopDefinition, type WorkflowReference } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowEditor, type WorkflowEditorLabels } from './WorkflowEditor.js';

const labels: WorkflowEditorLabels = {
  title: 'Execution script',
  description: 'Run saved JavaScript locally.',
  workflow: 'Workflow',
  none: 'No workflow',
  defaultWorkflow: 'Default workflow',
  qualityGate: 'Quality gate',
  specifier: 'Module specifier',
  source: 'Source',
  metadata: 'Configuration',
  invalidMetadata: 'Enter a JSON object',
  save: 'Save script',
  saved: 'Saved',
};
const definition: AgentDefinition = {
  id: 'scripted',
  name: 'Scripted',
  description: 'Scripted',
  workflow: { kind: 'source', name: 'task.mjs', source: 'export default function run(ctx) { ctx.finish("first"); }' },
  toolPolicy: { disabledTools: ['shell'] },
  permissions: { default: 'deny' },
};

describe('WorkflowEditor', () => {
  it('keeps source local until saving and renders the result', async () => {
    const onSave = vi.fn(async () => {});
    const view = render(<WorkflowEditor definition={definition} labels={labels} onSave={onSave} />);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    const source = 'export default function run(ctx) { ctx.finish("edited"); }';
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: source } });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith({ kind: 'source', name: 'task.mjs', source }, {});
    });
    expect(await screen.findByText('Saved')).toBeDefined();
    view.unmount();
  });

  it('keeps source after a save failure and supports retry', async () => {
    const onSave = vi.fn().mockRejectedValueOnce(new Error('Storage unavailable')).mockResolvedValueOnce(undefined);
    const view = render(<WorkflowEditor definition={definition} labels={labels} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(await screen.findByText('Storage unavailable')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(await screen.findByText('Saved')).toBeDefined();
    expect(screen.queryByText('Storage unavailable')).toBeNull();
    view.unmount();
  });

  it('selects a runnable subagent composition with visible worker and reviewer configuration', async () => {
    const childRuns: string[] = [];
    const outputs: unknown[] = [];
    const onSave = vi.fn(async (workflow: WorkflowReference | undefined, metadata: Record<string, unknown>) => {
      const runner = createAgentAgentLoopDefinition().createRunner({
        profile: { id: 'memeloop:general-assistant', name: definition.name, description: definition.description, workflow, metadata },
        scriptPolicy: { allowSource: false, allowBuiltin: true },
        runtime: {
          async *runChildAgent(input: Parameters<AgentLoopRuntime['runChildAgent']>[0]) {
            childRuns.push(input.profileId);
            yield { type: 'message', data: input.conversationId.includes(':review:') ? 'APPROVED' : 'completed work' };
          },
          checkpoint: async () => undefined,
          loadCheckpoint: async () => undefined,
          signal: { cancelled: false },
        },
      });
      for await (const step of runner({ conversationId: 'editor-composition', message: 'Do the work' })) outputs.push(step);
    });
    const view = render(
      <WorkflowEditor
        definition={{ ...definition, id: 'memeloop:general-assistant', workflow: undefined }}
        labels={labels}
        onSave={onSave}
      />,
    );
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Workflow' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Quality gate' }));
    const metadata = JSON.parse(screen.getByLabelText<HTMLTextAreaElement>('Configuration').value) as Record<string, unknown>;
    expect(metadata).toMatchObject({ workers: ['memeloop:code-assistant'], reviewers: ['memeloop:code-assistant'] });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await screen.findByText('Saved');
    expect(onSave).toHaveBeenCalledWith({ kind: 'builtin', id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID }, metadata);
    expect(childRuns).toEqual(['memeloop:code-assistant', 'memeloop:code-assistant']);
    expect(outputs).toContainEqual({ type: 'message', data: 'completed work' });
    view.unmount();
  });

  it('validates the metadata object inline before applying source', async () => {
    const onSave = vi.fn(async () => {});
    const view = render(<WorkflowEditor definition={definition} labels={labels} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText('Configuration'), { target: { value: '[]' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(await screen.findByText('Enter a JSON object')).toBeDefined();
    expect(onSave).not.toHaveBeenCalled();
    view.unmount();
  });

  it('keeps explicit empty worker selections and fills only missing quality gate defaults', async () => {
    const onSave = vi.fn(async () => {});
    const workflow = { kind: 'builtin', id: BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID } as const;
    const view = render(<WorkflowEditor definition={{ ...definition, workflow, metadata: { workers: [] } }} labels={labels} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await screen.findByText('Saved');
    expect(onSave).toHaveBeenCalledWith(workflow, { workers: [], reviewers: ['memeloop:general-assistant'], maxIterations: 4 });
    view.unmount();
  });

  it('round trips a module specifier and supports explicitly unsetting the workflow', async () => {
    const onSave = vi.fn(async () => {});
    const workflow = { kind: 'specifier', specifier: './local.mjs' } as const;
    const view = render(<WorkflowEditor definition={{ ...definition, workflow }} labels={labels} onSave={onSave} />);
    expect(screen.queryByLabelText('Source')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await screen.findByText('Saved');
    expect(onSave).toHaveBeenCalledWith(workflow, {});
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Workflow' }));
    fireEvent.click(await screen.findByRole('option', { name: 'No workflow' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await screen.findByText('Saved');
    expect(onSave).toHaveBeenLastCalledWith(undefined, {});
    view.unmount();
  });
});
