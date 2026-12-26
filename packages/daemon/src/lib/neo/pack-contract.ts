import type { ArtifactProjection } from '@hyperneo/shared/types/artifact-file';
import type {
  NeoLine,
  NeoLineRanking,
  NeoLineScope,
  RoutingDraft,
  routingRecord,
} from '@hyperneo/shared/usage-routing';
import type { NeoWorkGoal } from '@hyperneo/shared/types/neo-snapshot';
import type {
  NeoAsk,
  NeoQuestion,
  NeoStatusCode,
  NeoTodo,
  NeoTodoCheck,
} from '@hyperneo/shared/types/neo-ask';
import type { NeoDriverTarget, NeoTodoAddTarget, NeoTodoTarget } from './driver-work.ts';
import type { OperationOutcome } from '../operations/invoke.ts';
import type { WorkExecutionPreparation } from '../drivers/start-preparation.ts';
import type { WorkRef } from '../drivers/types.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import type { NeoStatusLine } from './status-codes.ts';
import type { OperationDefinition } from '../operations/registry.ts';
import type { DescribedRunner } from 'superpipe';
import type { NeoAttentionEvent, NeoAttentionKind } from './attention/decide.ts';
import type { NeoStepFacts } from './attention/owner.ts';

export interface NeoPackBrief {
  id: string;
  describe: string;
  guidance?: string;
  skill?: string;
  alwaysEnabled?: boolean;
}

export interface NeoTodoCheckResult {
  done: boolean;
  evidence: string | null;
  canPinPlanUrl?: true;
  failed?: string;
  blocked?: { reason: string; nextAction: string };
}

export type NeoTodoJudgement =
  | { state: 'done'; evidence: string | null; completesStandalonePlan?: true }
  | { state: 'failed'; reason: string }
  | { state: 'blocked'; reason: string }
  | { state: 'no_opinion' };

export interface NeoTodoFactJudge<Facts = unknown> {
  readFacts(todo: NeoTodo): Promise<Facts>;
  judge(todo: NeoTodo, facts: Facts): NeoTodoJudgement;
}

export type NeoTodoRepositoryDraft = Pick<NeoTodo, 'check' | 'named'> & {
  id?: string;
  target?: NeoDriverTarget | NeoTodoAddTarget | null;
};
export type NeoTodoPolicyScope = {
  workerRemotes?: readonly string[];
  edit?: true;
  ask: Pick<NeoAsk, 'id'> | null;
  todo?: Pick<NeoTodo, 'id' | 'check'> | null;
  start?: true;
};

export type NeoTodoWaitResult =
  | 'pending'
  | { url: string; merged: true; event?: string }
  | { url: string; merged: false; reason: string };

export type NeoPlanReadiness =
  | {
      ready: true;
      revision: string;
      merged?: true;
      manual?: true;
      preview?: () => Promise<ArtifactProjection>;
      review?: NeoStatusLine;
    }
  | { reason: string; terminal?: true; review?: NeoStatusLine | null };

export type NeoTodoCheckPeer = Pick<NeoTodo, 'id' | 'state' | 'check' | 'title'>;

export type NeoPackStuck = { since: number; detail: string };

