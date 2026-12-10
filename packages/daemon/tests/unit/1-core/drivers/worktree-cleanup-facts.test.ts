import { describe, expect, test } from 'vitest';
import {
  generatedWorktreePaths,
  hasExactSquashContent,
} from '../../../../src/lib/drivers/worktree-cleanup-facts.ts';

describe('generatedWorktreePaths', () => {
  test.each([
    ['clean', '', false, []],
    [
      'Finder metadata',
      '?? .DS_Store\0!! folder/.DS_Store\0',
      false,
      ['.DS_Store', 'folder/.DS_Store'],
    ],
    [
      'exact build info',
      '?? trader/web/tsconfig.node.tsbuildinfo\0',
      true,
      ['trader/web/tsconfig.node.tsbuildinfo'],
    ],
    ['unqualified build info', '?? trader/web/tsconfig.node.tsbuildinfo\0', false, null],
    ['other build info', '?? frontend/tsconfig.node.tsbuildinfo\0', true, null],
    ['staged Finder metadata', 'A  .DS_Store\0', false, null],
    ['modified settings', ' M .claude/settings.local.json\0', false, null],
    [
      'ignored settings alongside metadata',
      '?? .DS_Store\0!! .claude/settings.local.json\0',
      false,
      null,
    ],
    ['Wrangler cache', '?? .wrangler/cache/pages.json\0', false, null],
    ['Cargo without a provenance manifest', '?? sdk/rust/target/out\0', false, null],
    ['evidence', '!! evidence/photo.png\0', false, null],
    ['case-sensitive path', '?? .ds_store\0', false, null],
    ['nested repository marker', '?? embedded/.git/.DS_Store\0', false, null],
    ['mass deletion', ' D first\0 D second\0', false, null],
  ] as const)('%s', (_, status, hasTsProject, expected) => {
    expect(generatedWorktreePaths(status, hasTsProject)).toEqual(expected);
  });
});

describe('hasExactSquashContent', () => {
  test.each([
    ['same tree', 'tree-a', 'tree-a', 'old-delta', 'new-delta', true],
    ['same complete raw delta', 'tree-a', 'tree-b', 'mode blob path', 'mode blob path', true],
    ['different contents', 'tree-a', 'tree-b', 'mode blob path', 'mode other-blob path', false],
    ['different mode', 'tree-a', 'tree-b', 'mode blob path', 'other-mode blob path', false],
    ['empty deltas and different trees', 'tree-a', 'tree-b', '', '', false],
    ['missing evidence', '', '', '', '', false],
  ] as const)('%s', (_, checkout, landed, checkoutDelta, landedDelta, expected) => {
    expect(hasExactSquashContent(checkout, landed, checkoutDelta, landedDelta)).toBe(expected);
  });
});
