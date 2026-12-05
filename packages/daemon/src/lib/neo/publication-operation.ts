import { frontSessionId, frontProgressRequest } from './front-mode.ts';
import { neoToolDescription } from '@hyperneo/prompts';
import type { NeoBinding } from '@hyperneo/shared/types/neo-context';
import type {
  NeoPublicationInput,
  NeoPublication,
  NeoPublicationCard,
} from '@hyperneo/shared/types/neo-publication';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { readCardArtifactFacts, unverifiedCardArtifact } from './card-artifact-admission.ts';
import type { ArtifactRefReader } from '../artifacts/read-operations.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { voiceDiagnostic } from '../voice/diagnostics.ts';
import type { NeoPublicationWriteResult } from '../../storage/repositories/neo-publication-repository.ts';
import { isMainNeoBinding } from './binding-roles.ts';
import { neoDerivedId } from './derived-id.ts';

export function publicationIdFor(sessionId: string, requestId: string): string {
  return neoDerivedId(JSON.stringify(['neo.publication.publish', sessionId, requestId]));
}
import {
  foldPublicationDetails,
  NeoPublicationCardDraft,
  NeoPublicationObject,
  NeoPublicationReplyFields,
  NeoPublicationResultSchema,
  replyBodyRefusal,
  workerSession,
} from './publication.ts';

export const NeoPublicationDraft = NeoPublicationObject.omit({
  card: true,
  conversationId: true,
  publicationId: true,
  askOrigin: true,
  producerInput: true,
  triggerId: true,
  editedAt: true,
  editedBy: true,
  answerInput: true,
  answerOrigin: true,
  languageMismatch: true,
  revisionId: true,
  revisions: true,
  publishedBy: true,
  workOn: true,
  shortText: true,
  verbatim: true,
  fullText: true,
})
  .extend({
    ...NeoPublicationReplyFields,
    card: NeoPublicationCardDraft.optional(),
    requestId: z.string().min(1).max(160),
    deliverable: z
      .literal(true)
      .describe(
        'text is the whole copyable deliverable (a translation, drafted email or message, text to paste) and is exempt from the reply length limit.'
      )
      .optional(),
    progress: z.literal(true).optional(),
    spoken: z.string().trim().min(1).max(500).optional(),
    session: NeoPublicationObject.shape.session.nullable(),
    links: z
      .array(
        NeoPublicationObject.shape.links.unwrap().element.extend({ kind: z.literal('project') })
      )
      .max(16)
      .default([]),
  })
  .superRefine((value, ctx) => {
    if (value.progress && (value.replyTo?.length !== 1 || value.text.length > 150))
      ctx.addIssue({
        code: 'custom',
        message:
          'Progress requires one replyTo ID and a brief acknowledgment of at most 150 characters.',
      });
  });
const Draft = NeoPublicationDraft;
type Draft = z.infer<typeof Draft>;
const Result = NeoPublicationResultSchema.and(
  z.object({
    guidance: z.string().optional(),
    listening: z.enum(['yes', 'no']).optional(),
    spokenDelivered: z.boolean().optional(),
  })
);
type Rejection = { accepted: false; reason: string; detail?: string };
type Receipt = NeoPublicationWriteResult | Rejection;
type Producer = {
  binding: NeoBinding;
  root: NeoBinding;
};
type Proof = Producer & { session?: string; card?: NeoPublicationCard };
interface NeoPublicationRuntime {
  receivedHumanInput(sessionId: string, messageId: string): boolean;
  getBinding(id: string): NeoBinding | null;
  getRootBinding(): NeoBinding | null;
  isPublicationSpeaker?(sessionId: string): boolean;
  hasProject(id: string): boolean;
  lookupSession(
    id: string
  ): 'found' | 'not_found' | 'unavailable' | Promise<'found' | 'not_found' | 'unavailable'>;
  publication(
    conversationId: string,
    publicationId: string,
    cardReply?: NeoPublicationInput['cardReply']
  ): Pick<NeoPublicationInput, 'session' | 'card'> | null;
  conversationQuestion(root: string, questionId: string): Promise<NeoQuestion | null>;
  sourceSession(sessionId: string): string | undefined;
  append(input: NeoPublicationInput, speaker?: string): Receipt | Promise<Receipt>;
  speech(
    sessionId: string,
    version: string,
    text?: string
  ): Promise<{
    listening: 'yes' | 'no';
    spokenDelivered: boolean;
  }>;
  notify(): void;
  artifact: ArtifactRefReader;
}

