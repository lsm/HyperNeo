import type { MessageDeliveryMode, MessageImage } from '@hyperneo/shared';

export interface SendPayload {
  sessionId: string;
  content: string;
  images?: MessageImage[];
  deliveryMode?: MessageDeliveryMode;
}

export type MessageSendPlan =
  | { kind: 'ignore' }
  | { kind: 'reject'; error: string }
  | { kind: 'queue'; label: string; payload: SendPayload; executeImmediately: boolean }
  | { kind: 'send'; payload: SendPayload };

export function planMessageSend(input: {
  sessionId: string;
  content: string;
  images?: MessageImage[];
  deliveryMode: MessageDeliveryMode;
  isSending: boolean;
  allowQueue: boolean;
  archived: boolean;
  connected: boolean;
  hubReady: boolean;
}): MessageSendPlan {
  const { sessionId, content, images, deliveryMode } = input;
  if (!content.trim() || (input.isSending && !input.allowQueue)) return { kind: 'ignore' };
  if (input.archived) return { kind: 'reject', error: 'Cannot send messages to archived sessions' };

  const payload: SendPayload = { sessionId, content, images };
  if (deliveryMode !== 'immediate') payload.deliveryMode = deliveryMode;

  if (input.connected && input.hubReady) return { kind: 'send', payload };
  const label = content.length > 40 ? `Message: ${content.slice(0, 40)}…` : `Message: ${content}`;
  return { kind: 'queue', label, payload, executeImmediately: !input.connected };
}
