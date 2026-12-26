import { expect, test } from 'bun:test';
import { CodingAncestryFactsRepository } from '../../../../src/lib/neo/packs/coding/ancestry-facts.ts';
import { CodingMergeFactsRepository } from '../../../../src/lib/neo/packs/coding/merge-facts.ts';
import { CodingPollFactsRepository } from '../../../../src/lib/neo/packs/coding/poll-facts.ts';
import { CodingQueryFactsRepository } from '../../../../src/lib/neo/packs/coding/query-facts.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import type { SpawnFn } from '../../../../src/lib/runtime-spawn/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const query = {
  repo: 'synthetic/ledger',
  kind: 'pr',
  state: 'merged',
  by: 'merged',
  limit: 2,
} as const;
const subject = { repo: 'synthetic/ledger', baseOid: 'a'.repeat(40), headOid: 'b'.repeat(40) };
const page = { credentialId: 'c', url: 'u', accept: 'a', apiVersion: 'v' };

function fixture(body: string) {
  const db = new Database(':memory:');
  createCodingPackTables(db);
  let calls = 0;
  const spawn: SpawnFn = () => {
    calls++;
    return {
      stdout: new Response(body).body,
      stderr: new Response('').body,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    };
  };
  return { db, spawn, calls: () => calls };
}

test('simultaneous query, ancestry and merge requests each read upstream once', async () => {
  const q = fixture('[]'),
    a = fixture('{"status":"ahead"}'),
    m = fixture('{"state":"OPEN","mergeCommit":null}');
  const queries = new CodingQueryFactsRepository(q.db),
    ancestry = new CodingAncestryFactsRepository(a.db),
    merges = new CodingMergeFactsRepository(m.db);
  await Promise.all([
    queries.refresh(query, q.spawn),
    queries.refresh({ ...query, repo: 'Synthetic/Ledger' }, q.spawn),
    ancestry.refresh(subject, a.spawn),
    ancestry.refresh({ ...subject, repo: 'Synthetic/Ledger' }, a.spawn),
    merges.refresh('synthetic/ledger', 7, m.spawn),
    merges.refresh('Synthetic/Ledger', 7, m.spawn),
  ]);
  expect([q.calls(), a.calls(), m.calls()]).toEqual([1, 1, 1]);
  q.db.close();
  a.db.close();
  m.db.close();
});

test('simultaneous poll acquisitions send one request and each caller can read it', async () => {
  const f = fixture('');
  const polls = new CodingPollFactsRepository(f.db);
  let requests = 0;
  const request = async () => new Response(`${++requests}`);
  const responses = await Promise.all([
    polls.acquire(page, null, request),
    polls.acquire(page, null, request),
  ]);
  expect(await Promise.all(responses.map((response) => response.text()))).toEqual(['1', '1']);
  expect(await (await polls.acquire(page, null, request)).text()).toBe('2');
  f.db.close();
});

test('an observation from an old revision does not replace a newer one', () => {
  const { db } = fixture('');
  const queries = new CodingQueryFactsRepository(db),
    ancestry = new CodingAncestryFactsRepository(db),
    merges = new CodingMergeFactsRepository(db),
    polls = new CodingPollFactsRepository(db);
  const { coverage, subject: key } = queries.snapshot(query);
  const kept = queries.observe(coverage, key, 0, [], 100);
  expect(queries.observe(coverage, key, 0, null, 100)).toEqual(kept);

  const compared = ancestry.observe(subject, { status: 'ahead' }, 100, 0);
  expect(ancestry.observe(subject, { status: 'behind' }, 100, 0)).toEqual(compared);

  const open = { value: { state: 'OPEN' as const, mergeCommit: null }, source: 'first' };
  const first = merges.observe('synthetic/ledger', 7, open, 100, 0);
  expect(merges.observe('synthetic/ledger', 7, { reason: 'failed' }, 100, 0)).toEqual({
    accepted: false,
    facts: first.facts,
  });

  expect(polls.record(page, { value: 'first', etag: null, next: null }, 100, 0)).toBe(true);
  expect(polls.record(page, { value: 'late', etag: null, next: null }, 100, 0)).toBe(false);
  expect(polls.read(page, 100, 1_000)).toMatchObject({ page: { value: 'first' } });
  db.close();
});
