import { describe, expect, it, mock } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import type { ProviderEnvVars } from '../../../../src/lib/provider-service';
import {
  isProviderNotRegisteredMessage,
  makeSessionProviderEnvStages,
  runSessionProviderEnvPipeline,
} from '../../../../src/lib/providers/session-provider-env-pipeline';

const INPUT = {
  providerId: 'p',
  modelId: 'm',
  sessionId: 's',
  sessionConfig: { sessionId: 's' },
  provider: null,
};

const provider = { id: 'p' } as unknown as Provider;

function setup(overrides: {
  getProvider?: () => Provider | undefined;
  buildEnvVars?: () => ProviderEnvVars;
}) {
  const deps = {
    getProvider: mock(overrides.getProvider ?? (() => provider)),
    ensureBridgeBestEffort: mock(async () => {}),
    retryBridgeStart: mock(async (_provider: Provider) => {}),
    buildEnvVars: mock(overrides.buildEnvVars ?? (() => ({ ANTHROPIC_BASE_URL: 'url' }))),
  };
  return {
    deps,
    run: () => runSessionProviderEnvPipeline(makeSessionProviderEnvStages(deps), INPUT),
  };
}

describe('session provider env resolution', () => {
  it('rejects an unregistered provider with the message other code matches on', async () => {
    const { deps, run } = setup({ getProvider: () => undefined });
    const message =
      "Provider 'p' is not registered; cannot prepare environment for session 's' (model 'm')";

    await expect(run()).rejects.toThrow(new Error(message));
    expect(isProviderNotRegisteredMessage(message)).toBe(true);
    expect(deps.ensureBridgeBestEffort).not.toHaveBeenCalled();
  });

  it('skips bridge recovery when the first build succeeds', async () => {
    const { deps, run } = setup({});

    expect(await run()).toEqual({ ANTHROPIC_BASE_URL: 'url' });
    expect(deps.retryBridgeStart).not.toHaveBeenCalled();
    expect(deps.buildEnvVars).toHaveBeenCalledTimes(1);
  });

  it('retries with the resolved provider when it left the registry meanwhile', async () => {
    let lookups = 0;
    let builds = 0;
    const { deps, run } = setup({
      getProvider: () => (lookups++ === 0 ? provider : undefined),
      buildEnvVars: () => {
        if (builds++ === 0) throw new Error('bridge not started');
        return { ANTHROPIC_BASE_URL: 'recovered' };
      },
    });

    expect(await run()).toEqual({ ANTHROPIC_BASE_URL: 'recovered' });
    expect(deps.retryBridgeStart.mock.calls[0][0]).toBe(provider);
  });

  it('rejects when a build returns no env vars', async () => {
    const { run } = setup({ buildEnvVars: () => undefined as unknown as ProviderEnvVars });

    await expect(run()).rejects.toThrow(
      new Error("Provider 'p' environment resolution ended without env vars (session 's')")
    );
  });
});
