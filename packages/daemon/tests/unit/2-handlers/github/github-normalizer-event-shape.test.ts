import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { githubNormalizerCases } from './github-normalizer-cases';

beforeAll(() => setSystemTime(new Date('2026-01-02T03:04:05Z')));
afterAll(() => setSystemTime());

test('every GitHub event keeps its fields, values and key order', () => {
  const pinned = readFileSync(new URL('./github-normalizer-events.json', import.meta.url), 'utf8');
  expect(JSON.stringify(githubNormalizerCases())).toBe(JSON.stringify(JSON.parse(pinned)));
});
