import { createHmac, timingSafeEqual } from 'node:crypto';
import { craftUnauthorizedFault } from '../kernel/domainFaults.js';

export function computeWebhookSignatureHeader(webhookSecretKey, rawBodyOctets, timestampSeconds) {
  const signedPayloadBuffer = Buffer.concat([
    Buffer.from(`${timestampSeconds}.`, 'utf8'),
    Buffer.isBuffer(rawBodyOctets) ? rawBodyOctets : Buffer.from(rawBodyOctets, 'utf8'),
  ]);
  const digestHexString = createHmac('sha256', webhookSecretKey).update(signedPayloadBuffer).digest('hex');
  return `t=${timestampSeconds},v1=${digestHexString}`;
}

export function parseSignatureHeaderLine(signatureHeaderLine) {
  if (typeof signatureHeaderLine !== 'string' || signatureHeaderLine.trim().length === 0) {
    throw craftUnauthorizedFault('MISSING_WEBHOOK_SIGNATURE', 'Missing X-Signature header.');
  }

  let timestampSeconds = null;
  const candidateHexDigests = [];

  for (const attributePiece of signatureHeaderLine.split(',')) {
    const trimmedPiece = attributePiece.trim();
    const equalsPosition = trimmedPiece.indexOf('=');
    if (equalsPosition <= 0) {
      continue;
    }
    const pieceLabel = trimmedPiece.slice(0, equalsPosition).trim();
    const pieceLiteral = trimmedPiece.slice(equalsPosition + 1).trim();
    if (pieceLabel === 't') {
      if (!/^\d+$/.test(pieceLiteral)) {
        throw craftUnauthorizedFault('INVALID_WEBHOOK_SIGNATURE', 'Webhook timestamp must be unix seconds.');
      }
      timestampSeconds = Number.parseInt(pieceLiteral, 10);
    } else if (pieceLabel === 'v1' && /^[0-9a-fA-F]{64}$/.test(pieceLiteral)) {
      candidateHexDigests.push(pieceLiteral.toLowerCase());
    }
  }

  if (timestampSeconds === null || candidateHexDigests.length === 0) {
    throw craftUnauthorizedFault(
      'INVALID_WEBHOOK_SIGNATURE',
      'X-Signature must contain t=<unix seconds>,v1=<hex HMAC-SHA256>.'
    );
  }

  return { timestampSeconds, candidateHexDigests };
}

export function verifyPaymentWebhookSignature({
  signatureHeaderLine,
  rawBodyOctets,
  webhookSecretKey,
  toleranceWindowSeconds,
  referenceEpochSeconds = Math.floor(Date.now() / 1000),
}) {
  const { timestampSeconds, candidateHexDigests } = parseSignatureHeaderLine(signatureHeaderLine);
  const clockSkewSeconds = Math.abs(referenceEpochSeconds - timestampSeconds);

  if (clockSkewSeconds > toleranceWindowSeconds) {
    throw craftUnauthorizedFault('WEBHOOK_SIGNATURE_EXPIRED', 'Webhook signature timestamp is outside tolerance window.', {
      skew_seconds: clockSkewSeconds,
      tolerance_seconds: toleranceWindowSeconds,
    });
  }

  const signedPayloadBuffer = Buffer.concat([
    Buffer.from(`${timestampSeconds}.`, 'utf8'),
    rawBodyOctets,
  ]);
  const expectedDigestBytes = createHmac('sha256', webhookSecretKey).update(signedPayloadBuffer).digest();

  const digestVerified = candidateHexDigests.some((suppliedHexDigest) => {
    const suppliedDigestBytes = Buffer.from(suppliedHexDigest, 'hex');
    return (
      suppliedDigestBytes.length === expectedDigestBytes.length &&
      timingSafeEqual(suppliedDigestBytes, expectedDigestBytes)
    );
  });

  if (!digestVerified) {
    throw craftUnauthorizedFault('INVALID_WEBHOOK_SIGNATURE', 'Webhook HMAC-SHA256 signature mismatch.');
  }

  return { timestampSeconds, clockSkewSeconds };
}
