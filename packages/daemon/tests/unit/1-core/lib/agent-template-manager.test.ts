import { beforeEach, describe, expect, test } from 'bun:test';
import {
  addSpaceAgentTemplateVersion,
  createSpaceAgentTemplateVersionSeq,
} from '../../helpers/space-agent-template-tables.ts';
import type {
  CreateSpaceAgentTemplateParams,
  ModelInfo,
  SpaceAgentTemplate,
} from '@hyperneo/shared';
import { setModelsCache } from '../../../../src/lib/model-service';
import {
  resolveEffectiveSpaceAgentTemplate,
  runCreateTemplate,
  runDeleteTemplate,
  runUpdateTemplate,
  SpaceAgentTemplateManager,
} from '../../../../../space/src/agents/template-manager';
import { getBuiltInSpaceAgentTemplates } from '../../../../../space/src/agents/long-horizon-templates';
import { MIGRATED_WORKER_TEMPLATE_KEY } from '../../../../../space/src/agents/worker-long-horizon-mapper';
import { SpaceAgentTemplateRepository } from '../../../../../space/src/storage/space-agent-template-repository';
import { runMigration238 } from '../../../../src/storage/schema/m238-space-agent-template-labels';
import { runMigration246 } from '../../../../../space/src/storage/schema/m246-template-version-seq-space-key';
import { runMigration243 } from '../../../../../space/src/storage/schema/m243-space-agent-template-space-key';
import { createSpaceAgentTemplatesTable } from '../../../../../space/src/storage/schema/space-agent-templates';
import { Database as BunDatabase } from '../../../../src/storage/sqlite-compat';
import desktopCatalog from '../../../../src/lib/desktop/tool-catalog.json' with { type: 'json' };

const OWNER = 'space-owner';

const BUILT_INS: SpaceAgentTemplate[] = [
  {
    key: 'builtin.default',
    handle: 'builtin',
    displayName: 'Built-in',
    description: 'A built-in template.',
    instructions: 'Built-in instructions.',
    suggestedAutonomyLevel: 2,
    model: null,
    provider: null,
    modelPool: null,
    thinkingLevel: null,
    settingSources: null,
    tools: null,
    labels: [],
    createdAt: 0,
    updatedAt: 0,
  },
];

function fullParams(): CreateSpaceAgentTemplateParams {
  return {
    key: 'release-readiness.custom',
    handle: 'release-readiness',
    displayName: 'Release Readiness',
    description: 'Tracks release readiness signals.',
    instructions: 'Coordinate release checks.',
    suggestedAutonomyLevel: 3,
    model: 'claude-opus-5',
    provider: 'anthropic',
    modelPool: [{ model: 'claude-opus-5', provider: 'anthropic', maxConcurrent: 2, weight: 3 }],
    thinkingLevel: 'medium',
    settingSources: ['user', 'project'],
    tools: ['Read', 'Grep', 'Glob'],
  };
}

function makeModelInfo(id: string, alias: string, provider = 'anthropic'): ModelInfo {
  return {
    id,
    alias,
    name: id,
    family: 'claude' as const,
    provider,
    contextWindow: 200000,
    description: '',
    releaseDate: '2025-01-01',
    available: true,
  };
}

