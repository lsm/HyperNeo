import { tmpdir } from 'node:os';
import type { FindQuery, PlaceGroup } from './types.ts';

export function slashed(path: string): string {
  return path.replace(/\\/g, '/');
}

const TEMP_ROOTS = [
  `${slashed(tmpdir()).replace(/\/$/, '')}/`,
  '/tmp/',
  '/private/tmp/',
  '/var/folders/',
  '/private/var/folders/',
];

export function isTempCwd(cwd: string): boolean {
  const path = slashed(cwd);
  return TEMP_ROOTS.some((root) => path === root.replace(/\/$/, '') || path.startsWith(root));
}

export function skipLocatedQuery(
  query: FindQuery
): { value: FindQuery } | { reason: PlaceGroup[] } {
  return query.location ? { reason: [] } : { value: query };
}
