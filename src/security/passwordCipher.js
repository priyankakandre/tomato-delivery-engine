import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const DERIVED_KEY_BYTES = 64;

export function hashPassphrase(plainPassphrase) {
  const randomSaltHex = randomBytes(16).toString('hex');
  const derivedDigestHex = scryptSync(plainPassphrase, randomSaltHex, DERIVED_KEY_BYTES).toString('hex');
  return `${randomSaltHex}:${derivedDigestHex}`;
}

export function verifyPassphrase(plainPassphrase, storedCompoundDigest) {
  if (typeof storedCompoundDigest !== 'string' || !storedCompoundDigest.includes(':')) {
    return false;
  }
  const [saltHex, storedDigestHex] = storedCompoundDigest.split(':');
  if (!saltHex || !storedDigestHex) {
    return false;
  }
  const computedDigestBuffer = scryptSync(plainPassphrase, saltHex, DERIVED_KEY_BYTES);
  const storedDigestBuffer = Buffer.from(storedDigestHex, 'hex');
  if (computedDigestBuffer.length !== storedDigestBuffer.length) {
    return false;
  }
  return timingSafeEqual(computedDigestBuffer, storedDigestBuffer);
}
