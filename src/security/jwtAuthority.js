import { createHmac, timingSafeEqual } from 'node:crypto';
import { craftUnauthorizedFault } from '../kernel/domainFaults.js';

function encodeBase64UrlSegment(rawSegmentText) {
  return Buffer.from(rawSegmentText, 'utf8').toString('base64url');
}

function decodeBase64UrlSegment(encodedSegmentText) {
  return Buffer.from(encodedSegmentText, 'base64url').toString('utf8');
}

export function createJwtAuthority(signingKeyMaterial, defaultLifetimeSeconds) {
  const hmacSecretBuffer = Buffer.from(signingKeyMaterial, 'utf8');

  function computeSignatureSegment(unsignedTokenBody) {
    return createHmac('sha256', hmacSecretBuffer).update(unsignedTokenBody, 'utf8').digest('base64url');
  }

  function mintAccessCredential(actorClaims, lifetimeOverrideSeconds = defaultLifetimeSeconds) {
    const issuedAtSeconds = Math.floor(Date.now() / 1000);
    const expiresAtSeconds = issuedAtSeconds + lifetimeOverrideSeconds;

    const headerEnvelope = encodeBase64UrlSegment(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const claimsEnvelope = encodeBase64UrlSegment(
      JSON.stringify({
        sub: actorClaims.actorIdentifier,
        role: actorClaims.actorRole,
        name: actorClaims.displayTitle,
        iat: issuedAtSeconds,
        exp: expiresAtSeconds,
      })
    );

    const unsignedTokenBody = `${headerEnvelope}.${claimsEnvelope}`;
    const signatureSegment = computeSignatureSegment(unsignedTokenBody);
    return `${unsignedTokenBody}.${signatureSegment}`;
  }

  function verifyAccessCredential(rawJwtCredential) {
    if (typeof rawJwtCredential !== 'string' || rawJwtCredential.trim().length === 0) {
      throw craftUnauthorizedFault('MISSING_TOKEN', 'Authentication token is required.');
    }
    const tokenFragments = rawJwtCredential.trim().split('.');
    if (tokenFragments.length !== 3) {
      throw craftUnauthorizedFault('INVALID_TOKEN', 'Malformed JWT token structure.');
    }

    const [headerFragment, claimsFragment, suppliedSignatureFragment] = tokenFragments;
    const unsignedTokenBody = `${headerFragment}.${claimsFragment}`;
    const expectedSignatureFragment = computeSignatureSegment(unsignedTokenBody);

    const suppliedBytes = Buffer.from(suppliedSignatureFragment, 'utf8');
    const expectedBytes = Buffer.from(expectedSignatureFragment, 'utf8');
    if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
      throw craftUnauthorizedFault('INVALID_TOKEN_SIGNATURE', 'JWT signature verification failed.');
    }

    let decodedHeader;
    let decodedClaims;
    try {
      decodedHeader = JSON.parse(decodeBase64UrlSegment(headerFragment));
      decodedClaims = JSON.parse(decodeBase64UrlSegment(claimsFragment));
    } catch {
      throw craftUnauthorizedFault('INVALID_TOKEN', 'Unable to decode JWT payload.');
    }

    if (decodedHeader.alg !== 'HS256') {
      throw craftUnauthorizedFault('UNSUPPORTED_TOKEN_ALG', 'Only HS256 JWT tokens are accepted.');
    }

    const currentEpochSeconds = Math.floor(Date.now() / 1000);
    if (typeof decodedClaims.exp !== 'number' || decodedClaims.exp <= currentEpochSeconds) {
      throw craftUnauthorizedFault('TOKEN_EXPIRED', 'Authentication token has expired.');
    }

    if (!decodedClaims.sub || !decodedClaims.role) {
      throw craftUnauthorizedFault('INVALID_TOKEN_CLAIMS', 'JWT token missing subject or role claim.');
    }

    return {
      actorIdentifier: decodedClaims.sub,
      actorRole: decodedClaims.role,
      displayTitle: decodedClaims.name || decodedClaims.sub,
      expiresAtSeconds: decodedClaims.exp,
    };
  }

  return {
    mintAccessCredential,
    verifyAccessCredential,
  };
}
