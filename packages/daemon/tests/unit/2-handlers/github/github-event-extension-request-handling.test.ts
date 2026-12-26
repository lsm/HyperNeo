import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { GitHubEventExtension } from '../../../../src/lib/external-events/github/github-event-extension';
import type { PollCursor } from '../../../../src/lib/external-events/github/github-repository';
import type { ExternalEventExtensionConfigStore } from '../../../../src/lib/external-events/types';
import { Logger } from '../../../../src/lib/logger';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import { GitHubEventExtension as WebhookGitHubEventExtension } from '../../helpers/github-webhooks-extension';

const BASE = 'https://api.github.com/repos/acme/widgets';
const SINCE = '2026-01-01T00:00:00.000Z';
const CHECKS = 'status=completed&filter=all&per_page=100&page=';

const URLS: Record<string, string> = {
  comments: `${BASE}/issues/comments?sort=updated&direction=desc&since=${encodeURIComponent(SINCE)}&per_page=100&page=1`,
  reviewComments: `${BASE}/pulls/comments?sort=updated&direction=desc&since=${encodeURIComponent(SINCE)}&per_page=100&page=1`,
  pulls: `${BASE}/pulls?state=all&sort=updated&direction=desc&since=${encodeURIComponent(SINCE)}&per_page=100&page=1`,
  checks7: `${BASE}/commits/sha7/check-runs?${CHECKS}1`,
  checks8: `${BASE}/commits/sha8/check-runs?${CHECKS}1`,
  detail7: `${BASE}/pulls/7`,
  detail8: `${BASE}/pulls/8`,
  reviews7: `${BASE}/pulls/7/reviews?per_page=100`,
  reviews8: `${BASE}/pulls/8/reviews?per_page=100`,
  reactions7: `${BASE}/issues/7/reactions?per_page=100`,
  reactions8: `${BASE}/issues/8/reactions?per_page=100`,
};
const ALL = Object.keys(URLS);
const through = (name: string) => ALL.slice(0, ALL.indexOf(name) + 1);
const FEEDS = through('pulls');

const PAGE_2 = URLS.checks7.replace(/1$/, '2');

const DEFERRED = 'GitHub rate limit detected — deferring next poll';

function bucket(overrides: Record<string, unknown> = {}) {
  return [
    'info',
    'GitHub polling credential bucket',
    {
      repo: 'acme/widgets',
      credentialSource: 'GITHUB_TOKEN',
      limit: null,
      resource: 'unknown',
      remaining: 5000,
      status: 200,
      ...overrides,
    },
  ];
}

type Site = 'comments' | 'checks7' | 'detail7' | 'reviews7' | 'reactions7';
const SITES: Site[] = ['comments', 'checks7', 'detail7', 'reviews7', 'reactions7'];

const configStore: ExternalEventExtensionConfigStore = {
  async getGlobalConfig(source: string) {
    return {
      source,
      globallyEnabled: true,
      capabilities: { webhooks: false, polling: true, rpcConfig: true },
      settings: {},
    };
  },
  async setGlobalConfig(): Promise<void> {},
};

interface Reply {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
  throws?: unknown;
}

function respond(url: string, reply: Reply): Response {
  const status = reply.status ?? 200;
  const fallback = url.includes('/check-runs')
    ? { check_runs: [] }
    : /\/pulls\/\d+$/.test(url)
      ? { state: 'open', mergeable: true, mergeable_state: 'clean' }
      : [];
  const body = status === 304 ? null : (reply.text ?? JSON.stringify(reply.body ?? fallback));
  return new Response(body, {
    status,
    headers: { 'X-RateLimit-Remaining': '5000', ETag: 'new', ...reply.headers },
  });
}

let logs: unknown[][];
let spies: Array<{ mockRestore(): void }>;
let timeouts: number[];

beforeEach(() => {
  logs = [];
  timeouts = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  spies = [
    ...(['log', 'error', 'warn', 'info', 'debug', 'trace'] as const).map((level) =>
      spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logs.push([level, ...args]);
      })
    ),
    spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    }),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

