/**
 * PromptConfigForm — reusable RJSF-based prompt configuration form.
 *
 * Wraps @memeloop/react-ui/web Form with shared templates, widgets,
 * and default UI schema.
 *
 * No direct Desktop-store dependency; receives all data via props.
 */

import { Box, CircularProgress, Paper, Typography } from '@mui/material';
import type { IChangeEvent } from '@rjsf/core';
import type { ObjectFieldTemplateProps, RJSFSchema, RJSFValidationError, TemplatesType, UiSchema } from '@rjsf/utils';
import validator from '@rjsf/validator-ajv8';
import type { PersonaContributions, PromptNode } from 'memeloop';
import React, { useCallback, useMemo, useState } from 'react';
import { ArrayItemProvider, buildUiSchema, Form, type PromptEditorLabels, promptEditorTemplates, promptEditorWidgets, resolvePromptEditorLabels } from '../../web/index.js';
import { promptTree, withPromptTree } from '../promptTreeEditing.js';

// ─── Types ─────────────────────────────────────────────────────────

export interface PromptConfigFormProps {
  /** JSON Schema for form validation and generation */
  schema?: RJSFSchema;
  /** UI schema for layout customization */
  uiSchema?: Record<string, unknown>;
  /** Initial form data */
  formData?: PersonaContributions;
  /** Change handler for form data */
  onChange?: (formData: PersonaContributions) => void;
  /** Error handler for form validation errors */
  onError?: (errors: RJSFValidationError[]) => void;
  /** Whether the form is disabled */
  disabled?: boolean;
  /** Whether to show loading indicator */
  loading?: boolean;
  /** Field path requested by the host for tab switching / scrolling. */
  formFieldsToScrollTo?: string[];
  /** Called after the exact ID-backed array item is visible and focused. */
  onFieldReveal?: (fieldPath: string[]) => void;
  /** Custom error display component */
  renderError?: React.ComponentType<{ errors: RJSFValidationError[] }>;
  /** Custom no-schema message */
  noSchemaMessage?: string;
  /** Custom no-schema description */
  noSchemaDescription?: string;
  validationErrorMessage?: string;
  formatValidationError?: (error: RJSFValidationError) => string;
  /** Labels forwarded to the shared RJSF widgets and templates. */
  promptEditorLabels?: Partial<PromptEditorLabels>;
}

interface PromptConfigFormContext extends Record<string, unknown> {
  rootFormData?: PersonaContributions;
  onFormDataChange?: (formData: PersonaContributions) => void;
  formFieldsToScrollTo?: string[];
  onFieldReveal?: (fieldPath: string[]) => void;
  promptEditorLabels: PromptEditorLabels;
}

function nestedUi(value: unknown, fallback: UiSchema): UiSchema {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as UiSchema : fallback;
}

/** Hosts can supply a shallow child schema. Reuse its fields and widgets for
 * each populated level, plus an empty child list for the next insertion. */
function promptFields(schema: RJSFSchema, ui: UiSchema, nodes: PromptNode[]): { schema: RJSFSchema; ui: UiSchema } {
  const item = schema.items;
  if (!item || typeof item !== 'object' || Array.isArray(item) || !item.properties || typeof ui.items === 'function') return { schema, ui };
  const properties = { ...item.properties };
  const itemUi: UiSchema = {
    ...ui.items,
    id: { 'ui:widget': 'PromptIdWidget', ...ui.items?.id, 'ui:readonly': true },
    enabled: { 'ui:widget': 'hidden' },
  };
  if (properties.enabled && typeof properties.enabled === 'object') {
    properties.enabled = { ...properties.enabled };
    delete properties.enabled.default;
  }
  if (nodes.length) {
    const children = properties.children;
    const child = promptFields(
      children && typeof children === 'object' ? children : { type: 'array', items: item },
      nestedUi(itemUi.children, ui),
      nodes.flatMap(node => node.children ?? []),
    );
    properties.children = child.schema;
    itemUi.children = child.ui;
  }
  return {
    schema: { ...schema, items: { ...item, properties } },
    ui: { ...ui, 'ui:options': { ...ui['ui:options'], orderable: false, removable: false, copyable: false }, items: itemUi },
  };
}

// ─── Inline error display ──────────────────────────────────────────

function DefaultErrorDisplay({ errors, message, format }: { errors: RJSFValidationError[]; message: string; format?: (error: RJSFValidationError) => string }) {
  if (errors.length === 0) return null;
  return (
    <Box sx={{ mt: 1 }}>
      {errors.map((error, index) => (
        <Typography key={index} variant='caption' color='error'>
          {format?.(error) ?? message}
        </Typography>
      ))}
    </Box>
  );
}

// ─── Component ─────────────────────────────────────────────────────

