import { matterSchema, toMatter } from './matter-operation.ts';
import {
  currentMatterProposal,
  isMatterProposal,
  neoMatterKey,
  NEO_MATTER_PROPOSAL,
  proposalCardRecord,
  proposalQuestionId,
} from './proposal.ts';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import {
  humanCardTooLong,
  openHumanCard,
  replaceHumanCard,
  requireHumanCard,
} from './human-card.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import { neoTodoAfterRefusal } from './todo-dependencies.ts';
import type { NeoAsk, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { getDataDir } from '../data-dir.ts';
import { neoEvidencePathRefusal } from './core-todo-checks.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import type { NeoTodoSessionRepository } from '../../storage/repositories/neo-todo-session-repository.ts';
import {
  defineOperation,
  isAgentSessionCaller,
  type OperationCaller,
} from '../operations/registry.ts';
import { NeoMatterEntrySchema } from './matter-entries.ts';
import {
  resolveNeoTodoDraft,
  type NeoTodoControls,
  NeoTodoDraftSchema,
  planNeoTodoDraft,
  neoTodoPlaceRefusal,
  requireNeoOpenAsk,
} from './todo-operations.ts';
import { DESKTOP_CONTROL_REFUSAL, recordNeoTodoAdmission } from './todo-add-operation.ts';
import { neoTodoWorkRefusal } from './todo-work.ts';
import { DesktopAppsSchema, desktopAppsLine, resolveDesktopApps } from '../desktop/app-scope.ts';
import type { NeoPack, NeoTodoPolicyScope } from './pack-contract.ts';
import { neoTodoRepository } from './pack-contract.ts';
import { neoAskPlanGap } from './todo-follow-up.ts';
import type { SessionGoal } from '@hyperneo/shared/types/session-goal';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import {
  neoMatterSettlementReads,
  requireNeoMatterSettlement,
  neoMatterSettlementWrites,
  neoMatterTodosVersion,
} from '../../storage/repositories/neo-matter-settlement.ts';
import type { WorkRef } from '../drivers/types.ts';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import { NeoTopicFrom, NeoTopicPick } from './matter-topic.ts';

type Rejection = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };
type LegacyMatterReceipt = { ok: true; ask: NeoAsk; todos: NeoTodo[]; records?: string[] };
type ProposalReceipt = { ok: true; proposal: { questionId: string }; records: string[] };
type OpenReceipt = LegacyMatterReceipt | ProposalReceipt | Rejection;

const Text = z.string().trim().min(1);

const Open = z.object({
  title: Text.max(200),
  topic: NeoTopicPick.optional(),
  request: Text.max(4000),
  yesLabel: Text.max(24).optional(),
  noLabel: Text.max(24).optional(),
  projectId: Text.nullable().optional(),
  goalId: Text.nullable().optional(),
  replaces: z.never().optional(),
  sourcePlan: Text.max(300)
    .nullable()
    .describe(
      'Required. A link (at most 300 characters) for a plan written elsewhere that this ask carries out, or null when there is none. The card shows it and counts it toward its 400 characters. With a source plan, the first todo is a plan todo whose evidence is that plan, and every other todo lists it in after.'
    ),
  todos: z.array(NeoTodoDraftSchema).max(20).default([]),
  desktopApps: DesktopAppsSchema.optional().describe(
    'Bundle ids of the apps on this Mac the work will drive. The card lists their names; after yes, each todo you add may claim some of them in its own desktopApps.'
  ),
});

const Revise = z.strictObject({
  replaces: Text.describe('The open proposal card to replace.'),
  replyTo: z.uuid().optional().describe('The id of a human chat message replying to that card.'),
  request: Text.max(4000),
});

type Propose = z.infer<typeof Open> | z.infer<typeof Revise>;

const Outcome = z.object({ askId: Text, outcome: Text.max(4000) });

