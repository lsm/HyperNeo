#!/usr/bin/env bun
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';

const home = process.env.HOME!;
const run = join(home, '..');
const evidence = join(run, 'evidence');
const scope = join(
  home,
  'Library/Application Support/Claude/claude-code-sessions/synthetic/account'
);
const statePath = join(evidence, 'native-sessions.json');
type Session = {
  id: string;
  title: string;
  cwd: string;
  permissionMode: string;
  pid: number;
  status: string;
  remoteActive?: boolean;
  waitingFor?: string;
  background?: boolean;
};
const sessions: Session[] = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : [];
const flag = (name: string) => process.argv[process.argv.indexOf(name) + 1];
const fault = () =>
  existsSync(join(evidence, 'fault')) ? readFileSync(join(evidence, 'fault'), 'utf8') : '';
const save = () => {
  writeFileSync(`${statePath}.${process.pid}`, JSON.stringify(sessions));
  renameSync(`${statePath}.${process.pid}`, statePath);
};
const recordPath = (s: Session) => join(scope, `local_${s.id}.json`);
const transcript = (s: Session) => {
  const dir = join(home, '.claude/projects', s.cwd.replace(/[/.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  return join(dir, `${s.id}.jsonl`);
};
const append = (s: Session, entry: Record<string, unknown>) =>
  appendFileSync(
    transcript(s),
    `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`
  );
const log = (entry: Record<string, unknown>) =>
  appendFileSync(join(evidence, 'native-events.jsonl'), `${JSON.stringify(entry)}\n`);
function nativeToolResult(
  helper: Session,
  tool: string,
  target: Session,
  results: readonly ({ value: unknown } | { error: string })[],
  enabled?: boolean
) {
  for (const result of results) {
    const id = crypto.randomUUID();
    append(helper, {
      type: 'assistant',
      uuid: crypto.randomUUID(),
      message: {
        content: [
          {
            type: 'tool_use',
            name: `mcp__ccd_session_mgmt__${tool}`,
            id,
            input: { session_id: `local_${target.id}`, enabled },
          },
        ],
        stop_reason: 'tool_use',
      },
    });
    append(helper, {
      type: 'user',
      uuid: crypto.randomUUID(),
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            ...('error' in result
              ? { content: result.error, is_error: true }
              : { content: JSON.stringify(result.value) }),
          },
        ],
      },
    });
  }
  append(helper, {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    message: { content: [{ type: 'text', text: 'Complete' }], stop_reason: 'end_turn' },
  });
}
const registerNativeSession = (
  s: Session,
  entrypoint = 'claude-desktop',
  extra: Record<string, unknown> = {}
) => {
  const registrations = join(home, '.claude/sessions');
  mkdirSync(registrations, { recursive: true });
  writeFileSync(
    join(registrations, `${s.pid}.json`),
    JSON.stringify({
      sessionId: s.id,
      pid: s.pid,
      procStart: 1,
      entrypoint,
      version: '2.1.302',
      peerProtocol: 1,
      peerFeatures: ['notify_idle'],
      messagingSocketPath: join(run, `${s.pid}.sock`),
      ...extra,
    })
  );
};

const resumed = process.argv.includes('--resume')
  ? sessions.find((s) => s.id === flag('--resume'))
  : undefined;
