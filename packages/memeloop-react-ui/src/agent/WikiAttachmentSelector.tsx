import AddIcon from '@mui/icons-material/Add';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import LibraryBooksIcon from '@mui/icons-material/LibraryBooks';
import { Autocomplete, Box, createFilterOptions, IconButton, ListItemIcon, ListItemText, Popover, TextField, Tooltip } from '@mui/material';
import type { PopperProps } from '@mui/material/Popper';
import React, { useEffect, useRef, useState } from 'react';

import { normalizeMemeLoopChatError } from '../chat/coreTypes.js';
import { type MemeLoopObserverErrorHandler, notifyMemeLoopObserver } from '../chat/observerErrors.js';
import type { AttachmentPickerControls, WikiTiddlerAttachment } from '../chat/types.js';

export interface WikiAttachmentOption extends WikiTiddlerAttachment {
  id: string;
  workspaceId?: string;
}

const FILE_ATTACHMENT_OPTION_ID = '__file__' as const;

interface FileAttachmentOption {
  id: typeof FILE_ATTACHMENT_OPTION_ID;
  kind: 'file';
  workspaceName: '';
  tiddlerTitle: string;
}

export interface ComposerAction {
  id: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
  run: (draft: string) => void;
}

interface ActionOption {
  id: string;
  kind: 'action';
  action: ComposerAction;
}

type AttachmentOption = WikiAttachmentOption | FileAttachmentOption | ActionOption;

function optionLabel(option: AttachmentOption) {
  return 'action' in option ? option.action.label : option.tiddlerTitle;
}

function optionDescription(option: AttachmentOption) {
  return 'action' in option ? option.action.description : option.workspaceName;
}

const filterAttachmentOptions = createFilterOptions<AttachmentOption>({
  limit: 50,
  stringify: option => [optionLabel(option), optionDescription(option)].join(' '),
});

function isFileAttachmentOption(option: AttachmentOption): option is FileAttachmentOption {
  return 'kind' in option && option.kind === 'file';
}

export interface WikiAttachmentSelectorLabels {
  addAttachment: string;
  addFile: string;
  searchPlaceholder: string;
  noOptions: string;
}

export interface WikiAttachmentSelectorProps extends AttachmentPickerControls {
  actions?: readonly ComposerAction[];
  loadOptions: (signal: AbortSignal) => Promise<readonly WikiAttachmentOption[]>;
  onSelect: (attachment: WikiTiddlerAttachment) => void;
  labels: WikiAttachmentSelectorLabels;
  onError?: (error: Error, operation: 'load-attachment-options' | 'select-attachment') => void;
  onObserverError?: MemeLoopObserverErrorHandler;
}

interface AutocompleteInputCompatibilityProps {
  /** MUI 7 Autocomplete render-input contract. */
  inputProps?: React.ComponentPropsWithRef<'input'>;
  /** MUI 9 Autocomplete render-input contract. */
  slotProps?: {
    htmlInput?: React.ComponentPropsWithRef<'input'>;
  };
}

function InlineOptions({ children, className }: PopperProps) {
  return <div className={className} style={{ position: 'static', width: '100%' }}>{typeof children !== 'function' && children}</div>;
}