const TopicInput = z.object({ askId: Text, topic: NeoTopicPick });
const TopicMerge = z.object({ from: NeoTopicFrom, to: NeoTopicPick });
const TopicMerged = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), merged: z.number() }),
]);

const Settle = z.object({
  askId: Text,
  status: z.enum(['done', 'dropped']),
  outcome: Text.max(500),
});

const LegacyMatterResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    ask: NeoMatterEntrySchema.shape.ask,
    records: z.array(z.string()).optional(),
    todos: NeoMatterEntrySchema.shape.todos.element
      .omit({ status: true, link: true, remoteLink: true })
      .array(),
  }),
]);

const OpenResult = z.union([
  ...LegacyMatterResult.options,
  z.object({
    ok: z.literal(true),
    proposal: z.object({ questionId: Text }),
    records: z.array(z.string()),
  }),
]);

const refuseProposal = (reason: string): Rejection => ({ ok: false, reason });
const desktopAppRefusal = refuseProposal('desktop_apps_need_new_card: a new card is required.');

const proposalReceipt = (questionId: string): ProposalReceipt => ({
  ok: true,
  proposal: { questionId },
  records: [proposalCardRecord(questionId)],
});

function proposalText(request: string, sourcePlan?: string | null, apps?: string) {
  return [request, sourcePlan ? `Source plan: ${sourcePlan}` : 'No source plan.', apps]
    .filter(Boolean)
    .join('\n\n');
}

export function requireNeoMatterSession(
  caller: OperationCaller,
  isNeoSession: (sessionId: string) => boolean
): Gate<string> {
  return caller.sessionId && isNeoSession(caller.sessionId)
    ? { value: caller.sessionId }
    : { reason: { ok: false, reason: 'no_session: only a Neo session opens an ask.' } };
}

export function requireMatterSession(caller: OperationCaller): Gate<string> {
  return isAgentSessionCaller(caller)
    ? { value: caller.sessionId! }
    : { reason: { ok: false, reason: 'no_session: opening an ask needs an agent session.' } };
}

export function requireNeoMatterGoal(
  goalId: string | null,
  _sessionId: string,
  goal: SessionGoal | null
): Gate<string | null> {
  return !goalId || goal
    ? { value: goalId }
    : {
        reason: {
          ok: false,
          reason: 'goal_not_found: no such goal.',
        },
      };
}

export function requireNeoMatterProject(
  input: { projectId?: string | null },
  resolveProject: (projectId: string) => string | null,
  knownProjects: () => readonly { id: string; title: string }[] = () => []
): Gate<string | null> {
  if (!input.projectId) return { value: null };
  const projectId = resolveProject(input.projectId);
  if (projectId) return { value: projectId };
  const known = knownProjects()
    .slice(0, 50)
    .map((project) => `${project.id} (${project.title})`);
  const list = known.length ? ` Projects: ${known.join('; ')}.` : '';
  return {
    reason: { ok: false, reason: `unknown_project: no project ${input.projectId}.${list}` },
  };
}

export function neoMatterKeyRefusal(
  draft: Pick<NeoAsk, 'title' | 'request' | 'projectId'>,
  open: readonly (Pick<NeoAsk, 'id' | 'title' | 'request' | 'projectId' | 'createdAt'> & {
    proposal?: boolean;
  })[],
  packs: readonly Pick<NeoPack, 'matterKey'>[]
): string | null {
  const matterKey = neoMatterKey(packs);
  const key = matterKey(draft);
  const first = key
    ? open
        .filter((matter) => matterKey(matter) === key)
        .sort((left, right) => left.createdAt - right.createdAt)[0]
    : null;
  return first
    ? `ask_open: "${first.title}" (${first.id}) is already open for ${key}. ${first.proposal ? 'Wait for the proposal button or replace that card.' : 'Add the todos to that ask with neo.todo.add; open another only after it is settled.'}`
    : null;
}

