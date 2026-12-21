import { canonicalThinkingLevel, storedThinking } from '../../lib/thinking-level-write.ts';
import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';
import { neoStandingRules, type NeoModelPreference } from '@hyperneo/shared/types/settings';
import { canonicalJson } from '../../lib/agent/prompt-comparison.ts';
import { keepNeoOwnedSettings } from '../../lib/global-settings-patch.ts';
import { planNeoModelChain } from '../../lib/neo/model-chain.ts';
import { neoModelCompaction } from '../../lib/neo/session-policy.ts';
import { planNeoRuleEdit, planNeoRuleSources } from '../../lib/neo/saved-rules.ts';
import { planNeoSessionMutes } from '../../lib/neo/session-watch.ts';
import { getNeoPackPreference } from '../../lib/neo/preferences.ts';
import { voiceProviderPreset } from '../../lib/voice/provider-presets.ts';
import { voiceParts } from '../../lib/voice/voice-parts.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import { SettingsRepository } from './settings-repository.ts';

type Patch = Partial<GlobalSettings>;
export type GlobalSettingsRollback = { before: Patch; after: Patch };
export type GlobalSettingsCommit = GlobalSettingsRollback & { settings: GlobalSettings };
export const VOICE_CHANGED_SINCE_EDIT = 'voice_changed_since_edit';

function voiceSeenByForm(voice: VoiceSettings | null | undefined): string {
  if (!voice) return canonicalJson(null);
  const { apiKey, hostKey: _omitHostKey, ...rest } = voice;
  return canonicalJson({ ...rest, hasApiKey: rest.hasApiKey ?? !!apiKey?.trim() });
}

function selectedSettings(settings: GlobalSettings, patch: Patch): Patch {
  return Object.fromEntries(
    Object.keys(patch).map((key) => [key, settings[key as keyof GlobalSettings]])
  );
}

class GlobalSettingsWriter extends SettingsRepository {
  readDriverHealth() {
    return this.getGlobalSettings().driverHealth ?? {};
  }

  driverHealth(id: string, health: NonNullable<GlobalSettings['driverHealth']>[string]) {
    this.driverHealths({ [id]: health });
  }

  driverHealths(health: NonNullable<GlobalSettings['driverHealth']>) {
    super.updateGlobalSettings({ driverHealth: { ...this.readDriverHealth(), ...health } });
  }

  neoPreferences(write: NeoModelPreference): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    const { fallbacks, ...preferences } = planNeoModelChain(neo?.preferences, write);
    const keepCompaction = <T extends NonNullable<NeoModelPreference['fallbacks']>[number]>(
      entry: T
    ): T => {
      const compaction = entry.compaction ?? neoModelCompaction(neo?.preferences, entry);
      return {
        ...entry,
        compaction: compaction && Object.keys(compaction).length ? compaction : undefined,
      };
    };
    return super.updateGlobalSettings({
      neo: {
        ...neo,
        preferences: {
          ...canonicalThinkingLevel(keepCompaction(preferences)),
          ...(fallbacks === undefined
            ? {}
            : {
                fallbacks: fallbacks.map((entry) =>
                  canonicalThinkingLevel(keepCompaction(entry), storedThinking)
                ),
              }),
        },
      },
    });
  }

  neoFrontModel(write: NeoModelPreference): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    const { fallbacks, ...model } = planNeoModelChain(neo?.front?.model, write);
    return super.updateGlobalSettings({
      neo: {
        ...neo,
        front: {
          ...neo?.front,
          model: {
            ...canonicalThinkingLevel(model),
            ...(fallbacks === undefined
              ? {}
              : {
                  fallbacks: fallbacks.map((entry) =>
                    canonicalThinkingLevel(entry, storedThinking)
                  ),
                }),
          },
        },
      },
    });
  }

  neoFront(enabled: boolean): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    return super.updateGlobalSettings({
      neo: { ...neo, front: { ...neo?.front, enabled } },
    });
  }

  neoMute(key: string, muted: boolean): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    return super.updateGlobalSettings({
      neo: { ...neo, mutedSessions: planNeoSessionMutes(neo?.mutedSessions ?? [], key, muted) },
    });
  }

  neoRules(
    edit: { add?: readonly string[]; remove?: readonly string[] },
    approval?: { sessionId: string; messageId: string }
  ) {
    const neo = this.getGlobalSettings().neo;
    const plan = planNeoRuleEdit(neoStandingRules(neo), edit);
    if ('reason' in plan) return plan;
    return {
      value: super.updateGlobalSettings({
        neo: {
          ...neo,
          standingRules: plan.value,
          ...(approval || neo?.standingRuleSources
            ? {
                standingRuleSources: planNeoRuleSources(
                  plan.value,
                  neo?.standingRuleSources,
                  edit.add,
                  approval
                ),
              }
            : {}),
        },
      }),
    };
  }

  apply(updates: Patch, voiceBaseline?: VoiceSettings | null): GlobalSettingsCommit {
    const current = this.getGlobalSettings();
    if (
      voiceBaseline !== undefined &&
      voiceSeenByForm(current.voice) !== voiceSeenByForm(voiceBaseline)
    )
      throw new Error(VOICE_CHANGED_SINCE_EDIT);
    const patch = keepNeoOwnedSettings(updates, current);
    const settings = super.updateGlobalSettings(patch);
    return {
      settings,
      before: selectedSettings(current, patch),
      after: selectedSettings(this.getGlobalSettings(), patch),
    };
  }

  rollback({ before, after }: GlobalSettingsRollback): void {
    const current = this.getGlobalSettings();
    const expected = keepNeoOwnedSettings(after, current);
    const inverse: Patch = Object.fromEntries(
      Object.entries(before).filter(
        ([key]) =>
          canonicalJson(current[key as keyof GlobalSettings]) ===
          canonicalJson(expected[key as keyof GlobalSettings])
      )
    );
    if (Object.hasOwn(inverse, 'neo')) {
      const neo = keepNeoOwnedSettings({ neo: inverse.neo ?? {} }, current).neo;
      inverse.neo = Object.keys(neo ?? {}).length ? neo : inverse.neo;
    }
    if (Object.keys(inverse).length)
      super.updateGlobalSettings(keepNeoOwnedSettings(inverse, current));
  }
}