export function admitPublicationDraft(input: unknown): { value: Draft } | { reason: Rejection } {
  const parsed = Draft.safeParse(input);
  return parsed.success
    ? { value: parsed.data }
    : { reason: { accepted: false, reason: 'invalid_publication' } };
}

export function requirePublicationProducer(
  caller: OperationCaller,
  binding: NeoBinding | null,
  root: NeoBinding | null,
  isSpeaker: (sessionId: string) => boolean = (id) => id === root?.sessionId
): { value: Producer } | { reason: Rejection } {
  return caller.source === 'mcp' &&
    binding &&
    binding.sessionId === caller.sessionId &&
    isMainNeoBinding(root) &&
    isMainNeoBinding(binding) &&
    isSpeaker(binding.sessionId)
    ? {
        value: {
          binding,
          root,
        },
      }
    : { reason: { accepted: false, reason: 'avatar_required' } };
}

export function requirePublicationLifetime(
  proof: Proof,
  caller: OperationCaller,
  binding: NeoBinding | null,
  root: NeoBinding | null
): { value: Proof } | { reason: Rejection } {
  return caller.sessionId === proof.binding.sessionId &&
    binding?.kind === proof.binding.kind &&
    binding.projectId === proof.binding.projectId &&
    binding.sessionId === proof.binding.sessionId &&
    isMainNeoBinding(root) &&
    root.sessionId === proof.root.sessionId
    ? { value: proof }
    : { reason: { accepted: false, reason: 'publication_superseded' } };
}

