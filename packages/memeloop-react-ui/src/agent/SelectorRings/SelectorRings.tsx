import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import { Box, ButtonBase, IconButton, Popover } from '@mui/material';
import React, { Children, createContext, type ReactNode, useEffect, useId, useState } from 'react';
import { DataStream } from './DataStream.js';
import { compactPickerWidth, type PickerGeometry, pickerGeometry } from './geometry.js';

export const RingLayoutContext = createContext<'summary' | { layout: PickerGeometry; column: number } | null>(null);

export interface SelectorRingsLabels {
  selectorRings: string;
  close: string;
}

export interface SelectorRingsProps {
  children: ReactNode;
  disabled?: boolean;
  labels?: Partial<SelectorRingsLabels>;
}

function PickerPanel({ stages, onClose, closeLabel }: { stages: ReactNode[]; onClose: () => void; closeLabel: string }) {
  const measure = () => pickerGeometry(stages.length, window.innerWidth, window.innerHeight);
  const [layout, setLayout] = useState(measure);
  useEffect(() => {
    const resize = () => {
      setLayout(pickerGeometry(stages.length, window.innerWidth, window.innerHeight));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
    };
  }, [stages.length]);
  return (
    <Box
      data-testid='agent-selector-rings'
      sx={theme => ({
        position: 'relative',
        width: layout.width,
        pt: '56px',
        '--ring-color': theme.palette.mode === 'dark' ? '#e9edf2' : '#333940',
        '--ring-surface': theme.palette.background.paper,
      })}
    >
      <IconButton
        size='small'
        data-testid='agent-selector-done'
        aria-label={closeLabel}
        sx={{
          position: 'absolute',
          ...(layout.compact ? { right: '2px', top: 6, width: 44, height: 44 } : { right: 1, top: 13 }),
        }}
        onClick={onClose}
      >
        <CloseRoundedIcon fontSize='small' />
      </IconButton>
      <Box sx={{ position: 'relative', height: layout.height, borderTop: 1, borderColor: 'divider' }}>
        <DataStream layout={layout} />
        {stages.map((stage, index) => (
          <RingLayoutContext.Provider key={React.isValidElement(stage) ? stage.key : index} value={{ layout, column: index }}>
            {stage}
          </RingLayoutContext.Provider>
        ))}
      </Box>
    </Box>
  );
}

export function SelectorRings({ children, disabled, labels }: SelectorRingsProps) {
  const stages = Children.toArray(children);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  const close = () => {
    setAnchor(null);
  };
  if (!stages.length) return null;
  return (
    <>
      <ButtonBase
        data-testid='agent-selector-trigger'
        disableRipple
        disabled={disabled}
        aria-haspopup='dialog'
        aria-expanded={!!anchor}
        aria-controls={anchor ? id : undefined}
        onClick={event => {
          setAnchor(event.currentTarget);
        }}
        sx={{
          border: 1,
          borderColor: anchor ? 'primary.main' : 'divider',
          borderRadius: 2,
          height: 36,
          minWidth: 0,
          maxWidth: '100%',
          boxSizing: 'border-box',
          flex: '0 1 auto',
          ml: 'auto',
          px: 0.5,
          '&:hover': { backgroundColor: 'action.hover' },
          '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' },
          '&.Mui-disabled': { opacity: 0.6 },
          '& > span + span': { borderLeft: 1, borderColor: 'divider' },
          [`@media (max-width: ${compactPickerWidth}px)`]: {
            height: 44,
            // Keep the leading (model) label readable without letting long IDs crowd out the other stages.
            '& > span:first-of-type:not(:only-of-type)': { flexShrink: 0, maxWidth: '42%' },
          },
        }}
      >
        <RingLayoutContext.Provider value='summary'>{stages}</RingLayoutContext.Provider>
        <ExpandLessRoundedIcon fontSize='small' color='action' sx={{ transform: anchor ? 'rotate(180deg)' : undefined }} />
      </ButtonBase>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        slotProps={{
          paper: {
            id,
            role: 'dialog',
            'aria-label': labels?.selectorRings ?? 'Selector rings',
            sx: {
              borderRadius: 3,
              backgroundImage: 'none',
              mt: '-8px',
              maxHeight: 'calc(100vh - 48px)',
              overflowY: 'hidden',
              '@media (max-height: 320px)': { overflowY: 'auto' },
            },
          },
        }}
      >
        <PickerPanel stages={stages} onClose={close} closeLabel={labels?.close ?? 'Close'} />
      </Popover>
    </>
  );
}