async function poll(
  replies: Record<string, Reply> = {},
  cursorOverrides: Partial<PollCursor> = {}
) {
  const db = new BunDatabase(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  runMigrations(db, () => {});
  createTables(db);
  const extension = new GitHubEventExtension(db, 'token', { pollIntervalMs: 60_000 });
  await extension.start({
    publisher: { publish: async () => ({ outcome: 'published', eventId: 'event' }) },
    config: configStore,
    onSourceConfigChanged() {},
  });
  try {
    extension.repo.upsertWatchedRepo({
      spaceId: 'space-1',
      owner: 'acme',
      repo: 'widgets',
      pollingEnabled: true,
    });
    const id = extension.repo.listPollingRepos()[0].id;
    extension.repo.updatePollCursorJson(id, {
      lastSeenAt: Date.parse(SINCE),
      recentPullRequestNumbers: [7, 8],
      recentPullRequestHeadShas: { 7: 'sha7', 8: 'sha8' },
      lastReactionPollAt: 1,
      etags: { issue_comments: 'old' },
      checkRunEtags: { 'acme/widgets@sha7:acme/widgets:page:9': 'old' },
      mergeConflictEtags: { 7: 'old' },
      reviewEtags: { 7: 'old' },
      reactionEtags: { 7: 'old' },
      ...cursorOverrides,
    });
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      const name = Object.keys(replies).find((key) => (URLS[key] ?? key) === url);
      const reply = name ? replies[name] : {};
      if ('throws' in reply) throw reply.throws;
      return respond(url, reply);
    }) as typeof fetch;
    const startedAt = Date.now();
    await extension.pollWatchedRepo(extension.repo.listPollingRepos()[0], fetchImpl);
    const cursor = extension.repo.getWatchedRepoById(id)!.pollCursor!;
    const until = (extension as unknown as { rateLimitedUntil: number }).rateLimitedUntil;
    return {
      requests,
      cursor,
      asked: requests.map(
        (request) => ALL.find((name) => URLS[name] === request.url) ?? request.url
      ),
      error: cursor.lastPollError ?? null,
      partial: cursor.lastPartialPollError ?? null,
      backoffSeconds: until ? Math.round((until - startedAt) / 1000) : 0,
      reactionsMarked: cursor.lastReactionPollAt !== 1,
    };
  } finally {
    await extension.stop();
  }
}

const INCOMPLETE = 'poll cycle incomplete — some endpoints unchecked';

const stopsAt: Record<Site, string[]> = {
  comments: ['comments'],
  checks7: through('checks7'),
  detail7: through('detail7'),
  reviews7: through('reviews7'),
  reactions7: through('reactions7'),
};

const afterFailure: Record<Site, string[]> = {
  comments: FEEDS,
  checks7: through('checks8'),
  detail7: through('detail7'),
  reviews7: through('reviews7'),
  reactions7: through('reactions7'),
};

const afterHttpError: Record<Site, string[]> = { ...afterFailure, checks7: ALL };

const emptyBodyLabel: Record<Site, string> = {
  comments: 'HTTP 500',
  checks7: 'check-runs HTTP 500',
  detail7: 'pull request detail HTTP 500',
  reviews7: 'reviews HTTP 500',
  reactions7: 'reactions HTTP 500',
};

describe('GitHub polling request content', () => {
  test('asks every endpoint in order with its conditional header and a 30s timeout', async () => {
    const result = await poll();

    expect(result.asked).toEqual(ALL);
    const common = {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer token',
      'User-Agent': expect.any(String),
      'X-GitHub-Api-Version': expect.any(String),
    };
    const conditional = ['comments', 'detail7', 'reviews7', 'reactions7'];
    for (const [index, name] of ALL.entries()) {
      expect(result.requests[index].headers).toEqual(
        conditional.includes(name) ? { ...common, 'If-None-Match': 'old' } : common
      );
    }
    expect(timeouts).toEqual(ALL.map(() => 30_000));
    expect(logs).toEqual([bucket()]);
    expect(result.error).toBeNull();
    expect(result.partial).toBeNull();
    expect(result.reactionsMarked).toBe(true);
  });

  test('sends the stored check-run page etag', async () => {
    const result = await poll(
      {},
      { checkRunEtags: { 'acme/widgets@sha7:acme/widgets:page:1': 'checks' } }
    );

    expect(result.requests[ALL.indexOf('checks7')].headers['If-None-Match']).toBe('checks');
  });
});

