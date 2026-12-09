import type { RemoteControlState } from '@hyperneo/shared/types/remote-control';
import type { WorkRef } from '../drivers/types.ts';

const retryDelay = (attempt: number) => [60_000, 120_000, 300_000][attempt] ?? 600_000;

export class SessionLinkRetry {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(
    private readonly isLinked: (ref: WorkRef) => Promise<boolean>,
    private readonly ensure: (ref: WorkRef) => Promise<RemoteControlState | undefined>,
    private readonly warn: (error: unknown) => void,
    private readonly delay = retryDelay
  ) {}

  observe(ref: WorkRef, state: RemoteControlState) {
    if (this.disposed) return;
    const key = JSON.stringify([ref.adapter, ref.id, ref.daemon]);
    const pending = this.pending.get(key);
    if (state === 'connecting') {
      if (!pending) this.schedule(ref, key, 0);
    } else {
      clearTimeout(pending);
      this.pending.delete(key);
    }
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  private schedule(ref: WorkRef, key: string, attempt: number) {
    const timer = setTimeout(() => void run(), this.delay(attempt));
    this.pending.set(key, timer);
    timer.unref();
    const run = async () => {
      let retry = true;
      try {
        const linked = await this.isLinked(ref);
        if (this.pending.get(key) !== timer) return;
        if (linked) {
          const state = await this.ensure(ref);
          retry = state === 'connecting' || state === undefined;
        } else retry = false;
      } catch (error) {
        this.warn(error);
      }
      if (this.pending.get(key) !== timer) return;
      if (retry) this.schedule(ref, key, attempt + 1);
      else this.pending.delete(key);
    };
  }
}
