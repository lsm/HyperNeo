import type {
  SessionToolChoiceKey,
  SessionToolSelection,
} from '@hyperneo/shared/types/session-tool-choice';
import { isDeepStrictEqual } from 'node:util';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  projectLegacySessionToolSelection,
  type SessionToolChoiceInput,
} from './session-tool-choice.ts';

type Failure = { ok: false; reason: 'ambiguous-alias' | 'selection_version_unsupported' };
type DefaultEdits = Array<{ key: SessionToolChoiceKey; selected: boolean }>;
type DefaultUpdate = { ok: true; selection: SessionToolSelection } | Failure;
function gateDefaults(
  defaults: SessionToolSelection | undefined
): { value: true } | { reason: Failure } {
  return defaults && defaults.version !== 1
    ? { reason: { ok: false, reason: 'selection_version_unsupported' } }
    : { value: true };
}
function updateDefaults(
  before: SessionToolSelection,
  after: SessionToolSelection,
  edits: DefaultEdits,
  defaults: SessionToolSelection | undefined
): DefaultUpdate {
  const requested = new Map(edits.map((edit) => [edit.key, edit]));
  if (requested.size !== edits.length) return { ok: false, reason: 'ambiguous-alias' };
  const original = defaults ?? before;
  const choices = structuredClone(original.choices);
  for (const key of new Set([
    ...Object.keys(before.choices),
    ...Object.keys(after.choices),
    ...requested.keys(),
  ]) as Set<SessionToolChoiceKey>) {
    if (!requested.has(key) && isDeepStrictEqual(before.choices[key], after.choices[key])) continue;
    const old = original.choices[key];
    const next = after.choices[key];
    choices[key] = {
      selected:
        requested.get(key)?.selected ??
        (before.choices[key]?.selected !== next?.selected
          ? (next?.selected ?? false)
          : (old?.selected ?? false)),
      aliases: [...(old?.aliases?.length ? old.aliases : (next?.aliases ?? []))],
    };
  }
  return { ok: true, selection: { version: 1, choices } };
}
export const projectLegacyToolDefaultUpdate = (
  superpipe({})('project-legacy-tool-default-update') as PipelineAPI
)
  .input(['before', 'after', 'edits', 'defaults'])
  .pipe(gateDefaults, 'defaults', 'result:update')
  .pipe(projectLegacySessionToolSelection, 'before', 'old')
  .pipe(projectLegacySessionToolSelection, 'after', 'updated')
  .pipe(updateDefaults, ['old', 'updated', 'edits', 'defaults'], 'update')
  .end('update') as (
  before: SessionToolChoiceInput,
  after: SessionToolChoiceInput,
  edits: DefaultEdits,
  defaults?: SessionToolSelection
) => DefaultUpdate;

export function selectSessionToolDefaults(
  session: SessionToolChoiceInput['session'],
  global?: SessionToolSelection,
  space?: { id: string; selection: SessionToolSelection }
): SessionToolSelection | undefined {
  return space && space.id === session.context?.spaceId ? space.selection : global;
}
