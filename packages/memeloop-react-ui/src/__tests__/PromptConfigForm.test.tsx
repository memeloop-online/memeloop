import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { RJSFSchema } from '@rjsf/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PromptConfigForm } from '../agent/prompts/PromptConfigForm';

const schema: RJSFSchema = {
  type: 'object',
  properties: {
    prompts: {
      type: 'array',
      title: 'Prompts',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', title: 'ID' },
          text: { type: 'string', title: 'Text' },
          children: {
            type: 'array',
            title: 'Children',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', title: 'ID' },
                text: { type: 'string', title: 'Text' },
              },
            },
          },
        },
      },
    },
  },
};

describe('PromptConfigForm array controls', () => {
  it('edits one setting without populating inherited trees, defaults or host fields', () => {
    const onChange = vi.fn();
    const data = { settings: { show: false, count: 0, title: 'Draft' }, promptTrees: { rules: [] } };
    render(
      <PromptConfigForm
        schema={{
          type: 'object',
          properties: {
            settings: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                show: { type: 'boolean' },
                count: { type: 'number' },
                inherited: { type: 'string', default: 'From the workflow' },
              },
            },
            prompts: schema.properties!.prompts,
            toolPolicy: { type: 'object', title: 'Host policy' },
          },
        }}
        formData={data}
        onChange={onChange}
      />,
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByText('Host policy')).not.toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0][0]).toStrictEqual({ settings: { title: '', count: 0, show: false }, promptTrees: { rules: [] } });
  });

  it('forwards prompt-editor labels to array templates', () => {
    render(
      <PromptConfigForm
        schema={schema}
        formData={{ prompts: [{ id: 'system', text: 'System prompt' }] }}
        promptEditorLabels={{
          arrayItem: (_title, index) => `項目 ${index + 1}`,
          expandArrayItem: '展開',
          collapseArrayItem: '折りたたむ',
        }}
      />,
    );

    const toggle = screen.getByTestId('prompt-array-item-toggle-0');
    expect(toggle).toHaveAttribute('title', '展開');
    expect(screen.getByText('項目 1')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('title', '折りたたむ');
  });

  it('exposes a stable toggle target and expansion state', () => {
    render(
      <PromptConfigForm
        schema={schema}
        formData={{ prompts: [{ id: 'system', text: 'System prompt' }] }}
      />,
    );

    const toggle = screen.getByTestId('prompt-array-item-toggle-0');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByDisplayValue('System prompt')).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByDisplayValue('System prompt')).toBeInTheDocument();
  });

  it('reveals and focuses an ID-selected top-level item without host DOM polling', async () => {
    const onFieldReveal = vi.fn();
    render(
      <PromptConfigForm
        schema={schema}
        formData={{ prompts: [{ id: 'system', text: 'System prompt' }] }}
        formFieldsToScrollTo={['prompts', 'system']}
        onFieldReveal={onFieldReveal}
      />,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue('System prompt')).toBeInTheDocument();
      expect(onFieldReveal).toHaveBeenCalledWith(['prompts', 'system']);
    });
    expect(screen.getByDisplayValue('system')).toHaveFocus();
    expect(screen.getByDisplayValue('system')).toHaveAttribute('readonly');
  });

  it('reveals nested ID-selected children one array level at a time', async () => {
    const onFieldReveal = vi.fn();
    render(
      <PromptConfigForm
        schema={schema}
        formData={{
          prompts: [{
            id: 'system',
            text: 'System prompt',
            children: [{ id: 'constraints', text: 'Nested constraint' }],
          }],
        }}
        formFieldsToScrollTo={['prompts', 'system', 'constraints']}
        onFieldReveal={onFieldReveal}
      />,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue('Nested constraint')).toBeInTheDocument();
      expect(onFieldReveal).toHaveBeenCalledWith(['prompts', 'system', 'constraints']);
    });
    expect(screen.getByDisplayValue('constraints')).toHaveFocus();
    expect(screen.getByDisplayValue('constraints')).toHaveAttribute('readonly');
  });
});

afterEach(() => {
  cleanup();
});