describe('SpaceAgentTemplateManager', () => {
  let db: BunDatabase;
  let repo: SpaceAgentTemplateRepository;
  let manager: SpaceAgentTemplateManager;

  beforeEach(() => {
    db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);
    runMigration238(db);
    runMigration243(db);
    runMigration246(db);
    repo = new SpaceAgentTemplateRepository(db);
    manager = new SpaceAgentTemplateManager(repo, () => BUILT_INS);
    setModelsCache(new Map());
  });

  describe('list', () => {
    test('includes built-in templates', () => {
      expect(manager.listIn(OWNER).some((template) => template.key === 'builtin.default')).toBe(
        true
      );
    });

    test('keeps the desktop worker template out of Spaces', () => {
      expect(getBuiltInSpaceAgentTemplates()).toContainEqual(
        expect.objectContaining({
          key: 'worker.desktop',
          tools: [
            'mcp__desktop__report',
            'mcp__desktop__ask_permission',
            'mcp__desktop__blue_pill',
            ...desktopCatalog.map(({ name }) => `mcp__desktop__${name}`),
          ],
        })
      );
      expect(new SpaceAgentTemplateManager(repo).listIn(OWNER).map(({ key }) => key)).not.toContain(
        'worker.desktop'
      );
    });

    test('merges custom templates with built-ins by key', () => {
      const created = repo.createOwned(OWNER, fullParams());

      const templates = manager.listIn(OWNER);
      expect(templates.some((template) => template.key === 'release-readiness.custom')).toBe(true);
      expect(templates.some((template) => template.key === 'builtin.default')).toBe(true);

      const custom = templates.find((template) => template.key === 'release-readiness.custom');
      expect(custom).toEqual(created);
    });

    test('a stored row with a built-in key shadows the built-in in place', () => {
      repo.createOwned(OWNER, {
        key: 'builtin.default',
        handle: 'builtin-override',
        displayName: 'Override',
      });

      const templates = manager.listIn(OWNER);
      const matches = templates.filter((template) => template.key === 'builtin.default');
      expect(matches).toHaveLength(1);
      expect(matches[0]?.displayName).toBe('Override');
      expect(templates[0]?.key).toBe('builtin.default');
    });

    test('orders by createdAt then key', () => {
      repo.createOwned(OWNER, { key: 'b.custom', handle: 'b' });
      repo.createOwned(OWNER, { key: 'a.custom', handle: 'a' });
      db.prepare(`UPDATE space_agent_templates SET created_at = ? WHERE key IN (?, ?)`).run(
        1000,
        'a.custom',
        'b.custom'
      );

      const keys = manager.listIn(OWNER).map((template) => template.key);
      const aIndex = keys.indexOf('a.custom');
      const bIndex = keys.indexOf('b.custom');
      expect(aIndex).toBeLessThan(bIndex);
    });

    test('hides reserved built-ins but keeps custom templates with reserved handles (ATC-3)', () => {
      const withReserved = new SpaceAgentTemplateManager(repo, () => [
        ...BUILT_INS,
        { ...BUILT_INS[0], key: 'system-runtime.default', handle: 'system-runtime' },
      ]);
      repo.createOwned(OWNER, {
        key: 'custom.system-runtime',
        handle: 'system-runtime',
        displayName: 'Custom Runtime',
      });

      const keys = withReserved.listIn(OWNER).map((template) => template.key);

      expect(keys).not.toContain('system-runtime.default');
      expect(keys).toContain('custom.system-runtime');
      expect(withReserved.getIn(OWNER, 'system-runtime.default')?.key).toBe(
        'system-runtime.default'
      );
    });
  });

  describe('create', () => {
    test('creates a valid custom template', async () => {
      const result = await manager.createIn(OWNER, fullParams());

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.key).toBe('release-readiness.custom');
      expect(result.value.version).toBe(1);
      expect(manager.getIn(OWNER, 'release-readiness.custom')).not.toBeNull();
    });

    test('rejects a duplicate key', async () => {
      await manager.createIn(OWNER, fullParams());
      const result = await manager.createIn(OWNER, fullParams());

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('already exists');
    });

    test('rejects an empty key', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), key: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('key');
    });

    test('rejects a key with leading whitespace', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), key: ' bad' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('key');
    });

    test('rejects reusing a retired built-in key (ATC-3)', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), key: 'marketing.default' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('retired');
    });

    test('rejects an invalid handle', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), handle: 'Bad Handle!' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('handle');
    });

    test('rejects an invalid autonomy level', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        suggestedAutonomyLevel: 6 as 1 | 2 | 3 | 4 | 5,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('autonomy');
    });

    test('rejects unknown tools', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), tools: ['FakeTool'] });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('FakeTool');
    });

    test('rejects an unrecognized model when the cache is populated', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-sonnet-4-6', 'sonnet', 'anthropic')]]])
      );

      const result = await manager.createIn(OWNER, { ...fullParams(), model: 'unknown-model' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/Unrecognized model/);
    });

    test('skips model validation when the cache is empty', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), model: 'future-model' });

      expect(result.ok).toBe(true);
    });

    test('rejects a blank display name', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), displayName: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('display name');
    });

    test('rejects a display name with only whitespace', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), displayName: '   ' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('display name');
    });

    test('creates a template with trimmed and deduplicated labels', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: [' release ', 'quality', 'release'],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.labels).toEqual(['release', 'quality']);
    });

    test('defaults labels to an empty array', async () => {
      const result = await manager.createIn(OWNER, fullParams());

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.labels).toEqual([]);
    });

    test('rejects a blank label', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), labels: ['quality', '   '] });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('blank');
    });

    test('rejects labels with non-printable characters', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), labels: ['bad\u0007label'] });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('printable');
    });

    test('rejects invisible formatting characters in labels', async () => {
      for (const label of [
        'zero\u200Bwidth',
        'bi\u202Edi',
        'line\u2028sep',
        'lone\uD800pair',
        'non\uFDD0char',
        'plane\uFFFFend',
        'private\uE000use',
        'variation\uFE0Fselector',
        'hangul\u3164filler',
      ]) {
        const result = await manager.createIn(OWNER, { ...fullParams(), labels: [label] });
        expect(result.ok, label).toBe(false);
        if (!result.ok) expect(result.error).toContain('printable');
      }
    });

    test('rejects a non-array labels payload', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: 'ops' as unknown as string[],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('array');
    });

    test('deduplicates canonically equivalent labels via NFC', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: ['caf\u00E9', 'cafe\u0301'],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.labels).toEqual(['caf\u00E9']);
    });

    test('rejects labels longer than 64 characters', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: ['x'.repeat(65)],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('limited to 64 characters');
    });

    test('rejects oversized label arrays before iterating', async () => {
      const labels = Array.from({ length: 20_000 }, (_, i) => `label-${i}`);

      const result = await manager.createIn(OWNER, { ...fullParams(), labels });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('limited to 64 entries');
    });

    test('rejects duplicate-heavy label arrays before iterating', async () => {
      const labels = Array.from({ length: 100_000 }, () => 'duplicate');

      const result = await manager.createIn(OWNER, { ...fullParams(), labels });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('limited to 64 entries');
    });

    test('rejects more than eight labels after dedupe', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'a'],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('limited to 8');
    });

    test('accepts up to eight labels', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'a'],
      });

      expect(result.ok).toBe(true);
    });

    test('rejects non-string labels', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: [1] as unknown as string[],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('strings');
    });

    test('rejects keys inside the migrated.agent namespace', async () => {
      const result = await manager.createIn(OWNER, {
        key: 'migrated.agent.some-agent-id',
        handle: 'impostor',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('reserved');
    });

    test('rejects the bare migrated.agent prefix', async () => {
      const result = await manager.createIn(OWNER, { key: 'migrated.agent', handle: 'impostor' });
      expect(result.ok).toBe(false);
    });

    test('allows a key that merely starts with the same letters', async () => {
      const result = await manager.createIn(OWNER, { key: 'migrated.agentry', handle: 'agentry' });
      expect(result.ok).toBe(true);
    });

    test('rejects the reserved migration template key', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        key: MIGRATED_WORKER_TEMPLATE_KEY,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('reserved');
    });

    test('allows space-level overrides of code built-in template keys', async () => {
      for (const key of ['worker.swe', 'worker.reviewer', 'space-manager.default']) {
        const result = await manager.createIn(OWNER, { ...fullParams(), key });
        expect(result.ok, key).toBe(true);
      }
    });

    test('no longer treats worker.coder as a retired alias', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), key: 'worker.coder' });
      expect(result.ok).toBe(true);
    });

    test('does not allow reuse of the retired Task Manager key', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        key: 'task-manager.default',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('retired');
    });

    test('rejects a blank model', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );

      const result = await manager.createIn(OWNER, { ...fullParams(), model: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/model/i);
    });

    test('rejects a blank provider', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );

      const result = await manager.createIn(OWNER, { ...fullParams(), provider: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/provider/i);
    });

    test('rejects a blank model-pool provider', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );

      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        model: undefined,
        provider: undefined,
        modelPool: [{ model: 'claude-opus-5', provider: '', maxConcurrent: 1, weight: 1 }],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/provider/i);
    });

    test('rejects a model-pool entry missing a model', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        model: undefined,
        provider: undefined,
        modelPool: [{ provider: 'anthropic', maxConcurrent: 1, weight: 1 } as any],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/Model pool entries must specify a model/);
    });

    test('rejects a model pool entry with an incompatible provider', async () => {
      setModelsCache(new Map([['global', [makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm')]]]));

      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        model: undefined,
        provider: undefined,
        modelPool: [{ model: 'glm-4-flash', provider: 'anthropic', maxConcurrent: 1, weight: 1 }],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/anthropic/);
    });

    test('accepts a model pool entry with a compatible provider', async () => {
      setModelsCache(new Map([['global', [makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm')]]]));

      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        model: undefined,
        provider: undefined,
        modelPool: [{ model: 'glm-4-flash', provider: 'glm', maxConcurrent: 1, weight: 1 }],
      });

      expect(result.ok).toBe(true);
    });

    test('allows an empty model pool', async () => {
      const result = await manager.createIn(OWNER, { ...fullParams(), modelPool: [] });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.modelPool).toBeNull();
    });
  });

  describe('update', () => {
    test('strips spoofed relocation marker labels from create input', async () => {
      const result = await manager.createIn(OWNER, {
        ...fullParams(),
        labels: ['relocated-from:worker.swe', ' relocated-from:worker.swe', 'quality'],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.labels).toEqual(['quality']);
    });

    test('round-trips eight user labels plus the sticky marker without limit failures', async () => {
      await manager.createIn(OWNER, fullParams());
      const eight = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      db.prepare(
        `UPDATE space_agent_templates SET labels = ? WHERE key = 'release-readiness.custom'`
      ).run(JSON.stringify([...eight, 'relocated-from:worker.swe']));

      const roundTrip = await manager.updateIn(OWNER, 'release-readiness.custom', {
        labels: [...eight, 'relocated-from:worker.swe'],
      });

      expect(roundTrip.ok).toBe(true);
      if (!roundTrip.ok) throw new Error('expected ok');
      expect(roundTrip.value?.labels).toEqual([...eight, 'relocated-from:worker.swe']);
    });

    test('preserves relocation marker labels through label edits', async () => {
      await manager.createIn(OWNER, fullParams());
      db.prepare(
        `UPDATE space_agent_templates SET labels = ? WHERE key = 'release-readiness.custom'`
      ).run(JSON.stringify(['relocated-from:worker.swe', 'quality']));

      const cleared = await manager.updateIn(OWNER, 'release-readiness.custom', {
        labels: ['infra'],
      });

      expect(cleared.ok).toBe(true);
      if (!cleared.ok) throw new Error('expected ok');
      expect(cleared.value?.labels).toEqual(['infra', 'relocated-from:worker.swe']);
    });

    test('updates a custom template', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        displayName: 'Updated',
        instructions: 'New instructions.',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.displayName).toBe('Updated');
      expect(result.value?.instructions).toBe('New instructions.');
    });

    test('updates labels with trimming and dedupe', async () => {
      await manager.createIn(OWNER, { ...fullParams(), labels: ['quality'] });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        labels: [' infra ', 'infra', 'release'],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.labels).toEqual(['infra', 'release']);
    });

    test('leaves labels untouched when omitted on update', async () => {
      await manager.createIn(OWNER, { ...fullParams(), labels: ['quality'] });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        displayName: 'Renamed',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.labels).toEqual(['quality']);
    });

    test('clears labels with an explicit empty array or null', async () => {
      await manager.createIn(OWNER, { ...fullParams(), labels: ['quality'] });

      const emptied = await manager.updateIn(OWNER, 'release-readiness.custom', { labels: [] });
      expect(emptied.ok).toBe(true);
      if (!emptied.ok) throw new Error('expected ok');
      expect(emptied.value?.labels).toEqual([]);

      const refilled = await manager.updateIn(OWNER, 'release-readiness.custom', {
        labels: ['ops'],
      });
      expect(refilled.ok).toBe(true);

      const nulled = await manager.updateIn(OWNER, 'release-readiness.custom', { labels: null });
      expect(nulled.ok).toBe(true);
      if (!nulled.ok) throw new Error('expected ok');
      expect(nulled.value?.labels).toEqual([]);
    });

    test('rejects a blank label on update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', { labels: [''] });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('blank');
    });

    test('returns an error for an unknown key', async () => {
      const result = await manager.updateIn(OWNER, 'missing.custom', { displayName: 'X' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('not found');
    });

    test('rejects an invalid handle on update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        handle: 'bad handle',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('handle');
    });

    test('rejects unknown tools on update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        tools: ['FakeTool'],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('FakeTool');
    });

    test('rejects a blank display name on update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        displayName: '   ',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('display name');
    });

    test('rejects a blank model on update', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', { model: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/model/i);
    });

    test('rejects a blank provider on update', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', { provider: '' });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/provider/i);
    });

    test('rejects a model-only update that is incompatible with the existing provider', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-sonnet-4-6', 'sonnet', 'anthropic')]]])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'sonnet',
        provider: 'anthropic',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        model: 'unknown-model',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/anthropic/);
    });

    test('validates a new model without a provider when provider is set to null', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              makeModelInfo('claude-sonnet-4-6', 'sonnet', 'anthropic'),
              makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm'),
            ],
          ],
        ])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'sonnet',
        provider: 'anthropic',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        model: 'glm-4-flash',
        provider: null,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.model).toBe('glm-4-flash');
    });

    test('rejects a provider-only update that is incompatible with the existing model', async () => {
      setModelsCache(new Map([['global', [makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm')]]]));

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'glm-4-flash',
        provider: 'glm',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        provider: 'anthropic',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/anthropic/);
    });

    test('accepts a provider-only update that is compatible with the existing model', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              makeModelInfo('shared-model', 'shared-model', 'anthropic'),
              makeModelInfo('shared-model', 'shared-model', 'glm'),
            ],
          ],
        ])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'shared-model',
        provider: 'glm',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        provider: 'anthropic',
      });

      expect(result.ok).toBe(true);
    });

    test('allows an empty model pool to clear the stored pool', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', { modelPool: [] });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.modelPool).toBeNull();
    });

    test('rejects a model pool with an incompatible provider on update', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              makeModelInfo('claude-sonnet-4-6', 'sonnet', 'anthropic'),
              makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm'),
            ],
          ],
        ])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'sonnet',
        provider: 'anthropic',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        modelPool: [{ model: 'glm-4-flash', provider: 'anthropic', maxConcurrent: 1, weight: 1 }],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/anthropic/);
    });

    test('accepts a model pool with a compatible provider on update', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              makeModelInfo('claude-sonnet-4-6', 'sonnet', 'anthropic'),
              makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm'),
            ],
          ],
        ])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'sonnet',
        provider: 'anthropic',
        modelPool: undefined,
      });

      const result = await manager.updateIn(OWNER, 'release-readiness.custom', {
        modelPool: [{ model: 'glm-4-flash', provider: 'glm', maxConcurrent: 1, weight: 1 }],
      });

      expect(result.ok).toBe(true);
    });

    test('prevents concurrent model and provider updates from persisting an unvalidated pair', async () => {
      setModelsCache(
        new Map([
          [
            'global',
            [
              makeModelInfo('shared-model', 'shared-model', 'anthropic'),
              makeModelInfo('shared-model', 'shared-model', 'glm'),
              makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm'),
            ],
          ],
        ])
      );

      await manager.createIn(OWNER, {
        ...fullParams(),
        model: 'shared-model',
        provider: 'glm',
        modelPool: undefined,
      });

      const [modelResult, providerResult] = await Promise.all([
        manager.updateIn(OWNER, 'release-readiness.custom', { model: 'glm-4-flash' }),
        manager.updateIn(OWNER, 'release-readiness.custom', { provider: 'anthropic' }),
      ]);

      expect(modelResult.ok).toBe(true);
      expect(providerResult.ok).toBe(true);
      if (providerResult.ok) {
        expect(providerResult.value).toBeNull();
      }

      const final = manager.getIn(OWNER, 'release-readiness.custom');
      expect(final?.model).toBe('glm-4-flash');
      expect(final?.provider).toBe('glm');
    });
  });

  describe('casUpdate', () => {
    test('updates against a matching expected version and returns the new version', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(
        OWNER,
        'release-readiness.custom',
        { displayName: 'Updated' },
        1
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.displayName).toBe('Updated');
      expect(result.value?.version).toBe(2);
    });

    test('returns a null value on a stale expected version without persisting', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(
        OWNER,
        'release-readiness.custom',
        { displayName: 'Stale' },
        999
      );

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value).toBeNull();
      expect(repo.getOwned(OWNER, 'release-readiness.custom')?.displayName).toBe(
        'Release Readiness'
      );
    });

    test('omitting expectedVersion validates against the current version', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(OWNER, 'release-readiness.custom', {
        displayName: 'Fresh',
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.displayName).toBe('Fresh');
      expect(result.value?.version).toBe(2);
    });

    test('returns an error for an unknown key', async () => {
      const result = await manager.casUpdateIn(OWNER, 'missing.custom', { displayName: 'X' }, 1);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('not found');
    });

    test('probes the current version with no fields and a matching expected version', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(OWNER, 'release-readiness.custom', {}, 1);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value?.version).toBe(1);
      expect(result.value?.displayName).toBe('Release Readiness');
    });

    test('rejects a stale expected version on a no-field update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(OWNER, 'release-readiness.custom', {}, 999);

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value).toBeNull();
    });

    test('validates fields exactly like update', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = await manager.casUpdateIn(
        OWNER,
        'release-readiness.custom',
        { displayName: '   ' },
        1
      );

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('display name');
    });
  });

  describe('delete', () => {
    test('deletes a custom template', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = manager.deleteIn(OWNER, 'release-readiness.custom');

      expect(result.ok).toBe(true);
      expect(manager.getIn(OWNER, 'release-readiness.custom')).toBeNull();
    });

    test('returns an error for an unknown key', () => {
      const result = manager.deleteIn(OWNER, 'missing.custom');

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('not found');
    });

    test('deleting an override restores the built-in', async () => {
      const updated = await manager.updateIn(OWNER, 'builtin.default', {
        description: 'Customized description.',
      });
      expect(updated.ok).toBe(true);
      expect(manager.getIn(OWNER, 'builtin.default')?.description).toBe('Customized description.');

      const result = manager.deleteIn(OWNER, 'builtin.default');
      expect(result.ok).toBe(true);
      expect(manager.getIn(OWNER, 'builtin.default')?.description).toBe('A built-in template.');
    });

    test('updating a built-in materializes an override over the built-in fields', async () => {
      const result = await manager.updateIn(OWNER, 'builtin.default', {
        description: 'Customized description.',
      });
      expect(result.ok).toBe(true);

      const template = manager.getIn(OWNER, 'builtin.default');
      expect(template?.description).toBe('Customized description.');
      expect(template?.displayName).toBe('Built-in');
      expect(template?.instructions).toBe('Built-in instructions.');
      expect(template && template.createdAt > 0).toBe(true);
    });

    test('cannot delete a built-in', () => {
      const result = manager.deleteIn(OWNER, 'builtin.default');

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('cannot be deleted');
    });

    test('deletes with the matching CAS version', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = manager.deleteIn(OWNER, 'release-readiness.custom', 1);

      expect(result.ok).toBe(true);
      expect(manager.getIn(OWNER, 'release-readiness.custom')).toBeNull();
    });

    test('rejects a stale CAS version and reports the current one', async () => {
      await manager.createIn(OWNER, fullParams());
      await manager.updateIn(OWNER, 'release-readiness.custom', { displayName: 'Updated' });

      const result = manager.deleteIn(OWNER, 'release-readiness.custom', 1);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('expected version 1');
        expect(result.error).toContain('current version 2');
      }
      expect(manager.getIn(OWNER, 'release-readiness.custom')).not.toBeNull();
    });

    test('deletes a template that workflow slots still reference', async () => {
      await manager.createIn(OWNER, fullParams());

      const result = manager.deleteIn(OWNER, 'release-readiness.custom');

      expect(result.ok).toBe(true);
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).toBeNull();
    });

    test('deletes a template that agents were created from', async () => {
      await manager.createIn(OWNER, fullParams());
      const withInstances = new SpaceAgentTemplateManager(repo, () => BUILT_INS, {
        clearArchivedInstances: () => {},
      });

      const result = withInstances.deleteIn(OWNER, 'release-readiness.custom');

      expect(result.ok).toBe(true);
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).toBeNull();
    });

    test('clears the template key on archived instances after deleting', async () => {
      await manager.createIn(OWNER, fullParams());
      const cleared: string[] = [];
      const withInstances = new SpaceAgentTemplateManager(repo, () => BUILT_INS, {
        clearArchivedInstances: (key) => cleared.push(key),
      });

      expect(withInstances.deleteIn(OWNER, 'release-readiness.custom').ok).toBe(true);
      expect(cleared).toEqual(['release-readiness.custom']);
    });
  });

  describe('hide', () => {
    test('hides a built-in from list and get', () => {
      expect(manager.hideBuiltInIn(OWNER, 'builtin.default').ok).toBe(true);

      expect(manager.listIn(OWNER).some((template) => template.key === 'builtin.default')).toBe(
        false
      );
      expect(manager.getIn(OWNER, 'builtin.default')).toBeNull();
      expect(manager.hiddenBuiltInsIn(OWNER).map((template) => template.key)).toEqual([
        'builtin.default',
      ]);
    });

    test('unhide restores the built-in', () => {
      manager.hideBuiltInIn(OWNER, 'builtin.default');
      expect(manager.unhideBuiltInIn(OWNER, 'builtin.default').ok).toBe(true);

      expect(manager.listIn(OWNER).some((template) => template.key === 'builtin.default')).toBe(
        true
      );
      expect(manager.getIn(OWNER, 'builtin.default')?.displayName).toBe('Built-in');
      expect(manager.hiddenBuiltInsIn(OWNER)).toEqual([]);
    });

    test('hiding one space leaves other spaces untouched', () => {
      manager.hideBuiltInIn(OWNER, 'builtin.default');

      expect(manager.getIn('space-other', 'builtin.default')?.key).toBe('builtin.default');
      expect(manager.listIn('space-other').some((t) => t.key === 'builtin.default')).toBe(true);
    });

    test('rejects hiding a customized built-in', async () => {
      await manager.updateIn(OWNER, 'builtin.default', { description: 'Mine' });

      const result = manager.hideBuiltInIn(OWNER, 'builtin.default');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('customization');
    });

    test('rejects hiding a custom template or an unknown key', async () => {
      await manager.createIn(OWNER, fullParams());

      const custom = manager.hideBuiltInIn(OWNER, 'release-readiness.custom');
      expect(custom.ok).toBe(false);
      const unknown = manager.hideBuiltInIn(OWNER, 'missing.default');
      expect(unknown.ok).toBe(false);
    });

    test('a stored row still shadows its built-in when a stale hide exists', () => {
      manager.hideBuiltInIn(OWNER, 'builtin.default');
      repo.createOwned(OWNER, {
        key: 'builtin.default',
        handle: 'builtin-override',
        displayName: 'Override',
      });

      expect(manager.getIn(OWNER, 'builtin.default')?.displayName).toBe('Override');
      expect(
        manager.listIn(OWNER).find((template) => template.key === 'builtin.default')?.displayName
      ).toBe('Override');
    });
  });

  describe('create pipeline', () => {
    test('halts before persist on an invalid key', async () => {
      const ctx = await runCreateTemplate({
        repo,
        spaceId: OWNER,
        params: { ...fullParams(), key: '' },
      });

      expect(ctx.error).toContain('key');
      expect(ctx.template).toBeUndefined();
      expect(repo.getOwned(OWNER, '')).toBeNull();
    });

    test('halts before persist on a duplicate key', async () => {
      await runCreateTemplate({ repo, spaceId: OWNER, params: fullParams() });

      const ctx = await runCreateTemplate({ repo, spaceId: OWNER, params: fullParams() });

      expect(ctx.error).toContain('already exists');
      expect(ctx.template).toBeUndefined();
    });

    test('halts before persist on a model pool with an incompatible provider', async () => {
      setModelsCache(new Map([['global', [makeModelInfo('glm-4-flash', 'glm-4-flash', 'glm')]]]));

      const ctx = await runCreateTemplate({
        repo,
        spaceId: OWNER,
        params: {
          ...fullParams(),
          model: undefined,
          provider: undefined,
          modelPool: [{ model: 'glm-4-flash', provider: 'anthropic', maxConcurrent: 1, weight: 1 }],
        },
      });

      expect(ctx.error).toMatch(/anthropic/);
      expect(ctx.template).toBeUndefined();
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).toBeNull();
    });
  });

  describe('update pipeline', () => {
    test('halts before persist for an unknown key', async () => {
      const ctx = await runUpdateTemplate({
        repo,
        spaceId: OWNER,
        key: 'missing.custom',
        params: { displayName: 'X' },
      });

      expect(ctx.error).toContain('not found');
      expect(ctx.template).toBeUndefined();
    });

    test('halts before persist on an invalid model', async () => {
      setModelsCache(
        new Map([['global', [makeModelInfo('claude-opus-5', 'claude-opus-5', 'anthropic')]]])
      );
      await manager.createIn(OWNER, fullParams());

      const ctx = await runUpdateTemplate({
        repo,
        spaceId: OWNER,
        key: 'release-readiness.custom',
        params: { model: 'unknown-model' },
      });

      expect(ctx.error).toMatch(/Unrecognized model/);
      expect(ctx.template).toBeUndefined();
    });

    test('detects a superseded write without persisting a stale combination', async () => {
      await runCreateTemplate({ repo, spaceId: OWNER, params: fullParams() });

      const [first, second] = await Promise.all([
        runUpdateTemplate({
          repo,
          spaceId: OWNER,
          key: 'release-readiness.custom',
          params: { displayName: 'First' },
        }),
        runUpdateTemplate({
          repo,
          spaceId: OWNER,
          key: 'release-readiness.custom',
          params: { displayName: 'Second' },
        }),
      ]);

      const winner = first.template ?? second.template;
      const loser = first.template ? second : first;

      expect(winner).toBeDefined();
      expect(loser.error).toBeUndefined();
      expect(loser.template).toBeNull();
    });
  });

  describe('delete pipeline', () => {
    test('halts before delete for an unknown key', () => {
      const ctx = runDeleteTemplate({ repo, spaceId: OWNER, key: 'missing.custom' });

      expect(ctx.error).toContain('not found');
      expect(ctx.deleted).toBeUndefined();
    });

    test('deletes the existing template', async () => {
      await manager.createIn(OWNER, fullParams());

      const ctx = runDeleteTemplate({ repo, spaceId: OWNER, key: 'release-readiness.custom' });

      expect(ctx.error).toBeUndefined();
      expect(ctx.deleted).toBe(true);
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).toBeNull();
    });

    test('halts before delete on a stale expected version', async () => {
      await manager.createIn(OWNER, fullParams());
      await manager.updateIn(OWNER, 'release-readiness.custom', { displayName: 'Updated' });

      const ctx = runDeleteTemplate({
        repo,
        spaceId: OWNER,
        key: 'release-readiness.custom',
        expectedVersion: 1,
      });

      expect(ctx.error).toContain('current version 2');
      expect(ctx.deleted).toBeUndefined();
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).not.toBeNull();
    });

    test('deletes through the pipeline regardless of workflow usage', async () => {
      await manager.createIn(OWNER, fullParams());

      const ctx = runDeleteTemplate({ repo, spaceId: OWNER, key: 'release-readiness.custom' });

      expect(ctx.error).toBeUndefined();
      expect(ctx.deleted).toBe(true);
      expect(repo.getOwned(OWNER, 'release-readiness.custom')).toBeNull();
    });
  });

  describe('getByKey', () => {
    test('returns a built-in template by key', () => {
      const template = manager.getIn(OWNER, 'builtin.default');
      expect(template?.displayName).toBe('Built-in');
    });

    test('returns a custom template by key', async () => {
      await manager.createIn(OWNER, fullParams());

      const template = manager.getIn(OWNER, 'release-readiness.custom');
      expect(template?.displayName).toBe('Release Readiness');
    });

    test('a stored row with a built-in key shadows the built-in', async () => {
      repo.createOwned(OWNER, {
        key: 'builtin.default',
        handle: 'builtin-override',
        displayName: 'Override',
      });

      const template = manager.getIn(OWNER, 'builtin.default');
      expect(template?.displayName).toBe('Override');
    });

    test('worker built-ins keep their tool policy through the template view', () => {
      const defaultManager = new SpaceAgentTemplateManager(repo);
      const template = defaultManager.getIn(OWNER, 'worker.reviewer');
      expect(template?.tools).toContain('Read');
      expect(template?.tools).toContain('Bash(gh pr view:*)');
      expect(template?.tools).not.toContain('Bash');

      const coder = defaultManager.getIn(OWNER, 'worker.swe');
      expect(coder?.tools).toBeNull();
    });

    test('long-horizon built-ins still expose no tools', () => {
      const defaultManager = new SpaceAgentTemplateManager(repo);
      const template = defaultManager.getIn(OWNER, 'space-manager.default');
      expect(template?.tools).toBeNull();
    });

    test('returns null for an unknown key', () => {
      expect(manager.getIn(OWNER, 'missing.custom')).toBeNull();
    });
  });
});

