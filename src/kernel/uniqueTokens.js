import { randomUUID, randomBytes, createHash } from 'node:crypto';

export function mintPrefixedIdentifier(categoryPrefix) {
  const compactUuidSegment = randomUUID().replace(/-/g, '');
  return `${categoryPrefix}_${compactUuidSegment.slice(0, 20)}`;
}

export function mintTraceIdentifier() {
  return `trc_${randomBytes(8).toString('hex')}`;
}

export function computeCanonicalFingerprint(structuredInput) {
  const canonicalJsonText = serializeDeterministically(structuredInput);
  return createHash('sha256').update(canonicalJsonText, 'utf8').digest('hex');
}

function serializeDeterministically(arbitraryNode) {
  if (arbitraryNode === null || typeof arbitraryNode !== 'object') {
    return JSON.stringify(arbitraryNode);
  }
  if (Array.isArray(arbitraryNode)) {
    const serializedElements = arbitraryNode.map((elementNode) => serializeDeterministically(elementNode));
    return `[${serializedElements.join(',')}]`;
  }
  const sortedPropertyNames = Object.keys(arbitraryNode).sort();
  const serializedPairs = sortedPropertyNames.map(
    (propertyTitle) => `${JSON.stringify(propertyTitle)}:${serializeDeterministically(arbitraryNode[propertyTitle])}`
  );
  return `{${serializedPairs.join(',')}}`;
}