export interface NeoTodoPack {
  wait?: {
    accepts(condition: NeoTodoCheck, todoId: string): boolean;
    read(condition: NeoTodoCheck, todoId: string): Promise<NeoTodoWaitResult | null>;
    fromWorkerReport?(reason: string): NeoTodoCheck | null;
  };
  schema(db: Database): void;
  writerAdd?: true;
  plan?: {
    ready(todo: NeoTodo, purpose?: 'signoff'): Promise<NeoPlanReadiness>;
    consentNeeded(todo: NeoTodo): boolean | Promise<boolean>;
    breakdownBrief?(todo: NeoTodo, revision: string): string | Promise<string>;
  };
  planConsentNeeded?(todo: NeoTodo): boolean;
  planRevision?(todo: NeoTodo): { revision: string | null; merged: boolean };
  planFacts?(todo: NeoTodo, steps: readonly NeoTodo[]): Promise<string | null>;
  check(todo: NeoTodo, context?: { readOnly: true }): Promise<NeoTodoCheckResult | null>;
  checkStandalone?(check: NeoTodoCheck, questionId: string): Promise<NeoTodoCheckResult | null>;
  supportsStandaloneCheck?(check: NeoTodoCheck): boolean;
  statusLines?(todos: readonly NeoTodo[]): Promise<ReadonlyMap<string, NeoStatusLine>>;
  repository?(draft: NeoTodoRepositoryDraft, scope?: NeoTodoPolicyScope): string | null;
  openPr?(todoId: string): Promise<string | null>;
  waiting?(todos: readonly NeoTodo[]): Promise<ReadonlySet<string>>;
  parked?(todos: readonly NeoTodo[]): Promise<ReadonlySet<string>>;
  stuck?(todos: readonly NeoTodo[], now: number): Promise<ReadonlyMap<string, NeoPackStuck>>;
  doneWhen?(check: NeoTodoCheck): string | null;
  addUrls?(todo: NeoTodo, urls: readonly string[]): NeoTodoCheck | null;
  refuse?(
    draft: Pick<NeoTodo, 'check' | 'instruction'> &
      Partial<NeoTodoRepositoryDraft> & { boundWorker?: boolean },
    peers?: readonly NeoTodoCheckPeer[],
    scope?: NeoTodoPolicyScope
  ): string | null;
  record?(
    draft: Pick<NeoTodo, 'check' | 'instruction'> & { id?: string },
    peers?: readonly NeoTodoCheckPeer[]
  ): string | null;
}

export async function readNeoTodoStatusLines(
  todos: readonly NeoTodo[],
  packs: readonly NeoPack[]
): Promise<ReadonlyMap<string, NeoStatusLine>> {
  const lines = await Promise.all(
    packs.map(async (pack) => {
      const own = todos.filter((todo) => todo.check?.pack === pack.id);
      return own.length ? [...((await pack.todos?.statusLines?.(own)) ?? [])] : [];
    })
  );
  return new Map(lines.flat());
}

export function neoAcceptsTodoWait(packs: readonly NeoPack[], condition: NeoTodoCheck, id: string) {
  return packs.find((pack) => pack.id === condition.pack)?.todos?.wait?.accepts(condition, id);
}

export function neoTodoRepository(
  draft: NeoTodoRepositoryDraft,
  packs: readonly { todos?: Pick<NeoTodoPack, 'repository'> }[],
  scope: NeoTodoPolicyScope
): string | null {
  return packs.map((pack) => pack.todos?.repository?.(draft, scope)).find(Boolean) ?? null;
}

export type NeoPackPreferenceLabel = { en: string; 'zh-Hans': string };

export type NeoRoutingRefusal = { reason: string; retryAt?: number };
type WorkerStartExclusions = { value: readonly WorkRef[] } | { reason: string };
export type NeoWorkerTargetDecision =
  { value: NeoTodoTarget | null; note?: string } | { reason: string };

export interface NeoPackPreferenceDeclaration {
  label: NeoPackPreferenceLabel;
  question?: NeoPackPreferenceLabel;
  valueLabels: Record<string, NeoPackPreferenceLabel>;
  valueDescriptions?: Record<string, NeoPackPreferenceLabel>;
  scope: 'global' | 'repo' | 'project';
  type:
    | { kind: 'enum'; values: readonly string[] }
    | { kind: 'boolean' }
    | { kind: 'number'; min?: number; max?: number }
    | { kind: 'globs' }
    | { kind: 'repositories' }
    | { kind: 'text' }
    | { kind: 'login' }
    | { kind: 'routes' }
    | { kind: 'modelTiers' }
    | { kind: 'lineRules' }
    | { kind: 'holdRules' }
    | { kind: 'effortPolicy' };
  default: unknown;
  ask: string;
  askWhen?: { key: string; equals: unknown };
}