describe.each(SITES)('GitHub polling failure handling at %s', (site) => {
  test.each<[string, unknown, string]>([
    ['an Error', new Error('socket hang up'), 'socket hang up'],
    ['a non-Error', 'boom', 'network request failed'],
  ])('records %s thrown by the request', async (_label, thrown, message) => {
    const result = await poll({ [site]: { throws: thrown } });

    expect(result.asked).toEqual(afterFailure[site]);
    expect(result.partial ?? result.error).toBe(message);
    expect(result.backoffSeconds).toBe(0);
    expect(result.reactionsMarked).toBe(false);
  });

  test('records the trimmed response body, cut to 160 characters', async () => {
    const result = await poll({ [site]: { status: 500, text: `  ${'x'.repeat(200)}  ` } });

    expect(result.asked).toEqual(afterHttpError[site]);
    expect(result.partial ?? result.error).toBe('x'.repeat(160));
  });

  test('labels an empty error body', async () => {
    const result = await poll({ [site]: { status: 500, text: '' } });

    expect(result.asked).toEqual(afterHttpError[site]);
    expect(result.partial ?? result.error).toBe(emptyBodyLabel[site]);
  });

  test.each<[string, Reply, number]>([
    ['429 with quota left', { status: 429 }, 60],
    ['403 secondary limit text', { status: 403, text: 'secondary rate limit' }, 60],
    ['403 with Retry-After', { status: 403, headers: { 'Retry-After': '120' } }, 120],
  ])('backs off and stops on %s', async (_label, reply, seconds) => {
    const result = await poll({ [site]: reply });

    expect(result.asked).toEqual(stopsAt[site]);
    expect(Math.abs(result.backoffSeconds - seconds)).toBeLessThanOrEqual(1);
    expect(result.partial ?? result.error).toBe(site === 'comments' ? null : INCOMPLETE);
    expect(result.reactionsMarked).toBe(false);
  });

  test('waits for the reset time when the primary quota is spent', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 300);
    const result = await poll({
      [site]: {
        status: 403,
        headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': reset },
      },
    });

    expect(result.asked).toEqual(stopsAt[site]);
    expect(result.backoffSeconds).toBeGreaterThan(290);
    expect(result.backoffSeconds).toBeLessThanOrEqual(300);
  });
});

describe.each(SITES)('GitHub polling logs at %s', (site) => {
  const first = site === 'comments';
  const limits = { 'X-RateLimit-Limit': '5000', 'X-RateLimit-Resource': 'core' };

  test.each<[string, Reply]>([
    ['a network error', { throws: new Error('down') }],
    ['an HTTP error', { status: 500, text: 'down' }],
    ['a permission 403', { status: 403, text: 'Resource not accessible' }],
  ])('logs nothing but the credential bucket on %s', async (_label, reply) => {
    await poll({ [site]: reply });

    const status = first && reply.status ? reply.status : 200;
    expect(logs).toEqual([bucket({ status })]);
  });

  const low = { 'X-RateLimit-Remaining': '5' };

  test.each<[string, Reply]>([
    ['a non-Error', { throws: 'down' }],
    ['an empty HTTP error', { status: 500, text: '' }],
    ['a 404', { status: 404, text: 'gone' }],
    ['a 422', { status: 422, text: 'gone' }],
    ['a 304', { status: 304 }],
    ['an HTTP error with low quota', { status: 500, text: 'down', headers: low }],
    ['a permission 403 with low quota', { status: 403, text: 'denied', headers: low }],
    ['a 404 with low quota', { status: 404, text: 'gone', headers: low }],
  ])('logs only the credential bucket on %s', async (_label, reply) => {
    await poll({ [site]: reply });

    const remaining = reply.headers ? 5 : 5000;
    expect(logs).toEqual([
      first && reply.status ? bucket({ status: reply.status, remaining }) : bucket(),
    ]);
  });

  test('logs a deferral for a 304 with low quota only at reviews', async () => {
    await poll({ [site]: { status: 304, headers: low } });

    expect(logs.map((entry) => entry.slice(0, 2))).toEqual(
      site === 'reviews7' ? [bucket().slice(0, 2), ['warn', DEFERRED]] : [bucket().slice(0, 2)]
    );
    if (site === 'reviews7') {
      expect(logs[1][2]).toMatchObject({ status: 304, remaining: 5, retryAfter: false });
    }
  });

  test.each<[string, Reply, number, boolean, number | 'unknown']>([
    ['429 with quota left', { status: 429 }, 60, true, 500],
    ['429 without a quota header', { status: 429 }, 60, true, 'unknown'],
    ['403 secondary limit text', { status: 403, text: 'secondary rate limit' }, 60, true, 500],
    ['403 with Retry-After', { status: 403, headers: { 'Retry-After': '120' } }, 120, true, 500],
    ['403 with spent quota', { status: 403 }, 300, false, 0],
  ])(
    'logs every field of the deferral for %s',
    async (_label, reply, seconds, retryAfter, left) => {
      const reset = Math.floor(Date.now() / 1000) + 300;
      const startedAt = Date.now();
      await poll({
        [site]: {
          ...reply,
          headers: {
            ...limits,
            ...reply.headers,
            'X-RateLimit-Remaining': left === 'unknown' ? '' : String(left),
            ...(left === 0 ? { 'X-RateLimit-Reset': String(reset) } : {}),
          },
        },
      });

      const fields = { limit: 5000, resource: 'core' };
      const seen = first
        ? bucket({ ...fields, status: reply.status, remaining: left === 'unknown' ? null : left })
        : bucket();
      expect(logs).toEqual([
        seen,
        [
          'warn',
          DEFERRED,
          {
            ...fields,
            status: reply.status,
            credentialSource: 'GITHUB_TOKEN',
            remaining: left,
            retryAfter,
            resetAt: expect.any(String),
            nextPollInMs: expect.any(Number),
          },
        ],
      ]);
      const warned = logs[1][2] as { resetAt: string; nextPollInMs: number };
      const resetAt = left === 0 ? reset * 1000 : startedAt + seconds * 1000;
      expect(Math.abs(Date.parse(warned.resetAt) - resetAt)).toBeLessThan(2_000);
      expect(Math.abs(warned.nextPollInMs - seconds * 1000)).toBeLessThan(2_000);
    }
  );

  test('logs the deferral of a successful reply that leaves low quota', async () => {
    const conflict = { state: 'open', mergeable: false, mergeable_state: 'dirty' };
    await poll({
      [site]: {
        headers: { 'X-RateLimit-Remaining': '5' },
        ...(site === 'detail7' ? { body: conflict } : {}),
      },
    });

    expect(logs).toEqual([
      first ? bucket({ remaining: 5 }) : bucket(),
      [
        'warn',
        DEFERRED,
        {
          status: 200,
          credentialSource: 'GITHUB_TOKEN',
          remaining: 5,
          limit: null,
          resource: 'unknown',
          retryAfter: false,
          resetAt: 'unknown',
          nextPollInMs: 60_000,
        },
      ],
    ]);
  });
});

