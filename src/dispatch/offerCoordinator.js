import {
  craftConflictFault,
  craftForbiddenFault,
  craftMissingResourceFault,
} from '../kernel/domainFaults.js';
import { computeHaversineKilometers, estimateTravelMinutes } from '../kernel/haversineMath.js';
import { mintPrefixedIdentifier } from '../kernel/uniqueTokens.js';

export function createOfferCoordinator({
  ledger,
  settings,
  spatialStore,
  batchingAdvisor,
  trackingHub,
  onOrderNeedsRedispatch,
}) {
  const selectOfferStmt = ledger.connection.prepare(
    'SELECT * FROM dispatch_offers WHERE offer_identifier = ?'
  );
  const selectParcelStmt = ledger.connection.prepare(
    'SELECT * FROM parcel_orders WHERE parcel_identifier = ?'
  );
  const selectCourierStmt = ledger.connection.prepare(
    'SELECT * FROM courier_fleet WHERE courier_identifier = ?'
  );
  const selectActiveOffersForCourierStmt = ledger.connection.prepare(`
    SELECT o.offer_identifier, o.parcel_identifier, o.offer_stage, o.pickup_distance_km,
           o.batch_companion_ids_json, o.offered_epoch_ms, o.expires_epoch_ms,
           p.pickup_lat, p.pickup_lng, p.dropoff_lat, p.dropoff_lng, p.grand_total
    FROM dispatch_offers o
    JOIN parcel_orders p ON p.parcel_identifier = o.parcel_identifier
    WHERE o.courier_identifier = ?
      AND o.offer_stage = 'PENDING'
      AND o.expires_epoch_ms > ?
    ORDER BY o.offered_epoch_ms ASC
  `);
  const insertOfferStmt = ledger.connection.prepare(`
    INSERT INTO dispatch_offers (
      offer_identifier, parcel_identifier, courier_identifier,
      offer_stage, pickup_distance_km, search_radius_km,
      batch_companion_ids_json, offered_epoch_ms, expires_epoch_ms
    ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)
  `);
  const insertAssignmentLockStmt = ledger.connection.prepare(`
    INSERT INTO parcel_assignment_locks (parcel_identifier, courier_identifier, offer_identifier, locked_epoch_ms)
    VALUES (?, ?, ?, ?)
  `);
  const markOfferAcceptedStmt = ledger.connection.prepare(`
    UPDATE dispatch_offers SET offer_stage = 'ACCEPTED', responded_epoch_ms = ? WHERE offer_identifier = ?
  `);
  const cancelOtherOffersStmt = ledger.connection.prepare(`
    UPDATE dispatch_offers
    SET offer_stage = 'CANCELLED', responded_epoch_ms = ?
    WHERE parcel_identifier = ? AND offer_identifier != ? AND offer_stage = 'PENDING'
  `);
  const incrementCourierLoadStmt = ledger.connection.prepare(`
    UPDATE courier_fleet
    SET active_load = active_load + 1
    WHERE courier_identifier = ? AND active_load < carry_capacity
  `);
  const assignParcelStmt = ledger.connection.prepare(`
    UPDATE parcel_orders
    SET assigned_courier_identifier = ?,
        batch_group_identifier = COALESCE(batch_group_identifier, ?),
        estimated_eta_minutes = ?,
        updated_epoch_ms = ?
    WHERE parcel_identifier = ? AND assigned_courier_identifier IS NULL AND lifecycle_stage = 'READY'
  `);
  const insertHistoryStmt = ledger.connection.prepare(`
    INSERT INTO parcel_stage_history
      (parcel_identifier, previous_stage, reached_stage, actor_identifier, actor_role, transition_note, recorded_epoch_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const updateBatchGroupStmt = ledger.connection.prepare(`
    UPDATE parcel_orders SET batch_group_identifier = ? WHERE parcel_identifier = ? AND batch_group_identifier IS NULL
  `);

  function listPendingOffersForCourier(courierIdentifier, callerPrincipal) {
    if (
      callerPrincipal.actorRole !== 'admin' &&
      !(callerPrincipal.actorRole === 'rider' && callerPrincipal.actorIdentifier === courierIdentifier)
    ) {
      throw craftForbiddenFault('You can only inspect offers belonging to your own rider account.');
    }

    const courierRecord = selectCourierStmt.get(courierIdentifier);
    if (!courierRecord) {
      throw craftMissingResourceFault('RIDER_NOT_FOUND', `Rider ${courierIdentifier} was not found.`);
    }

    const currentEpochMs = Date.now();
    const pendingOfferRows = selectActiveOffersForCourierStmt.all(courierIdentifier, currentEpochMs);

    return {
      offers: pendingOfferRows.map((offerRow) => {
        let companionIds = [];
        try {
          companionIds = JSON.parse(offerRow.batch_companion_ids_json);
        } catch {
          companionIds = [];
        }
        return {
          offer_id: offerRow.offer_identifier,
          order_id: offerRow.parcel_identifier,
          status: offerRow.offer_stage,
          distance_km: offerRow.pickup_distance_km,
          order_total: offerRow.grand_total,
          batch_order_ids: companionIds,
          pickup_location: { lat: offerRow.pickup_lat, lng: offerRow.pickup_lng },
          dropoff_location: { lat: offerRow.dropoff_lat, lng: offerRow.dropoff_lng },
          offered_at: new Date(offerRow.offered_epoch_ms).toISOString(),
          expires_at: new Date(offerRow.expires_epoch_ms).toISOString(),
        };
      }),
    };
  }

  function createOfferForParcel({
    parcelIdentifier,
    courierIdentifier,
    pickupDistanceKm,
    searchRadiusKm,
    companionParcelIds = [],
  }) {
    const offeredEpochMs = Date.now();
    const expiresEpochMs = offeredEpochMs + settings.offerLifetimeSeconds * 1000;
    const mintedOfferId = mintPrefixedIdentifier('ofr');

    const createdOffer = ledger.runAtomicTransaction(() => {
      const parcelRow = selectParcelStmt.get(parcelIdentifier);
      if (!parcelRow || parcelRow.lifecycle_stage !== 'READY' || parcelRow.assigned_courier_identifier !== null) {
        return null;
      }

      const existingPendingOffer = ledger.connection
        .prepare(`
          SELECT offer_identifier FROM dispatch_offers
          WHERE parcel_identifier = ? AND offer_stage = 'PENDING' AND expires_epoch_ms > ?
          LIMIT 1
        `)
        .get(parcelIdentifier, offeredEpochMs);
      if (existingPendingOffer) {
        return null;
      }

      const courierRow = selectCourierStmt.get(courierIdentifier);
      if (!courierRow || courierRow.active_load >= courierRow.carry_capacity) {
        return null;
      }

      insertOfferStmt.run(
        mintedOfferId,
        parcelIdentifier,
        courierIdentifier,
        Math.round(pickupDistanceKm * 1000) / 1000,
        searchRadiusKm,
        JSON.stringify(companionParcelIds),
        offeredEpochMs,
        expiresEpochMs
      );

      return {
        offer_id: mintedOfferId,
        order_id: parcelIdentifier,
        rider_id: courierIdentifier,
        distance_km: Math.round(pickupDistanceKm * 1000) / 1000,
        batch_order_ids: companionParcelIds,
        expires_at: new Date(expiresEpochMs).toISOString(),
      };
    });

    if (createdOffer) {
      trackingHub.publishParcelEvent(parcelIdentifier, 'offer_dispatched', {
        order_id: parcelIdentifier,
        offer_id: createdOffer.offer_id,
        rider_id: courierIdentifier,
        distance_km: createdOffer.distance_km,
        expires_at: createdOffer.expires_at,
        at: new Date(offeredEpochMs).toISOString(),
      });
    }

    return createdOffer;
  }

  function acceptDispatchOffer({ courierIdentifier, offerIdentifier, callerPrincipal }) {
    if (
      callerPrincipal.actorRole !== 'admin' &&
      !(callerPrincipal.actorRole === 'rider' && callerPrincipal.actorIdentifier === courierIdentifier)
    ) {
      throw craftForbiddenFault('Only the offered rider or admin can accept this offer.');
    }

    const acceptanceEpochMs = Date.now();
    const stalenessWindowMs = settings.riderStalenessSeconds * 1000;

    const acceptanceResult = ledger.runAtomicTransaction(() => {
      const offerRecord = selectOfferStmt.get(offerIdentifier);
      if (!offerRecord) {
        throw craftMissingResourceFault('OFFER_NOT_FOUND', `Offer ${offerIdentifier} was not found.`);
      }
      if (offerRecord.courier_identifier !== courierIdentifier) {
        throw craftForbiddenFault('This offer belongs to a different rider.');
      }

      if (offerRecord.offer_stage !== 'PENDING') {
        throw craftConflictFault(
          offerRecord.offer_stage === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NO_LONGER_ACTIVE',
          `Offer ${offerIdentifier} is already ${offerRecord.offer_stage}.`,
          { offer_status: offerRecord.offer_stage }
        );
      }

      if (offerRecord.expires_epoch_ms <= acceptanceEpochMs) {
        ledger.connection
          .prepare(`UPDATE dispatch_offers SET offer_stage = 'EXPIRED', responded_epoch_ms = ? WHERE offer_identifier = ?`)
          .run(acceptanceEpochMs, offerIdentifier);
        throw craftConflictFault(
          'OFFER_EXPIRED',
          'Offer timeout window (30s) has elapsed and it can no longer be accepted.',
          {
            expired_at: new Date(offerRecord.expires_epoch_ms).toISOString(),
            attempted_at: new Date(acceptanceEpochMs).toISOString(),
          }
        );
      }

      const targetParcel = selectParcelStmt.get(offerRecord.parcel_identifier);
      if (!targetParcel || targetParcel.lifecycle_stage !== 'READY') {
        throw craftConflictFault(
          'ORDER_NOT_DISPATCHABLE',
          `Order ${offerRecord.parcel_identifier} is no longer READY for assignment.`
        );
      }

      if (targetParcel.assigned_courier_identifier !== null) {
        throw craftConflictFault(
          'ORDER_ALREADY_ASSIGNED',
          `Order ${offerRecord.parcel_identifier} has already been assigned to another rider.`
        );
      }

      const courierRow = selectCourierStmt.get(courierIdentifier);
      if (!courierRow) {
        throw craftMissingResourceFault('RIDER_NOT_FOUND', `Rider ${courierIdentifier} was not found.`);
      }

      const liveBeacon = spatialStore.fetchCourierBeacon(courierIdentifier);
      const effectiveBeaconMs = liveBeacon ? liveBeacon.beaconEpochMs : courierRow.last_beacon_epoch_ms;
      if (!effectiveBeaconMs || acceptanceEpochMs - effectiveBeaconMs > stalenessWindowMs) {
        throw craftConflictFault(
          'RIDER_OFFLINE',
          'Rider has no recent location heartbeat within the last 60 seconds and is offline.'
        );
      }

      const loadUpdateOutcome = incrementCourierLoadStmt.run(courierIdentifier);
      if (loadUpdateOutcome.changes !== 1) {
        throw craftConflictFault(
          'RIDER_CAPACITY_FULL',
          `Rider ${courierIdentifier} is already at maximum carry capacity (${courierRow.carry_capacity}).`,
          { active_load: courierRow.active_load, capacity: courierRow.carry_capacity }
        );
      }

      try {
        insertAssignmentLockStmt.run(
          offerRecord.parcel_identifier,
          courierIdentifier,
          offerIdentifier,
          acceptanceEpochMs
        );
      } catch {
        throw craftConflictFault(
          'ORDER_ALREADY_ASSIGNED',
          `Order ${offerRecord.parcel_identifier} was concurrently claimed by another rider.`
        );
      }

      const courierCoords = liveBeacon || {
        lat: courierRow.last_lat ?? targetParcel.pickup_lat,
        lng: courierRow.last_lng ?? targetParcel.pickup_lng,
        speedKmh: courierRow.last_speed_kmh ?? settings.defaultCourierSpeedKmh,
      };
      const pickupLegKm = computeHaversineKilometers(
        courierCoords.lat,
        courierCoords.lng,
        targetParcel.pickup_lat,
        targetParcel.pickup_lng
      );
      const dropoffLegKm = computeHaversineKilometers(
        targetParcel.pickup_lat,
        targetParcel.pickup_lng,
        targetParcel.dropoff_lat,
        targetParcel.dropoff_lng
      );
      const updatedEtaMinutes = estimateTravelMinutes(
        pickupLegKm + dropoffLegKm,
        courierCoords.speedKmh || settings.defaultCourierSpeedKmh,
        1
      );

      let companionIds = [];
      try {
        companionIds = JSON.parse(offerRecord.batch_companion_ids_json);
      } catch {
        companionIds = [];
      }
      if (companionIds.length === 0 && batchingAdvisor) {
        const liveBatchSynergy = batchingAdvisor.scoreBatchSynergyForCourier(courierIdentifier, targetParcel);
        if (liveBatchSynergy.isBatchMatch) {
          companionIds = liveBatchSynergy.companionParcelIds;
        }
      }
      const assignedBatchGroupId =
        companionIds.length > 0
          ? `bat_${companionIds[0].slice(-8)}_${offerRecord.parcel_identifier.slice(-6)}`
          : null;

      if (assignedBatchGroupId) {
        for (const companionId of companionIds) {
          updateBatchGroupStmt.run(assignedBatchGroupId, companionId);
        }
      }

      const assignOutcome = assignParcelStmt.run(
        courierIdentifier,
        assignedBatchGroupId,
        updatedEtaMinutes,
        acceptanceEpochMs,
        offerRecord.parcel_identifier
      );
      if (assignOutcome.changes !== 1) {
        throw craftConflictFault(
          'ORDER_ALREADY_ASSIGNED',
          `Order ${offerRecord.parcel_identifier} could not be assigned due to concurrent update.`
        );
      }

      markOfferAcceptedStmt.run(acceptanceEpochMs, offerIdentifier);
      cancelOtherOffersStmt.run(acceptanceEpochMs, offerRecord.parcel_identifier, offerIdentifier);

      insertHistoryStmt.run(
        offerRecord.parcel_identifier,
        'READY',
        'READY',
        courierIdentifier,
        'rider',
        assignedBatchGroupId
          ? `Offer accepted and batched with ${companionIds.join(', ')}.`
          : `Offer ${offerIdentifier} accepted by rider ${courierIdentifier}.`,
        acceptanceEpochMs
      );

      return {
        offer_id: offerIdentifier,
        order_id: offerRecord.parcel_identifier,
        rider_id: courierIdentifier,
        status: 'ACCEPTED',
        batch_id: assignedBatchGroupId,
        batch_order_ids: companionIds,
        eta_minutes: updatedEtaMinutes,
        rider_active_load: courierRow.active_load + 1,
        rider_capacity: courierRow.carry_capacity,
        accepted_at: new Date(acceptanceEpochMs).toISOString(),
        courierCoords,
      };
    });

    trackingHub.publishParcelEvent(acceptanceResult.order_id, 'assignment', {
      order_id: acceptanceResult.order_id,
      rider_id: acceptanceResult.rider_id,
      offer_id: acceptanceResult.offer_id,
      batch_id: acceptanceResult.batch_id,
      eta_minutes: acceptanceResult.eta_minutes,
      rider_location: {
        lat: acceptanceResult.courierCoords.lat,
        lng: acceptanceResult.courierCoords.lng,
      },
      at: acceptanceResult.accepted_at,
    });

    const { courierCoords: _ignoredCoords, ...publicAcceptancePayload } = acceptanceResult;
    return publicAcceptancePayload;
  }

  function rejectDispatchOffer({ courierIdentifier, offerIdentifier, callerPrincipal }) {
    if (
      callerPrincipal.actorRole !== 'admin' &&
      !(callerPrincipal.actorRole === 'rider' && callerPrincipal.actorIdentifier === courierIdentifier)
    ) {
      throw craftForbiddenFault('Only the offered rider or admin can reject this offer.');
    }

    const decisionEpochMs = Date.now();
    const rejectedParcelId = ledger.runAtomicTransaction(() => {
      const offerRecord = selectOfferStmt.get(offerIdentifier);
      if (!offerRecord) {
        throw craftMissingResourceFault('OFFER_NOT_FOUND', `Offer ${offerIdentifier} was not found.`);
      }
      if (offerRecord.courier_identifier !== courierIdentifier) {
        throw craftForbiddenFault('This offer belongs to a different rider.');
      }
      if (offerRecord.offer_stage !== 'PENDING') {
        throw craftConflictFault(
          'OFFER_NO_LONGER_ACTIVE',
          `Offer ${offerIdentifier} is already ${offerRecord.offer_stage}.`
        );
      }

      ledger.connection
        .prepare(`UPDATE dispatch_offers SET offer_stage = 'REJECTED', responded_epoch_ms = ? WHERE offer_identifier = ?`)
        .run(decisionEpochMs, offerIdentifier);

      return offerRecord.parcel_identifier;
    });

    if (typeof onOrderNeedsRedispatch === 'function') {
      onOrderNeedsRedispatch(rejectedParcelId);
    }

    return {
      offer_id: offerIdentifier,
      order_id: rejectedParcelId,
      status: 'REJECTED',
      rejected_at: new Date(decisionEpochMs).toISOString(),
    };
  }

  function expireOverdueOffers() {
    const sweepEpochMs = Date.now();
    const overdueOffers = ledger.connection
      .prepare(`
        SELECT offer_identifier, parcel_identifier, courier_identifier
        FROM dispatch_offers
        WHERE offer_stage = 'PENDING' AND expires_epoch_ms <= ?
      `)
      .all(sweepEpochMs);

    if (overdueOffers.length === 0) {
      return [];
    }

    const expireOfferStmt = ledger.connection.prepare(`
      UPDATE dispatch_offers
      SET offer_stage = 'EXPIRED', responded_epoch_ms = ?
      WHERE offer_identifier = ? AND offer_stage = 'PENDING'
    `);

    const impactedParcelIds = new Set();
    ledger.runAtomicTransaction(() => {
      for (const staleOffer of overdueOffers) {
        const updateOutcome = expireOfferStmt.run(sweepEpochMs, staleOffer.offer_identifier);
        if (updateOutcome.changes === 1) {
          impactedParcelIds.add(staleOffer.parcel_identifier);
        }
      }
    });

    const redispatchList = Array.from(impactedParcelIds);
    if (typeof onOrderNeedsRedispatch === 'function') {
      for (const parcelIdentifier of redispatchList) {
        onOrderNeedsRedispatch(parcelIdentifier);
      }
    }

    return redispatchList;
  }

  return {
    listPendingOffersForCourier,
    createOfferForParcel,
    acceptDispatchOffer,
    rejectDispatchOffer,
    expireOverdueOffers,
    batchingAdvisor,
  };
}
