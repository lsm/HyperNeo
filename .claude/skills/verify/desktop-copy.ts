import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { registerOperationMcpTools } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import type { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { McpAuditLogRepository } from '../../../packages/daemon/src/storage/repositories/mcp-audit-log-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'data/desktop'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
process.env.HYPERNEO_SPACE = 'on';

const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1',
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, verbose: false });
const copyArrived = Promise.withResolvers<void>();
const releaseCopy = Promise.withResolvers<boolean>();
const sample = { change_count: 4, byte_length: 10, type: 'text' };
const marker = 'synthetic-clipboard-content';
const bundle = 'org.example.fixture';
let nextCopy: boolean | Promise<boolean> | 'legacy' | 'overwrite' | 'empty' | 'unverifiable' | null = releaseCopy.promise;
let nextClear: 'clipboard_person_present' | 'tool_not_allowed' | null = 'clipboard_person_present';
let nextSave: 'owner_declined' | 'tool_not_allowed' | 'malformed' | null = 'owner_declined';
const savedBytes = { byte_length: 10 };
const empty = { change_count: 5, byte_length: null, type: null };
const host = createServer((socket) => {
  let line = '';
  socket.on('data', async (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const request = JSON.parse(line);
    const status = request.tool === 'clipboard_status';
    if (request.tool === 'clipboard_save') {
      assert.deepEqual(request.arguments, { pid: 123, filename: 'capture.bin' });
      const reason = nextSave === 'malformed' ? null : nextSave;
      socket.end(JSON.stringify({ ok: true, result: {
        call_id: request.callId, bundle_id: bundle, class: 'keyboard',
        decision: reason ? 'refused' : 'allowed', reason, dispatched: !reason,
        structuredContent: { byte_length: nextSave === 'malformed' ? -1 : savedBytes.byte_length, contents: marker },
        clipboard_changed: true,
        content: [{ type: 'text', text: marker }],
      } }) + '\n');
      return;
    }
    if (request.tool === 'clipboard_clear') {
      socket.end(JSON.stringify({ ok: true, result: {
        call_id: request.callId, bundle_id: bundle, class: 'keyboard',
        decision: nextClear ? 'refused' : 'allowed', reason: nextClear, dispatched: !nextClear,
        structuredContent: { ...empty, contents: marker },
        content: [{ type: 'text', text: marker }],
      } }) + '\n');
      return;
    }
    if (request.arguments.copy_step) copyArrived.resolve();
    const changed = status ? null : await nextCopy;
    socket.end(JSON.stringify({ ok: true, result: {
      call_id: request.callId, bundle_id: bundle, class: status ? 'observe' : 'pointer',
      decision: 'allowed', reason: null, dispatched: !status,
      ...(status ? { structuredContent: { ...sample, contents: marker }, content: [{ type: 'text', text: marker }] }
        : changed === null ? {} : changed === 'legacy' ? { clipboard_changed: true }
        : changed === 'unverifiable' ? { clipboard: 'unverifiable', clipboard_changed: true } : {
          clipboard: { changed: Boolean(changed), was_empty: changed === 'overwrite' ? false : true,
            byte_length: changed === 'empty' ? 0 : changed ? sample.byte_length : null,
            type: changed ? sample.type : null, contents: marker },
        }),
    } }) + '\n');
  });
});

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  host.listen(fixtureEndpoint(join(run, 'data')));
  await once(host, 'listening');
  const worker = await app.sessionManager.createSession({ workspacePath: run, title: 'Copy fixture' });
  const neo = `neo:${crypto.randomUUID()}`;
  const db = app.db.getDatabase();
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
              VALUES (?, ?, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'active', '{}', '{}')`).run(neo, neo, run);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  const ask = 'copy-ask';
  const todo = 'copy-todo';
  const apps = JSON.stringify([{ bundleId: bundle, name: 'Fixture', seen: 'all' }]);
  store.openMatter({ id: ask, sessionId: neo, projectId: null, originMessageId: null, title: 'Copy fixture', request: 'Copy the fixture', createdAt: 1 });
  store.addTodo(todo, ask, { title: 'Transfer fixture', doneWhen: 'Fixture copied to the clipboard', instruction: null, check: null, named: null }, 1);
  new NeoTodoSessionRepository(db).bind(todo, { adapter: 'hyperneo', id: worker }, 2);
  db.prepare('UPDATE neo_matters SET desktop_apps=? WHERE id=?').run(apps, ask);
  db.prepare("UPDATE neo_todos SET desktop_apps=?, state='doing', approved_at=2 WHERE id=?").run(apps, todo);

  const tools = new Map<string, ReturnType<typeof createOperationMcpHandler>>();
  const registration = await app.sessionManager.getSession(worker)!.getOperationMcpRegistration();
  registration[3] = 'desktop';
  registerOperationMcpTools((name, _description, _schema, call) => tools.set(name, call), ...registration);
  const status = await tools.get('clipboard_status')!({ pid: 123 });
  assert.deepEqual(JSON.parse(status.content[0].text).structuredContent, sample);
  assert.equal(status.content.length, 1);
  assert(!JSON.stringify(status).includes(marker));
  const clear = async () => {
    const reply = await tools.get('clipboard_clear')!({ pid: 123 });
    assert(!JSON.stringify(reply).includes(marker));
    return JSON.parse(reply.content[0].text);
  };
  assert.equal((await clear()).reason, process.platform === 'darwin' ? 'clipboard_person_present' : 'unverifiable');
  nextClear = 'tool_not_allowed';
  assert.equal((await clear()).reason, 'unverifiable');
  if (process.platform === 'darwin') {
    nextClear = null;
    assert.deepEqual((await clear()).structuredContent, empty);
  }
  const save = async () => {
    const reply = await tools.get('clipboard_save')!({ pid: 123, filename: 'capture.bin' });
    assert.equal(reply.content.length, 1);
    assert(!JSON.stringify(reply).includes(marker));
    const parsed = JSON.parse(reply.content[0].text);
    assert(!('clipboard_changed' in parsed));
    return parsed;
  };
  assert.equal((await save()).reason, process.platform === 'darwin' ? 'owner_declined' : 'unverifiable');
  nextSave = 'tool_not_allowed';
  assert.equal((await save()).reason, 'unverifiable');
  if (process.platform === 'darwin') {
    nextSave = 'malformed';
    const malformed = await save();
    assert.equal(malformed.reason, 'unverifiable');
    assert(!('structuredContent' in malformed));
    nextSave = null;
    const saved = await save();
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.structuredContent, savedBytes);
  }

  let accepted = 0;
  let refused = 0;
  const report = async (text: string, copySteps?: string[]) => {
    const reply = await tools.get('report')!({ kind: 'done', text, copySteps });
    if (reply.isError) refused++;
    else if (reply.content[0].text === 'Report received.') accepted++;
    return reply;
  };
  const refusal = async (text: string, steps?: string[]) => {
    const value = await report(text, steps);
    assert.equal(value.isError, true, `Unexpected report result for ${text}: ${value.content[0].text}`);
    assert.match(value.content[0].text, /^clipboard_unchanged:/);
  };
  const audit = new McpAuditLogRepository(db);
  if (process.platform === 'darwin') {
    const receipt = audit.listBySession(worker).find((entry) => {
      const summary = JSON.parse(entry.paramsSummary ?? '{}');
      return summary.tool === 'clipboard_clear' && summary.dispatched;
    });
    assert(receipt);
    assert.deepEqual(JSON.parse(receipt.paramsSummary!).cleared, empty);
    const saveReceipt = audit.listBySession(worker).map((entry) => JSON.parse(entry.paramsSummary ?? '{}')).find((summary) => summary.tool === 'clipboard_save' && summary.saved);
    assert.deepEqual(saveReceipt?.saved, savedBytes);
    assert(!JSON.stringify(saveReceipt).includes('capture.bin'));
  }
  audit.createEntry({ sessionId: worker, toolName: 'desktop.call', paramsSummary: JSON.stringify({ todo: 'earlier-todo', copyStep: 'copy-value', clipboardChanged: true }) });
  await refusal('Task finished');
  db.prepare("UPDATE neo_todos SET done_when = 'Fixture ready', instruction = 'Read clipboard status' WHERE id = ?").run(todo);
  await refusal('Copied the fixture to the clipboard');
  await refusal('Copied the tracking number');
  db.prepare("UPDATE neo_todos SET done_when = 'Value copied' WHERE id = ?").run(todo);
  await refusal('Value ready');
  db.prepare("UPDATE neo_todos SET instruction = 'Copy the tracking number', done_when = 'Fixture ready' WHERE id = ?").run(todo);
  await refusal('Done, copied it');
  const clickUnlabeled = () => tools.get('click')!({ pid: 123, window_id: 7, element_token: 's00000001:2' });
  db.prepare("UPDATE neo_todos SET instruction = 'Copy the build log into the ticket', done_when = 'Build log copied into the ticket' WHERE id = ?").run(todo);
  nextCopy = false;
  assert.equal(JSON.parse((await clickUnlabeled()).content[0].text).clipboard.changed, false);
  assert.equal((await report('Copied the build log into the ticket')).content[0].text, 'Report received.');
  db.prepare("UPDATE neo_todos SET instruction = 'Copy the tracking number into the ticket', done_when = 'Tracking number copied into the ticket' WHERE id = ?").run(todo);
  assert.equal((await report('Copied the tracking number into the ticket')).content[0].text, 'Report received.');
  db.prepare("UPDATE neo_todos SET instruction = 'Copy the fixture to the clipboard', done_when = 'Fixture ready' WHERE id = ?").run(todo);
  nextCopy = null;
  assert.equal(JSON.parse((await clickUnlabeled()).content[0].text).clipboard, 'unverifiable');
  nextCopy = 'legacy';
  const unlabeledLegacy = JSON.parse((await clickUnlabeled()).content[0].text);
  assert.equal(unlabeledLegacy.clipboard, 'unverifiable');
  assert(!('clipboard_changed' in unlabeledLegacy));
  await refusal('The fixture is ready');
  nextCopy = 'overwrite';
  assert.equal(JSON.parse((await clickUnlabeled()).content[0].text).clipboard.was_empty, false);
  await refusal('Replaced pre-existing clipboard data');
  nextCopy = 'empty';
  assert.equal(JSON.parse((await clickUnlabeled()).content[0].text).clipboard.byte_length, 0);
  await refusal('Empty copy');
  nextCopy = true;
  const unlabeled = await clickUnlabeled();
  assert.deepEqual(JSON.parse(unlabeled.content[0].text).clipboard, {
    changed: true, was_empty: true, byte_length: 10, type: 'text',
  });
  assert(!JSON.stringify(unlabeled).includes(marker));
  assert.equal((await report('The fixture was copied to the clipboard')).content[0].text, 'Report received.');
  await refusal('No matching attempt yet', ['copy-value']);
  const click = () => tools.get('click')!({ pid: 123, window_id: 7, element_token: 's00000001:2', copy_step: 'copy-value' });
  nextCopy = releaseCopy.promise;
  const pending = click();
  await copyArrived.promise;
  const pendingEntry = audit.listBySession(worker).find((entry) =>
    JSON.parse(entry.paramsSummary ?? '{}').reason === 'copy_pending'
  );
  assert(pendingEntry);
  await refusal('Still running');
  await delay(20);
  const releasedAt = Date.now();
  releaseCopy.resolve(false);
  assert.equal(JSON.parse((await pending).content[0].text).clipboard_changed, false);
  const settledEntry = audit.listBySession(worker).find((entry) => entry.id === pendingEntry.id);
  assert(settledEntry);
  assert(settledEntry.timestamp >= releasedAt, 'The copy audit should show when the result was recorded');
  await refusal('No clipboard change');
  nextCopy = true;
  assert.equal(JSON.parse((await click()).content[0].text).clipboard_changed, true);
  await refusal('Another copy is missing', ['copy-value', 'other-step']);
  assert.equal((await report('Copy verified', ['copy-value'])).content[0].text, 'Report received.');
  nextCopy = 'unverifiable';
  assert.equal(JSON.parse((await click()).content[0].text).clipboard_changed, false);
  await refusal('Copy evidence was unverifiable', ['copy-value']);
  nextCopy = 'legacy';
  const legacy = JSON.parse((await click()).content[0].text);
  assert.equal(legacy.clipboard_changed, false);
  assert.equal(legacy.clipboard, 'unverifiable');
  await refusal('The older host could not prove a copy', ['copy-value']);
  assert(audit.listBySession(worker).some((entry) => {
    const summary = JSON.parse(entry.paramsSummary ?? '{}');
    return summary.todo === todo && !summary.copyStep && summary.clipboard?.changed === true;
  }));
  const attempts = audit.listBySession(worker).flatMap((entry) => {
    const summary = JSON.parse(entry.paramsSummary ?? '{}');
    return summary.todo === todo && summary.copyStep ? [summary.clipboard?.changed === true] : [];
  });
  assert.equal(attempts.length, 4);
  assert(attempts.includes(false) && attempts.includes(true));
  assert(!JSON.stringify(audit.listBySession(worker)).includes(marker));
  const evidence = { metadata: sample, refused, accepted, auditedAttempts: attempts.length,
    clear_receipt: process.platform === 'darwin' ? empty : 'unverifiable',
    save_receipt: process.platform === 'darwin' ? savedBytes : 'unverifiable',
    auditTimestampAdvanced: settledEntry.timestamp > pendingEntry.timestamp };
  writeFileSync(join(run, 'evidence/clipboard.json'), JSON.stringify(evidence, null, 2));
  console.log(`desktop copy PASS refused_reports=${refused} accepted_reports=${accepted} audited_attempts=${attempts.length} overwrite=refused empty_write=refused legacy_copy=refused settlement_timestamp=advanced`);
} finally {
  releaseCopy.resolve(false);
  await new Promise<void>((done) => host.close(() => done()));
  await app.cleanup();
}
