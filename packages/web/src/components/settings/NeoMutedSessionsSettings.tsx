import { useEffect, useState } from 'preact/hooks';
import { connectionManager } from '../../lib/connection-manager';
import { invokeOperation } from '../../lib/operations.ts';
import { globalSettings, sessions } from '../../lib/state.ts';
import { Button } from '../ui/Button';
import { SettingsSection } from './SettingsSection.tsx';

function sessionName(key: string): string | null {
  const [adapter, daemon, ...id] = key.split(':');
  if (adapter !== 'hyperneo' || daemon) return null;
  return sessions.value.find((session) => session.id === id.join(':'))?.title || null;
}

export function NeoMutedSessionsSettings() {
  const savedMuted = globalSettings.value?.neo?.mutedSessions;
  const [muted, setMuted] = useState<string[]>(savedMuted ?? []);
  const [pending, setPending] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => setMuted(savedMuted ?? []), [savedMuted]);

  async function unmute(key: string) {
    setPending(key);
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([k]) => k !== key)));
    try {
      const hub = connectionManager.getHubIfConnected();
      if (!hub) throw new Error('Reconnect before unmuting a session.');
      const result = await invokeOperation<
        { ok: true; mutedSessions: string[] } | { ok: false; reason: string }
      >(hub, 'neo.session.mute', { key, muted: false });
      if (!result.ok) throw new Error(result.reason);
      setMuted(result.mutedSessions);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Could not unmute this session.';
      setErrors((current) => ({ ...current, [key]: message }));
    } finally {
      setPending(null);
    }
  }

  return (
    <div role="region" aria-label="Neo muted sessions">
      <SettingsSection
        title="Muted sessions"
        description="Neo sends no needs-you or failed notices about these sessions. Unmute one to get its notices again."
      >
        <ul class="st-group">
          {muted.length ? (
            muted.map((key) => {
              const name = sessionName(key);
              return (
                <li key={key} class="st-trow items-start">
                  <span class="min-w-0 flex-1">
                    {name ? (
                      <span class="block break-words text-[13px] text-fg-soft">{name}</span>
                    ) : null}
                    <span class="block break-all font-mono text-xs text-fg-faint">{key}</span>
                    {errors[key] ? (
                      <span class="mt-1 block text-xs text-danger">{errors[key]}</span>
                    ) : null}
                  </span>
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={pending !== null}
                    aria-label={`Unmute ${name ?? key}`}
                    onClick={() => unmute(key)}
                  >
                    {pending === key ? 'Unmuting…' : 'Unmute'}
                  </Button>
                </li>
              );
            })
          ) : (
            <li class="st-block text-xs text-fg-faint">No muted sessions.</li>
          )}
        </ul>
      </SettingsSection>
    </div>
  );
}
