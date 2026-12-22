import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalPreviewEditor } from '../GoalPreviewEditor.tsx';

afterEach(cleanup);

function setup(disabled = false) {
  const props = { sessionId: 'owner', disabled, onDraft: vi.fn(), onCancel: vi.fn() };
  render(<GoalPreviewEditor {...props} />);
  return props;
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function fill(label: string, value: string, button = 'Continue') {
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
  click(button);
}

function preview() {
  fill('What should Neo keep working toward?', 'Improve recognition');
  fill('Done when', 'Under 5%');
  fill('Where to check the result', 'Frozen data');
}

describe('GoalPreviewEditor', () => {
  it('can draft just one task without answering the remaining questions', () => {
    const props = setup();
    fill('What should Neo keep working toward?', 'Check a model');
    click('Just one run');
    expect(props.onDraft).toHaveBeenCalledWith('One task only: Check a model');
  });

  it('keeps the evidence and limits when switching a reviewed goal to one run', () => {
    const props = setup();
    preview();
    click('Edit Time and spending limits');
    fill('Time and spending limits', 'Use at most one hour', 'Update preview');
    click('Just one run');
    const text = props.onDraft.mock.calls[0][0];
    expect(text).toContain('One task only: Improve recognition');
    expect(text).toContain('Frozen data');
    expect(text).toContain('Use at most one hour');
    expect(text).not.toContain('Review this goal');
  });

  it('compares edits with the original and only drafts on a separate press', () => {
    const props = setup();
    preview();
    for (const limit of ['Two runs', 'One run']) {
      click('Edit Time and spending limits');
      fill('Time and spending limits', limit, 'Update preview');
    }
    expect(screen.getByText('One check. No new spending.').tagName).toBe('DEL');
    expect(props.onDraft).not.toHaveBeenCalled();
    click('Draft for review');
    const text = props.onDraft.mock.calls[0][0];
    expect(text).toContain('One run');
    expect(text).toContain('Frozen data');
    expect(text).not.toContain('Two runs');
  });

  it('keeps both draft actions unavailable when the composer is occupied', () => {
    const props = setup(true);
    preview();
    for (const name of ['Just one run', 'Draft for review'])
      expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    click('Cancel');
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(props.onDraft).not.toHaveBeenCalled();
  });

  it('keeps the old value when an edit is abandoned', () => {
    setup();
    preview();
    click('Edit Done when');
    fireEvent.input(screen.getByLabelText('Done when'), { target: { value: 'Abandoned' } });
    click('Keep original');
    expect(screen.getByText('Under 5%')).toBeTruthy();
    expect(screen.queryByText('Abandoned')).toBeNull();
  });
});
