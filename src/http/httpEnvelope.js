import { craftValidationFault } from '../kernel/domainFaults.js';

const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

export function readRawBodyOctets(incomingEnvelope) {
  return new Promise((resolvePromise, rejectPromise) => {
    const accumulatedChunks = [];
    let runningByteTotal = 0;

    incomingEnvelope.on('data', (wireChunk) => {
      runningByteTotal += wireChunk.length;
      if (runningByteTotal > MAX_PAYLOAD_BYTES) {
        incomingEnvelope.destroy();
        rejectPromise(craftValidationFault('Request payload exceeds maximum allowed size (2 MB).'));
        return;
      }
      accumulatedChunks.push(wireChunk);
    });

    incomingEnvelope.on('end', () => {
      resolvePromise(Buffer.concat(accumulatedChunks));
    });

    incomingEnvelope.on('error', (streamFailure) => {
      rejectPromise(streamFailure);
    });
  });
}

export async function readParsedJsonBody(incomingEnvelope) {
  const rawOctets = await readRawBodyOctets(incomingEnvelope);
  if (rawOctets.length === 0) {
    return {};
  }
  try {
    return JSON.parse(rawOctets.toString('utf8'));
  } catch {
    throw craftValidationFault('Request body must contain valid JSON.');
  }
}

export function writeJsonReply(outboundReply, httpStatusNumeric, responseBody, extraHeaderBag = {}) {
  const serializedPayload = JSON.stringify(responseBody);
  outboundReply.writeHead(httpStatusNumeric, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(serializedPayload, 'utf8'),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Signature',
    ...extraHeaderBag,
  });
  outboundReply.end(serializedPayload);
}

export function writeHtmlReply(outboundReply, httpStatusNumeric, htmlMarkupText) {
  outboundReply.writeHead(httpStatusNumeric, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(htmlMarkupText, 'utf8'),
    'Access-Control-Allow-Origin': '*',
  });
  outboundReply.end(htmlMarkupText);
}

export function extractBearerCredential(incomingEnvelope, parsedSearchParams) {
  const authHeaderLine = incomingEnvelope.headers.authorization;
  if (typeof authHeaderLine === 'string' && authHeaderLine.toLowerCase().startsWith('bearer ')) {
    return authHeaderLine.slice(7).trim();
  }
  const queryTokenCandidate = parsedSearchParams?.get('token');
  if (queryTokenCandidate && queryTokenCandidate.trim().length > 0) {
    return queryTokenCandidate.trim();
  }
  return '';
}

export function resolveCallerIpAddress(incomingEnvelope) {
  const forwardedChain = incomingEnvelope.headers['x-forwarded-for'];
  if (typeof forwardedChain === 'string' && forwardedChain.trim().length > 0) {
    return forwardedChain.split(',')[0].trim();
  }
  return incomingEnvelope.socket?.remoteAddress || 'unknown-client';
}
