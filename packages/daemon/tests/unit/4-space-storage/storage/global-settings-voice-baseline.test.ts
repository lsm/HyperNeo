import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { DEFAULT_GLOBAL_SETTINGS, type VoiceSettings } from '@hyperneo/shared';
import { Database } from '../../../../src/storage/sqlite-compat';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { SettingsRepository } from '../../../../src/storage/repositories/settings-repository';
import { globalSettingsWrites } from '../../../../src/storage/repositories/global-settings-writes';

const loaded: VoiceSettings = {
  enabled: true,
  endpoint: 'https://api.openai.com/v1/audio/transcriptions',
  model: 'whisper-1',
  hasApiKey: true,
  apiKeyEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
};

describe('globalSettingsWrites.apply voice baseline', () => {
  let db: Database;
  let gateway: DbGateway;
  let settings: SettingsRepository;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(
      'CREATE TABLE global_settings (id INTEGER PRIMARY KEY, settings TEXT NOT NULL, updated_at TEXT NOT NULL)'
    );
    gateway = new DbGateway(':memory:', db);
    settings = new SettingsRepository(db);
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  it('writes the draft when the stored voice still matches the baseline', async () => {
    settings.updateGlobalSettings({ voice: { ...loaded, apiKey: 'legacy-inline' } });
    await gateway.call(
      globalSettingsWrites,
      'apply',
      { voice: { ...loaded, model: 'gpt-4o-transcribe' } },
      loaded
    );
    expect(settings.getGlobalSettings().voice?.model).toBe('gpt-4o-transcribe');
  });

  it('refuses a stale draft and leaves the newer voice and other fields alone', async () => {
    settings.updateGlobalSettings({ voice: loaded, autoScroll: true });
    settings.updateGlobalSettings({ voice: { ...loaded, model: 'preset-model' } });
    await expect(
      gateway.call(
        globalSettingsWrites,
        'apply',
        { voice: { ...loaded, enabled: false }, autoScroll: false },
        loaded
      )
    ).rejects.toThrow('voice_changed_since_edit');
    expect(settings.getGlobalSettings()).toMatchObject({
      autoScroll: true,
      voice: { enabled: true, model: 'preset-model' },
    });
  });

  it('refuses a key-only save against a stale baseline', async () => {
    settings.updateGlobalSettings({ voice: { ...loaded, model: 'preset-model' } });
    await expect(
      gateway.call(globalSettingsWrites, 'apply', { voice: { ...loaded, hasApiKey: true } }, loaded)
    ).rejects.toThrow('voice_changed_since_edit');
    expect(settings.getGlobalSettings().voice?.model).toBe('preset-model');
  });

  it('accepts the default voice as the baseline of a fresh install, once', async () => {
    const fresh = DEFAULT_GLOBAL_SETTINGS.voice;
    await gateway.call(globalSettingsWrites, 'apply', { voice: loaded }, fresh);
    expect(settings.getGlobalSettings().voice?.enabled).toBe(true);
    await expect(
      gateway.call(globalSettingsWrites, 'apply', { voice: loaded }, fresh)
    ).rejects.toThrow('voice_changed_since_edit');
  });

  it('keeps writes without a baseline unconditional', async () => {
    settings.updateGlobalSettings({ voice: { ...loaded, model: 'preset-model' } });
    await gateway.call(globalSettingsWrites, 'apply', { voice: loaded });
    expect(settings.getGlobalSettings().voice?.model).toBe('whisper-1');
  });
});
