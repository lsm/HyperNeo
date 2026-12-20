import type { NeoWorkKind } from './neo/pack-contract.ts';

const codingWorkKinds: readonly NeoWorkKind[] = [
  {
    id: 'coding.write',
    implementsChange: true,
    label: { en: 'Coding: write', 'zh-Hans': '编码：编写' },
    estimate: 'files',
  },
  {
    id: 'coding.review',
    label: { en: 'Coding: review', 'zh-Hans': '编码：审查' },
    estimate: 'none',
  },
  {
    id: 'coding.verify',
    label: { en: 'Coding: verify', 'zh-Hans': '编码：验证' },
    estimate: 'steps',
  },
];

export const neoPackWorkKinds: ReadonlyMap<string, readonly NeoWorkKind[]> = new Map([
  ['coding', codingWorkKinds],
]);
