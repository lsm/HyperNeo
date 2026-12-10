import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { neoFrontReads } from '../../storage/repositories/neo-front-read-worker.ts';
import { NeoSpeechSay } from './speech.ts';
import { NeoPublicationDraft, publicationIdFor } from './publication-operation.ts';
import { frontSessionId } from './front-mode.ts';
import type { NeoService } from './service.ts';
import { handOffToNeo } from './front-handoff.ts';
import { neoFrontInputReads } from '../../storage/repositories/neo-front-input-worker.ts';
import { explainNeoRefusal } from '@hyperneo/shared/types/neo-refusals';
import {
  NEO_FRONT_ACK_CHAR_LIMIT,
  NEO_FRONT_REPLY_CHAR_LIMIT,
  neoCharCount,
} from '@hyperneo/shared/types/neo-publication';

const FRONT_REPLY_MAX_CHARS = NEO_FRONT_REPLY_CHAR_LIMIT;

const Read = {
  id: z.string().min(1).max(200).optional(),
  text: z.string().trim().min(1).max(200).optional(),
  cursor: z.string().min(1).max(2000).optional(),
};
const result = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
});
const bodyRefusals = new Set(['reply_needs_details', 'reply_summary_too_long']);
const frontReceipt = <T extends { accepted: boolean; reason?: string }>(receipt: T) =>
  !receipt.accepted && bodyRefusals.has(receipt.reason ?? '')
    ? explainNeoRefusal({ accepted: false, reason: 'front_reply_too_long' })
    : receipt;

