import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, ListItemButton, TextField, Typography } from '@mui/material';
import React, { useEffect, useState } from 'react';
import { type BackgroundTaskViewerProps, taskFilters } from './backgroundTaskView.js';
import { useBackgroundTasks } from './useBackgroundTasks.js';

export function BackgroundTasks(props: BackgroundTaskViewerProps) {
  const [open, setOpen] = useState(false);
  const [foreground, setForeground] = useState(false);
  const view = useBackgroundTasks(props, open && foreground);
  const { labels, busy, selected, refresh, select } = view;
  useEffect(() => {
    if (!open) return;
    const sync = () => {
      setForeground(!document.hidden);
    };
    const pause = () => {
      setForeground(false);
    };
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', pause);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', pause);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [open]);
  const close = () => {
    select();
    setOpen(false);
  };
  return (
    <>
      <Button
        size='small'
        onClick={() => {
          setOpen(true);
          setForeground(!document.hidden);
        }}
        sx={{ textTransform: 'none', maxWidth: '40%', whiteSpace: 'nowrap' }}
      >
        <Typography variant='body2' noWrap>{labels.title}{view.count && ` · ${view.count}`}</Typography>
      </Button>
      <Dialog open={open} onClose={close} fullWidth maxWidth='sm'>
        <DialogTitle>{labels.title}</DialogTitle>
        <DialogContent key={selected ? 'detail' : view.pageIndex} dividers sx={{ overflowWrap: 'anywhere' }}>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {view.source && <Typography variant='body2'>{view.source}</Typography>}
            {view.synced && <Typography variant='caption' color='text.secondary'>{view.synced}</Typography>}
            {busy && <Typography role='status'>{labels.loading}</Typography>}
            {view.error && <Alert severity='warning'>{view.error}</Alert>}
            {selected
              ? (
                <>
                  <Typography variant='h6'>{selected.title}</Typography>
                  <Typography color={selected.warning ? 'error' : 'text.secondary'}>{selected.kind} · {selected.status}</Typography>
                  {selected.details.map((text, index) => <Typography variant='body2' key={index}>{text}</Typography>)}
                  {view.openChild && <Button onClick={() => void view.openChild?.(close)}>{labels.openChild}</Button>}
                  {view.confirming && <Alert severity='warning'>{selected.confirmation}</Alert>}
                  {view.canCancel && (
                    <Box>
                      {view.confirming && <Button onClick={view.keep}>{labels.keep}</Button>}
                      <Button color='error' onClick={() => void view.cancel()}>{view.confirming ? labels.confirm : selected.cancelLabel}</Button>
                    </Box>
                  )}
                </>
              )
              : (
                <>
                  <TextField
                    label={labels.search}
                    size='small'
                    value={view.query}
                    onChange={event => {
                      view.setQuery(event.target.value);
                    }}
                  />
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                    {taskFilters.map(filter => (
                      <Button
                        key={filter}
                        size='small'
                        aria-pressed={filter === view.filter}
                        variant={filter === view.filter ? 'contained' : 'text'}
                        onClick={() => {
                          view.setFilter(filter);
                        }}
                      >
                        {labels.filter[filter]}
                      </Button>
                    ))}
                  </Box>
                  {view.empty && <Typography>{view.empty}</Typography>}
                  {view.items.map(item => (
                    <ListItemButton
                      key={item.task.taskId}
                      divider
                      onClick={() => {
                        select(item.task.taskId);
                      }}
                      sx={{ display: 'block' }}
                    >
                      <Typography>{item.title}</Typography>
                      <Typography variant='body2' color={item.warning ? 'error' : 'text.secondary'}>{item.kind} · {item.status}</Typography>
                    </ListItemButton>
                  ))}
                  <Box>
                    {view.previous && <Button disabled={busy} onClick={() => void view.previous?.()}>{labels.previous}</Button>}
                    {view.next && <Button disabled={busy} onClick={() => void view.next?.()}>{labels.next}</Button>}
                  </Box>
                </>
              )}
          </Box>
        </DialogContent>
        <DialogActions>
          {selected && (
            <Button
              onClick={() => {
                select();
              }}
            >
              {labels.back}
            </Button>
          )}
          <Button disabled={busy} onClick={() => void refresh()}>{labels.refresh}</Button>
          <Button onClick={close}>{labels.close}</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
