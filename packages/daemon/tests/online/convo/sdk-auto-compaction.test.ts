import { createLocalSocket } from '../../../src/lib/pairing/local-credential.ts';
import { testDirectories } from '../../helpers/temporary-directory';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '@hyperneo/shared';
import type { SDKMessage } from '@hyperneo/shared/sdk';

const createTestDirectory = testDirectories();

function isManualBoundary(message: SDKMessage): boolean {
  return (
    message.type === 'system' &&
    message.subtype === 'compact_boundary' &&
    message.compact_metadata.trigger === 'manual'
  );
}

test.each([
  'ordinary',
  'neo',
  'side',
  'opus1m',
  'opus-native',
  'neo1m',
  'daemon',
  'worker',
] as const)(
  '%s compaction keeps queued inputs',
  async (kind) => {
    const daemon = kind === 'daemon';
    const worker = kind === 'worker';
    const manual = daemon || worker;
    const side = kind === 'side';
    const neo = kind === 'neo' || kind === 'neo1m' || side;
    const oneM = kind.startsWith('opus') || kind === 'neo1m';
    const native = kind === 'opus-native';
    const model = oneM ? 'claude-opus-5-5' : 'claude-haiku-4-5-20251001';
    const percent = kind === 'neo1m' ? 10 : oneM ? 90 : 60;
    const capacity = oneM ? 1_000_000 : 200000;
    const run = createTestDirectory(join(tmpdir(), 'sdk-auto-compact-'));
    await mkdir(join(run, 'workspace'));
    await mkdir(join(run, 'home'));
    await mkdir(join(run, 'bin'));
    await writeFile(
      join(run, 'bin', 'gh'),
      '#!/bin/sh\necho Isolated_GitHub_request_refused >&2\nexit 1\n',
      { mode: 0o755 }
    );
    const probe = join(run, 'workspace', 'probe.txt');
    await writeFile(probe, 'Synthetic tool receipt.');
    const requests: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    const markers = [
      'COMPACT_QUEUED_1',
      'COMPACT_QUEUED_2',
      'COMPACT_QUEUED_3',
      'COMPACT_QUEUED_4',
    ];
    const queuedInput = Promise.withResolvers<void>();
    const receipts = new Map<string, unknown>();
    let turn = 0;
    let nativeCompactionUsage = 0;
    let summaryCalls = 0;
    let beforeCrossing: unknown;
    let daemonContext: unknown;
    let perModelBackstop: unknown;
    let held = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.url?.includes('count_tokens')) return res.end('{"input_tokens":1000}');
      if (req.url?.endsWith('/models')) {
        return res.end(
          JSON.stringify({ data: [{ id: model, max_input_tokens: capacity }], has_more: false })
        );
      }
      if (!req.url?.startsWith('/v1/messages')) {
        res.statusCode = 404;
        return res.end('{}');
      }
      const lastMessage = body.messages?.at(-1);
      const summary =
        lastMessage?.role === 'user' &&
        JSON.stringify(lastMessage.content).includes('detailed summary of the conversation');
      const active = !summary && body.tools?.some((tool: { name: string }) => tool.name === 'Read');
      requests.push({ active, summary, body });
      for (const message of body.messages ?? []) {
        if (!Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part.type === 'tool_result' && String(part.tool_use_id).startsWith('compact-read-'))
            receipts.set(part.tool_use_id, part);
        }
      }
      let content: Array<Record<string, unknown>>;
      let usage = 1000;
      if (active) {
        const history = JSON.stringify(body.messages);
        if (manual && history.includes(markers[0])) queuedInput.resolve();
        turn = manual
          ? turn + 1
          : history.includes('compact-read-2')
            ? 3
            : history.includes('compact-read-1')
              ? 2
              : 1;
        if (turn === 2) {
          held = true;
          await gate;
        }
        usage =
          turn === 2
            ? native
              ? nativeCompactionUsage
              : kind === 'neo1m'
                ? 310000
                : oneM
                  ? 905000
                  : neo
                    ? 190000
                    : 125000
            : turn === 1 && kind === 'neo1m'
              ? 290000
              : 1000;
        if (manual) usage = daemon && turn === 1 ? 125000 : 1000;
        content =
          !manual && turn <= 2
            ? [
                {
                  type: 'tool_use',
                  id: `compact-read-${turn}`,
                  name: 'Read',
                  input: { file_path: probe },
                },
              ]
            : [{ type: 'text', text: 'COMPACT_CONTINUED_SUCCESS' }];
      } else if (summary) {
        summaryCalls += 1;
        if (manual) {
          held = true;
          await gate;
        }
        content = [
          {
            type: 'text',
            text: '<analysis>Both file reads succeeded.</analysis>\n<summary>Continue SDK_COMPACTION_PROOF. Preserve queued markers and finish the task.</summary>',
          },
        ];
      } else {
        content = [{ type: 'text', text: 'SDK compaction proof' }];
      }
      const tool = content[0].type === 'tool_use';
      const message = {
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content,
        stop_reason: tool ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: usage, output_tokens: 20 },
      };
      if (!body.stream) return res.end(JSON.stringify(message));
      res.setHeader('content-type', 'text/event-stream');
      const event = (type: string, data: unknown) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      event('message_start', {
        type: 'message_start',
        message: { ...message, content: [], stop_reason: null },
      });
      event('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: tool
          ? { type: 'tool_use', id: content[0].id, name: 'Read', input: {} }
          : { type: 'text', text: '' },
      });
      event('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: tool
          ? { type: 'input_json_delta', partial_json: JSON.stringify(content[0].input) }
          : { type: 'text_delta', text: content[0].text },
      });
      event('content_block_stop', { type: 'content_block_stop', index: 0 });
      event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: message.stop_reason, stop_sequence: null },
        usage: { output_tokens: 20 },
      });
      event('message_stop', { type: 'message_stop' });
      res.end();
    });
    await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    const address = fixture.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback model address');
    if (oneM) {
      const { default: Anthropic } = await import('@anthropic-ai/sdk');
      const client = new Anthropic({
        apiKey: 'sk-synthetic-loopback-only',
        baseURL: `http://127.0.0.1:${address.port}`,
      });
      const page = await client.models.list();
      expect(page.data).toMatchObject([{ id: model, max_input_tokens: 1_000_000 }]);
    }
    const environment = {
      HOME: join(run, 'home'),
      PATH: `${join(run, 'bin')}:${process.env.PATH}`,
      NODE_ENV: 'test',
      HYPERNEO_USE_DEV_PROXY: '0',
      HYPERNEO_DATA_DIR: join(run, 'data'),
      HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
      CLAUDE_CONFIG_DIR: join(run, 'sdk'),
      TEST_SDK_SESSION_DIR: join(run, 'sdk'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    const prior = new Map(Object.keys(environment).map((key) => [key, process.env[key]]));
    Object.assign(process.env, environment);
    const { QueryOptionsBuilder } = await import('../../../src/lib/agent/query-options-builder.ts');
    const build = QueryOptionsBuilder.prototype.build;
    const built: unknown[] = [];
    QueryOptionsBuilder.prototype.build = async function (...args) {
      const options = await build.apply(this, args);
      built.push({
        cli: options.pathToClaudeCodeExecutable,
        model: options.model,
        settings: options.settings,
        env: Object.fromEntries(
          Object.entries(options.env ?? {}).filter(([key]) => /COMPACT/.test(key))
        ),
      });
      return {
        ...options,
        settings: daemon ? { autoCompactEnabled: false } : options.settings,
        sandbox: { enabled: false },
        debugFile: join(run, 'sdk-debug.log'),
        stderr: (data) => {
          errors.push(data);
          options.stderr?.(data);
        },
        spawnClaudeCodeProcess: (opts) =>
          spawn(opts.command, opts.args, {
            cwd: opts.cwd,
            env: { ...opts.env, ANTHROPIC_BASE_URL: environment.ANTHROPIC_BASE_URL },
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: opts.signal,
          }),
      };
    };
    let app: Awaited<ReturnType<typeof import('../../../src/app.ts').createDaemonApp>> | undefined;
    let transport: WebSocketClientTransport | undefined;
    let messages: SDKMessage[] = [];
    let rows: unknown[] = [];
    try {
      const { createDaemonApp } = await import('../../../src/app.ts');
      const { getConfig } = await import('../../../src/config.ts');
      app = await createDaemonApp({
        config: {
          ...getConfig({
            host: '127.0.0.1',
            port: 0,
            dbPath: join(run, 'daemon.db'),
            workspaceRoot: join(run, 'workspace'),
          }),
          disableGoalProcessing: true,
          disableWorktrees: true,
        },
        verbose: false,
      });
      expect(app.server.port).not.toBe(8399);
      app.settingsManager.updateGlobalSettings({ sandbox: { enabled: false } });
      const hub = new MessageHub({ defaultSessionId: 'global' });
      transport = new WebSocketClientTransport({
        createSocket: createLocalSocket,
        url: `ws://127.0.0.1:${app.server.port}/ws`,
        autoReconnect: false,
      });
      hub.registerTransport(transport);
      await transport.initialize();
      const { servers } = await hub.request<{ servers: Array<{ id: string }> }>(
        'mcp.registry.list',
        {}
      );
      for (const server of servers)
        await hub.request('mcp.registry.setEnabled', { id: server.id, enabled: false });
      const params = {
        providerId: 'anthropic',
        displayName: 'Synthetic loopback',
        kind: 'built_in',
        authType: 'api_key',
        isEnabled: true,
        isDefault: true,
        sortOrder: 0,
      };
      const credentials = { apiKey: 'sk-synthetic-loopback-only' };
      const { providers } = await hub.request<{
        providers: Array<{ id: string; providerId: string }>;
      }>('providers.list', {});
      const existing = providers.find((provider) => provider.providerId === 'anthropic');
      if (existing) await hub.request('providers.update', { id: existing.id, params, credentials });
      else await hub.request('providers.create', { params, credentials });
      const { setModelsCache } = await import('../../../src/lib/model-service.ts');
      const { AnthropicProvider } = await import(
        '../../../src/lib/providers/anthropic-provider.ts'
      );
      const catalog = new AnthropicProvider().convertSdkModels([
        { value: model, displayName: 'Synthetic model', description: '' },
      ]);
      setModelsCache(new Map([['global', catalog]]));
      const call = (name: string, input: unknown = {}) =>
        hub.request<Record<string, unknown>>('operation.invoke', { name, input });
      if (neo)
        expect(
          await call('neo.preferences.set', {
            model: model,
            provider: 'anthropic',
            autoCompactPercent: native ? undefined : percent,
            thinkingLevel: 'off',
          })
        ).toMatchObject({ ok: true });
      const sessionId = neo
        ? String((await call('neo.open')).sessionId)
        : (
            await hub.request<{ sessionId: string }>('session.create', {
              workspacePath: join(run, 'workspace'),
              title: 'SDK compaction proof',
              config: {
                thinkingLevel: 'off',
                model: model,
                provider: 'anthropic',
                autoCompactPercent: native ? undefined : percent,
                sdkToolsPreset: ['Read'],
                permissionMode: 'bypassPermissions',
              },
            })
          ).sessionId;
      const send = async (content: string) => {
        if (!neo) return hub.request<{ messageId: string }>('message.send', { sessionId, content });
        const requestId = randomUUID();
        expect(await call('neo.message.send', { sessionId, requestId, content })).toMatchObject({
          ok: true,
        });
        return { messageId: requestId };
      };
      if (side)
        await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
          method: 'POST',
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'Side request' }],
            tools: [{ name: 'Read' }],
          }),
        });
      const accepted = [
        await send('SDK_COMPACTION_PROOF: read the synthetic probe twice and finish.'),
      ];
      const wait = async (predicate: () => boolean | Promise<boolean>, label: string) => {
        const deadline = Date.now() + 40000;
        while (Date.now() < deadline) {
          if (await predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`Missing ${label}; run=${run}`);
      };
      if (manual) {
        const live = await app.sessionManager.getSessionForControl(sessionId);
        if (!live) throw new Error('Session unavailable for compaction');
        let workerResult: Promise<unknown> | undefined;
        if (worker) {
          await wait(
            () => turn === 1 && live.getProcessingState().status === 'idle',
            'idle worker after the first turn'
          );
          const { compactHyperneoWorker } = await import(
            '../../../src/lib/drivers/hyperneo-adapter.ts'
          );
          const bus = app.internalEventBus;
          workerResult = compactHyperneoWorker(live, (complete) =>
            bus.subscribe('session.compacted', complete, {
              sessionId,
              subscriberName: 'worker-compaction-proof',
            })
          );
        }
        await wait(() => held, 'held manual summary request');
        await send(markers[0]);
        const readHistory = async () =>
          (await hub.request<{ sdkMessages: SDKMessage[] }>('message.sdkMessages', { sessionId }))
            .sdkMessages;
        messages = await readHistory();
        expect(messages.filter(isManualBoundary)).toHaveLength(0);

        const channel = `session:${sessionId}`;
        await hub.joinChannel(channel);
        const boundary = Promise.withResolvers<void>();
        const unsubscribe = hub.onEvent<{ added: SDKMessage[] }>(
          'state.sdkMessages.delta',
          ({ added }, context) => {
            if (context.channel === channel && added.some(isManualBoundary)) boundary.resolve();
          }
        );
        const deadline = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => deadline.reject(new Error(`Missing manual boundary or queued input; run=${run}`)),
          40000
        );
        try {
          release();
          await Promise.race([
            Promise.all([boundary.promise, queuedInput.promise]),
            deadline.promise,
          ]);
        } finally {
          clearTimeout(timer);
          unsubscribe();
        }
        messages = await readHistory();
        expect(messages.filter(isManualBoundary)).toHaveLength(1);
        expect(summaryCalls).toBe(1);
        if (workerResult)
          expect(await workerResult).toEqual({ ok: true, value: { compacted: true } });
        expect(
          JSON.stringify(requests.find((r) => r.summary)?.body).includes(
            'Keep the summary near 2,000 tokens, with only the goal, the state reached, open steps, and the last observation.'
          ),
          'summary request carries the daemon instructions'
        ).toBe(true);
        return;
      }
      await wait(() => held, 'held second model call');
      for (const marker of markers) accepted.push(await send(marker));
      const live = await app.sessionManager.getSessionForControl(sessionId);
      const nativeContext = await live?.queryObject?.getContextUsage();
      beforeCrossing = nativeContext;
      const { ContextFetcher } = await import('../../../src/lib/agent/context-fetcher.ts');
      daemonContext = await new ContextFetcher(sessionId).fetch(live?.queryObject ?? null, {
        ...catalog[0],
        autoCompactPercent: native ? undefined : percent,
      });
      if (native) {
        perModelBackstop = await new ContextFetcher(sessionId).fetch(live?.queryObject ?? null, {
          ...catalog[0],
          autoCompactPercent: 90,
          autoCompactPercentOverride: 90,
        });
        expect(perModelBackstop).toMatchObject({
          totalCapacity: 1_000_000,
          autoCompactThreshold: 900000,
        });
      }
      if (oneM) {
        expect(built[0]).toMatchObject({ model: `${model}[1m]` });
        expect(daemonContext).toMatchObject({ totalCapacity: expect.any(Number) });
        expect(
          requests.every((r) => !String((r.body as { model: string }).model).includes('[1m]'))
        ).toBe(true);
      }
      expect(beforeCrossing).toMatchObject({
        autoCompactThreshold: native
          ? expect.any(Number)
          : neo
            ? Math.min(300000, capacity - 33000)
            : (capacity * percent) / 100,
        isAutoCompactEnabled: true,
      });
      if (native) {
        const threshold = nativeContext?.autoCompactThreshold;
        if (threshold == null) throw new Error('Missing native SDK compaction threshold');
        expect([367000, 967000]).toContain(threshold);
        nativeCompactionUsage = threshold + 8000;
      }
      await new Promise((resolve) => setTimeout(resolve, 11000));
      release();
      await wait(async () => {
        messages = (
          await hub.request<{ sdkMessages: SDKMessage[] }>('message.sdkMessages', { sessionId })
        ).sdkMessages;
        return (
          messages.some(
            (message) =>
              message.type === 'assistant' &&
              JSON.stringify(message.message).includes('COMPACT_CONTINUED_SUCCESS')
          ) &&
          markers.every((marker) => requests.some((r) => JSON.stringify(r.body).includes(marker)))
        );
      }, 'continued answer and queued model receipts');
      rows = app.db
        .getDatabase()
        .query(
          'SELECT sdk_uuid, send_status FROM sdk_messages WHERE session_id = ? AND message_type = ?'
        )
        .all(sessionId, 'user');
      const sdkLog = await readFile(join(run, 'sdk-debug.log'), 'utf8').catch(() => '');
      expect(
        messages.filter(
          (message) =>
            message.type === 'system' &&
            message.subtype === 'compact_boundary' &&
            message.compact_metadata.trigger === 'auto'
        ),
        JSON.stringify({
          sdk: sdkLog.split('\n').filter((line) => /compact/i.test(line) && !line.includes(run)),
          messages: messages.map((message) => [
            message.type,
            'subtype' in message ? message.subtype : null,
          ]),
          requests: requests.map(({ active, summary }) => ({ active, summary })),
        })
      ).not.toHaveLength(0);
      const compacted = messages.findIndex(
        (message) => message.type === 'system' && message.subtype === 'compact_boundary'
      );
      const continued = messages.findIndex(
        (message) =>
          message.type === 'assistant' &&
          JSON.stringify(message.message).includes('COMPACT_CONTINUED_SUCCESS')
      );
      expect(continued).toBeGreaterThan(compacted);
      expect(built).toHaveLength(1);
      if (kind === 'neo1m') {
        const debug = await readFile(join(run, 'sdk-debug.log'), 'utf8');
        const windows = [...debug.matchAll(/effectiveWindow=(\d+)/g)].map((m) => Number(m[1]));
        expect(windows.length).toBeGreaterThan(0);
        expect(new Set(windows)).toEqual(new Set([313000]));
        expect(debug).toContain('thresholdSource=settings');
      }
      expect(summaryCalls).toBeGreaterThan(0);
      expect(receipts.size).toBe(2);
      for (const receipt of receipts.values())
        expect(receipt).not.toMatchObject({ is_error: true });
      expect(JSON.stringify(requests)).not.toContain("The user doesn't want to proceed");
      expect(JSON.stringify(messages)).not.toContain("The user doesn't want to proceed");
      expect(
        messages.some(
          (message) =>
            message.type === 'user' && JSON.stringify(message.message).includes('"/compact"')
        )
      ).toBe(false);
      expect(
        requests
          .filter((request) => request.active)
          .slice(2)
          .some((request) =>
            markers.every((marker) => JSON.stringify(request.body).includes(marker))
          )
      ).toBe(true);
      for (const { messageId } of accepted) {
        expect(rows.filter((row) => (row as { sdk_uuid: string }).sdk_uuid === messageId)).toEqual([
          { sdk_uuid: messageId, send_status: 'consumed' },
        ]);
      }
      for (const marker of markers)
        expect(requests.some((r) => JSON.stringify(r.body).includes(marker))).toBe(true);
    } finally {
      release();
      const output = process.env.VERIFY_EVIDENCE_DIR;
      if (output) {
        await mkdir(output, { recursive: true });
        await copyFile(join(run, 'sdk-debug.log'), join(output, `sdk-debug-${kind}.log`)).catch(
          () => {}
        );
        await writeFile(
          join(output, `sdk-auto-compaction-${kind}.json`),
          JSON.stringify(
            {
              run,
              kind,
              beforeCrossing,
              daemonContext,
              perModelBackstop,
              built,
              turn,
              summaryCalls,
              requests,
              receipts: Object.fromEntries(receipts),
              messages,
              rows,
              errors,
            },
            null,
            2
          )
        );
      }
      await transport?.close();
      await app?.cleanup();
      QueryOptionsBuilder.prototype.build = build;
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
  90000
);
