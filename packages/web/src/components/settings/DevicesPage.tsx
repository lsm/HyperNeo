import { DevicesSettings } from './DevicesSettings.tsx';
import { RemoteDaemonsSettings } from './RemoteDaemonsSettings.tsx';

export function DevicesPage() {
  return (
    <DevicesSettings>
      <RemoteDaemonsSettings />
    </DevicesSettings>
  );
}