export function WikiAttachmentSelector({
  disabled,
  openFilePicker,
  loadOptions,
  onSelect,
  labels,
  actions,
  getDraft,
  onError,
  onObserverError,
}: WikiAttachmentSelectorProps) {
  const [anchorElement, setAnchorElement] = useState<HTMLElement>();
  const [options, setOptions] = useState<readonly WikiAttachmentOption[]>([]);
  const [loading, setLoading] = useState(false);
  const requestReference = useRef<AbortController>(null);

  const open = !!anchorElement;
  const fileAttachmentOption: FileAttachmentOption = {
    id: FILE_ATTACHMENT_OPTION_ID,
    kind: 'file',
    workspaceName: '',
    tiddlerTitle: labels.addFile,
  };
  const attachmentOptions: readonly AttachmentOption[] = [
    ...(disabled ? [] : [fileAttachmentOption]),
    ...(actions?.map((action): ActionOption => ({ kind: 'action', id: `action:${action.id}`, action })) ?? []),
    ...(disabled ? [] : options),
  ];

  useEffect(() => () => requestReference.current?.abort(), []);

  const close = () => {
    requestReference.current?.abort();
    setAnchorElement(undefined);
  };
  const openPicker = (anchor: HTMLElement) => {
    setAnchorElement(anchor);
    if (disabled) return;
    const controller = new AbortController();
    requestReference.current = controller;
    setOptions([]);
    setLoading(true);
    void loadOptions(controller.signal).then(items => {
      if (!controller.signal.aborted) setOptions(items);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        notifyMemeLoopObserver(
          () => onError?.(normalizeMemeLoopChatError(error), 'load-attachment-options'),
          'attachment-selector.onError',
          'load-attachment-options',
          onObserverError,
        );
      }
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
  };

  return (
    <>
      <Tooltip title={labels.addAttachment}>
        <span>
          <IconButton
            size='small'
            disabled={disabled && !actions?.some(action => !action.disabled)}
            data-testid='agent-attach-button'
            aria-label={labels.addAttachment}
            aria-expanded={open}
            onClick={event => {
              if (open) close();
              else openPicker(event.currentTarget);
            }}
          >
            {actions ? <AddIcon /> : <AttachFileIcon data-testid='attach-icon' />}
          </IconButton>
        </span>
      </Tooltip>
      <Popover
        open={open}
        anchorEl={anchorElement}
        onClose={close}
        anchorOrigin={{ horizontal: 'left', vertical: 'top' }}
        transformOrigin={{ horizontal: 'left', vertical: 'bottom' }}
        slotProps={{ paper: { sx: { width: 360 } } }}
      >
        <Autocomplete<AttachmentOption>
          open
          autoFocus
          autoHighlight
          size='small'
          loading={loading}
          options={attachmentOptions}
          sx={{ p: 1.5 }}
          filterOptions={filterAttachmentOptions}
          getOptionKey={option => option.id}
          getOptionLabel={optionLabel}
          getOptionDisabled={option => 'action' in option && option.action.disabled === true}
          isOptionEqualToValue={(option, value) => option.id === value.id}
          noOptionsText={labels.noOptions}
          slots={{ popper: InlineOptions }}
          onClose={(_event, reason) => {
            if (reason === 'escape') close();
          }}
          onChange={(_event, option) => {
            if (!option) return;
            close();
            try {
              if ('action' in option) option.action.run(getDraft?.() ?? '');
              else if (isFileAttachmentOption(option)) openFilePicker();
              else onSelect({ workspaceName: option.workspaceName, tiddlerTitle: option.tiddlerTitle });
            } catch (error) {
              notifyMemeLoopObserver(
                () => onError?.(normalizeMemeLoopChatError(error), 'select-attachment'),
                'attachment-selector.onError',
                'select-attachment',
                onObserverError,
              );
            }
          }}
          renderInput={parameters => {
            const compatibilityParameters = parameters as typeof parameters & AutocompleteInputCompatibilityProps;
            const parameterSlotProps = compatibilityParameters.slotProps;
            return (
              <TextField
                {...parameters}
                placeholder={labels.searchPlaceholder}
                slotProps={{
                  ...parameterSlotProps,
                  htmlInput: {
                    ...compatibilityParameters.inputProps,
                    ...parameterSlotProps?.htmlInput,
                    'data-testid': 'attachment-autocomplete-input',
                  },
                }}
              />
            );
          }}
          renderOption={(properties, option) => {
            const { key, ...rest } = properties;
            const testId = 'action' in option
              ? option.action.id
              : isFileAttachmentOption(option)
              ? 'attachment-option-image-AddImage'
              : `attachment-option-tiddler-${option.tiddlerTitle}`;
            return (
              <Box component='li' key={key} {...rest} data-testid={testId}>
                <ListItemIcon>
                  {'action' in option ? option.action.icon : isFileAttachmentOption(option)
                    ? <AttachFileIcon fontSize='small' />
                    : <LibraryBooksIcon fontSize='small' />}
                </ListItemIcon>
                <ListItemText
                  sx={{ overflowWrap: 'anywhere', '& .MuiListItemText-secondary': { fontSize: '0.75rem', lineHeight: 1.4 } }}
                  primary={optionLabel(option)}
                  secondary={optionDescription(option) || undefined}
                />
              </Box>
            );
          }}
          slotProps={{
            paper: { sx: { boxShadow: 'none', mt: 0.5 } },
            listbox: {
              'data-testid': 'attachment-listbox',
              sx: { maxHeight: 'min(320px, 45vh)' },
            } as React.HTMLAttributes<HTMLUListElement> & { 'data-testid': string },
          }}
        />
      </Popover>
    </>
  );
}
