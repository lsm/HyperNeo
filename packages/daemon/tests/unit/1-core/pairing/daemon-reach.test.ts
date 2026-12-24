import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  answerInstanceProbe,
  reachesThisDaemon,
} from '../../../../src/lib/pairing/daemon-reach.ts';

const origin = 'https://mac.example.ts.net';

describe('reachesThisDaemon', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('is true only when the address answers with this daemon’s instance', async () => {
    vi.stubGlobal('fetch', async (url: URL) => answerInstanceProbe(new Request(url))!);
    expect(await reachesThisDaemon(origin)).toBe(true);
    vi.stubGlobal('fetch', async () => new Response('another daemon'));
    expect(await reachesThisDaemon(origin)).toBe(false);
    vi.stubGlobal('fetch', async () => Promise.reject(new Error('refused')));
    expect(await reachesThisDaemon(origin)).toBe(false);
  });
});
