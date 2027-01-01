import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { extractFileFromTarGz } from '../../../packages/daemon/src/lib/agent/npm-package-download.ts';

const [archive, expectedDigest, evidenceDirectory] = process.argv.slice(2);
assert(archive && expectedDigest && evidenceDirectory, 'Pass an archive, CLI SHA-256, and evidence directory');
assert.equal(process.platform, 'darwin', 'This memory check uses macOS physical footprint');
const { NODE_ENV } = process.env;
assert.equal(NODE_ENV, 'test');
const evidence = resolve(evidenceDirectory);
await mkdir(evidence, { recursive: true });
const staging = await mkdtemp(join(evidence, 'sdk-cli-'));
const executable = join(staging, 'claude');

const started = performance.now();
await extractFileFromTarGz(archive, 'claude', executable);
const extractionMs = performance.now() - started;
const footprint = execFileSync('footprint', ['--format', 'bytes', '--noCategories', '-p', String(process.pid)], {
  encoding: 'utf8',
});
const peakBytes = Number(footprint.match(/phys_footprint_peak:\s+(\d+) B/)?.[1]);
assert(Number.isSafeInteger(peakBytes) && peakBytes > 0, 'Missing peak physical footprint');

const hash = createHash('sha256');
for await (const chunk of createReadStream(executable)) hash.update(chunk);
assert.equal(hash.digest('hex'), expectedDigest.trim(), 'The extracted CLI differs from the input');

const result = { extractionMs, peakBytes, digestMatches: true };
await Bun.write(join(evidence, 'sdk-cli-extraction.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
assert(peakBytes < 100_000_000, 'CLI extraction exceeded 100 MB physical footprint');
