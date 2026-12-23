import { Fragment, type ComponentChildren } from 'preact';
import { PairConfirmInput, pairApprovalReady } from './PairConfirmInput.tsx';
import { useEffect, useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { invokeOperation } from '../../lib/operations.ts';
import { globalSettings } from '../../lib/state.ts';
import { formatRelativeTime } from '../../lib/utils.ts';
import { Button } from '../ui/Button.tsx';
import { FORM_CONTROL_CLASS } from '../ui/FormField.tsx';
import { PairPhoneFlow } from './PairPhoneFlow.tsx';
import {
  SettingsDisclosure,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsToggle,
} from './SettingsSection.tsx';

type Kind = 'human' | 'relay' | 'daemon' | 'agent';
type Refused = { ok: false; reason: string };
interface Device {
  id: string;
  name: string;
  kind: Kind;
  lastSeenAt: number | null;
  lastSeenHost: string | null;
  revokedAt: number | null;
  current: boolean;
  unconfirmed?: boolean;
}
interface Pending {
  twoWay?: boolean;
  phoneConfirmed?: boolean;
  ticket?: true;
  requestedName?: string | null;
  id: string;
  kind: Kind;
  name: string | null;
  expiresAt: number;
}
interface WouldRefuse {
  reason: 'host_not_allowed' | 'origin_not_allowed';
  kind: 'http' | 'ws' | 'preflight';
  host: string | null;
  origin: string | null;
  count: number;
  lastSeenAt: number;
}
interface Unpaired {
  client: 'browser' | 'native';
  origin: string | null;
  host: string | null;
  remoteAddress: string | null;
  credentialRejected: boolean;
  count: number;
  lastSeenAt: number;
}
interface Code {
  code: string;
  kind: Kind;
  expiresAt: number;
}
type View =
  | { kind: 'loading' }
  | { kind: 'unpaired' }
  | { kind: 'failed'; reason: string }
  | {
      kind: 'ready';
      devices: Device[];
      pending: Pending[];
      unpaired: Unpaired[];
      wouldRefuse: WouldRefuse[];
      terminalApproval: boolean;
    };

const REFUSAL_LABEL = {
  host_not_allowed: 'Host not allowed',
  origin_not_allowed: 'Origin not allowed',
  http: 'Page or file',
  ws: 'WebSocket',
  preflight: 'CORS preflight',
} as const;

const KIND_LABEL: Record<Kind, string> = {
  agent: 'Agent reader',
  human: 'Phone or browser',
  relay: 'Push relay',
  daemon: 'Daemon',
};

async function call<T>(name: Parameters<typeof invokeOperation>[1], input: unknown = {}) {
  return invokeOperation<({ ok: true } & T) | Refused>(
    await connectionManager.getHub(),
    name,
    input
  );
}

async function loadView(): Promise<View> {
  const devices = await call<{ devices: Device[] }>('device.list');
  if (!devices.ok)
    return devices.reason.startsWith('not_paired')
      ? { kind: 'unpaired' }
      : { kind: 'failed', reason: devices.reason };
  const [pending, unpaired, wouldRefuse, terminal] = await Promise.all([
    call<{ pending: Pending[] }>('device.pair.pending', { forManagement: true }),
    call<{ connections: Unpaired[] }>('device.unpaired.list'),
    call<{ requests: WouldRefuse[] }>('device.would_refuse.list'),
    call<{ enabled: boolean }>('device.pair.terminal_approval.get'),
  ]);
  return {
    kind: 'ready',
    devices: devices.devices,
    pending: pending.ok ? pending.pending : [],
    unpaired: unpaired.ok ? unpaired.connections : [],
    wouldRefuse: wouldRefuse.ok ? wouldRefuse.requests : [],
    terminalApproval: terminal.ok && terminal.enabled,
  };
}

const deviceKind = (device: Device) =>
  device.id.startsWith('local-rpc:')
    ? 'Command-line tools on this computer'
    : device.id.startsWith('agent-read:')
      ? 'Read-only access for agents on this computer'
      : KIND_LABEL[device.kind];

const seen = (at: number | null) => (at ? formatRelativeTime(new Date(at)) : 'Never');
const revokeLabel = (device: Device) => (device.unconfirmed ? 'Remove' : 'Revoke');

export function DevicesSettings({ children }: { children?: ComponentChildren }) {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [confirming, setConfirming] = useState<Pick<Device, 'id' | 'unconfirmed'> | null>(null);
  const [code, setCode] = useState<Code | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newKind, setNewKind] = useState<Kind>('human');
  const [newName, setNewName] = useState('');
  const [confirmCodes, setConfirmCodes] = useState<Record<string, string>>({});
  const hosts = globalSettings.value?.allowedHosts ?? [];
  const [newHost, setNewHost] = useState('');
  const saveHosts = async (change: (current: string[]) => string[]) => {
    setError(null);
    const saved = await updateGlobalSettings({
      allowedHosts: change(globalSettings.value?.allowedHosts ?? []),
    }).catch(() => null);
    if (!saved?.success) setError('Could not save the allowed hosts.');
  };

  const reload = (background = false) =>
    loadView()
      .then((next) => {
        if (!background || next.kind !== 'failed') setView(next);
      })
      .catch((failure: unknown) => {
        if (!background) setView({ kind: 'failed', reason: String(failure) });
      });
  useEffect(() => {
    void reload();
  }, []);

  const waitingForPhone =
    view.kind === 'ready' && view.pending.some((item) => item.twoWay && !item.phoneConfirmed);
  useEffect(() => {
    if (!waitingForPhone) return;
    const timer = setInterval(() => void reload(true), 1000);
    return () => clearInterval(timer);
  }, [waitingForPhone]);

  const act = async (run: () => Promise<{ ok: boolean; reason?: string }>) => {
    setError(null);
    const result = await run().catch((failure: unknown) => ({
      ok: false,
      reason: String(failure),
    }));
    if (!result.ok) setError(result.reason ?? 'That did not work.');
    await reload();
  };
  const makeCode = async (kind: Kind, name: string) => {
    const made = await call<{ code: string; expiresAt: number }>('device.pair.create', {
      kind,
      name,
    });
    if (made.ok) setCode({ code: made.code, kind, expiresAt: made.expiresAt });
    return made;
  };
  const revoke = (device: Device) =>
    act(() =>
      call('device.revoke', {
        deviceId: device.id,
        ...(device.unconfirmed ? { unconfirmedOnly: true } : {}),
      })
    );
  const repair = (device: Device) =>
    act(async () => {
      const made = await makeCode(device.kind, device.name);
      return made.ok ? call('device.revoke', { deviceId: device.id }) : made;
    });

  const otherDevices = <Fragment key="other-devices">{children}</Fragment>;
  if (view.kind === 'loading')
    return (
      <>
        <SettingsSection title="Paired devices">
          <div class="px-1 text-xs text-fg-faint">Loading devices...</div>
        </SettingsSection>
        {otherDevices}
      </>
    );
  if (view.kind === 'unpaired')
    return (
      <>
        <SettingsSection title="Paired devices">
          <SettingsGroup>
            <div class="st-block text-sm text-fg-soft">
              <p>Pair this browser to manage devices.</p>
              <a class="font-medium text-accent hover:underline" href="/pair">
                Pair this browser
              </a>
            </div>
          </SettingsGroup>
        </SettingsSection>
        {otherDevices}
      </>
    );
  if (view.kind === 'failed')
    return (
      <>
        <SettingsSection title="Paired devices">
          <div class="px-1 text-xs text-danger">{view.reason}</div>
        </SettingsSection>
        {otherDevices}
      </>
    );

  const link = code ? `${location.origin}/pair#${code.code}` : '';
  const canEnableTerminal = view.devices.some(
    (device) => device.current && device.kind === 'human' && !device.id.startsWith('local-rpc:')
  );
  const canAllowCodes = canEnableTerminal || view.terminalApproval;
  return (
    <>
      {error && <div class="px-1 text-xs text-danger">{error}</div>}
      <PairPhoneFlow onPaired={() => void reload()} />
      {view.pending.length > 0 && (
        <SettingsSection
          title="Waiting for Allow"
          description={
            canAllowCodes
              ? 'Allow a typed code here. Approve a QR request on a paired phone.'
              : 'Approve pairing on a paired phone.'
          }
        >
          <SettingsGroup>
            {view.pending.map((item) => (
              <div key={item.id} class="st-trow flex-wrap items-start">
                <div class="st-trow-body">
                  <div class="st-trow-name truncate">
                    {item.requestedName ?? item.name ?? 'Unnamed device'}
                  </div>
                  <div class="st-trow-desc">
                    {item.ticket ? 'QR pairing request' : KIND_LABEL[item.kind]}
                  </div>
                </div>
                {canAllowCodes && (
                  <PairConfirmInput
                    pending={item}
                    name={item.requestedName ?? item.name ?? 'Unnamed device'}
                    value={confirmCodes[item.id] ?? ''}
                    onInput={(value) => setConfirmCodes({ ...confirmCodes, [item.id]: value })}
                  />
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Cancel ${item.requestedName ?? item.name ?? 'Unnamed device'}`}
                  onClick={() => act(() => call('device.pair.cancel', { id: item.id }))}
                >
                  Cancel
                </Button>
                {canAllowCodes && !item.ticket && (
                  <Button
                    size="sm"
                    aria-label={`Allow ${item.requestedName ?? item.name ?? 'Unnamed device'}`}
                    disabled={!pairApprovalReady(item, confirmCodes[item.id] ?? '')}
                    onClick={() =>
                      act(() =>
                        call('device.pair.approve', {
                          codeId: item.id,
                          ...(item.twoWay ? { confirmCode: confirmCodes[item.id] } : {}),
                        })
                      )
                    }
                  >
                    Allow
                  </Button>
                )}
              </div>
            ))}
          </SettingsGroup>
        </SettingsSection>
      )}
      <SettingsSection
        title="Paired devices"
        description="Paired phones, browsers, relays and daemons. Revoking closes a device's connections at once."
      >
        {code && (
          <SettingsGroup>
            <div class="st-block space-y-1 text-sm">
              <div class="font-mono text-lg tracking-widest text-fg">{code.code}</div>
              {code.kind === 'human' ? (
                <a class="block break-all text-xs text-accent hover:underline" href={link}>
                  {link}
                </a>
              ) : (
                <div class="text-xs text-fg-muted">
                  Enter this code on the {KIND_LABEL[code.kind].toLowerCase()}.
                </div>
              )}
              <div class="text-xs text-fg-faint">Single use, valid for 10 minutes.</div>
            </div>
          </SettingsGroup>
        )}
        <SettingsGroup>
          {view.devices.map((device) => (
            <div key={device.id} class="st-trow flex-wrap">
              <div class="st-trow-body">
                <div class="st-trow-name truncate">{device.name}</div>
                <div class="st-trow-desc">
                  {deviceKind(device)} ·{' '}
                  {device.unconfirmed
                    ? 'Waiting for first connection'
                    : `seen ${seen(device.lastSeenAt)}`}
                  {device.lastSeenHost && (
                    <>
                      {' '}
                      · <span>{device.lastSeenHost}</span>
                    </>
                  )}
                </div>
              </div>
              {device.current ? (
                <span class="text-xs text-fg-muted">This browser</span>
              ) : device.revokedAt ? (
                <span class="text-xs text-fg-faint">Revoked</span>
              ) : (
                <div class="flex gap-2">
                  {!device.unconfirmed && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Re-pair ${device.name}`}
                      onClick={() => repair(device)}
                    >
                      Re-pair
                    </Button>
                  )}
                  {confirming?.id === device.id && confirming.unconfirmed === device.unconfirmed ? (
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`Confirm ${revokeLabel(device).toLowerCase()} ${device.name}`}
                      onClick={() => {
                        setConfirming(null);
                        void revoke(device);
                      }}
                    >
                      Confirm
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`${revokeLabel(device)} ${device.name}`}
                      onClick={() => setConfirming(device)}
                    >
                      {revokeLabel(device)}
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
        </SettingsGroup>
      </SettingsSection>
      {otherDevices}
      <SettingsDisclosure title="Advanced">
        <div>
          {view.pending.length === 0 && (
            <p class="mb-9 px-0.5 text-xs text-fg-faint">No codes are waiting for Allow.</p>
          )}
          <SettingsSection
            title="Make a pairing code"
            description="For a relay, another daemon or an agent reader, or to name a device before it pairs."
          >
            <SettingsGroup>
              <div class="st-block">
                <form
                  class="flex flex-col gap-2 sm:flex-row sm:items-end"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void act(() => makeCode(newKind, newName.trim()));
                  }}
                >
                  <label class="block sm:w-44">
                    <span class="mb-1 block text-xs text-fg-muted">Kind</span>
                    <select
                      class={FORM_CONTROL_CLASS}
                      value={newKind}
                      onChange={(event) => setNewKind(event.currentTarget.value as Kind)}
                    >
                      {(Object.keys(KIND_LABEL) as Kind[]).map((kind) => (
                        <option key={kind} value={kind}>
                          {KIND_LABEL[kind]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label class="block flex-1">
                    <span class="mb-1 block text-xs text-fg-muted">Name</span>
                    <input
                      class={FORM_CONTROL_CLASS}
                      value={newName}
                      maxLength={80}
                      onInput={(event) => setNewName(event.currentTarget.value)}
                    />
                  </label>
                  <Button type="submit" disabled={!newName.trim()}>
                    Make pairing code
                  </Button>
                </form>
              </div>
            </SettingsGroup>
          </SettingsSection>
          <SettingsSection
            title="Terminal approval"
            description="The terminal on this computer can allow a new device after you type the 8-letter code shown on the phone."
          >
            <SettingsGroup>
              <SettingsRow
                label="Allow from the terminal"
                description={
                  view.terminalApproval || canEnableTerminal
                    ? 'Anyone on this computer can turn this off; only a paired phone or browser can turn it back on.'
                    : 'Turn this back on from a paired phone or browser.'
                }
              >
                <SettingsToggle
                  aria-label="Allow from the terminal"
                  checked={view.terminalApproval}
                  disabled={!view.terminalApproval && !canEnableTerminal}
                  onChange={(enabled) =>
                    act(() => call('device.pair.terminal_approval.set', { enabled }))
                  }
                />
              </SettingsRow>
            </SettingsGroup>
          </SettingsSection>
          <SettingsSection
            title="Unpaired connections seen"
            description="Clients that connected without a paired credential. Nothing is refused yet; pair them before pairing is required."
          >
            {view.unpaired.length === 0 ? (
              <div class="px-1 text-xs text-fg-faint">None seen.</div>
            ) : (
              <SettingsGroup>
                {view.unpaired.map((item) => (
                  <div
                    key={`${item.client}${item.origin}${item.host}${item.remoteAddress}${item.credentialRejected}`}
                    class="st-trow"
                  >
                    <div class="st-trow-body">
                      <div class="truncate text-sm text-fg-soft">
                        {item.origin ?? (item.client === 'browser' ? 'Browser' : 'Native client')}
                      </div>
                      <div class="text-xs text-fg-faint">
                        {[item.host, item.remoteAddress, `seen ${seen(item.lastSeenAt)}`]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                      <div class="text-xs text-fg-muted">
                        {item.credentialRejected ? 'Unknown credential' : 'No credential'} ·{' '}
                        {item.count} {item.count === 1 ? 'time' : 'times'}
                      </div>
                    </div>
                  </div>
                ))}
              </SettingsGroup>
            )}
          </SettingsSection>
          <SettingsSection
            title="Allowed hosts"
            description="Names this daemon answers to besides localhost, such as its Tailscale MagicDNS name. Requests to other hosts or from other sites are only logged until pairing is required."
          >
            <SettingsGroup>
              {hosts.map((host) => (
                <div key={host} class="st-trow">
                  <span class="min-w-0 flex-1 truncate font-mono text-sm text-fg-soft">{host}</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`Remove ${host}`}
                    onClick={() => saveHosts((current) => current.filter((item) => item !== host))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <form
                class="st-foot flex-nowrap"
                onSubmit={(event) => {
                  event.preventDefault();
                  const host = newHost.trim().toLowerCase();
                  setNewHost('');
                  if (host)
                    void saveHosts((current) =>
                      current.includes(host) ? current : [...current, host]
                    );
                }}
              >
                <label class="block flex-1">
                  <span class="sr-only">Allowed host</span>
                  <input
                    class={FORM_CONTROL_CLASS}
                    placeholder="mac.tailnet.ts.net"
                    value={newHost}
                    onInput={(event) => setNewHost(event.currentTarget.value)}
                  />
                </label>
                <Button type="submit" disabled={!newHost.trim()}>
                  Add host
                </Button>
              </form>
            </SettingsGroup>
          </SettingsSection>
          <SettingsSection
            title="Would be refused"
            description="Requests the Origin and Host checks will refuse once pairing is required. Add a host above if it is yours."
          >
            {view.wouldRefuse.length === 0 ? (
              <div class="px-1 text-xs text-fg-faint">None seen.</div>
            ) : (
              <SettingsGroup>
                {view.wouldRefuse.map((item) => (
                  <div key={`${item.reason}${item.kind}${item.host}${item.origin}`} class="st-trow">
                    <div class="st-trow-body">
                      <div class="truncate text-sm text-fg-soft">
                        {[item.host, item.origin].filter(Boolean).join(' · ')}
                      </div>
                      <div class="text-xs text-fg-muted">
                        {REFUSAL_LABEL[item.reason]} · {REFUSAL_LABEL[item.kind]} · {item.count}{' '}
                        {item.count === 1 ? 'time' : 'times'}
                      </div>
                    </div>
                  </div>
                ))}
              </SettingsGroup>
            )}
          </SettingsSection>
        </div>
      </SettingsDisclosure>
    </>
  );
}
