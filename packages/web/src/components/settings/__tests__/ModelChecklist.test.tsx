import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { ModelChecklist } from '../ModelChecklist.tsx';

const models = Array.from({ length: 9 }, (_, i) => ({ id: `kimi-${i}`, name: `Kimi ${i}` }));

describe('ModelChecklist', () => {
  afterEach(cleanup);

  it('selects only what the search shows', () => {
    const onChange = vi.fn();
    render(<ModelChecklist models={models} checked={new Set(['kimi-1'])} onChange={onChange} />);
    expect(screen.getByText('1 of 9')).toBeTruthy();

    fireEvent.input(screen.getByLabelText('Search models'), { target: { value: 'KIMI 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));

    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(onChange).toHaveBeenCalledWith(['kimi-3'], true);
  });

  it('clears everything once all are selected', () => {
    const onChange = vi.fn();
    const few = models.slice(0, 2);
    render(
      <ModelChecklist models={few} checked={new Set(few.map(({ id }) => id))} onChange={onChange} />
    );
    expect(screen.queryByLabelText('Search models')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));

    expect(onChange).toHaveBeenCalledWith(['kimi-0', 'kimi-1'], false);
  });
});
