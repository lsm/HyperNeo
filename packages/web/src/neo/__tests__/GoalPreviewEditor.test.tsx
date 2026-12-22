import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalPreviewEditor } from '../GoalPreviewEditor.tsx';

afterEach(cleanup);

function setup(disabled: false | 'busy' | 'unavailable' = false) {
  const props = { sessionId: 'owner', disabled, onDraft: vi.fn(), onCancel: vi.fn() };
  render(<GoalPreviewEditor active {...props} />);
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
  it('keeps the result and the limits in a single unsent draft', () => {
    const props = setup();
    preview();
    expect(props.onDraft).not.toHaveBeenCalled();
    click('Draft for review');
    const text = props.onDraft.mock.calls[0][0];
    expect(text).toContain('One check. No new spending.');
    expect(text).toContain('Frozen data');
    expect(text).toContain('Under 5%');
  });

  it('does not claim there is a draft while chat is unavailable', () => {
    setup('unavailable');
    preview();
    expect(screen.getByText('Chat is unavailable. Try again later.')).toBeTruthy();
    expect(screen.queryByText(/Finish your current draft/)).toBeNull();
  });

  it('keeps the draft action unavailable when the composer is occupied', () => {
    const props = setup('busy');
    preview();
    expect(screen.getByText(/Finish your current draft/)).toBeTruthy();
    const name = 'Draft for review';
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    click('Cancel');
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(props.onDraft).not.toHaveBeenCalled();
  });
});
