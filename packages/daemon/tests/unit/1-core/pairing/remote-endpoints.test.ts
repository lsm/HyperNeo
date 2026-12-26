import { expect, test } from 'bun:test';
import { AttachDaemonInputSchema } from '../../../../src/lib/remote-daemons/attach-operation';
import { ProbeDaemonInputSchema } from '../../../../src/lib/remote-daemons/manage-operations';

test('probe and attach require the same endpoint but only attach needs a daemon id', () => {
  for (const url of ['ws://example.test/ws', 'wss://example.test/ws']) {
    expect(ProbeDaemonInputSchema.parse({ url, daemonId: 'peer' })).toEqual({ url });
    expect(AttachDaemonInputSchema.safeParse({ url }).success).toBe(false);
    expect(AttachDaemonInputSchema.parse({ url, daemonId: 'peer' })).toEqual({
      url,
      daemonId: 'peer',
    });
  }
  for (const schema of [ProbeDaemonInputSchema, AttachDaemonInputSchema]) {
    const result = schema.safeParse({ url: 'https://example.test', daemonId: 'peer' });
    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      { path: ['url'], message: 'URL must be a ws:// or wss:// MessageHub endpoint' },
    ]);
  }
});