export {
  type NeoLine,
  type NeoLineRanking,
  type NeoLineScope,
  THIS_MACHINE,
} from '@hyperneo/shared/usage-routing';
export type NeoWorkKind = {
  id: string;
  label: NeoPackPreferenceLabel;
  estimate: 'files' | 'steps' | 'none';
  implementsChange?: true;
};

export type NeoTrackerOwner = { kind: 'ask' | 'todo'; ask: NeoAsk; todo?: NeoTodo };
export type NeoTrackerItem = { home: string; title: string; body: string; marker: string };
export type NeoTrackerHomes = ReadonlyMap<string, string | null>;
export interface NeoTrackerAdapter {
  id: string;
  homes(owners: readonly NeoTrackerOwner[]): Promise<NeoTrackerHomes>;
  create(item: NeoTrackerItem): Promise<{ ref: string } | { reason: string }>;
  find(marker: string, home: string): Promise<string | null>;
  link(parent: string, child: string): Promise<true | { reason: string }>;
  close(ref: string, outcome: 'completed' | 'not_planned'): Promise<true | { reason: string }>;
}

export type NeoPackOperation = OperationDefinition & {
  readonly pipelineRunner?: DescribedRunner;
};

type NeoPlanSignoffRequest = { kind: 'planSignoff'; todo: NeoTodo; revision: string };

export type NeoPlanSignoffPolicy = ArtifactProjection & {
  kind: 'planSignoff';
  retireWhen: NeoTodoCheck;
  design: string;
};

export type NeoCardPolicyRequest =
  | NeoPlanSignoffRequest
  | {
      kind: 'open';
      todos?: readonly NeoTodo[];
      proposal: {
        text?: string;
        document?: string;
        options?: readonly string[];
        details?: Record<string, string>;
        nonApprovalPurpose?: string;
        signoff?: boolean;
        designScope?: boolean;
        kind: NeoQuestion['kind'];
        intent?: Pick<NeoTodoCheck, 'pack' | 'kind'>;
        buttonOnly?: boolean;
        confirm?: unknown;
        archive?: unknown;
        retireWhen?: NeoTodoCheck;
        askId?: string;
        todoId?: string;
        input?: string;
      };
    }
  | { kind: 'answer' | 'sweep'; question: NeoQuestion }
  | { kind: 'withdraw'; question: NeoQuestion; messageId?: string };

export type NeoCardPolicyRejection = { kind: 'reject'; reason: string; retire?: true };

export type NeoCardPolicyDecision =
  | NeoPlanSignoffPolicy
  | { kind: 'scope'; askId: string; todoId: string }
  | { kind: 'verify'; key: string; verify: () => Promise<NeoCardPolicyRejection | null> }
  | {
      kind: 'standalone';
      match: (question: NeoQuestion) => 'reuse' | 'retire' | null;
      verify: () => Promise<NeoCardPolicyRejection | null>;
    }
  | NeoCardPolicyRejection
  | { kind: 'withdraw' };

export type NeoTodoWorkAccount = {
  size?: { files: number; lines: number; testLines: number };
  rework?: Readonly<Record<string, number>>;
};

type NeoPackRow = Record<string, string | number | null>;

