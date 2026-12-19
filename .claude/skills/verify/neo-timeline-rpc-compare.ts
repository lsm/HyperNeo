import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Sample = {
  direction: string;
  writing: boolean;
  samples: number;
  warmups: number;
  historyStatements: number;
  previewReads: number;
  rpcP95Ms: number;
  historyP95Ms: number;
};
type Result = {
  size: number;
  variant: string;
  runner: { platform: string; arch: string; vcpus: number };
  pages: unknown;
  results: Sample[];
};
const evidence = process.argv[2];
const read = (variant: string, size: number): Result =>
  JSON.parse(readFileSync(join(evidence, `${variant}-${size}`, 'neo-timeline-rpc.json'), 'utf8'));
const failures: string[] = [];
console.log('Rows/kind Direction Writer RPC before/after (ms) SQL before/after (ms)');
for (const size of [10_000, 100_000]) {
  const before = read('before', size);
  const after = read('after', size);
  assert.equal(before.size, size);
  assert.equal(after.size, size);
  assert.equal(before.variant, 'before');
  assert.equal(after.variant, 'after');
  assert.deepEqual(before.runner, after.runner);
  assert.deepEqual(after.pages, before.pages);
  assert.equal(before.results.length, 6);
  assert.equal(after.results.length, 6);
  for (const writing of [false, true]) {
    for (const direction of ['initial', 'older', 'forward']) {
      const prior = before.results.find(
        (row) => row.direction === direction && row.writing === writing
      );
      const current = after.results.find(
        (row) => row.direction === direction && row.writing === writing
      );
      assert(prior && current);
      for (const sample of [prior, current]) {
        assert.equal(sample.samples, 200);
        assert.equal(sample.warmups, 20);
        assert.equal(sample.historyStatements, sample.samples);
        assert(sample.previewReads > 0);
        assert(Number.isFinite(sample.rpcP95Ms) && Number.isFinite(sample.historyP95Ms));
      }
      assert.equal(current.previewReads, prior.previewReads);
      console.log(
        `${size} ${direction} ${writing ? 'yes' : 'no'} ` +
          `${prior.rpcP95Ms.toFixed(2)}/${current.rpcP95Ms.toFixed(2)} ` +
          `${prior.historyP95Ms.toFixed(2)}/${current.historyP95Ms.toFixed(2)}`
      );
      if (current.rpcP95Ms > 20)
        failures.push(
          `${size} ${direction} (writer=${writing}): ${current.rpcP95Ms.toFixed(2)} ms`
        );
    }
  }
}
assert.deepEqual(failures, [], 'Full timeline RPC cases above 20 ms p95');
console.log('Verified 12 paired benchmark cases. Gate exit: 0');
