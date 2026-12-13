import { readConfigFamily } from '../config-file.ts';
import { createClaudeDesktopModsControl } from './claude-desktop-mods-control.ts';
import { createClaudeDesktopModsRuntime } from './claude-desktop-mods-runtime.ts';

type Deps = Omit<Parameters<typeof createClaudeDesktopModsRuntime>[0], 'onExchange'> & {
  hasSession(sessionId: string): boolean;
};

export function createClaudeDesktopModsDriver(deps: Deps) {
  if (!readConfigFamily('flags', deps.env).claudeDesktopMods) return undefined;
  let runtime: Awaited<ReturnType<typeof createClaudeDesktopModsRuntime>>;
  const ready: Promise<ReturnType<typeof createClaudeDesktopModsControl> | undefined> =
    createClaudeDesktopModsRuntime({
      ...deps,
      onExchange: async (sessionId) => (await ready)?.report(sessionId),
    })
      .then((instance) => {
        runtime = instance;
        return instance
          ? createClaudeDesktopModsControl({ ...deps, runtime: instance })
          : undefined;
      })
      .catch((error: unknown) => {
        deps.onError(error);
        return undefined;
      });
  return {
    ready,
    subscribe(listener: () => void) {
      let stop = () => {};
      let stopped = false;
      void ready.then(() => {
        if (!stopped && runtime) stop = runtime.subscribe(listener);
      });
      return () => {
        stopped = true;
        stop();
      };
    },
    async close() {
      await ready;
      await runtime?.close();
    },
  };
}
