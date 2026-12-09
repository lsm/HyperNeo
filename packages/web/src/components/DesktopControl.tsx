import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useActivityRefresh } from '../hooks/useActivityRefresh.ts';
import type { ActivityMark } from '../lib/activity-store.ts';
import { connectionManager } from '../lib/connection-manager.ts';
import { t } from '../lib/i18n/index.ts';
import { invokeOperation } from '../lib/operations.ts';

type DesktopState = 'off' | 'unavailable' | 'running' | 'stopped' | 'stop_unconfirmed';
type DesktopWorker = { worker: string; todo: string | null; state: DesktopState };

const TONE: Record<DesktopState, string> = {
  off: 'bg-fg-faint',
  unavailable: 'bg-warning',
  running: 'bg-success',
  stopped: 'bg-fg-faint',
  stop_unconfirmed: 'bg-danger',
};

const isWorkerChange = (mark: ActivityMark, worker: string | undefined) =>
  mark.kind === 'desktop.changed' && (!worker || mark.worker === worker);

export function DesktopControl({
  worker,
  class: className,
  onOpen,
}: {
  worker?: string;
  class?: string;
  onOpen?: (worker: string, todo: string | null) => void;
}) {
  const [workers, setWorkers] = useState<DesktopWorker[]>([]);
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [outcome, setOutcome] = useState<Record<string, 'failed' | 'unconfirmed' | undefined>>({});
  const live = useRef(true);
  const read = useCallback(() => {
    const hub = connectionManager.getHubIfConnected();
    if (!hub) return Promise.reject(new Error('not connected'));
    return invokeOperation<{ workers?: DesktopWorker[] }>(
      hub,
      'desktop.status',
      worker ? { worker } : {}
    );
  }, [worker]);
  const show = (result: { workers?: DesktopWorker[] } | null) => {
    if (live.current && Array.isArray(result?.workers))
      setWorkers(result.workers.filter((entry) => entry.state !== 'off'));
  };
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useActivityRefresh({
    kind: 'desktop',
    scope: worker,
    match: (mark) => isWorkerChange(mark, worker),
    read,
    apply: show,
    fallbackMs: workers.length > 0 ? 5000 : 30000,
  });
  const stop = async (id: string) => {
    setStopping((current) => ({ ...current, [id]: true }));
    setOutcome((current) => ({ ...current, [id]: undefined }));
    const hub = connectionManager.getHubIfConnected();
    const result = hub
      ? await invokeOperation<{ state?: string }>(hub, 'desktop.stop', { worker: id }).catch(
          () => null
        )
      : null;
    show(await read().catch(() => null));
    if (!live.current) return;
    setStopping((current) => ({ ...current, [id]: false }));
    const next = !result?.state
      ? 'failed'
      : result.state === 'stop_unconfirmed'
        ? 'unconfirmed'
        : undefined;
    setOutcome((current) => ({ ...current, [id]: next }));
  };
  if (workers.length === 0) return null;
  return (
    <section
      aria-label={t('desktop.title')}
      class={`flex flex-col gap-2 text-sm ${className ?? ''}`}
    >
      {!worker && <h3 class="text-sm font-medium text-fg-muted">{t('desktop.title')}</h3>}
      {workers.map((entry) => {
        const unconfirmed =
          entry.state === 'stop_unconfirmed' ||
          (outcome[entry.worker] === 'unconfirmed' && entry.state !== 'stopped');
        return (
          <div
            key={entry.worker}
            class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-surface px-3 py-2"
          >
            <span aria-hidden="true" class={`h-2.5 w-2.5 rounded-full ${TONE[entry.state]}`} />
            <span class="min-w-0 flex-1">
              <span class="block">{t(`desktop.state.${entry.state}`)}</span>
              {entry.todo && onOpen ? (
                <button
                  type="button"
                  onClick={() => onOpen(entry.worker, entry.todo)}
                  class="block max-w-full truncate text-left text-xs text-fg-muted underline-offset-2 hover:text-fg hover:underline"
                >
                  {entry.todo}
                </button>
              ) : (
                entry.todo && <span class="block truncate text-xs text-fg-muted">{entry.todo}</span>
              )}
            </span>
            {entry.state !== 'stopped' && (
              <button
                type="button"
                disabled={stopping[entry.worker]}
                onClick={() => void stop(entry.worker)}
                class="min-h-11 rounded-full border border-danger/30 bg-danger/10 px-4 text-danger transition-colors hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {stopping[entry.worker]
                  ? t('desktop.stopping')
                  : unconfirmed
                    ? t('desktop.retry')
                    : t('desktop.stop')}
              </button>
            )}
            {outcome[entry.worker] === 'failed' && entry.state !== 'stopped' && (
              <p role="alert" class="w-full text-xs text-danger">
                {t('desktop.stopFailed')}
              </p>
            )}
            {unconfirmed && entry.state !== 'stop_unconfirmed' && (
              <p role="alert" class="w-full text-xs text-danger">
                {t('desktop.state.stop_unconfirmed')}
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}
