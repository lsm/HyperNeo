import superpipe, { type PipelineAPI } from 'superpipe';
import type { ModelInfo } from '../models.ts';
import { fitThinking, THINKING } from '../thinking.ts';
import {
  type NeoLine,
  type NeoLineRanking,
  names,
  boundedEffort,
  modelAllowed,
  type RankInput,
  rankLines,
  routeFor,
} from './rank.ts';

const table = {
  small: { tiers: ['cheap', 'standard', 'strong'], effort: 'low' },
  medium: { tiers: ['standard', 'strong', 'cheap'], effort: 'medium' },
  large: { tiers: ['strong', 'standard', 'cheap'], effort: 'high' },
} as const;
type Size = keyof typeof table;
export const sizeEffort = (size: Size) => table[size].effort;
export type Task = {
  harderFrom?: Size;
  estimate?: { files: number; lines: number; testLines?: number } | { steps: number };
  plan?: boolean;
  producesFollowUp?: boolean;
};
export function taskSize(
  kind: string,
  estimate: Task['estimate'],
  flags: Task
): { size: Size; rule: string } {
  const large = (rule: string) => ({ size: 'large' as const, rule });
  if (flags.harderFrom)
    return { size: flags.harderFrom === 'small' ? 'medium' : 'large', rule: 'harder' };
  if (!estimate || kind === 'investigate' || kind === 'research')
    return { size: 'medium', rule: 'default' };
  if (kind === 'design') return large(kind);
  if (flags.plan) return large('plan');
  if (flags.producesFollowUp) return large('producesFollowUp');
  if ('files' in estimate) {
    if (estimate.files >= 4) return large('files>=4');
    if (estimate.lines > 150) return large('lines>150');
    if (estimate.files <= 1 && estimate.lines <= 50)
      return { size: 'small', rule: 'files<=1,lines<=50' };
  } else {
    if (estimate.steps >= 6) return large('steps>=6');
    if (estimate.steps <= 2) return { size: 'small', rule: 'steps<=2' };
  }
  return { size: 'medium', rule: 'default' };
}

export type ModelTier = { provider: string; model: string; tier: NonNullable<ModelInfo['tier']> };
type Model = Pick<ModelInfo, 'provider' | 'id' | 'tier' | 'effortLevels' | 'codexReasoning'> & {
  alias?: string;
  daemon?: string;
  external?: boolean;
  selector?: string;
};
export type Choice = RankInput &
  Task & {
    models: readonly Model[];
    tiers?: readonly (ModelTier & { id?: string })[];
    checks?: ReadonlyMap<string, boolean>;
    retainAlternatives?: boolean;
  };
type Proposal = { line: NeoLine; catalogId: string; position: number; check?: string };

function proposeLine(line: NeoLine, size: Size, input: Choice): Proposal[] {
  if (line.daemon && !input.retainAlternatives) return [];
  const desktop = line.harness === 'codex-desktop';
  const tiers = input.tiers?.filter((t) => t.provider === line.provider) ?? [];
  const models: Model[] = input.models
    .filter((m) => m.provider === line.provider && m.daemon === line.daemon)
    .map((m) => {
      const override = tiers.find((t) => (t.id ?? t.model) === m.id);
      return override ? { ...m, tier: override.tier, selector: override.model } : m;
    });
  if (desktop && !line.daemon)
    for (const t of tiers)
      if (!models.some((m) => m.id === (t.id ?? t.model)))
        models.push({ provider: t.provider, id: t.model, tier: t.tier, external: true });
  let original =
    models.find((m) => m.id === line.model) ?? models.find((m) => m.alias === line.model);
  if (!original && desktop) {
    original = { provider: line.provider, id: line.model, external: true };
    models.push(original);
  }
  if (models.length < 2 || !original) return [];
  const row = table[size];
  const rules = (input.catalogPrefs ?? input.prefs).rules;
  const target = row.tiers
    .map((tier) =>
      models.find((m) => m.tier === tier && modelAllowed({ ...line, model: m.id }, rules))
    )
    .find((m) => m);
  if (
    !target ||
    (!target.external && !(target.effortLevels ?? target.codexReasoning?.levels)?.length)
  )
    return [];
  const routes =
    routeFor((input.catalogPrefs ?? input.prefs).routes, input.kind, input.scope)?.lines ?? [];
  const match = (model: string) =>
    routes.findIndex((entry) => names({ ...entry, effort: undefined }, { ...line, model }));
  const before = match(original.id);
  const position = before < 0 ? match(target.id) : before;
  const saved = routes[position];
  const proposals: Proposal[] = [];
  function propose(model: Model, effort: string, exact: boolean) {
    const levels = model.effortLevels ?? model.codexReasoning?.levels ?? [];
    const fitted = model.external
      ? effort
      : exact
        ? levels.find((level) => level === effort)
        : fitThinking(
            row.effort,
            THINKING.filter((level) => levels.includes(level)),
            'up'
          );
    if (!fitted) return;
    const bounded = boundedEffort({ ...line, model: model.id, effort: fitted }, rules, levels);
    if (!bounded) return;
    const pair = { ...line, model: model.selector ?? model.id, effort: bounded };
    proposals.push({
      line: pair,
      catalogId: model.id,
      position,
      check: model.external ? JSON.stringify(pair) : undefined,
    });
  }
  if (saved?.effort) propose(before >= 0 ? original : target, saved.effort, true);
  propose(target, row.effort, false);
  return proposals;
}

const sizeOf = (input: Choice) => taskSize(input.kind, input.estimate, input);
export const proposalsFor = (input: Choice, { size } = sizeOf(input)) =>
  input.candidates.map((line) => proposeLine(line, size, input));

export function fitCandidate(line: Choice['candidates'][number], input: Choice) {
  const rules = input.prefs.rules;
  if (!rules.some((rule) => rule.minEffort || rule.maxEffort)) return line;
  const model = input.models.find(
    (m) => m.provider === line.provider && m.id === line.model && m.daemon === line.daemon
  );
  const effort = boundedEffort(line, rules, model?.effortLevels ?? model?.codexReasoning?.levels);
  return { ...line, effort };
}

function sizeLine(input: Choice, proposals: Proposal[][]) {
  const sized = input.candidates.map((line, i) => {
    const chosen = proposals[i].find((p) => !p.check || input.checks?.get(p.check));
    return chosen
      ? { ...chosen.line, routedAs: line, catalogId: chosen.catalogId, position: chosen.position }
      : { ...fitCandidate(line, input), unsized: true };
  });
  if (!input.retainAlternatives) return sized;
  const alternatives = input.candidates.filter(
    (line) =>
      !sized.some(
        (candidate) =>
          candidate.daemon === line.daemon &&
          candidate.provider === line.provider &&
          (candidate.catalogId ?? candidate.model) === line.model
      )
  );
  return [...sized, ...alternatives.map((line) => fitCandidate(line, input))];
}

export const chooseLines = (superpipe({})('choose-lines') as PipelineAPI)
  .input(['input'])
  .pipe(sizeOf, 'input', 'size')
  .pipe(proposalsFor, ['input', 'size'], 'proposals')
  .pipe(sizeLine, ['input', 'proposals'], 'candidates')
  .pipe(
    (input: Choice, candidates: ReturnType<typeof sizeLine>, size: ReturnType<typeof sizeOf>) => ({
      ...rankLines({ ...input, candidates }),
      ...size,
    }),
    ['input', 'candidates', 'size'],
    'ranking'
  )
  .end('ranking') as (input: Choice) => NeoLineRanking & ReturnType<typeof sizeOf>;
