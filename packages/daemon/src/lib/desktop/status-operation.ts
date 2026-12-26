import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { getDataDir } from '../data-dir.ts';
import { defineOperation } from '../operations/registry.ts';
import { readProcessIdentity, type ProcessIdentity } from '../runtime-process-identity.ts';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../storage/sqlite-compat.ts';
import { desktopAllowed, desktopTodosRead, type DesktopTodoRow } from './opt-in.ts';
import { desktopPidGone, desktopRecordMissing, readDesktopDriverRecord } from './stop-operation.ts';
import { readDesktopAppBuild } from './app-build.ts';
import { connectDesktopHost } from './host-transport.ts';

const State = z.enum(['off', 'unavailable', 'running', 'stopped', 'stop_unconfirmed']);
export const DesktopStatusResult = z.object({
  workers: z.array(z.object({ worker: z.string(), todo: z.string().nullable(), state: State })),
});
export type DesktopStatusOptions = {
  dataDir?: string;
  readIdentity?: (pid: number) => Promise<ProcessIdentity | null>;
};

function appListening(dataDir: string): Promise<boolean> {
  if (process.platform !== 'darwin')
    return readDesktopAppBuild(dataDir).then(
      (build) => !!build?.commit && !build.features.includes('controlOnly')
    );
  return new Promise((resolve) => {
    const client = connectDesktopHost(dataDir);
    const done = (open: boolean) => {
      clearTimeout(timer);
      client.destroy();
      resolve(open);
    };
    const timer = setTimeout(() => done(false), 1000);
    client.once('connect', () => done(true));
    client.once('error', () => done(false));
  });
}

async function driverState(
  dataDir: string,
  worker: string,
  optedIn: boolean,
  options: DesktopStatusOptions
) {
  const directory = join(dataDir, 'desktop/workers', worker);
  const recorded = !(await desktopRecordMissing(join(directory, 'driver.json')));
  if (!optedIn && !recorded) return 'off';
  if (optedIn && !(await appListening(dataDir))) return 'unavailable';
  const stopped = !(await desktopRecordMissing(join(directory, 'stopped')));
  if (!recorded) return stopped ? 'stopped' : 'running';
  try {
    const driver = await readDesktopDriverRecord(directory);
    const now = await (options.readIdentity ?? readProcessIdentity)(driver.pid);
    const alive =
      now?.seconds === driver.startedAt.seconds &&
      now.microseconds === driver.startedAt.microseconds;
    if (!alive && (now || desktopPidGone(driver.pid)))
      return !optedIn ? 'off' : stopped ? 'stopped' : 'running';
    return alive && !stopped ? 'running' : 'stop_unconfirmed';
  } catch {
    return 'stop_unconfirmed';
  }
}

const recordedWorkers = (dataDir: string): Promise<string[]> =>
  readdir(join(dataDir, 'desktop/workers')).then(
    (names) => names.filter((name) => /^[A-Za-z0-9_-]{1,64}$/.test(name)),
    () => []
  );

export function createDesktopStatusOperation(db: Database, options: DesktopStatusOptions = {}) {
  const gateway = gatewayFor(db);
  const status = (superpipe({})('desktop.status') as PipelineAPI)
    .input(['input'])
    .pipe((input: { worker?: string }) => gateway.run(desktopTodosRead, input), 'input', 'rows')
    .pipe(
      async (input: { worker?: string }, rows: DesktopTodoRow[]) => {
        const dataDir = options.dataDir ?? getDataDir();
        const workers = input.worker
          ? [input.worker]
          : [...new Set([...rows.map((row) => row.worker), ...(await recordedWorkers(dataDir))])];
        return Promise.all(
          workers.map(async (worker) => {
            const own =
              input.worker || rows.some((row) => row.worker === worker)
                ? rows
                : await gateway.run(desktopTodosRead, { worker });
            const optIn = desktopAllowed(own, worker);
            const todo = optIn?.title ?? own.find((row) => row.worker === worker)?.title ?? null;
            return { worker, todo, state: await driverState(dataDir, worker, !!optIn, options) };
          })
        ).then((result) => ({ workers: result }));
      },
      ['input', 'rows'],
      'result'
    )
    .endAsync('result');
  return defineOperation({
    name: 'desktop.status',
    description: 'Read whether each worker desktop driver is off, unavailable, running or stopped.',
    inputSchema: z
      .object({
        worker: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/)
          .optional(),
      })
      .strict(),
    resultSchema: DesktopStatusResult,
    policy: { safetyClass: 'human_only', caller: 'local_user' },
    execute: status,
  });
}
