import { describe, expect, spyOn, test } from 'bun:test';
import type {
  ClaudeDesktopRecord,
  ClaudeLiveSession,
} from '../../../../src/lib/drivers/claude-desktop-adapter';
import {
  STARTER_KEEPALIVE_AFTER_MS,
  STARTER_KEEPALIVE_MAX_RETRY_BACKOFF_MS,
  STARTER_KEEPALIVE_MESSAGE,
  STARTER_KEEPALIVE_RETRY_BACKOFF_MS,
  createStarterKeepalive,
  decideStarterKeepalive,
  readStarterKeepaliveFacts,
  startStarterKeepalive,
  type StarterKeepaliveFacts,
} from '../../../../src/lib/drivers/claude-starter-keepalive';
import { isStarterRecord } from '../../../../src/lib/drivers/claude-session-starter';

const MINUTE = 60_000;
const folder = '/data/claude-desktop-starter';
const record: ClaudeDesktopRecord & { cliSessionId: string } = {
  sessionId: 'local_cli-1',
  cliSessionId: 'cli-1',
  title: 'desktop-starter-cli-1',
  cwd: folder,
  isArchived: false,
  lastActivityAt: 0,
};
const live = (over: Partial<ClaudeLiveSession> = {}): ClaudeLiveSession => ({
  sessionId: 'cli-1',
  owner: 'desktop',
  pid: 7,
  status: 'idle',
  ...over,
});
const facts = (over: Partial<StarterKeepaliveFacts> = {}): StarterKeepaliveFacts => ({
  now: 60 * MINUTE,
  live: [live()],
  starters: [{ record, transcriptWrittenAt: 20 * MINUTE }],
  ...over,
});

describe('decideStarterKeepalive', () => {
  test('keeps a running idle starter warm once its transcript is 25 minutes old', () => {
    expect(
      decideStarterKeepalive(facts({ starters: [{ record, transcriptWrittenAt: 35 * MINUTE }] }))
    ).toEqual([record]);
    expect(decideStarterKeepalive(facts())).toEqual([record]);
    expect(STARTER_KEEPALIVE_AFTER_MS).toBe(25 * MINUTE);
    expect(STARTER_KEEPALIVE_MESSAGE).toBe('Reply only: ok');
  });

  test('sends nothing while the last turn is younger than 25 minutes', () => {
    expect(
      decideStarterKeepalive(
        facts({ starters: [{ record, transcriptWrittenAt: 60 * MINUTE - 25 * MINUTE + 1 }] })
      )
    ).toEqual([]);
  });

  test('never interrupts a busy or waiting starter, however old its transcript is', () => {
    for (const status of ['busy', 'waiting', 'done'])
      expect(
        decideStarterKeepalive(
          facts({ live: [live({ status })], starters: [{ record, transcriptWrittenAt: 0 }] })
        )
      ).toEqual([]);
  });

  test('a starter Desktop holds only as a spare, or another owner runs, is not running', () => {
    for (const change of [
      { spare: true as const },
      { owner: undefined },
      { owner: 'cli' as const },
      { pid: undefined },
    ])
      expect(decideStarterKeepalive(facts({ live: [live(change)] }))).toEqual([]);
  });

  test('a starter without a live process or without a transcript is skipped', () => {
    expect(decideStarterKeepalive(facts({ live: [] }))).toEqual([]);
    expect(
      decideStarterKeepalive(facts({ starters: [{ record, transcriptWrittenAt: null }] }))
    ).toEqual([]);
  });
});

describe('isStarterRecord', () => {
  test('accepts only an unarchived starter record titled for its own session in the folder', () => {
    expect(isStarterRecord(record, folder)).toBe(true);
    for (const change of [
      { isArchived: true },
      { cwd: `${folder}-other` },
      { title: 'desktop-starter-other' },
      { cliSessionId: undefined },
    ])
      expect(isStarterRecord({ ...record, ...change }, folder)).toBe(false);
  });
});

