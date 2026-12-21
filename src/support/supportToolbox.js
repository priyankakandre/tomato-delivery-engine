import { computeHaversineKilometers, estimateTravelMinutes } from '../kernel/haversineMath.js';

export function createSupportToolbox({ ledger, settings, spatialStore, surgeBalancer }) {
  const selectParcelStmt = ledger.connection.prepare(
    'SELECT * FROM parcel_orders WHERE parcel_identifier = ?'
  );
  const selectHistoryStmt = ledger.connection.prepare(`
    SELECT previous_stage, reached_stage, actor_role, transition_note, recorded_epoch_ms
    FROM parcel_stage_history
    WHERE parcel_identifier = ?
    ORDER BY entry_sequence ASC
  `);
  const selectOffersStmt = ledger.connection.prepare(`
    SELECT offer_identifier, courier_identifier, offer_stage, pickup_distance_km, offered_epoch_ms, expires_epoch_ms, responded_epoch_ms
    FROM dispatch_offers
    WHERE parcel_identifier = ?
    ORDER BY offered_epoch_ms ASC
  `);
  const selectCourierRowStmt = ledger.connection.prepare(
    'SELECT courier_identifier, carry_capacity, active_load, presence_state, last_beacon_epoch_ms FROM courier_fleet WHERE courier_identifier = ?'
  );

  function fetchOrderSnapshotTool(parcelIdentifier) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow) {
      return { found: false, order_id: parcelIdentifier };
    }
    return {
      found: true,
      order_id: parcelRow.parcel_identifier,
      status: parcelRow.lifecycle_stage,
      payment_status: parcelRow.payment_stage,
      total: parcelRow.grand_total,
      surge_multiplier: parcelRow.surge_multiplier,
      assigned_rider_id: parcelRow.assigned_courier_identifier,
      batch_id: parcelRow.batch_group_identifier,
      eta_minutes: parcelRow.estimated_eta_minutes,
      cancellation_reason: parcelRow.cancellation_cause,
      created_at: new Date(parcelRow.created_epoch_ms).toISOString(),
      accepted_at: parcelRow.accepted_epoch_ms ? new Date(parcelRow.accepted_epoch_ms).toISOString() : null,
      ready_at: parcelRow.ready_epoch_ms ? new Date(parcelRow.ready_epoch_ms).toISOString() : null,
      picked_up_at: parcelRow.picked_up_epoch_ms ? new Date(parcelRow.picked_up_epoch_ms).toISOString() : null,
      delivered_at: parcelRow.delivered_epoch_ms ? new Date(parcelRow.delivered_epoch_ms).toISOString() : null,
    };
  }

  function fetchOrderTimelineTool(parcelIdentifier) {
    const timelineEvents = selectHistoryStmt.all(parcelIdentifier);
    return {
      order_id: parcelIdentifier,
      event_count: timelineEvents.length,
      events: timelineEvents.map((stageRow) => ({
        from: stageRow.previous_stage,
        to: stageRow.reached_stage,
        actor_role: stageRow.actor_role,
        note: stageRow.transition_note,
        at: new Date(stageRow.recorded_epoch_ms).toISOString(),
      })),
    };
  }

  function fetchRiderTelemetryTool(parcelIdentifier) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow || !parcelRow.assigned_courier_identifier) {
      return {
        assigned: false,
        rider_id: null,
        online: false,
        eta_minutes: parcelRow?.estimated_eta_minutes ?? null,
      };
    }

    const courierId = parcelRow.assigned_courier_identifier;
    const fleetRow = selectCourierRowStmt.get(courierId);
    const liveBeacon = spatialStore.fetchCourierBeacon(courierId);
    if (!liveBeacon) {
      return {
        assigned: true,
        rider_id: courierId,
        online: false,
        heartbeat_age_seconds: fleetRow?.last_beacon_epoch_ms
          ? Math.round((Date.now() - fleetRow.last_beacon_epoch_ms) / 1000)
          : null,
        active_load: fleetRow?.active_load ?? 0,
        capacity: fleetRow?.carry_capacity ?? 2,
        eta_minutes: parcelRow.estimated_eta_minutes,
      };
    }

    const pickupDistanceKm = computeHaversineKilometers(
      liveBeacon.lat,
      liveBeacon.lng,
      parcelRow.pickup_lat,
      parcelRow.pickup_lng
    );
    const dropoffDistanceKm = computeHaversineKilometers(
      liveBeacon.lat,
      liveBeacon.lng,
      parcelRow.dropoff_lat,
      parcelRow.dropoff_lng
    );
    const targetDistanceKm =
      parcelRow.lifecycle_stage === 'PICKED_UP'
        ? dropoffDistanceKm
        : pickupDistanceKm +
          computeHaversineKilometers(
            parcelRow.pickup_lat,
            parcelRow.pickup_lng,
            parcelRow.dropoff_lat,
            parcelRow.dropoff_lng
          );
    const liveEtaMinutes = estimateTravelMinutes(
      targetDistanceKm,
      liveBeacon.speedKmh || settings.defaultCourierSpeedKmh,
      parcelRow.lifecycle_stage === 'PICKED_UP' ? 0 : 1
    );

    return {
      assigned: true,
      rider_id: courierId,
      online: liveBeacon.online,
      lat: liveBeacon.lat,
      lng: liveBeacon.lng,
      speed_kmh: liveBeacon.speedKmh,
      heartbeat_age_seconds: liveBeacon.heartbeatAgeSeconds,
      distance_to_pickup_km: Math.round(pickupDistanceKm * 1000) / 1000,
      distance_to_dropoff_km: Math.round(dropoffDistanceKm * 1000) / 1000,
      eta_minutes: liveEtaMinutes,
      active_load: fleetRow?.active_load ?? 0,
      capacity: fleetRow?.carry_capacity ?? 2,
    };
  }

  function fetchDispatchDiagnosticsTool(parcelIdentifier) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow) {
      return { found: false };
    }
    const offerHistory = selectOffersStmt.all(parcelIdentifier);
    const stageTallies = { PENDING: 0, ACCEPTED: 0, REJECTED: 0, EXPIRED: 0, CANCELLED: 0 };
    for (const offerRecord of offerHistory) {
      stageTallies[offerRecord.offer_stage] = (stageTallies[offerRecord.offer_stage] || 0) + 1;
    }

    const surgeSnapshot = surgeBalancer.computeZoneSurge(parcelRow.pickup_lat, parcelRow.pickup_lng);
    return {
      order_id: parcelIdentifier,
      total_offers_sent: offerHistory.length,
      offer_counts: stageTallies,
      zone_surge_multiplier: surgeSnapshot.surgeMultiplier,
      zone_surge_band: surgeSnapshot.surgeBand,
      nearby_online_riders: surgeSnapshot.availableSupplyCount,
      nearby_waiting_ready_orders: surgeSnapshot.nearbyDemandCount,
    };
  }

  function classifyDelayReasonTool(parcelIdentifier) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow) {
      return { code: 'ORDER_NOT_FOUND', severity: 'HIGH', summary: 'Order record does not exist.' };
    }

    const evaluationEpochMs = Date.now();
    const offerDiagnostics = fetchDispatchDiagnosticsTool(parcelIdentifier);
    const riderTelemetry = fetchRiderTelemetryTool(parcelIdentifier);

    if (parcelRow.lifecycle_stage === 'DELIVERED') {
      return {
        code: 'ORDER_DELIVERED',
        severity: 'NONE',
        summary: 'Order has already been delivered.',
        recommended_action: 'No ops intervention needed.',
        evidence: { delivered_at: new Date(parcelRow.delivered_epoch_ms).toISOString() },
      };
    }

    if (parcelRow.lifecycle_stage === 'CANCELLED') {
      return {
        code: 'ORDER_CANCELLED',
        severity: 'INFO',
        summary: `Order was cancelled (${parcelRow.cancellation_cause || 'no reason recorded'}).`,
        recommended_action: 'Verify refund status if payment succeeded.',
        evidence: { payment_status: parcelRow.payment_stage },
      };
    }

    if (parcelRow.lifecycle_stage === 'PLACED' && parcelRow.payment_stage !== 'SUCCEEDED') {
      const waitMinutes = Math.round(((evaluationEpochMs - parcelRow.created_epoch_ms) / 60000) * 10) / 10;
      return {
        code: 'AWAITING_PAYMENT',
        severity: waitMinutes > 3 ? 'MEDIUM' : 'LOW',
        summary: `Order is waiting for payment webhook confirmation (${waitMinutes} min elapsed).`,
        recommended_action: 'Check payment provider webhook delivery and signature logs.',
        evidence: { payment_status: parcelRow.payment_stage, elapsed_minutes: waitMinutes },
      };
    }

    if (parcelRow.lifecycle_stage === 'ACCEPTED') {
      const prepMinutes =
        Math.round(((evaluationEpochMs - (parcelRow.accepted_epoch_ms || parcelRow.created_epoch_ms)) / 60000) * 10) / 10;
      if (prepMinutes > 15) {
        return {
          code: 'RESTAURANT_PREP_DELAY',
          severity: 'HIGH',
          summary: `Restaurant has been preparing this order for ${prepMinutes} minutes without marking READY.`,
          recommended_action: 'Contact kitchen to confirm prep ETA or proactively notify customer.',
          evidence: { prep_minutes: prepMinutes },
        };
      }
      return {
        code: 'ON_TRACK',
        severity: 'NONE',
        summary: `Order is being prepared by the restaurant (${prepMinutes} min elapsed).`,
        recommended_action: 'Monitor until READY transition.',
        evidence: { prep_minutes: prepMinutes },
      };
    }

    if (parcelRow.lifecycle_stage === 'READY' && !parcelRow.assigned_courier_identifier) {
      const waitReadyMinutes =
        Math.round(((evaluationEpochMs - (parcelRow.ready_epoch_ms || parcelRow.updated_epoch_ms)) / 60000) * 10) / 10;
      const expiredCount = offerDiagnostics.offer_counts.EXPIRED || 0;
      const rejectedCount = offerDiagnostics.offer_counts.REJECTED || 0;

      if (expiredCount + rejectedCount >= 2) {
        return {
          code: 'OFFER_TIMEOUT_CHURN',
          severity: 'HIGH',
          summary: `${expiredCount} offer(s) timed out and ${rejectedCount} were rejected while order waited ${waitReadyMinutes} min.`,
          recommended_action: 'Expand dispatch radius and apply surge incentive for nearby couriers.',
          evidence: { expiredCount, rejectedCount, waiting_minutes: waitReadyMinutes },
        };
      }
      if (offerDiagnostics.nearby_online_riders === 0 || waitReadyMinutes > 2) {
        return {
          code: 'NO_RIDER_AVAILABLE',
          severity: 'HIGH',
          summary: `No rider assigned after ${waitReadyMinutes} min ready; ${offerDiagnostics.nearby_online_riders} online riders nearby.`,
          recommended_action: 'Rebalance idle fleet into zone or notify customer of high demand.',
          evidence: {
            waiting_minutes: waitReadyMinutes,
            nearby_online_riders: offerDiagnostics.nearby_online_riders,
            surge_multiplier: offerDiagnostics.zone_surge_multiplier,
          },
        };
      }
      return {
        code: 'ON_TRACK',
        severity: 'NONE',
        summary: `Order is READY and actively queued for rider assignment (${waitReadyMinutes} min).`,
        recommended_action: 'Allow active dispatch offer to complete.',
        evidence: { waiting_minutes: waitReadyMinutes, active_offers: offerDiagnostics.offer_counts.PENDING },
      };
    }

    if (parcelRow.assigned_courier_identifier && !riderTelemetry.online) {
      return {
        code: 'RIDER_OFFLINE',
        severity: 'HIGH',
        summary: `Assigned rider ${parcelRow.assigned_courier_identifier} has stopped sending location pings and is offline.`,
        recommended_action: 'Contact rider immediately; consider reassigning if still before pickup.',
        evidence: { heartbeat_age_seconds: riderTelemetry.heartbeat_age_seconds },
      };
    }

    if (parcelRow.lifecycle_stage === 'READY' && parcelRow.assigned_courier_identifier) {
      const assignedMinutes =
        Math.round(((evaluationEpochMs - (parcelRow.ready_epoch_ms || parcelRow.updated_epoch_ms)) / 60000) * 10) / 10;
      if (assignedMinutes > 10 || (riderTelemetry.distance_to_pickup_km ?? 0) > 4) {
        return {
          code: 'PICKUP_TRANSIT_DELAY',
          severity: 'MEDIUM',
          summary: `Rider is en route to pickup (${riderTelemetry.distance_to_pickup_km ?? 'unknown'} km away, ${assignedMinutes} min since ready).`,
          recommended_action: 'Share updated ETA with customer and monitor rider movement.',
          evidence: {
            distance_to_pickup_km: riderTelemetry.distance_to_pickup_km,
            minutes_since_ready: assignedMinutes,
          },
        };
      }
    }

    if (parcelRow.lifecycle_stage === 'PICKED_UP') {
      const transitMinutes =
        Math.round(((evaluationEpochMs - (parcelRow.picked_up_epoch_ms || parcelRow.updated_epoch_ms)) / 60000) * 10) / 10;
      if (transitMinutes > 25) {
        return {
          code: 'DROPOFF_TRANSIT_DELAY',
          severity: 'MEDIUM',
          summary: `Rider has been in transit to dropoff for ${transitMinutes} minutes (${riderTelemetry.distance_to_dropoff_km ?? 'unknown'} km remaining).`,
          recommended_action: 'Check traffic conditions and update customer ETA.',
          evidence: {
            transit_minutes: transitMinutes,
            distance_to_dropoff_km: riderTelemetry.distance_to_dropoff_km,
          },
        };
      }
    }

    return {
      code: 'ON_TRACK',
      severity: 'NONE',
      summary: `Order is progressing normally in ${parcelRow.lifecycle_stage} state.`,
      recommended_action: 'No action needed.',
      evidence: { eta_minutes: riderTelemetry.eta_minutes },
    };
  }

  function summarizeFleetDelays() {
    const activeOrders = ledger.connection
      .prepare(`
        SELECT parcel_identifier
        FROM parcel_orders
        WHERE lifecycle_stage NOT IN ('DELIVERED', 'CANCELLED')
        ORDER BY updated_epoch_ms ASC
        LIMIT 200
      `)
      .all();

    const reasonBuckets = {};
    const flaggedOrders = [];

    for (const activeRow of activeOrders) {
      const classification = classifyDelayReasonTool(activeRow.parcel_identifier);
      reasonBuckets[classification.code] = (reasonBuckets[classification.code] || 0) + 1;
      if (classification.code !== 'ON_TRACK') {
        flaggedOrders.push({
          order_id: activeRow.parcel_identifier,
          ...classification,
        });
      }
    }

    return {
      total_active_orders: activeOrders.length,
      reason_counts: reasonBuckets,
      delayed_orders: flaggedOrders,
    };
  }

  return {
    fetchOrderSnapshotTool,
    fetchOrderTimelineTool,
    fetchRiderTelemetryTool,
    fetchDispatchDiagnosticsTool,
    classifyDelayReasonTool,
    summarizeFleetDelays,
  };
}
