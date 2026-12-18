import type { ArtifactRef, PublicHandoffReference } from './artifact-file.ts';
import type { MediaDisplay } from './media-present.ts';

import type { NeoMessageOrigin } from './neo-message.ts';
import type { NeoQuestionSource, NeoStatusCode } from './neo-ask.ts';

export const NEO_SHORT_TEXT_LIMIT = 4000;
export const NEO_REPLY_FIELD_LIMIT = 16000;
export const NEO_DELIVERABLE_CHAR_LIMIT = 4 * NEO_REPLY_FIELD_LIMIT;
export const NEO_REPLY_CHAR_LIMIT = 400;
export const NEO_REPLY_WORD_LIMIT = 60;
export const NEO_FRONT_REPLY_CHAR_LIMIT = 150;
export const NEO_FRONT_ACK_CHAR_LIMIT = 80;

export const neoCharCount = (value: string): number => [...value].length;

export interface NeoCardReply {
  readonly sourceMessageIds: readonly string[];
  readonly askId?: string;
  readonly questionId: string;
  readonly mutationId: string;
}

export interface NeoPublicationCard {
  readonly askId: string;
  readonly questionId: string;
}

export interface NeoPublicationLink {
  readonly label: string;
  readonly kind: 'project' | 'work' | 'consultation';
  readonly id: string;
}

export interface NeoPublicationRevision extends Partial<MediaDisplay> {
  readonly revisionId: string;
  readonly card?: NeoPublicationCard;
  readonly shortText?: string;
  readonly fullText: string;
  readonly session?: string;
  readonly sessionSource?: NeoQuestionSource | null;
  readonly createdAt: string;
  readonly producerInput?: NeoMessageOrigin;
  readonly askOrigin?: NeoMessageOrigin;
  readonly awaiting?: string;
}

export interface NeoPublicationInput {
  readonly artifacts?: readonly (ArtifactRef | PublicHandoffReference)[];
  readonly card?: NeoPublicationCard;
  readonly cardReply?: NeoCardReply;
  readonly conversationId: string;
  readonly publicationId: string;
  readonly askOrigin?: NeoMessageOrigin;
  readonly producerInput?: NeoMessageOrigin;
  readonly shortText?: string;
  readonly textCodes?: readonly NeoStatusCode[];
  readonly verbatim?: true;
  readonly fullText: string;
  readonly deliverable?: true;
  readonly session?: string;
  readonly links: readonly NeoPublicationLink[];
  readonly triggerId?: string;
  readonly replyTo?: readonly string[];
  readonly askSummary?: string;
  readonly awaiting?: string;
  readonly editedAt?: string;
  readonly editedBy?: string;
  readonly answerInput?: NeoMessageOrigin;
  readonly answerOrigin?: NeoMessageOrigin;
  readonly languageMismatch?: string;
  readonly requestedLanguage?: string;
  readonly revisionId?: string;
  readonly revisions?: readonly NeoPublicationRevision[];
  readonly publishedBy?: 'front' | 'neo';
  readonly workOn?: boolean;
}

export interface NeoPublication extends NeoPublicationInput, Partial<MediaDisplay> {
  readonly sessionSource?: NeoQuestionSource | null;
  readonly sequence: number;
  readonly createdAt: string;
}

export type NeoPublicationAppendResult =
  | { accepted: true; created: boolean; publication: NeoPublication }
  | { accepted: false; reason: 'unknown_card' }
  | { accepted: false; reason: 'card_not_open' | 'card_stale'; detail: string }
  | {
      accepted: false;
      reason: 'invalid_publication' | 'publication_conflict' | 'publication_superseded';
    };
