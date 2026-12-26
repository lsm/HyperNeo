import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  NEO_PACK_COMPUTER_USE_INSTRUCTIONS,
  NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE,
} from '@hyperneo/prompts';
import type { FallbackModelEntry } from '@hyperneo/shared';
import { getDataDir } from '../../../data-dir.ts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../../../desktop/worker-profile.ts';
import type { NeoPack, NeoPackBrief } from '../../pack-contract.ts';

function orderWindows(): boolean {
  return !existsSync(join(getDataDir(), 'desktop', 'window-order.off'));
}

function guidance(ordered: boolean): string {
  if (ordered) return NEO_PACK_COMPUTER_USE_INSTRUCTIONS;
  return NEO_PACK_COMPUTER_USE_INSTRUCTIONS.split('\n\n')
    .filter((paragraph) => !paragraph.startsWith('Run todos that need the same window'))
    .join('\n\n');
}

export const COMPUTER_USE_PACK_BRIEF: NeoPackBrief = {
  id: 'computer-use',
  describe: 'How Neo routes steps that need this computer to desktop control.',
  get guidance() {
    return guidance(orderWindows());
  },
  alwaysEnabled: true,
};

function briefing(entries: readonly FallbackModelEntry[], ordered: boolean): string {
  const models = entries.map(({ provider, model }) => ({ provider, model }));
  return `${guidance(ordered)}\n\nDesktop Control Models (data):\n${JSON.stringify(models)}`;
}

export function createComputerUsePack(
  desktopModels: () => readonly FallbackModelEntry[] = () => [],
  ordered: () => boolean = orderWindows
): NeoPack {
  return {
    ...COMPUTER_USE_PACK_BRIEF,
    get guidance() {
      return guidance(ordered());
    },
    instructions: () => briefing(desktopModels(), ordered()),
    workerTemplate: (todo) =>
      todo.desktopApps?.length && todo.named?.desktopControl !== false
        ? DESKTOP_WORKER_TEMPLATE_KEY
        : undefined,
    workerTemplateBrief: (todo) =>
      [
        todo.doneWhen && `Finish when ${todo.doneWhen}`,
        todo.report && `Latest worker report:\n${todo.report}`,
        todo.instruction,
      ]
        .filter(Boolean)
        .join('\n\n'),
    workerContext: (todo) =>
      todo.desktopApps?.length && todo.named?.desktopControl !== false
        ? NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE
        : null,
  };
}
