import { useEffect, useRef, useState } from 'preact/hooks';
import qrcode from 'qrcode-generator';
import { connectionManager } from '../../lib/connection-manager';
import { t, type MessageKey } from '../../lib/i18n/index.ts';
import { invokeOperation } from '../../lib/operations.ts';
import { copyToClipboard } from '../../lib/utils.ts';
import { globalSettings } from '../../lib/state.ts';
import { Button } from '../ui/Button.tsx';
import { SettingsGroup, SettingsSection } from './SettingsSection.tsx';

interface Device {
  id: string;
  name: string;
  kind: string;
}
type Refused = { ok: false; reason: string };
type Created =
  { ok: true; code: string; expiresAt: number; approval: 'approved' | 'pending' } | Refused;
type Listed = { ok: true; devices: Device[] } | Refused;
type Made = {
  requestId: string;
  ticket: string;
  expiresAt: number;
  firstDevice: boolean;
  relay?: { core_url: string };
};
type Seen = { state: string; name: string | null };

type Flow =
  | { kind: 'idle' | 'starting' }
  | { kind: 'waiting'; code: string; expiresAt: number; pending: boolean; showQrHelp: boolean }
  | {
      kind: 'qr';
      requestId: string;
      image: string;
      address: string | null;
      link: string | null;
      relay: string | undefined;
      expiresAt: number;
      firstDevice: boolean;
    }
  | { kind: 'scanned'; requestId: string; firstDevice: boolean }
  | { kind: 'paired'; text: string }
  | { kind: 'ended'; message: string }
  | { kind: 'failed'; message: string };

async function call<T>(name: 'device.list' | 'device.pair.create', input: unknown = {}) {
  return invokeOperation<T>(await connectionManager.getHub(), name, input);
}

function daemonAddresses(): string[] {
  const port = location.port ? `:${location.port}` : '';
  const alternates = (globalSettings.value?.allowedHosts ?? [])
    .map((host) => `${location.protocol}//${host}${port}`)
    .filter((address) => address !== location.origin);
  return [location.origin, ...alternates];
}

async function pair2<T>(path: string, body?: object): Promise<T | null> {
  const init: RequestInit = { credentials: 'same-origin', cache: 'no-store' };
  if (body) Object.assign(init, { method: 'POST', body: JSON.stringify(body) });
  const response = await fetch(path, init).catch(() => null);
  return response?.ok ? ((await response.json().catch(() => null)) as T | null) : null;
}

const seen = (requestId: string) =>
  pair2<Seen>(`/pair2/status?requestId=${encodeURIComponent(requestId)}`);

const ENDED: Record<string, MessageKey> = {
  cancelled: 'pair.cancelled',
  denied: 'pair.denied',
  expired: 'pair.expired',
};

function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p class="text-xs text-fg-faint">
      {t('pair.expiresIn', { seconds: Math.max(0, Math.ceil((until - now) / 1000)) })}
    </p>
  );
}

const UNREACHABLE =
  'Could not reach the daemon. Check that it is running and that this page can connect, then try again.';
