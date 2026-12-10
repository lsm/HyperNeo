import { describe, it, expect } from 'vitest';
import { planVisibleModelsSave } from '../ProvidersSettings.tsx';

type Provider = Parameters<typeof planVisibleModelsSave>[0];
type Panel = Parameters<typeof planVisibleModelsSave>[1];

function provider(configJson?: string): Provider {
  return {
    id: 'p1',
    providerId: 'openrouter',
    displayName: 'OpenRouter',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: false,
    sortOrder: 0,
    healthStatus: 'unknown',
    createdAt: 0,
    updatedAt: 0,
    available: true,
    ...(configJson !== undefined ? { configJson } : {}),
  };
}

function panel(overrides: Partial<Panel> = {}): Panel {
  return { fetching: false, error: null, candidates: null, ...overrides };
}

describe('planVisibleModelsSave', () => {
  it('uses the draft checked ids over the defaults', () => {
    const plan = planVisibleModelsSave(
      provider(JSON.stringify({ models: [{ id: 'a' }, { id: 'b' }] })),
      panel({
        candidates: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
        draftCheckedIds: new Set(['c']),
      })
    );
    expect(plan.models).toEqual([{ id: 'c' }]);
    expect([...plan.checkedIds]).toEqual(['c']);
    expect(plan.confirmEmpty).toBe(false);
  });

  it('falls back to the default checked ids without a draft', () => {
    const plan = planVisibleModelsSave(
      provider(),
      panel({ candidates: [{ id: 'a' }, { id: 'b' }], cachedOnlyIds: new Set(['b']) })
    );
    expect(plan.models).toEqual([{ id: 'a' }]);
    expect(JSON.parse(plan.configJson)).toEqual({ models: [{ id: 'a' }] });
  });

  it('asks to confirm when nothing is checked', () => {
    const plan = planVisibleModelsSave(
      provider(),
      panel({ candidates: [{ id: 'a' }], draftCheckedIds: new Set() })
    );
    expect(plan.models).toEqual([]);
    expect(plan.confirmEmpty).toBe(true);
  });

  it('keeps a model name only when one is present', () => {
    const plan = planVisibleModelsSave(
      provider(JSON.stringify({ region: 'global' })),
      panel({ candidates: [{ id: 'a', name: 'Model A' }, { id: 'b' }, { id: 'c', name: '' }] })
    );
    expect(plan.models).toEqual([{ id: 'a', name: 'Model A' }, { id: 'b' }, { id: 'c' }]);
    expect(JSON.parse(plan.configJson)).toEqual({
      region: 'global',
      models: [{ id: 'a', name: 'Model A' }, { id: 'b' }, { id: 'c' }],
    });
  });

  it('flags a merged config over 65536 chars as too large', () => {
    const candidates = Array.from({ length: 2000 }, (_, i) => ({
      id: `model-${i}-${'x'.repeat(30)}`,
    }));
    const tooLarge = planVisibleModelsSave(provider(), panel({ candidates }));
    expect(tooLarge.configJson.length).toBeGreaterThan(65536);
    expect(tooLarge.tooLarge).toBe(true);

    const small = planVisibleModelsSave(provider(), panel({ candidates: candidates.slice(0, 10) }));
    expect(small.tooLarge).toBe(false);
  });
});
