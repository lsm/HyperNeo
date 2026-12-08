import { useCallback, useEffect, useRef } from 'preact/hooks';
import { activityStore, type ActivityMark, type ActivityMarkKind } from '../lib/activity-store.ts';

type ActivityRefresh<T> = {
  kind: ActivityMarkKind | 'neo.changed';
  match?: (mark: ActivityMark) => boolean;
  read: () => Promise<T>;
  apply: (value: T) => void;
  onError?: (cause: unknown) => void;
  fallbackMs?: number;
  scope?: string;
};

export function useActivityRefresh<T>(options: ActivityRefresh<T>) {
  const { kind, fallbackMs, scope } = options;
  const latest = useRef(options);
  const refreshRef = useRef<() => Promise<void>>();
  latest.current = options;

  useEffect(() => {
    let active = true;
    let reading = false;
    let pending = false;
    let failed = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const isCurrent = () =>
      active && latest.current.kind === kind && latest.current.scope === scope;
    const refresh = async () => {
      if (!isCurrent()) return;
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      try {
        const value = await latest.current.read();
        failed = false;
        if (isCurrent() && !pending) latest.current.apply(value);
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
    const stopCapability = activityStore.markKinds.subscribe((kinds) => {
      if (fallbackMs !== undefined && (kind === 'neo.changed' || !kinds.includes(kind))) {
        timer ??= setInterval(() => {
          if (!reading) void refresh();
        }, fallbackMs);
      } else {
        clearInterval(timer);
        timer = undefined;
      }
    });
    void refresh();
    return () => {
      active = false;
      refreshRef.current = undefined;
      clearInterval(timer);
      stopCapability();
      unsubscribe();
    };
  }, [kind, fallbackMs, scope]);

  return useCallback(() => void refreshRef.current?.(), []);
}