export function createFrontTools(service: NeoService, conversationId: string) {
  const sessionId = frontSessionId(conversationId);
  const lookups = (['projects', 'asks', 'cards', 'todos'] as const).map((kind) =>
    tool(
      `${kind}_read`,
      `Read current ${kind} for this conversation. Without id it reads the ten newest ${kind}: with no text it returns the open ones, and with text it returns the matches, open or closed. A page can be empty. Pass nextCursor as cursor for the next ten. id reads one in full and must come from a page.`,
      Read,
      async (input) => {
        const value = await service.db.gateway.run(neoFrontReads, {
          conversationId,
          kind,
          input: input.id
            ? { id: input.id }
            : input.cursor
              ? { cursor: input.cursor }
              : input.text
                ? { text: input.text }
                : {},
        });
        if (input.id && value === null)
          return result({
            found: false,
            reason: `Nothing in ${kind} has id ${input.id}. Call ${kind}_read without id to page through them.`,
          });
        if (kind === 'todos' && value !== null && !('items' in value)) {
          const packFacts = await Promise.all(
            service
              .packs()
              .map(async (pack) =>
                ((await pack.snapshotRows?.([], Date.now(), [input.id ?? ''])) ?? [])
                  .filter((row) => row.todoId === input.id)
                  .map((row) => ({ pack: pack.id, ...row }))
              )
          );
          return result({ ...value, packFacts: packFacts.flat() });
        }
        return result(value);
      }
    )
  );
  const replyFields = {
    requestId: NeoPublicationDraft.shape.requestId,
    replyTo: z
      .array(z.uuid())
      .max(100)
      .optional()
      .describe(
        'The human message IDs this answers. Omit only for a message that answers no human message.'
      ),
    artifacts: NeoPublicationDraft.shape.artifacts,
    session: NeoPublicationDraft.shape.session,
    links: NeoPublicationDraft.shape.links,
    spoken: NeoPublicationDraft.shape.spoken.describe(
      "Required while the latest fact is [listening: yes]: one or two natural spoken lines in the human's language, consistent with the text, without paths, IDs, hashes, long numbers or Markdown. Omit when [listening: no]."
    ),
  };
  const publish = async (
    input: z.infer<typeof NeoPublicationDraft> & { replyTo?: string[] },
    workOn?: boolean
  ) => {
    if (!input.spoken && service.speech.isListening(service.defaultSessionId() ?? sessionId))
      return { accepted: false, reason: 'spoken_required', listening: 'yes' };
    return service.publish(
      { ...input, replyTo: input.replyTo ?? [] },
      { source: 'mcp', sessionId },
      workOn
    );
  };
  const handOff = async (ids: readonly string[], required: readonly string[]) => {
    const outcomes = new Map<string, string>();
    for (const id of ids) {
      const ask = await service.asks.read('find', conversationId, id);
      outcomes.set(id, ask ? await handOffToNeo(service, conversationId, ask, id) : 'ineligible');
    }
    const failed = (required.length ? required : ids).find((id) => outcomes.get(id) !== 'reserved');
    return failed === undefined
      ? { started: true }
      : {
          started: false,
          reason:
            outcomes.get(failed) === 'ineligible' ? 'unknown_reply_target' : 'delivery_failed',
        };
  };
  return createSdkMcpServer({
    name: 'front',
    tools: [
      ...lookups,
      tool(
        'speech_say',
        'Speak a brief natural line to the current listener. Use for spoken acknowledgments and a missing spoken reply after switching to voice. Reuse publication:<version> from the publication receipt when completing its speech.',
        NeoSpeechSay.shape,
        async (input) => {
          const say = service.speech.operations.find(
            (operation) => operation.name === 'neo.speech.say'
          )!;
          return result(await say.execute(input, { source: 'mcp', role: 'neo', sessionId }));
        }
      ),
      tool(
        'reply',
        'Send one short reply per human message, one or two sentences. work_on: false when your reads answered it; true for anything else, with text saying what you will do: that call starts the work, and its answer reaches the human by itself. The reply reaches the human. While [listening: yes], include spoken.',
        {
          ...replyFields,
          text: z.string().trim().min(1).max(FRONT_REPLY_MAX_CHARS),
          work_on: z.boolean(),
        },
        async ({ text, work_on: workOn, ...given }) => {
          if (workOn && neoCharCount(text) > NEO_FRONT_ACK_CHAR_LIMIT)
            return result(explainNeoRefusal({ accepted: false, reason: 'front_ack_too_long' }));
          const body = { text };
          const named = given.replyTo ?? [];
          const recorded = await service.db.gateway.call(
            neoFrontInputReads,
            'currentInputs',
            conversationId,
            sessionId
          );
          const targets = [...new Set([...recorded, ...named])];
          const input = { ...given, replyTo: named };
          if (!targets.length)
            return result(
              workOn
                ? { accepted: false, reason: 'work_on_needs_reply_to' }
                : frontReceipt(await publish({ ...input, ...body }, workOn))
            );
          if (
            service.repo.readConversationId() !== conversationId ||
            service.db.getGlobalSettings().neo?.front?.enabled !== true
          )
            return result({ accepted: false, reason: 'front_not_speaking' });
          const asked = await Promise.all(
            named.map((id) => service.asks.read('find', conversationId, id))
          );
          if (asked.includes(null)) {
            await handOff(recorded, recorded);
            return result({ accepted: false, reason: 'unknown_reply_target' });
          }
          const receipt = await publish({ ...input, ...body }, workOn);
          const second = !receipt.accepted && receipt.reason === 'publication_conflict';
          if (!receipt.accepted && !second) {
            await handOff(recorded, recorded);
            return result(frontReceipt(receipt));
          }
          const existing = second
            ? await service.publications.read(
                conversationId,
                publicationIdFor(sessionId, input.requestId)
              )
            : null;
          const sameTargets = (ids: readonly string[] = []) =>
            [...ids].sort().join() === [...input.replyTo].sort().join();
          if (second && !(existing && sameTargets(existing.replyTo))) {
            await handOff(recorded, recorded);
            return result({ accepted: false, reason: 'publication_conflict' });
          }
          const handed = await handOff(targets, recorded);
          return result(
            handed.started
              ? { ...(receipt.accepted ? receipt : { accepted: true }), ...handed }
              : handed
          );
        }
      ),
    ],
  });
}