describe('SpaceAgentTemplateManager — Space-scoped methods', () => {
  let repo: SpaceAgentTemplateRepository;
  let manager: SpaceAgentTemplateManager;
  let db: BunDatabase;

  beforeEach(() => {
    db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);
    runMigration238(db);
    runMigration243(db);
    runMigration246(db);
    repo = new SpaceAgentTemplateRepository(db);
    manager = new SpaceAgentTemplateManager(repo, () => BUILT_INS);
  });

  test('createIn records the Space and getIn reads it back', async () => {
    const created = await manager.createIn('space-a', { key: 'k.custom', handle: 'k' });
    expect(created.ok).toBe(true);
    expect(manager.getIn('space-a', 'k.custom')?.handle).toBe('k');
  });

  test('another Space cannot see, update or delete it', async () => {
    await manager.createIn('space-a', { key: 'k.custom', handle: 'k' });

    expect(manager.getIn('space-b', 'k.custom')).toBeNull();
    expect(manager.listIn('space-b').map((t) => t.key)).not.toContain('k.custom');
    const update = await manager.updateIn('space-b', 'k.custom', { displayName: 'X' });
    expect(update.ok).toBe(false);
    expect(manager.deleteIn('space-b', 'k.custom').ok).toBe(false);
    expect(manager.getIn('space-a', 'k.custom')).not.toBeNull();
  });

  test('the owning Space can update and delete its own', async () => {
    await manager.createIn('space-a', { key: 'k.custom', handle: 'k' });

    const update = await manager.updateIn('space-a', 'k.custom', { displayName: 'X' });
    expect(update.ok && update.value?.displayName).toBe('X');
    expect(manager.deleteIn('space-a', 'k.custom').ok).toBe(true);
    expect(manager.getIn('space-a', 'k.custom')).toBeNull();
  });

  test('listIn merges built-ins with only that Space own templates', async () => {
    await manager.createIn('space-a', { key: 'mine.custom', handle: 'mine' });
    await manager.createIn('space-b', { key: 'theirs.custom', handle: 'theirs' });

    const keys = manager.listIn('space-a').map((t) => t.key);
    expect(keys).toContain('mine.custom');
    expect(keys).not.toContain('theirs.custom');
    expect(keys).toContain(BUILT_INS[0].key);
  });

  test('built-ins still cannot be deleted from any Space', () => {
    expect(manager.deleteIn('space-a', BUILT_INS[0].key).ok).toBe(false);
  });

  test('the archived-instance scan is told which Space deleted', async () => {
    const cleared: Array<{ spaceId: string; key: string }> = [];
    const scoped = new SpaceAgentTemplateManager(repo, () => BUILT_INS, {
      clearArchivedInstances: (key, spaceId) => cleared.push({ spaceId: spaceId ?? 'none', key }),
    });
    await scoped.createIn('space-a', { key: 'k.custom', handle: 'k' });

    expect(scoped.deleteIn('space-a', 'k.custom').ok).toBe(true);
    expect(cleared).toEqual([{ spaceId: 'space-a', key: 'k.custom' }]);
  });
  test('listIn keeps the order the repository produced', async () => {
    const at = 4_000;
    for (const key of ['Z.one', '_.one', 'a.one']) {
      db.prepare(
        `INSERT INTO space_agent_templates
           (space_id, key, handle, display_name, description, instructions,
            suggested_autonomy_level, created_at, updated_at, version)
         VALUES ('space-a', ?, 'h', 'H', '', '', 2, ?, ?, 1)`
      ).run(key, at, at);
    }

    const listed = manager
      .listIn('space-a')
      .filter((t) => t.key.endsWith('.one'))
      .map((t) => t.key);
    expect(listed).toEqual(repo.listOwned('space-a').map((t) => t.key));
  });

  test('casUpdateIn returns the record its own write produced', async () => {
    await manager.createIn('space-a', { key: 'k.custom', handle: 'k' });
    const current = repo.getOwnedWithVersion('space-a', 'k.custom')!;

    const result = await manager.casUpdateIn(
      'space-a',
      'k.custom',
      { displayName: 'Mine' },
      current.version
    );

    expect(result.ok && result.value?.displayName).toBe('Mine');
  });
});

