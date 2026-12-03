import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { globalSettingsWrites } from '../../../../src/storage/repositories/global-settings-writes.ts';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { MessageHub, ModelInfo, Session } from '@hyperneo/shared';
import { getSessionContextModelInfo, setModelsCache } from '../../../../src/lib/model-service.ts';
import {
  effectiveNeoPreference,
  neoCompactPercentFor,
  planNeoAlignment,
  planPreferredReturn,
  requireNeoPreferenceModel,
} from '../../../../src/lib/neo/model-preference.ts';
import { frontSessionId } from '../../../../src/lib/neo/front-mode.ts';
import { createNeoOperations } from '../../helpers/neo-service.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import {
  InternalEventBus,
  type DaemonInternalEventMap,
} from '../../../../src/lib/internal-event-bus.ts';
import { contextBudgetThreshold } from '../../../../src/lib/agent/context-budget-decision.ts';
import { buildProviderSettings } from '../../../../src/lib/agent/query-options-builder.ts';
import { autoCompactReserveTokens } from '../../../../src/lib/agent/context-tracker.ts';
import { createTestDb, createTestSession } from '../../../helpers/database.ts';

const user: OperationCaller = { source: 'rpc', principal: 'local' };
const flash = {
  id: 'deepseek-v4-flash',
  provider: 'deepseek',
  thinkingModes: 'on',
  available: true,
  contextWindow: 1_000_000,
  autoCompactPercent: 80,
} as ModelInfo;
const opus = {
  id: 'claude-opus',
  provider: 'anthropic',
  thinkingModes: 'granular',
  effortLevels: ['low', 'medium', 'high'],
  available: true,
} as ModelInfo;

describe('requireNeoPreferenceModel', () => {
  test('refuses a model the catalog does not offer and keeps the chosen thinking', () => {
    expect(
      requireNeoPreferenceModel(
        { model: 'gone', provider: 'deepseek', thinkingLevel: 'off' },
        { models: [flash] }
      )
    ).toMatchObject({ reason: { ok: false, reason: expect.stringContaining('invalid_model') } });
    expect(
      requireNeoPreferenceModel(
        { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'think16k' },
        { models: [flash] }
      )
    ).toEqual({
      value: { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'think16k' },
    });
  });

  test('accepts the same model under its 1M id but not a different model sharing its prefix', () => {
    const flashGlm = { id: 'glm-5.3-flash', alias: 'glm-5.3-flash', provider: 'glm' } as ModelInfo;
    expect(
      requireNeoPreferenceModel(
        { model: 'glm-5.3[1m]', provider: 'glm', thinkingLevel: 'off' },
        { models: [flashGlm, { ...flashGlm, id: 'glm-5.3', alias: 'glm-5.3' }] }
      )
    ).toEqual({ value: { model: 'glm-5.3[1m]', provider: 'glm', thinkingLevel: 'off' } });
    expect(
      requireNeoPreferenceModel(
        { model: 'glm-5.3[1m]', provider: 'glm', thinkingLevel: 'off' },
        { models: [flashGlm] }
      )
    ).toMatchObject({ reason: { ok: false, reason: expect.stringContaining('invalid_model') } });
  });

  test('saves the exact model id when given the alias of a listed model', () => {
    const opusAlias = { ...opus, id: 'claude-opus-5-5', alias: 'opus' } as ModelInfo;
    expect(
      requireNeoPreferenceModel(
        { model: 'opus', provider: 'anthropic', thinkingLevel: 'off' },
        { models: [opusAlias] }
      )
    ).toEqual({
      value: { model: 'claude-opus-5-5', provider: 'anthropic', thinkingLevel: 'off' },
    });
  });
});

describe('effectiveNeoPreference', () => {
  const saved = { model: 'm', provider: 'p', thinkingLevel: 'think8k' as const };

  test('uses the saved preference, else root Neo, else nothing', () => {
    expect(effectiveNeoPreference(saved, { model: 'r', provider: 'q' })).toEqual({
      ...saved,
      saved: true,
    });
    expect(effectiveNeoPreference(undefined, { model: 'r', provider: 'q' })).toEqual({
      model: 'r',
      provider: 'q',
      thinkingLevel: 'off',
      saved: false,
    });
    expect(
      effectiveNeoPreference(undefined, { model: 'r', provider: 'q' }, 'think8k')
    ).toMatchObject({
      thinkingLevel: 'think8k',
      saved: false,
    });
    expect(
      effectiveNeoPreference(
        undefined,
        { model: 'r', provider: 'q', thinkingLevel: 'off' },
        'think8k'
      )
    ).toMatchObject({ thinkingLevel: 'off' });
    expect(effectiveNeoPreference(undefined, null)).toBe(null);
  });

  test('normalizes a legacy saved thinking level', () => {
    expect(
      effectiveNeoPreference({ ...saved, thinkingLevel: 'auto' as never }, null)
    ).toMatchObject({ thinkingLevel: 'off', saved: true });
  });
});

