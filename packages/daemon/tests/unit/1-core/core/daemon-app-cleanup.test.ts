import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp, releaseStartupFileLogCapture } from '../../../../src/app';
import type { Config } from '../../../../src/config';
import { MAILBOX_EXPIRE_FIRE } from '../../../../src/lib/job-queue-constants';
import * as watchdog from '../../../../src/lib/event-loop-watchdog';
import { FileIndex } from '../../../../src/lib/file-index';
import { SQLiteQueryObserver } from '../../../../src/storage/sqlite-query-observability';
import {
  clearStructuredLogSubscribers,
  emitStructuredLogEvent,
  installConsoleLogCapture,
  subscribeToStructuredLogs,
} from '../../../../src/lib/logger';
import {
  clearProviderFailure,
  recordClassifiedProviderFailure,
  resetProviderFailureStore,
} from '../../../../src/lib/providers/provider-failure-store';

if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
  (globalThis as { Bun?: unknown }).Bun = {
    serve: () => ({ stop() {} }),
  };
}

describe('Daemon App Cleanup', () => {
  let config: Config;
  let originalConsoleLog: typeof console.log;
  let originalConsoleError: typeof console.error;
  let originalAnthropicApiKey: string | undefined;
  let originalClaudeCodeOAuthToken: string | undefined;
  let originalAnthropicAuthToken: string | undefined;
  let originalGlmApiKey: string | undefined;
  let originalTestUserSettingsDir: string | undefined;
  let bunServeSpy: ReturnType<typeof spyOn> | null = null;
  const logs: string[] = [];

  beforeEach(() => {
    originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
    originalClaudeCodeOAuthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    originalGlmApiKey = process.env.GLM_API_KEY;
    originalTestUserSettingsDir = process.env.TEST_USER_SETTINGS_DIR;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.GLM_API_KEY;

    clearStructuredLogSubscribers();

    process.env.TEST_USER_SETTINGS_DIR = join(tmpdir(), `hyperneo-test-settings-${Date.now()}`);

    originalConsoleLog = console.log;
    originalConsoleError = console.error;
    console.log = (...args) => logs.push(args.join(' '));
    console.error = (...args) => logs.push(args.join(' '));

    bunServeSpy = spyOn(Bun, 'serve').mockImplementation(
      () =>
        ({
          stop() {},
        }) as never
    );

    config = {
      host: 'localhost',
      port: 0,
      defaultModel: 'claude-sonnet-4-5-20250929',
      maxTokens: 8192,
      temperature: 1.0,
      dbPath: ':memory:',
      maxSessions: 10,
      maxSubscriptionsPerClient: 128,
      nodeEnv: 'test',
      disableWorktrees: true,
      structuredLogMaxBytes: 10 * 1024 * 1024,
      structuredLogRetainedFiles: 5,
      structuredLogMaxPendingBytes: 2 * 1024 * 1024,
    };
  });

  afterEach(() => {
    if (originalAnthropicApiKey !== undefined) {
      process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
    } else {
      delete process.env.ANTHROPIC_API_KEY;
    }
    if (originalClaudeCodeOAuthToken !== undefined) {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = originalClaudeCodeOAuthToken;
    } else {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    if (originalAnthropicAuthToken !== undefined) {
      process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
    } else {
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    }
    if (originalGlmApiKey !== undefined) {
      process.env.GLM_API_KEY = originalGlmApiKey;
    } else {
      delete process.env.GLM_API_KEY;
    }
    if (originalTestUserSettingsDir !== undefined) {
      process.env.TEST_USER_SETTINGS_DIR = originalTestUserSettingsDir;
    } else {
      delete process.env.TEST_USER_SETTINGS_DIR;
    }

    console.log = originalConsoleLog;
    console.error = originalConsoleError;
    if (bunServeSpy) {
      bunServeSpy.mockRestore();
      bunServeSpy = null;
    }
    clearStructuredLogSubscribers();
    logs.length = 0;
  });

  test('re-seeds a missing mailbox expiration job during startup', async () => {
    const daemonContext = await createDaemonApp({
      config,
      verbose: true,
      standalone: false,
    });

    try {
      const live = daemonContext.jobQueue.listJobs({
        queue: MAILBOX_EXPIRE_FIRE,
        status: ['pending', 'processing'],
        limit: 10,
      });
      expect(live).toHaveLength(1);
    } finally {
      await daemonContext.cleanup();
    }
  });

  test('closes the daemon-owned OAP engine during cleanup', async () => {
    const daemonContext = await createDaemonApp({ config, verbose: false, standalone: false });
    const root = mkdtempSync(join(tmpdir(), 'oap-daemon-cleanup-'));
    const binaryPath = join(root, 'hub');
    const script = `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('fixture'); process.exit(0); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({id:request.id,ok:true,result:process.pid}) + '\\n');
});
`;
    writeFileSync(binaryPath, script);
    chmodSync(binaryPath, 0o700);
    let cleaned = false;
    try {
      const hub = await daemonContext.oxapEngine.getHub(async () => ({
        binaryPath,
        identity: { version: 'fixture', sha256: createHash('sha256').update(script).digest('hex') },
        stateDirectory: join(root, 'state'),
        hub: { adapters: {}, environment: {} },
      }));
      const pid = (await hub.request('ping')) as number;
      await daemonContext.cleanup();
      cleaned = true;
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (!cleaned) await daemonContext.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
    await expect(daemonContext.oxapEngine.getHub(async () => ({}) as never)).rejects.toThrow(
      'closed'
    );
  });

  describe('pending RPC calls timeout', () => {
    test('should complete cleanup immediately when no pending calls', {
      timeout: 10_000,
    }, async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: true,
        standalone: false,
      });

      const messageHub = daemonContext.messageHub;

      expect(messageHub.getPendingCallCount()).toBe(0);

      const cleanupStart = Date.now();
      await daemonContext.cleanup();
      const cleanupDuration = Date.now() - cleanupStart;

      expect(cleanupDuration).toBeLessThan(3500);

      const successLog = logs.find((log) => log.includes('Graceful shutdown complete'));
      expect(successLog).toBeTruthy();
    });

    test('starts and stops OAuth refresh scheduler', { timeout: 10_000 }, async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: true,
        standalone: false,
      });

      const activeHandlesBeforeCleanup = process._getActiveHandles().length;
      await daemonContext.cleanup();
      const activeHandlesAfterCleanup = process._getActiveHandles().length;

      expect(activeHandlesAfterCleanup).toBeLessThanOrEqual(activeHandlesBeforeCleanup);
      expect(logs.some((log) => log.includes('OAuth refresh scheduler stopped'))).toBe(true);
    });

    test('should timeout and complete cleanup when pending calls never resolve', {
      timeout: 10_000,
    }, async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: true,
        standalone: false,
      });

      const messageHub = daemonContext.messageHub;

      const originalGetPendingCallCount = messageHub.getPendingCallCount.bind(messageHub);
      const callCount = 5;
      let callCountReturns = 0;

      messageHub.getPendingCallCount = () => {
        callCountReturns++;
        return callCount;
      };

      const cleanupStart = Date.now();
      await daemonContext.cleanup();
      const cleanupDuration = Date.now() - cleanupStart;

      messageHub.getPendingCallCount = originalGetPendingCallCount;

      expect(cleanupDuration).toBeGreaterThan(2500);
      expect(cleanupDuration).toBeLessThan(7000);

      const timeoutLog = logs.find(
        (log) => log.includes('Timeout:') && log.includes('calls still pending')
      );
      expect(timeoutLog).toBeTruthy();

      const completeLog = logs.find((log) => log.includes('Graceful shutdown complete'));
      expect(completeLog).toBeTruthy();

      expect(callCountReturns).toBeGreaterThan(10);
    });

    test('should stop checking immediately when pending calls reach zero', async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: true,
        standalone: false,
      });

      const messageHub = daemonContext.messageHub;

      const originalGetPendingCallCount = messageHub.getPendingCallCount.bind(messageHub);
      let checkCount = 0;

      messageHub.getPendingCallCount = () => {
        checkCount++;
        if (checkCount < 5) {
          return 5;
        }
        return 0;
      };

      const cleanupStart = Date.now();
      await daemonContext.cleanup();
      const cleanupDuration = Date.now() - cleanupStart;

      messageHub.getPendingCallCount = originalGetPendingCallCount;

      expect(cleanupDuration).toBeLessThan(4000);

      const completeLog = logs.find((log) => log.includes('All pending calls completed'));
      expect(completeLog).toBeTruthy();

      expect(checkCount).toBeLessThan(10);
    });
  });

  describe('unauthenticated startup', () => {
    let savedApiKey: string | undefined;
    let savedOAuthToken: string | undefined;
    let savedAuthToken: string | undefined;
    let savedGlmKey: string | undefined;

    beforeEach(() => {
      savedApiKey = process.env.ANTHROPIC_API_KEY;
      savedOAuthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      savedAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
      savedGlmKey = process.env.GLM_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.ANTHROPIC_AUTH_TOKEN;
      delete process.env.GLM_API_KEY;
    });

    afterEach(() => {
      if (savedApiKey !== undefined) process.env.ANTHROPIC_API_KEY = savedApiKey;
      if (savedOAuthToken !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = savedOAuthToken;
      if (savedAuthToken !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = savedAuthToken;
      if (savedGlmKey !== undefined) process.env.GLM_API_KEY = savedGlmKey;
    });

    test('should start without credentials and log guidance', async () => {
      const unauthConfig = { ...config };
      delete unauthConfig.anthropicApiKey;
      delete unauthConfig.claudeCodeOAuthToken;
      delete unauthConfig.anthropicAuthToken;

      const daemonContext = await createDaemonApp({
        config: unauthConfig,
        verbose: true,
        standalone: false,
      });

      const { getProviderRegistry } = await import('../../../../src/lib/providers/registry');
      const hasAnthropicAuth = getProviderRegistry().get('anthropic')?.isAvailable() ?? false;

      if (hasAnthropicAuth) {
        expect(logs.some((log) => log.includes('NO CREDENTIALS DETECTED'))).toBe(false);
      } else {
        const noCredsLog = logs.find((log) => log.includes('NO CREDENTIALS DETECTED'));
        expect(noCredsLog).toBeTruthy();

        const skipModelLog = logs.find((log) => log.includes('Model initialization skipped'));
        expect(skipModelLog).toBeTruthy();
      }

      expect(daemonContext.server).toBeDefined();
      expect(daemonContext.authManager).toBeDefined();
      expect(daemonContext.messageHub).toBeDefined();

      await daemonContext.cleanup();
    });
  });

  describe('daemon startup (no workspace required)', () => {
    test.each([false, true])(
      'retains pending slow SQL in the file on cleanup; error: %s',
      async (fails) => {
        const directory = join(tmpdir(), `hyperneo-shutdown-sql-${crypto.randomUUID()}`);
        const path = join(directory, 'daemon.jsonl');
        const arm = spyOn(watchdog, 'armStallDetectionWhenStartupSettles').mockImplementation(
          (_handle, _settled, options) => options?.onArm?.('startup_settled')
        );
        const observer = new SQLiteQueryObserver({
          slowThresholdMs: 250,
          summaryIntervalMs: 0,
          maxQueryGroups: 10,
          summaryQueryLimit: 5,
        });
        let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
        try {
          app = await createDaemonApp({
            config: { ...config, structuredLogFilePath: path },
            verbose: false,
          });
          emitStructuredLogEvent({
            level: 'warn',
            args: ['shutdown capture baseline'],
            source: 'logger',
          });
          await app.flushStructuredLogs();
          const dispose = app.fileIndex.dispose.bind(app.fileIndex);
          spyOn(app.fileIndex, 'dispose').mockImplementation(() => {
            dispose();
            observer.recordExecution({
              descriptor: {
                fingerprint: 'shutdown_sql',
                normalizedSql: 'select shutdown_sql',
                normalizedSqlTruncated: false,
              },
              operation: 'get',
              durationMs: 563,
              outcome: 'ok',
            });
            if (fails) throw new Error('synthetic cleanup failure');
          });
          if (fails) await expect(app.cleanup()).rejects.toThrow('synthetic cleanup failure');
          else await app.cleanup();
          const events = readFileSync(path, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          const slow = events.filter((event) => event.metadata?.fingerprint === 'shutdown_sql');
          expect(slow).toHaveLength(1);
          expect(slow[0].metadata).toMatchObject({
            event: 'slow',
            resourceScope: 'event_loop_tick',
          });
        } finally {
          await app?.cleanup();
          if (fails) app?.db.close();
          observer.close();
          arm.mockRestore();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    );

    test('should restore structured log capture when startup fails', async () => {
      const originalError = console.error;
      const alreadyInstalledRestore = installConsoleLogCapture();
      alreadyInstalledRestore();
      bunServeSpy?.mockImplementationOnce(() => {
        throw new Error('bind failed');
      });

      await expect(
        createDaemonApp({
          config,
          verbose: true,
          standalone: false,
        })
      ).rejects.toThrow('bind failed');

      expect(console.error).toBe(originalError);
      expect(logs.some((log) => log.includes('OAuth refresh scheduler stopped'))).toBe(false);
    });

    test('a failed startup strands a reclaimable file-log capture, not a leak', async () => {
      const directory = join(tmpdir(), `hyperneo-file-log-${Date.now()}`);
      const path = join(directory, 'daemon.jsonl');
      try {
        bunServeSpy?.mockImplementationOnce(() => {
          throw new Error('bind failed');
        });
        await expect(
          createDaemonApp({
            config: { ...config, structuredLogFilePath: path },
            verbose: false,
            standalone: false,
          })
        ).rejects.toThrow('bind failed');

        emitStructuredLogEvent({
          level: 'error',
          args: ['stranded startup capture flush check'],
          source: 'process',
        });
        await releaseStartupFileLogCapture();
        const records = readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { message: string });
        expect(
          records.some((record) => record.message.includes('stranded startup capture flush check'))
        ).toBe(true);

        await releaseStartupFileLogCapture();
        bunServeSpy?.mockImplementationOnce(() => {
          throw new Error('bind failed again');
        });
        await expect(
          createDaemonApp({
            config: { ...config, structuredLogFilePath: path },
            verbose: false,
            standalone: false,
          })
        ).rejects.toThrow('bind failed again');
        await releaseStartupFileLogCapture();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    test('persists startup and final shutdown logs to the configured file', async () => {
      const directory = join(tmpdir(), `hyperneo-file-log-${Date.now()}`);
      const path = join(directory, 'daemon.jsonl');
      try {
        const daemonContext = await createDaemonApp({
          config: { ...config, structuredLogFilePath: path },
          verbose: true,
          standalone: false,
        });

        await daemonContext.cleanup();
        const records = readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { message: string });

        expect(records.some((record) => record.message.includes('[startup 1]'))).toBe(true);
        expect(
          records.some((record) => record.message.includes('[Daemon] Graceful shutdown complete'))
        ).toBe(true);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    test('should capture logError aliases created during startup', async () => {
      const events: unknown[] = [];
      const unsubscribe = subscribeToStructuredLogs((event) => events.push(event));
      try {
        const daemonContext = await createDaemonApp({
          config,
          verbose: true,
          standalone: false,
        });

        console.error('post-start error alias check');
        await daemonContext.cleanup();
      } finally {
        unsubscribe();
      }

      expect(events).toContainEqual(
        expect.objectContaining({
          message: 'post-start error alias check',
          source: 'console',
        })
      );
    });

    test('should start successfully with default config', async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: true,
        standalone: false,
      });

      expect(daemonContext.server).toBeDefined();
      expect(daemonContext.authManager).toBeDefined();
      expect(daemonContext.messageHub).toBeDefined();
      expect(daemonContext.sessionManager).toBeDefined();
      expect(daemonContext.settingsManager).toBeDefined();
      expect(daemonContext.fileIndex).toBeDefined();

      expect(daemonContext.fileIndex.isReady()).toBe(false);

      await daemonContext.cleanup();
    });
  });

  test('starts one workspace file index and stops it on cleanup', async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'hyperneo-one-file-index-'));
    const init = spyOn(FileIndex.prototype, 'init');
    const dispose = spyOn(FileIndex.prototype, 'dispose');
    try {
      const app = await createDaemonApp({
        config: { ...config, workspaceRoot },
        verbose: false,
      });
      try {
        expect(init.mock.contexts).toEqual([app.fileIndex]);
      } finally {
        await app.cleanup();
      }
      expect(dispose.mock.contexts).toEqual([app.fileIndex]);
    } finally {
      init.mockRestore();
      dispose.mockRestore();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  describe('lock file cleanup on graceful shutdown', () => {
    let tmpDbDir: string;

    beforeEach(() => {
      tmpDbDir = join(
        tmpdir(),
        `hyperneo-cleanup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
      );
      mkdirSync(tmpDbDir, { recursive: true });
    });

    afterEach(() => {
      try {
        rmSync(tmpDbDir, { recursive: true, force: true });
      } catch {}
    });

    test('should remove the lock file after cleanup() when using a file-based DB', async () => {
      const tmpDbPath = join(tmpDbDir, 'daemon.db');
      const lockPath = `${tmpDbPath}.lock`;

      const fileConfig: Config = {
        ...config,
        dbPath: tmpDbPath,
      };

      const daemonContext = await createDaemonApp({
        config: fileConfig,
        verbose: false,
        standalone: false,
      });

      expect(existsSync(lockPath)).toBe(true);

      await daemonContext.cleanup();

      expect(existsSync(lockPath)).toBe(false);
    });

    test('should have process.exit fallback handler registered after startup', async () => {
      const tmpDbPath = join(tmpDbDir, 'daemon-exit.db');
      const lockPath = `${tmpDbPath}.lock`;

      const fileConfig: Config = {
        ...config,
        dbPath: tmpDbPath,
      };

      const exitListenersBefore = process.listenerCount('exit');

      const daemonContext = await createDaemonApp({
        config: fileConfig,
        verbose: false,
        standalone: false,
      });

      expect(process.listenerCount('exit')).toBeGreaterThan(exitListenersBefore);

      await daemonContext.cleanup();

      expect(process.listenerCount('exit')).toBe(exitListenersBefore);
      expect(existsSync(lockPath)).toBe(false);
    });
  });

  describe('provider failure health propagation', () => {
    test('marks provider health unhealthy on a recorded failure and healthy when it clears', {
      timeout: 10_000,
    }, async () => {
      const daemonContext = await createDaemonApp({
        config,
        verbose: false,
        standalone: false,
      });
      try {
        const db = daemonContext.db.getDatabase();
        db.exec(
          `INSERT OR IGNORE INTO providers
             (id, provider_id, display_name, kind, auth_type, is_enabled, is_default, sort_order, health_status, created_at, updated_at)
           VALUES
             ('test-failure-provider', 'test-failure-provider', 'Test', 'built_in', 'api_key', 1, 0, 0, 'unknown', 0, 0)`
        );
        const readHealth = () =>
          (
            db
              .prepare(
                "SELECT health_status FROM providers WHERE provider_id = 'test-failure-provider'"
              )
              .get() as { health_status: string }
          )?.health_status;

        recordClassifiedProviderFailure('test-failure-provider', {
          errorKind: 'credential',
          message: 'Request failed (http 401)',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(readHealth()).toBe('unhealthy');

        clearProviderFailure('test-failure-provider');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(readHealth()).toBe('healthy');
      } finally {
        resetProviderFailureStore();
        await daemonContext.cleanup();
      }
    });
  });
});
