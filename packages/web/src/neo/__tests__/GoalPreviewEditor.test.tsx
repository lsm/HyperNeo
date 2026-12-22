import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoalPreviewEditor, goalFromMessage } from '../GoalPreviewEditor.tsx';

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
  it.each([
    'Train one round',
    'Tell me every morning',
    'Keep reminding me every morning until Friday',
    'Keep sending a reminder every morning until Friday',
    'Keep sending weekly updates until December',
    'Keep an alarm set until noon',
    'Keep training until ',
    'Keep training until the target holds\nDo not change data',
  ])('does not offer a goal for %s', (message) => {
    expect(goalFromMessage(message)).toBeUndefined();
  });

  it('keeps a real outcome when the metric concerns notifications', () => {
    expect(goalFromMessage('Keep reducing notification lag until p95 is below 1s')?.doneTest).toBe(
      'p95 is below 1s'
    );
  });

  it('asks only for missing evidence when chat includes the finish condition', () => {
    const source = 'Keep training until error falls below 5%';
    const onDraft = vi.fn();
    render(
      <GoalPreviewEditor
        active
        sessionId="owner"
        disabled={false}
        suggestion={goalFromMessage(source)}
        onCancel={vi.fn()}
        onDraft={onDraft}
      />
    );
    fill('Where to check the result', 'Evaluation log');
    expect(screen.getByText('Keep training')).toBeTruthy();
    expect(screen.getByText('error falls below 5%')).toBeTruthy();
    expect(onDraft).not.toHaveBeenCalled();
  });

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

  it('preserves zero steps through a cancelled edit and includes it in the draft', () => {
    const props = setup();
    preview();
    click('Edit Time and spending limits');
    fireEvent.input(screen.getByRole('spinbutton'), { target: { value: '0' } });
    click('Update preview');
    expect(screen.getByText('Step limit: 0')).toBeTruthy();
    click('Edit Time and spending limits');
    fireEvent.input(screen.getByRole('spinbutton'), { target: { value: '2' } });
    click('Cancel edit');
    click('Draft for review');
    expect(props.onDraft.mock.calls[0][0]).toContain('Step limit: 0');
  });

  it('does not claim there is a draft while chat is unavailable', () => {
    setup('unavailable');
    preview();
    expect(screen.getByText('Chat is unavailable. Try again later.')).toBeTruthy();
    expect(screen.queryByText(/Finish your current draft/)).toBeNull();
  });

  it('can draft just one task without answering the remaining questions', () => {
    const props = setup();
    fill('What should Neo keep working toward?', 'Check a model');
    click('Just one run');
    expect(props.onDraft).toHaveBeenCalledWith('One task only: Check a model');
  });

  it('retains an unfinished answer when switching to one task', () => {
    const props = setup();
    fill('What should Neo keep working toward?', 'Check recognition');
    fill('Done when', 'Under 5%');
    fireEvent.input(screen.getByLabelText('Where to check the result'), {
      target: { value: 'No new data' },
    });
    click('Just one run');
    const text = props.onDraft.mock.calls[0][0];
    expect(text).toContain('Under 5%');
    expect(text).toContain('No new data');
    expect(text).not.toContain('One check. No new spending.');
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
    const props = setup('busy');
    preview();
    expect(screen.getByText(/Finish your current draft/)).toBeTruthy();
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
    click('Cancel edit');
    expect(screen.getByText('Under 5%')).toBeTruthy();
    expect(screen.queryByText('Abandoned')).toBeNull();
  });
});
