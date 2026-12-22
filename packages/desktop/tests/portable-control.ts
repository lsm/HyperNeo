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
    reason: process.platform === 'win32' ? 'desktop_not_enabled' : 'guards_unavailable',
    bundle_id: null,
    class: null,
  });
  console.log('stale=refused build=matched aborted=true unauthorized_clicks=0');
  if (process.platform === 'win32') await windowsInput();
} finally {
  host.stdin.end('stop\n');
  const [code] = await exit;
  rmSync(root, { recursive: true, force: true });
  assert.equal(code, 0);
}

async function windowsInput() {
  const { dispatchDesktopCall } = await import('../../daemon/src/lib/desktop/host-dispatch.ts');
  const fixture = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.Windows.Forms
    $form = New-Object Windows.Forms.Form
    $box = New-Object Windows.Forms.TextBox
    $box.Dock = 'Fill'
    $box.Multiline = $true
    $form.Controls.Add($box)
    $form.Add_Shown({ [Console]::WriteLine($form.Handle.ToInt64()) })
    $box.Add_TextChanged({ [Console]::WriteLine($box.Text) })
    $form.ShowDialog() | Out-Null`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  try {
    const window_id = Number(
      (
        await once(fixture.stdout, 'data', {
          signal: AbortSignal.timeout(15000),
        })
      )[0]
    );
    const pid = fixture.pid;
    const args = { pid, window_id };
    const resolved = JSON.parse(
      (await ask(root, {
        action: 'resolve',
        tool: 'get_window_state',
        arguments: args,
        callId: 'app',
      })) ?? 'null'
    );
    const app = resolved.result.value.bundle_id;
    assert.match(app, /^windows\.[0-9]+\.[0-9]+$/);
    process.env.HYPERNEO_DATA_DIR = root;
    const { resolveDesktopApps } = await import('../../daemon/src/lib/desktop/app-scope.ts');
    assert.ok('value' in (await resolveDesktopApps([app])));
    const call = (tool: string, fields: Record<string, unknown>, apps = [app]) =>
      dispatchDesktopCall(root, {
        worker: 'probe',
        workDir: root,
        apps,
        todo: 'live',
        todos: ['live'],
        tool,
        arguments: fields,
        callId: crypto.randomUUID(),
        effect: 'continue',
      });
    assert.equal(
      (await call('get_window_state', args, [app + '1'])).reason,
      'app_not_in_todo_scope'
    );
    assert.equal(
      (await call('get_window_state', { ...args, pid: process.pid })).reason,
      'target_unverified'
    );
    assert.equal((await call('click', args)).reason, 'stale_revision');
    const list = await call('list_windows', {});
    assert.deepEqual(
      [
        ...new Set(
          (list.structuredContent as { windows: { pid: number }[] }).windows.map((w) => w.pid)
        ),
      ],
      [pid]
    );
    for (const tool of ['click', 'type_text']) {
      const read = await call('get_window_state', args);
      assert.equal(read.reason, null);
      assert.ok(read.content?.some((c) => c.type === 'image'));
      const tree = read.structuredContent as {
        ui_tree_revision: number;
        elements: { role: string; element_token: string }[];
      };
      const element_token = tree.elements.find((e) => e.role === 'Edit')?.element_token;
      assert.ok(element_token);
      const input = {
        ...args,
        element_token,
        ui_tree_revision: tree.ui_tree_revision,
      };
      const typed =
        tool === 'type_text'
          ? once(fixture.stdout, 'data', { signal: AbortSignal.timeout(20000) })
          : null;
      const result = await call(tool, typed ? { ...input, text: 'proof' } : input);
      assert.equal(result.reason, null, JSON.stringify(result));
      assert.equal(result.dispatched, true);
      if (typed) assert.equal(String((await typed)[0]).trim(), 'proof');
    }
    const cancelled = await ask(root, {
      action: 'cancelTurn',
      worker: 'probe',
      callIds: ['cancelled'],
    });
    assert.equal(JSON.parse(cancelled ?? 'null').result.state, 'stopped');
    const cancelledCall = await dispatchDesktopCall(root, {
      worker: 'probe',
      workDir: root,
      apps: [app],
      todo: 'live',
      todos: ['live'],
      tool: 'get_window_state',
      arguments: args,
      callId: 'cancelled',
    });
    assert.equal(cancelledCall.dispatched, false);
    await ask(root, { action: 'endTodos', ended: ['live'], todos: [] });
    assert.equal((await call('get_window_state', args)).dispatched, false);
    console.log(
      'Windows grant=matched screenshot=present click=dispatched text=proof ended=refused'
    );
  } finally {
    fixture.kill();
  }
}
