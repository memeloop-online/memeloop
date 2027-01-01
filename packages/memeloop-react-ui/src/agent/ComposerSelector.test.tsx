import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComposerSelector, type ComposerSelectorProps } from './ComposerSelector.js';
import { arcGeometry, pickerGeometry } from './SelectorRings/geometry.js';
import { SelectorRings } from './SelectorRings/SelectorRings.js';

const labels = { selectorRings: 'Pick workspace', close: 'Dismiss', open: 'Show choices', loading: 'Searching', noOptions: 'No matches', clear: 'Reset' };

function selector(overrides: Partial<ComposerSelectorProps<string>>) {
  return (
    <ComposerSelector<string>
      key={overrides.testId}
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
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['object', 'callback'])('widens compact ring suggestions without losing %s slot props', async kind => {
    vi.stubGlobal('innerWidth', 392);
    const popper = { className: 'custom-popper', style: { borderRadius: 3 }, sx: { paddingTop: '2px' } };
    const slotProps: ComposerSelectorProps<string>['slotProps'] = {
      popper: kind === 'object' ? popper : state => ({ ...popper, title: state.size, sx: [popper.sx, { paddingLeft: '4px' }] }),
      listbox: { className: 'custom-list' },
    };
    render(<SelectorRings>{selector({ slotProps, options: ['alpha', 'long-name'.repeat(20)] })}</SelectorRings>);
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    const close = getComputedStyle(screen.getByTestId('agent-selector-done'));
    expect([close.width, close.height]).toEqual(['44px', '44px']);
    fireEvent.focus(screen.getByRole('combobox'));
    const option = await screen.findByText('long-name'.repeat(20), { selector: '.custom-list li' });
    const popup = option.closest<HTMLElement>('.custom-popper')!;
    const style = getComputedStyle(popup);
    expect(style.minWidth).toBe('min(15rem, 94vw)');
    expect(style.maxWidth).toBe('94vw');
    expect(style.borderRadius).toBe('3px');
    expect(style.paddingTop).toBe('2px');
    expect(getComputedStyle(option).overflowWrap).toBe('anywhere');
    if (kind === 'callback') {
      expect(popup.title).toBe('small');
      expect(style.paddingLeft).toBe('4px');
    }
  });

  it('keeps the desktop ring popup sized to its field', async () => {
    vi.stubGlobal('innerWidth', 1184);
    render(<SelectorRings>{selector({ slotProps: { popper: { className: 'desktop-popper' } } })}</SelectorRings>);
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    expect(getComputedStyle(screen.getByTestId('agent-selector-done')).width).not.toBe('44px');
    fireEvent.focus(screen.getByRole('combobox'));
    const popup = (await screen.findByText('alpha', { selector: '.desktop-popper li' })).closest('.desktop-popper')!;
    expect(getComputedStyle(popup).minWidth).not.toBe('min(15rem, 94vw)');
  });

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
    const rings = (loading: boolean) => <SelectorRings labels={labels}>{selector({ value: null, options: [], loading, emptyLabel: 'Unbound' })}</SelectorRings>;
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

  it('accumulates native wheel events in a single paint, including coalesced notches, without moving a neighbor', async () => {
    const onChoose = vi.fn();
    const neighbor = vi.fn();
    const options = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    render(
      <SelectorRings>
        {selector({ testId: 'device', label: 'Device', disableClearable: true, onChoose: neighbor })}
        {selector({ options, onChoose })}
      </SelectorRings>,
    );
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    const wheel = screen.getByTestId('workspace-wheel');
    const stop = within(wheel).getByRole('option', { selected: true });
    act(() => {
      for (const deltaY of [100, 200, 100]) stop.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY }));
    });
    const active = document.getElementById(wheel.getAttribute('aria-activedescendant')!);
    expect(active?.textContent).toBe('epsilon');
    expect(onChoose).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(onChoose).toHaveBeenCalledWith('epsilon');
    });
    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(neighbor).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('device-wheel')).getByRole('option', { selected: true }).textContent).toBe('alpha');
  });

  it('keeps the wheel under the pointer while a dependent stage reloads, then compacts a permanent removal', async () => {
    const onChoose = vi.fn();
    const rings = (workflow: boolean) => (
      <SelectorRings>
        {selector({ testId: 'model' })}
        {workflow && selector({ testId: 'workflow' })}
        {selector({ testId: 'device' })}
        {selector({ testId: 'workspace', onChoose })}
      </SelectorRings>
    );
    const view = render(rings(true));
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    const wheel = screen.getByTestId('workspace-wheel');
    const track = () => wheel.querySelector('.track')?.getAttribute('d');
    const original = track();
    fireEvent.wheel(wheel, { deltaY: 100 });
    view.rerender(rings(false));
    expect(screen.queryByTestId('workflow-wheel')).toBeNull();
    expect(track()).toBe(original);
    fireEvent.wheel(wheel, { deltaY: 100 });
    view.rerender(rings(true));
    expect(track()).toBe(original);
    await waitFor(() => {
      expect(onChoose).toHaveBeenCalledWith('gamma');
    });
    view.rerender(rings(false));
    await waitFor(() => {
      expect(track()).not.toBe(original);
    });
    expect(screen.getByTestId('workspace-wheel')).toBe(wheel);
  });

  it('discards partial deltas on reversal and cancels the pending stop when disabled', async () => {
    const onChoose = vi.fn();
    const rings = (disabled: boolean) => <SelectorRings>{selector({ disabled, onChoose })}</SelectorRings>;
    const view = render(rings(false));
    fireEvent.click(screen.getByTestId('agent-selector-trigger'));
    const wheel = screen.getByTestId('workspace-wheel');
    const active = () => document.getElementById(wheel.getAttribute('aria-activedescendant')!)?.textContent;
    fireEvent.wheel(wheel, { deltaY: 100, ctrlKey: true });
    fireEvent.wheel(wheel, { deltaY: 25 });
    expect(active()).toBe('alpha');
    fireEvent.wheel(wheel, { deltaY: -16 });
    fireEvent.wheel(wheel, { deltaY: -16 });
    expect(active()).toBe('gamma');
    view.rerender(rings(true));
    expect(active()).toBe('alpha');
    view.rerender(rings(false));
    fireEvent.wheel(wheel, { deltaY: 1, deltaMode: 1 });
    await waitFor(() => {
      expect(onChoose).toHaveBeenCalledWith('beta');
    });
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it.each([[3, 1184, 703], [4, 320, 550], [4, 392, 507], [5, 320, 550], [5, 960, 720]])('keeps %i arcs independent at %ix%i', (count, width, height) => {
    const layout = pickerGeometry(count, width, height);
    expect(layout.width).toBeLessThanOrEqual(width - 32);
    expect(layout.height).toBeLessThanOrEqual(height - 140);
    const arcs = Array.from({ length: count }, (_, index) => arcGeometry(layout, index));
    const last = arcs[count - 1];
    if (width <= 600) expect(layout.width - last.fieldLeft - last.fieldWidth).toBeCloseTo(48);
    else expect(last.fieldLeft + last.fieldWidth / 2).toBeCloseTo(layout.lastX);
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