const createNeoPublisher = (runtime: NeoPublicationRuntime) =>
  (superpipe({})('neo.publication.deliver') as PipelineAPI)
    .input(['input', 'caller', 'workOn'])
    .pipe(admitPublicationDraft, 'input', 'result:publication')
    .pipe(
      (draft: Draft) => {
        if (draft.deliverable && draft.details !== undefined)
          return {
            reason: { accepted: false as const, reason: 'deliverable_with_details' },
          };
        if (draft.deliverable && draft.cardReply !== undefined)
          return {
            reason: { accepted: false as const, reason: 'deliverable_card_reply' },
          };
        const refusal = draft.deliverable
          ? undefined
          : replyBodyRefusal({ text: draft.text, details: draft.details });
        return refusal
          ? { reason: { accepted: false as const, reason: refusal } }
          : { value: draft };
      },
      'publication',
      'result:publication'
    )
    .pipe((draft: Draft) => draft, 'publication', 'submitted')
    .pipe(
      (caller: OperationCaller) => runtime.getBinding(caller.sessionId ?? ''),
      'caller',
      'binding'
    )
    .pipe(() => runtime.getRootBinding(), 'caller', 'root')
    .pipe(
      (caller: OperationCaller, binding: NeoBinding | null, root: NeoBinding | null) =>
        requirePublicationProducer(
          caller,
          binding,
          root,
          runtime.isPublicationSpeaker ?? ((id) => id === root?.sessionId)
        ),
      ['caller', 'binding', 'root'],
      'result:publication'
    )
    .pipe(
      (draft: Draft, caller: OperationCaller, proof: Proof) =>
        draft.replyTo?.some((id) => !runtime.receivedHumanInput(caller.sessionId!, id))
          ? { reason: { accepted: false as const, reason: 'unknown_reply_target' } }
          : { value: proof },
      ['submitted', 'caller', 'publication'],
      'result:publication'
    )
    .pipe(
      (draft: Draft, caller: OperationCaller, proof: Proof) =>
        readCardArtifactFacts(
          draft.artifacts ?? [],
          caller.sessionId === frontSessionId(proof.root.sessionId.slice(4))
            ? { ...caller, sessionId: proof.root.sessionId, role: 'neo' }
            : caller,
          runtime.artifact
        ),
      ['submitted', 'caller', 'publication'],
      'registeredArtifacts'
    )
    .pipe(
      (
        draft: Draft,
        proof: Proof,
        registered: Awaited<ReturnType<typeof readCardArtifactFacts>>
      ) => {
        const unknown = unverifiedCardArtifact(draft.artifacts ?? [], registered);
        return unknown
          ? {
              reason: {
                accepted: false as const,
                reason: 'invalid_artifact_reference',
                detail: `Artifact "${unknown.artifactId}" is not one you can attach as given.`,
              },
            }
          : { value: proof };
      },
      ['submitted', 'publication', 'registeredArtifacts'],
      'result:publication'
    )
    .pipe(
      (draft: Draft, proof: Proof) => {
        const unknown = draft.links.find((link) => !runtime.hasProject(link.id));
        return unknown
          ? {
              reason: {
                accepted: false,
                reason: 'unknown_project',
                detail: `Unknown project link: ${unknown.id} (${unknown.label})`,
              },
            }
          : { value: proof };
      },
      ['submitted', 'publication'],
      'result:publication'
    )
    .pipe(
      async (draft: Draft, proof: Proof, caller: OperationCaller) => {
        const worker = draft.session;
        if (worker === null) return { reason: { accepted: false, reason: 'invalid_publication' } };
        const prior =
          worker === undefined
            ? runtime.publication(
                proof.root.sessionId.slice(4),
                publicationIdFor(proof.binding.sessionId, draft.requestId)
              )
            : null;
        if (prior) return { value: { ...proof, session: prior.session } };
        const session = worker ?? workerSession(runtime.sourceSession(caller.sessionId!));
        const target = workerSession(session);
        const status = target ? await runtime.lookupSession(target) : 'not_found';
        return worker && status !== 'found'
          ? {
              reason: {
                accepted: false,
                reason: status === 'not_found' ? 'unknown_session' : 'session_lookup_failed',
                detail:
                  status === 'not_found'
                    ? `Unknown session: ${worker}`
                    : `Session lookup failed: ${worker}. Retry the same requestId without changing the session id.`,
              },
            }
          : { value: { ...proof, session: status === 'found' ? session : undefined } };
      },
      ['submitted', 'publication', 'caller'],
      'result:publication'
    )
    .pipe(
      (draft: Draft, caller: OperationCaller, proof: Proof) => {
        const sessionId = caller.sessionId!;
        return {
          ...draft,
          session: proof.session,
          replyTo: draft.replyTo,
          cardReply: draft.cardReply?.sourceMessageIds.every((id) =>
            runtime.receivedHumanInput(sessionId, id)
          )
            ? draft.cardReply
            : undefined,
        };
      },
      ['submitted', 'caller', 'publication'],
      'draft'
    )
    .pipe(
      async (draft: Draft, proof: Proof): Promise<{ value: Proof } | { reason: Rejection }> => {
        if (!draft.card) return { value: proof };
        const root = proof.root.sessionId;
        if (proof.binding.sessionId === frontSessionId(root.slice(4)))
          return { reason: { accepted: false, reason: 'invalid_publication' } };
        const prior = runtime.publication(
          root.slice(4),
          publicationIdFor(
            proof.binding.sessionId,
            draft.progress ? frontProgressRequest(draft.replyTo!) : draft.requestId
          ),
          draft.cardReply
        );
        if (prior)
          return prior.card?.questionId === draft.card.questionId
            ? { value: { ...proof, card: prior.card } }
            : { reason: { accepted: false, reason: 'publication_conflict' } };
        const question = await runtime.conversationQuestion(root, draft.card.questionId);
        if (!question?.askId) return { reason: { accepted: false, reason: 'unknown_card' } };
        const state =
          question.state !== 'open' ? question.state : question.heldAt ? 'held' : 'open';
        return state === 'open'
          ? { value: { ...proof, card: { askId: question.askId, questionId: question.id } } }
          : {
              reason: {
                accepted: false,
                reason: 'card_not_open',
                detail: `Card ${question.id} is ${state}. Drop card or ask a new card, then retry the same requestId.`,
              },
            };
      },
      ['draft', 'publication'],
      'result:publication'
    )
    .pipe(
      (proof: Proof, caller: OperationCaller) =>
        requirePublicationLifetime(
          proof,
          caller,
          runtime.getBinding(proof.binding.sessionId),
          runtime.getRootBinding()
        ),
      ['publication', 'caller'],
      'result:publication'
    )
    .pipe(
      (draft: Draft, proof: Proof, workOn?: boolean) => {
        const {
          requestId,
          card: _card,
          spoken: _spoken,
          progress,
          deliverable: _deliverable,
          text: _rawText,
          details: _rawDetails,
          ...message
        } = draft;
        const { text, details } = foldPublicationDetails({
          text: _rawText,
          details: _rawDetails,
        });
        return runtime.append(
          {
            ...(progress
              ? {
                  producerInput: {
                    sessionId: proof.root.sessionId,
                    messageId: message.replyTo![0],
                  },
                }
              : {}),
            ...message,
            ...(proof.card ? { card: proof.card } : {}),
            ...(details === undefined
              ? message.cardReply
                ? { shortText: text, fullText: text }
                : { fullText: text, verbatim: true }
              : { shortText: text, fullText: details }),
            ...(_deliverable === undefined ? {} : { deliverable: _deliverable }),
            session: message.session ?? undefined,
            replyTo: progress ? undefined : message.replyTo,
            publicationId: publicationIdFor(
              proof.binding.sessionId,
              progress ? frontProgressRequest(message.replyTo!) : requestId
            ),
            conversationId: proof.root.sessionId.slice(4),
            ...(workOn === undefined ? {} : { workOn }),
          },
          proof.binding.sessionId
        );
      },
      ['draft', 'publication', 'workOn'],
      'publication'
    )
    .pipe(
      async (receipt: Receipt, draft: Draft, caller: OperationCaller) => {
        if (receipt.accepted && receipt.created)
          voiceDiagnostic('voice.publication.persisted', {
            sessionId: caller.sessionId,
            requestId: draft.requestId,
            publicationId: receipt.publication.publicationId,
            atMs: Date.now(),
          });
        if (!receipt.accepted) return receipt;
        const { versionCreated, ...saved } = receipt;
        const fresh = receipt.created || versionCreated === true;
        const version = receipt.publication.revisionId ?? receipt.publication.publicationId;
        const speech = await runtime.speech(
          runtime.getRootBinding()?.sessionId ?? caller.sessionId!,
          version,
          fresh ? draft.spoken : undefined
        );
        runtime.notify();
        return {
          ...saved,
          ...speech,
          guidance:
            fresh && !draft.spoken && speech.listening === 'yes'
              ? `Already shown to the user. The human is now listening: call ${caller.sessionId === frontSessionId(receipt.publication.conversationId) ? 'speech_say' : 'neo.speech.say'} once with a short spoken version and requestId "publication:${version}"; never re-publish the text.`
              : 'Already shown to the user; no assistant text this turn except a requested transcript/record or required scheduled-wake summary.',
        };
      },
      ['publication', 'draft', 'caller'],
      'publication'
    )
    .endAsync('publication') as (
    input: unknown,
    caller: OperationCaller,
    workOn?: boolean
  ) => Promise<Receipt>;

export function createNeoPublicationOperation(
  runtime: NeoPublicationRuntime,
  present?: (items: NeoPublication[]) => Promise<NeoPublication[]>
) {
  const publish = createNeoPublisher(runtime);
  const publishOperation = (superpipe({})('neo.publication.publish') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (input: Draft, caller: OperationCaller) => publish(input, caller),
      ['input', 'caller'],
      'receipt'
    )
    .pipe(
      async (result: Receipt) =>
        Result.parse(
          result.accepted && present
            ? { ...result, publication: (await present([result.publication]))[0] }
            : result
        ),
      'receipt',
      'result'
    )
    .endAsync('result') as (
    input: Draft,
    caller: OperationCaller
  ) => Promise<z.infer<typeof Result>>;
  const operation = defineOperation({
    name: 'neo.publication.publish',
    description: neoToolDescription('neo.publication.publish'),
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    inputSchema: Draft,
    resultSchema: Result,
    execute: (input, caller) => publishOperation(input, caller),
  });
  return { publish, operation };
}
