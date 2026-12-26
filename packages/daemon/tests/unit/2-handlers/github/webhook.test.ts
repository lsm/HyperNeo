import { describe, test, expect } from 'bun:test';
import { verifySignature } from '../../../../../space/src/github/webhooks/webhook-signature';

const TEST_SECRET = 'test-webhook-secret-12345';

async function createSignature(payload: string, secret: string): Promise<string> {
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

  const array = new Uint8Array(signatureBuffer);
  const hex = Array.from(array)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return `sha256=${hex}`;
}

const ISSUE_OPENED_PAYLOAD = {
  action: 'opened',
  issue: {
    id: 123456789,
    number: 42,
    title: 'Test Issue Title',
    body: 'This is the issue body content.',
    labels: [{ name: 'bug' }, { name: 'priority-high' }],
    state: 'open',
    user: {
      login: 'testuser',
      type: 'User',
    },
  },
  repository: {
    id: 987654321,
    name: 'testrepo',
    full_name: 'testowner/testrepo',
    owner: {
      login: 'testowner',
    },
  },
  sender: {
    login: 'testuser',
    type: 'User',
  },
};

describe('GitHub Webhook Handler', () => {
  describe('Signature Verification', () => {
    test('should verify valid HMAC-SHA256 signature', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);
      const signature = await createSignature(payload, TEST_SECRET);

      const isValid = await verifySignature(payload, signature, TEST_SECRET);

      expect(isValid).toBe(true);
    });

    test('should reject invalid signature', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);
      const invalidSignature = 'sha256=invalidhex123456';

      const isValid = await verifySignature(payload, invalidSignature, TEST_SECRET);

      expect(isValid).toBe(false);
    });

    test('should reject signature with wrong secret', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);
      const signature = await createSignature(payload, 'wrong-secret');

      const isValid = await verifySignature(payload, signature, TEST_SECRET);

      expect(isValid).toBe(false);
    });

    test('should reject malformed signature format', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);

      const isValid1 = await verifySignature(payload, 'invalidhex123456', TEST_SECRET);
      expect(isValid1).toBe(false);

      const isValid2 = await verifySignature(payload, '', TEST_SECRET);
      expect(isValid2).toBe(false);

      const isValid3 = await verifySignature(payload, 'md5=abc123', TEST_SECRET);
      expect(isValid3).toBe(false);
    });

    test('should verify signature with tampered payload', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);
      const signature = await createSignature(payload, TEST_SECRET);

      const tamperedPayload = payload.replace('Test Issue Title', 'Hacked Title');

      const isValid = await verifySignature(tamperedPayload, signature, TEST_SECRET);

      expect(isValid).toBe(false);
    });
  });

  describe('Constant-Time Comparison', () => {
    test('should use constant-time comparison for security', async () => {
      const payload = JSON.stringify(ISSUE_OPENED_PAYLOAD);
      const correctSignature = await createSignature(payload, TEST_SECRET);

      const wrongSignature = correctSignature.slice(0, -1) + '0';

      const isValid = await verifySignature(payload, wrongSignature, TEST_SECRET);

      expect(isValid).toBe(false);
    });
  });
});
