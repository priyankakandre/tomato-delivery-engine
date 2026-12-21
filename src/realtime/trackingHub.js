import { computeHaversineKilometers, estimateTravelMinutes } from '../kernel/haversineMath.js';
import {
  computeWebSocketAcceptToken,
  decodeWebSocketClientFrame,
  encodeWebSocketPongFrame,
  encodeWebSocketTextFrame,
} from './webSocketCodec.js';

export function createTrackingHub({ ledger, settings, spatialStore }) {
  const parcelSseChannels = new Map();
  const parcelWsChannels = new Map();

  const updateParcelEtaStmt = ledger.connection.prepare(
    'UPDATE parcel_orders SET estimated_eta_minutes = ? WHERE parcel_identifier = ?'
  );

  function addChannelMember(channelRegistry, parcelIdentifier, subscriberEntry) {
    let channelSet = channelRegistry.get(parcelIdentifier);
    if (!channelSet) {
      channelSet = new Set();
      channelRegistry.set(parcelIdentifier, channelSet);
    }
    channelSet.add(subscriberEntry);
  }

  function removeChannelMember(channelRegistry, parcelIdentifier, subscriberEntry) {
    const channelSet = channelRegistry.get(parcelIdentifier);
    if (!channelSet) {
      return;
    }
    channelSet.delete(subscriberEntry);
    if (channelSet.size === 0) {
      channelRegistry.delete(parcelIdentifier);
    }
  }

  function buildParcelSnapshot(parcelIdentifier) {
    const parcelRow = ledger.connection
      .prepare('SELECT * FROM parcel_orders WHERE parcel_identifier = ?')
      .get(parcelIdentifier);
    if (!parcelRow) {
      return null;
    }

    let liveCourierLocation = null;
    let remainingKm = null;
    let computedEtaMinutes = parcelRow.estimated_eta_minutes;

    if (parcelRow.assigned_courier_identifier) {
      const liveBeacon = spatialStore.fetchCourierBeacon(parcelRow.assigned_courier_identifier);
      if (liveBeacon) {
        liveCourierLocation = {
          lat: liveBeacon.lat,
          lng: liveBeacon.lng,
          heading_deg: liveBeacon.headingDeg,
          speed_kmh: liveBeacon.speedKmh,
          online: liveBeacon.online,
          updated_at: new Date(liveBeacon.beaconEpochMs).toISOString(),
        };
        const legs = computeRemainingEta(parcelRow, liveBeacon.lat, liveBeacon.lng, liveBeacon.speedKmh);
        remainingKm = legs.remainingKm;
        computedEtaMinutes = legs.etaMinutes;
      }
    }

    return {
      order_id: parcelRow.parcel_identifier,
      status: parcelRow.lifecycle_stage,
      payment_status: parcelRow.payment_stage,
      rider_id: parcelRow.assigned_courier_identifier,
      rider_location: liveCourierLocation,
      remaining_km: remainingKm,
      eta_minutes: computedEtaMinutes,
      pickup_location: { lat: parcelRow.pickup_lat, lng: parcelRow.pickup_lng },
      dropoff_location: { lat: parcelRow.dropoff_lat, lng: parcelRow.dropoff_lng },
      batch_id: parcelRow.batch_group_identifier,
      at: new Date().toISOString(),
    };
  }

  function computeRemainingEta(parcelRow, courierLat, courierLng, courierSpeedKmh) {
    const effectiveSpeed = courierSpeedKmh || settings.defaultCourierSpeedKmh;
    if (parcelRow.lifecycle_stage === 'DELIVERED' || parcelRow.lifecycle_stage === 'CANCELLED') {
      return { remainingKm: 0, etaMinutes: 0 };
    }
    if (parcelRow.lifecycle_stage === 'PICKED_UP') {
      const dropoffLegKm = computeHaversineKilometers(
        courierLat,
        courierLng,
        parcelRow.dropoff_lat,
        parcelRow.dropoff_lng
      );
      return {
        remainingKm: Math.round(dropoffLegKm * 1000) / 1000,
        etaMinutes: estimateTravelMinutes(dropoffLegKm, effectiveSpeed, 0),
      };
    }
    const pickupLegKm = computeHaversineKilometers(
      courierLat,
      courierLng,
      parcelRow.pickup_lat,
      parcelRow.pickup_lng
    );
    const dropoffLegKm = computeHaversineKilometers(
      parcelRow.pickup_lat,
      parcelRow.pickup_lng,
      parcelRow.dropoff_lat,
      parcelRow.dropoff_lng
    );
    const combinedKm = pickupLegKm + dropoffLegKm;
    return {
      remainingKm: Math.round(combinedKm * 1000) / 1000,
      etaMinutes: estimateTravelMinutes(combinedKm, effectiveSpeed, 1),
    };
  }

  function formatSseFrame(eventTopic, eventBody) {
    return `event: ${eventTopic}\ndata: ${JSON.stringify(eventBody)}\n\n`;
  }

  function publishParcelEvent(parcelIdentifier, eventTopic, eventBody) {
    const sseSubscribers = parcelSseChannels.get(parcelIdentifier);
    if (sseSubscribers) {
      const sseFrameText = formatSseFrame(eventTopic, eventBody);
      for (const subscriberHandle of sseSubscribers) {
        try {
          subscriberHandle.outboundReply.write(sseFrameText);
        } catch {
          removeChannelMember(parcelSseChannels, parcelIdentifier, subscriberHandle);
        }
      }
    }

    const wsSubscribers = parcelWsChannels.get(parcelIdentifier);
    if (wsSubscribers) {
      const wsFrameBuffer = encodeWebSocketTextFrame(JSON.stringify({ event: eventTopic, ...eventBody }));
      for (const wsSocket of wsSubscribers) {
        try {
          if (!wsSocket.destroyed) {
            wsSocket.write(wsFrameBuffer);
          } else {
            removeChannelMember(parcelWsChannels, parcelIdentifier, wsSocket);
          }
        } catch {
          removeChannelMember(parcelWsChannels, parcelIdentifier, wsSocket);
        }
      }
    }
  }

  function attachSseSubscriber(parcelIdentifier, incomingEnvelope, outboundReply) {
    outboundReply.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    outboundReply.flushHeaders?.();

    const subscriberHandle = { outboundReply };
    addChannelMember(parcelSseChannels, parcelIdentifier, subscriberHandle);

    const initialSnapshot = buildParcelSnapshot(parcelIdentifier);
    if (initialSnapshot) {
      outboundReply.write(formatSseFrame('snapshot', initialSnapshot));
    }

    const keepaliveTimer = setInterval(() => {
      try {
        outboundReply.write(`event: heartbeat\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
      } catch {
        cleanupSubscription();
      }
    }, settings.sseHeartbeatIntervalMs);
    keepaliveTimer.unref?.();

    function cleanupSubscription() {
      clearInterval(keepaliveTimer);
      removeChannelMember(parcelSseChannels, parcelIdentifier, subscriberHandle);
    }

    incomingEnvelope.on('close', cleanupSubscription);
    outboundReply.on('error', cleanupSubscription);
  }

  function attachWebSocketSubscriber(parcelIdentifier, incomingUpgrade, rawSocket) {
    const clientWsKey = incomingUpgrade.headers['sec-websocket-key'];
    if (!clientWsKey) {
      rawSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      rawSocket.destroy();
      return;
    }

    const acceptToken = computeWebSocketAcceptToken(clientWsKey);
    rawSocket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptToken}`,
        '',
        '',
      ].join('\r\n')
    );

    addChannelMember(parcelWsChannels, parcelIdentifier, rawSocket);
    const initialSnapshot = buildParcelSnapshot(parcelIdentifier);
    if (initialSnapshot) {
      rawSocket.write(encodeWebSocketTextFrame(JSON.stringify({ event: 'snapshot', ...initialSnapshot })));
    }

    let pendingIngressBytes = Buffer.alloc(0);
    rawSocket.on('data', (incomingChunk) => {
      pendingIngressBytes = Buffer.concat([pendingIngressBytes, incomingChunk]);
      while (pendingIngressBytes.length >= 2) {
        const decodedFrame = decodeWebSocketClientFrame(pendingIngressBytes);
        if (!decodedFrame) {
          break;
        }
        pendingIngressBytes = pendingIngressBytes.subarray(decodedFrame.consumedBytes);
        if (decodedFrame.opcode === 0x08) {
          rawSocket.end();
          break;
        }
        if (decodedFrame.opcode === 0x09) {
          rawSocket.write(encodeWebSocketPongFrame(decodedFrame.payloadBuffer));
        }
      }
    });

    const detachSocket = () => removeChannelMember(parcelWsChannels, parcelIdentifier, rawSocket);
    rawSocket.on('close', detachSocket);
    rawSocket.on('error', detachSocket);
  }

  function broadcastCourierTelemetry(courierIdentifier, beaconRecord) {
    const activeAssignedParcels = ledger.connection
      .prepare(`
        SELECT parcel_identifier, lifecycle_stage, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
        FROM parcel_orders
        WHERE assigned_courier_identifier = ?
          AND lifecycle_stage IN ('READY', 'PICKED_UP')
      `)
      .all(courierIdentifier);

    const broadcastedParcels = [];
    for (const activeParcel of activeAssignedParcels) {
      const { remainingKm, etaMinutes } = computeRemainingEta(
        activeParcel,
        beaconRecord.lat,
        beaconRecord.lng,
        beaconRecord.speedKmh
      );
      updateParcelEtaStmt.run(etaMinutes, activeParcel.parcel_identifier);

      publishParcelEvent(activeParcel.parcel_identifier, 'location', {
        order_id: activeParcel.parcel_identifier,
        rider_id: courierIdentifier,
        status: activeParcel.lifecycle_stage,
        lat: beaconRecord.lat,
        lng: beaconRecord.lng,
        heading_deg: beaconRecord.headingDeg,
        speed_kmh: beaconRecord.speedKmh,
        remaining_km: remainingKm,
        eta_minutes: etaMinutes,
        at: new Date(beaconRecord.beaconEpochMs).toISOString(),
      });
      broadcastedParcels.push({
        order_id: activeParcel.parcel_identifier,
        eta_minutes: etaMinutes,
        remaining_km: remainingKm,
      });
    }

    return broadcastedParcels;
  }

  function gatherRealtimeMetrics() {
    let activeSseCount = 0;
    for (const channelSet of parcelSseChannels.values()) {
      activeSseCount += channelSet.size;
    }
    let activeWsCount = 0;
    for (const channelSet of parcelWsChannels.values()) {
      activeWsCount += channelSet.size;
    }
    return {
      activeSseSubscribers: activeSseCount,
      activeWebSocketSubscribers: activeWsCount,
      trackedOrderChannels: new Set([...parcelSseChannels.keys(), ...parcelWsChannels.keys()]).size,
    };
  }

  function shutdownTrackingHub() {
    for (const channelSet of parcelSseChannels.values()) {
      for (const subscriberHandle of channelSet) {
        try {
          subscriberHandle.outboundReply.end();
        } catch {
          // Ignore closed streams
        }
      }
    }
    for (const channelSet of parcelWsChannels.values()) {
      for (const wsSocket of channelSet) {
        try {
          wsSocket.destroy();
        } catch {
          // Ignore closed sockets
        }
      }
    }
    parcelSseChannels.clear();
    parcelWsChannels.clear();
  }

  return {
    publishParcelEvent,
    attachSseSubscriber,
    attachWebSocketSubscriber,
    broadcastCourierTelemetry,
    buildParcelSnapshot,
    gatherRealtimeMetrics,
    shutdownTrackingHub,
  };
}