describe('createStarterKeepalive', () => {
  test('a starter that was busy gets its turn 25 minutes after it went idle, never later', async () => {
    const sent: string[] = [];
    let idleAt: number | null = null;
    let busy = true;
    let now = 30 * MINUTE;
    const transcriptWrittenAt = () => (idleAt !== null && !busy ? idleAt : 0);
    const keepalive = createStarterKeepalive({
      read: async () => ({
        now,
        live: [live({ status: busy ? 'busy' : 'idle' })],
        starters: [{ record, transcriptWrittenAt: transcriptWrittenAt() }],
      }),
      send: async (target) => {
        sent.push(`${target.title}@${now / MINUTE}`);
        idleAt = now;
        return true;
      },
    });
    try {
      await keepalive.check();
      expect(sent).toEqual([]);
      busy = false;
      idleAt = 31 * MINUTE;
      for (now = 32 * MINUTE; now <= 55 * MINUTE; now += MINUTE) await keepalive.check();
      expect(sent).toEqual([]);
      now = 56 * MINUTE;
      await keepalive.check();
      expect(sent).toEqual([`desktop-starter-cli-1@56`]);
      await keepalive.check();
      expect(sent).toHaveLength(1);
    } finally {
      await keepalive.close();
    }
  });

  test('retries failed sends on a growing backoff while the starter stays eligible', async () => {
    let attempts = 0;
    let delivered = false;
    let writtenAt = 20 * MINUTE;
    let now = 60 * MINUTE;
    const keepalive = createStarterKeepalive({
      read: async () => ({
        now,
        live: [live()],
        starters: [{ record, transcriptWrittenAt: writtenAt }],
      }),
      send: async () => {
        attempts += 1;
        if (delivered) writtenAt = now;
        return delivered;
      },
    });
    try {
      expect(STARTER_KEEPALIVE_RETRY_BACKOFF_MS).toBe(2 * MINUTE);
      expect(STARTER_KEEPALIVE_MAX_RETRY_BACKOFF_MS).toBe(15 * MINUTE);
      await keepalive.check();
      expect(attempts).toBe(1);
      now += MINUTE;
      await keepalive.check();
      expect(attempts).toBe(1);
      now += MINUTE;
      await keepalive.check();
      expect(attempts).toBe(2);
      for (now += MINUTE; now < 66 * MINUTE; now += MINUTE) await keepalive.check();
      expect(attempts).toBe(2);
      delivered = true;
      await keepalive.check();
      expect(attempts).toBe(3);
      await keepalive.check();
      expect(attempts).toBe(3);
    } finally {
      await keepalive.close();
    }
  });

  test('a keep-alive episode that ended resets the retry backoff', async () => {
    let attempts = 0;
    let eligible = true;
    let writtenAt = 20 * MINUTE;
    let now = 60 * MINUTE;
    const keepalive = createStarterKeepalive({
      read: async () => ({
        now,
        live: eligible ? [live()] : [],
        starters: [{ record, transcriptWrittenAt: writtenAt }],
      }),
      send: async () => {
        attempts += 1;
        return false;
      },
    });
    try {
      await keepalive.check();
      expect(attempts).toBe(1);
      eligible = false;
      now += MINUTE;
      await keepalive.check();
      eligible = true;
      now += 2 * MINUTE;
      await keepalive.check();
      expect(attempts).toBe(2);
    } finally {
      await keepalive.close();
    }
  });

  test('arms a one-minute timer and clears it on close', async () => {
    const timer = 42 as unknown as ReturnType<typeof setInterval>;
    const interval = spyOn(globalThis, 'setInterval').mockReturnValue(timer);
    const clear = spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
    const keepalive = createStarterKeepalive({
      read: async () => facts({ live: [], starters: [] }),
      send: async () => true,
    });
    try {
      await keepalive.check();
      expect(interval).toHaveBeenCalledWith(expect.any(Function), 60_000);
    } finally {
      await keepalive.close();
      expect(clear).toHaveBeenCalledWith(timer);
      interval.mockRestore();
      clear.mockRestore();
    }
  });

  test('close returns while a read is pending and suppresses the send', async () => {
    let release!: (value: StarterKeepaliveFacts) => void;
    const pending = new Promise<StarterKeepaliveFacts>((resolve) => {
      release = resolve;
    });
    const sent: string[] = [];
    const keepalive = createStarterKeepalive({
      read: () => pending,
      send: async (target) => {
        sent.push(target.title);
        return true;
      },
    });
    const checking = keepalive.check();
    let closed = false;
    const closing = keepalive.close().then(() => {
      closed = true;
    });
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(closed).toBe(true);
    } finally {
      release(facts({ starters: [{ record, transcriptWrittenAt: 0 }] }));
      await checking;
      await closing;
    }
    expect(sent).toEqual([]);
  });
});

describe('readStarterKeepaliveFacts', () => {
  test('skips the live-session probe when no starter record exists', async () => {
    const facts = await readStarterKeepaliveFacts(
      {
        sessionsDir: '/synthetic/no-such-dir',
        projectsDir: '/synthetic',
        machine: 'synthetic',
        homeDir: '/synthetic',
        helperDir: '/synthetic/claude-desktop-helper',
        liveSessions: () => {
          throw new Error('live probe must not run without a starter');
        },
        folderExists: () => false,
        gitCheckout: async () => null,
        makeFolder: () => {},
        newId: () => crypto.randomUUID(),
        now: () => 0,
        sleep: async () => {},
        spawn: () => {
          throw new Error('no spawn in tests');
        },
      } as Parameters<typeof readStarterKeepaliveFacts>[0],
      new Map()
    );
    expect(facts.live).toEqual([]);
    expect(facts.starters).toEqual([]);
  });
});

describe('startStarterKeepalive', () => {
  test('test-mode driver setup never arms the keep-alive', async () => {
    expect(process.env.NODE_ENV).toBe('test');
    const interval = spyOn(globalThis, 'setInterval');
    const close = startStarterKeepalive({
      sessionsDir: '/synthetic',
      projectsDir: '/synthetic',
      machine: 'synthetic',
      homeDir: '/synthetic',
      helperDir: '/synthetic/claude-desktop-helper',
      liveSessions: async () => [],
      folderExists: () => false,
      gitCheckout: async () => null,
      makeFolder: () => {},
      newId: () => crypto.randomUUID(),
      now: Date.now,
      sleep: async () => {},
      spawn: () => {
        throw new Error('no spawn in tests');
      },
    });
    try {
      expect(interval).not.toHaveBeenCalled();
    } finally {
      await close();
      interval.mockRestore();
    }
  });
});
