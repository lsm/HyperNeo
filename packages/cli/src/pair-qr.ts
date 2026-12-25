import { validPairConfirmCode } from '@hyperneo/shared/pair-confirm-code';
import qrcode from 'qrcode-generator';

const QUIET = 4;
const DARK = 30;
const LIGHT = 97;
const POLL_MS = 1000;

type Pending = { id: string; requestedName: string | null; phoneConfirmed: boolean };
type PendingReply = { ok: true; pending: Pending[] } | { ok: false; reason: string };
type Created = {
  ok: true;
  codeId: string;
  code: string;
  expiresAt: number;
  relay?: { core_url: string };
  address?: string;
};

export type PairWatch =
  | { kind: 'waiting' }
  | { kind: 'confirm'; name: string }
  | { kind: 'stop'; message: string; exit: number };

export interface PairQrDeps {
  call: (name: string, input: unknown) => Promise<unknown>;
  tailscale: (args: string[]) => Promise<unknown>;
  ask: (question: string) => Promise<string>;
  print: (text: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export function tailnetAddress(status: unknown): string | null {
  const { BackendState, Self } = (status ?? {}) as {
    BackendState?: string;
    Self?: { DNSName?: string; TailscaleIPs?: string[] };
  };
  if (BackendState !== 'Running' || !Self) return null;
  const name = Self.DNSName?.replace(/\.$/, '') ?? '';
  if (name.endsWith('.ts.net')) return name;
  const ip = Self.TailscaleIPs?.find((value) => isTailnetHost(value) || /^fd7a:/i.test(value));
  return !ip ? null : ip.includes(':') ? `[${ip}]` : ip;
}

const isTailnetHost = (host: string) =>
  /\.ts\.net$|^\[fd7a:|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d{1,3}){2}$/i.test(host);

export function pairOrigin(host: string | null, serve: unknown, override?: string): string | null {
  if (override) {
    const url = URL.canParse(override) ? new URL(override) : null;
    return url && url.protocol === 'https:' && isTailnetHost(url.hostname) ? url.origin : null;
  }
  const { TCP, Web } = (serve ?? {}) as { TCP?: object; Web?: object };
  const https =
    Object.keys(TCP ?? {}).includes('443') ||
    Object.keys(Web ?? {}).some((key) => key.endsWith(':443'));
  return host && https ? `https://${host}` : null;
}

export const pairLink = (code: string, origin: string) =>
  `hyperneo://pair?v=1&c=${encodeURIComponent(code)}&a=${encodeURIComponent(origin)}`;

export function renderQr(isDark: (row: number, col: number) => boolean, size: number): string {
  const side = size + QUIET * 2;
  const dark = (row: number, col: number) =>
    row >= QUIET && row < size + QUIET && col >= QUIET && col < size + QUIET
      ? isDark(row - QUIET, col - QUIET)
      : false;
  const lines: string[] = [];
  for (let row = 0; row < side; row += 2) {
    let line = '';
    for (let col = 0; col < side; col++) {
      const fg = dark(row, col) ? DARK : LIGHT;
      const bg = (row + 1 < side && dark(row + 1, col) ? DARK : LIGHT) + 10;
      line += `\x1b[${fg};${bg}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join('\n');
}

export function planPairWatch(
  reply: PendingReply,
  code: { codeId: string; expiresAt: number },
  now: number
): PairWatch {
  const stop = (message: string, exit = 0) => ({ kind: 'stop' as const, message, exit });
  if (!reply.ok)
    return reply.reason.startsWith('not_paired')
      ? stop('Terminal approval is off. Allow this device on a paired phone or browser.')
      : stop(reply.reason, 1);
  if (now >= code.expiresAt) return stop('The code expired. Run hyperneo pair --qr again.', 1);
  const entry = reply.pending.find((item) => item.id === code.codeId);
  if (!entry) return stop('The code was used or withdrawn. Check the new device.');
  return entry.phoneConfirmed
    ? { kind: 'confirm', name: entry.requestedName ?? 'New device' }
    : { kind: 'waiting' };
}

export async function runPairQr(args: string[], deps: PairQrDeps): Promise<number> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += args[i] === '--qr' ? 1 : 2) {
    if (args[i] === '--qr') continue;
    if (!['--name', '--address'].includes(args[i]) || !args[i + 1]?.trim()) {
      deps.print('Usage: hyperneo pair --qr [--name <name>] [--address <tailnet origin>]');
      return 1;
    }
    flags[args[i]] = args[i + 1];
  }
  const name = flags['--name'];
  const origin = pairOrigin(
    tailnetAddress(await deps.tailscale(['status', '--json'])),
    await deps.tailscale(['serve', 'status', '--json']),
    flags['--address']
  );
  if (!origin && flags['--address']) {
    deps.print('No HTTPS Tailscale address is available. Run hyperneo pair to use a typed code.');
    return 1;
  }
  const made = (await deps.call('device.pair.create', {
    kind: 'human',
    confirm: 'two-way',
    ...(origin ? { qr: 'combined', address: origin } : { qr: 'relay-only' }),
    ...(name ? { name } : {}),
  })) as Created | { ok: false; reason: string };
  if (!made.ok) {
    deps.print(made.reason);
    return 1;
  }
  const { address } = made;
  if (origin && !address)
    deps.print(`${origin} does not reach this daemon, so the QR leaves it out.`);
  const content = made.relay
    ? JSON.stringify({ v: 1, c: made.code, ...(address ? { a: address } : {}), ...made.relay })
    : address && pairLink(made.code, address);
  if (!content) {
    deps.print(
      'No relay or HTTPS Tailscale address is available. Run hyperneo pair to use a typed code.'
    );
    return 1;
  }
  const qr = qrcode(0, 'M');
  qr.addData(content);
  qr.make();
  deps.print(renderQr((row, col) => qr.isDark(row, col), qr.getModuleCount()));
  if (made.relay) deps.print(`Relay: ${new URL(made.relay.core_url).host}`);
  deps.print(`Scan in the HyperNeo app. Expires ${new Date(made.expiresAt).toLocaleTimeString()}.`);
  for (;;) {
    const reply = (await deps.call('device.pair.pending', {})) as PendingReply;
    const watch = planPairWatch(reply, made, deps.now());
    if (watch.kind === 'waiting') {
      await deps.sleep(POLL_MS);
      continue;
    }
    if (watch.kind === 'stop') {
      deps.print(watch.message);
      return watch.exit;
    }
    deps.print(`${watch.name} wants to pair.`);
    const confirmCode = await deps.ask('Type the code shown on the phone: ');
    if (!validPairConfirmCode(confirmCode)) {
      deps.print('Enter the eight letters shown on the phone. No approval was submitted.');
      return 1;
    }
    const approved = (await deps.call('device.pair.approve', {
      codeId: made.codeId,
      confirmCode,
    })) as { ok: boolean; reason?: string };
    deps.print(approved.ok ? 'Allowed. The device finishes pairing now.' : (approved.reason ?? ''));
    return approved.ok ? 0 : 1;
  }
}
