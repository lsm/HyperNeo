import type { GlobalSettings, VoiceSettings } from '@hyperneo/shared';
import { neoStandingRules, type NeoModelPreference } from '@hyperneo/shared/types/settings';
import { canonicalJson } from '../../lib/agent/prompt-comparison.ts';
import { keepNeoOwnedSettings } from '../../lib/global-settings-patch.ts';
import { planNeoRuleEdit, planNeoRuleSources } from '../../lib/neo/saved-rules.ts';
import { planNeoSessionMutes } from '../../lib/neo/session-watch.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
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
    super.updateGlobalSettings({ driverHealth: { ...this.readDriverHealth(), [id]: health } });
  }

  neoPreferences(preferences: NeoModelPreference): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    const fallbacks = preferences.fallbacks ?? neo?.preferences?.fallbacks;
    return super.updateGlobalSettings({
      neo: {
        ...neo,
        preferences: { ...preferences, ...(fallbacks === undefined ? {} : { fallbacks }) },
      },
    });
  }

  neoFrontModel(model: NeoModelPreference): GlobalSettings {
    const neo = this.getGlobalSettings().neo;
    const fallbacks = model.fallbacks ?? neo?.front?.model?.fallbacks;
    return super.updateGlobalSettings({
      neo: {
        ...neo,
        front: {
          ...neo?.front,
          model: { ...model, ...(fallbacks === undefined ? {} : { fallbacks }) },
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
    'readDriverHealth',
  ]
);
