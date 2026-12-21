import { createHash } from 'node:crypto';

const RFC6455_GUID_MAGIC = '258EAFA5-E914-47DA-95AB-C5AB0DC85B11';

export function computeWebSocketAcceptToken(clientKeyHeader) {
  return createHash('sha1')
    .update(`${clientKeyHeader.trim()}${RFC6455_GUID_MAGIC}`, 'utf8')
    .digest('base64');
}

export function encodeWebSocketTextFrame(textMessage) {
  const utf8Octets = Buffer.from(textMessage, 'utf8');
  const payloadLength = utf8Octets.length;

  let headerOctets;
  if (payloadLength < 126) {
    headerOctets = Buffer.alloc(2);
    headerOctets[0] = 0x81; // FIN + text opcode
    headerOctets[1] = payloadLength;
  } else if (payloadLength < 65536) {
    headerOctets = Buffer.alloc(4);
    headerOctets[0] = 0x81;
    headerOctets[1] = 126;
    headerOctets.writeUInt16BE(payloadLength, 2);
  } else {
    headerOctets = Buffer.alloc(10);
    headerOctets[0] = 0x81;
    headerOctets[1] = 127;
    headerOctets.writeBigUInt64BE(BigInt(payloadLength), 2);
  }

  return Buffer.concat([headerOctets, utf8Octets]);
}

export function encodeWebSocketPongFrame(echoPayload = Buffer.alloc(0)) {
  const trimmedEcho = echoPayload.subarray(0, 125);
  return Buffer.concat([Buffer.from([0x8a, trimmedEcho.length]), trimmedEcho]);
}

export function decodeWebSocketClientFrame(incomingChunk) {
  if (!incomingChunk || incomingChunk.length < 2) {
    return null;
  }
  const frameOpcode = incomingChunk[0] & 0x0f;
  const isMasked = (incomingChunk[1] & 0x80) !== 0;
  let bodyLength = incomingChunk[1] & 0x7f;
  let cursorOffset = 2;

  if (bodyLength === 126) {
    if (incomingChunk.length < 4) return null;
    bodyLength = incomingChunk.readUInt16BE(2);
    cursorOffset = 4;
  } else if (bodyLength === 127) {
    if (incomingChunk.length < 10) return null;
    bodyLength = Number(incomingChunk.readBigUInt64BE(2));
    cursorOffset = 10;
  }

  const maskKeyOffset = cursorOffset;
  if (isMasked) {
    cursorOffset += 4;
  }
  if (incomingChunk.length < cursorOffset + bodyLength) {
    return null;
  }

  const decodedPayload = Buffer.alloc(bodyLength);
  for (let byteCursor = 0; byteCursor < bodyLength; byteCursor += 1) {
    const rawOctet = incomingChunk[cursorOffset + byteCursor];
    decodedPayload[byteCursor] = isMasked
      ? rawOctet ^ incomingChunk[maskKeyOffset + (byteCursor % 4)]
      : rawOctet;
  }

  return {
    opcode: frameOpcode,
    payloadBuffer: decodedPayload,
    consumedBytes: cursorOffset + bodyLength,
  };
}
