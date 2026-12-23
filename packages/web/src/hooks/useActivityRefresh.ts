import { useCallback, useEffect, useRef } from 'preact/hooks';
import { activityStore, type ActivityMark, type ActivityMarkKind } from '../lib/activity-store.ts';

type ActivityRefresh<T> = {
  kind: ActivityMarkKind | 'neo.changed';
  match?: (mark: ActivityMark) => boolean;
  apply: (value: T) => void;
  onError?: (cause: unknown) => void;
  fallbackMs?: number;
  scope?: string;
} & ({ read: () => Promise<T> } | { run: (publish: (value: T) => void) => Promise<void> });

export function useActivityRefresh<T>(options: ActivityRefresh<T>) {
  const { kind, fallbackMs, scope } = options;
  const latest = useRef(options);
  const refreshRef = useRef<(() => Promise<void>) | undefined>(undefined);
  latest.current = options;
  const tick = useRef(() => {});

  useEffect(() => {
    let active = true;
    let reading = false;
    let pending = false;
    let failed = false;
    const isCurrent = () =>
      active && latest.current.kind === kind && latest.current.scope === scope;
    const publish = (value: T) => {
      if (isCurrent() && !pending) latest.current.apply(value);
    };
    const refresh = async () => {
      if (!isCurrent()) return;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      try {
        const current = latest.current;
        if ('run' in current) await current.run(publish);
        else publish(await current.read());
        failed = false;
      } catch (cause) {
        failed = true;
        if (isCurrent() && !pending) latest.current.onError?.(cause);
      } finally {
        reading = false;
        if (isCurrent() && pending) {
          pending = false;
          void refresh();
        }
      }
    };
    refreshRef.current = refresh;
    const unsubscribe = activityStore.subscribe((notice) => {
      if (notice.kind === 'reconnect') {
        if (kind === 'neo.changed' || failed || reading) void refresh();
        return;
      }
      const changed =
        kind === 'neo.changed'
          ? notice.kind === 'neo.changed'
          : notice.kind === 'snapshot' ||
            (notice.kind === 'marks' &&
              notice.marks.some(
                (mark) => mark.kind === `${kind}.changed` && (latest.current.match?.(mark) ?? true)
              ));
      if (changed) void refresh();
    });
    tick.current = () => {
      if (!reading) void refresh();
    };
    void refresh();
    return () => {
      active = false;
      refreshRef.current = undefined;
      unsubscribe();
    };
  }, [kind, scope]);

  useEffect(() => {
    if (fallbackMs === undefined) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopCapability = activityStore.markKinds.subscribe((kinds) => {
      if (kind === 'neo.changed' || !kinds.includes(kind)) {
        timer ??= setInterval(() => tick.current(), fallbackMs);
      } else {
        clearInterval(timer);
        timer = undefined;
      }
    });
    return () => {
      clearInterval(timer);
      stopCapability();
    };
  }, [kind, fallbackMs]);

  return useCallback(() => void refreshRef.current?.(), []);
}
