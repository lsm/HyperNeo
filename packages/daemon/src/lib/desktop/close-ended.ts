import { createConnection } from 'node:net';
import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { liveDesktopTodos, type DesktopTodoRow } from './opt-in.ts';

export type DesktopSweepReply = {
  ok: boolean;
  result?: {
    closed?: number;
    seen?: number;
    browsers?: Record<string, { running?: number; seen?: number; skipped?: number }>;
  };
  error?: string;
};

async function sendCloseEnded(dataDir: string, todos: string[]) {
  const client = createConnection({
    path: join(dataDir, 'desktop/control.sock'),
    signal: AbortSignal.timeout(105_000),
  });
  client.once('connect', () =>
    client.write(`${JSON.stringify({ action: 'closeEnded', todos })}\n`)
  );
  try {
    let text = '';
    for await (const chunk of client) {
      text += chunk.toString();
      if (text.includes('\n')) return JSON.parse(text.slice(0, text.indexOf('\n')));
      if (text.length > 4096) throw new Error('Desktop host reply too large.');
    }
    throw new Error('Desktop host closed without a reply.');
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? ''))
      return { ok: false, error: 'desktop_app_not_connected' };
    throw error;
  } finally {
    client.destroy();
  }
}

export const closeEndedDesktopTabs = (superpipe({})('desktop-close-ended') as PipelineAPI)
  .input(['readTodos', 'getSession', 'dataDir'])
  .pipe((readTodos: () => Promise<DesktopTodoRow[]>) => readTodos(), 'readTodos', 'rows')
  .pipe(liveDesktopTodos, ['rows', 'getSession'], 'todos')
  .pipe(sendCloseEnded, ['dataDir', 'todos'], 'reply')
  .endAsync('reply') as (
  readTodos: () => Promise<DesktopTodoRow[]>,
  getSession: (id: string) => { status?: string } | null,
  dataDir: string
) => Promise<DesktopSweepReply>;
