import type { NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import type { NeoQuestionDraft } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import { choiceCard } from '../human-card.ts';
import type { NeoSystemCard, NeoSystemCardCodes } from '../pack-contract.ts';
import { type NeoStatusLine, neoStatusLine } from '../status-codes.ts';
import type { NeoTurnEntry } from './turn-list.ts';

type Reason = NeoTurnEntry['reason'] | 'needs_you';
type StepReason = Exclude<Reason, 'ask_finished' | 'follow_up_missing' | 'message_unanswered'>;

const LET_NEO = 'Let Neo handle it now';
const DONE = 'Done, continue';

const STUCK_EN: Record<`question.stuck.${StepReason}`, string> = {
  'question.stuck.failed': 'it failed',
  'question.stuck.prerequisite_gone': 'a step it depends on failed or was removed',
  'question.stuck.no_worker': 'it is ready but no worker could be started',
  'question.stuck.plan_steps_missing': 'the plan has no build steps yet',
  'question.stuck.plan_check_missing': 'the plan steps have not been checked yet',
  'question.stuck.plan_check_failed': 'the check turned down the plan steps',
  'question.stuck.plan_check_silent': 'the check of the plan steps gave no result',
  'question.stuck.plan_signoff_missing': 'Neo has not asked you to sign off the plan yet',
  'question.stuck.work_missing': 'it has no instruction yet',
  'question.stuck.environment': 'its worker hit a problem on the machine',
  'question.stuck.stalled': 'its worker stopped and no new worker could take over',
  'question.stuck.worktree': "its worker's folder still holds unfinished files",
  'question.stuck.worker': 'its worker failed or is waiting for an answer',
  'question.stuck.check': 'the check of its result is blocked',
  'question.stuck.idle_worker': 'its worker stopped and nothing is running',
  'question.stuck.pack_stuck': 'what it waits on has stopped moving',
  'question.stuck.wait_failed': 'what it waited for did not work out',
  'question.stuck.wait_review': 'it has waited long enough to need another look',
  'question.stuck.needs_you': 'its worker needs you',
};

const OVERDUE_EN = {
  ...STUCK_EN,
  'question.overdueStep': '"{title}" has not moved for a day',
  'question.overdueMatter':
    'Every step of "{title}" is finished, but nobody has closed it for a day',
  'question.overdueFollowUp': '"{title}" is finished, but its next step has been missing for a day',
  'question.overdueMessage': 'Neo has not followed up on "{title}" for a day',
  'question.stuckDetail': '{detail}',
  'question.overdueNeo': 'let Neo take it up now',
  'question.overdueDone': 'do that, then let the work continue',
  'question.overdueWaiting': 'this card is still waiting on you',
};

const overdueParams = ({ subject }: Pick<NeoSystemCard, 'subject'>) =>
  subject && 'params' in subject ? subject.params : null;

const plain = (code: string): NeoStatusCode => ({ code, params: {} });

function overdueCodes(
  params: Record<string, string>,
  next = plain(params.reason === 'needs_you' ? 'question.overdueDone' : 'question.overdueNeo')
): NeoStatusCode[] {
  const { title, reason, detail } = params;
  const about = (code: string): NeoStatusCode => ({ code, params: { title } });
  switch (reason) {
    case 'ask_finished':
      return [about('question.overdueMatter'), next];
    case 'follow_up_missing':
      return [about('question.overdueFollowUp'), next];
    case 'message_unanswered':
      return [about('question.overdueMessage'), next];
    default:
      return [
        about('question.overdueStep'),
        plain(`question.stuck.${reason}`),
        ...(detail ? [{ code: 'question.stuckDetail', params: { detail } }] : []),
        next,
      ];
  }
}

const oneLine = (text: string, limit: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

const entryParams = (entry: { title: string; reason: Reason }, detail?: string | null) => ({
  title: oneLine(entry.title, 200),
  reason: entry.reason,
  ...(detail ? { detail: oneLine(detail, 300).replace(/[.。]$/, '') } : {}),
});

export const neoOverdueRaise = (
  entry: Pick<NeoTurnEntry, 'title' | 'reason' | 'detail'>
): NeoStatusLine =>
  neoStatusLine(
    OVERDUE_EN,
    overdueCodes(entryParams(entry, entry.detail), plain('question.overdueWaiting'))
  );

export function neoOverdueCard(
  cause: string,
  id: string,
  entry: { title: string; reason: Reason },
  detail?: string | null
): NeoQuestionDraft {
  const params = { id, ...entryParams(entry, detail) };
  return {
    ...choiceCard(neoStatusLine(OVERDUE_EN, overdueCodes(params)).status, [
      entry.reason === 'needs_you' ? DONE : LET_NEO,
    ]),
    todos: [],
    cause,
    subject: { params },
  };
}

export function neoOverdueCodes(card: NeoSystemCard): NeoSystemCardCodes {
  const params = overdueParams(card);
  if (!params) return {};
  const line = neoStatusLine(OVERDUE_EN, overdueCodes(params));
  const press = { [LET_NEO]: 'question.overdueNeoPress', [DONE]: 'question.overdueDonePress' }[
    card.options?.join('\n') ?? ''
  ];
  return {
    ...(line.status === card.text ? { textCodes: line.statusCodes } : {}),
    ...(press ? { optionCodes: [{ code: press, params: {} }] } : {}),
  };
}

export function neoOverdueTold(card: NeoSystemCard): string {
  const { id, reason } = overdueParams(card) ?? {};
  switch (reason) {
    case 'ask_finished':
    case 'follow_up_missing':
      return `Close matter ${id} now with neo.matter.settle, or add its next step with neo.todo.add.`;
    case 'message_unanswered':
      return `Answer message ${id} now with neo.publication.publish and replyTo, or add its next todo.`;
    case 'needs_you':
      return `The human did what the worker of todo ${id} asked for. Send that worker on now with neo.todo.continue.`;
    default:
      return `Move todo ${id} now: read it with neo.todo.read, then continue, restart or remove it.`;
  }
}
