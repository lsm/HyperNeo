import { withMatterSettlement } from './goal-ask-link.ts';
import { matterSchema, matterText, toMatter } from './matter-operation.ts';
import { findNeoMatterByKey, proposalCardRecord } from './proposal.ts';
import { neoProposalCard } from './proposal-text.ts';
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
import {
  DESKTOP_CONTROL_REFUSAL,
  planNeoTodoDestination,
  recordNeoTodoAdmission,
} from './todo-add-operation.ts';
import { neoImplementationKinds, neoTodoWorkRefusal } from './todo-work.ts';
import {
  DesktopAppsSchema,
  DesktopSitesSchema,
  desktopAppNames,
  resolveDesktopApps,
  sameDesktopScope,
  withDesktopSites,
} from '../desktop/app-scope.ts';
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
  title: matterText.shape.title,
  topic: NeoTopicPick.optional(),
  request: matterText.shape.request,
  yesLabel: Text.max(24).optional(),
  noLabel: Text.max(24).optional(),
  projectId: Text.nullable().optional(),
  goalId: Text.nullable().optional(),
  replaces: Text.optional().describe('An open proposal card from this session to replace.'),
  sourcePlan: Text.max(300)
    .nullable()
    .describe(
      'Required. A link (at most 300 characters) for a plan written elsewhere that this ask carries out, or null when there is none. The card shows it and counts it toward its 400 characters. With a source plan, the first todo is a plan todo whose evidence is that plan, and every other todo lists it in after.'
    ),
  todos: z.array(NeoTodoDraftSchema).max(20).default([]),
  desktopApps: DesktopAppsSchema.optional().describe(
    'Bundle ids of the apps on this Mac the work will drive. The card lists their names; after yes, each todo you add may claim some of them in its own desktopApps.'
  ),
  desktopSites: DesktopSitesSchema.optional().describe(
    'Exact HTTPS origins, such as https://shop.example, the browser in desktopApps will act on. The card lists them beside the browser.'
  ),
});

const Outcome = z.object({ askId: Text, outcome: Text.max(4000) });

const TopicInput = z.object({ askId: Text, topic: NeoTopicPick });
const DoneWhenInput = z.object({ askId: Text, doneWhen: Text.max(2000).nullable() });
const TopicMerge = z.object({ from: NeoTopicFrom, to: NeoTopicPick });
const TopicMerged = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), merged: z.number() }),
]);

