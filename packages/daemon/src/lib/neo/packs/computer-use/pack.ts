import {
  NEO_PACK_COMPUTER_USE_INSTRUCTIONS,
  NEO_PACK_COMPUTER_USE_WORKER_GUIDANCE,
} from '@hyperneo/prompts';
import type { FallbackModelEntry } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoPack, NeoPackBrief } from '../../pack-contract.ts';
import { DESKTOP_WORKER_TEMPLATE_KEY } from '../../../desktop/worker-profile.ts';

export const COMPUTER_USE_PACK_BRIEF: NeoPackBrief = {
  id: 'computer-use',
  describe: 'How Neo routes steps that need this computer to desktop control.',
  guidance: NEO_PACK_COMPUTER_USE_INSTRUCTIONS,
  alwaysEnabled: true,
};

const briefing = (superpipe({})('computer-use.briefing') as PipelineAPI)
  .input('entries')
  .pipe(
    (entries: readonly FallbackModelEntry[]) => {
      const models = entries.map(({ provider, model }) => ({ provider, model }));
      return `${NEO_PACK_COMPUTER_USE_INSTRUCTIONS}\n\nDesktop Control Models (data):\n${JSON.stringify(models)}`;
    },
    'entries',
    'text'
  )
  .end('text') as (entries: readonly FallbackModelEntry[]) => string;

export function createComputerUsePack(
  desktopModels: () => readonly FallbackModelEntry[] = () => []
): NeoPack {
  return {
    ...COMPUTER_USE_PACK_BRIEF,
    instructions: () => briefing(desktopModels()),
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
