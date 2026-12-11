import superpipe, { type PipelineAPI } from 'superpipe';
import { isNeoCardWait, type NeoAsk, type NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../drivers/types.ts';

type Step = { todo: NeoTodo; ask: NeoAsk; ref: WorkRef };
type Worker = Step & { steps: NeoTodo[]; waiting: NeoTodo[] };
type Plan = { selected: Worker[]; next: number };

const waitsOnItsOwn = (todo: NeoTodo) => todo.blockedBy === 'waiting' && !isNeoCardWait(todo);

export const planNeoTurnReportSweep = (superpipe({})('neo.turn-report-sweep') as PipelineAPI)
  .input(['candidates', 'cursor'])
  .pipe(
    (candidates: readonly Step[]) => {
      const workers = new Map<string, Worker>();
      for (const step of candidates) {
        const key = JSON.stringify([
          step.ask.sessionId,
          step.ref.adapter,
          step.ref.id,
          step.ref.daemon ?? null,
        ]);
        const worker = workers.get(key) ?? { ...step, steps: [], waiting: [] };
        worker.steps.push(step.todo);
        if (waitsOnItsOwn(step.todo)) worker.waiting.push(step.todo);
        workers.set(key, worker);
      }
      return [...workers.values()];
    },
    'candidates',
    'workers'
  )
  .pipe(
    (workers: readonly Worker[], cursor: number): Plan => {
      const selected: Worker[] = [];
      for (let offset = 0; offset < Math.min(20, workers.length); offset++)
        selected.push(workers[(cursor + offset) % workers.length]);
      return { selected, next: workers.length ? (cursor + selected.length) % workers.length : 0 };
    },
    ['workers', 'cursor'],
    'plan'
  )
  .end('plan') as (candidates: readonly Step[], cursor: number) => Plan;
