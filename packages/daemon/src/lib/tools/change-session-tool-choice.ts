import { parseJson, type SessionConfig } from '@hyperneo/shared';
import type {
  ResolvedSessionToolChoice,
  SessionToolApplication,
  SessionToolChoiceKey,
  SessionToolSelection,
} from '@hyperneo/shared/types/session-tool-choice';
import type { OxapChoiceCatalog } from '@hyperneo/shared/types/oxap-harnesses';
import { isDeepStrictEqual } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import type {
  RuntimeSettingsPatch,
  SessionRuntimeSettingsSnapshot,
} from '../../storage/repositories/session-runtime-settings-write.ts';
import {
  projectLegacySessionToolSelection,
  resolveSessionToolChoices,
  type SessionToolChoiceInput,
} from './session-tool-choice.ts';

interface ChoiceEdit {
  key: SessionToolChoiceKey;
  selected: boolean;
}
export type SessionToolChoiceChange = { sessionId: string } & (
  | ChoiceEdit
  | { changes: readonly ChoiceEdit[] }
);
export interface SessionToolChoiceChangeDependencies {
  capture: (id: string) => SessionRuntimeSettingsSnapshot | null;
  commit: (
    snapshot: SessionRuntimeSettingsSnapshot,
    patch: RuntimeSettingsPatch
  ) => Promise<'won' | 'superseded'>;
  catalog: (
    snapshot: SessionRuntimeSettingsSnapshot
  ) => Omit<SessionToolChoiceInput, 'session'> | { oxap: OxapChoiceCatalog };
  pinnedSlotVetoes: (snapshot: SessionRuntimeSettingsSnapshot) => readonly string[];
}
type Refusal =
  | Exclude<ResolvedSessionToolChoice['reason'], 'selected'>
  | 'session_not_found'
  | 'session_closed'
  | 'selection_version_unsupported'
  | 'harness_unsupported'
  | 'superseded';
type Failure = { ok: false; reason: Refusal };
type Gate<T> = { value: T } | { reason: Failure };
export type SessionToolChoiceChangeResult =
  | Failure
  | {
      ok: true;
      changed: boolean;
      selection: SessionToolSelection;
      application?: SessionToolApplication['application'];
    };
interface PreparedChoice {
  snapshot: SessionRuntimeSettingsSnapshot;
  selection: SessionToolSelection;
  changed: boolean;
  application?: SessionToolApplication['application'];
}

function prepareOxapChoice(
  snapshot: SessionRuntimeSettingsSnapshot,
  changes: readonly ChoiceEdit[],
  current: SessionToolSelection | undefined,
  catalog: OxapChoiceCatalog
): Gate<PreparedChoice> {
  const [edit] = changes;
  const group = edit?.key.startsWith('mcp:') ? catalog.tool : catalog.skill;
  if (!group) return { reason: { ok: false, reason: 'harness_unsupported' } };
  if (changes.length !== 1 || !group.entries.some(({ key }) => key === edit?.key))
    return { reason: { ok: false, reason: 'missing-definition' } };
  const before = current?.choices[edit.key]?.selected ?? true;
  const selection: SessionToolSelection = {
    version: 1,
    choices: { ...current?.choices, [edit.key]: { selected: edit.selected } },
  };
  return {
    value: {
      snapshot,
      selection,
      changed: before !== edit.selected,
      application: group.scope === 'session' ? 'restart_required' : 'next_query',
    },
  };
}

function captureChoice(
  input: SessionToolChoiceChange,
  deps: SessionToolChoiceChangeDependencies
): Gate<SessionRuntimeSettingsSnapshot> {
  const snapshot = deps.capture(input.sessionId);
  return snapshot ? { value: snapshot } : { reason: { ok: false, reason: 'session_not_found' } };
}
function gateWritable(
  snapshot: SessionRuntimeSettingsSnapshot
): Gate<SessionRuntimeSettingsSnapshot> {
  return snapshot.archivedAt !== null || ['archived', 'ended'].includes(snapshot.status)
    ? { reason: { ok: false, reason: 'session_closed' } }
    : { value: snapshot };
}
function prepareChoice(
  snapshot: SessionRuntimeSettingsSnapshot,
  input: SessionToolChoiceChange,
  deps: SessionToolChoiceChangeDependencies
): Gate<PreparedChoice> {
  const config = JSON.parse(snapshot.config) as SessionConfig;
  const current = config.toolSelection;
  if (current && current.version !== 1)
    return { reason: { ok: false, reason: 'selection_version_unsupported' } };
  const changes = 'changes' in input ? input.changes : [input];
  const source = deps.catalog(snapshot);
  if ('oxap' in source) return prepareOxapChoice(snapshot, changes, current, source.oxap);
  const catalog: SessionToolChoiceInput = {
    ...source,
    session: { id: snapshot.id, context: parseJson(snapshot.sessionContext, {}) },
  };
  catalog.disabledSkillIds = [
    ...(catalog.disabledSkillIds ?? []),
    ...(config.tools?.disabledSkills ?? []),
    ...(!current ? deps.pinnedSlotVetoes(snapshot) : []),
  ];
  const original = current ?? projectLegacySessionToolSelection(catalog);
  if (new Set(changes.map((edit) => edit.key)).size !== changes.length)
    return { reason: { ok: false, reason: 'ambiguous-alias' } };
  const selection: SessionToolSelection = {
    ...original,
    choices: { ...original.choices },
  };
  for (const edit of changes)
    selection.choices[edit.key] = { ...original.choices[edit.key], selected: edit.selected };
  const targets = new Map(
    resolveSessionToolChoices(catalog, selection).map((choice) => [choice.key, choice])
  );
  for (const edit of changes) {
    const saved = original.choices[edit.key];
    const target = targets.get(edit.key);
    if (!target || target.reason === 'missing-definition')
      return { reason: { ok: false, reason: 'missing-definition' } };
    if (edit.selected && target.reason !== 'selected')
      return { reason: { ok: false, reason: target.reason } };
    const aliases = saved?.aliases?.length
      ? saved.aliases
      : target.aliases.length === 1
        ? target.aliases
        : [];
    selection.choices[edit.key] = { selected: edit.selected, aliases: [...aliases] };
  }
  return { value: { snapshot, selection, changed: !isDeepStrictEqual(current, selection) } };
}
async function commitChoice(
  prepared: PreparedChoice,
  deps: SessionToolChoiceChangeDependencies
): Promise<SessionToolChoiceChangeResult> {
  return (await deps.commit(prepared.snapshot, { toolSelection: prepared.selection })) === 'won'
    ? {
        ok: true,
        selection: prepared.selection,
        changed: prepared.changed,
        ...(prepared.application && { application: prepared.application }),
      }
    : { ok: false, reason: 'superseded' };
}

export const changeSessionToolChoice = (superpipe({})('change-session-tool-choice') as PipelineAPI)
  .input(['input', 'deps'])
  .pipe(captureChoice, ['input', 'deps'], 'result:change')
  .pipe(gateWritable, 'change', 'result:change')
  .pipe(prepareChoice, ['change', 'input', 'deps'], 'result:change')
  .pipe(commitChoice, ['change', 'deps'], 'change')
  .endAsync('change') as (
  input: SessionToolChoiceChange,
  deps: SessionToolChoiceChangeDependencies
) => Promise<SessionToolChoiceChangeResult>;
