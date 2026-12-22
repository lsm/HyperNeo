import { DriverHealthSettings } from './DriverHealthSettings.tsx';
import { SessionPermissionRow, SettingSourcesSettings } from './HyperNeoSessionSettings.tsx';
import { ModelsSettings } from './ModelsSettings.tsx';
import { DesktopObservationRow, WorkerRows } from './NeoWorkerPermissionSettings.tsx';

export function SessionsHarnessSettings() {
  return (
    <ModelsSettings
      sessionRows={<SessionPermissionRow />}
      workerRows={<WorkerRows />}
      desktopRows={<DesktopObservationRow />}
      advanced={<SettingSourcesSettings />}
    >
      <DriverHealthSettings />
    </ModelsSettings>
  );
}
