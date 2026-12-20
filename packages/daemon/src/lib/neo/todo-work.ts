import { z } from 'zod';
import type { NeoPack, NeoWorkKind } from './pack-contract.ts';
import { neoPackWorkKinds } from '../neo-work-kind-catalog.ts';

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

const implementationKinds = new Set(
  [neoCoreWorkKinds, ...neoPackWorkKinds.values()]
    .flat()
    .filter(({ implementsChange }) => implementsChange)
    .map(({ id }) => id)
);

export const neoWorkKindImplementsChange = (kind: unknown) =>
  typeof kind === 'string' && implementationKinds.has(kind);

export function neoTodoWorkRefusal(
  draft: { named: Record<string, unknown> | null; estimate?: z.infer<typeof TodoEstimate> },
  packs: readonly NeoPack[]
): string | null {
  const kinds = [...neoCoreWorkKinds, ...packs.flatMap(({ id }) => neoPackWorkKinds.get(id) ?? [])];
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
