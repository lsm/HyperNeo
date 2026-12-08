import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';
import { Logger } from '../logger.ts';
import { type NeoAttentionEvent, neoAttentionUuid } from './attention/decide.ts';

export const STALLED_ASK_AFTER_MS = 2 * 60 * 60 * 1000;
const log = new Logger('neo-stalled-asks');
type StalledAsk = { id: string; title: string; updatedAt: number };
type Store = Pick<NeoMatterRepository, 'listStalledMatters'>;
type Tell = (event: NeoAttentionEvent, now: number) => Promise<unknown>;

const neoStalledAskEvent = (ask: StalledAsk): NeoAttentionEvent => ({
  kind: 'ask.idle',
  subject: { type: 'ask', id: ask.id },
  since: ask.updatedAt,
  identityText: `Ask: ${ask.title} (${ask.id})\nThis ask has nothing in progress. Add the next todo, or settle it.`,
  facts: {
    text: `Matter: ${ask.title} (${ask.id})\nThis matter has nothing in progress. Add the next todo, or settle it.`,
  },
});

export const neoLegacyFinishedAskUuids = ({
  id,
  title,
  since,
}: {
  id: string;
  title: string;
  since: number;
}) =>
  [0, 1].map((step) =>
    neoAttentionUuid(
      { kind: 'ask.finished', subject: { type: 'ask', id }, since, facts: {} },
      step,
      `Ask: ${title} (${id})\nAll todos are finished: write the outcome with neo.matter.settle, or add the next todo.`
    )
  );

export const wakeStalledAsks = (superpipe({})('neo-stalled-ask-wake') as PipelineAPI)
  .input(['store', 'tell', 'now'])
  .pipe(
    (store: Store, now: number) =>
      store.listStalledMatters(now - STALLED_ASK_AFTER_MS, false, 'idle'),
    ['store', 'now'],
    'asks'
  )
  .pipe(
    async (asks: StalledAsk[], tell: Tell, now: number) => {
      for (const ask of asks) {
        try {
          await tell(neoStalledAskEvent(ask), now);
        } catch (error) {
          log.warn(`Stalled ask ${ask.id} wake pending`, error);
        }
      }
    },
    ['asks', 'tell', 'now'],
    'result'
  )
  .endAsync('result') as (store: Store, tell: Tell, now: number) => Promise<void>;
