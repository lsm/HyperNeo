import type { NeoAskEntry, NeoQuestionEntry } from '@hyperneo/shared/types/neo-ask';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import { NeoHumanQueue } from '../NeoHumanQueue.tsx';
import { testAskEntry } from './neo-test-views.ts';

afterEach(cleanup);

const question = (i: number) =>
  ({
    id: `q${i}`,
    askId: `card-${i}`,
    text: `Question ${i}`,
    kind: 'reply',
    options: null,
    multiple: false,
    noLabel: null,
    yesLabel: null,
    todos: [],
    state: 'open',
    answer: null,
    answeredBy: null,
    answeredAt: null,
    retiredReason: null,
    replacedBy: null,
    createdAt: 1,
  }) as NeoQuestionEntry & { askId: string };

describe('NeoHumanQueue card loading', () => {
  it('shows 200 cards whose details arrive separately without re-rendering the list per arrival', async () => {
    const count = 200;
    const summaries = Array.from({ length: count }, (_, i) => ({
      ...testAskEntry(`card-${i}`, `Card ${i}`),
      summary: {},
    })) as unknown as NeoAskEntry[];
    let cardRenders = 0;
    const view = render(
      <NeoHumanQueue
        queue={{
          items: Array.from({ length: count }, (_, i) => ({
            step: 'you' as const,
            askId: `card-${i}`,
            questionId: `q${i}`,
            text: `Question ${i}`,
            todos: [],
          })),
          counts: Object.fromEntries(
            Array.from({ length: count }, (_, i) => [
              `card-${i}`,
              { you: 1, working: 0, waiting: 0, held: 0 },
            ])
          ),
        }}
        entries={summaries}
        onHold={() => {}}
        onAnswer={() => {}}
        onLoadDetails={(id) =>
          new Promise((resolve) =>
            setTimeout(
              () => {
                const i = Number(id.slice('card-'.length));
                resolve(testAskEntry(id, `Card ${i}`, { questions: [question(i)] }));
              },
              Number(id.slice('card-'.length)) % 4
            )
          )
        }
        renderAsk={(entry) => {
          cardRenders++;
          return <article data-card={entry.ask.id} />;
        }}
      />
    );
    await waitFor(() => expect(view.container.querySelectorAll('[data-card]')).toHaveLength(count));
    expect(cardRenders).toBeLessThan(count * 5);
  });
});
