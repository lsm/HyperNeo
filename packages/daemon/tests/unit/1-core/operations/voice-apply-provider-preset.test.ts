import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { SettingsRepository } from '../../../../src/storage/repositories/settings-repository.ts';
import { createNeoPackPreferencesTable } from '../../../../src/storage/schema/m426-neo-pack-preferences.ts';
import { createVoicePresetOperation } from '../../../../src/lib/voice/apply-preset-operation.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createVoicePack } from '../../../../src/lib/neo/packs/voice/pack.ts';
import { neoSettingsPackBriefs } from '../../../../src/lib/neo/packs/index.ts';

const caller = {
  source: 'mcp' as const,
  role: 'neo' as const,
  sessionId: 'neo:fixture',
};
const second = (iso: string) => iso.replace('T', ' ').replace('Z', '');
const saved: VoiceSettings = {
  enabled: true,
  mode: 'streaming',
  endpoint: 'https://whisper.example/v1/audio/transcriptions',
  model: 'whisper-1',
  hasApiKey: true,
  apiKeyEndpoint: 'https://whisper.example/v1/audio/transcriptions',
  allowPrivateNetwork: true,
};
const openai = {
  recorded: {
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'gpt-4o-transcribe',
  },
  live: {
    provider: 'openai-realtime',
    endpoint: 'wss://api.openai.com/v1/realtime',
  },
  speech: {
    provider: 'openai',
    endpoint: 'https://api.openai.com',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
  },
};

describe('voice.applyProviderPreset', () => {
  let db: Database;
  let gateway: DbGateway;
  let settings: SettingsRepository;
  let published: GlobalSettings[];
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(
      'CREATE TABLE global_settings (id INTEGER PRIMARY KEY, settings TEXT NOT NULL, updated_at TEXT NOT NULL)'
    );
    createNeoPackPreferencesTable(db);
    gateway = new DbGateway(':memory:', db);
    settings = new SettingsRepository(db);
    published = [];
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  const writeSettings = (patch: Partial<GlobalSettings>, at: string) => {
    settings.updateGlobalSettings(patch);
    db.prepare('UPDATE global_settings SET updated_at = ? WHERE id = 1').run(second(at));
  };
  const choose = (value: string, at: string) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO neo_pack_preferences
          (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
          VALUES ('voice', 'global', '', 'provider', ?, 'human', ?)`
      )
      .run(JSON.stringify(value), Date.parse(at));
  const updatedAt = () =>
    (
      db.prepare('SELECT updated_at FROM global_settings WHERE id = 1').get() as {
        updated_at: string;
      }
    ).updated_at;
  const apply = async () => {
    const registry = createOperationRegistry([
      createVoicePresetOperation(gateway, (value) => published.push(value)),
    ]);
    const result = await invokeOperation(registry, 'voice.applyProviderPreset', {}, caller);
    expect(result.kind).toBe('completed');
    return result.kind === 'completed' ? result.value : result;
  };

  test('refuses provider_not_chosen without a recorded provider row', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    expect(await apply()).toEqual({
      accepted: false,
      reason: 'provider_not_chosen',
    });
    choose('elevenlabs', '2026-11-28T10:00:05Z');
    expect(await apply()).toEqual({
      accepted: false,
      reason: 'provider_not_chosen',
    });
    expect(settings.getGlobalSettings().voice).toEqual(saved);
    expect(published).toEqual([]);
  });

  test('fills the three parts, keeps every other voice field and publishes once', async () => {
    writeSettings({ voice: saved, autoScroll: false }, '2026-11-28T10:00:00Z');
    choose('openai', '2026-11-28T10:00:05Z');
    expect(await apply()).toEqual({
      accepted: true,
      provider: 'openai',
      changed: true,
    });
    const after = settings.getGlobalSettings();
    expect(after.voice).toEqual({
      ...saved,
      ...openai,
      endpoint: openai.recorded.endpoint,
      model: openai.recorded.model,
      streamEndpoint: openai.live.endpoint,
      streamProtocol: 'openai-realtime',
    });
    expect(after.autoScroll).toBe(false);
    expect(published.map((value) => value.voice)).toEqual([after.voice]);
  });

  test('derives the preset from the row the transaction reads', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    choose('openai', '2026-11-28T10:00:05Z');
    choose('deepgram', '2026-11-28T10:00:09Z');
    expect(await apply()).toEqual({
      accepted: true,
      provider: 'deepgram',
      changed: true,
    });
    expect(settings.getGlobalSettings().voice).toMatchObject({
      recorded: {
        provider: 'deepgram',
        endpoint: 'https://api.deepgram.com/v1/listen',
      },
      live: { provider: 'deepgram' },
      speech: { provider: 'deepgram', endpoint: 'https://api.deepgram.com' },
    });
  });

  test('refuses legacy_key_host_changed while a legacy inline key would move hosts', async () => {
    const legacy = { ...saved, apiKey: 'legacy-inline' };
    writeSettings({ voice: legacy }, '2026-11-28T10:00:00Z');
    choose('openai', '2026-11-28T10:00:05Z');
    expect(await apply()).toEqual({
      accepted: false,
      reason: 'legacy_key_host_changed',
    });
    expect(settings.getGlobalSettings().voice).toEqual(legacy);
    writeSettings({ voice: saved }, '2026-11-28T10:00:01Z');
    expect(await apply()).toMatchObject({ accepted: true, changed: true });
  });

  test('refuses settings_changed_since_answer for a later edit or one in the same second', async () => {
    choose('openai', '2026-11-28T10:00:05.200Z');
    writeSettings({ voice: saved }, '2026-11-28T10:00:07Z');
    expect(await apply()).toEqual({
      accepted: false,
      reason: 'settings_changed_since_answer',
    });
    writeSettings({ voice: saved }, '2026-11-28T10:00:05Z');
    expect(await apply()).toEqual({
      accepted: false,
      reason: 'settings_changed_since_answer',
    });
    expect(settings.getGlobalSettings().voice).toEqual(saved);
    choose('openai', '2026-11-28T10:00:06Z');
    expect(await apply()).toMatchObject({ accepted: true, changed: true });
  });

  test('a second run is a no-op, even after an unrelated settings write', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    choose('openai', '2026-11-28T10:00:05Z');
    await apply();
    writeSettings({ autoScroll: true }, '2026-11-28T10:00:30Z');
    expect(await apply()).toEqual({
      accepted: true,
      provider: 'openai',
      changed: false,
    });
    expect(updatedAt()).toBe('2026-11-28 10:00:30');
    expect(published).toHaveLength(1);
  });

  test('the voice pack is always enabled and declares the provider enum', () => {
    expect(neoSettingsPackBriefs({ packs: [] }).map((brief) => brief.id)).toContain('voice');
    const pack = createVoicePack();
    expect(pack.preferences?.provider).toMatchObject({
      scope: 'global',
      type: { kind: 'enum', values: ['openai', 'deepgram'] },
    });
    expect(pack.instructions()).toContain('voice.applyProviderPreset');
  });
});
