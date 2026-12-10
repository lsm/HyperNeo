import type { ChatMessage } from '../state-types.ts';

export const SESSION_TRANSCRIPT_PAGE_SIZE = 20;

export type SessionTurnSummary = {
  replies: ChatMessage[];
  tools: number;
  thinking: number;
  current?: {
    name: string;
    summary: string;
    status: 'running' | 'completed' | 'failed' | 'interrupted';
  };
  ended: boolean;
  end: number;
  revision: number;
};

export type SessionTranscriptRow = ChatMessage & {
  id: string;
  timestamp: number;
  rowid: number;
  turn?: SessionTurnSummary;
};