export interface NeoPack extends NeoPackBrief, Partial<NeoTodoFactJudge> {
  readWorkAccounts?(todos: readonly NeoTodo[]): Promise<ReadonlyMap<string, NeoTodoWorkAccount>>;
  buttonOnlyCard?(question: NeoQuestion): boolean | Promise<boolean>;
  readonly systemCards?: NeoSystemCards;
  checkCard?(
    proposal: Extract<NeoCardPolicyRequest, { kind: 'open' }>['proposal']
  ): Promise<string | null>;
  cardPolicy?(request: NeoCardPolicyRequest): NeoCardPolicyDecision | null;
  forgetRepositories?(repos: readonly string[]): void;
  operations?: readonly NeoPackOperation[];
  preferences?: Record<string, NeoPackPreferenceDeclaration>;
  workKinds?: readonly NeoWorkKind[];
  shippedTodos?(todoIds: readonly string[]): Promise<readonly string[]>;
  rankLines?(
    kind: string,
    candidates: readonly NeoLine[],
    scope: NeoLineScope
  ): NeoLineRanking | Promise<NeoLineRanking>;
  routeLines?(kind: string, scope: NeoLineScope): readonly NeoLine[];
  rankStart?(input: {
    draft: RoutingDraft;
    target: Extract<NeoTodoTarget, { verb: 'start' }>;
    scope: NeoLineScope;
    providerNamed?: boolean;
  }): Promise<
    | {
        provider: string;
        model: string;
        effort: string;
        rankingId: string;
        warning?: string;
        place?: Extract<NeoTodoTarget, { verb: 'start' }>['place'];
      }
    | NeoRoutingRefusal
  >;
  routingFor?(input: {
    rankingId?: string;
    draft: RoutingDraft;
    target: Parameters<typeof routingRecord>[1];
  }): ReturnType<typeof routingRecord>;
  todos?: NeoTodoPack;
  matterKey?(): (matter: Pick<NeoAsk, 'title' | 'request' | 'projectId'>) => string | null;
  tracker?: NeoTrackerAdapter;
  linkExists?(url: string): Promise<boolean | null>;
  sweep?(now: number): Promise<void>;
  finishedWorktreeOwners?(): Promise<readonly WorkRef[]>;
  attention?: {
    kinds: readonly NeoAttentionKind[];
    scan?(
      now: number,
      waiting: readonly { todo: NeoTodo; facts: Pick<NeoStepFacts, 'worker'> }[]
    ): Promise<readonly NeoAttentionEvent[]>;
  };
  stats?(now: number): Record<string, number> | Promise<Record<string, number>>;
  snapshotRows?(
    repos: readonly string[] | null,
    now: number,
    openTodoIds: readonly string[]
  ): NeoPackRow[] | Promise<NeoPackRow[]>;
  workerRules?: string;
  workerContext?(todo: NeoTodo): string | null;
  workerTemplate?(todo: NeoTodo): string | undefined;
  workerTemplateBrief?(todo: NeoTodo): string;
  workerTemplateContext?(template: string): string | null;
  workerStartExclusions?(todo: NeoTodo): WorkerStartExclusions | Promise<WorkerStartExclusions>;
  workerTarget?(
    todo: NeoTodo,
    target: NeoTodoTarget,
    status: (ref: WorkRef) => Promise<OperationOutcome>
  ): Promise<NeoWorkerTargetDecision>;
  workerTargetRefused?(todo: NeoTodo): void | Promise<void>;
  workerStartBrief?(
    instruction: string,
    parameters?: Record<string, unknown>
  ): string | Promise<string>;
  workerBrief?(
    instruction: string,
    identity: {
      model: string | null;
      effort: string | null;
      harness: string;
    },
    todo?: NeoTodoRepositoryDraft & { askId: string }
  ): string;
  workGoal?(
    instruction: string,
    goal: NeoWorkGoal | null,
    todo?: NeoTodoRepositoryDraft & { askId: string },
    reply?: string
  ): string;
  preparationPerRoundFields?: readonly string[];
  roles?: Record<string, { shareWith?: readonly string[] }>;
  prepareExecution?: NeoExecutionPreparation;
  instructions(): string | null;
}

export type NeoExecutionPreparation = WorkExecutionPreparation;

export type NeoSystemCard = Pick<
  NeoQuestion,
  'cause' | 'text' | 'todos' | 'options' | 'todoId' | 'subject'
>;
export type NeoSystemCardCodes = { textCodes?: NeoStatusCode[]; optionCodes?: NeoStatusCode[] };
export type NeoSystemCards = Readonly<
  Record<
    string,
    {
      codes(
        card: NeoSystemCard,
        family: readonly Pick<NeoTodo, 'id' | 'title'>[]
      ): NeoSystemCardCodes;
    }
  >
>;

export interface NeoPackRuntime {
  packs: NeoPack[];
  defaults: readonly string[];
  operations: readonly OperationDefinition[];
}
