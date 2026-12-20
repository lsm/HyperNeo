import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { readDesktopAppBuild } from './app-build.ts';
import { liveDesktopTodos, type DesktopTodoRow } from './opt-in.ts';
import { ask } from './target-broker.ts';

export type DesktopTodoEnds = {
  sent: Map<string, number>;
  ended: Set<string>;
  next: number;
  synced: boolean;
};
export const desktopTodoEnds: DesktopTodoEnds = {
  sent: new Map(),
  ended: new Set(),
  next: 0,
  synced: false,
};

export const noteDesktopTodoSent = (todo: string, ends = desktopTodoEnds) => {
  ends.sent.set(todo, ++ends.next);
};

type EndPlan = { ended: [string, number][]; send: boolean; live: string[] };

export const endedDesktopTodos = (
  sent: readonly [string, number][],
  known: readonly string[],
  synced: boolean,
  live: readonly string[]
): EndPlan => {
  const ended = sent.filter(([todo]) => !live.includes(todo));
  const revived = known.some((todo) => live.includes(todo));
  return { ended, send: !synced || revived || ended.length > 0, live: [...live] };
};

async function sendEndTodos(dataDir: string, { ended, send, live }: EndPlan) {
  if (!send) return false;
  if (!(await readDesktopAppBuild(dataDir))?.features.includes('endTodos')) return false;
  const line = await ask(
    join(dataDir, 'desktop/control.sock'),
    { action: 'endTodos', ended: ended.map(([todo]) => todo), todos: live },
    5000
  );
  try {
    return line !== null && JSON.parse(line).ok === true;
  } catch {
    return false;
  }
}

const recordEnds = (ends: DesktopTodoEnds, plan: EndPlan, confirmed: boolean) => {
  if (!confirmed) return [];
  for (const [todo, seq] of plan.ended) {
    if (ends.sent.get(todo) === seq) ends.sent.delete(todo);
    ends.ended.add(todo);
  }
  for (const todo of plan.live) ends.ended.delete(todo);
  ends.synced = true;
  return plan.ended.map(([todo]) => todo);
};

export const endDesktopTodos = (superpipe({})('desktop.endTodos') as PipelineAPI)
  .input(['ends', 'readTodos', 'getSession', 'dataDir'])
  .pipe((ends: DesktopTodoEnds) => [...ends.sent], 'ends', 'sent')
  .pipe((ends: DesktopTodoEnds) => [...ends.ended], 'ends', 'known')
  .pipe((ends: DesktopTodoEnds) => ends.synced, 'ends', 'synced')
  .pipe(
    (sent: unknown[], known: unknown[], synced: boolean, read: () => Promise<DesktopTodoRow[]>) =>
      sent.length || known.length || !synced ? read() : [],
    ['sent', 'known', 'synced', 'readTodos'],
    'rows'
  )
  .pipe(liveDesktopTodos, ['rows', 'getSession'], 'live')
  .pipe(endedDesktopTodos, ['sent', 'known', 'synced', 'live'], 'plan')
  .pipe(sendEndTodos, ['dataDir', 'plan'], 'confirmed')
  .pipe(recordEnds, ['ends', 'plan', 'confirmed'], 'result')
  .endAsync('result') as (
  ends: DesktopTodoEnds,
  readTodos: () => Promise<DesktopTodoRow[]>,
  getSession: (id: string) => { status?: string } | null,
  dataDir: string
) => Promise<string[]>;
