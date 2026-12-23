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
  entry: { matter, todos: [] },
  draft,
};

describe('previewGoal', () => {
  it('keeps an explicit zero and highlights a changed or removed step allowance', () => {
    const previous = { destination: input.destination, fields: { ...draft, stepLimit: 2 } };
    expect(previewGoal({ ...input, draft: { ...draft, stepLimit: 0 }, previous })).toMatchObject({
      kind: 'preview',
      preview: { fields: { stepLimit: 0 } },
      changed: ['limits'],
    });
    expect(previewGoal({ ...input, previous })).toMatchObject({ changed: ['limits'] });
    for (const stepLimit of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(previewGoal({ ...input, draft: { ...draft, stepLimit } })).toEqual({
        kind: 'clarify',
        field: 'limits',
      });
    }
  });

  it('never guesses a matter or silently creates a replacement', () => {
    expect(previewGoal({ ...input, destination: null })).toEqual({ kind: 'choose_matter' });
    expect(previewGoal({ ...input, entry: null })).toEqual({ kind: 'matter_unavailable' });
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
        previewGoal({
          ...input,
          entry: { matter: { ...matter, ...change, goalId: 'private' }, todos: [] },
        })
      ).toEqual({ kind: 'matter_unavailable' });
    }
  });

  it('opens a newly linked goal even if the draft is incomplete', () => {
    expect(
      previewGoal({
        ...input,
        draft: {},
        entry: { matter: { ...matter, goalId: 'linked' }, todos: [] },
      })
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

  it('shows existing work and the latest useful result for just the selected matter', () => {
    const step = {
      id: 'measure',
      matterId: matter.id,
      title: 'Evaluate',
      state: 'done' as const,
      finishedAt: 5,
      report: '6% error rate',
      evidence: null,
    };
    expect(
      previewGoal({
        ...input,
        entry: {
          matter,
          todos: [
            step,
            { ...step, id: 'earlier', finishedAt: 2 },
            { ...step, id: 'empty', finishedAt: 7, report: ' ' },
            { ...step, id: 'unrelated', matterId: 'another', finishedAt: 10 },
            { ...step, id: 'discarded', state: 'removed', finishedAt: 11 },
            { ...step, id: 'run', state: 'doing', title: 'Train', finishedAt: null },
          ],
        },
      })
    ).toMatchObject({
      kind: 'preview',
      matter: {
        open: [{ id: 'run', title: 'Train', state: 'doing' }],
        latest: { id: 'measure', report: '6% error rate' },
      },
    });
  });

  it('shows the matter result and compares edits to a stable preview', () => {
    const destination = { ...input.destination };
    const first = previewGoal({ ...input, destination });
    if (first.kind !== 'preview') throw new Error(first.kind);
    expect(first.matter).toMatchObject({ title: matter.title, outcome: matter.outcome });
    destination.matterId = 'other';
    const result = previewGoal({
      ...input,
      destination,
      entry: { matter: { ...matter, id: 'other' }, todos: [] },
      previous: first.preview,
      draft: { ...draft, title: '  Improve speech recognition ', limits: 'One run' },
    });
    expect(result).toMatchObject({ kind: 'preview', changed: ['destination', 'limits'] });
  });
});