describe('GitHub polling differences between endpoints', () => {
  test.each<[string, string[], number, boolean]>([
    ['reviewComments', ALL, 0, true],
    ['checks7', [...through('checks7'), PAGE_2, ...ALL.slice(through('checks7').length)], 0, true],
    ['detail7', through('detail7'), 0, false],
    ['reviews7', through('reviews7'), 60, false],
    ['reactions7', through('reactions7'), 0, false],
  ])(
    'a 304 with low quota left at %s decides for itself whether to stop',
    async (site, asked, backoffSeconds, reactionsMarked) => {
      const result = await poll({
        [site]: { status: 304, headers: { 'X-RateLimit-Remaining': '5' } },
      });

      expect(result.asked).toEqual(asked);
      expect(Math.abs(result.backoffSeconds - backoffSeconds)).toBeLessThanOrEqual(1);
      expect(result.reactionsMarked).toBe(reactionsMarked);
      expect(result.error).toBeNull();
    }
  );

  test.each(SITES.filter((site) => site !== 'detail7'))(
    'stops after a successful %s reply that leaves low quota',
    async (site) => {
      const result = await poll({ [site]: { headers: { 'X-RateLimit-Remaining': '5' } } });

      expect(result.asked).toEqual(stopsAt[site]);
      expect(result.backoffSeconds).toBe(60);
      expect(result.reactionsMarked).toBe(false);
    }
  );

  test('backs off after a low-quota pull detail only when the conflict state changed', async () => {
    const headers = { 'X-RateLimit-Remaining': '5' };
    const same = await poll({ detail7: { headers } });
    const changed = await poll({
      detail7: { headers, body: { state: 'open', mergeable: false, mergeable_state: 'dirty' } },
    });

    expect(same.asked).toEqual(through('detail7'));
    expect(same.backoffSeconds).toBe(0);
    expect(changed.asked).toEqual(through('detail7'));
    expect(changed.backoffSeconds).toBe(60);
  });

  test.each<
    [string, (cursor: PollCursor) => string | undefined, string | undefined, string | undefined]
  >([
    ['comments', (cursor: PollCursor) => cursor.etags?.issue_comments, 'old', 'new'],
    [
      'checks7',
      (cursor: PollCursor) => cursor.checkRunEtags?.['acme/widgets@sha7:acme/widgets:page:1'],
      undefined,
      undefined,
    ],
    ['detail7', (cursor: PollCursor) => cursor.mergeConflictEtags?.[7], 'old', 'new'],
    ['reviews7', (cursor: PollCursor) => cursor.reviewEtags?.[7], undefined, 'new'],
    ['reactions7', (cursor: PollCursor) => cursor.reactionEtags?.[7], 'old', 'new'],
  ])(
    'keeps or drops the %s etag after an error and after a low-quota success',
    async (site, etag, afterError, afterLowQuota) => {
      const failed = await poll({ [site]: { status: 500, text: 'down' } });
      const low = await poll({ [site]: { headers: { 'X-RateLimit-Remaining': '5' } } });

      expect(etag(failed.cursor)).toBe(afterError);
      expect(etag(low.cursor)).toBe(afterLowQuota);
    }
  );

  test.each(['comments', 'detail7', 'reviews7', 'reactions7'])(
    'records a permission 403 at %s as the response body',
    async (site) => {
      const result = await poll({ [site]: { status: 403, text: 'Resource not accessible' } });

      expect(result.partial).toBe('Resource not accessible');
      expect(result.backoffSeconds).toBe(0);
    }
  );

  test.each<[string, Reply]>([
    ['throws', { throws: new Error('down') }],
    ['fails', { status: 500, text: 'down' }],
    ['is rate limited', { status: 429 }],
    ['leaves low quota', { headers: { 'X-RateLimit-Remaining': '5' } }],
  ])('leaves reactions unmarked when the second reactions request %s', async (_label, reply) => {
    const result = await poll({ reactions8: reply });

    expect(result.asked).toEqual(ALL);
    expect(result.reactionsMarked).toBe(false);
  });

  test('a base-repo check-runs 403 stops the other heads but not the later endpoints', async () => {
    const result = await poll({ checks7: { status: 403, text: 'Resource not accessible' } });

    expect(result.asked).toEqual(ALL.filter((name) => name !== 'checks8'));
    expect(result.partial).toBe('check-runs permission denied (HTTP 403)');
    expect(result.reactionsMarked).toBe(true);
  });

  test('a fork check-runs 403 still asks the base repo and the other heads', async () => {
    const fork = `https://api.github.com/repos/fork/widgets/commits/sha7/check-runs?${CHECKS}1`;
    const result = await poll(
      { [fork]: { status: 403, text: 'Resource not accessible' } },
      { recentPullRequestHeadRepos: { 7: 'fork/widgets' } }
    );

    expect(result.asked).toEqual([...FEEDS, fork, ...ALL.slice(FEEDS.length)]);
    expect(result.partial).toBe('fork check-runs inaccessible (HTTP 403)');
    expect(result.cursor.checkRunEtags).not.toHaveProperty('acme/widgets@sha7:acme/widgets:page:9');
  });

  test('logs only the credential bucket on a fork check-runs 403', async () => {
    const fork = `https://api.github.com/repos/fork/widgets/commits/sha7/check-runs?${CHECKS}1`;
    await poll(
      { [fork]: { status: 403, text: 'Resource not accessible' } },
      { recentPullRequestHeadRepos: { 7: 'fork/widgets' } }
    );

    expect(logs).toEqual([bucket()]);
  });

  test.each([404, 422])('forgets a head whose check-runs answer %d', async (status) => {
    const result = await poll({ checks7: { status, text: 'gone' } });

    expect(result.asked).toEqual(ALL);
    expect(result.partial).toBeNull();
    expect(result.cursor.recentPullRequestHeadShas).toEqual({ 8: 'sha8' });
  });

  test('skips reviews and reactions of a pull request whose detail answers 404', async () => {
    const result = await poll({ detail7: { status: 404, text: 'gone' } });

    expect(result.asked).toEqual(ALL.filter((n) => n !== 'reviews7' && n !== 'reactions7'));
    expect(result.partial).toBeNull();
  });

  test('keeps only the first error when nothing is reachable', async () => {
    const result = await poll({
      comments: { throws: new Error('first') },
      reviewComments: { throws: new Error('second') },
      pulls: { throws: new Error('third') },
    });

    expect(result.asked).toEqual(FEEDS);
    expect(result.error).toBe('first');
    expect(result.partial).toBeNull();
  });
});

