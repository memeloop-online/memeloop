import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ComposerSelector, type ComposerSelectorProps } from './ComposerSelector.js';
import { arcGeometry, pickerGeometry } from './SelectorRings/geometry.js';
import { SelectorRings } from './SelectorRings/SelectorRings.js';

const labels = { selectorRings: 'Pick workspace', close: 'Dismiss', open: 'Show choices', loading: 'Searching', noOptions: 'No matches', clear: 'Reset' };

function selector(overrides: Partial<ComposerSelectorProps<string>>) {
  return (
    <ComposerSelector<string>
      testId='workspace'
      label='Workspace'
      labels={labels}
      icon={null}
      options={['alpha', 'offline', 'beta', 'gamma']}
      value='alpha'
      getOptionKey={id => id}
      getOptionLabel={id => id}
      getOptionDisabled={id => id === 'offline'}
      onChoose={vi.fn()}
      {...overrides}
    />
  );
}

describe('ComposerSelector', () => {
  it('localizes the standalone autocomplete controls and status messages', () => {
    const onChoose = vi.fn();
    const view = render(selector({ onChoose }));
    fireEvent.click(screen.getByLabelText(labels.clear));
    expect(onChoose).toHaveBeenCalledWith(null);
    view.rerender(selector({ value: null, options: [], loading: true }));
    fireEvent.click(screen.getByLabelText(labels.open));
    expect(screen.getByText(labels.loading)).toBeTruthy();
    view.rerender(selector({ value: null, options: [] }));
    expect(screen.getByText(labels.noOptions)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(labels.close));
    expect(screen.getByRole('combobox').getAttribute('aria-expanded')).toBe('false');
  });

  it('renders the summary, dialog and wheel statuses with injected labels', () => {
    const rings = (loading: boolean) => (
      <SelectorRings labels={labels}>{selector({ value: null, options: [], loading, emptyLabel: 'Unbound' })}</SelectorRings>
    );
    const view = render(rings(true));
    fireEvent.click(screen.getByRole('button', { name: 'Unbound' }));
    const dialog = within(screen.getByRole('dialog', { name: labels.selectorRings }));
    expect(dialog.getByRole('status').textContent).toBe(labels.loading);
    view.rerender(rings(false));
    expect(dialog.getByRole('status').textContent).toBe(labels.noOptions);
    fireEvent.click(dialog.getByRole('button', { name: labels.close }));
    expect(screen.getByTestId('agent-selector-trigger').getAttribute('aria-expanded')).toBe('false');
  });

  it('skips unavailable options, wraps on keyboard input and commits only the final wheel stop', async () => {
    const onChoose = vi.fn();
    render(<SelectorRings>{selector({ onChoose })}</SelectorRings>);
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    const wheel = screen.getByRole('listbox', { name: 'Workspace' });
    expect(within(wheel).queryByText('offline')).toBeNull();
    fireEvent.keyDown(wheel, { key: 'ArrowUp' });
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.keyDown(wheel, { key: 'Enter' });
    expect(onChoose).toHaveBeenCalledWith('gamma');
    onChoose.mockClear();
    fireEvent.wheel(wheel, { deltaY: 90 });
    fireEvent.wheel(wheel, { deltaY: 90 });
    expect(onChoose).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(onChoose).toHaveBeenCalledWith('gamma');
    });
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it.each([[3, 1184, 703], [4, 320, 550], [5, 960, 720]])('keeps %i arcs independent at %ix%i', (count, width, height) => {
    const layout = pickerGeometry(count, width, height);
    expect(layout.width).toBeLessThanOrEqual(width - 32);
    expect(layout.height).toBeLessThanOrEqual(height - 140);
    const arcs = Array.from({ length: count }, (_, index) => arcGeometry(layout, index));
    arcs.forEach((arc, index) => {
      for (let slot = -arc.slots; slot <= arc.slots; slot++) {
        const { x, y } = arc.point(slot * arc.stride);
        expect(x - arc.halfWidth).toBeGreaterThan(0);
        expect(x + arc.halfWidth).toBeLessThan(layout.width);
        if (index > 0) {
          const neighbor = arcs[index - 1];
          const angle = Math.asin((y - layout.centerY) / neighbor.radius);
          expect(x - arc.halfWidth).toBeGreaterThan(neighbor.point(angle).x + neighbor.halfWidth);
        }
      }
    });
  });
});
