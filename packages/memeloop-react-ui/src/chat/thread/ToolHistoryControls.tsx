import { Box, Typography } from '@mui/material';
import React, { useRef } from 'react';
import { canScrollInside, captureHistoryAnchor, historyAnchorSelector } from './scrollPaging.js';
import { type ToolHistory, useToolHistory } from './toolHistory.js';
import { defaultToolWorkLabels, type ToolWorkLabels } from './toolWorkLabels.js';

/** A bounded tool-history viewport. Opening it never initiates a history read. */
export function ToolHistoryControls({ history, labels: overrides, children }: { history?: ToolHistory; labels?: Partial<ToolWorkLabels>; children?: React.ReactNode }) {
  const labels = { ...defaultToolWorkLabels, ...overrides };
  const { run, busy, error } = useToolHistory(history);
  const previousTop = useRef<number | undefined>(undefined);
  const load = (viewport: HTMLElement, direction: 'before' | 'after') => {
    const anchor = captureHistoryAnchor(viewport, direction);
    run(direction, () =>
      new Promise<void>(resolve =>
        requestAnimationFrame(() => {
          const current = [...viewport.querySelectorAll<HTMLElement>(historyAnchorSelector)].find(node =>
            (node.dataset.memeloopHistoryAnchor ?? node.dataset.memeloopMessageId) === anchor?.key
          );
          if (current && anchor) viewport.scrollTop += current.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.pixelOffset;
          previousTop.current = viewport.scrollTop;
          resolve();
        })
      ));
  };
  return (
    <Box
      data-testid='tool-history-controls'
      aria-busy={busy}
      sx={{
        maxHeight: history ? 'min(28rem, 60vh)' : undefined,
        overflowY: history ? 'auto' : undefined,
        overflowAnchor: 'none',
        borderTop: 1,
        borderColor: 'divider',
        '& > * + *': { borderTop: 1, borderColor: 'divider' },
      }}
      onWheel={event => {
        if (canScrollInside(event.target, event.currentTarget, event.deltaY)) return;
        if (!history) return;
        const viewport = event.currentTarget;
        if (event.deltaY < 0 && viewport.scrollTop < 80 && history.hasMoreBefore) {
          event.stopPropagation();
          load(viewport, 'before');
        } else if (event.deltaY > 0 && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 80 && history.hasMoreAfter) {
          event.stopPropagation();
          load(viewport, 'after');
        }
      }}
      onScroll={event => {
        const viewport = event.currentTarget;
        const previous = previousTop.current;
        previousTop.current = viewport.scrollTop;
        if (previous === undefined || previous === viewport.scrollTop) return;
        if (viewport.scrollTop < previous && viewport.scrollTop < 80) load(viewport, 'before');
        else if (viewport.scrollTop > previous && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 80) load(viewport, 'after');
      }}
    >
      {history && <Typography variant='caption' component='p' sx={{ p: 1 }}>{labels.toolHistoryWindow}</Typography>}
      {error && <Typography role='alert' color='error'>{labels.toolHistoryFailed}</Typography>}
      {children}
    </Box>
  );
}
