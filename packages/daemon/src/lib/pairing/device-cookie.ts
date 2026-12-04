import type { DeviceKind } from '../../storage/repositories/device-pairing-repository.ts';

export function canUseDeviceCookie(kind: DeviceKind): boolean {
  return kind !== 'daemon';
}
