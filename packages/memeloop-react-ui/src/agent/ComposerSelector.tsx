import { Autocomplete, type AutocompleteProps, Box, createFilterOptions, TextField } from '@mui/material';
import React, { useContext } from 'react';
import { RingLayoutContext } from './SelectorRings/SelectorRings.js';
import { defaultComposerSelectorLabels, SelectorWheel, type WheelOptions } from './SelectorRings/SelectorWheel.js';

export type ComposerSelectorProps<Option> =
  & WheelOptions<Option>
  & { emptyLabel?: string }
  & Pick<
    AutocompleteProps<Option, false, boolean, false>,
    'inputValue' | 'onClose' | 'onInputChange' | 'renderOption' | 'slotProps'
  >;

// MUI anchors the portal to a single narrow column. Let Popper position a wider list.
const compactPopperSx = {
  minWidth: 'min(15rem, 94vw)',
  maxWidth: '94vw',
  '& .MuiAutocomplete-option': { overflowWrap: 'anywhere', whiteSpace: 'normal' },
};

/** The default combobox and the picker share filtering, identity, availability and persistence. */
export function ComposerSelector<Option>(options: ComposerSelectorProps<Option>) {
  const mode = useContext(RingLayoutContext);
  const { testId, inputTestId, icon, label, labels: overrides, emptyLabel = label, error, onChoose, describeOption, ...props } = options;
  const { getOptionKey, getOptionLabel, value } = props;
  if (mode === 'summary') {
    return (
      <Box
        component='span'
        title={props.title ?? (value == null ? emptyLabel : `${label}: ${(describeOption ?? getOptionLabel)(value)}`)}
        data-testid={`${testId}-value`}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          minWidth: 0,
          maxWidth: 208,
          px: 1.25,
          fontSize: '0.8125rem',
          color: error ? 'error.main' : value == null ? 'text.secondary' : 'text.primary',
          '& .MuiSvgIcon-root': { color: error ? 'error.main' : 'text.secondary', fontSize: 17 },
          '@container memeloop-chat (max-width: 530px)': { px: 0.5, '& .MuiSvgIcon-root': { display: 'none' } },
        }}
      >
        {icon}
        <Box component='span' sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {value == null ? emptyLabel : getOptionLabel(value)}
        </Box>
      </Box>
    );
  }
  const labels = { ...defaultComposerSelectorLabels, ...overrides };
  const filter = props.filterOptions ?? createFilterOptions<Option>();
  const popper = props.slotProps?.popper;
  const field = (
    <Autocomplete<Option, false, boolean>
      {...props}
      slotProps={mode?.layout.compact
        ? {
          ...props.slotProps,
          popper: state => {
            const slot = typeof popper === 'function' ? popper(state) : popper;
            return { ...slot, sx: [compactPopperSx, slot?.sx ?? []].flat() };
          },
        }
        : props.slotProps}
      onOpen={mode ? undefined : props.onOpen}
      filterOptions={mode ? (items, state) => filter(items, state).slice(0, 80) : filter}
      size='small'
      autoHighlight
      openOnFocus={!!mode}
      isOptionEqualToValue={(a, b) => getOptionKey(a) === getOptionKey(b)}
      onChange={(_event, option) => {
        onChoose(option);
      }}
      noOptionsText={labels.noOptions}
      loadingText={labels.loading}
      openText={labels.open}
      closeText={labels.close}
      clearText={labels.clear}
      data-testid={testId}
      sx={mode
        ? {
          width: '100%',
          '& input': { textOverflow: 'ellipsis', fontSize: '0.8125rem' },
          ...(mode.layout.pitch < 128 && {
            '&& .MuiAutocomplete-inputRoot.MuiOutlinedInput-root': { paddingInline: '3px' },
            '& .MuiAutocomplete-inputRoot .MuiAutocomplete-input': { minWidth: 0, fontSize: '0.75rem' },
            '& .MuiInputLabel-root': { fontSize: '0.75rem', maxWidth: 'calc(133% - 20px)' },
            '& .MuiAutocomplete-endAdornment': { display: 'none' },
          }),
        }
        : { width: 160 }}
      renderInput={parameters => <TextField {...parameters} error={error} label={value == null ? emptyLabel : label} data-testid={inputTestId} />}
    />
  );
  return mode ? <SelectorWheel {...options} {...mode}>{field}</SelectorWheel> : field;
}
