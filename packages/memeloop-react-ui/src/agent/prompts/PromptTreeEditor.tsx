import type { RJSFSchema } from '@rjsf/utils';
import { defaultPromptTreeEditorLabels, type PromptTreeEditorProps } from '../promptTreeEditing.js';
import { PromptConfigForm } from './PromptConfigForm.js';

const roles = ['system', 'user', 'assistant', 'tool'] as const;

/** Controlled Persona editor for hosts without their own prompt schema. */
export function PromptTreeEditor(props: PromptTreeEditorProps) {
  const { contributions, onChange, disabled, slot, formFieldsToScrollTo, onFieldReveal } = props;
  const labels = { ...defaultPromptTreeEditorLabels, ...props.labels };
  const tree: RJSFSchema = {
    type: 'array',
    title: labels.prompts,
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', title: 'ID' },
        caption: { type: 'string', title: labels.caption },
        role: { type: 'string', title: labels.roleTitle, enum: [...roles] },
        enabled: { type: 'boolean' },
        text: { type: 'string', title: labels.text },
      },
    },
  };
  const treeUi = { items: { text: { 'ui:widget': 'textarea' }, role: { 'ui:enumNames': roles.map(labels.role) } } };
  return (
    <PromptConfigForm
      key={slot}
      formFieldsToScrollTo={formFieldsToScrollTo}
      onFieldReveal={onFieldReveal}
      disabled={disabled}
      formData={contributions}
      onChange={onChange}
      promptEditorLabels={{ tree: labels, noneOption: labels.inline }}
      schema={{
        type: 'object',
        properties: slot === undefined ? { prompts: tree } : { promptTrees: { type: 'object', title: labels.prompts, properties: { [slot]: tree } } },
      }}
      uiSchema={slot === undefined ? { prompts: treeUi } : { promptTrees: { [slot]: treeUi } }}
    />
  );
}
