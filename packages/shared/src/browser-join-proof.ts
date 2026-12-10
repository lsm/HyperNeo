export const joinCompleteMessage = (requestId: string, bindNonce: string, hash: string) =>
  `join-complete:${requestId}:${bindNonce}:${hash}`;

export const joinPollMessage = (requestId: string, bindNonce: string) =>
  `join-poll:${requestId}:${bindNonce}`;
