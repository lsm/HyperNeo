import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { connectDesktopHost } from './host-transport.ts';
const id = z.string().min(1);
const model = z.strictObject({ provider: id, model: id, thinkingLevel: z.string().optional() });
const value = z.string().regex(/^[A-Za-z0-9]{1,32}$/);
const write = z.strictObject({ target: z.string(), value });
const reads = z.array(z.tuple([id, z.string(), id]));
const targets = z.array(id).min(1);
const history = z.array(write).max(8);
const snapshot = z.strictObject({ reads, targets, completed: history, reason: id });
const token = z.string().regex(/^s[0-9a-f]{8}:[0-9]+$/);
const edit = z.strictObject({ element_token: token, value });
const name = z.literal('set_value');
const count = z.number().int().min(1).max(8);
const response = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('plan'), model, view: snapshot }),
  z.strictObject({ kind: z.literal('propose'), window: id, name, arguments: edit }),
  z.strictObject({ kind: z.literal('readback_ok'), count }),
]);
const reply = z.strictObject({ ok: z.literal(true), result: response });
function checkedResult(frame: string, line: string) {
  const parsed = reply.safeParse(JSON.parse(line));
  if (!parsed.success) return { error: 'planner_rejected' } as const;
  const result = parsed.data.result;
  const args = JSON.parse(frame).arguments;
  const mismatch = { error: 'planner_mismatch' } as const;
  const visible = [];
  const eligible = new Map<string, string>();
  const ids = new Set<string>();
  const fields = new Map<string, unknown>();
  if (!Array.isArray(args.windows)) return mismatch;
  for (const w of args.windows) {
    if (!w?.id || ids.has(w.id) || !Array.isArray(w.elements)) return mismatch;
    ids.add(w.id);
    const tokens = new Set<string>();
    for (const e of w.elements) {
      if (!e || (e.subrole != null && typeof e.subrole !== 'string')) return mismatch;
      if (e.element_token && tokens.has(e.element_token)) return mismatch;
      tokens.add(e.element_token);
      if (e.subrole?.includes('Secure')) continue;
      const label = e.label ?? '';
      if (typeof label !== 'string') return mismatch;
      const text = e.value ?? label;
      if (text && ['AXStaticText', 'AXCell', 'AXImage', 'AXTextField'].includes(e.role))
        visible.push([w.id, label, text]);
      if (w.writable !== true || e.role !== 'AXTextField' || !label.trim()) continue;
      const key = JSON.stringify([w.id, label, e.automation_id]);
      if (fields.has(key)) return mismatch;
      fields.set(key, e.value);
      if (e.enabled === true && e.value === '' && token.safeParse(e.element_token).success)
        eligible.set(key, e.element_token);
    }
  }
  const completed = args.completed ?? [];
  for (const item of completed)
    if (!item?.value || fields.get(item.target) !== item.value) return mismatch;
  if (result.kind === 'plan') {
    const expected = args.attempts?.length ? args.strong : args.primary;
    const { reads, targets, completed: done } = result.view;
    if (args.local_plan || !equal(expected, result.model)) return mismatch;
    if (!equal(reads, visible) || !equal(done, completed)) return mismatch;
    if (equal([...targets].sort(), [...eligible.keys()].sort())) return result;
  } else if (result.kind === 'readback_ok') {
    if (args.failure === 'verify' && completed.length === result.count) return result;
  } else {
    const first = args.plan?.writes?.[0];
    if (first?.value !== result.arguments.value) return mismatch;
    if (eligible.get(first.target) !== result.arguments.element_token) return mismatch;
    if (JSON.parse(first.target)[0] === result.window) return result;
  }
  return mismatch;
}
export async function requestFormPlan(dataDir: string, frame: string, current: () => boolean) {
  if (Buffer.byteLength(frame) >= 1 << 20) return { error: 'planner_request_too_large' } as const;
  const client = connectDesktopHost(dataDir, AbortSignal.timeout(4000));
  client.setEncoding('utf8');
  client.once('connect', () => {
    if (current()) client.write(frame);
    else client.destroy();
  });
  let text = '';
  try {
    for await (const chunk of client) {
      if (!current()) return { error: 'turn_stopped' } as const;
      text += chunk;
      if (Buffer.byteLength(text) > 1 << 20) return { error: 'planner_reply_too_large' } as const;
      if (text.includes('\n')) break;
    }
  } catch {
    return { error: 'planner_unavailable' } as const;
  } finally {
    client.destroy();
  }
  const end = text.indexOf('\n');
  if (end < 0) return { error: 'planner_disconnected' } as const;
  try {
    return checkedResult(frame, text.slice(0, end));
  } catch {
    return { error: 'planner_rejected' } as const;
  }
}