describe('planNeoAlignment', () => {
  const preference = { model: 'm', provider: 'p', thinkingLevel: 'off' as const };

  test.each<[string, Parameters<typeof planNeoAlignment>[0], ReturnType<typeof planNeoAlignment>]>([
    ['a session already in sync', { model: 'm', provider: 'p', thinkingLevel: 'off' }, null],
    [
      'another model',
      { model: 'x', provider: 'p', thinkingLevel: 'off' },
      { model: true, thinking: false },
    ],
    [
      'another thinking level',
      { model: 'm', provider: 'p', thinkingLevel: 'think8k' },
      { model: false, thinking: true },
    ],
  ])('plans %s', (_case, config, plan) => {
    expect(planNeoAlignment(config, preference)).toEqual(plan);
  });
});

describe('planPreferredReturn', () => {
  const preference = { model: 'flash', provider: 'deepseek', thinkingLevel: 'off' as const };
  const onFallback = { model: 'opus', provider: 'anthropic', thinkingLevel: 'off' };
  const limited = (until: number) => ({
    'deepseek/flash': { until, fallback: 'anthropic/opus' },
  });

  test('returns once the limit passed while the session is still on the fallback it chose', () => {
    expect(planPreferredReturn(onFallback, preference, limited(100), 100)).toBe('return');
  });

  test('follows the chain when the first fallback was limited too', () => {
    const chain = {
      'deepseek/flash': { until: 100, fallback: 'anthropic/opus' },
      'anthropic/opus': { until: 500, fallback: 'glm/glm-5' },
    };
    expect(planPreferredReturn({ model: 'glm-5', provider: 'glm' }, preference, chain, 100)).toBe(
      'return'
    );
  });

  test('waits while the limit lasts and leaves a session without a record alone', () => {
    expect(planPreferredReturn(onFallback, preference, limited(101), 100)).toBeNull();
    expect(planPreferredReturn(onFallback, preference, {}, 100)).toBeNull();
  });

  test('forgets the record once back, after a human picked another model, or with a queued pick', () => {
    expect(planPreferredReturn({ ...preference }, preference, limited(1), 100)).toBe('forget');
    expect(
      planPreferredReturn({ model: 'glm-5', provider: 'glm' }, preference, limited(1), 100)
    ).toBe('forget');
    expect(planPreferredReturn(onFallback, preference, limited(1), 100, true)).toBe('forget');
  });
});

describe('neoCompactPercentFor', () => {
  const preferences = {
    model: 'flash',
    provider: 'deepseek',
    thinkingLevel: 'off' as const,
    fallbacks: [
      {
        model: 'opus',
        provider: 'anthropic',
        thinkingLevel: 'off' as const,
        autoCompactPercent: 35,
      },
    ],
  };

  test('gives the running model its own entry', () => {
    expect(neoCompactPercentFor(preferences, { model: 'opus', provider: 'anthropic' })).toBe(35);
    expect(neoCompactPercentFor(preferences, { model: 'flash', provider: 'deepseek' })).toBe(
      undefined
    );
  });

  test('gives a model without an entry the model default, never another model entry', () => {
    expect(neoCompactPercentFor(preferences, { model: 'unlisted', provider: 'glm' })).toBe(
      undefined
    );
    expect(
      neoCompactPercentFor(
        { ...preferences, autoCompactPercent: 70 },
        { model: 'unlisted', provider: 'glm' }
      )
    ).toBe(undefined);
  });
});

