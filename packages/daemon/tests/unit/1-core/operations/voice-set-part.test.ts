import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { SettingsRepository } from '../../../../src/storage/repositories/settings-repository.ts';
import { createNeoPackPreferencesTable } from '../../../../src/storage/schema/m426-neo-pack-preferences.ts';
import { createVoiceSetPartOperation } from '../../../../src/lib/voice/set-part-operation.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createVoicePack } from '../../../../src/lib/neo/packs/voice/pack.ts';

const caller = {
  source: 'mcp' as const,
  role: 'neo' as const,
  sessionId: 'neo:fixture',
};
const second = (iso: string) => iso.replace('T', ' ').replace('Z', '');
const saved: VoiceSettings = {
  enabled: true,
  mode: 'streaming',
  endpoint: 'https://api.openai.com/v1/audio/transcriptions',
  model: 'gpt-4o-transcribe',
  hasApiKey: true,
  apiKeyEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
  recorded: {
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'gpt-4o-transcribe',
  },
  live: { provider: 'openai-realtime', endpoint: 'wss://api.openai.com/v1/realtime' },
  speech: {
    provider: 'openai',
    endpoint: 'https://api.openai.com',
    model: 'gpt-4o-mini-tts',
    voice: 'alloy',
  },
};

describe('voice.setPart', () => {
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
  const choose = (key: string, value: string, at: string) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO neo_pack_preferences
          (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
          VALUES ('voice', 'global', '', ?, ?, 'human', ?)`
      )
      .run(key, JSON.stringify(value), Date.parse(at));
  const updatedAt = () =>
    (
      db.prepare('SELECT updated_at FROM global_settings WHERE id = 1').get() as {
        updated_at: string;
      }
    ).updated_at;
  const setPart = async (setting: string) => {
    const registry = createOperationRegistry([
      createVoiceSetPartOperation(gateway, (value) => published.push(value)),
    ]);
    const result = await invokeOperation(registry, 'voice.setPart', { setting }, caller);
    expect(result.kind).toBe('completed');
    return result.kind === 'completed' ? result.value : result;
  };

  test('refuses value_not_chosen without a recorded, non-empty row', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: false,
      reason: 'value_not_chosen',
    });
    choose('speechVoice', '  ', '2026-11-28T10:00:05Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: false,
      reason: 'value_not_chosen',
    });
    expect(settings.getGlobalSettings().voice).toEqual(saved);
    expect(published).toEqual([]);
  });

  test('sets the speech voice the human chose and keeps every other field', async () => {
    writeSettings({ voice: saved, autoScroll: false }, '2026-11-28T10:00:00Z');
    choose('speechVoice', 'verse', '2026-11-28T10:00:05Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: true,
      setting: 'speechVoice',
      changed: true,
    });
    const after = settings.getGlobalSettings();
    expect(after.voice).toEqual({ ...saved, speech: { ...saved.speech, voice: 'verse' } });
    expect(after.autoScroll).toBe(false);
    expect(published.map((value) => value.voice)).toEqual([after.voice]);
  });

  test('sets the speech model', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    choose('speechModel', 'tts-1-hd', '2026-11-28T10:00:05Z');
    expect(await setPart('speechModel')).toMatchObject({ accepted: true, changed: true });
    expect(settings.getGlobalSettings().voice?.speech).toEqual({
      ...saved.speech,
      model: 'tts-1-hd',
    });
  });

  test('sets the recorded model and mirrors it into the legacy model field', async () => {
    const legacy: VoiceSettings = {
      enabled: true,
      endpoint: 'https://whisper.example/v1/audio/transcriptions',
      model: 'whisper-1',
    };
    writeSettings({ voice: legacy }, '2026-11-28T10:00:00Z');
    choose('recordedModel', 'large-v3', '2026-11-28T10:00:05Z');
    expect(await setPart('recordedModel')).toMatchObject({ accepted: true, changed: true });
    expect(settings.getGlobalSettings().voice).toEqual({
      ...legacy,
      model: 'large-v3',
      recorded: {
        provider: 'openai',
        endpoint: 'https://whisper.example/v1/audio/transcriptions',
        model: 'large-v3',
      },
    });
  });

  test('refuses part_not_configured when the part has no address', async () => {
    const { speech: _speech, ...noSpeech } = saved;
    writeSettings({ voice: noSpeech }, '2026-11-28T10:00:00Z');
    choose('speechVoice', 'verse', '2026-11-28T10:00:05Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: false,
      reason: 'part_not_configured',
    });
    expect(settings.getGlobalSettings().voice).toEqual(noSpeech);
  });

  test('refuses settings_changed_since_answer for a later edit or one in the same second', async () => {
    choose('speechVoice', 'verse', '2026-11-28T10:00:05.200Z');
    writeSettings({ voice: saved }, '2026-11-28T10:00:05Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: false,
      reason: 'settings_changed_since_answer',
    });
    expect(settings.getGlobalSettings().voice).toEqual(saved);
    choose('speechVoice', 'verse', '2026-11-28T10:00:06Z');
    expect(await setPart('speechVoice')).toMatchObject({ accepted: true, changed: true });
  });

  test('a second run is a no-op, even after an unrelated settings write', async () => {
    writeSettings({ voice: saved }, '2026-11-28T10:00:00Z');
    choose('speechVoice', 'verse', '2026-11-28T10:00:05Z');
    await setPart('speechVoice');
    writeSettings({ autoScroll: true }, '2026-11-28T10:00:30Z');
    expect(await setPart('speechVoice')).toEqual({
      accepted: true,
      setting: 'speechVoice',
      changed: false,
    });
    expect(updatedAt()).toBe('2026-11-28 10:00:30');
    expect(published).toHaveLength(1);
  });

  test('the voice pack declares the three part settings as text', () => {
    const pack = createVoicePack();
    for (const key of ['recordedModel', 'speechModel', 'speechVoice'])
      expect(pack.preferences?.[key]).toMatchObject({ scope: 'global', type: { kind: 'text' } });
    expect(pack.instructions()).toContain('voice.setPart');
  });
});
