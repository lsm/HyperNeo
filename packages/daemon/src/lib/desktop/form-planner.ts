import { z } from 'zod';
import { connectDesktopHost } from './host-transport.ts';
const model = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  thinkingLevel: z.string().optional(),
});
const value = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const write = z.strictObject({ target: z.string(), value });
const reply = z.strictObject({
  ok: z.literal(true),
  result: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('plan'),
      model,
      view: z.strictObject({
        reads: z.array(z.tuple([z.string(), z.string(), z.string()])),
        targets: z.array(z.string()).min(1),
        completed: z.array(write).max(8),
        reason: z.string(),
      }),
    }),
    z.strictObject({
      kind: z.literal('propose'),
      window: z.string(),
      name: z.literal('set_value'),
      arguments: z.strictObject({
        element_token: z.string().regex(/^s[0-9a-f]{8}:[0-9]+$/),
        value,
      }),
    }),
    z.strictObject({ kind: z.literal('readback_ok'), count: z.number().int().min(1).max(8) }),
  ]),
});
function checkedResult(frame: string, line: string) {
  const parsed = reply.safeParse(JSON.parse(line));
  if (!parsed.success) return { error: 'planner_rejected' } as const;
  const result = parsed.data.result;
  const args = JSON.parse(frame).arguments;
  if (result.kind === 'plan') {
    const expected = args.attempts?.length ? args.strong : args.primary;
    if (
      !args.local_plan &&
      expected?.provider === result.model.provider &&
      expected.model === result.model.model &&
      expected.thinkingLevel === result.model.thinkingLevel
    )
      return result;
  } else if (result.kind === 'readback_ok') {
    if (args.failure === 'verify' && args.completed?.length === result.count) return result;
  } else {
    const first = args.plan?.writes?.[0];
    const mismatch = { error: 'planner_mismatch' } as const;
    if (!Array.isArray(args.windows) || first?.value !== result.arguments.value) return mismatch;
    const windows = args.windows.filter((w: { id: string }) => w?.id === result.window);
    const rows = windows[0]?.elements;
    if (windows.length === 1 && windows[0].writable === true && Array.isArray(rows)) {
      const fields = rows.filter((e) => e?.element_token === result.arguments.element_token);
      const field = fields[0];
      if (
        fields.length === 1 &&
        field.role === 'AXTextField' &&
        field.enabled === true &&
        field.value === '' &&
        (field.subrole == null ||
          (typeof field.subrole === 'string' && !field.subrole.includes('Secure'))) &&
        first.target === JSON.stringify([result.window, field.label, field.automation_id])
      )
        return result;
    }
  }
  return { error: 'planner_mismatch' } as const;
}
export async function requestFormPlan(
  dataDir: string,
  worker: string,
  args: Record<string, unknown>,
  current: () => boolean
) {
  const frame = JSON.stringify({ action: 'planForm', worker, arguments: args }) + '\n';
  if (Buffer.byteLength(frame) >= 1 << 20) return { error: 'planner_request_too_large' } as const;
  const client = connectDesktopHost(dataDir, AbortSignal.timeout(4000));
  client.setEncoding('utf8');
  client.once('connect', () => {
    if (current()) client.write(frame);
    else client.destroy();
  });
  try {
    let text = '';
    for await (const chunk of client) {
      if (!current()) return { error: 'turn_stopped' } as const;
      text += chunk;
      if (Buffer.byteLength(text) > 1 << 20) return { error: 'planner_reply_too_large' } as const;
      const end = text.indexOf('\n');
      if (end !== -1) return checkedResult(frame, text.slice(0, end));
    }
  } catch {
    return { error: 'planner_unavailable' } as const;
  } finally {
    client.destroy();
  }
  return { error: 'planner_disconnected' } as const;
}
