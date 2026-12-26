import type { DaemonExtensionModule } from '../../daemon/src/lib/extensions/contract.ts';
import { createSpaceDaemonExtension } from './daemon-extension.ts';
import { SPACE_STORAGE } from './storage/schema-extension.ts';

export const spaceDaemonModule = {
  schema: SPACE_STORAGE,
  create: createSpaceDaemonExtension,
} satisfies DaemonExtensionModule;

export type SpaceDaemonModule = typeof spaceDaemonModule;
