import { describe, expect, test } from 'bun:test';
import qrcode from 'qrcode-generator';
import {
  pairLink,
  pairOrigin,
  planPairWatch,
  renderQr,
  runPairQr,
  tailnetAddress,
} from '../src/pair-qr';

const DARK = 30;

function decode(text: string): boolean[][] {
  const rows: boolean[][] = [];
  for (const line of text.split('\n').filter(Boolean)) {
    const cells = [...line.matchAll(/\x1b\[(\d+);(\d+)m▀/g)];
    rows.push(cells.map((cell) => Number(cell[1]) === DARK));
    rows.push(cells.map((cell) => Number(cell[2]) === DARK + 10));
  }
  return rows;
}

describe('tailnetAddress', () => {
  test('prefers the MagicDNS name, then a tailnet IP, else nothing', () => {
    const self = { DNSName: 'mac.example.ts.net.', TailscaleIPs: ['100.64.0.1', 'fd7a:115c::1'] };
    expect(tailnetAddress({ BackendState: 'Running', Self: self })).toBe('mac.example.ts.net');
    expect(
      tailnetAddress({ BackendState: 'Running', Self: { ...self, DNSName: 'mac.local.' } })
    ).toBe('100.64.0.1');
    expect(
      tailnetAddress({
        BackendState: 'Running',
        Self: { DNSName: '', TailscaleIPs: ['fd7a:115c::1'] },
      })
    ).toBe('[fd7a:115c::1]');
    expect(tailnetAddress({ BackendState: 'Stopped', Self: self })).toBeNull();
    expect(
      tailnetAddress({
        BackendState: 'Running',
        Self: { DNSName: '', TailscaleIPs: ['192.168.1.2'] },
      })
    ).toBeNull();
    expect(tailnetAddress('not json')).toBeNull();
  });
});

describe('pairLink', () => {
  test('carries only the version, the one-time code and the tailnet origin', () => {
    expect(pairLink('ABCDEFGH23', 'https://mac.example.ts.net')).toBe(
      'hyperneo://pair?v=1&c=ABCDEFGH23&a=https%3A%2F%2Fmac.example.ts.net'
    );
  });
});

describe('pairOrigin', () => {
  const host = 'mac.example.ts.net';
  test('uses HTTPS when tailscale serve publishes 443, and nothing otherwise', () => {
    expect(pairOrigin(host, { TCP: { '443': {} } })).toBe('https://mac.example.ts.net');
    expect(pairOrigin(host, { Web: { 'mac.example.ts.net:443': {} } })).toBe(
      'https://mac.example.ts.net'
    );
    expect(pairOrigin(host, null)).toBeNull();
    expect(pairOrigin(host, { TCP: { '8443': {} } })).toBeNull();
    expect(pairOrigin(null, { TCP: { '443': {} } })).toBeNull();
  });

  test('accepts an HTTPS --address only on a tailnet host', () => {
    expect(pairOrigin(null, null, 'https://mac.example.ts.net:8443/x')).toBe(
      'https://mac.example.ts.net:8443'
    );
    expect(pairOrigin(host, null, 'http://100.64.0.1:8399')).toBeNull();
    expect(pairOrigin(host, null, 'https://evil.example.com')).toBeNull();
    expect(pairOrigin(host, null, 'ftp://mac.example.ts.net')).toBeNull();
    expect(pairOrigin(host, null, 'not a url')).toBeNull();
    expect(pairOrigin(host, null, 'https://100.evil.example.com')).toBeNull();
    expect(pairOrigin(host, null, 'http://100.12.0.1:8399')).toBeNull();
    expect(pairOrigin(host, null, 'http://100.127.255.254:8399')).toBeNull();
  });
});

describe('renderQr', () => {
  test('round-trips every module with a 4-module light quiet zone and a light pad row', () => {
    const qr = qrcode(0, 'M');
    qr.addData(pairLink('ABCDEFGH23', 'https://mac.example.ts.net'));
    qr.make();
    const size = qr.getModuleCount();
    const text = renderQr((row, col) => qr.isDark(row, col), size);
    const rows = decode(text);
    const side = size + 8;
    expect(rows[0]).toHaveLength(side);
    expect(rows).toHaveLength(side % 2 ? side + 1 : side);
    for (let row = 0; row < rows.length; row++)
      for (let col = 0; col < side; col++) {
        const inside = row >= 4 && row < size + 4 && col >= 4 && col < size + 4;
        expect(rows[row][col]).toBe(inside ? qr.isDark(row - 4, col - 4) : false);
      }
    expect(
      text
        .split('\n')
        .filter(Boolean)
        .every((line) => line.endsWith('\x1b[0m'))
    ).toBe(true);
  });
});

describe('planPairWatch', () => {
  const code = { codeId: 'c1', expiresAt: 10_000 };
  test('waits for the phone, then asks for the confirmation code once it confirmed', () => {
    const entry = { id: 'c1', requestedName: 'Phone', phoneConfirmed: false };
    expect(planPairWatch({ ok: true, pending: [entry] }, code, 1)).toEqual({ kind: 'waiting' });
    expect(
      planPairWatch({ ok: true, pending: [{ ...entry, phoneConfirmed: true }] }, code, 1)
    ).toEqual({ kind: 'confirm', name: 'Phone' });
  });

  test('stops when the terminal may not approve, the code is gone, or it expired', () => {
    expect(planPairWatch({ ok: false, reason: 'not_paired' }, code, 1)).toMatchObject({
      kind: 'stop',
      message: expect.stringContaining('paired phone or browser'),
      exit: 0,
    });
    expect(planPairWatch({ ok: true, pending: [] }, code, 1)).toMatchObject({
      kind: 'stop',
      message: expect.stringContaining('used or withdrawn'),
    });
    expect(planPairWatch({ ok: false, reason: 'the daemon is not reachable' }, code, 1)).toEqual({
      kind: 'stop',
      message: 'the daemon is not reachable',
      exit: 1,
    });
    expect(planPairWatch({ ok: true, pending: [] }, code, 10_000)).toMatchObject({
      kind: 'stop',
      message: expect.stringContaining('expired'),
      exit: 1,
    });
  });
});

describe('runPairQr', () => {
  test('creates a two-way code, shows the QR, and approves with the typed confirmation code', async () => {
    const calls: { name: string; input: unknown }[] = [];
    const replies: Record<string, unknown[]> = {
      'device.pair.create': [
        {
          ok: true,
          codeId: 'c1',
          code: 'ABCDEFGH23',
          expiresAt: 600_000,
          address: 'https://mac.example.ts.net',
        },
      ],
      'device.pair.pending': [
        {
          ok: true,
          pending: [{ id: 'c1', requestedName: null, twoWay: false, phoneConfirmed: false }],
        },
        {
          ok: true,
          pending: [{ id: 'c1', requestedName: 'Phone', phoneConfirmed: true }],
        },
      ],
      'device.pair.approve': [{ ok: true }],
    };
    const out: string[] = [];
    const code = await runPairQr(['--qr', '--name', 'Phone'], {
      call: async (name, input) => {
        calls.push({ name, input });
        return replies[name].shift();
      },
      tailscale: async (args) =>
        args[0] === 'status'
          ? { BackendState: 'Running', Self: { DNSName: 'mac.example.ts.net.', TailscaleIPs: [] } }
          : { TCP: { '443': {} } },
      ask: async (prompt) => {
        expect(prompt).toBe('Type the code shown on the phone: ');
        return ' mrnv - jhmh ';
      },
      print: (text) => out.push(text),
      now: () => 1,
      sleep: async () => {},
    });
    expect(code).toBe(0);
    expect(calls.map((call) => call.name)).toEqual([
      'device.pair.create',
      'device.pair.pending',
      'device.pair.pending',
      'device.pair.approve',
    ]);
    expect(calls[0].input).toEqual({
      kind: 'human',
      confirm: 'two-way',
      name: 'Phone',
      qr: 'combined',
      address: 'https://mac.example.ts.net',
    });
    expect(calls[3].input).toEqual({ codeId: 'c1', confirmCode: ' mrnv - jhmh ' });
    expect(out.join('\n')).not.toContain('????');
    expect(out.join('\n')).not.toContain('MRNV-JHMH');
    expect(out.join('\n')).not.toContain('ABCDEFGH23');
  });

  test.each(['', 'MRNV', '12345678', 'ABCDEFGH'])(
    'malformed confirmation %j never consumes the pending request',
    async (answer) => {
      const calls: string[] = [];
      const output: string[] = [];
      const exit = await runPairQr(['--qr'], {
        call: async (name) => {
          calls.push(name);
          if (name === 'device.pair.create')
            return {
              ok: true,
              codeId: 'c1',
              code: 'ABCDEFGH23',
              expiresAt: 600_000,
              address: 'https://mac.example.ts.net',
            };
          if (name === 'device.pair.pending')
            return {
              ok: true,
              pending: [{ id: 'c1', requestedName: 'Phone', phoneConfirmed: true }],
            };
          return { ok: false, reason: 'wrong_fingerprint' };
        },
        tailscale: async (args) =>
          args[0] === 'status'
            ? { BackendState: 'Running', Self: { DNSName: 'mac.example.ts.net.' } }
            : { TCP: { '443': {} } },
        ask: async () => answer,
        print: (text) => output.push(text),
        now: () => 1,
        sleep: async () => {},
      });
      expect(exit).toBe(1);
      expect(calls).toEqual(['device.pair.create', 'device.pair.pending']);
      expect(output.at(-1)).toContain('eight letters');
    }
  );

  test('offers typed pairing when the relay-only request is refused', async () => {
    const calls: unknown[] = [];
    const out: string[] = [];
    const code = await runPairQr(['--qr'], {
      call: async (name, input) => {
        calls.push({ name, input });
        return { ok: false, reason: 'No relay. Run hyperneo pair to use a typed code.' };
      },
      tailscale: async () => null,
      ask: async () => '',
      print: (text) => out.push(text),
      now: () => 1,
      sleep: async () => {},
    });
    expect(code).toBe(1);
    expect(calls).toEqual([
      {
        name: 'device.pair.create',
        input: { kind: 'human', confirm: 'two-way', qr: 'relay-only' },
      },
    ]);
    expect(out.join('\n')).toContain('Run hyperneo pair to use a typed code.');
  });

  test('says so and stops when the daemon leaves the address out and there is no relay', async () => {
    const out: string[] = [];
    const code = await runPairQr(['--qr'], {
      call: async () => ({ ok: true, codeId: 'c1', code: 'ABCDEFGH23', expiresAt: 600_000 }),
      tailscale: async (args) =>
        args[0] === 'status'
          ? { BackendState: 'Running', Self: { DNSName: 'mac.example.ts.net.' } }
          : { TCP: { '443': {} } },
      ask: async () => '',
      print: (text) => out.push(text),
      now: () => 1,
      sleep: async () => {},
    });
    expect(code).toBe(1);
    expect(out[0]).toBe(
      'https://mac.example.ts.net does not reach this daemon, so the QR leaves it out.'
    );
  });

  test('rejects flags it does not understand before making a code', async () => {
    for (const args of [
      ['--qr', '--kind', 'relay'],
      ['--qr', '--reset-lockout'],
      ['--qr', '--name'],
    ]) {
      const calls: string[] = [];
      const out: string[] = [];
      const code = await runPairQr(args, {
        call: async (name) => {
          calls.push(name);
          return {};
        },
        tailscale: async () => null,
        ask: async () => '',
        print: (text) => out.push(text),
        now: () => 1,
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(out.join('\n')).toContain('hyperneo pair --qr');
    }
  });
});
