import { createConnection } from 'node:net';

const GEO_INDEX_KEY = 'tomato:fleet:geo';
const HEARTBEAT_ZSET_KEY = 'tomato:fleet:heartbeats';

function encodeRespCommand(commandSegments) {
  const chunkList = [`*${commandSegments.length}\r\n`];
  for (const segmentText of commandSegments) {
    const segmentLiteral = String(segmentText);
    const segmentByteLength = Buffer.byteLength(segmentLiteral, 'utf8');
    chunkList.push(`$${segmentByteLength}\r\n${segmentLiteral}\r\n`);
  }
  return chunkList.join('');
}

export function createRedisGeoAdapter(redisConnectionUri) {
  if (!redisConnectionUri) {
    return null;
  }

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(redisConnectionUri);
  } catch {
    return null;
  }

  const brokerHost = parsedEndpoint.hostname || '127.0.0.1';
  const brokerPort = Number.parseInt(parsedEndpoint.port || '6379', 10);
  const brokerPassword = parsedEndpoint.password ? decodeURIComponent(parsedEndpoint.password) : '';

  let wireSocket = null;
  let connectionReady = false;
  let outboundAvailable = true;

  function ensureSocketOpen() {
    if (wireSocket && !wireSocket.destroyed) {
      return wireSocket;
    }
    wireSocket = createConnection({ host: brokerHost, port: brokerPort });
    wireSocket.setKeepAlive(true, 10000);
    wireSocket.on('connect', () => {
      connectionReady = true;
      outboundAvailable = true;
      if (brokerPassword) {
        wireSocket.write(encodeRespCommand(['AUTH', brokerPassword]));
      }
    });
    wireSocket.on('error', () => {
      connectionReady = false;
      outboundAvailable = false;
    });
    wireSocket.on('close', () => {
      connectionReady = false;
      wireSocket = null;
    });
    return wireSocket;
  }

  function mirrorPingToRedis({ courierIdentifier, lat, lng, beaconEpochMs }) {
    if (!outboundAvailable) {
      return;
    }
    try {
      const activeSocket = ensureSocketOpen();
      const pipelineFrames =
        encodeRespCommand(['GEOADD', GEO_INDEX_KEY, lng, lat, courierIdentifier]) +
        encodeRespCommand(['ZADD', HEARTBEAT_ZSET_KEY, beaconEpochMs, courierIdentifier]);
      activeSocket.write(pipelineFrames);
    } catch {
      connectionReady = false;
    }
  }

  function mirrorOfflineEvictionToRedis(staleCourierIds) {
    if (!outboundAvailable || !staleCourierIds.length) {
      return;
    }
    try {
      const activeSocket = ensureSocketOpen();
      const pipelineFrames =
        encodeRespCommand(['ZREM', GEO_INDEX_KEY, ...staleCourierIds]) +
        encodeRespCommand(['ZREM', HEARTBEAT_ZSET_KEY, ...staleCourierIds]);
      activeSocket.write(pipelineFrames);
    } catch {
      connectionReady = false;
    }
  }

  function shutdownRedisAdapter() {
    if (wireSocket) {
      wireSocket.destroy();
      wireSocket = null;
    }
    connectionReady = false;
  }

  return {
    mirrorPingToRedis,
    mirrorOfflineEvictionToRedis,
    isConnected: () => connectionReady,
    shutdownRedisAdapter,
  };
}
