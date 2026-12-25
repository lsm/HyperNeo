import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from '../../../../src/storage/sqlite-compat';
import {
  fuseWorkChats,
  searchWorkChats,
  vectorWorkChats,
  groupVectorTurns,
  matchPreview,
  rankVectorTurns,
} from '../../../../src/storage/work-chat-search';
import { saveTurnVector } from '../../../../src/storage/turn-vectors';
import { installBaseline } from '../../helpers/baseline-schema';

const tables = { sessions: true, spaceTasks: false };

describe('searchWorkChats', () => {
  let db: Database;
  let next = 0;
  const insert = (sessionId: string | null, taskId: string | null, body: string, at: number) => {
    next += 1;
    db.prepare(
      `INSERT INTO message_search_content
         (kind, source_id, message_id, session_id, task_id, message_type, title, body, timestamp)
       VALUES (?, ?, ?, ?, ?, 'assistant', 'chat', ?, ?)`
    ).run(sessionId ? 'message' : 'task', `src${next}`, `msg${next}`, sessionId, taskId, body, at);
  };

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, source_id TEXT,
      message_id TEXT, session_id TEXT, task_id TEXT, space_id TEXT, task_number INTEGER,
      message_type TEXT, title TEXT, body TEXT, timestamp INTEGER)`);
    db.exec(`CREATE VIRTUAL TABLE message_search_fts USING fts5(title, body,
      content='message_search_content', content_rowid='id', detail=column, tokenize='unicode61')`);
    db.exec(`CREATE TRIGGER msc_ai AFTER INSERT ON message_search_content BEGIN
      INSERT INTO message_search_fts(rowid, title, body) VALUES (new.id, new.title, new.body); END`);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, last_active_at TEXT)`);
    db.exec(`INSERT INTO sessions VALUES ('busy', 'active', '2026-10-05T00:00:00Z'),
      ('quiet', 'active', '2026-10-05T00:00:00Z'), ('gone', 'archived', '2026-10-05T00:00:00Z'),
      ('w1', 'active', '2026-10-05T00:00:00Z')`);
  });
  afterEach(() => db.close());

  test('returns each matching chat once, so a busy chat cannot crowd out a quiet one', () => {
    for (let n = 0; n < 120; n++) insert('busy', null, `the 16px font change, take ${n}`, 1000 + n);
    insert('quiet', null, 'moved the body text to 16px', 500);
    const chats = searchWorkChats(db, tables, '16px', 50);
    expect(chats.map((chat) => [chat.sessionId, chat.hits, chat.snippets.length])).toEqual([
      ['busy', 120, 2],
      ['quiet', 1, 1],
    ]);
    expect(chats[0].lastHitAt).toBe(1119);
    expect(chats[1].snippets[0]).toEqual({
      match: 'exact',
      messageId: 'msg121',
      sessionId: 'quiet',
      role: 'assistant',
      at: 500,
      text: 'moved the body text to 16px',
    });
  });

  test('uses one full-text statement, however many chats need a preview', () => {
    for (let n = 0; n < 5; n++) insert('busy', null, `otter plan ${n}`, n);
    insert('quiet', null, `${'filler words '.repeat(20)}otter${' more filler'.repeat(20)}`, 9);
    const sql: string[] = [];
    const spied = new Proxy(db, {
      get: (target, key) =>
        key === 'prepare'
          ? (text: string) => {
              sql.push(text);
              return target.prepare(text);
            }
          : Reflect.get(target, key),
    });
    const chats = searchWorkChats(spied, tables, 'otter', 10);
    expect(sql.filter((text) => text.includes('MATCH ?'))).toHaveLength(1);
    const quiet = chats.find((chat) => chat.sessionId === 'quiet');
    expect(quiet?.snippets[0].text).toMatch(/^….*otter.*…$/);
  });

  test('walks matches newest first, so a common word stops at the cap instead of sorting them all', () => {
    insert('quiet', null, 'otter plan', 1);
    const plans: string[] = [];
    const spied = {
      prepare: (text: string) => {
        if (text.includes('MATCH ?'))
          plans.push(
            ...(db.prepare(`EXPLAIN QUERY PLAN ${text}`).all('"otter"', 10) as { detail: string }[])
              .map(({ detail }) => detail)
              .filter((detail) => /^(SCAN|USE)/.test(detail))
          );
        return db.prepare(text);
      },
    } as unknown as Database;
    expect(searchWorkChats(spied, tables, 'otter', 10)).toHaveLength(1);
    expect(plans[0]).toMatch(/^SCAN message_search_fts VIRTUAL TABLE INDEX/);
    expect(plans[1]).toMatch(/^SCAN message_search_fts VIRTUAL TABLE INDEX/);
    expect(plans[2]).toBe('SCAN m');
  });

  test('keeps relevance through the cap and uses recency when matches overflow', () => {
    insert('quiet', null, 'otter otter otter', 1);
    insert('quiet', null, 'otter otter otter', 2);
    for (let n = 2; n < 2000; n++) insert('busy', null, 'otter with extra words here', n + 1);
    const first = () => searchWorkChats(db, tables, 'otter', 1)[0].sessionId;
    expect(first()).toBe('quiet');
    insert('quiet', null, 'otter otter otter', 2);
    expect(first()).toBe('busy');
  });

  test('keeps trigram scores and visibility when scattered local work crosses the small group limit', () => {
    db.exec(`DROP TABLE message_search_fts;
      CREATE VIRTUAL TABLE message_search_fts USING fts5(title, body,
        content='message_search_content', content_rowid='id', tokenize='trigram');
      CREATE INDEX by_kind ON message_search_content(kind, id)`);
    insert('quiet', null, 'otters otters harbor', 1);
    for (let i = 0; i < 200; i++) insert(null, 'foreign', 'otters harbor', i);
    db.exec("UPDATE message_search_content SET kind = 'codex' WHERE task_id = 'foreign'");
    insert('gone', null, 'otters harbor', 300);
    insert('busy', null, 'otters by the harbor', 301);
    const local = () =>
      searchWorkChats(db, tables, 'tter harbor', 10, undefined, ['message', 'task']);
    const small = local();
    expect(small.map((hit) => hit.sessionId).sort()).toEqual(['busy', 'quiet']);
    for (let i = 0; i < 126; i++) insert(null, 'other', 'unrelated', i);
    expect(local()).toEqual(small);
  });

  test('counts common terms across kinds but returns only the requested matches', () => {
    insert('quiet', null, 'otter otter otter harbor harbor harbor', 1);
    insert('quiet', null, 'otter otter otter harbor harbor harbor', 2);
    insert('busy', null, 'otter harbor with extra words here', 3);
    const first = () => searchWorkChats(db, tables, 'otter harbor', 1, undefined, ['message'])[0];
    expect(first().sessionId).toBe('quiet');
    for (let i = 0; i < 2001; i++) insert(null, 't1', 'otter', 4 + i);
    expect(first()).toMatchObject({ kind: 'message', sessionId: 'busy', hits: 1 });
  });

  test('local search spans both kinds and excludes adapter hits between them', () => {
    insert('quiet', null, 'otter', 1);
    const local = () => searchWorkChats(db, tables, 'otter', 10, undefined, ['message', 'task']);
    expect(local().map((hit) => hit.kind)).toEqual(['message']);
    insert('busy', null, 'otter', 2);
    db.exec("UPDATE message_search_content SET kind = 'codex' WHERE session_id = 'busy'");
    insert(null, 't1', 'otter', 3);
    expect(local().map((hit) => hit.kind)).toEqual(['task', 'message']);
  });

  test('tags each chat with its kind so adapters can keep their own', () => {
    insert('quiet', null, 'otter migration plan', 10);
    db.prepare(
      `INSERT INTO message_search_content
         (kind, source_id, message_id, session_id, message_type, title, body, timestamp)
       VALUES ('codex', 'r1:4', 'm-r1', 'thread-1', 'assistant', 'rollout', 'otter migration done', 20)`
    ).run();
    expect(
      searchWorkChats(db, tables, 'otter', 10).map((chat) => [chat.kind, chat.sessionId])
    ).toEqual([
      ['codex', 'thread-1'],
      ['message', 'quiet'],
    ]);
  });

  test('filters by kind before the match cap, so a flood of other turns cannot hide a chat', () => {
    const codex = db.prepare(
      `INSERT INTO message_search_content
         (kind, source_id, message_id, session_id, message_type, title, body, timestamp)
       VALUES ('codex', ?, ?, ?, 'assistant', 'rollout', 'walrus deploy step', ?)`
    );
    insert('quiet', null, 'walrus deploy plan', 1);
    for (let n = 0; n < 2_100; n++) codex.run(`r${n}`, `c${n}`, `thread-${n}`, 100 + n);
    expect(
      searchWorkChats(db, tables, 'walrus', 5, undefined, ['message']).map((chat) => chat.sessionId)
    ).toEqual(['quiet']);
    expect(searchWorkChats(db, tables, 'walrus', 5, undefined, ['codex'])).toHaveLength(5);
  });

  test('groups a task across its sessions and skips archived chats', () => {
    insert('w1', 't1', 'coder said 16px', 10);
    insert(null, 't1', 'task asks for 16px', 20);
    insert('gone', null, 'archived 16px talk', 30);
    const chats = searchWorkChats(db, tables, '16px', 50);
    expect(chats.map((chat) => [chat.taskId, chat.hits])).toEqual([['t1', 2]]);
  });

  test('finds a chat by a hyphenated or underscored term instead of failing the search', () => {
    insert('quiet', null, 'pack-evidence lands with neo_work_checks', 10);
    expect(searchWorkChats(db, tables, 'pack-evidence', 10).map((chat) => chat.sessionId)).toEqual([
      'quiet',
    ]);
    expect(
      searchWorkChats(db, tables, 'neo_work_checks', 10).map((chat) => chat.sessionId)
    ).toEqual(['quiet']);
  });

  test('short queries search titles rather than message bodies', () => {
    insert('quiet', null, 'anything', 1);
    expect(searchWorkChats(db, tables, 'a', 50)).toHaveLength(1);
    expect(searchWorkChats(db, tables, 'i', 50)).toEqual([]);
  });
});