describe('resolveEffectiveSpaceAgentTemplate', () => {
  let db: BunDatabase;
  let repo: SpaceAgentTemplateRepository;

  beforeEach(() => {
    db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);
    runMigration238(db);
    runMigration243(db);
    runMigration246(db);
    repo = new SpaceAgentTemplateRepository(db);
  });

  test('a stored override shadows the code built-in and keeps its reminder defaults', () => {
    repo.createOwned(OWNER, {
      key: 'space-manager.default',
      handle: 'space-manager',
      displayName: 'Tuned Manager',
    });

    const effective = resolveEffectiveSpaceAgentTemplate('space-manager.default', OWNER, repo);

    expect(effective?.displayName).toBe('Tuned Manager');
    expect(effective?.reminderDefaults?.map((reminder) => reminder.title)).toEqual([
      'Review Space work',
    ]);
  });

  test('a stored user template resolves without built-in extras', () => {
    repo.createOwned(OWNER, { key: 'release.custom', handle: 'release', displayName: 'Release' });

    const effective = resolveEffectiveSpaceAgentTemplate('release.custom', OWNER, repo);

    expect(effective?.displayName).toBe('Release');
    expect(effective?.reminderDefaults).toBeUndefined();
  });

  test('a hidden built-in without an override resolves null', () => {
    repo.hideBuiltInKey(OWNER, 'worker.swe');

    expect(resolveEffectiveSpaceAgentTemplate('worker.swe', OWNER, repo)).toBeNull();
  });

  test('a hidden built-in with an override resolves the override', () => {
    repo.hideBuiltInKey(OWNER, 'worker.swe');
    repo.createOwned(OWNER, { key: 'worker.swe', handle: 'swe', displayName: 'Tuned SWE' });

    expect(resolveEffectiveSpaceAgentTemplate('worker.swe', OWNER, repo)?.displayName).toBe(
      'Tuned SWE'
    );
  });

  test('resolves a pure built-in and nulls an unknown key', () => {
    expect(resolveEffectiveSpaceAgentTemplate('worker.swe', OWNER, repo)?.key).toBe('worker.swe');
    expect(resolveEffectiveSpaceAgentTemplate('missing.custom', OWNER, repo)).toBeNull();
  });

  test('resolves built-ins when no repository is provided', () => {
    expect(resolveEffectiveSpaceAgentTemplate('worker.swe', OWNER)?.key).toBe('worker.swe');
    expect(resolveEffectiveSpaceAgentTemplate('missing.custom', OWNER)).toBeNull();
  });
});

