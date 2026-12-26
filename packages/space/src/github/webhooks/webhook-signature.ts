import { Logger } from '../../../../daemon/src/lib/logger.ts';

const log = new Logger('github-webhook');

export async function verifySignature(
  payload: string,
  signature: string,
  secret: string
): Promise<boolean> {
  const signatureParts = signature.split('=');
  if (signatureParts.length !== 2 || signatureParts[0] !== 'sha256') {
    log.error('Invalid signature format');
    return false;
  }

  const expectedHex = signatureParts[1];
  if (!expectedHex) {
    return false;
  }

  try {
    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    const payloadData = encoder.encode(payload);
    const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, payloadData);

    const computedHex = bufferToHex(signatureBuffer);

    return constantTimeEqual(computedHex, expectedHex);
  } catch (error) {
    log.error('Signature verification failed', error);
    return false;
  }
}

function bufferToHex(buffer: ArrayBuffer): string {
  const array = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let i = 0; i < array.length; i++) {
    parts.push(array[i]!.toString(16).padStart(2, '0'));
  }
  return parts.join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}