const Settle = z.object({
  askId: Text,
  status: z.enum(['done', 'dropped']),
  outcome: Text.max(500),
  noChangeNeeded: z.array(Text).min(1).optional(),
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
  const found = findNeoMatterByKey(draft, open, packs);
  return found
    ? `ask_open: "${found.matter.title}" (${found.matter.id}) is already open for ${found.key}. ${found.matter.proposal ? 'Wait for the proposal button or replace that card.' : 'Add the todos to that ask with neo.todo.add; open another only after it is settled.'}`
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
  settlement: { gateway: DbGateway; changed(): void; language?(): LanguageSetting | undefined }
) {
  const present = async (result: LegacyMatterReceipt | Rejection) =>
    result.ok ? { ...result, todos: await project(result.todos) } : result;
  const open = (superpipe({})('neo.matter.propose') as PipelineAPI)
    .input(['input', 'caller'])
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
      async (
        context: { sessionId: string; projectId: string | null; goalId: string | null },
        input: z.infer<typeof Open>
      ) => ({
        ...context,
        priorMatter: input.todos.length
          ? await store.read('proposalTodoMatter', context.sessionId, input.title, context.goalId)
          : null,
      }),
      ['outcome', 'input'],
      'proposalFacts'
    )
    .pipe(
      (facts: { priorMatter: NeoAsk | null }, input: z.infer<typeof Open>) =>
        input.todos.length && !facts.priorMatter
          ? {
              reason: {
                ok: false as const,
                reason:
                  'proposal_todos: open the proposal without todos and wait for human approval.',
              },
            }
          : { value: facts },
      ['proposalFacts', 'input'],
      'result:outcome'
    )
    .pipe(
      (context: { sessionId: string }, input: z.infer<typeof Open>, caller: OperationCaller) =>
        input.todos.length && caller.role !== 'neo'
          ? {
              reason: refuseProposal(
                'not_owned: only Neo adds todos to this matter. Report the work to Neo instead.'
              ),
            }
          : { value: context },
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (
        {
          sessionId,
          projectId,
          goalId,
          priorMatter,
        }: {
          sessionId: string;
          projectId: string | null;
          goalId: string | null;
          priorMatter: NeoAsk | null;
        },
        input: z.infer<typeof Open>
      ): Promise<OpenReceipt> => {
        const policies = packs();
        const origin = null;
        const recorded = priorMatter ? await store.read('proposalTodos', priorMatter.id) : [];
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
            todos: recorded,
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
        const existing = priorMatter?.parentId
          ? await store.read('listFamilyTodos', priorMatter.id)
          : recorded;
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
        const refreshed = priorMatter ? await store.read('proposalReceipt', priorMatter.id) : null;
        const current = refreshed
          ? refreshed.ask
          : await store.read('findMatter', sessionId, origin, input.title, goalId);
        if (priorMatter && !current) return { ok: false, reason: 'not_found: no such ask.' };
        if (
          input.todos.length &&
          (!current || (current.status === 'open' && refreshed?.hasQuestion))
        )
          return {
            ok: false,
            reason: 'proposal_todos: open the proposal without todos and wait for human approval.',
          };
        if (current && !input.replaces && input.sourcePlan !== (current.sourcePlan ?? null))
          return {
            ok: false,
            reason: `source_plan_fixed: this ask's source plan is ${current.sourcePlan ?? 'null'}. Pass that value again.`,
          };
        if (current && !input.replaces && (input.desktopApps || input.desktopSites))
          return desktopAppRefusal;
        const resolved = input.desktopApps
          ? await resolveDesktopApps(input.desktopApps, controls.desktopAppName)
          : null;
        if (resolved && 'reason' in resolved) return { ok: false, reason: resolved.reason };
        if (resolved && 'missing' in resolved)
          return {
            ok: false,
            reason: `app_not_found: no installed app has bundle id ${resolved.missing}. Use the bundleId desktop.access.request returned.`,
          };
        const desktop =
          resolved || input.desktopSites
            ? withDesktopSites(resolved?.value ?? [], input.desktopSites)
            : null;
        if (desktop && 'reason' in desktop) return { ok: false, reason: desktop.reason };
        const proposal = neoProposalCard(
          input.request,
          input.sourcePlan,
          desktop && desktopAppNames(desktop.value)
        );
        if (!current || input.replaces) {
          const card = requireHumanCard(
            { text: input.request, kind: 'yesno' },
            settlement.language?.()
          );
          if ('reason' in card) return card.reason;
          const long = humanCardTooLong(proposal.text);
          if (long) return { ok: false, reason: long };
          return store.inTransaction(() => {
            const allPending = store.matterProposals.listPendingMatterProposals(sessionId);
            const replaced = input.replaces ? store.getQuestion(input.replaces) : null;
            if (input.replaces) {
              if (!replaced) return refuseProposal(`not_found: no question ${input.replaces}.`);
              if (replaced.sessionId !== sessionId)
                return refuseProposal('other_session: this card belongs to another session.');
              if (replaced.state !== 'open')
                return refuseProposal(`question_closed: this question is ${replaced.state}.`);
              if (!allPending.some(({ questionId }) => questionId === replaced.id))
                return refuseProposal(
                  'human_decision_required: replace only an open proposal card.'
                );
            }
            const existing = store.findMatter(sessionId, origin, input.title, goalId);
            if (existing && desktop) return desktopAppRefusal;
            if (existing)
              return { ok: true, ask: existing, todos: store.proposalTodos(existing.id) };
            const pending = allPending.filter(({ questionId }) => questionId !== replaced?.id);
            const same = pending.find(
              (item) => item.title === input.title && item.goalId === goalId
            );
            if (same && same.sourcePlan !== input.sourcePlan)
              return refuseProposal(`source_plan_fixed: retry with ${same.sourcePlan ?? 'null'}.`);
            if (
              same &&
              (desktop || same.desktopApps?.some((app) => app.sites)) &&
              !sameDesktopScope(desktop?.value, same.desktopApps)
            )
              return desktopAppRefusal;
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
              ...proposal,
              kind: 'yesno' as const,
              options: null,
              multiple: false,
              noLabel: input.noLabel ?? null,
              yesLabel: input.yesLabel ?? null,
            };
            if (replaced) {
              if (!replaceHumanCard(store, replaced, questionId, question, now))
                return { ok: false, reason: 'question_closed: this question is no longer open.' };
            } else openHumanCard(store, questionId, { sessionId }, question, now);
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
        if (refreshed) recorded.push(...refreshed.todos);
        const records: string[] = [];
        const ids: (string | undefined)[] = [];
        const currentScope = priorMatter?.id === matter.id ? readScope : { ask: matter };
        const rows = drafts.map((todo) => recordedRow(todo, currentScope));
        if (drafts.some((todo, index) => !rows[index] && todo.named?.desktopControl === true))
          return DESKTOP_CONTROL_REFUSAL;
        const own = new Set(
          recorded.filter((todo) => todo.askId === matter.id).map((todo) => todo.id)
        );
        for (const [index, todo] of drafts.entries()) {
          const after = todo.after.flatMap((ref) =>
            typeof ref === 'number' ? (rows[ref]?.id ?? []) : ref
          );
          const followsBatch = after.length < todo.after.length;
          if (rows[index] || (followsBatch && after.every((id) => own.has(id)))) continue;
          const planned = await planNeoTodoDestination(store, {
            sessionId,
            title: todo.title,
            askId: matter.id,
            after,
          });
          if ('reason' in planned) return planned.reason;
        }
        for (const [index, todo] of drafts.entries()) {
          const row = rows[index];
          const after = todo.after.map((ref) =>
            typeof ref === 'number' ? (ref < index ? (ids[ref] ?? `#${ref}`) : `#${ref}`) : ref
          );
          const placement = row
            ? null
            : await planNeoTodoDestination(store, {
                sessionId,
                title: todo.title,
                askId: matter.id,
                after,
              });
          if (placement && 'reason' in placement) return placement.reason;
          const added = placement
            ? await recordNeoTodoAdmission(
                store,
                sessions,
                controls,
                { placement: placement.value },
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
        const receipt = await store.read('proposalReceipt', matter.id);
        if (receipt.cardId) records.unshift(proposalCardRecord(receipt.cardId));
        return {
          ok: true,
          ask: receipt.ask ?? matter,
          todos: receipt.todos,
          ...(records.length ? { records } : {}),
        };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Open>,
    caller: OperationCaller
  ) => Promise<OpenReceipt>;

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
      async (input: z.infer<typeof Outcome>) =>
        requireNeoOpenAsk(await store.read('getMatter', input.askId)),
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
      async (
        matter: NeoAsk,
        input: z.infer<typeof Outcome>
      ): Promise<LegacyMatterReceipt | Rejection> => {
        const receipt = await store.saveFocusedOutcome(matter, input.outcome, Date.now());
        if (receipt) return { ok: true, ...receipt };
        const current = requireNeoOpenAsk(await store.read('getMatter', matter.id));
        return 'reason' in current
          ? current.reason
          : { ok: false, reason: 'ask_changed: retry the discussion outcome.' };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof Outcome>,
    caller: OperationCaller
  ) => Promise<LegacyMatterReceipt | Rejection>;

  const setTopic = (superpipe({})('neo.matter.topic') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireNeoMatterSession(caller, isNeoSession),
      'caller',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof TopicInput>) =>
        requireNeoOpenAsk(await store.read('getMatter', input.askId)),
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
      async (
        matter: NeoAsk,
        input: z.infer<typeof TopicInput>
      ): Promise<LegacyMatterReceipt | Rejection> => {
        const receipt = await store.editMatter(matter, 'topic', input.topic, Date.now());
        if (!receipt) {
          const current = requireNeoOpenAsk(await store.read('getMatter', matter.id));
          return 'reason' in current
            ? current.reason
            : { ok: false, reason: 'ask_changed: retry the topic edit.' };
        }
        return { ok: true, ...receipt };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof TopicInput>,
    caller: OperationCaller
  ) => Promise<LegacyMatterReceipt | Rejection>;

  const setDoneWhen = (superpipe({})('neo.matter.doneWhen') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireNeoMatterSession(caller, isNeoSession),
      'caller',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof DoneWhenInput>) =>
        requireNeoOpenAsk(await store.read('getMatter', input.askId)),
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
      async (
        matter: NeoAsk,
        input: z.infer<typeof DoneWhenInput>
      ): Promise<LegacyMatterReceipt | Rejection> => {
        const receipt = await store.editMatter(matter, 'done_when', input.doneWhen, Date.now());
        if (!receipt) {
          const current = requireNeoOpenAsk(await store.read('getMatter', matter.id));
          return 'reason' in current
            ? current.reason
            : { ok: false, reason: 'ask_changed: retry the goal edit.' };
        }
        return { ok: true, ...receipt };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome') as (
    input: z.infer<typeof DoneWhenInput>,
    caller: OperationCaller
  ) => Promise<LegacyMatterReceipt | Rejection>;

  const mergeTopic = (superpipe({})('neo.topic.merge') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => requireNeoMatterSession(caller, isNeoSession),
      'caller',
      'result:merged'
    )
    .pipe(
      async (input: z.infer<typeof TopicMerge>) => ({
        ok: true as const,
        merged: await store.mergeTopic(input.from, input.to),
      }),
      'input',
      'merged'
    )
    .endAsync('merged') as (
    input: z.infer<typeof TopicMerge>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof TopicMerged>>;

  const refKey = (ref: WorkRef | null) =>
    ref ? JSON.stringify([ref.adapter, ref.id, ref.daemon ?? null]) : null;
  type MatterSettlementInput = Omit<z.infer<typeof Settle>, 'askId'> & { matterId: string };
  const doneMatterGap = (
    { status, matterId, noChangeNeeded }: MatterSettlementInput,
    family: readonly NeoTodo[],
    implementationKinds: ReadonlySet<string>
  ) =>
    status === 'done'
      ? neoAskPlanGap(matterId, family, { noChangeNeeded, implementationKinds })
      : null;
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
        const family =
          input.status === 'done' ? await store.read('listFamilyTodos', input.matterId) : [];
        const gap = doneMatterGap(input, family, neoImplementationKinds(packs()));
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
        const late = doneMatterGap(input, family, neoImplementationKinds(packs()));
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
      inputSchema: Open,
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
      name: 'neo.matter.doneWhen',
      description: neoToolDescription('neo.matter.doneWhen'),
      inputSchema: DoneWhenInput.omit({ askId: true }).extend({ matterId: Text }),
      resultSchema: matterSchema(LegacyMatterResult),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async ({ matterId, ...input }, caller) =>
        toMatter(await present(await setDoneWhen({ ...input, askId: matterId }, caller))),
    }),
    defineOperation({
      name: 'neo.matter.settle',
      description: neoToolDescription('neo.matter.settle'),
      inputSchema: Settle.omit({ askId: true }).extend({ matterId: Text }),
      resultSchema: matterSchema(LegacyMatterResult),
      policy: { safetyClass: 'mutate', roles: ['neo'] },
      execute: async (input, caller) =>
        toMatter(
          await present(
            await withMatterSettlement(store, input.matterId, () => settle(input, caller))
          )
        ),
    }),
    merge,
  ];
}
