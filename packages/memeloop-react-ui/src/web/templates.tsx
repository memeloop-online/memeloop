import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlineOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PlaylistAddIcon from '@mui/icons-material/PlaylistAdd';
import { Box, Button, Card, CardContent, IconButton, Switch, Tab, Tabs, Typography } from '@mui/material';
import type { ArrayFieldTemplateProps, FieldTemplateProps, ObjectFieldTemplateProps, TemplatesType } from '@rjsf/utils';
import type { PersonaContributions } from 'memeloop';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import { usePromptBranch } from '../agent/promptTreeEditing.js';
import { HelpTooltip } from './HelpTooltip.js';
import { type PromptEditorLabels, resolvePromptEditorLabels } from './labels.js';

type PromptEditorFormContext = {
  rootFormData?: PersonaContributions;
  onFormDataChange?: (data: PersonaContributions) => void;
  formFieldsToScrollTo?: string[];
  onFieldReveal?: (fieldPath: string[]) => void;
  promptEditorLabels?: Partial<PromptEditorLabels>;
};

const FieldTemplate: NonNullable<TemplatesType['FieldTemplate']> = (props: FieldTemplateProps) => {
  const {
    id,
    children,
    errors,
    help,
    schema,
    hidden,
    required,
    displayLabel,
    label,
  } = props;

  if (hidden) {
    return <div style={{ display: 'none' }}>{children}</div>;
  }

  return (
    <Box sx={{ mb: 1.5 }}>
      {displayLabel && label && (
        <Box component='label' htmlFor={id} sx={{ display: 'block', mb: 0.5 }}>
          <Typography component='span' sx={{ fontSize: '0.875rem', fontWeight: 600 }}>
            {label}
            {required ? ' *' : ''}
            {typeof schema.description === 'string' && schema.description ? <HelpTooltip title={schema.description} /> : null}
          </Typography>
        </Box>
      )}
      {children}
      {errors}
      {help}
    </Box>
  );
};

const ObjectFieldTemplate: NonNullable<TemplatesType['ObjectFieldTemplate']> = (props: ObjectFieldTemplateProps) => {
  const compactFieldsValue = (props.uiSchema as Record<string, unknown> | undefined)?.['ui:compactFields'];
  const compactFields = Array.isArray(compactFieldsValue) ? compactFieldsValue.filter((item): item is string => typeof item === 'string') : [];
  const useCompactLayout = compactFields.length > 0;

  const compactProperties = props.properties.filter((property) => compactFields.includes(property.name));
  const normalProperties = props.properties.filter((property) => !compactFields.includes(property.name));

  return (
    <Card variant='outlined' sx={{ mb: 1 }}>
      <CardContent sx={{ pb: '16px !important' }}>
        {props.schema.title
          ? (
            <Box sx={{ mb: 2 }}>
              <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
                {props.schema.title}
                {props.schema.description ? <HelpTooltip title={props.schema.description} /> : null}
              </Typography>
            </Box>
          )
          : null}
        {useCompactLayout
          ? (
            <>
              <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', mb: compactProperties.length > 0 ? 1 : 0 }}>
                {compactProperties.map((property) => <Box key={property.name}>{property.content}</Box>)}
              </Box>
              {normalProperties.map((property) => (
                <Box key={property.name} sx={{ mb: 0.5 }}>
                  {property.content}
                </Box>
              ))}
            </>
          )
          : (
            props.properties.map((property) => (
              <Box key={property.name} sx={{ mb: 0.5 }}>
                {property.content}
              </Box>
            ))
          )}
      </CardContent>
    </Card>
  );
};

const RootObjectFieldTemplate: NonNullable<TemplatesType['ObjectFieldTemplate']> = (props: ObjectFieldTemplateProps) => {
  const [activeTab, setActiveTab] = useState(0);
  const formContext = props.registry.formContext as PromptEditorFormContext | undefined;
  const formFieldsToScrollTo = formContext?.formFieldsToScrollTo ?? [];
  const labels = resolvePromptEditorLabels(formContext?.promptEditorLabels);

  useEffect(() => {
    if (formFieldsToScrollTo.length === 0) return;
    const targetTab = formFieldsToScrollTo[0];
    const tabIndex = props.properties.findIndex((property) => property.name === targetTab);
    if (tabIndex >= 0) {
      setActiveTab(tabIndex);
    }
  }, [formFieldsToScrollTo, props.properties]);

  return (
    <Box sx={{ width: '100%' }}>
      <Box sx={{ borderBottom: 1, borderColor: 'divider', mb: 2 }}>
        <Tabs
          value={activeTab}
          onChange={(_event: object, newValue: number) => {
            setActiveTab(newValue);
          }}
          variant='scrollable'
          scrollButtons='auto'
          aria-label={labels.configurationSections}
        >
          {props.properties.map((property, index) => {
            const fieldSchema = props.schema.properties?.[property.name];
            const title = typeof fieldSchema === 'object' && fieldSchema && 'title' in fieldSchema && typeof fieldSchema.title === 'string'
              ? fieldSchema.title
              : property.name;
            return <Tab key={property.name} label={title} id={`config-tab-${index}`} aria-controls={`config-tabpanel-${index}`} sx={{ textTransform: 'none', minWidth: 120 }} />;
          })}
        </Tabs>
      </Box>
      {props.properties.map((property, index) => (
        <Box
          key={property.name}
          role='tabpanel'
          hidden={activeTab !== index}
          id={`config-tabpanel-${index}`}
          aria-labelledby={`config-tab-${index}`}
          sx={{ width: '100%' }}
        >
          {activeTab === index ? property.content : null}
        </Box>
      ))}
    </Box>
  );
};