describe('neo.preferences.set', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let service: ReturnType<typeof createNeoService>;
  let switched: unknown[];
  let updated: unknown[];
  let restarted: unknown[];
  let created: unknown[];
  let recovering: boolean;
  let busy: boolean;
  let events: InternalEventBus<DaemonInternalEventMap>;
  let switchFailure: 'refused' | 'throws' | 'pending' | undefined;
  let limits: Record<string, number>;
  let forgotten: unknown[];
  let beforeControl: (() => Promise<void>) | undefined;
  let pendingFor: { sessionId: string; percent: number | null } | undefined;

  beforeEach(async () => {
    db = await createTestDb();
    const root = createTestSession('neo:root');
    await db.createSession({
      ...root,
      config: { ...root.config, model: 'claude-opus', provider: 'anthropic' },
    });
    setModelsCache(new Map([['global', [flash, opus]]]));
    switched = [];
    updated = [];
    restarted = [];
    created = [];
    recovering = false;
    busy = false;
    switchFailure = undefined;
    pendingFor = undefined;
    limits = {};
    forgotten = [];
    beforeControl = undefined;
    const sessions = {
      getSessionForControl: async (sessionId: string) => {
        await beforeControl?.();
        return {
          isLimitRecoveryPending: () => false,
          restartQuery: async () => {
            restarted.push(db.getSession(sessionId)?.config);
          },
          getProcessingState: () => ({ status: busy ? 'processing' : 'idle' }),
          getRateLimitWatchdogState: () => ({
            lastUserMessage: recovering ? { uuid: 'limited-turn' } : null,
            modelLimits: limits,
          }),
          forgetModelLimits: async () => {
            forgotten.push([sessionId]);
          },
          updateMetadata: (updates: Partial<Session>) => {
            return db.updateSession(sessionId, updates);
          },
          requestModelSwitch: async (
            model: string,
            provider: string,
            stillWanted?: () => boolean,
            thinkingLevel?: string
          ) => {
            if (stillWanted && !stillWanted())
              return {
                success: false,
                model: db.getSession(sessionId)?.config.model,
                error: 'superseded',
              };
            switched.push([sessionId, model, provider]);
            if (switchFailure === 'pending')
              return { success: true, model, pending: { model, provider, requestedAt: 1 } };
            if (switchFailure === 'throws') throw new Error('Synthetic unavailable primary');
            if (switchFailure === 'refused')
              return {
                success: false,
                model: db.getSession(sessionId)?.config.model,
                error: 'Synthetic unavailable primary',
              };
            if (busy) {
              const pending = { model, provider, requestedAt: 1, thinkingLevel };
              const metadata = {
                ...db.getSession(sessionId)!.metadata,
                pendingModelSwitch: pending,
              };
              await db.updateSession(sessionId, { metadata } as Partial<Session>);
              await events.publish('session.updated', {
                sessionId,
                source: 'model-switch-pending',
                session: { metadata: { pendingModelSwitch: pending } },
              });
              return { success: true, model, pending };
            }
            await db.updateSession(sessionId, {
              config: {
                ...db.getSession(sessionId)!.config,
                model,
                provider: provider as Session['config']['provider'],
                ...(thinkingLevel === undefined
                  ? {}
                  : { thinkingLevel: thinkingLevel as Session['config']['thinkingLevel'] }),
              },
            });
            return { success: true, model };
          },
          getSessionData: () => db.getSession(sessionId),
        };
      },
      updateSession: async (sessionId: string, updates: Partial<Session>) => {
        updated.push([sessionId, updates]);
        if (busy && updates.config && 'autoCompactPercent' in updates.config) {
          const { autoCompactPercent, ...rest } = updates.config;
          pendingFor = { sessionId, percent: autoCompactPercent ?? null };
          await db.updateSession(sessionId, {
            config: rest,
            metadata: {
              ...db.getSession(sessionId)!.metadata,
              pendingAutoCompactPercent: autoCompactPercent ?? null,
            },
          });
          return;
        }
        await db.updateSession(sessionId, updates);
      },
      createSession: async (params: unknown) => {
        created.push(params);
      },
    };
    events = new InternalEventBus<DaemonInternalEventMap>();
    service = createNeoService(
      db,
      sessions as unknown as SessionManager,
      { event: mock(() => {}) } as unknown as MessageHub,
      events
    );
    service.repo.reserveBinding({ sessionId: 'neo:root', kind: 'neo', projectId: null });
    events.subscribe(
      'session.updated',
      ({ sessionId, processingState }) => {
        if (processingState?.status !== 'idle' || pendingFor?.sessionId !== sessionId) return;
        const session = db.getSession(sessionId);
        if (!session) return;
        const { sessionId: _id, percent } = pendingFor;
        pendingFor = undefined;
        db.updateSession(sessionId, {
          config: { ...session.config, autoCompactPercent: percent ?? undefined },
          metadata: { ...session.metadata, pendingAutoCompactPercent: undefined },
        });
      },
      { subscriberName: 'test-idle-percent-flush' }
    );
  });
  afterEach(() => {
    service.dispose();
    db.close();
    setModelsCache(new Map());
  });

  function invoke(name: string, input: unknown, caller = user) {
    return invokeOperation(
      createOperationRegistry(createNeoOperations(service)),
      name,
      input,
      caller
    );
  }

  test('front model has a validated targeted write without changing coordinator settings', async () => {
    const coordinator = { model: opus.id, provider: opus.provider, thinkingLevel: 'off' };
    await invoke('neo.preferences.set', coordinator);
    const stale = db.getGlobalSettings().neo;
    const front = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    expect(await invoke('neo.front.model.set', front)).toMatchObject({
      kind: 'completed',
      value: { ok: true, preferences: front },
    });
    expect(db.getGlobalSettings().neo).toMatchObject({
      preferences: coordinator,
      front: { model: front },
    });
    expect(db.getGlobalSettings().neo?.front?.enabled).not.toBe(true);
    expect(switched).toEqual([]);
    await gatewayFor(db.getDatabase()).call(globalSettingsWrites, 'apply', {
      neo: { ...stale, front: { enabled: true } },
    });
    expect(db.getGlobalSettings().neo?.front).toEqual({ model: front });
  });

  test.each([
    { model: 'missing', provider: 'deepseek', thinkingLevel: 'off' },
    { model: flash.id, provider: 'anthropic', thinkingLevel: 'off' },
  ])('refuses an unavailable front provider/model pair %j', async (input) => {
    expect(await invoke('neo.front.model.set', input)).toMatchObject({
      value: { ok: false, reason: expect.stringContaining('invalid_model') },
    });
    expect(db.getGlobalSettings().neo?.front?.model).toBeUndefined();
  });

  test('front selection normalizes catalog aliases and refuses disabled entries', async () => {
    setModelsCache(
      new Map([
        [
          'global',
          [
            { ...flash, id: 'front-exact', alias: 'front-alias' },
            { ...opus, available: false },
          ],
        ],
      ])
    );
    expect(
      await invoke('neo.front.model.set', {
        model: 'front-alias',
        provider: flash.provider,
        thinkingLevel: 'off',
      })
    ).toMatchObject({ value: { ok: true, preferences: { model: 'front-exact' } } });
    expect(
      await invoke('neo.front.model.set', {
        model: opus.id,
        provider: opus.provider,
        thinkingLevel: 'off',
      })
    ).toMatchObject({ value: { ok: false } });
    expect(db.getGlobalSettings().neo?.front?.model?.model).toBe('front-exact');
  });

  test('front selection saves its own fallback list in order', async () => {
    const fallback = { model: opus.id, provider: opus.provider, thinkingLevel: 'off' as const };
    const input = {
      model: flash.id,
      provider: flash.provider,
      thinkingLevel: 'off' as const,
      fallbacks: [fallback],
    };
    expect(await invoke('neo.front.model.set', input)).toMatchObject({
      value: { ok: true, preferences: { model: flash.id, fallbacks: [fallback] } },
    });
    expect(db.getGlobalSettings().neo?.front?.model?.fallbacks).toEqual([fallback]);
  });

  test('a front save without fallbacks keeps the saved list, and [] clears it', async () => {
    const fallback = { model: opus.id, provider: opus.provider, thinkingLevel: 'off' as const };
    const base = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    await invoke('neo.front.model.set', { ...base, fallbacks: [fallback] });
    await invoke('neo.front.model.set', { ...base, autoCompactPercent: 70 });
    expect(db.getGlobalSettings().neo?.front?.model?.fallbacks).toEqual([fallback]);
    await invoke('neo.front.model.set', { ...base, fallbacks: [] });
    expect(db.getGlobalSettings().neo?.front?.model?.fallbacks).toEqual([]);
  });

  test('front model selection requires the human even for the root Neo', async () => {
    const input = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' };
    expect(
      await invoke('neo.front.model.set', input, {
        source: 'mcp',
        role: 'neo',
        sessionId: 'neo:root',
      })
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
    expect(db.getGlobalSettings().neo?.front?.model).toBeUndefined();
  });

  test('front model input rejects unrelated settings', async () => {
    const input = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' };
    for (const extra of [
      { enabled: true },
      { fallbacks: [{ ...input, enabled: true }] },
      { fallbacks: [{ ...input, autoCompactPercent: 60 }] },
    ]) {
      expect(await invoke('neo.front.model.set', { ...input, ...extra })).toMatchObject({
        kind: 'failed',
        code: 'invalid_input',
      });
    }
  });

  test('front model keeps its own auto-compact percentage', async () => {
    const input = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    expect(await invoke('neo.front.model.set', { ...input, autoCompactPercent: 65 })).toMatchObject(
      { value: { ok: true, preferences: { ...input, autoCompactPercent: 65 } } }
    );
    expect(db.getGlobalSettings().neo?.front?.model?.autoCompactPercent).toBe(65);
    expect(db.getGlobalSettings().neo?.preferences).toBeUndefined();
  });

  test.each([
    [1, 10],
    [70, 70],
    ['70', 70],
    [101, 100],
  ])('clamps percentage %j to %s and exposes it in settings/snapshot', async (input, expected) => {
    const preference = {
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'off',
      autoCompactPercent: input,
    };
    expect(await invoke('neo.preferences.set', preference)).toMatchObject({
      value: { ok: true, preferences: { autoCompactPercent: expected } },
    });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({ autoCompactPercent: expected });
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { preferences: { autoCompactPercent: expected, saved: true } },
    });
  });

  test.each([70.5, 'seventy', null, true, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid percentage %s without saving',
    async (autoCompactPercent) => {
      const result = await invoke('neo.preferences.set', {
        model: 'claude-opus',
        provider: 'anthropic',
        thinkingLevel: 'off',
        autoCompactPercent,
      });
      expect(result).toMatchObject({ kind: 'failed', code: 'invalid_input' });
      expect(db.getGlobalSettings().neo?.preferences).toBeUndefined();
    }
  );

  test('writes the ordinary session setting only for Neo without a special restart', async () => {
    const base = {
      model: 'deepseek-v4-flash',
      provider: 'deepseek' as const,
      thinkingLevel: 'off' as const,
    };
    for (const id of ['neo:root', 'ordinary', 'worker']) {
      if (id !== 'neo:root') await db.createSession(createTestSession(id));
      await db.updateSession(id, { config: { ...(await db.getSession(id)!.config), ...base } });
    }
    service.repo.reserveBinding({ sessionId: 'worker', kind: 'worker', projectId: null });
    const percentage = async (id: string) =>
      (await getSessionContextModelInfo(db.getSession(id)!))?.autoCompactPercent;
    busy = true;
    await invoke('neo.preferences.set', { ...base, autoCompactPercent: 70 });
    expect(updated).toContainEqual([
      'neo:root',
      expect.objectContaining({ config: expect.objectContaining({ autoCompactPercent: 70 }) }),
    ]);
    busy = false;
    for (const id of ['neo:root', 'ordinary', 'worker']) {
      const event = await events.publish('session.updated', {
        sessionId: id,
        processingState: { status: 'idle' },
      });
      expect(event.failures).toEqual([]);
      expect(await percentage(id)).toBe(id === 'neo:root' ? 70 : 80);
    }
    const info = await getSessionContextModelInfo(db.getSession('neo:root')!);
    expect(contextBudgetThreshold(info!.contextWindow!, info!.autoCompactPercent)).toBe(700_000);
    expect(
      buildProviderSettings('deepseek', info!.contextWindow, info!.id, info!.autoCompactPercent)
        ?.autoCompactWindow
    ).toBe(700_000 + autoCompactReserveTokens('deepseek'));
    expect(buildProviderSettings('anthropic', 1_000_000, 'claude-opus', 70)).toBeUndefined();
    expect(await getSessionContextModelInfo(db.getSession('ordinary')!)).toMatchObject({
      autoCompactPercent: 80,
    });
    await invoke('neo.preferences.set', base);
    expect(await percentage('neo:root')).toBe(80);
    expect(db.getGlobalSettings().neo?.preferences).not.toHaveProperty('autoCompactPercent');
  });

  test('updates ordinary model configuration without a Neo percentage restart', async () => {
    await db.updateSession('neo:root', {
      config: {
        ...db.getSession('neo:root')!.config,
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
        thinkingLevel: 'off',
      },
    });
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think8k',
      autoCompactPercent: 70,
    });
    expect(db.getSession('neo:root')?.config).toMatchObject({
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think8k',
    });
  });

  test('saves one preference, shows it in the snapshot and switches idle Neo sessions', async () => {
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { preferences: { model: 'claude-opus', provider: 'anthropic', saved: false } },
    });

    expect(
      await invoke('neo.preferences.set', {
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
        thinkingLevel: 'off',
      })
    ).toMatchObject({
      value: {
        ok: true,
        preferences: { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'off' },
      },
    });
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { preferences: { model: 'deepseek-v4-flash', saved: true } },
    });
    expect(switched).toEqual([['neo:root', 'deepseek-v4-flash', 'deepseek']]);
  });

  test('a model and thinking change while Neo replies keeps both for the next turn', async () => {
    busy = true;
    await invoke('neo.preferences.set', {
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'think24k',
    });
    const root = db.getSession('neo:root')!;
    expect(root.config).toMatchObject({ model: 'claude-opus', provider: 'anthropic' });
    expect(root.metadata.pendingModelSwitch).toMatchObject({
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'think24k',
    });
    busy = false;
  });

  test('a model picked for root Neo in the session view becomes its saved preference', async () => {
    const fallbacks = [{ model: 'claude-opus', provider: 'anthropic', thinkingLevel: 'off' }];
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think8k',
      fallbacks: [
        {
          model: 'deepseek-v4-flash',
          provider: 'deepseek',
          thinkingLevel: 'off',
          autoCompactPercent: 40,
        },
        ...fallbacks,
      ],
    });
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'deepseek-v4-flash', provider: 'deepseek' },
    });
    await service.adoptSessionPick('neo:root', {
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
    });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'think8k',
      autoCompactPercent: 40,
    });

    await service.adoptSessionPick('worker-session', {
      model: 'claude-opus',
      provider: 'anthropic',
    });
    expect(db.getGlobalSettings().neo?.preferences?.model).toBe('deepseek-v4-flash');
  });

  test('a thinking change for root Neo in the session view becomes its saved thinking', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
    });
    await db.updateSession('neo:root', {
      config: { ...db.getSession('neo:root')!.config, thinkingLevel: 'think16k' },
    });
    await service.adoptSessionPick('neo:root');
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think16k',
    });
  });

  test('keeps the saved preference when the explicit session pick is unavailable', async () => {
    const preference = { model: 'claude-opus', provider: 'anthropic', thinkingLevel: 'off' };
    await invoke('neo.preferences.set', preference);
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: {
        ...root.config,
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
        thinkingLevel: 'think16k',
      },
    });

    await service.adoptSessionPick('neo:root', { model: 'gone', provider: 'deepseek' });

    expect(await invoke('neo.snapshot', {})).toMatchObject({ value: { preferences: preference } });
  });

  test('a session-view thinking change keeps root Neo on its fallback while the preferred model is limited', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
    });
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: {
        ...root.config,
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
        thinkingLevel: 'think16k',
      },
      metadata: {
        ...root.metadata,
        modelLimits: {
          'anthropic/claude-opus': {
            until: Date.now() + 60_000,
            fallback: 'deepseek/deepseek-v4-flash',
          },
        },
      },
    });
    switched = [];
    await service.adoptSessionPick('neo:root');
    expect(switched).toEqual([]);
    expect(db.getSession('neo:root')?.config).toMatchObject({ model: 'deepseek-v4-flash' });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({
      model: 'claude-opus',
      thinkingLevel: 'think16k',
    });
  });

  test('a /neo thinking change reaches root Neo on its fallback while the preferred model is limited', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
    });
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: {
        ...root.config,
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
        thinkingLevel: 'off',
      },
      metadata: {
        ...root.metadata,
        modelLimits: {
          'anthropic/claude-opus': {
            until: Date.now() + 60_000,
            fallback: 'deepseek/deepseek-v4-flash',
          },
        },
      },
    });
    switched = [];
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think16k',
    });
    expect(switched).toEqual([]);
    expect(db.getSession('neo:root')?.config).toMatchObject({
      model: 'deepseek-v4-flash',
      thinkingLevel: 'think16k',
    });
  });

  test('refuses Neo itself and models the catalog does not offer', async () => {
    expect(
      await invoke(
        'neo.preferences.set',
        { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'off' },
        { source: 'mcp', sessionId: 'neo:root', role: 'neo' }
      )
    ).toMatchObject({ kind: 'failed', code: 'forbidden' });
    expect(
      await invoke('neo.preferences.set', {
        model: 'gone',
        provider: 'deepseek',
        thinkingLevel: 'off',
      })
    ).toMatchObject({ value: { ok: false, reason: expect.stringContaining('invalid_model') } });
  });

  test('persists ordered fallbacks with their chosen thinking and preserves them on primary-only edits', async () => {
    const fallbacks = [
      { model: 'claude-opus', provider: 'anthropic', thinkingLevel: 'think16k' },
      { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'think16k' },
    ];
    const first = await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      fallbacks,
    });
    const expected = fallbacks;
    expect(first).toMatchObject({ value: { ok: true, preferences: { fallbacks: expected } } });
    expect(await invoke('neo.snapshot', {})).toMatchObject({
      value: { preferences: { fallbacks: expected } },
    });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({ fallbacks: expected });
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think8k',
    });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({ fallbacks: expected });
    expect(
      await invoke('neo.preferences.set', {
        model: 'claude-opus',
        provider: 'anthropic',
        thinkingLevel: 'off',
        fallbacks: [{ model: 'gone', provider: 'anthropic', thinkingLevel: 'off' }],
      })
    ).toMatchObject({ value: { ok: false, reason: expect.stringContaining('invalid_model') } });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({ fallbacks: expected });
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      fallbacks: [],
    });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({ fallbacks: [] });
  });

  test('stores a percentage per model and gives the Neo session the one for the model it runs', async () => {
    const result = await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      autoCompactPercent: 70,
      fallbacks: [
        {
          model: 'deepseek-v4-flash',
          provider: 'deepseek',
          thinkingLevel: 'off',
          autoCompactPercent: 101,
        },
      ],
    });
    expect(result).toMatchObject({ value: { ok: true } });
    expect(db.getGlobalSettings().neo?.preferences).toMatchObject({
      autoCompactPercent: 70,
      fallbacks: [{ model: 'deepseek-v4-flash', autoCompactPercent: 100 }],
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(70);
    await db.updateSession('neo:root', {
      config: {
        ...db.getSession('neo:root')!.config,
        model: 'deepseek-v4-flash',
        provider: 'deepseek',
      },
    });
    switchFailure = 'refused';
    await service.saveModelPreference(db.getGlobalSettings().neo!.preferences!);
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(100);
    switchFailure = 'pending';
    await service.saveModelPreference(db.getGlobalSettings().neo!.preferences!);
    expect(db.getSession('neo:root')?.config).toMatchObject({
      model: 'deepseek-v4-flash',
      autoCompactPercent: 100,
    });
  });

  test('a mid-run switch to a model without an entry drops the old percent at once', async () => {
    await invoke('neo.preferences.set', {
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'off',
      fallbacks: [
        {
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'off',
          autoCompactPercent: 35,
        },
      ],
    });
    await db.updateSession('neo:root', {
      config: {
        ...db.getSession('neo:root')!.config,
        model: 'claude-opus',
        provider: 'anthropic',
        autoCompactPercent: 35,
      },
    });
    busy = true;
    const config = {
      ...db.getSession('neo:root')!.config,
      model: 'deepseek-v4-flash',
      provider: 'deepseek' as const,
    };
    await db.updateSession('neo:root', { config });
    await events.publish('session.updated', {
      sessionId: 'neo:root',
      source: 'model-switch',
      session: { config },
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(undefined);
    expect(db.getSession('neo:root')?.metadata.pendingAutoCompactPercent).toBe(undefined);
    busy = false;
  });

  test('a busy percent edit stays deferred while a switch is merely pending', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      autoCompactPercent: 35,
      fallbacks: [{ model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'off' }],
    });
    busy = true;
    await invoke('neo.preferences.set', {
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      thinkingLevel: 'off',
      fallbacks: [
        {
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'off',
          autoCompactPercent: 50,
        },
      ],
    });
    expect(db.getSession('neo:root')?.config.model).toBe('claude-opus');
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(35);
    busy = false;
    await events.publish('session.updated', {
      sessionId: 'neo:root',
      processingState: { status: 'idle' },
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(50);
  });

  test('a mid-run switch to a fallback gives the Neo session that model percentage', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      autoCompactPercent: 70,
      fallbacks: [
        {
          model: 'deepseek-v4-flash',
          provider: 'deepseek',
          thinkingLevel: 'off',
          autoCompactPercent: 80,
        },
      ],
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(70);
    const config = {
      ...db.getSession('neo:root')!.config,
      model: 'deepseek-v4-flash',
      provider: 'deepseek' as const,
    };
    await db.updateSession('neo:root', { config });
    await events.publish('session.updated', {
      sessionId: 'neo:root',
      source: 'status',
      session: { config },
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(70);
    await events.publish('session.updated', {
      sessionId: 'neo:root',
      source: 'model-switch',
      session: { config },
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(80);
    const back = { ...config, model: 'claude-opus', provider: 'anthropic' as const };
    await db.updateSession('neo:root', { config: back });
    await events.publish('session.updated', {
      sessionId: 'neo:root',
      source: 'model-refusal-fallback',
      session: { config: back },
    });
    expect(db.getSession('neo:root')?.config.autoCompactPercent).toBe(70);
  });

  test('a new Neo session starts on the preference, thinking included', async () => {
    await invoke('neo.preferences.set', {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'think8k',
    });
    db.getDatabase().exec('DELETE FROM neo_session_bindings');
    await service.open();
    expect(created).toEqual([
      expect.objectContaining({
        config: expect.objectContaining({
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'think8k',
        }),
      }),
    ]);
  });

  test.each(['refused', 'throws', 'pending'] as const)(
    'preserves the fallback model/thinking pair when primary restoration %s',
    async (failure) => {
      const fallback = {
        model: 'glm-5',
        provider: 'glm' as const,
        thinkingLevel: 'think8k' as const,
      };
      await db.updateSession('neo:root', {
        config: { ...db.getSession('neo:root')!.config, ...fallback },
      });
      switchFailure = failure;
      await service.saveModelPreference({
        model: 'claude-opus',
        provider: 'anthropic',
        thinkingLevel: 'think24k',
      });
      expect(switched).toEqual([['neo:root', 'claude-opus', 'anthropic']]);
      expect(db.getSession('neo:root')?.config).toMatchObject(fallback);
      expect(db.getGlobalSettings().neo?.preferences).toMatchObject({
        model: 'claude-opus',
        thinkingLevel: 'think24k',
      });
      if (failure === 'pending') {
        switchFailure = 'refused';
        await service.saveModelPreference({
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'think24k',
        });
        expect(db.getSession('neo:root')?.config).toMatchObject(fallback);
        switchFailure = undefined;
        await service.saveModelPreference({
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'think24k',
        });
        expect(db.getSession('neo:root')?.config).toMatchObject({
          model: 'claude-opus',
          provider: 'anthropic',
          thinkingLevel: 'think24k',
        });
      }
    }
  );

  test('does not realign a fallback while its retried input is active, then realigns after recovery', async () => {
    recovering = true;
    const preference = { model: 'deepseek-v4-flash', provider: 'deepseek', thinkingLevel: 'off' };
    await invoke('neo.preferences.set', preference);
    expect(switched).toEqual([]);
    recovering = false;
    await invoke('neo.preferences.set', preference);
    expect(switched).toEqual([['neo:root', 'deepseek-v4-flash', 'deepseek']]);
  });

  test('moves root Neo and the front back from limits a previous run saved once they passed', async () => {
    const neo = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    const front = { model: opus.id, provider: opus.provider, thinkingLevel: 'off' as const };
    const writes = gatewayFor(db.getDatabase());
    await writes.call(globalSettingsWrites, 'neoPreferences', neo);
    await writes.call(globalSettingsWrites, 'neoFrontModel', front);
    const frontId = frontSessionId(service.repo.conversationId()!);
    const frontRow = createTestSession(frontId);
    await db.createSession({
      ...frontRow,
      config: { ...frontRow.config, model: 'glm-5', provider: 'glm' },
      metadata: {
        ...frontRow.metadata,
        modelLimits: { [`${opus.provider}/${opus.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'glm-5', provider: 'glm' },
      metadata: {
        ...root.metadata,
        modelLimits: { [`${flash.provider}/${flash.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    await service.returnToPreferredModels(999);
    expect(switched).toEqual([]);
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual(
      expect.arrayContaining([
        ['neo:root', flash.id, flash.provider],
        [frontId, opus.id, opus.provider],
      ])
    );
    expect(forgotten).toEqual(expect.arrayContaining([['neo:root'], [frontId]]));
  });

  test('a human pick that lands while the sweep waits for the session is never undone', async () => {
    const neo = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    await gatewayFor(db.getDatabase()).call(globalSettingsWrites, 'neoPreferences', neo);
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'glm-5', provider: 'glm' },
      metadata: {
        ...root.metadata,
        modelLimits: { [`${flash.provider}/${flash.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    beforeControl = async () => {
      const now = db.getSession('neo:root')!;
      await db.updateSession('neo:root', { metadata: { ...now.metadata, modelLimits: undefined } });
    };
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual([]);
    expect(db.getSession('neo:root')?.config.model).toBe('glm-5');
  });

  test('a return deferred by an active recovery keeps the limit and returns on a later sweep', async () => {
    const neo = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    await gatewayFor(db.getDatabase()).call(globalSettingsWrites, 'neoPreferences', neo);
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'glm-5', provider: 'glm' },
      metadata: {
        ...root.metadata,
        modelLimits: { [`${flash.provider}/${flash.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    recovering = true;
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual([]);
    expect(forgotten).toEqual([]);
    recovering = false;
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual([['neo:root', flash.id, flash.provider]]);
  });

  test('a refused return forgets the limit instead of retrying every sweep', async () => {
    const neo = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    await gatewayFor(db.getDatabase()).call(globalSettingsWrites, 'neoPreferences', neo);
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'glm-5', provider: 'glm' },
      metadata: {
        ...root.metadata,
        modelLimits: { [`${flash.provider}/${flash.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    switchFailure = 'refused';
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual([['neo:root', flash.id, flash.provider]]);
    expect(forgotten).toEqual([['neo:root']]);
  });

  test('leaves a model the human picked after a fallback and forgets the old limit', async () => {
    const neo = { model: flash.id, provider: flash.provider, thinkingLevel: 'off' as const };
    await gatewayFor(db.getDatabase()).call(globalSettingsWrites, 'neoPreferences', neo);
    const root = db.getSession('neo:root')!;
    await db.updateSession('neo:root', {
      config: { ...root.config, model: 'claude-opus', provider: 'anthropic' },
      metadata: {
        ...root.metadata,
        modelLimits: { [`${flash.provider}/${flash.id}`]: { until: 1000, fallback: 'glm/glm-5' } },
      },
    });
    await service.returnToPreferredModels(1000);
    expect(switched).toEqual([]);
    expect(forgotten).toEqual([['neo:root']]);
  });

  test('saves a fallback again unchanged after a forced refresh lists it under its remote id', async () => {
    const glm = { provider: 'glm', alias: 'glm-5.3', thinkingModes: 'on', available: true };
    setModelsCache(
      new Map([['global', [flash, opus, { ...glm, id: 'glm-5.3[1m]' } as ModelInfo]]])
    );
    const preference = {
      model: 'claude-opus',
      provider: 'anthropic',
      thinkingLevel: 'off',
      fallbacks: [{ model: 'glm-5.3[1m]', provider: 'glm', thinkingLevel: 'off' as const }],
    };
    expect(await invoke('neo.preferences.set', preference)).toMatchObject({
      value: { ok: true },
    });
    setModelsCache(new Map([['global', [flash, opus, { ...glm, id: 'glm-5.3' } as ModelInfo]]]));
    const saved = db.getGlobalSettings().neo?.preferences;
    expect(
      await invoke('neo.preferences.set', { ...saved, thinkingLevel: 'think8k' })
    ).toMatchObject({ value: { ok: true } });
    expect(db.getGlobalSettings().neo?.preferences?.fallbacks).toEqual(preference.fallbacks);
  });
});