describe('GitHub polling pagination', () => {
  const rows = Array.from({ length: 100 }, () => ({}));

  test('takes one feed page per cycle and remembers the next one', async () => {
    const result = await poll({ comments: { body: rows } });

    expect(result.asked).toEqual(ALL);
    expect(result.cursor.processedPages?.issue_comments).toBe(2);
  });

  test('follows check-run pages in the same cycle', async () => {
    const result = await poll({ checks7: { body: { check_runs: rows } } });

    expect(result.asked).toEqual([
      ...through('checks7'),
      PAGE_2,
      ...ALL.slice(through('checks7').length),
    ]);
  });

  test('follows review pages in the same cycle and drops the etag', async () => {
    const result = await poll({ reviews7: { body: rows } });

    expect(result.asked).toEqual([
      ...through('reviews7'),
      `${URLS.reviews7}&page=2`,
      ...ALL.slice(through('reviews7').length),
    ]);
    expect(result.requests[through('reviews7').length].headers).not.toHaveProperty('If-None-Match');
    expect(result.cursor.reviewEtags?.[7]).toBeUndefined();
  });

  test('reads a single page of reactions', async () => {
    const result = await poll({ reactions7: { body: rows } });

    expect(result.asked).toEqual(ALL);
  });
});

describe('GitHub polling cursor cleanup', () => {
  const GONE = 'acme/widgets@gone';
  const SEVEN = 'acme/widgets@sha7:acme/widgets:page:9';

  test('drops the marks of heads and pull requests it no longer tracks', async () => {
    const result = await poll(
      {},
      {
        checkRunHeadLastSeenAt: { [GONE]: 1 },
        checkRunHeadPendingLastSeenAt: { [GONE]: 1 },
        checkRunEtags: { [`${GONE}:acme/widgets:page:1`]: 'old', [SEVEN]: 'old' },
        mergeConflictEtags: { 99: 'old' },
        reviewEtags: { 99: 'old' },
        reactionEtags: { 99: 'old' },
      }
    );

    expect(result.cursor.checkRunHeadLastSeenAt).not.toHaveProperty([GONE]);
    expect(result.cursor.checkRunHeadPendingLastSeenAt).not.toHaveProperty([GONE]);
    expect(result.cursor.checkRunEtags).not.toHaveProperty([`${GONE}:acme/widgets:page:1`]);
    expect(result.cursor.checkRunEtags).toHaveProperty([SEVEN]);
    expect(result.cursor.mergeConflictEtags).not.toHaveProperty('99');
    expect(result.cursor.reviewEtags).not.toHaveProperty('99');
    expect(result.cursor.reactionEtags).not.toHaveProperty('99');
  });

  test.each([
    ['closes', 'closed', 'sha7'],
    ['moves to a new head', 'open', 'sha9'],
  ])('forgets the old head of a pull request that %s', async (_label, state, sha) => {
    const row = {
      number: 7,
      state,
      updated_at: '2026-02-01T00:00:00Z',
      head: { sha, repo: { full_name: 'acme/widgets' } },
    };
    const result = await poll({ pulls: { body: [row] } });

    expect(result.asked).not.toContain(URLS.checks7);
    expect(result.cursor.checkRunEtags).not.toHaveProperty([SEVEN]);
    expect(result.cursor.recentPullRequestHeadShas?.[7]).toBe(
      state === 'open' ? 'sha9' : undefined
    );
  });
});

