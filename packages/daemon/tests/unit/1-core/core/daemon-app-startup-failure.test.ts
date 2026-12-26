import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../../src/app';
import type { Config } from '../../../../src/config';
import { getDeliveryConfig } from '../../../../src/lib/config-file';
import { JobQueueProcessor } from '../../../../src/storage/job-queue-processor';

if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
  (globalThis as { Bun?: unknown }).Bun = { serve: () => ({ stop() {} }) };
}

describe('Daemon app startup failure', () => {
  let directory: string;
  let originalSettingsDir: string | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'daemon-startup-failure-'));
    originalSettingsDir = process.env.TEST_USER_SETTINGS_DIR;
    process.env.TEST_USER_SETTINGS_DIR = join(directory, 'settings');
  });

  afterEach(() => {
    mock.restore();
    if (originalSettingsDir === undefined) delete process.env.TEST_USER_SETTINGS_DIR;
    else process.env.TEST_USER_SETTINGS_DIR = originalSettingsDir;
    rmSync(directory, { recursive: true, force: true });
  });

  test('configures the four job queues, then stops them and closes the database when the server cannot bind', async () => {
    const processors: JobQueueProcessor[] = [];
    const setChangeNotifier = JobQueueProcessor.prototype.setChangeNotifier;
    spyOn(JobQueueProcessor.prototype, 'setChangeNotifier').mockImplementation(function (
      this: JobQueueProcessor,
      ...args
    ) {
      processors.push(this);
      return setChangeNotifier.apply(this, args);
    });
    const stopPolling = spyOn(JobQueueProcessor.prototype, 'stopPolling');
    const stop = spyOn(JobQueueProcessor.prototype, 'stop');
    spyOn(Bun, 'serve').mockImplementation(() => {
      throw new Error('bind failed');
    });
    const dbPath = join(directory, 'daemon.db');
    const config: Config = {
      host: 'localhost',
      port: 0,
      defaultModel: 'claude-sonnet-4-5-20250929',
      maxTokens: 8192,
      temperature: 1.0,
      dbPath,
      maxSessions: 10,
      maxSubscriptionsPerClient: 128,
      nodeEnv: 'test',
      disableWorktrees: true,
      structuredLogMaxBytes: 10 * 1024 * 1024,
      structuredLogRetainedFiles: 5,
      structuredLogMaxPendingBytes: 2 * 1024 * 1024,
    };

    await expect(createDaemonApp({ config, verbose: false })).rejects.toThrow('bind failed');

    const { jobQueueMaxConcurrent, messageDeliveryMaxConcurrent } =
      getDeliveryConfig().deliveryPolicy;
    const shared = { pollIntervalMs: 1000, staleThresholdMs: 5 * 60 * 1000 };
    expect(processors).toMatchObject([
      { ...shared, maxConcurrent: jobQueueMaxConcurrent, settlementGraceMs: 10_000 },
      { ...shared, maxConcurrent: 2, settlementGraceMs: 10_000 },
      { ...shared, maxConcurrent: 1, settlementGraceMs: 10_000 },
      { ...shared, maxConcurrent: messageDeliveryMaxConcurrent, settlementGraceMs: 35_000 },
    ]);
    for (const processor of processors) {
      expect(stopPolling.mock.contexts).toContain(processor);
      expect(stop.mock.contexts).toContain(processor);
    }
    expect(existsSync(`${dbPath}.lock`)).toBe(false);
  });
});
