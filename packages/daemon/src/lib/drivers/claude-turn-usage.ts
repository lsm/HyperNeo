import { z } from 'zod';
import type { WorkTurnFact } from './types.ts';

const Message = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
});
const tokens = z.number().int().nonnegative();
const Usage = z.object({
  input_tokens: tokens,
  cache_read_input_tokens: tokens.nullish().transform((value) => value ?? 0),
  cache_creation_input_tokens: tokens.nullish().transform((value) => value ?? 0),
  output_tokens: tokens,
});
type Call = z.infer<typeof Usage> & { model: string };
type ModelUsage = NonNullable<WorkTurnFact['usage']>['models'][number];
type AssistantMessage = { content?: unknown; usage?: unknown };

export class ClaudeTurnUsage {
  private calls = new Map<string, Call | null>();
  private incomplete = false;

  observe(message: unknown, child = false): void {
    if (child) {
      this.incomplete = true;
      return;
    }
    const identity = Message.safeParse(message);
    if (identity.data?.model === '<synthetic>') return;
    if (!identity.success) {
      this.incomplete = true;
      return;
    }
    const { id, model } = identity.data;
    const { content, usage } = message as AssistantMessage;
    if (
      Array.isArray(content) &&
      content.some(
        (block) => block?.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')
      )
    ) {
      this.incomplete = true;
    }
    const parsed = Usage.safeParse(usage);
    if (parsed.success) this.calls.set(id, { ...parsed.data, model });
    else if (!this.calls.has(id)) this.calls.set(id, null);
  }

  finish(complete: boolean): WorkTurnFact['usage'] {
    const models = new Map<string, ModelUsage>();
    let first: number | undefined;
    let peak = 0;
    let usageComplete = complete && !this.incomplete;
    for (const call of this.calls.values()) {
      if (!call) {
        usageComplete = false;
        continue;
      }
      const totals = models.get(call.model) ?? {
        model: call.model,
        rounds: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      };
      totals.rounds++;
      totals.input += call.input_tokens;
      totals.cacheRead += call.cache_read_input_tokens;
      totals.cacheWrite += call.cache_creation_input_tokens;
      totals.output += call.output_tokens;
      models.set(call.model, totals);
      const context =
        call.input_tokens + call.cache_read_input_tokens + call.cache_creation_input_tokens;
      first ??= context;
      peak = Math.max(peak, context);
    }
    if (first === undefined) return undefined;
    return { models: [...models.values()], context: { first, peak }, usageComplete };
  }
}