type PromptBranch = ReturnType<typeof usePromptBranch>;

function PromptArray({ props, slot, context }: { props: ArrayFieldTemplateProps; slot?: string; context: PromptEditorFormContext }) {
  const branch = usePromptBranch({
    contributions: context.rootFormData,
    slot,
    labels: context.promptEditorLabels?.tree,
    disabled: props.disabled || props.readonly || !context.onFormDataChange,
    formFieldsToScrollTo: context.formFieldsToScrollTo,
    onChange: data => context.onFormDataChange?.(data),
  }, props.fieldPathId.path.filter((part): part is number => typeof part === 'number'));
  if (!branch.canInsert && !branch.nodes.length) return null;
  return <ArrayCards {...props} readonly={props.readonly || !context.onFormDataChange} branch={branch} />;
}

function PromptActions({ branch, index, disabled }: { branch: PromptBranch; index: number; disabled?: boolean }) {
  const { nodes, labels, edit } = branch;
  const enabled = nodes[index].enabled !== false;
  const actions = [
    ['moveUp', ArrowUpwardIcon, index === 0],
    ['moveDown', ArrowDownwardIcon, index === nodes.length - 1],
    ['insertAfter', PlaylistAddIcon, false],
    ['remove', DeleteOutlineIcon, false],
  ] as const;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
      <Switch
        size='small'
        disabled={disabled}
        checked={enabled}
        slotProps={{ input: { 'aria-label': enabled ? labels.disable : labels.enable } }}
        onChange={() => {
          edit({ type: 'toggle', index });
        }}
      />
      {actions.map(([action, Icon, unavailable]) => (
        <IconButton
          key={action}
          size='small'
          title={labels[action]}
          aria-label={labels[action]}
          disabled={disabled || unavailable}
          onClick={() => {
            edit(action === 'insertAfter' ? { type: 'insert', index: index + 1 } : { type: action, index });
          }}
        >
          <Icon fontSize='small' />
        </IconButton>
      ))}
    </Box>
  );
}

const ArrayFieldTemplate: NonNullable<TemplatesType['ArrayFieldTemplate']> = (props: ArrayFieldTemplateProps) => {
  const context = props.registry.formContext as PromptEditorFormContext | undefined;
  const path = props.fieldPathId.path;
  const slot = path[0] === 'promptTrees' && typeof path[1] === 'string' ? path[1] : undefined;
  const tail = path.slice(slot === undefined ? 1 : 2);
  if (
    context && (path[0] === 'prompts' || slot !== undefined) && tail.length % 2 === 0 &&
    tail.every((part, index) => index % 2 === 0 ? typeof part === 'number' : part === 'children')
  ) {
    return <PromptArray props={props} slot={slot} context={context} />;
  }
  return <ArrayCards {...props} />;
};

