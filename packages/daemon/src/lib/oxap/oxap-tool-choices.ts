import type {
  OxapChoiceCatalog,
  OxapInitDetails,
  OxapSkill,
} from '@hyperneo/shared/types/oxap-harnesses';
import type { SessionToolSelection } from '@hyperneo/shared/types/session-tool-choice';
import type { SDKMessageRepository } from '../../storage/repositories/sdk-message-repository.ts';

type Family = keyof OxapChoiceCatalog;
type Feature = { level?: string; reason?: string; constraints?: { unexcludable?: string[] } };
export type OxapCapabilities = { endpoint?: { name?: string }; features?: Record<string, Feature> };
export type OxapSource = { id: string; protocol?: string; display_name?: string };
export type OxapTool = { name: string; source?: string };

function selectionFeature(features: OxapCapabilities['features'], family: Family) {
  for (const scope of ['run', 'session'] as const) {
    const key = `${scope}.${family}_selection`;
    const feature = features?.[key];
    if (
      feature?.level === 'degraded' ||
      feature?.level === 'native' ||
      feature?.level === 'emulated'
    )
      return { scope, degradedFeature: feature.level === 'degraded' ? key : undefined, feature };
  }
}

export function oxapChoiceCatalog(
  features: OxapCapabilities['features'],
  sources: OxapSource[] | undefined,
  tools: OxapTool[] | undefined,
  skills: OxapSkill[] | undefined
): OxapChoiceCatalog {
  const types = {
    tool: selectionFeature(features, 'tool'),
    skill: selectionFeature(features, 'skill'),
  };
  const toolEntries = sources
    ?.filter(({ protocol }) => protocol === 'mcp')
    .map(({ id }) => ({
      key: `mcp:${id}` as const,
      names: tools?.filter(({ source }) => source === id).map(({ name }) => name) ?? [],
    }));
  const skillEntries = skills?.map(({ name }) => ({
    key: `skill:${name}` as const,
    names: [name],
  }));
  const catalog: OxapChoiceCatalog = {};
  for (const family of ['tool', 'skill'] as const) {
    const support = types[family];
    const entries = family === 'tool' ? toolEntries : skillEntries;
    if (!support || !entries) continue;
    const { feature, ...selection } = support;
    catalog[family] = {
      ...selection,
      entries: entries.filter(
        ({ names }) =>
          names.length > 0 &&
          !names.some((name) => feature.constraints?.unexcludable?.includes(name))
      ),
    };
  }
  return catalog;
}

export function latestOxapChoices(
  repo: Pick<SDKMessageRepository, 'getLatestSDKMessagesByType'>,
  id: string,
  nativeId?: string | null
) {
  const [init] = repo.getLatestSDKMessagesByType(id, 'system', 'init', 1) as {
    session_id?: string;
    oxap?: OxapInitDetails;
  }[];
  return nativeId === undefined || init?.session_id === nativeId ? init?.oxap?.choices : undefined;
}

export function oxapChoicePayload(
  catalog: OxapChoiceCatalog | undefined,
  selection: SessionToolSelection | undefined,
  scope: 'run' | 'session'
) {
  const payload: Record<string, unknown> = {};
  const degraded: string[] = [];
  for (const family of ['tool', 'skill'] as const) {
    const choices = catalog?.[family];
    if (!choices || choices.scope !== scope) continue;
    const disallowed = choices.entries.flatMap(({ key, names }) =>
      selection?.choices[key]?.selected === false ? names : []
    );
    payload[`${family}_choice`] = { disallowed: [...new Set(disallowed)] };
    if (choices.degradedFeature) degraded.push(choices.degradedFeature);
  }
  if (degraded.length) payload.allow_degraded_features = degraded;
  return payload;
}

export function oxapOpenChoices(
  payload: Record<string, unknown>,
  catalog: OxapChoiceCatalog | undefined,
  selection: SessionToolSelection | undefined
) {
  const message = payload.message as Record<string, unknown> | undefined;
  return {
    ...payload,
    ...oxapChoicePayload(catalog, selection, 'session'),
    ...(message && { message: { ...message, ...oxapChoicePayload(catalog, selection, 'run') } }),
  };
}