describe('fuseWorkChats', () => {
  test('adds relevance and recency ranks, and breaks ties by the newest hit', () => {
    const chat = (sessionId: string, lastHitAt: number) => ({
      kind: 'message' as const,
      sessionId,
      taskId: null,
      hits: 1,
      lastHitAt,
      snippets: [],
    });
    const fused = fuseWorkChats([chat('best', 5), chat('newest', 9), chat('stale', 1)]);
    expect(fused.map((c) => [c.sessionId, c.score])).toEqual([
      ['newest', 132.522],
      ['best', 132.522],
      ['stale', 131.746],
    ]);
  });
});

describe('vectorWorkChats', () => {
  test('scans the newest turns of each kind, so a flood of another kind cannot hide a chat', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, source_id TEXT,
      message_id TEXT, session_id TEXT, task_id TEXT, message_type TEXT, body TEXT, timestamp INTEGER)`);
    db.exec('CREATE INDEX idx_kind ON message_search_content(kind, id)');
    installBaseline(db, 'message_search_vectors');
    const insert = db.prepare(
      `INSERT INTO message_search_content (kind, source_id, message_id, session_id, message_type, body, timestamp)
       VALUES (?, ?, ?, ?, 'assistant', 'some turn text here', ?)`
    );
    const vector = db.prepare(`INSERT INTO message_search_vectors VALUES (?, 'm', 2, ?, 1)`);
    const blob = (values: number[]) => new Uint8Array(Float32Array.from(values).buffer);
    db.transaction(() => {
      insert.run('message', 'old', 'm-old', 'quiet', 1);
      vector.run(1, blob([1, 0]));
      for (let n = 0; n < 10_050; n++) {
        const { lastInsertRowid } = insert.run('codex', `c${n}`, `c${n}`, `thread-${n}`, 10 + n);
        vector.run(Number(lastInsertRowid), blob([0, 1]));
      }
    })();
    const found = vectorWorkChats(
      db,
      { sessions: false, spaceTasks: false },
      Float32Array.from([1, 0]),
      'm',
      5,
      ['message']
    );
    expect(found.map((chat) => chat.sessionId)).toEqual(['quiet']);
    db.close();
  });

  test('reads message rows only for the best matches, and looks past ones it may not show', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT,
      source_id TEXT, message_id TEXT, session_id TEXT, task_id TEXT, message_type TEXT,
      title TEXT, body TEXT, timestamp INTEGER)`);
    db.exec(`CREATE INDEX idx_message_search_content_kind ON message_search_content(kind, id)`);
    installBaseline(db, 'message_search_vectors');
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, last_active_at TEXT)`);
    db.exec(`INSERT INTO sessions VALUES ('live', 'active', '2026-10-05T00:00:00Z'),
      ('gone', 'archived', '2026-10-05T00:00:00Z')`);
    const insert = db.prepare(`INSERT INTO message_search_content
      (kind, source_id, message_id, session_id, message_type, body, timestamp)
      VALUES (?, ?, ?, ?, 'assistant', 'fox', ?)`);
    const add = (kind: string, session: string | null, angle: number) => {
      const id = Number(
        insert.run(kind, `s${angle}`, `m${angle}`, session, angle * 1e4).lastInsertRowid
      );
      const vector = new Float32Array([Math.cos(angle), Math.sin(angle), 0]);
      saveTurnVector(db, { id, bodyLength: 3 }, 'm', vector, 1);
    };
    for (let n = 0; n < 450; n++) add('message', 'gone', n / 10_000);
    for (let n = 0; n < 50; n++) add('codex', null, 0.05 + n / 10_000);
    for (let n = 0; n < 250; n++) add('message', 'live', 0.1 + n / 10_000);
    const statements: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof db.prepare;
    const held = new Map();
    for (const cold of [true, false]) {
      statements.length = 0;
      const chats = vectorWorkChats(
        db,
        tables,
        new Float32Array([1, 0, 0]),
        'm',
        5,
        undefined,
        held
      );
      expect(chats.map((chat) => [chat.sessionId, chat.hits])).toEqual([['live', 200]]);
      const sql = statements.find((query) =>
        query.includes('FROM message_search_content WHERE kind')
      );
      expect(sql).toBeDefined();
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all('message', 'm', 3) as {
        detail: string;
      }[];
      expect(
        plan.filter(({ detail }) => / (msc|message_search_content) USING INT/.test(detail))
      ).toEqual([]);
      if (cold)
        expect(plan.some(({ detail }) => /SEARCH v USING INTEGER PRIMARY KEY/.test(detail))).toBe(
          true
        );
    }
    db.close();
  });

  test('finds chats by meaning, newest vectors only, tagged semantic', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE message_search_content (id INTEGER PRIMARY KEY, kind TEXT, source_id TEXT,
      message_id TEXT, session_id TEXT, task_id TEXT, message_type TEXT, body TEXT, timestamp INTEGER)`);
    installBaseline(db, 'message_search_vectors');
    const insert = db.prepare(
      `INSERT INTO message_search_content (kind, source_id, message_id, session_id, message_type, body, timestamp)
       VALUES ('message', ?, ?, ?, 'assistant', ?, ?)`
    );
    insert.run('r1', 'm1', 'font-chat', 'bumped message text to sixteen pixels', 10);
    insert.run('r2', 'm2', 'font-chat', 'composer text matches now', 20);
    insert.run('r3', 'm3', 'other', 'unrelated database work', 30);
    const save = (id: number, values: number[]) => {
      const { bodyLength } = db
        .prepare(`SELECT length(body) AS bodyLength FROM message_search_content WHERE id = ?`)
        .get(id) as { bodyLength: number };
      saveTurnVector(db, { id, bodyLength }, 'm', Float32Array.from(values), 1);
    };
    save(1, [1, 0, 0]);
    save(2, [0.9, 0.1, 0]);
    save(3, [0, 0, 1]);
    const chats = vectorWorkChats(
      db,
      { sessions: false, spaceTasks: false },
      Float32Array.from([1, 0, 0]),
      'm',
      10
    );
    expect(
      vectorWorkChats(
        db,
        { sessions: false, spaceTasks: false },
        Float32Array.from([1, 0, 0]),
        'm',
        10,
        ['codex']
      )
    ).toEqual([]);
    expect(chats.map((chat) => [chat.sessionId, chat.hits, chat.lastHitAt])).toEqual([
      ['font-chat', 2, 20],
    ]);
    expect(chats[0].snippets[0]).toEqual({
      match: 'semantic',
      messageId: 'm1',
      sessionId: 'font-chat',
      role: 'assistant',
      at: 10,
      text: 'bumped message text to sixteen pixels',
    });
    db.close();
  });
});

