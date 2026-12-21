import { neoWorkerPermissionMode } from '@hyperneo/shared/types/settings';
import {
  PERMISSION_MODE_LABELS,
  WORKER_SANDBOX_LABELS,
} from '@hyperneo/shared/types/permission-labels';
import { navigateToSettings } from '../../lib/router.ts';
import { globalSettings } from '../../lib/state.ts';
import { Button } from '../ui/Button.tsx';
import { ModelsSettings } from './ModelsSettings.tsx';
import { NeoMutedSessionsSettings } from './NeoMutedSessionsSettings.tsx';
import { NeoRulesSettings } from './NeoRulesSettings.tsx';
import { NeoTodoLimitsSettings } from './NeoTodoLimitsSettings.tsx';
import { DelegationSettings } from './PackSettings.tsx';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsSection.tsx';

function NeoRelatedSettings() {
  const settings = globalSettings.value;
  const permission = neoWorkerPermissionMode(settings?.neo);
  const unset = settings?.neo?.workerPermissionMode ? '' : ' (default)';
  return (
    <SettingsSection title="Related settings">
      <SettingsGroup>
        <SettingsRow
          label="Workers Neo starts"
          description={`Claude worker permission: ${PERMISSION_MODE_LABELS[permission]}${unset} · Worker sandbox: ${WORKER_SANDBOX_LABELS[settings?.workerSandbox ?? 'off']}`}
        >
          <Button variant="secondary" size="sm" onClick={() => navigateToSettings('sessions')}>
            Sessions & Clients →
          </Button>
        </SettingsRow>
        <SettingsRow
          label="Coding pack"
          description="Watched repositories, merge rules, review reminders and GitHub checks"
        >
          <Button variant="secondary" size="sm" onClick={() => navigateToSettings('coding-pack')}>
            Coding pack settings →
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </SettingsSection>
  );
}

export function NeoModelSettings() {
  return (
    <>
      <ModelsSettings neoOnly />
      <div class="mt-4">
        <NeoRulesSettings />
      </div>
      <div class="mt-4">
        <DelegationSettings />
      </div>
      <div class="mt-4">
        <NeoTodoLimitsSettings />
      </div>
      <NeoMutedSessionsSettings />
      <NeoRelatedSettings />
    </>
  );
}
