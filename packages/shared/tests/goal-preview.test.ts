import { describe, expect, it } from 'vitest';
import { previewGoal } from '../src/goal-preview.ts';

const matter = {
  id: 'speech',
  title: 'Speech recognition',
  outcome: 'Baseline measured',
  status: 'open' as const,
  sessionId: 'owner',
};

const draft = {
  title: 'Improve speech recognition',
  doneTest: 'Word error rate below 5%',
  evidence: 'Frozen evaluation set',
  firstAction: 'Evaluate the current checkpoint',
  resources: 'Approved training pool',
  limits: 'Two runs, 24 GPU-hours total',
  stopConditions: 'Ask before changing data or publishing',
  reporting: 'When ready or blocked',
};

const input = {
  sessionId: 'owner',
  destination: { kind: 'existing' as const, matterId: matter.id },
  matters: [matter],
  draft,
};

describe('previewGoal', () => {
  it('never guesses a matter or silently creates a replacement', () => {
    expect(previewGoal({ ...input, destination: null })).toEqual({ kind: 'choose_matter' });
    expect(previewGoal({ ...input, matters: [] })).toEqual({ kind: 'matter_unavailable' });
    expect(previewGoal({ ...input, destination: { kind: 'new' } })).toEqual({
      kind: 'preview',
      preview: { destination: { kind: 'new' }, fields: draft },
      changed: [],
      matter: null,
    });
  });

  it('does not expose a linked goal from another owner or a closed matter', () => {
    for (const change of [{ sessionId: 'another' }, { status: 'done' as const }]) {
      expect(
        previewGoal({ ...input, matters: [{ ...matter, ...change, goalId: 'private' }] })
      ).toEqual({ kind: 'matter_unavailable' });
    }
  });

  it('opens a newly linked goal even if the draft is incomplete', () => {
    expect(
      previewGoal({ ...input, draft: {}, matters: [{ ...matter, goalId: 'linked' }] })
    ).toEqual({ kind: 'open_goal', goalId: 'linked' });
  });

  it('asks for one missing fact without inferring permission from an outcome', () => {
    expect(previewGoal({ ...input, draft: { title: draft.title } })).toEqual({
      kind: 'clarify',
      field: 'doneTest',
    });
    expect(previewGoal({ ...input, draft: { ...draft, limits: '  ', reporting: '' } })).toEqual({
      kind: 'clarify',
      field: 'limits',
    });
  });

  it('shows the matter result and compares edits to a stable preview', () => {
    const destination = { ...input.destination };
    const first = previewGoal({ ...input, destination });
    if (first.kind !== 'preview') throw new Error(first.kind);
    expect(first.matter).toEqual({ title: matter.title, outcome: matter.outcome });
    destination.matterId = 'other';
    const result = previewGoal({
      ...input,
      destination,
      matters: [{ ...matter, id: 'other' }],
      previous: first.preview,
      draft: { ...draft, title: '  Improve speech recognition ', limits: 'One run' },
    });
    expect(result).toMatchObject({ kind: 'preview', changed: ['destination', 'limits'] });
  });
});
