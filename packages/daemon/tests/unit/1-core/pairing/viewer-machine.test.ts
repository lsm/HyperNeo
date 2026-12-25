import { describe, expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { viewerAddress, viewerSharesMachine } from '../../../../src/lib/pairing/viewer-machine';

const request = (headers: Record<string, string>) =>
  new Request('http://daemon.test/ws', { headers });

describe('viewerAddress', () => {
  test.each([
    ['a direct connection from another device', {}, '100.64.0.7', '100.64.0.7'],
    ['an IPv4 address written as IPv6', {}, '::ffff:192.168.1.9', '192.168.1.9'],
    [
      'a forged header on a direct connection',
      { 'x-forwarded-for': '127.0.0.1' },
      '10.0.0.9',
      '10.0.0.9',
    ],
    ['this computer', { host: 'localhost:9283' }, '127.0.0.1', '127.0.0.1'],
    [
      'a device behind a local proxy',
      { host: 'mac.test', 'x-forwarded-for': '100.64.0.7' },
      '127.0.0.1',
      '100.64.0.7',
    ],
    [
      'a forged hop before the local proxy',
      { 'x-forwarded-for': '127.0.0.1, 100.64.0.7' },
      '127.0.0.1',
      '100.64.0.7',
    ],
    ['a local proxy that names nobody', { host: 'mac.test' }, '127.0.0.1', undefined],
    ['no known address', {}, null, undefined],
  ])('reads %s', (_, headers, peer, expected) => {
    expect(viewerAddress(request(headers as Record<string, string>), peer)).toBe(expected);
  });
});

describe('viewerSharesMachine', () => {
  const own = Object.values(networkInterfaces())
    .flatMap((all) => all ?? [])
    .find(({ internal }) => !internal)?.address;

  test('knows this computer by loopback and by its own network address', async () => {
    expect(await viewerSharesMachine('127.0.0.1')).toBe(true);
    if (own) expect(await viewerSharesMachine(own)).toBe(true);
  });

  test('never takes another or an unknown device for this computer', async () => {
    expect(await viewerSharesMachine('203.0.113.7')).toBe(false);
    expect(await viewerSharesMachine(undefined)).toBe(false);
  });

  test('compares the viewer with the address of the attached daemon', async () => {
    const daemon = 'ws://100.64.0.7:9283/ws';
    expect(await viewerSharesMachine('100.64.0.7', daemon)).toBe(true);
    expect(await viewerSharesMachine('127.0.0.1', daemon)).toBe(false);
    expect(await viewerSharesMachine('100.64.0.8', daemon)).toBe(false);
    expect(await viewerSharesMachine('127.0.0.1', 'ws://127.0.0.1:9284/ws')).toBe(true);
    expect(await viewerSharesMachine('127.0.0.1', 'not a url')).toBe(false);
  });

  test('never takes a public address for one computer, since a whole network can share it', async () => {
    expect(await viewerSharesMachine('203.0.113.7', 'wss://203.0.113.7/ws')).toBe(false);
  });
});
