import type { WorkAdapterTraits } from '../../../daemon/src/storage/schema/extensions.ts';

export const SPACE_ADAPTER_ID = 'space';

export const SPACE_ADAPTER_TRAITS: WorkAdapterTraits = {
  directInput: true,
  reportTool: true,
  workerName: (title) => title.replace(/^#\d+ /, ''),
};
