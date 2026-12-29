import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { SDKMessageRepository } from '../../../packages/daemon/src/storage/repositories/sdk-message-repository.ts';

const run = process.argv[2];
assert(run && process.env.NODE_ENV === 'test');
execFileSync('bun', ['.claude/skills/verify/step-result-disclosure-seed.ts', run]);
const { worker } = JSON.parse(readFileSync(join(run, 'evidence/steps-seed.json'), 'utf8'));
const db = new Database(join(run, 'data/daemon.db'));
try {
  const messages = new SDKMessageRepository(db);
  assert(messages.saveSDKMessage(worker, {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: crypto.randomUUID(),
    session_id: worker,
    compact_metadata: { trigger: 'manual', pre_tokens: 121975, post_tokens: 23509 },
  }));
  const usage = {
    model: 'sonnet',
    totalUsed: 75966,
    totalCapacity: 200000,
    percentUsed: 38,
    breakdown: {},
    lastUpdated: Date.now(),
  };
  db.prepare("UPDATE sessions SET metadata = json_set(metadata, '$.lastContextInfo', json(?)) WHERE id = ?")
    .run(JSON.stringify(usage), worker);
} finally {
  db.close();
}
