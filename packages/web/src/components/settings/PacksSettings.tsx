import { useState } from 'preact/hooks';
import { NEO_DEFAULT_PACKS } from '@hyperneo/shared/types/settings';
import { globalSettings } from '../../lib/state.ts';
import { updateGlobalSettings } from '../../lib/api-helpers.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmModal } from '../ui/ConfirmModal.tsx';
import { CodingPackSettings } from './CodingPackSettings.tsx';
import { SettingsGroup, SettingsRow, SettingsSection, SettingsToggle } from './SettingsSection.tsx';

type Pack = { id: string; label: string; description: string };

const PACKS: Pack[] = [
  {
    id: 'coding',
    label: 'Coding',
    description: 'Software work in git repositories: pull requests, CI, review and merging.',
  },
  {
    id: 'life-admin',
    label: 'Life admin',
    description: 'Inbox, scheduling, orders, bookings and subscriptions.',
  },
  {
    id: 'model-routing',
    label: 'Automatic model choice',
    description:
      'Picks the app, account and model for each worker, by what is signed in and how much usage is left.',
  },
];
const SET_ELSEWHERE = ['delegation', 'voice', 'computer-use'];

export function PacksSettings() {
  const settings = globalSettings.value;
  const [saving, setSaving] = useState(false);
  const [turningOff, setTurningOff] = useState<Pack | null>(null);
  if (!settings) return null;
  const enabled = settings.neo?.packs ?? NEO_DEFAULT_PACKS;
  const added = enabled
    .filter((id) => !SET_ELSEWHERE.includes(id) && !PACKS.some((pack) => pack.id === id))
    .map((id) => ({ id, label: id, description: 'Added from a file.' }));

  const save = async (id: string, on: boolean) => {
    setSaving(true);
    try {
      const packs = on ? [...enabled, id] : enabled.filter((pack) => pack !== id);
      await updateGlobalSettings({ neo: { ...settings.neo, packs } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to update packs');
    } finally {
      setSaving(false);
      setTurningOff(null);
    }
  };

  return (
    <>
      <SettingsSection
        title="What Neo can take on"
        description="Each pack teaches Neo one kind of work."
      >
        <SettingsGroup>
          {[...PACKS, ...added].map((pack) => (
            <SettingsRow key={pack.id} label={pack.label} description={pack.description}>
              <SettingsToggle
                aria-label={pack.label}
                checked={enabled.includes(pack.id)}
                disabled={saving}
                onChange={(on) => (on ? void save(pack.id, true) : setTurningOff(pack))}
              />
            </SettingsRow>
          ))}
        </SettingsGroup>
      </SettingsSection>
      {enabled.includes('coding') && <CodingPackSettings />}
      <ConfirmModal
        isOpen={turningOff !== null}
        onClose={() => setTurningOff(null)}
        onConfirm={() => turningOff && void save(turningOff.id, false)}
        title={`Turn off ${turningOff?.label ?? 'pack'}?`}
        message="Neo stops using this pack, including for work already under way."
        confirmText="Turn off"
        confirmButtonVariant="danger"
        isLoading={saving}
      />
    </>
  );
}
