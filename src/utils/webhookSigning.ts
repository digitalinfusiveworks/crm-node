// D-35: Webhook Request Signing
import crypto from 'crypto';

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'default-webhook-secret-change-me';

/**
 * D-35: Sign webhook payload with HMAC-SHA256
 */
export function signWebhookPayload(payload: any): {
  signature: string;
  timestamp: string;
} {
  const timestamp = Date.now().toString();
  const payloadString = JSON.stringify(payload);

  // Create signature: HMAC-SHA256 of "timestamp.payload"
  const signatureData = `${timestamp}.${payloadString}`;
  const signature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(signatureData)
    .digest('hex');

  return {
    signature,
    timestamp,
  };
}

/**
 * D-35: Verify webhook signature
 */
export function verifyWebhookSignature(
  payload: any,
  signature: string,
  timestamp: string,
  maxAge = 300000 // 5 minutes
): boolean {
  try {
    // Check timestamp freshness
    const payloadTimestamp = parseInt(timestamp, 10);
    const age = Date.now() - payloadTimestamp;

    if (age > maxAge) {
      console.warn('Webhook timestamp too old:', age);
      return false;
    }

    // Recreate signature
    const payloadString = JSON.stringify(payload);
    const signatureData = `${timestamp}.${payloadString}`;
    const expectedSignature = crypto
      .createHmac('sha256', WEBHOOK_SECRET)
      .update(signatureData)
      .digest('hex');

    // Constant-time comparison to prevent timing attacks
    return crypto.timingSafeEqual(
      Buffer.from(signature),
      Buffer.from(expectedSignature)
    );
  } catch (error) {
    console.error('Webhook verification error:', error);
    return false;
  }
}

/**
 * D-35: Add signature headers to webhook request
 */
export function getWebhookHeaders(payload: any): {
  'X-Webhook-Signature': string;
  'X-Webhook-Timestamp': string;
  'X-Webhook-Version': string;
} {
  const { signature, timestamp } = signWebhookPayload(payload);

  return {
    'X-Webhook-Signature': signature,
    'X-Webhook-Timestamp': timestamp,
    'X-Webhook-Version': '1.0',
  };
}

/**
 * D-35: Webhook payload wrapper with signature
 */
export function wrapWebhookPayload(event: string, data: any): any {
  return {
    event,
    data,
    version: '1.0',
    sentAt: new Date().toISOString(),
  };
}