export function requireNeoMatterOwner(
  matter: NeoAsk,
  caller: OperationCaller,
  isNeoSession: (sessionId: string) => boolean
): Gate<NeoAsk> {
  return matter.sessionId === caller.sessionId ||
    (caller.role === 'neo' && !isNeoSession(matter.sessionId))
    ? { value: matter }
    : { reason: { ok: false, reason: 'not_owned: this ask belongs to another session.' } };
}

export function createNeoMatterRecordOperations(
  store: NeoMatterRepository,
  sessions: NeoTodoSessionRepository,
  controls: NeoTodoControls,
  resolveProject: (projectId: string) => string | null,
  isNeoSession: (sessionId: string) => boolean,
  knownProjects: () => readonly { id: string; title: string }[],
  packs: () => readonly NeoPack[] = () => [],
  readGoal: (id: string) => SessionGoal | null = () => null,
  project: <T extends NeoTodo>(todos: readonly T[]) => Promise<T[]> = async (todos) => [...todos],
  settlement: {
    gateway: DbGateway;
    changed(): void;
    language?(): LanguageSetting | undefined;
    readReply?(messageId: string): NeoConversationAsk | null;
  }
) {
  const present = async (result: LegacyMatterReceipt | Rejection) =>
    result.ok ? { ...result, todos: await project(result.todos) } : result;
  const revise = (input: z.infer<typeof Revise>, caller: OperationCaller): OpenReceipt =>
    store.inTransaction(() => {
      const card = store.getQuestion(input.replaces);
      if (!card) return refuseProposal('not_found: no such proposal card.');
      const owner = store.questionOwner(card);
      if (caller.source !== 'mcp' || caller.role !== 'neo' || owner !== caller.sessionId)
        return refuseProposal('other_session: only the owning Neo can revise this proposal.');
      const pending = card.sessionId ? store.matterProposals.getMatterProposal(card.id) : null;
      const matter = isMatterProposal(card) ? store.getMatter(card.askId) : null;
      const draft = pending ?? matter;
      const needsReply = refuseProposal(
        'human_decision_required: cite a human chat reply to the open proposal.'
      );
      if (!draft) return needsReply;
      if (card.state !== 'open' || pending?.matterId || (matter && matter.status !== 'open'))
        return refuseProposal('question_closed: this proposal is no longer open.');
      if (card.heldAt != null)
        return refuseProposal('question_held: the human is holding this proposal.');
      const reply = input.replyTo ? settlement.readReply?.(input.replyTo) : null;
      if (
        !reply ||
        reply.askOrigin.sessionId !== owner ||
        reply.askOrigin.messageId !== input.replyTo ||
        reply.replyTo?.kind !== 'question' ||
        reply.replyTo.id !== card.id
      )
        return needsReply;

      const apps = draft.desktopApps?.length ? desktopAppsLine(draft.desktopApps) : undefined;
      const text = proposalText(input.request, draft.sourcePlan, apps);
      const valid = requireHumanCard(
        { text: [input.request, apps].filter(Boolean).join('\n\n'), kind: 'yesno' },
        settlement.language?.()
      );
      if ('reason' in valid) return valid.reason;
      const long = humanCardTooLong(text);
      if (long) return refuseProposal(long);
      const now = Date.now();
      const next = replaceHumanCard(
        store,
        card,
        crypto.randomUUID(),
        {
          text,
          kind: 'yesno',
          options: null,
          multiple: false,
          yesLabel: card.yesLabel,
          noLabel: card.noLabel,
          ...(matter ? { cause: NEO_MATTER_PROPOSAL } : {}),
          replyTo: [reply.askOrigin.messageId],
        },
        now
      );
      if (!next) return refuseProposal('question_closed: this proposal is no longer open.');
      if (pending) {
        const { title, topic, projectId, goalId, sourcePlan, desktopApps } = pending;
        store.matterProposals.writeMatterProposal({
          questionId: next.id,
          draft: {
            title,
            topic,
            projectId,
            goalId,
            sourcePlan,
            desktopApps,
            request: input.request,
          },
        });
      } else if (matter) {
        store.reviseMatterRequest(matter.id, input.request, now);
        return {
          ok: true,
          ask: { ...matter, request: input.request, updatedAt: now },
          todos: store.listTodos(matter.id),
          records: [proposalCardRecord(next.id)],
        };
      }
      return proposalReceipt(next.id);
    });
  const isRevision = (input: Propose): input is z.infer<typeof Revise> =>
    input.replaces !== undefined;
  const open = (superpipe({ isRevision })('neo.matter.propose') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Propose, caller: OperationCaller) =>
        isRevision(input) ? revise(input, caller) : null,
      ['input', 'caller'],
      'outcome'
    )
    .pipe('!isRevision', 'input')
    .pipe((caller: OperationCaller) => requireMatterSession(caller), 'caller', 'result:outcome')
    .pipe(
      (sessionId: string, input: z.infer<typeof Open>) => {
        const project = requireNeoMatterProject(input, resolveProject, knownProjects);
        return 'value' in project ? { value: { sessionId, projectId: project.value } } : project;
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (
        { sessionId, projectId }: { sessionId: string; projectId: string | null },
        input: z.infer<typeof Open>
      ) => {
        const id = input.goalId ?? null;
        const goal = requireNeoMatterGoal(id, sessionId, id ? readGoal(id) : null);
        return 'value' in goal ? { value: { sessionId, projectId, goalId: goal.value } } : goal;
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (
        context: { sessionId: string; projectId: string | null; goalId: string | null },
        input: z.infer<typeof Open>
      ) => {
        const prior = store.findMatter(context.sessionId, null, input.title, context.goalId);
        return {
          context,
          hasTodos: input.todos.length > 0,
          proposal: prior
            ? prior.status === 'open' && !!store.getQuestion(proposalQuestionId(prior.id))
            : true,
        };
      },
      ['outcome', 'input'],
      'proposalFacts'
    )
    .pipe(
      (facts: {
        context: { sessionId: string; projectId: string | null; goalId: string | null };
        hasTodos: boolean;
        proposal: boolean;
      }) =>
        facts.hasTodos && facts.proposal
          ? {
              reason: {
                ok: false as const,
                reason:
                  'proposal_todos: open the proposal without todos and wait for human approval.',
              },
            }
          : { value: facts.context },
      'proposalFacts',
      'result:outcome'
    )
    .pipe(
      async (
        {
          sessionId,
          projectId,
          goalId,
        }: { sessionId: string; projectId: string | null; goalId: string | null },
        input: z.infer<typeof Open>
      ): Promise<OpenReceipt> => {
        const policies = packs();
        const origin = null;
        const priorMatter = store.findMatter(sessionId, origin, input.title, goalId);
        const family = (matter: NeoAsk | null) =>
          matter
            ? [
                ...store.listTodos(matter.id),
                ...store.listChildMatters(matter.id).flatMap((child) => store.listTodos(child.id)),
              ]
            : [];
        const recorded = family(priorMatter);
        const readScope: NeoTodoPolicyScope = { ask: priorMatter };
        const storedScopes = new Map<string, NeoTodoPolicyScope>();
        const recordedRow = (
          todo: (typeof input.todos)[number],
          scope: NeoTodoPolicyScope = readScope
        ) => {
          const repo = neoTodoRepository(todo, policies, scope);
          const stored = (item: NeoTodo) => {
            let itemScope = storedScopes.get(item.id);
            if (!itemScope) {
              itemScope = { ask: null, todo: item };
              storedScopes.set(item.id, itemScope);
            }
            return neoTodoRepository(item, policies, itemScope);
          };
          const filed = (item: NeoTodo) =>
            neoTodoRepository(
              { check: item.check, named: item.named, target: sessions.get(item.id) },
              policies,
              scope
            );
          return recorded.find(
            (item) => item.title === todo.title && (stored(item) === repo || filed(item) === repo)
          );
        };
        const homeless =
          priorMatter &&
          priorMatter.status !== 'open' &&
          input.todos.find((todo) => !recordedRow(todo));
        if (priorMatter && homeless)
          return {
            ok: true,
            ask: priorMatter,
            todos: family(priorMatter),
            records: [
              `ask_settled: ${priorMatter.title} is settled and "${homeless.title}" has no open card in it; nothing was added. Open a new ask for it with a different title, since this title in this turn reaches the settled request.`,
            ],
          };
        const activePacks = input.todos.length ? (controls.enabledPacks?.() ?? policies) : [];
        const refused = input.todos
          .filter((todo) => !recordedRow(todo))
          .map((todo) => {
            const reason =
              neoTodoWorkRefusal(todo, activePacks) ??
              neoEvidencePathRefusal(todo.check, null, getDataDir());
            return reason
              ? { reason: { ok: false as const, reason } }
              : planNeoTodoDraft(todo, policies, []);
          })
          .find((planned) => 'reason' in planned);
        if (refused && 'reason' in refused) return refused.reason;
        const existing = priorMatter ? store.listFamilyTodos(priorMatter.id) : [];
        const badAfter = input.todos
          .map((todo, index) => {
            const row = recordedRow(todo);
            if (row) return null;
            return neoTodoAfterRefusal(
              existing,
              index,
              todo.after?.map((ref) =>
                typeof ref === 'number' && ref < index && input.todos[ref]
                  ? (recordedRow(input.todos[ref])?.id ?? ref)
                  : ref
              )
            );
          })
          .find(Boolean);
        if (badAfter) return { ok: false as const, reason: badAfter };
        const drafts: ((typeof input.todos)[number] & { workerRemotes?: readonly string[] })[] = [];
        for (const todo of input.todos) {
          if (recordedRow(todo) || (priorMatter && priorMatter.status !== 'open')) {
            drafts.push(todo);
            continue;
          }
          const resolved = await resolveNeoTodoDraft(
            todo,
            controls.resolveTarget,
            controls.identity
          );
          if ('reason' in resolved) return resolved.reason;
          const placeRefusal = neoTodoPlaceRefusal(resolved.value, policies, {
            ...readScope,
            workerRemotes: resolved.value.workerRemotes,
          });
          if (placeRefusal) return { ok: false, reason: placeRefusal };
          drafts.push(resolved.value);
        }
        const current = priorMatter
          ? store.getMatter(priorMatter.id)
          : store.findMatter(sessionId, origin, input.title, goalId);
        if (priorMatter && !current) return { ok: false, reason: 'not_found: no such ask.' };
        if (
          input.todos.length &&
          (!current ||
            (current.status === 'open' && store.getQuestion(proposalQuestionId(current.id))))
        )
          return {
            ok: false,
            reason: 'proposal_todos: open the proposal without todos and wait for human approval.',
          };
        if (current && input.sourcePlan !== (current.sourcePlan ?? null))
          return {
            ok: false,
            reason: `source_plan_fixed: this ask's source plan is ${current.sourcePlan ?? 'null'}. Pass that value again.`,
          };
        if (current && input.desktopApps) return desktopAppRefusal;
        const desktop = input.desktopApps
          ? await resolveDesktopApps(input.desktopApps, controls.desktopAppName)
          : null;
        if (desktop && 'missing' in desktop)
          return {
            ok: false,
            reason: `app_not_found: no installed app has bundle id ${desktop.missing}. Use the bundleId desktop.access.request returned.`,
          };
        const apps = desktop ? desktopAppsLine(desktop.value) : undefined;
        const cardText = proposalText(input.request, input.sourcePlan, apps);
        if (!current) {
          const card = requireHumanCard(
            {
              text: [input.request, apps].filter(Boolean).join('\n\n'),
              kind: 'yesno',
            },
            settlement.language?.()
          );
          if ('reason' in card) return card.reason;
          const long = humanCardTooLong(cardText);
          if (long) return { ok: false, reason: long };
          return store.inTransaction(() => {
            const pending = store.matterProposals.listPendingMatterProposals(sessionId);
            const existing = store.findMatter(sessionId, origin, input.title, goalId);
            if (existing && desktop) return desktopAppRefusal;
            if (existing) return { ok: true, ask: existing, todos: family(existing) };
            const same = pending.find(
              (item) => item.title === input.title && item.goalId === goalId
            );
            if (same && same.sourcePlan !== input.sourcePlan)
              return refuseProposal(`source_plan_fixed: retry with ${same.sourcePlan ?? 'null'}.`);
            if (same && desktop) {
              const ids = (apps: typeof desktop.value = []) =>
                apps
                  .map(({ bundleId }) => bundleId)
                  .sort()
                  .join();
              if (ids(desktop.value) !== ids(same.desktopApps)) return desktopAppRefusal;
            }
            if (same) return proposalReceipt(same.questionId);
            const taken = neoMatterKeyRefusal(
              { ...input, projectId },
              [
                ...store.listOpenMatters().filter((ask) => ask.sessionId === sessionId),
                ...pending.map((item) => ({ ...item, id: item.questionId, proposal: true })),
              ],
              policies
            );
            if (taken) return { ok: false, reason: taken };
            const now = Date.now();
            const questionId = crypto.randomUUID();
            const question = {
              text: cardText,
              kind: 'yesno' as const,
              options: null,
              multiple: false,
              noLabel: input.noLabel ?? null,
              yesLabel: input.yesLabel ?? null,
            };
            openHumanCard(store, questionId, { sessionId }, question, now);
            store.matterProposals.writeMatterProposal({
              questionId,
              draft: {
                projectId,
                goalId,
                title: input.title,
                topic: input.topic ?? null,
                request: input.request,
                sourcePlan: input.sourcePlan,
                ...(desktop
                  ? { desktopApps: desktop.value.map((app) => ({ ...app, seen: 'all' })) }
                  : {}),
              },
            });
            return proposalReceipt(questionId);
          });
        }
        const matter = current;
        recorded.push(...family(matter));
        const records: string[] = [];
        const ids: (string | undefined)[] = [];
        const currentScope = priorMatter?.id === matter.id ? readScope : { ask: matter };
        const rows = drafts.map((todo) => recordedRow(todo, currentScope));
        if (drafts.some((todo, index) => !rows[index] && todo.named?.desktopControl === true))
          return DESKTOP_CONTROL_REFUSAL;
        for (const [index, todo] of drafts.entries()) {
          const row = rows[index];
          const after = todo.after.map((ref) =>
            typeof ref === 'number' ? (ref < index ? (ids[ref] ?? `#${ref}`) : `#${ref}`) : ref
          );
          const added = !row
            ? await recordNeoTodoAdmission(
                store,
                sessions,
                controls,
                store.getMatter(matter.id)!,
                { ...todo, after },
                policies
              )
            : { ok: true as const };
          if (!added.ok) return added;
          if (row && [...after].sort().join() !== [...(row.dependsOn ?? [])].sort().join())
            records.push(
              `after_ignored: "${row.title}" already exists; change what it waits for with neo.todo.edit.`
            );
          ids.push(row?.id ?? ('todo' in added ? added.todo?.id : undefined));
          if ('records' in added && added.records) records.push(...added.records);
        }
        const card = currentMatterProposal(matter.id, store.listQuestions(matter.id));
        if (card?.state === 'open') records.unshift(proposalCardRecord(card.id));
        return {
          ok: true,
          ask: store.getMatter(matter.id) ?? matter,
          todos: family(matter),
          ...(records.length ? { records } : {}),
        };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (input: Propose, caller: OperationCaller) => Promise<OpenReceipt>;

  const recordOutcome = (superpipe({})('neo.matter.outcome') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) =>
        caller.source === 'mcp'
          ? requireNeoMatterSession(caller, isNeoSession)
          : {
              reason: {
                ok: false as const,
                reason: 'neo_required: the owning Neo records the discussion outcome.',
              },
            },
      'caller',
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof Outcome>) => requireNeoOpenAsk(store.getMatter(input.askId)),
      'input',
      'result:outcome'
    )
    .pipe(
      (matter: NeoAsk, caller: OperationCaller) =>
        requireNeoMatterOwner(matter, caller, isNeoSession),
      ['outcome', 'caller'],
      'result:outcome'
    )
    .pipe(
      (matter: NeoAsk): Gate<NeoAsk> =>
        matter.focusedSession
          ? { value: matter }
          : {
              reason: {
                ok: false,
                reason: 'not_focused: this ask has no focused discussion session.',
              },
            },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (matter: NeoAsk, input: z.infer<typeof Outcome>): LegacyMatterReceipt => ({
        ok: true,
        ask: store.recordMatterOutcome(matter.id, input.outcome, Date.now()),
        todos: store.listTodos(matter.id),
      }),
      ['outcome', 'input'],
      'outcome'
    )
    .end('outcome') as (
    input: z.infer<typeof Outcome>,
    caller: OperationCaller
  ) => LegacyMatterReceipt | Rejection;

  const setTopic = (superpipe({})('neo.matter.topic') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireNeoMatterSession(caller, isNeoSession),
      'caller',
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof TopicInput>) => requireNeoOpenAsk(store.getMatter(input.askId)),
      'input',
      'result:outcome'
    )
    .pipe(
      (matter: NeoAsk, caller: OperationCaller) =>
        requireNeoMatterOwner(matter, caller, isNeoSession),
      ['outcome', 'caller'],
      'result:outcome'
    )
    .pipe(
      (matter: NeoAsk, input: z.infer<typeof TopicInput>): LegacyMatterReceipt => ({
        ok: true,
        ask: store.setMatterTopic(matter.id, input.topic, Date.now()),
        todos: store.listTodos(matter.id),
      }),
      ['outcome', 'input'],
      'outcome'
    )
    .end('outcome') as (
    input: z.infer<typeof TopicInput>,
    caller: OperationCaller
  ) => LegacyMatterReceipt | Rejection;

  const mergeTopic = (superpipe({})('neo.topic.merge') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireNeoMatterSession(caller, isNeoSession),
      'caller',
      'result:merged'
    )
    .pipe(
      (input: z.infer<typeof TopicMerge>) => ({
        ok: true as const,
        merged: store.mergeTopic(input.from, input.to),
      }),
      'input',
      'merged'
    )
    .end('merged') as (
    input: z.infer<typeof TopicMerge>,
    caller: OperationCaller
  ) => z.infer<typeof TopicMerged>;

  const refKey = (ref: WorkRef | null) =>
    ref ? JSON.stringify([ref.adapter, ref.id, ref.daemon ?? null]) : null;
  type MatterSettlementInput = Omit<z.infer<typeof Settle>, 'askId'> & { matterId: string };
  const settle = (superpipe({})('neo.matter.settle') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      async (input: MatterSettlementInput) => {
        const snapshot = await settlement.gateway.call(
          neoMatterSettlementReads,
          'snapshot',
          input.matterId
        );
        return requireNeoMatterSettlement(snapshot, input);
      },
      'input',
      'result:outcome'
    )
    .pipe(
      async (current: { matter: NeoAsk; todos: NeoTodo[] }, input: MatterSettlementInput) => {
        const gap =
          input.status === 'done'
            ? neoAskPlanGap(input.matterId, await store.read('listFamilyTodos', input.matterId))
            : null;
        return gap ? { reason: { ok: false as const, reason: gap.reason } } : { value: current };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (
        { todos }: { todos: NeoTodo[] },
        input: MatterSettlementInput
      ): Promise<LegacyMatterReceipt | Rejection> => {
        const failed: string[] = [];
        const stopped: string[] = [];
        const swept = new Map<string, string | null>();
        for (const todo of todos) {
          const context = await sessions.read('stopContext', todo.id);
          swept.set(todo.id, refKey(context?.ref ?? null));
          const failure = await controls.stop(todo);
          if (failure) failed.push(`${todo.title}: ${failure}`);
          else if (context?.ref && !context.adopted) stopped.push(todo.title);
        }
        if (failed.length) {
          const current = await settlement.gateway.call(
            neoMatterSettlementReads,
            'snapshot',
            input.matterId
          );
          if ('ok' in current) return current;
          return {
            ok: false,
            reason: `${failed.join(' ')}; the ask is still open${
              stopped.length ? ` (stopped: ${stopped.join(', ')})` : ''
            }, and those sessions may still run.`,
          };
        }
        const fresh = await settlement.gateway.call(
          neoMatterSettlementReads,
          'snapshot',
          input.matterId
        );
        if ('ok' in fresh) return fresh;
        const family = await store.read('listFamilyTodos', input.matterId);
        const late = input.status === 'done' ? neoAskPlanGap(input.matterId, family) : null;
        if (late) return { ok: false, reason: late.reason };
        const committed = await settlement.gateway.call(
          neoMatterSettlementWrites,
          'settle',
          { ...input, todosVersion: neoMatterTodosVersion(family) },
          Date.now()
        );
        if (!committed.ok) return committed;
        const { refs, matter, ...receipt } = committed;
        settlement.changed();
        for (const { todoId, ref } of refs) {
          const todo = receipt.todos.find((todo) => todo.id === todoId);
          if (todo && ref && swept.get(todoId) !== refKey(ref)) await controls.stop(todo);
        }
        return { ...receipt, ask: matter };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: MatterSettlementInput,
    caller: OperationCaller
  ) => Promise<LegacyMatterReceipt | Rejection>;

  const merge = defineOperation({
    name: 'neo.topic.merge',
    description: neoToolDescription('neo.topic.merge'),
    inputSchema: TopicMerge,
    resultSchema: TopicMerged,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute: async (input, caller) => mergeTopic(input, caller),
  });
  return [
    defineOperation({
      name: 'neo.matter.propose',
      description: neoToolDescription('neo.matter.propose'),
      inputSchema: z.union([Revise, Open]),
      resultSchema: matterSchema(OpenResult),
      policy: {
        safetyClass: 'mutate',
        roles: ['neo', 'workflow_worker', 'direct_task_worker', 'long_term_agent'],
      },
      execute: async (input, caller) => {
        const result = await open(input, caller);
        return toMatter(result.ok && 'ask' in result ? await present(result) : result);
      },
    }),
    defineOperation({
      name: 'neo.matter.outcome',
      description: neoToolDescription('neo.matter.outcome'),
      inputSchema: Outcome.omit({ askId: true }).extend({ matterId: Text }),
      resultSchema: matterSchema(LegacyMatterResult),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async ({ matterId, ...input }, caller) =>
        toMatter(await present(await recordOutcome({ ...input, askId: matterId }, caller))),
    }),
    defineOperation({
      name: 'neo.matter.topic',
      description: neoToolDescription('neo.matter.topic'),
      inputSchema: TopicInput.omit({ askId: true }).extend({ matterId: Text }),
      resultSchema: matterSchema(LegacyMatterResult),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async ({ matterId, ...input }, caller) =>
        toMatter(await present(await setTopic({ ...input, askId: matterId }, caller))),
    }),
    defineOperation({
      name: 'neo.matter.settle',
      description: neoToolDescription('neo.matter.settle'),
      inputSchema: Settle.omit({ askId: true }).extend({ matterId: Text }),
      resultSchema: matterSchema(LegacyMatterResult),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) => toMatter(await present(await settle(input, caller))),
    }),
    merge,
  ];
}