function ArrayCards(props: ArrayFieldTemplateProps & { branch?: PromptBranch }) {
  const { branch } = props;
  const description = typeof props.schema.description === 'string' ? props.schema.description : '';
  const [expandedItems, setExpandedItems] = useState<Record<number, boolean>>({});
  const itemElementsReference = useRef(new Map<number, HTMLDivElement>());
  const handledSelectionReference = useRef<string | undefined>(undefined);
  const formContext = props.registry.formContext as PromptEditorFormContext | undefined;
  const labels = resolvePromptEditorLabels(formContext?.promptEditorLabels);
  const selectedPath = formContext?.formFieldsToScrollTo ?? [];
  const selectedPathKey = selectedPath.join('\u0000');
  const arrayDepth = props.fieldPathId.path.filter(segment => typeof segment === 'number').length;
  const selectedId = props.fieldPathId.path[0] === selectedPath[0]
    ? selectedPath[arrayDepth + 1]
    : undefined;
  const isDeepestSelection = branch ? branch.target : selectedId !== undefined && arrayDepth + 2 === selectedPath.length;
  const selectedIndex = useMemo(() => {
    if (branch) return branch.selected ?? -1;
    if (selectedId === undefined || !Array.isArray(props.formData)) return -1;
    return props.formData.findIndex(item =>
      item !== null && typeof item === 'object' && !Array.isArray(item) &&
      (item as { id?: unknown }).id === selectedId
    );
  }, [branch, props.formData, selectedId]);
  const isExpanded = (index: number) => branch ? branch.expanded.has(branch.nodes[index]?.id) : expandedItems[index] ?? false;
  const selectedExpanded = selectedIndex >= 0 && isExpanded(selectedIndex);

  useEffect(() => {
    if (selectedPath.length === 0) {
      handledSelectionReference.current = undefined;
      return;
    }
    if (branch || selectedIndex < 0) return;
    setExpandedItems(previous =>
      previous[selectedIndex]
        ? previous
        : { ...previous, [selectedIndex]: true }
    );
  }, [branch, selectedIndex, selectedPath.length]);

  useEffect(() => {
    if (
      !isDeepestSelection || !selectedExpanded ||
      handledSelectionReference.current === selectedPathKey
    ) return;
    const item = itemElementsReference.current.get(selectedIndex);
    if (!item) return;
    handledSelectionReference.current = selectedPathKey;
    item.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const field = item.querySelector<HTMLElement>('textarea, input:not([type="hidden"]):not([type="checkbox"]), select') ??
      item.querySelector<HTMLElement>('button');
    (field ?? item).focus();
    formContext?.onFieldReveal?.(selectedPath);
  }, [selectedExpanded, formContext, isDeepestSelection, selectedIndex, selectedPath, selectedPathKey]);

  const toggleExpanded = (index: number) => {
    setExpandedItems((previous) => ({
      ...previous,
      [index]: !previous[index],
    }));
  };

  return (
    <Box sx={{ mb: 2 }}>
      {props.title
        ? (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
            <Typography sx={{ fontSize: '0.95rem', fontWeight: 700 }}>{props.title}</Typography>
            {description ? <HelpTooltip title={description} /> : null}
          </Box>
        )
        : null}
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {props.items.map((item, index) => {
          const expanded = isExpanded(index);
          const node = branch?.nodes[index];
          return (
            <Card
              key={node?.id ?? item.key ?? index}
              ref={(element: HTMLDivElement | null) => {
                if (element) itemElementsReference.current.set(index, element);
                else itemElementsReference.current.delete(index);
              }}
              variant='outlined'
              tabIndex={selectedIndex === index ? -1 : undefined}
              data-testid={`prompt-array-item-${index}`}
              sx={selectedIndex === index ? { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 1 } : undefined}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', px: 1, py: 1 }}>
                <Typography noWrap sx={{ flex: '1 1 8em', fontSize: '0.875rem', fontWeight: 600, color: node?.enabled === false ? 'text.disabled' : 'text.primary' }}>
                  {node?.caption || labels.arrayItem(props.title, index)}
                </Typography>
                {branch && node && <PromptActions branch={branch} index={index} disabled={props.disabled || props.readonly} />}
                <IconButton
                  size='small'
                  title={expanded ? labels.collapseArrayItem : labels.expandArrayItem}
                  aria-label={expanded ? labels.collapseArrayItem : labels.expandArrayItem}
                  aria-expanded={expanded}
                  data-testid={`prompt-array-item-toggle-${index}`}
                  onClick={() => {
                    if (branch && node) branch.toggle(node.id);
                    else toggleExpanded(index);
                  }}
                >
                  <ExpandMoreIcon sx={{ transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.15s ease-in-out' }} />
                </IconButton>
              </Box>
              {expanded && <Box sx={{ px: 1, pb: 1 }}>{item}</Box>}
            </Card>
          );
        })}
      </Box>
      {branch && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
          <Button
            size='small'
            disabled={props.disabled || props.readonly}
            onClick={() => {
              branch.edit({ type: 'insert', index: branch.nodes.length });
            }}
          >
            {branch.labels.addPrompt}
          </Button>
          <Button
            size='small'
            disabled={props.disabled || props.readonly || !branch.canNest}
            onClick={() => {
              branch.edit({ type: 'insert', index: branch.nodes.length, group: true });
            }}
          >
            {branch.labels.addGroup}
          </Button>
        </Box>
      )}
    </Box>
  );
}

export const templates: Partial<TemplatesType> = {
  FieldTemplate,
  ObjectFieldTemplate: (props: ObjectFieldTemplateProps): React.JSX.Element => {
    const isRootLevel = props.fieldPathId.$id === 'root';
    return isRootLevel ? <RootObjectFieldTemplate {...props} /> : <ObjectFieldTemplate {...props} />;
  },
  ArrayFieldTemplate,
};