describe('built-in override seeding rollback', () => {
  let db: BunDatabase;
  let repo: SpaceAgentTemplateRepository;
  let manager: SpaceAgentTemplateManager;

  beforeEach(() => {
    db = new BunDatabase(':memory:');
    createSpaceAgentTemplatesTable(db);
    addSpaceAgentTemplateVersion(db);
    createSpaceAgentTemplateVersionSeq(db);
    runMigration238(db);
    runMigration243(db);
    runMigration246(db);
    repo = new SpaceAgentTemplateRepository(db);
    manager = new SpaceAgentTemplateManager(repo, () => BUILT_INS);
    setModelsCache(new Map());
  });

  test('a failed update of a built-in leaves no override row behind', async () => {
    const result = await manager.updateIn(OWNER, 'builtin.default', { displayName: '  ' });

    expect(result.ok).toBe(false);
    expect(repo.getOwned(OWNER, 'builtin.default')).toBeNull();
    expect(manager.listIn(OWNER).some((template) => template.key === 'builtin.default')).toBe(true);
  });

  test('a CAS mismatch on a fresh override rolls the seed back', async () => {
    const result = await manager.casUpdateIn(OWNER, 'builtin.default', { displayName: 'Mine' }, 99);

    expect(result.ok).toBe(true);
    expect(result.value).toBeNull();
    expect(repo.getOwned(OWNER, 'builtin.default')).toBeNull();
    expect(manager.hideBuiltInIn(OWNER, 'builtin.default').ok).toBe(true);
  });

  test('a successful update keeps the seeded override', async () => {
    const result = await manager.updateIn(OWNER, 'builtin.default', { displayName: 'Tuned' });

    expect(result.ok).toBe(true);
    expect(repo.getOwned(OWNER, 'builtin.default')?.displayName).toBe('Tuned');
  });

  test('creating an override with partial fields seeds the built-in defaults', async () => {
    const result = await manager.createIn(OWNER, {
      key: 'builtin.default',
      handle: 'builtin',
      displayName: 'Only Name',
    });

    expect(result.ok).toBe(true);
    const stored = repo.getOwned(OWNER, 'builtin.default');
    expect(stored?.displayName).toBe('Only Name');
    expect(stored?.instructions).toBe('Built-in instructions.');
    expect(manager.getIn(OWNER, 'builtin.default')?.instructions).toBe('Built-in instructions.');
  });

  test('creating an override with full fields replaces the built-in values', async () => {
    const result = await manager.createIn(OWNER, {
      ...fullParams(),
      key: 'builtin.default',
      handle: 'builtin',
    });

    expect(result.ok).toBe(true);
    expect(repo.getOwned(OWNER, 'builtin.default')?.instructions).toBe(
      'Coordinate release checks.'
    );
  });

  test('a failed create on a built-in key leaves no override row behind', async () => {
    const result = await manager.createIn(OWNER, {
      key: 'builtin.default',
      handle: 'builtin',
      displayName: '   ',
    });

    expect(result.ok).toBe(false);
    expect(repo.getOwned(OWNER, 'builtin.default')).toBeNull();
    expect(manager.hideBuiltInIn(OWNER, 'builtin.default').ok).toBe(true);
  });

  test('creating over an existing override still reports a duplicate key', async () => {
    await manager.createIn(OWNER, { key: 'builtin.default', handle: 'builtin', displayName: 'A' });
    const second = await manager.createIn(OWNER, { key: 'builtin.default', handle: 'builtin' });

    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toContain('already exists');
  });
});
