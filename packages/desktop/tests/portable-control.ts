import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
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
  if (process.platform === 'win32') {
    await windowsInput();
  }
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
      '-STA',
      '-Command',
      `Add-Type -AssemblyName PresentationFramework
    $form = New-Object System.Windows.Window
    $form.Title = 'Desktop input proof'
    $form.Width = 360
    $form.Height = 160
    $box = New-Object System.Windows.Controls.TextBox
    $box.Name = 'ProofInput'
    $form.Content = $box
    $form.Add_ContentRendered({
      $handle = [System.Windows.Interop.WindowInteropHelper]::new($form).Handle
      [Console]::WriteLine($handle.ToInt64())
    })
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
    await windowsStops(app, args);
    process.env.HYPERNEO_DATA_DIR = root;
    const { resolveDesktopApps } = await import('../../daemon/src/lib/desktop/app-scope.ts');
    process.env.HYPERNEO_DATA_DIR = join(root, 'offline');
    try {
      assert.deepEqual(await resolveDesktopApps([app]), {
        reason: 'desktop_app_not_connected: Open HyperNeo Desktop on this PC.',
      });
    } finally {
      process.env.HYPERNEO_DATA_DIR = root;
    }
    assert.ok('value' in (await resolveDesktopApps([app])));
    assert.deepEqual(await resolveDesktopApps([app + '1']), { missing: app + '1' });
    const { createDesktopAccessOperation } = await import(
      '../../daemon/src/lib/desktop/access-operation.ts'
    );
    const access = createDesktopAccessOperation({ dataDir: root });
    const neo = { source: 'mcp', role: 'neo' } as const;
    assert.deepEqual(await access.execute({ app }, neo), { ok: true, bundleId: app });
    assert.match(
      JSON.stringify(await access.execute({ app: app + '1' }, neo)),
      /target_unverified/
    );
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
    assert.equal((await call('launch_app', { bundle_id: app })).reason, 'tool_not_allowed');
    assert.equal(
      (await call('get_window_state', { ...args, since: 'latest' })).reason,
      'since_unsupported'
    );
    assert.equal((await call('click', args)).reason, 'stale_revision');
    const list = await call('list_windows', {});
    assert.equal(list.reason, null);
    const { windows } = list.structuredContent as {
      windows: { pid: number; window_id: number; title: string }[];
    };
    assert.deepEqual([...new Set(windows.map((w) => w.pid))], [pid]);
    assert.equal(windows.find((w) => w.window_id === window_id)?.title, 'Desktop input proof');
    const locate = await call('get_window_state', { ...args, locate: { element_token: 'old' } });
    assert.equal(locate.reason, 'locate_unsupported');
    assert.equal(locate.dispatched, false);
    const elements = await call('get_window_state', {
      ...args,
      tree_format: 'elements',
      max_elements: 600,
      verbose: true,
      session: 'proof',
    });
    assert.equal(elements.reason, null);
    assert.ok(!elements.content?.some((c) => c.type === 'image'));
    assert.ok(Array.isArray((elements.structuredContent as { elements: unknown }).elements));
    assert.ok(!Object.hasOwn(elements.structuredContent as object, 'tree_markdown'));
    for (const tool of ['click', 'type_text']) {
      const read = await call('get_window_state', args);
      assert.equal(read.reason, null);
      assert.ok(read.content?.some((c) => c.type === 'image'));
      const tree = read.structuredContent as {
        ui_tree_revision: number;
        elements_complete: boolean;
        truncated: boolean;
        elements: {
          role: string;
          element_token: string;
          enabled: boolean;
          is_password?: boolean;
        }[];
      };
      assert.equal(tree.elements_complete, true);
      assert.equal(tree.truncated, false);
      const field = tree.elements.find((e) => e.role === 'Edit');
      assert.equal(field?.enabled, true);
      assert.equal(field?.is_password, false);
      const element_token = field.element_token;
      assert.ok(element_token);
      const input = {
        ...args,
        element_token,
        ui_tree_revision: tree.ui_tree_revision,
      };
      if (tool === 'click') {
        for (const option of [{ button: 'right' }, { button: 'middle' }, { action: 'press' }]) {
          const refused = await call(tool, { ...input, ...option });
          assert.equal(refused.reason, 'click_options_unsupported');
          assert.equal(refused.dispatched, false);
        }
      }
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

async function windowsStops(app: string, args: Record<string, unknown>) {
  const dir = join(root, 'stops');
  mkdirSync(dir);
  const exe = join(dir, 'control.exe');
  copyFileSync(process.argv[2] + '.exe', exe);
  copyFileSync(exe, join(dir, 'cua-driver.exe'));
  writeFileSync(
    join(dir, 'runtime.json'),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() })
  );
  const request = {
    action: 'dispatch',
    worker: 'busy',
    todo: 'live',
    todos: ['live'],
    apps: ['windows.1.1'],
    tool: 'list_windows',
    arguments: {},
    callId: 'held',
  };
  for (const restart of [false, true]) {
    const control = spawn(exe, [dir], { stdio: ['pipe', 'pipe', 'inherit'] });
    const exited = once(control, 'exit');
    try {
      assert.equal(String((await once(control.stdout, 'data'))[0]).trim(), 'ready');
      if (restart) {
        const result = JSON.parse(
          (await ask(dir, { ...request, worker: 'other', callId: 'retry' }, 2000)) ?? 'null'
        );
        assert.equal(result.result.reason, 'desktop_not_enabled');
        assert.equal(result.result.dispatched, false);
        writeFileSync(join(dir, 'input-mode'), '');
        for (const command of [
          { action: 'stop', worker: 'failure' },
          { action: 'stop', worker: 'stop' },
          { action: 'cancelTurn', worker: 'cancelTurn', callIds: ['press'] },
          { action: 'endTodos', ended: ['live'], todos: [] },
        ]) {
          for (const marker of ['sent', 'closed']) rmSync(join(dir, marker), { force: true });
          const worker = command.worker ?? command.action;
          const failClose = worker === 'failure';
          if (failClose) writeFileSync(join(dir, 'fail-close'), '');
          const scoped = { ...request, apps: [app], worker };
          const read = await ask(dir, { ...scoped, tool: 'get_window_state', arguments: args });
          assert.equal(JSON.parse(read ?? 'null').result.decision, 'allowed');
          const events = watch(dir);
          try {
            const started = new Promise<void>((resolve, reject) => {
              events.on('error', reject);
              events.on('change', () => {
                if (existsSync(join(dir, 'sent'))) resolve();
              });
            });
            const input = ask(
              dir,
              {
                ...scoped,
                callId: 'press',
                tool: 'click',
                arguments: { ...args, element_token: 's00000001:1', ui_tree_revision: 1 },
              },
              10000
            );
            await Promise.race([
              started,
              input.then(() => assert.fail('click never reached driver')),
            ]);
            if (worker === 'stop') {
              const shape = {
                tree_format: 'elements',
                max_elements: 600,
                verbose: true,
                session: 'read',
                query: 'ProofInput',
                max_depth: 3,
                timeout_ms: 5000,
                max_image_dimension: 800,
                capture_mode: 'ax',
              };
              const parallel = await ask(
                dir,
                {
                  ...scoped,
                  worker: 'reader',
                  tool: 'get_window_state',
                  arguments: { ...args, ...shape },
                },
                3000
              );
              assert.deepEqual(JSON.parse(parallel ?? 'null').result.structuredContent.request, {
                ...args,
                ...shape,
                include_screenshot: false,
              });
            }
            for (const unrelated of [
              { action: 'cancelTurn', worker, callIds: ['other'] },
              { action: 'cancelTurn', worker: 'other', callIds: ['press'] },
              { action: 'endTodos', ended: ['other'], todos: ['live'] },
            ]) {
              const reply = await ask(dir, unrelated, 2000);
              assert.equal(JSON.parse(reply ?? 'null').result.state, 'stopped');
              assert.equal(existsSync(join(dir, 'closed')), false);
            }
            const stop = await ask(dir, command, 6000);
            assert.equal(JSON.parse(stop ?? 'null')?.result.state, 'stopped');
            const reason = JSON.parse((await input) ?? 'null').result.reason;
            if (failClose) {
              assert.equal(reason, 'stop_unconfirmed');
              assert.equal(existsSync(join(dir, 'fail-close')), false);
              continue;
            }
            assert.ok(existsSync(join(dir, 'closed')), 'stop acknowledged before driver shutdown');
            assert.equal(reason, 'turn_stopped');
            console.log('active input closed before %s confirmation', command.action);
          } finally {
            events.close();
          }
        }
        continue;
      }
      const pending = [];
      for (let i = 0; i < 16; i++) {
        const marker = join(dir, 'busy');
        rmSync(marker, { force: true });
        const watcher = watch(dir);
        try {
          const held = new Promise<void>((resolve, reject) => {
            watcher.on('error', reject);
            watcher.on('change', () => {
              if (existsSync(marker)) resolve();
            });
          });
          const running = ask(dir, { ...request, callId: i ? 'held-' + i : 'held' });
          pending.push(running);
          await Promise.race([held, running.then(() => assert.fail('driver never held a call'))]);
        } finally {
          watcher.close();
        }
      }
      process.env.HYPERNEO_DATA_DIR = dir;
      const { resolveDesktopApps } = await import('../../daemon/src/lib/desktop/app-scope.ts');
      try {
        for (const command of [
          { action: 'stop', worker: 'other' },
          { action: 'cancelTurn', worker: 'busy', callIds: ['held'] },
        ]) {
          const reply = await ask(dir, command, 2000);
          assert.equal(JSON.parse(reply ?? 'null')?.result?.state, 'stopped', command.action);
        }
        assert.equal(existsSync(join(dir, 'desktop', 'workers', 'other', 'stopped')), true);
        assert.deepEqual(await resolveDesktopApps([app]), { reason: 'desktop_busy' });
        await Promise.all(pending);
      } finally {
        process.env.HYPERNEO_DATA_DIR = root;
      }
    } finally {
      control.stdin.end('stop\n');
      assert.equal((await exited)[0], 0);
    }
  }
  console.log('busy stop=confirmed cancel=confirmed restart=refused');
}
