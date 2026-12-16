import { appendFileSync, writeFileSync } from 'node:fs';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

export function installWorkSearchWait(run: string, waitMs: number, thread: string, repeat = false, allFamilies = false): void {
  const prepare = Database.prototype.prepare;
  let first = true;
  Database.prototype.prepare = function (sql, options) {
    const statement = prepare.call(this, sql, options);
    const finds = sql.startsWith('SELECT v.content_id AS id FROM');
    if (!finds && !sql.startsWith('SELECT content_id AS id, embedding')) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== 'all') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => {
          const delay = finds && (first || repeat) && (allFamilies || args[0] === 'message') ? waitMs : 0;
          if (finds) first = false;
          if (delay) {
            if (args[0] === 'message') writeFileSync(`${run}/read-started`, thread);
            Bun.sleepSync(delay);
          }
          const started = performance.now();
          const rows = Reflect.apply(value, target, args);
          appendFileSync(`${run}/evidence/vector-reads.jsonl`, JSON.stringify({ thread, modeledWaitMs: delay, sqlMs: performance.now() - started, rows: rows.length }) + '\n');
          return rows;
        };
      },
    });
  };
}
