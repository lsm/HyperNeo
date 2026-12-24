import { DevicesSettings } from './DevicesSettings.tsx';
import { RelaySettings } from './RelaySettings.tsx';
import { RemoteDaemonsSettings } from './RemoteDaemonsSettings.tsx';

export function DevicesPage() {
  return (
    <DevicesSettings>
      <RelaySettings />
      <RemoteDaemonsSettings />
    </DevicesSettings>
  );
}
