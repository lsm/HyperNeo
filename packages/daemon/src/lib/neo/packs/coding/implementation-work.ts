import type { NeoWorkKind } from '../../pack-contract.ts';

export const CODING_WORK_KINDS: readonly NeoWorkKind[] = [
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
