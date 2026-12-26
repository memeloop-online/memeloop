import { Alert, Box, Button, MenuItem, Stack, TextField, Typography } from '@mui/material';
import {
  type AgentDefinition,
  BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID,
  BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID,
  getBuiltinAgentAgentLoopSource,
  getBuiltinAgentToolLoopSource,
  getBuiltinPersonas,
  type WorkflowReference,
} from 'memeloop';
import { useState } from 'react';

export interface WorkflowEditorLabels {
  title: string;
  description: string;
  workflow: string;
  none: string;
  defaultWorkflow: string;
  qualityGate: string;
  specifier: string;
  source: string;
  metadata: string;
  invalidMetadata: string;
  save: string;
  saved: string;
}

export interface WorkflowEditorProps {
  definition: AgentDefinition;
  onSave: (workflow: WorkflowReference | undefined, metadata: Record<string, unknown>) => Promise<void>;
  labels: WorkflowEditorLabels;
}

const defaultId = BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID;
const qualityGateId = BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID;

function metadataFor(definition: AgentDefinition, workflow: WorkflowReference | undefined): string {
  const worker = workflow?.kind === 'builtin' && workflow.id === qualityGateId
    ? getBuiltinPersonas().find(persona => persona.id !== definition.id && persona.workflow?.kind === 'builtin' && persona.workflow.id === defaultId)
    : undefined;
  const defaults = worker ? { workers: [worker.id], reviewers: [worker.id], maxIterations: 4 } : {};
  return JSON.stringify({ ...defaults, ...definition.metadata }, null, 2);
}

export function WorkflowEditor(props: WorkflowEditorProps) {
  return <WorkflowDraft key={props.definition.id} {...props} />;
}

function WorkflowDraft({ definition, onSave, labels }: WorkflowEditorProps) {
  const [workflow, setWorkflow] = useState(definition.workflow);
  const [metadata, setMetadata] = useState(() => metadataFor(definition, definition.workflow));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const selected = workflow?.kind === 'builtin' ? `id:${workflow.id}` : workflow?.kind ?? 'none';
  const source = workflow?.kind === 'source' ? workflow.source : workflow?.kind === 'builtin'
    ? getBuiltinAgentAgentLoopSource(workflow.id) ?? getBuiltinAgentToolLoopSource(workflow.id)
    : undefined;
  const incomplete = workflow?.kind === 'specifier' ? !workflow.specifier.trim() : workflow?.kind === 'source' && !workflow.source.trim();

  return (
    <Stack spacing={2} data-testid='workflow-editor'>
      <Typography variant='h6'>{labels.title}</Typography>
      <Typography variant='body2' color='text.secondary'>{labels.description}</Typography>
      <TextField
        select
        label={labels.workflow}
        value={selected}
        disabled={busy}
        onChange={(event) => {
          const choice = event.target.value;
          const next: WorkflowReference | undefined = choice === 'none'
            ? undefined
            : choice === 'source'
            ? { kind: 'source', source: source ?? '' }
            : choice === 'specifier'
            ? { kind: 'specifier', specifier: '' }
            : { kind: 'builtin', id: choice.slice(3) };
          setWorkflow(next);
          setMetadata(metadataFor(definition, next));
          setError('');
          setSaved(false);
        }}
      >
        <MenuItem value='none'>{labels.none}</MenuItem>
        <MenuItem value={`id:${defaultId}`}>{labels.defaultWorkflow}</MenuItem>
        <MenuItem value={`id:${qualityGateId}`}>{labels.qualityGate}</MenuItem>
        {definition.workflow?.kind === 'builtin' && ![defaultId, qualityGateId].includes(definition.workflow.id) &&
          <MenuItem value={`id:${definition.workflow.id}`}>{definition.workflow.id}</MenuItem>}
        <MenuItem value='specifier'>{labels.specifier}</MenuItem>
        <MenuItem value='source'>{labels.source}</MenuItem>
      </TextField>
      {workflow?.kind === 'specifier' && (
        <TextField
          label={labels.specifier}
          value={workflow.specifier}
          disabled={busy}
          onChange={event => {
            setWorkflow({ kind: 'specifier', specifier: event.target.value });
            setSaved(false);
          }}
        />
      )}
      {source !== undefined && (
        <TextField
          label={labels.source}
          multiline
          minRows={8}
          maxRows={20}
          value={source}
          disabled={busy}
          onChange={(event) => {
            if (workflow?.kind !== 'source') return;
            setWorkflow({ ...workflow, source: event.target.value });
            setSaved(false);
          }}
          slotProps={{ input: { readOnly: workflow?.kind !== 'source', sx: { fontFamily: 'monospace', fontSize: '0.85rem' } } }}
        />
      )}
      <TextField
        label={labels.metadata}
        multiline
        minRows={3}
        maxRows={10}
        value={metadata}
        disabled={busy}
        onChange={(event) => {
          setMetadata(event.target.value);
          setSaved(false);
        }}
        slotProps={{ input: { sx: { fontFamily: 'monospace', fontSize: '0.85rem' } } }}
      />
      {error && <Alert severity='error'>{error}</Alert>}
      {saved && <Alert severity='success'>{labels.saved}</Alert>}
      <Box>
        <Button
          variant='contained'
          disabled={busy || incomplete}
          onClick={() => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(metadata);
            } catch {
              setError(labels.invalidMetadata);
              return;
            }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              setError(labels.invalidMetadata);
              return;
            }
            setBusy(true);
            setError('');
            setSaved(false);
            void onSave(workflow, parsed as Record<string, unknown>).then(() => {
              setSaved(true);
            }).catch((cause: unknown) => {
              setError(cause instanceof Error ? cause.message : String(cause));
            }).finally(() => {
              setBusy(false);
            });
          }}
        >
          {labels.save}
        </Button>
      </Box>
    </Stack>
  );
}
