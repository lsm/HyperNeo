#!/usr/bin/env bun

import { readFileSync } from 'node:fs';
import { Glob } from 'bun';

const SOURCE_ROOT = 'packages/daemon/src';
const ALLOWED = new Set([
  `${SOURCE_ROOT}/lib/neo/human-card.ts`,
  `${SOURCE_ROOT}/storage/repositories/neo-matter-repository.ts`,
]);
const WRITE = /\.(askQuestion|replaceQuestion)\(/;
const ASKED_BY_NEO_OR_WORKER = new Set(
  [
    'human-card',
    'daemon-card-write',
    'goal-sink',
    'matter-record-operations',
    'question-operations',
  ].map((file) => `${SOURCE_ROOT}/lib/neo/${file}.ts`)
);
const OPEN = /\bopenHumanCard\(/;

const find = (pattern: RegExp, allowed: ReadonlySet<string>) =>
  [...new Glob('**/*.ts').scanSync(SOURCE_ROOT)]
    .map((file) => `${SOURCE_ROOT}/${file}`)
    .filter((path) => !allowed.has(path))
    .flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) => (pattern.test(line) ? [`  ${path}:${index + 1}`] : []))
    );

const bypasses = find(WRITE, ALLOWED);
const unlisted = find(OPEN, ASKED_BY_NEO_OR_WORKER);

if (bypasses.length === 0 && unlisted.length === 0) {
  console.log(
    'neo card door: every human card goes through lib/neo/human-card.ts, and daemon cards through openDaemonCard.'
  );
  process.exit(0);
}

if (bypasses.length)
  console.error('Human cards must open through openHumanCard (lib/neo/human-card.ts):');
for (const bypass of bypasses) console.error(bypass);
if (unlisted.length)
  console.error('Daemon cards must open through openDaemonCard (lib/neo/daemon-card-write.ts):');
for (const line of unlisted) console.error(line);
process.exit(1);