const EXPIRED = 'That code expired before the phone paired. Start pairing again for a new code.';

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function PairPhoneFlow({
  pollMs = 2000,
  onPaired,
}: {
  pollMs?: number;
  onPaired?: () => void;
}) {
  const [flow, setFlow] = useState<Flow>({ kind: 'idle' });
  const [copied, setCopied] = useState(false);
  const current = useRef<AbortController | null>(null);
  const onLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  useEffect(() => () => current.current?.abort(), []);

  const settle = (requestId: string, status: Seen | null, firstDevice: boolean): boolean => {
    if (status?.state === 'granted') {
      setFlow({
        kind: 'paired',
        text: t('pair.pairedWith', { name: status.name ?? t('pair.thePhone') }),
      });
      onPaired?.();
      return true;
    }
    const ended = status && ENDED[status.state];
    if (ended) setFlow({ kind: 'ended', message: t(ended) });
    else if (status?.state === 'bound' || status?.state === 'approved')
      setFlow({ kind: 'scanned', requestId, firstDevice });
    return Boolean(ended);
  };

  const watchQr = async (made: Made, address: string | null, signal: AbortSignal) => {
    const link = address
      ? `hyperneo://pair2?v=2&t=${encodeURIComponent(made.ticket)}&a=${encodeURIComponent(address)}`
      : null;
    const content = made.relay
      ? JSON.stringify({ v: 2, t: made.ticket, ...(address ? { a: address } : {}), ...made.relay })
      : link;
    if (!content) return;
    const qr = qrcode(0, 'M');
    qr.addData(content);
    qr.make();
    const { requestId, expiresAt, firstDevice } = made;
    const image = qr.createDataURL(5, 4);
    setCopied(false);
    setFlow({
      kind: 'qr',
      requestId,
      image,
      address,
      link,
      relay: made.relay && new URL(made.relay.core_url).host,
      expiresAt,
      firstDevice,
    });
    let missed = 0;
    while (!signal.aborted) {
      await pause(pollMs, signal);
      if (signal.aborted) return;
      const status = await seen(requestId);
      if (signal.aborted) return;
      missed = status ? 0 : missed + 1;
      if (missed >= 3) return setFlow({ kind: 'failed', message: UNREACHABLE });
      if (settle(requestId, status, made.firstDevice)) return;
    }
  };

  const cancelQr = async (requestId: string, firstDevice: boolean) => {
    current.current?.abort();
    await pair2('/pair2/cancel', { requestId });
    const status = await seen(requestId);
    if (!settle(requestId, status, firstDevice))
      setFlow({ kind: 'failed', message: t('pair.cancelUnconfirmed') });
    return status?.state === 'cancelled';
  };

  const start = async (addressOnly = false) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setFlow({ kind: 'starting' });
    const address = location.protocol === 'https:' ? location.origin : null;
    const made =
      !addressOnly && (address || onLoopback)
        ? await pair2<Made>(address ? '/pair2/request' : '/pair2/request?relayOnly=1', {})
        : null;
    if (controller.signal.aborted) return;
    if (made?.ticket && (address || made.relay)) return watchQr(made, address, controller.signal);
    const created = await call<Created>('device.pair.create', { kind: 'human' }).catch(() => null);
    if (!created) {
      if (!controller.signal.aborted) setFlow({ kind: 'failed', message: UNREACHABLE });
      return;
    }
    if (controller.signal.aborted) return;
    if (!created.ok) {
      setFlow({ kind: 'failed', message: created.reason });
      return;
    }
    const { code, expiresAt, approval } = created;
    setFlow({
      kind: 'waiting',
      code,
      expiresAt,
      pending: approval === 'pending',
      showQrHelp: !addressOnly && !address,
    });
    const baseline = await call<Listed>('device.list').catch(() => null);
    if (!baseline?.ok) {
      if (!controller.signal.aborted) setFlow({ kind: 'failed', message: UNREACHABLE });
      return;
    }
    const known = new Set(baseline.devices.map((device) => device.id));
    let missed = 0;
    while (!controller.signal.aborted) {
      await pause(pollMs, controller.signal);
      if (controller.signal.aborted) return;
      const listed = await call<Listed>('device.list').catch(() => null);
      if (controller.signal.aborted) return;
      missed = listed?.ok ? 0 : missed + 1;
      if (missed >= 3) return setFlow({ kind: 'failed', message: UNREACHABLE });
      const arrived = listed?.ok
        ? listed.devices.find((device) => device.kind === 'human' && !known.has(device.id))
        : null;
      if (arrived) {
        setFlow({ kind: 'paired', text: t('pair.pairedWith', { name: arrived.name }) });
        onPaired?.();
        return;
      }
      if (listed?.ok && Date.now() > expiresAt) {
        setFlow({ kind: 'failed', message: EXPIRED });
        return;
      }
    }
  };

  const cancel = () => {
    current.current?.abort();
    setFlow({ kind: 'idle' });
  };

  const addresses = daemonAddresses();

  return (
    <SettingsSection
      title="Pair a phone"
      description="Show the Neo app on your phone how to reach this daemon."
    >
      <SettingsGroup>
        <div class="st-block text-sm text-fg-soft">
          {flow.kind === 'idle' && (
            <>
              <p class="text-fg-muted">{t('pair.intro')}</p>
              <Button onClick={() => void start()}>Start pairing</Button>
            </>
          )}
          {flow.kind === 'starting' && <p class="text-fg-muted">Making a pairing code...</p>}
          {flow.kind === 'waiting' && (
            <>
              {flow.showQrHelp && (
                <p class="text-fg-muted">
                  If this daemon has pairing v2 enabled, you can get a QR code by opening this page
                  over HTTPS, for example with Tailscale Serve, or on the daemon’s computer when
                  Relay is connected.
                </p>
              )}
              <ol class="list-decimal space-y-3 pl-5">
                <li>
                  <p class="text-fg-muted">
                    On your phone, open the Neo app and add a daemon with this address:
                  </p>
                  <div class="mt-1 font-mono break-all text-fg">{addresses[0]}</div>
                  {addresses.length > 1 && (
                    <div class="mt-1 text-xs text-fg-faint">
                      This daemon also answers to: {addresses.slice(1).join(', ')}
                    </div>
                  )}
                  <p class="mt-1 text-xs text-fg-faint">
                    The phone must be on a network that can reach this daemon, such as the same
                    Wi-Fi or Tailscale.
                  </p>
                  {onLoopback && (
                    <p class="mt-1 text-xs text-fg-faint">
                      This address only works on this Mac. On the phone, use this Mac's LAN address
                      (System Settings › Wi-Fi) or Tailscale name with the same port.
                    </p>
                  )}
                </li>
                <li>
                  <p class="text-fg-muted">Enter this pairing code:</p>
                  <div class="mt-1 font-mono text-lg tracking-widest text-fg">{flow.code}</div>
                  <div class="mt-1 text-xs text-fg-faint">Single use, valid for 10 minutes.</div>
                </li>
              </ol>
              {flow.pending && (
                <p class="text-xs text-fg-muted">
                  This code also needs Allow on an already paired phone or browser before it works.
                </p>
              )}
              <p role="status" class="text-fg-muted">
                Waiting for the phone to pair...
              </p>
              <Button variant="secondary" onClick={cancel}>
                Cancel
              </Button>
            </>
          )}
          {flow.kind === 'qr' && (
            <>
              <p class="text-fg">{t('pair.scanPrompt')}</p>
              <img src={flow.image} alt={t('pair.qrLabel')} class="h-48 w-48 rounded-lg" />
              {flow.address && <div class="font-mono break-all text-fg">{flow.address}</div>}
              {flow.relay && <div class="break-all text-fg">Relay: {flow.relay}</div>}
              {flow.link && (
                <Button
                  variant="secondary"
                  onClick={async () => flow.link && setCopied(await copyToClipboard(flow.link))}
                >
                  {t(copied ? 'pair.linkCopied' : 'pair.copyLink')}
                </Button>
              )}
              <Button
                variant="secondary"
                onClick={async () => {
                  if (await cancelQr(flow.requestId, flow.firstDevice)) await start(true);
                }}
              >
                Pair by address
              </Button>
              <Countdown until={flow.expiresAt} />
            </>
          )}
          {flow.kind === 'scanned' && (
            <p role="status" class="text-fg-muted">
              {t(flow.firstDevice ? 'pair.scanned' : 'pair.waitingOwner')}
            </p>
          )}
          {(flow.kind === 'qr' || flow.kind === 'scanned') && (
            <Button
              variant="secondary"
              onClick={() => void cancelQr(flow.requestId, flow.firstDevice)}
            >
              Cancel
            </Button>
          )}
          {flow.kind === 'ended' && (
            <>
              <p class="text-fg-muted">{flow.message}</p>
              <Button onClick={() => void start()}>{t('pair.newQr')}</Button>
            </>
          )}
          {flow.kind === 'paired' && (
            <>
              <p class="text-fg">{flow.text}</p>
              <p class="text-xs text-fg-faint">It now appears under Paired devices below.</p>
              <Button variant="secondary" onClick={cancel}>
                Done
              </Button>
            </>
          )}
          {flow.kind === 'failed' && (
            <>
              <p class="text-danger">{flow.message}</p>
              <div class="flex gap-2">
                <Button onClick={() => void start()}>Try again</Button>
                <Button variant="secondary" onClick={cancel}>
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}
