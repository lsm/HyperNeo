import type { MessageDeliveryMode, MessageImage, Session } from '@hyperneo/shared';
import { useCallback, useRef } from 'preact/hooks';
import { connectionManager } from '../lib/connection-manager';
import { planMessageSend } from '../lib/message-send-plan';
import { enqueueAction } from '../lib/outbound-queue';
import { connectionState } from '../lib/state';
import { toast } from '../lib/toast';
import { sanitizeUserError } from '../lib/user-error';

export interface UseSendMessageOptions {
  sessionId: string;
  session: Session | null;
  isSending: boolean;
  allowQueueWhileProcessing?: boolean;
  onSendStart: () => void;
  onSendComplete: () => void;
  onError: (error: string) => void;
  onMessageAccepted?: (messageId: string) => void;
}

export interface UseSendMessageResult {
  sendMessage: (
    content: string,
    images?: MessageImage[],
    deliveryMode?: MessageDeliveryMode
  ) => Promise<boolean>;
  clearSendTimeout: () => void;
}

const SEND_TIMEOUT_MS = 15000;

export function useSendMessage({
  sessionId,
  session,
  isSending,
  allowQueueWhileProcessing = false,
  onSendStart,
  onSendComplete,
  onError,
  onMessageAccepted,
}: UseSendMessageOptions): UseSendMessageResult {
  const sendTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSendTimeout = useCallback(() => {
    if (sendTimeoutRef.current) {
      clearTimeout(sendTimeoutRef.current);
      sendTimeoutRef.current = null;
    }
  }, []);

  const sendMessage = useCallback(
    async (
      content: string,
      images?: MessageImage[],
      deliveryMode: MessageDeliveryMode = 'immediate'
    ) => {
      const connected = connectionState.value === 'connected';
      const hub = connected ? connectionManager.getHubIfConnected() : null;
      const plan = planMessageSend({
        sessionId,
        content,
        images,
        deliveryMode,
        isSending,
        allowQueue: allowQueueWhileProcessing,
        archived: session?.status === 'archived',
        connected,
        hubReady: !!hub,
      });

      if (plan.kind === 'ignore') return false;
      if (plan.kind === 'reject') {
        toast.error(plan.error);
        return false;
      }
      if (plan.kind === 'queue') {
        if (!plan.executeImmediately) onSendStart();
        enqueueAction(
          plan.label,
          async () => {
            const queuedHub = connectionManager.getHubIfConnected();
            if (!queuedHub) throw new Error('Not connected');
            const result = await queuedHub.request<{ messageId?: string }>(
              'message.send',
              plan.payload
            );
            if (result?.messageId) onMessageAccepted?.(result.messageId);
          },
          { executeImmediately: plan.executeImmediately }
        );
        toast.info('Message queued — will send when reconnected.');
        if (!plan.executeImmediately) onSendComplete();
        return true;
      }

      try {
        onSendStart();

        sendTimeoutRef.current = setTimeout(() => {
          onSendComplete();
          onError('Message send timed out.');
          toast.error('Message send timed out.');
        }, SEND_TIMEOUT_MS);

        const result = await hub!.request<{ messageId?: string }>('message.send', plan.payload);
        if (result?.messageId) {
          onMessageAccepted?.(result.messageId);
        }

        clearSendTimeout();
        return true;
      } catch (err) {
        const message = sanitizeUserError(err);
        onError(message);
        toast.error(message);
        onSendComplete();
        clearSendTimeout();
        return false;
      }
    },
    [
      sessionId,
      session,
      isSending,
      allowQueueWhileProcessing,
      onSendStart,
      onSendComplete,
      onError,
      clearSendTimeout,
      onMessageAccepted,
    ]
  );

  return {
    sendMessage,
    clearSendTimeout,
  };
}
