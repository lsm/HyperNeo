import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createAgentReadGuard } from '../../../../src/lib/pairing/agent-read.ts';
import { runMigrations } from '../../../../src/storage/schema/migrations.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';

describe('createAgentReadGuard', () => {
  test('refuses other routes even for revoked agent credentials before public handlers', async () => {
    const db = new Database(':memory:');
    runMigrations(db, () => {});
    const credential = 'a'.repeat(43);
    db.prepare(
      "INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, last_seen_at, last_seen_host, revoked_at) VALUES ('reader','Reader','agent',?,1,NULL,NULL,2)"
    ).run(createHash('sha256').update(credential).digest('hex'));
    const gateway = new DbGateway(':memory:', db);
    const guard = createAgentReadGuard(() => gateway);
    try {
      for (const path of ['/ws', '/', '/pair', '/hello', '/neo-peer/pair', '/external-hook']) {
        expect(
          (
            await guard(
              new Request(`http://localhost${path}`, {
                headers: { authorization: `Bearer ${credential}` },
              })
            )
          )?.status
        ).toBe(401);
      }
      expect(
        await guard(
          new Request('http://localhost/ask/card.md', {
            headers: { cookie: `hyperneo_device=${credential}` },
          })
        )
      ).toBeNull();
      expect(await guard(new Request('http://localhost/'))).toBeNull();
    } finally {
      db.close();
    }
  });

  test('cannot fall through to a public handler when device classification fails', async () => {
    const guard = createAgentReadGuard(
      () =>
        ({
          run: async () => {
            throw new Error('database unavailable');
          },
        }) as unknown as DbGateway
    );
    await expect(
      guard(new Request('http://localhost/', { headers: { authorization: 'Bearer credential' } }))
    ).rejects.toThrow('database unavailable');
  });
});