describe('fuseWorkChats with meaning matches', () => {
  test('keeps exact matches above semantic-only ones and lifts chats found both ways', () => {
    const chat = (sessionId: string, lastHitAt: number) => ({
      kind: 'message' as const,
      sessionId,
      taskId: null,
      hits: 1,
      lastHitAt,
      snippets: [],
    });
    const fused = fuseWorkChats(
      [chat('keyword-only', 9), chat('both', 1)],
      [chat('meaning-only', 10), chat('both', 1)]
    );
    expect(fused.map((c) => c.sessionId)).toEqual(['both', 'keyword-only', 'meaning-only']);
    expect(fused[2].score).toBeLessThan(fused[1].score);
    expect(fused[1].score).toBeGreaterThan(100);
  });
});

describe('matchPreview', () => {
  const filler = 'filler words '.repeat(20);

  test('returns a short text whole', () => {
    expect(matchPreview('moved the otter', ['otter'])).toBe('moved the otter');
  });

  test('starts at the beginning when the first lines already hold the words', () => {
    expect(matchPreview(`Otter plan ${filler}`, ['otter'])).toMatch(/^Otter plan filler.*…$/);
  });

  test('picks the place where most of the words stand together', () => {
    const body = `otter ${filler}OTTER near walrus ${filler}walrus`;
    const preview = matchPreview(body, ['otter', 'walrus']);
    expect(preview).toContain('OTTER near walrus');
    expect(preview.length).toBeLessThanOrEqual(68);
  });

  test('counts a searched word that sits inside another one', () => {
    const body = `foo foo foo ${filler}near foobar here ${filler}`;
    expect(matchPreview(body, ['foo', 'foobar'])).toContain('near foobar here');
    expect(matchPreview(body, ['foobar', 'Foo', 'foo'])).toContain('near foobar here');
  });

  test('shows the start of a searched word too long for the preview', () => {
    const long = 'otter'.repeat(20);
    expect(matchPreview(`${filler}${long} ${filler}`, [long])).toBe(`…${long.slice(0, 66)}…`);
  });

  test('shows the beginning when only the title matched', () => {
    expect(matchPreview(filler, ['otter'])).toBe(`${filler.slice(0, 66)}…`);
  });

  test('never cuts an emoji in half', () => {
    for (let pad = 0; pad < 4; pad++) {
      const body = `${'x'.repeat(pad)}${'🦦'.repeat(60)}otter${'🦦'.repeat(60)}`;
      const preview = matchPreview(body, ['otter']);
      expect(preview).toContain('otter');
      expect(preview.isWellFormed()).toBe(true);
    }
  });
});

