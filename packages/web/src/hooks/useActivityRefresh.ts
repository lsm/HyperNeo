import { useEffect } from 'preact/hooks';
import { activityStore, type ActivityMark, type ActivityMarkKind } from '../lib/activity-store.ts';

type ActivityRefresh<T> = {
  kind: ActivityMarkKind | 'neo.changed';
  match?: (mark: ActivityMark) => boolean;
  read: () => Promise<T>;
  apply: (value: T) => void;
  fallbackMs?: number;
};

export function useActivityRefresh<T>({
  kind,
  match,
  read,
  apply,
  fallbackMs,
}: ActivityRefresh<T>) {
  useEffect(() => {
    let active = true;
    let reading = false;
    let pending = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const refresh = async () => {
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      try {
        const value = await read();
        if (active && !pending) apply(value);
      } catch {
      } finally {
        reading = false;
        if (active && pending) {
          pending = false;
          void refresh();
        }
      }
    };
    const unsubscribe = activityStore.subscribe((notice) => {
      const changed =
        kind === 'neo.changed'
          ? notice.kind === 'neo.changed' || notice.kind === 'reconnect'
          : notice.kind === 'snapshot' ||
            (notice.kind === 'marks' &&
              notice.marks.some(
                (mark) => mark.kind === `${kind}.changed` && (match?.(mark) ?? true)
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
      clearInterval(timer);
      stopCapability();
      unsubscribe();
    };
  }, [kind, match, read, apply, fallbackMs]);
}
