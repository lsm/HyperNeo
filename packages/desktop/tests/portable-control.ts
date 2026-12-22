import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDesktopAppHealth } from '../../daemon/src/lib/desktop/app-build.ts';
import { connectDesktopHost } from '../../daemon/src/lib/desktop/host-transport.ts';
import { ask } from '../../daemon/src/lib/desktop/target-broker.ts';

const root = mkdtempSync(join(tmpdir(), 'control-'));
const host = spawn(process.argv[2] + (process.platform === 'win32' ? '.exe' : ''), [root], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exit = once(host, 'exit');
try {
  assert.equal(
    await Promise.race([once(host.stdout, 'data').then(([chunk]) => String(chunk).trim()), exit]),
    'ready'
  );
  const advertise = (startedAt: number) =>
    writeFileSync(join(root, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt }));
  advertise(Date.now() - 120000);
  const stale = connectDesktopHost(root, AbortSignal.timeout(2000));
  let refusal = '';
  for await (const chunk of stale) {
    refusal += chunk.toString();
    if (refusal.includes('\n')) break;
  }
  assert.deepEqual(JSON.parse(refusal), { ok: false, error: 'not_daemon' });
  advertise(Date.now());
  assert.equal(
    (await readDesktopAppHealth(root, process.env.HYPERNEO_BUILD_COMMIT ?? ''))?.matchesDaemon,
    true
  );
  const controller = new AbortController();
  const pending = connectDesktopHost(root, controller.signal);
  await once(pending, 'connect');
  const aborted = once(pending, 'error', { signal: AbortSignal.timeout(1000) });
  controller.abort();
  assert.equal((await aborted)[0].name, 'AbortError');
  assert.equal(pending.destroyed, true);
  const reply = await ask(root, { action: 'dispatch', tool: 'click', callId: 'probe' }, 2000);
  assert.deepEqual(JSON.parse(reply ?? 'null').result, {
    call_id: 'probe',
    decision: 'refused',
    dispatched: false,
    reason: 'guards_unavailable',
    bundle_id: null,
    class: null,
  });
  console.log('stale=refused build=matched aborted=true clicks=0');
} finally {
  host.stdin.end('stop\n');
  const [code] = await exit;
  rmSync(root, { recursive: true, force: true });
  assert.equal(code, 0);
}
