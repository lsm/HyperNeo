import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { z } from 'zod';
import type { NeoPack, NeoWorkKind } from './pack-contract.ts';

const count = z.number().int().nonnegative();
const by = z.enum(['design', 'neo']);
export const TodoEstimate = z.union([
  z.strictObject({ files: count, lines: count, testLines: count, by }),
  z.strictObject({ steps: count, by }),
]);

const neoCoreWorkKinds: readonly NeoWorkKind[] = [
  { id: 'general', label: { en: 'General', 'zh-Hans': '一般' }, estimate: 'steps' },
  { id: 'investigate', label: { en: 'Investigate', 'zh-Hans': '调查' }, estimate: 'steps' },
  {
    id: 'operate',
    label: { en: 'Operate', 'zh-Hans': '操作' },
    estimate: 'steps',
    implementsChange: true,
  },
  { id: 'design', label: { en: 'Design', 'zh-Hans': '设计' }, estimate: 'files' },
];

const workKinds = (packs: readonly Pick<NeoPack, 'workKinds'>[]) => [
  ...neoCoreWorkKinds,
  ...packs.flatMap((pack) => pack.workKinds ?? []),
];

export const neoImplementationKinds = (packs: readonly Pick<NeoPack, 'workKinds'>[] = []) =>
  new Set(
    workKinds(packs)
      .filter(({ implementsChange }) => implementsChange)
      .map(({ id }) => id)
  );

export async function readNeoImplementations(
  packs: readonly Pick<NeoPack, 'workKinds' | 'shippedTodos'>[],
  todos: readonly Pick<NeoTodo, 'id'>[]
): Promise<ReadonlySet<string>> {
  const ids = todos.map(({ id }) => id);
  const shipped = await Promise.all(packs.map((pack) => pack.shippedTodos?.(ids) ?? []));
  return new Set([...neoImplementationKinds(packs), ...shipped.flat().map((id) => `todo:${id}`)]);
}

export function neoTodoWorkRefusal(
  draft: { named: Record<string, unknown> | null; estimate?: z.infer<typeof TodoEstimate> },
  packs: readonly NeoPack[]
): string | null {
  const kinds = workKinds(packs);
  const kind = kinds.find(({ id }) => id === draft.named?.workKind);
  if (!kind)
    return `work_kind_required: set named.workKind to one of ${kinds.map(({ id }) => id).join(', ')}.`;
  const size = draft.estimate;
  if (!size) return null;
  switch (kind.estimate) {
    case 'files':
      return 'files' in size
        ? null
        : `estimate_required: ${kind.id} needs estimate {files, lines, testLines, by}.`;
    case 'steps':
      return 'steps' in size ? null : `estimate_required: ${kind.id} needs estimate {steps, by}.`;
    case 'none':
      return `estimate_unexpected: omit estimate for ${kind.id}.`;
  }
}
