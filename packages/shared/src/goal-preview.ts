import type { NeoAsk, NeoTodo } from './types/neo-ask.ts';

export const goalPreviewFields = [
  'title',
  'doneTest',
  'evidence',
  'firstAction',
  'resources',
  'limits',
  'stopConditions',
  'reporting',
] as const;

type Field = (typeof goalPreviewFields)[number];
type Matter = Pick<NeoAsk, 'id' | 'sessionId' | 'title' | 'status' | 'goalId' | 'outcome'>;

type Work = Pick<NeoTodo, 'id' | 'title' | 'state' | 'report' | 'evidence' | 'finishedAt'> & {
  matterId: string;
};

function matterSummary(matter: Matter, todos: readonly Work[]) {
  const work = todos.filter((todo) => todo.matterId === matter.id);
  const latest = work
    .filter((todo) => todo.state === 'done' && (todo.report?.trim() || todo.evidence?.trim()))
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
  return {
    title: matter.title,
    outcome: matter.outcome,
    open: work
      .filter((todo) => todo.state !== 'done' && todo.state !== 'removed')
      .map(({ id, title, state }) => ({ id, title, state })),
    latest: latest
      ? { id: latest.id, title: latest.title, report: latest.report, evidence: latest.evidence }
      : null,
  };
}

export type GoalDraftFields = Record<Field, string>;
export type GoalDestination = { kind: 'new' } | { kind: 'existing'; matterId: string };

export interface GoalPreview {
  destination: GoalDestination;
  fields: GoalDraftFields & { stepLimit?: number };
}

type Review =
  | { kind: 'choose_matter' }
  | { kind: 'matter_unavailable' }
  | { kind: 'open_goal'; goalId: string }
  | { kind: 'clarify'; field: Field }
  | {
      kind: 'preview';
      preview: GoalPreview;
      matter: ReturnType<typeof matterSummary> | null;
      changed: Array<Field | 'destination'>;
    };

export function previewGoal(input: {
  sessionId: string;
  destination: GoalDestination | null;
  entry: { matter: Matter; todos: readonly Work[] } | null;
  draft: Partial<GoalPreview['fields']>;
  previous?: GoalPreview;
}): Review {
  const { sessionId, destination, entry, draft, previous } = input;
  if (!destination) return { kind: 'choose_matter' };
  let matter = null;
  if (destination.kind === 'existing') {
    const match = entry?.matter;
    if (
      !match ||
      match.id !== destination.matterId ||
      match.sessionId !== sessionId ||
      match.status !== 'open'
    ) {
      return { kind: 'matter_unavailable' };
    }
    if (match.goalId) return { kind: 'open_goal', goalId: match.goalId };
    matter = matterSummary(match, entry.todos);
  }

  const fields = {} as GoalPreview['fields'];
  const changed: Array<Field | 'destination'> = [];
  if (previous) {
    const before = previous.destination;
    if (
      before.kind !== destination.kind ||
      (before.kind === 'existing' &&
        destination.kind === 'existing' &&
        before.matterId !== destination.matterId)
    ) {
      changed.push('destination');
    }
  }
  for (const field of goalPreviewFields) {
    const value = draft[field]?.trim();
    if (!value) return { kind: 'clarify', field };
    fields[field] = value;
    if (field === 'limits' && draft.stepLimit !== undefined) {
      if (!Number.isSafeInteger(draft.stepLimit) || draft.stepLimit < 0)
        return { kind: 'clarify', field };
      fields.stepLimit = draft.stepLimit;
    }
    if (
      previous &&
      (previous.fields[field] !== value ||
        (field === 'limits' && previous.fields.stepLimit !== draft.stepLimit))
    )
      changed.push(field);
  }
  return { kind: 'preview', preview: { destination: { ...destination }, fields }, matter, changed };
}
