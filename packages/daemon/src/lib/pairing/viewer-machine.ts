import { lookup } from 'node:dns/promises';
import { BlockList, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

const plain = (address: string) => address.trim().toLowerCase().replace('::ffff:', '');
const isLoopback = (address: string) => address === '::1' || address.startsWith('127.');
const isOwn = (address: string) =>
  isLoopback(address) ||
  Object.values(networkInterfaces()).some((all) => all?.some((own) => own.address === address));

const privateIPv4 = new BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const)
  privateIPv4.addSubnet(network, prefix);
const namesOneMachine = (address: string) => !isIPv4(address) || privateIPv4.check(address);

export function viewerAddress(req: Request, peer: string | null): string | undefined {
  if (!peer || !isLoopback(plain(peer))) return peer ? plain(peer) : undefined;
  const hops = (req.headers.get('x-forwarded-for') ?? '').split(',').map(plain).filter(Boolean);
  const host = req.headers.get('host') ?? '';
  return hops.length || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
    ? (hops.findLast((hop) => !isLoopback(hop)) ?? plain(peer))
    : undefined;
}

export async function viewerSharesMachine(
  viewer: string | undefined,
  daemonUrl?: string
): Promise<boolean> {
  if (!viewer || !daemonUrl) return !!viewer && isOwn(viewer);
  const host = URL.canParse(daemonUrl) ? new URL(daemonUrl).hostname.replace(/^\[|\]$/g, '') : '';
  const found = await lookup(host, { all: true }).catch(() => []);
  return found.some(
    ({ address }) =>
      (address === viewer && namesOneMachine(address)) || (isOwn(address) && isOwn(viewer))
  );
}