export const PromptConfigForm: React.FC<PromptConfigFormProps> = ({
  schema,
  uiSchema: uiSchemaOverride,
  formData,
  onChange,
  onError,
  disabled = false,
  loading = false,
  formFieldsToScrollTo,
  onFieldReveal,
  renderError: ErrorDisplay,
  noSchemaMessage = 'Schema not provided',
  noSchemaDescription = 'The workflow does not provide a configuration schema.',
  validationErrorMessage = 'A configuration value is invalid.',
  formatValidationError,
  promptEditorLabels,
}) => {
  const [validationErrors, setValidationErrors] = useState<RJSFValidationError[]>([]);

  const [resolvedSchema, resolvedUiSchema] = useMemo(() => {
    if (!schema) return [] as const;
    const base = buildUiSchema(schema, uiSchemaOverride);
    const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => ['prompts', 'settings', 'promptTrees'].includes(key)));
    if (properties.prompts && typeof properties.prompts === 'object') {
      const fields = promptFields(properties.prompts, nestedUi(base.prompts, {}), promptTree(formData));
      properties.prompts = fields.schema;
      base.prompts = fields.ui;
    }
    const named = properties.promptTrees;
    if (named && typeof named === 'object' && named.properties) {
      const trees = { ...named.properties };
      const treeUi = { ...nestedUi(base.promptTrees, {}) };
      for (const [slot, fields] of Object.entries(trees)) {
        if (!fields || typeof fields !== 'object') continue;
        const resolved = promptFields(fields, nestedUi(treeUi[slot], {}), promptTree(formData, slot));
        trees[slot] = resolved.schema;
        treeUi[slot] = resolved.ui;
      }
      properties.promptTrees = { ...named, properties: trees };
      base.promptTrees = treeUi;
    }
    return [{ ...schema, properties }, {
      ...base,
      'ui:options': {
        ...((base as Record<string, unknown>)['ui:options'] as Record<string, unknown>),
        label: true,
      },
    } as UiSchema] as const;
  }, [schema, uiSchemaOverride, formData]);

  const templates = useMemo(() => {
    const sharedTemplates: Partial<TemplatesType> = promptEditorTemplates;
    const rootObjectFieldTemplate = (props: ObjectFieldTemplateProps) => {
      const SharedObjectFieldTemplate = sharedTemplates.ObjectFieldTemplate;
      return SharedObjectFieldTemplate
        ? <SharedObjectFieldTemplate {...props} />
        : props.properties[0]?.content ?? <div />;
    };

    const resolvedTemplates: Partial<TemplatesType> = {
      ...sharedTemplates,
      ObjectFieldTemplate: rootObjectFieldTemplate,
    };
    return resolvedTemplates;
  }, []);

  const handleError = useCallback(
    (errors: RJSFValidationError[]) => {
      setValidationErrors(errors);
      onError?.(errors);
    },
    [onError],
  );

  const handleChange = useCallback(
    ({ formData: data }: IChangeEvent<PersonaContributions>, id?: string) => {
      // RJSF also emits schema defaults on mount, without a changed field.
      // Only the edited branch may turn inheritance into an explicit value.
      if (!id || !data || !onChange || disabled) return;
      const [, section, slot] = id.split('/');
      if (section === 'prompts' && data.prompts) onChange(withPromptTree(formData, undefined, data.prompts));
      if (section === 'promptTrees' && slot && data.promptTrees?.[slot]) onChange(withPromptTree(formData, slot, data.promptTrees[slot]));
      if (section === 'settings' && slot !== undefined) {
        const key = id.slice('root/settings/'.length);
        const settings = { ...formData?.settings };
        const field = schema?.properties?.settings;
        const setting = field && typeof field === 'object' ? field.properties?.[key] : undefined;
        const value = data.settings?.[key];
        if (value !== undefined) settings[key] = value;
        else if (setting && typeof setting === 'object' && setting.type === 'string') settings[key] = '';
        else delete settings[key];
        onChange({ ...formData, settings });
      }
    },
    [disabled, formData, onChange, schema],
  );

  const resolvedPromptEditorLabels = useMemo(() => resolvePromptEditorLabels(promptEditorLabels), [promptEditorLabels]);
  const formContext = useMemo<PromptConfigFormContext>(
    () => ({ rootFormData: formData, onFormDataChange: onChange, formFieldsToScrollTo, onFieldReveal, promptEditorLabels: resolvedPromptEditorLabels }),
    [formData, onChange, formFieldsToScrollTo, onFieldReveal, resolvedPromptEditorLabels],
  );

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', p: 4 }}>
        <CircularProgress size={40} />
      </Box>
    );
  }

  if (!resolvedSchema || Object.keys(resolvedSchema).length === 0) {
    return (
      <Box sx={{ width: '100%' }}>
        <Paper
          elevation={0}
          sx={{
            p: 2,
            mb: 2,
            bgcolor: 'background.paper',
            borderRadius: 1,
            border: '1px solid',
            borderColor: 'error.main',
          }}
        >
          <Typography variant='h6' color='error' gutterBottom>
            {noSchemaMessage}
          </Typography>
          <Typography variant='body2' color='text.secondary'>
            {noSchemaDescription}
          </Typography>
        </Paper>
      </Box>
    );
  }

  return (
    <ArrayItemProvider isInArrayItem={false} arrayItemCollapsible={false} itemData={undefined} itemIndex={0} arrayFieldPath={''} arrayFieldPathSegments={undefined}>
      <Box data-testid='prompt-config-form'>
        <Form
          idSeparator='/'
          experimental_defaultFormStateBehavior={{ arrayMinItems: { populate: 'never' }, emptyObjectFields: 'skipDefaults' }}
          schema={resolvedSchema}
          uiSchema={resolvedUiSchema}
          formData={formData}
          formContext={formContext}
          validator={validator}
          onChange={handleChange}
          onError={handleError}
          disabled={disabled}
          templates={templates}
          widgets={promptEditorWidgets}
          showErrorList={false}
          liveValidate='onChange'
          noHtml5Validate
        >
          <div />
        </Form>
        {ErrorDisplay
          ? <ErrorDisplay errors={validationErrors} />
          : <DefaultErrorDisplay errors={validationErrors} message={validationErrorMessage} format={formatValidationError} />}
      </Box>
    </ArrayItemProvider>
  );
};