if (process.argv.includes('--bg') && resumed && !resumed.pid) {
  const keeper = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
  keeper.unref();
  resumed.pid = keeper.pid!;
  resumed.status = 'idle';
  resumed.background = true;
  resumed.remoteActive = true;
  registerNativeSession(resumed, 'cli', {
    procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(keeper.pid)], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim(),
    bridgeSessionId: 'session_SyntheticBackground',
  });
  save();
  log({ kind: 'background', id: resumed.id, args: process.argv.slice(2) });
  process.stdout.write(`backgrounded · ${resumed.id.slice(0, 8)} (idle)\n`);
} else if (process.argv.includes('--bg')) {
  const id = crypto.randomUUID();
  sessions.push({
    id,
    title: flag('-n'),
    cwd: process.cwd(),
    permissionMode: process.argv.includes('--permission-mode') ? flag('--permission-mode') : '',
    pid: process.pid,
    status: 'idle',
    background: true,
  });
  save();
  log({ kind: 'background', args: process.argv.slice(2) });
  process.stdout.write(`backgrounded · ${id.slice(0, 8)} · ${flag('-n')}\n`);
} else if (process.argv.includes('agents')) {
  if (fault() === 'count-approval-probes') log({ kind: 'agents-probe' });
  process.stdout.write(
    JSON.stringify(
      sessions
        .filter((s) => s.pid)
        .map((s) => ({
          sessionId: s.id,
          pid: s.pid,
          cwd: s.cwd,
          status: s.status,
          name: s.title,
          waitingFor: s.waitingFor,
          ...(s.background ? { id: s.id.slice(0, 8), kind: 'background' } : {}),
        }))
    )
  );
} else if (process.argv.includes('--synthetic-desktop-import')) {
  if (fault() === 'hanging-import') {
    process.on('SIGHUP', () => {});
    writeFileSync(join(evidence, 'hanging-import.pid'), String(process.pid));
    log({ kind: 'hanging-import' });
    await new Promise((resolve) => setTimeout(resolve, 300000));
    process.exit(1);
  }
  const s = sessions.find((s) => s.id === flag('--resume'))!;
  if (fault() === 'missing-import') process.exit(1);
  if (s.permissionMode === 'bypassPermissions') s.permissionMode = 'acceptEdits';
  const blockedPath = join(evidence, 'blocked-imports.json');
  const blocked: string[] = existsSync(blockedPath)
    ? JSON.parse(readFileSync(blockedPath, 'utf8'))
    : [];
  const staysDead =
    (existsSync(recordPath(s)) && fault() !== 'start-on-reopen') ||
    blocked.includes(s.id) ||
    (fault() === 'dead-helpers' && s.title === 'desktop-wake') ||
    (fault() === 'compacted-replacement-stopped' && s.title.startsWith('desktop-helper-'));
  if (!staysDead) s.pid ||= 9000 + sessions.indexOf(s);
  mkdirSync(scope, { recursive: true });
  writeFileSync(
    recordPath(s),
    JSON.stringify({
      sessionId: `local_${s.id}`,
      cliSessionId: s.id,
      title: s.title,
      cwd: s.cwd,
      lastActivityAt: Date.now(),
      permissionMode: s.permissionMode,
    })
  );
  registerNativeSession(s);
  save();
  log({ kind: 'import', id: s.id, mode: s.permissionMode });
} else if (process.argv.includes('--session-id')) {
  if (fault().startsWith('type-on-helper-start:') && flag('-n').startsWith('desktop-helper-')) {
    const target = sessions.find((session) => session.id === fault().split(':')[1])!;
    append(target, {
      type: 'user',
      uuid: crypto.randomUUID(),
      turnOrigin: 'human',
      origin: { kind: 'human' },
      message: { content: 'Synthetic input while the helper starts' },
    });
    log({ kind: 'typed-during-helper-start', target: target.id });
  }
  if (fault() === 'fail-helper-prepare' && flag('-n').startsWith('desktop-helper-')) {
    log({ kind: 'prepare-refused' });
    process.stderr.write('Synthetic replacement could not start');
    process.exit(1);
  }
  if (fault() === 'slow-helper' && flag('-n') === 'desktop-wake')
    await new Promise((resolve) => setTimeout(resolve, 250));
  const s: Session = {
    id: flag('--session-id'),
    title: flag('-n'),
    cwd: process.cwd(),
    permissionMode: flag('--permission-mode'),
    pid: 0,
    status: 'idle',
  };
  sessions.push(s);
  save();
  const text = process.argv.at(-1)!;
  append(s, {
    type: 'user',
    uuid: crypto.randomUUID(),
    cwd: s.cwd,
    entrypoint: 'sdk-cli',
    permissionMode: s.permissionMode,
    message: { content: text },
  });
  append(s, {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    effort: 'medium',
    message: {
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'ready' }],
      stop_reason: 'end_turn',
    },
  });
  log({ kind: 'prepare', id: s.id, text, args: process.argv.slice(2) });
} else if (process.argv.includes('--resume')) {
  const target = sessions.find((s) => s.id === flag('--resume'))!;
  let message = '';
  for await (const line of console) {
    message = JSON.parse(line).message.content;
    break;
  }
  log({ kind: 'headless-turn', target: target.id, mode: flag('--permission-mode'), message });
  append(target, { type: 'user', uuid: crypto.randomUUID(), message: { content: message } });
  append(target, {
    type: 'assistant',
    uuid: crypto.randomUUID(),
    message: {
      content: [{ type: 'text', text: `Completed: ${message}` }],
      stop_reason: 'end_turn',
    },
  });
  process.stdout.write(`${JSON.stringify({ type: 'result' })}\n`);
} else if (process.argv.includes('HyperNeo relay')) {
  const prompt = process.argv.at(-1)!;
  const named = /to the session named ("(?:[^"\\]|\\.)*")/.exec(prompt)!;
  const name: string = JSON.parse(named[1]);
  const helper = sessions.find((s) => s.title === name && s.pid)!;
  const text = prompt.split('<message>\n')[1].split('\n\n(Relayed from HyperNeo')[0];
  log({ kind: 'relay', helper: helper.id, mode: flag('--permission-mode'), text });
  const unified = helper.title.startsWith('desktop-helper-') && helper.title.endsWith(helper.id);
  const forwards =
    helper.title === 'desktop-wake' || (unified && text.includes('<native_forward_request>\n'));
  if (helper.title === 'neo-helper' || forwards || unified) {
    append(helper, {
      type: 'user',
      uuid: crypto.randomUUID(),
      message: {
        content: `<cross-session-message from="uds:/synthetic.sock">\n${text}\n</cross-session-message>`,
      },
    });
  }
  if (unified) {
    const compacted = readFileSync(transcript(helper), 'utf8').split('"isCompactSummary":true');
    const briefOpening = "You are HyperNeo's helper for Claude Code sessions in Claude Desktop.";
    if (compacted.length > 1 && text.startsWith(briefOpening)) {
      const split = fault() === 'compacted-split-reply';
      if (split)
        append(helper, {
          type: 'assistant',
          message: {
            content: [{ type: 'thinking', thinking: 'Reviewed.' }],
            stop_reason: 'end_turn',
          },
        });
      append(helper, {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'Understood.' }],
          stop_reason: 'end_turn',
        },
      });
      log({ kind: 'rebriefed', helper: helper.id });
      process.exit(0);
    }
    if (compacted.length > 1 && !compacted.at(-1)!.includes(briefOpening)) {
      log({ kind: 'compacted-refused', helper: helper.id });
      process.exit(0);
    }
  }
  if (helper.title === 'neo-helper' || (unified && !forwards)) {
    const id = /local_([\da-f-]+)/.exec(text)![1];
    const target = sessions.find((s) => s.id === id)!;
    const record = JSON.parse(readFileSync(recordPath(target), 'utf8'));
    if (text.startsWith('Call only the native Desktop tool mcp__ccd_session_mgmt__get_session')) {
      if (fault() === `hold-rc-read:${id}`) {
        log({ kind: 'rc-read-held', target: id });
        process.exit(0);
      }
      const remoteControlActive =
        fault() !== 'rc-auto-mode-denied' &&
        (target.remoteActive ?? record.remoteControlUserEnabled === true);
      nativeToolResult(helper, 'get_session', target, [{ value: { remoteControlActive } }]);
      log({ kind: 'rc-read', target: id, remoteControlActive });
      process.exit(0);
    }
    if (text.startsWith('Please archive')) {
      if (target.remoteActive) {
        log({ kind: 'archive-refused', target: id, reason: 'active Remote Control client' });
        process.exit(0);
      }
      target.pid = 0;
      save();
      if (fault() === `delay-archive:${id}`) {
        Bun.spawn(
          [
            process.execPath,
            '-e',
            `await Bun.sleep(6000); await Bun.write(process.argv[1], JSON.stringify({
            ...JSON.parse(process.argv[2]), isArchived: true, archiveSetAtMs: Date.now()
          }));`,
            recordPath(target),
            JSON.stringify(record),
          ],
          { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }
        ).unref();
      } else {
        writeFileSync(
          recordPath(target),
          JSON.stringify({ ...record, isArchived: true, archiveSetAtMs: Date.now() })
        );
      }
      log({ kind: 'archive', target: id });
      process.exit(0);
    }
    if (text.startsWith('Please unarchive')) {
      writeFileSync(recordPath(target), JSON.stringify({ ...record, isArchived: false }));
      log({ kind: 'unarchive', target: id });
      process.exit(0);
    }
    const enabled = !text.startsWith('Please turn off Remote Control');
    log({ kind: enabled ? 'rc-request' : 'rc-off', target: id, mode: helper.permissionMode });
    if (enabled && fault() === 'rc-auto-mode-denied') {
      nativeToolResult(
        helper,
        'set_remote_control',
        target,
        [
          {
            error:
              "The server-side auto mode classifier gave no verdict for mcp__ccd_session_mgmt__set_remote_control: a hook changed this call's input after auto mode reviewed it, so the review no longer applies.",
          },
          {
            error:
              'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions].',
          },
        ],
        true
      );
      process.exit(0);
    }
    const bridges = record.bridgeSessionIds ?? [];
    const nextBridge = `session_SyntheticNativeB${bridges.length + 1}`;
    target.remoteActive = enabled;
    save();
    writeFileSync(
      recordPath(target),
      JSON.stringify({
        ...record,
        remoteControlUserEnabled: enabled,
        bridgeSessionIds: enabled ? [...bridges, nextBridge] : bridges,
      })
    );
    nativeToolResult(
      helper,
      'set_remote_control',
      target,
      [{ value: { sessionId: `local_${target.id}`, remoteControlState: enabled ? 'on' : 'off' } }],
      enabled
    );
  } else if (!forwards) {
    const current = JSON.parse(readFileSync(recordPath(helper), 'utf8'));
    if (existsSync(join(evidence, 'live-mode')))
      current.permissionMode = readFileSync(join(evidence, 'live-mode'), 'utf8');
    if (fault() === 'usage-limit') {
      process.stdout.write(readFileSync(join(evidence, 'limit-text'), 'utf8'));
      process.exit(1);
    }
    if (
      fault() === 'refused' ||
      (flag('--permission-mode') === 'bypassPermissions') !==
        (current.permissionMode === 'bypassPermissions')
    ) {
      process.stderr.write('Native peer message held for permission approval');
      process.exit(1);
    }
    log({
      kind: 'target-relay',
      target: helper.id,
      mode: flag('--permission-mode'),
      receiverMode: current.permissionMode,
      message: text,
    });
    append(helper, {
      type: 'user',
      uuid: crypto.randomUUID(),
      message: {
        content: `<cross-session-message from="uds:/synthetic.sock">\n${text}\n</cross-session-message>`,
      },
    });
    append(helper, {
      type: 'assistant',
      uuid: crypto.randomUUID(),
      message: { content: [{ type: 'text', text: `Completed: ${text}` }], stop_reason: 'end_turn' },
    });
  } else {
    const request: { session_id: string; message: string } = JSON.parse(
      text.split('<native_forward_request>\n')[1].split('\n</native_forward_request>')[0]
    );
    const target = sessions.find((s) => `local_${s.id}` === request.session_id)!;
    const wakeFault = fault();
    if (
      wakeFault === 'wake-recovery' ||
      wakeFault === 'wake-compacted' ||
      wakeFault === 'wake-headless' ||
      wakeFault === 'unified-refuse'
    ) {
      const prepared = readFileSync(transcript(helper), 'utf8');
      if (prepared.includes('Refusing wake fixture') || wakeFault === 'unified-refuse') {
        append(helper, {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'I did not forward this request.' }] },
        });
        log({ kind: 'wake-refused', helper: helper.id });
        process.exit(0);
      }
      target.pid ||= 9000 + sessions.indexOf(target);
      registerNativeSession(target, wakeFault === 'wake-headless' ? 'sdk-cli' : 'claude-desktop');
    }
    if (fault() === 'refused') {
      process.stderr.write('Native send_message refused');
      process.exit(1);
    }
    log({ kind: 'native-send', helper: helper.id, target: target.id, message: request.message });
    if (fault() === 'queued') {
      target.status = 'running';
      log({
        kind: 'native-queued',
        helper: helper.id,
        target: target.id,
        message: request.message,
      });
      save();
      process.stdout.write('Native message queued while target is mid-turn');
      process.exit(0);
    }
    append(target, {
      type: 'user',
      uuid: crypto.randomUUID(),
      message: {
        content: `<system-reminder>Native Desktop context</system-reminder>\n<cross-session-message from="local_${helper.id}" name="${helper.title}">\n${request.message}\n</cross-session-message>`,
      },
    });
    if (fault() === 'waiting') {
      target.status = 'waiting';
      target.waitingFor = 'permission prompt';
    } else {
      target.status = 'idle';
      delete target.waitingFor;
      append(target, {
        type: 'assistant',
        uuid: crypto.randomUUID(),
        message: {
          content: [{ type: 'text', text: `Completed: ${request.message}` }],
          stop_reason: 'end_turn',
        },
      });
    }
    save();
  }
  process.stdout.write('Synthetic native delivery observed');
} else {
  log({ kind: 'forbidden-cli', args: process.argv.slice(2) });
  process.exit(1);
}
