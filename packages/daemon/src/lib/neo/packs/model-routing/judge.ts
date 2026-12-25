import superpipe, { type PipelineAPI } from 'superpipe';
import { MODEL_ROUTING_JUDGE } from '@hyperneo/prompts';
import type { GlobalSettings, ModelInfo } from '@hyperneo/shared';
import type { Thinking } from '@hyperneo/shared/thinking';
import {
  names,
  routeFor,
  type ModelTier,
  type NeoLineRanking,
  type NeoLineScope,
  type Route,
} from '@hyperneo/shared/usage-routing';
import {
  oneShotModelIds,
  runOneShotModel,
  type OneShotModelRequest,
} from '../../../agent/one-shot-model.ts';
import { pickCatalogModel } from '../../../session/new-session-model.ts';
import { findInModels } from '../../../model-service.ts';
import { usableModels } from '../../../usable-models.ts';
import { getProviderService } from '../../../provider-service.ts';

type Model = { provider: string; model: string };
type JudgeModel = Model & { source: 'setting' | 'provider' | 'default' | 'neo' };

function compareVersions(a: string, b: string): number {
  const parts = (id: string) => (id.match(/\d+(?:\.\d+)*/)?.[0] ?? '').split('.').map(Number);
  const left = parts(a),
    right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function selectJudgeModel(
  settings: Pick<GlobalSettings, 'judgeModel' | 'model' | 'modelProvider'>,
  current: Model,
  catalog: ModelInfo[]
): JudgeModel {
  if (settings.judgeModel) return { ...settings.judgeModel, source: 'setting' };
  const models = usableModels(catalog, current.provider);
  const preferred =
    current.provider === 'anthropic'
      ? models.find((model) => model.alias === 'sonnet')
      : current.provider === 'anthropic-codex'
        ? models
            .filter((model) => /-terra$/.test(model.id))
            .sort((a, b) => compareVersions(b.id, a.id))[0]
        : undefined;
  if (preferred) return { provider: preferred.provider, model: preferred.id, source: 'provider' };
  const fallback =
    settings.model &&
    pickCatalogModel(usableModels(catalog), settings.model, settings.modelProvider);
  return fallback
    ? { provider: fallback.provider, model: fallback.id, source: 'default' }
    : { ...current, source: 'neo' };
}

export type JudgeTask = {
  kind: string;
  title: string;
  instruction: string;
  doneWhen?: unknown;
  estimate?: unknown;
  plan?: boolean;
  producesFollowUp?: boolean;
  repo?: string;
  harder?: unknown;
};
export type EffortPolicy = { default: Thinking; raise: boolean; never: readonly Thinking[] };
export const DEFAULT_EFFORT: EffortPolicy = { default: 'medium', raise: true, never: [] };

export type JudgeInput = {
  task: JudgeTask;
  ranking: NeoLineRanking;
  routes: readonly Route[];
  scope: NeoLineScope;
  catalog: ModelInfo[];
  tiers: readonly ModelTier[];
  effort: EffortPolicy;
};

export function judgePrompt(input: JudgeInput): string {
  const route = routeFor(input.routes, input.task.kind, input.scope);
  const modelId = (entry: { provider: string; model: string }) =>
    findInModels(
      input.catalog.filter((item) => item.provider === entry.provider),
      entry.model
    )?.id ?? entry.model;
  const candidates = input.ranking.ranked.map(({ line, reason }, index) => {
    const position =
      route?.lines.findIndex((entry) => {
        return names({ ...entry, model: modelId(entry) }, line);
      }) ?? -1;
    const tier =
      input.tiers.find((entry) => entry.provider === line.provider && modelId(entry) === line.model)
        ?.tier ??
      input.catalog.find((entry) => entry.provider === line.provider && entry.id === line.model)
        ?.tier;
    return {
      number: index + 1,
      provider: line.provider,
      model: line.model,
      effort: line.effort,
      harness: line.harness ?? 'hyperneo',
      machine: line.daemon ?? 'local',
      tier,
      routePosition: position < 0 ? 'not in a route' : position + 1,
      reason,
    };
  });
  return JSON.stringify({
    task: { ...input.task, instruction: input.task.instruction.slice(0, 4000) },
    usage: input.ranking.usage ?? [],
    effortPreference: input.effort,
    candidates,
  });
}

export function readJudgePick(
  text: string | null,
  count: number
): { line: number; reason: string } {
  const reply = text?.trim() ?? '';
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  const json = fenced?.[1] ?? (start >= 0 && end > start ? reply.slice(start, end + 1) : reply);
  const value: unknown = JSON.parse(json);
  if (
    !value ||
    typeof value !== 'object' ||
    !('line' in value) ||
    !('reason' in value) ||
    typeof value.line !== 'number' ||
    !Number.isInteger(value.line) ||
    value.line < 1 ||
    value.line > count ||
    typeof value.reason !== 'string' ||
    !value.reason.trim()
  )
    throw new Error('invalid judge reply');
  return { line: value.line, reason: value.reason.trim() };
}

const judgeFailure = (model: JudgeModel, error: unknown) =>
  new Error(
    `model_judge_failed: ${model.provider}/${model.model} (${model.source}): ${error instanceof Error ? error.message : String(error)}`
  );

async function runJudgeModel(
  input: JudgeInput,
  model: JudgeModel,
  env: Record<string, string | undefined>,
  query?: OneShotModelRequest['query']
) {
  const abortController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      runOneShotModel({
        prompt: judgePrompt(input),
        system: MODEL_ROUTING_JUDGE,
        provider: model.provider,
        ...oneShotModelIds(model.provider, model.model, model.provider === 'anthropic' ? {} : env),
        thinking: { type: 'disabled' },
        env,
        abortController,
        query,
        includeUsage: true,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abortController.abort();
          reject(new Error('timeout'));
        }, 10_000);
      }),
    ]);
    return { ...readJudgePick(result.text, input.ranking.ranked.length), usage: result.usage };
  } catch (error) {
    throw judgeFailure(model, error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const judgeModel = (superpipe({})('judge-model') as PipelineAPI)
  .input(['input', 'model', 'env', 'query'])
  .pipe(runJudgeModel, ['input', 'model', 'env', 'query'], 'result')
  .endAsync('result') as typeof runJudgeModel;

export async function judgeStart(
  input: JudgeInput,
  settings: Pick<GlobalSettings, 'judgeModel' | 'model' | 'modelProvider'>,
  current: Model
) {
  const model = selectJudgeModel(settings, current, input.catalog);
  const env = await getProviderService()
    .getIsolatedEnvForModel(model.provider, model.model)
    .catch((error: unknown) => {
      throw judgeFailure(model, error);
    });
  return judgeModel(input, model, env);
}
