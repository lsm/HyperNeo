import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { githubNormalizerCases } from './github-normalizer-cases';

let clock: { mockRestore(): void };

beforeAll(() => {
  clock = spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-02T03:04:05Z'));
});
afterAll(() => clock.mockRestore());

test('every GitHub event keeps its fields, values and key order', () => {
  const pinned = readFileSync(new URL('./github-normalizer-events.json', import.meta.url), 'utf8');
  expect(JSON.stringify(githubNormalizerCases())).toBe(JSON.stringify(JSON.parse(pinned)));
});