export const globalSettingsWrites = defineRepositoryOp(
  'settings.global.write',
  'write',
  GlobalSettingsWriter,
  [
    'apply',
    'rollback',
    'neoPreferences',
    'neoMute',
    'neoFront',
    'neoFrontModel',
    'neoRules',
    'driverHealth',
    'driverHealths',
    'readDriverHealth',
  ]
);

const hostOf = (address: string | undefined) =>
  address && URL.canParse(address) ? new URL(address).host : undefined;

class VoicePresetWriter extends SettingsRepository {
  constructor(
    private database: Database,
    reactiveDb?: ReactiveDatabase
  ) {
    super(database, reactiveDb);
  }

  applyProviderPreset() {
    const row = getNeoPackPreference(
      this.database,
      'voice',
      { kind: 'global', key: '' },
      'provider'
    );
    const preset = voiceProviderPreset(row?.value);
    if (!row || !preset) return { reason: 'provider_not_chosen' as const };
    const voice = this.getGlobalSettings().voice;
    const saved = voiceParts(voice);
    const { provider, parts } = preset;
    if (canonicalJson(saved) === canonicalJson(parts))
      return { value: { provider, settings: null } };
    if (
      voice?.apiKey?.trim() &&
      hostOf(saved.recorded?.endpoint) !== hostOf(parts.recorded.endpoint)
    )
      return { reason: 'legacy_key_host_changed' as const };
    const written = this.globalSettingsWrittenSecond();
    if (written !== null && written >= Math.floor(row.setAt / 1000))
      return { reason: 'settings_changed_since_answer' as const };
    const next = {
      ...(voice ?? { enabled: false }),
      ...parts,
      endpoint: parts.recorded.endpoint,
      model: parts.recorded.model,
      streamEndpoint: parts.live.endpoint,
      streamProtocol: parts.live.provider,
    };
    return { value: { provider, settings: this.updateGlobalSettings({ voice: next }) } };
  }

  setPart(setting: VoicePartSetting) {
    const row = getNeoPackPreference(this.database, 'voice', { kind: 'global', key: '' }, setting);
    const value = typeof row?.value === 'string' ? row.value.trim() : '';
    if (!row || !value) return { reason: 'value_not_chosen' as const };
    const voice = this.getGlobalSettings().voice;
    const parts = voiceParts(voice);
    const name = setting === 'recordedModel' ? 'recorded' : 'speech';
    const part = parts[name];
    if (!part?.endpoint) return { reason: 'part_not_configured' as const };
    const field = setting === 'speechVoice' ? 'voice' : 'model';
    if ((part as { model?: string; voice?: string })[field] === value)
      return { value: { settings: null } };
    const written = this.globalSettingsWrittenSecond();
    if (written !== null && written >= Math.floor(row.setAt / 1000))
      return { reason: 'settings_changed_since_answer' as const };
    const next = {
      ...voice!,
      [name]: { ...part, [field]: value },
      ...(name === 'recorded' ? { model: value } : {}),
    };
    return { value: { settings: this.updateGlobalSettings({ voice: next }) } };
  }
}

export type VoicePartSetting = 'recordedModel' | 'speechModel' | 'speechVoice';

export const voiceProviderPresetWrites = defineRepositoryOp(
  'settings.voice.providerPreset',
  'write',
  VoicePresetWriter,
  ['applyProviderPreset', 'setPart']
);
