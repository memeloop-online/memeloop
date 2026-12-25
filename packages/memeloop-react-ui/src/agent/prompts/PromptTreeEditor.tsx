import { defaultPromptTreeEditorLabels, promptEditorSource, type PromptTreeEditorProps } from '../promptTreeEditing.js';
import { PromptConfigForm } from './PromptConfigForm.js';

const roles = ['system', 'user', 'assistant', 'tool'] as const;

/** Controlled Persona editor for hosts without their own prompt schema. */
export function PromptTreeEditor(props: PromptTreeEditorProps) {
  const { prompts, onChange, disabled, slot } = props;
  const labels = { ...defaultPromptTreeEditorLabels, ...props.labels };
  return (
    <PromptConfigForm
      key={slot}
      {...promptEditorSource(props)}
      disabled={disabled}
      formData={{ prompts, plugins: [] }}
      onChange={data => {
        onChange(data.prompts);
      }}
      promptEditorLabels={{ tree: labels, noneOption: labels.inline }}
      schema={{
        type: 'object',
        properties: {
          prompts: {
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
          },
        },
      }}
      uiSchema={{ prompts: { items: { text: { 'ui:widget': 'textarea' }, role: { 'ui:enumNames': roles.map(labels.role) } } } }}
    />
  );
}
