import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  LinearProgress,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import React, { useId } from 'react';
import { type ConversationBindingDialogProps, getConversationBindingLabels } from './conversationBindings.js';
import { useConversationBindings } from './useConversationBindings.js';

export function ConversationBindingDialog(props: ConversationBindingDialogProps) {
  const labels = { ...getConversationBindingLabels(props.locale), ...props.labels };
  const model = useConversationBindings(props);
  const titleId = useId();
  const descriptionId = useId();
  const disabled = model.bindingsLoading || model.bindingBusy || model.bindingError || !model.workspaceId;
  const defaultDisabled = model.defaultLoading || model.defaultBusy || model.isDeviceDefault === undefined;
  return (
    <Dialog open={props.open} onClose={props.onClose} fullWidth maxWidth='sm' aria-labelledby={titleId} aria-describedby={descriptionId}>
      <DialogTitle id={titleId}>{labels.title}</DialogTitle>
      <DialogContent>
        <DialogContentText id={descriptionId} sx={{ mb: 2 }}>{labels.description}</DialogContentText>
        {(model.defaultLoading || model.defaultBusy) && <LinearProgress aria-label={labels.loading} sx={{ mb: 2 }} />}
        {model.defaultError && (
          <Alert severity='error' action={<Button disabled={model.defaultBusy} onClick={model.retryDefault}>{labels.retry}</Button>} sx={{ mb: 2 }}>{labels.error}</Alert>
        )}
        <Stack spacing={2}>
          <Box>
            {model.isDeviceDefault && <Chip label={labels.deviceDefault} size='small' sx={{ mr: 1 }} />}
            <Button disabled={defaultDisabled} onClick={() => void model.setDeviceDefault()}>{model.isDeviceDefault ? labels.clearDeviceDefault : labels.setDeviceDefault}</Button>
          </Box>
          {(model.workspacesLoading || model.bindingsLoading || model.bindingBusy) && <LinearProgress aria-label={labels.loading} />}
          {model.workspacesError && <Alert severity='error' action={<Button onClick={model.retryWorkspaces}>{labels.retry}</Button>}>{labels.error}</Alert>}
          {model.bindingError && <Alert severity='error' action={<Button disabled={model.bindingBusy} onClick={model.retryBindings}>{labels.retry}</Button>}>{labels.error}</Alert>}
          {!model.workspacesLoading && !model.workspacesError && !model.workspaces.length && <Typography color='text.secondary'>{labels.noWorkspaces}</Typography>}
          {!!model.workspaces.length && (
            <>
              <Autocomplete
                options={model.workspaces}
                value={model.workspaces.find(workspace => workspace.workspaceId === model.workspaceId) ?? undefined}
                disableClearable
                disabled={model.workspacesLoading || model.bindingBusy}
                getOptionLabel={workspace => workspace.workspaceName}
                getOptionKey={workspace => workspace.workspaceId}
                isOptionEqualToValue={(option, value) => option.workspaceId === value.workspaceId}
                onChange={(_event, workspace) => {
                  model.selectWorkspace(workspace.workspaceId);
                }}
                noOptionsText={labels.noMatchingWorkspaces}
                openText={labels.searchWorkspaces}
                closeText={labels.close}
                renderInput={parameters => <TextField {...parameters} label={labels.workspace} placeholder={labels.searchWorkspaces} />}
              />
              <TextField
                fullWidth
                label={labels.search}
                value={model.query}
                disabled={model.bindingBusy || !model.workspaceId}
                onChange={event => {
                  model.setQuery(event.target.value);
                }}
              />
              <Box sx={{ maxHeight: 220, overflowY: 'auto' }} aria-label={labels.search}>
                {model.searching && <Typography role='status' color='text.secondary'>{labels.loading}</Typography>}
                {!model.searching && !model.bindingError && !model.results.length && <Typography color='text.secondary'>{labels.noResults}</Typography>}
                {model.results.map(title => (
                  <Stack key={title} direction='row' spacing={1} sx={{ alignItems: 'center', py: 0.5 }}>
                    <Typography sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</Typography>
                    <Button disabled={disabled || model.isBound(title)} aria-label={labels.add + ' ' + title} onClick={() => void model.addBinding(title)}>
                      {model.isBound(title) ? labels.bound : labels.add}
                    </Button>
                  </Stack>
                ))}
              </Box>
            </>
          )}
          <Typography variant='subtitle2'>
            {labels.bindings}
            {model.workspaceId
              ? ' · ' + (model.workspaces.find(workspace => workspace.workspaceId === model.workspaceId)?.workspaceName ?? '')
              : ''}
          </Typography>
          {model.workspaceId && !model.bindingsLoading && !model.bindingError && !model.bindings.length && <Typography color='text.secondary'>{labels.empty}</Typography>}
          {model.bindings.map(binding => (
            <Box key={JSON.stringify([binding.workspaceId, binding.tiddlerTitle])} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5 }}>
              <Typography sx={{ overflowWrap: 'anywhere' }}>{binding.tiddlerTitle}</Typography>
              <Typography variant='caption' color='text.secondary'>{binding.workspaceName}</Typography>
              <Stack direction='row' spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', mt: 0.5 }}>
                {binding.isDefault
                  ? <Chip size='small' label={labels.tiddlerDefault} />
                  : (
                    <Button
                      size='small'
                      disabled={disabled}
                      onClick={() => void model.setTiddlerDefault(binding)}
                    >
                      {labels.setTiddlerDefault}
                    </Button>
                  )}
                <Button
                  size='small'
                  disabled={disabled}
                  aria-label={labels.remove + ' ' + binding.tiddlerTitle}
                  onClick={() => void model.removeBinding(binding)}
                >
                  {labels.remove}
                </Button>
              </Stack>
            </Box>
          ))}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onClose}>{labels.close}</Button>
      </DialogActions>
    </Dialog>
  );
}