describe('GitHub repository webhook writes', () => {
  const config =
    '"config":{"url":"https://example.com/hook","content_type":"json","secret":"s3","insecure_ssl":"0"}}';

  test.each([
    ['createRemoteWebhook', ['acme', 'widgets'], 'POST', '/hooks', '{"name":"web",'],
    [
      'updateRemoteWebhook',
      [{ owner: 'acme', repo: 'widgets', webhookRemoteId: 5 }],
      'PATCH',
      '/hooks/5',
      '{',
    ],
  ])('%s sends its method, path and body', async (name, target, method, path, start) => {
    const db = new BunDatabase(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    const sent: Array<{ url: string; method?: string; body: string }> = [];
    const extension = new WebhookGitHubEventExtension(db, 'token', {
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: String(input), method: init?.method, body: String(init?.body) });
        return new Response('{"id":5}');
      }) as typeof fetch,
    });
    const writes = extension.webhooks as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;

    await expect(
      writes[name].call(writes, ...target, 'https://example.com/hook', 's3')
    ).resolves.toEqual({ id: 5 });

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${BASE}${path}`);
    expect(sent[0].method).toBe(method);
    expect(sent[0].body.startsWith(`${start}"active":true,"events":[`)).toBe(true);
    expect(sent[0].body.endsWith(`],${config}`)).toBe(true);
  });
});