describe('rankVectorTurns', () => {
  const blob = (...values: number[]) => new Uint8Array(Float32Array.from(values).buffer);
  test('keeps turns above the similarity floor, best first', () => {
    const vector = Float32Array.from([1, 0]);
    expect(
      rankVectorTurns(vector, [
        { id: 1, embedding: blob(0, 1) },
        { id: 2, embedding: blob(1, 1) },
        { id: 3, embedding: blob(1, 0) },
        { id: 4, embedding: blob(1, 0, 0) },
      ]).map(({ id }) => id)
    ).toEqual([3, 2]);
  });
});

describe('groupVectorTurns', () => {
  const row = (id: number, chat: string, at: number, body = `turn ${id}`) => ({
    id,
    kind: 'message' as const,
    chat,
    sessionId: chat,
    taskId: null,
    messageId: `m${id}`,
    role: 'user',
    at,
    body,
  });
  test('groups ranked turns by chat in rank order and caps snippets per chat', () => {
    const chats = groupVectorTurns(
      [{ id: 3 }, { id: 1 }, { id: 2 }, { id: 4 }, { id: 9 }],
      [row(1, 'a', 10), row(2, 'a', 30), row(3, 'b', 20), row(4, 'a', 5)],
      5
    );
    expect(
      chats.map((chat) => [chat.sessionId, chat.hits, chat.lastHitAt, chat.snippets.length])
    ).toEqual([
      ['b', 1, 20, 1],
      ['a', 3, 30, 2],
    ]);
  });

  test('truncates long bodies and limits the chat count', () => {
    const [chat] = groupVectorTurns(
      [{ id: 1 }, { id: 2 }],
      [row(1, 'a', 1, 'x'.repeat(300)), row(2, 'b', 2)],
      1
    );
    expect(
      groupVectorTurns([{ id: 1 }, { id: 2 }], [row(1, 'a', 1), row(2, 'b', 2)], 1)
    ).toHaveLength(1);
    expect(chat.snippets[0].text.endsWith('…')).toBe(true);
    expect(chat.snippets[0].text.length).toBe(241);
  });
});
