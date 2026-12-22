import type { NeoAsk } from './types/neo-ask.ts';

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

export type GoalDraftFields = Record<Field, string>;
export type GoalDestination = { kind: 'new' } | { kind: 'existing'; matterId: string };

export interface GoalPreview {
  destination: GoalDestination;
  fields: GoalDraftFields;
}

type Review =
  | { kind: 'choose_matter' }
  | { kind: 'matter_unavailable' }
  | { kind: 'open_goal'; goalId: string }
  | { kind: 'clarify'; field: Field }
  | {
      kind: 'preview';
      preview: GoalPreview;
      matter: Pick<Matter, 'title' | 'outcome'> | null;
      changed: Array<Field | 'destination'>;
    };

export function previewGoal(input: {
  sessionId: string;
  destination: GoalDestination | null;
  matters: readonly Matter[];
  draft: Partial<GoalDraftFields>;
  previous?: GoalPreview;
}): Review {
  const { sessionId, destination, matters, draft, previous } = input;
  if (!destination) return { kind: 'choose_matter' };
  let matter = null;
  if (destination.kind === 'existing') {
    const match = matters.find((item) => item.id === destination.matterId);
    if (!match || match.sessionId !== sessionId || match.status !== 'open') {
      return { kind: 'matter_unavailable' };
    }
    if (match.goalId) return { kind: 'open_goal', goalId: match.goalId };
    matter = { title: match.title, outcome: match.outcome };
  }

  const fields = {} as GoalDraftFields;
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
    if (previous && previous.fields[field] !== value) changed.push(field);
  }
  return { kind: 'preview', preview: { destination: { ...destination }, fields }, matter, changed };
}
