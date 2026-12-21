import {
  craftConflictFault,
  craftForbiddenFault,
  craftMissingResourceFault,
  craftValidationFault,
} from '../kernel/domainFaults.js';
import {
  assertFiniteCoordinatePair,
  assertMemberOfEnumeration,
  assertNonBlankText,
  assertPlainObject,
  assertPositiveInteger,
  assertPositiveMoneyAmount,
} from '../kernel/jsonValidator.js';
import { computeCanonicalFingerprint, mintPrefixedIdentifier } from '../kernel/uniqueTokens.js';
import { LIFECYCLE_STAGES, validateLifecycleTransition } from './lifecycleRules.js';
import { computeHaversineKilometers, estimateTravelMinutes } from '../kernel/haversineMath.js';

export function createParcelService({
  ledger,
  settings,
  surgeBalancer,
  spatialStore,
  trackingHub,
  onDispatchEnqueued,
}) {
  const selectParcelStmt = ledger.connection.prepare(
    'SELECT * FROM parcel_orders WHERE parcel_identifier = ?'
  );
  const selectByIdempotencyStmt = ledger.connection.prepare(
    'SELECT * FROM parcel_orders WHERE diner_identifier = ? AND idempotency_token = ?'
  );
  const selectHistoryStmt = ledger.connection.prepare(`
    SELECT previous_stage, reached_stage, actor_identifier, actor_role, transition_note, recorded_epoch_ms
    FROM parcel_stage_history
    WHERE parcel_identifier = ?
    ORDER BY entry_sequence ASC
  `);
  const insertHistoryStmt = ledger.connection.prepare(`
    INSERT INTO parcel_stage_history
      (parcel_identifier, previous_stage, reached_stage, actor_identifier, actor_role, transition_note, recorded_epoch_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const selectActorStmt = ledger.connection.prepare(
    'SELECT actor_identifier, actor_role, default_lat, default_lng FROM platform_actors WHERE actor_identifier = ?'
  );
  const enqueueDispatchStmt = ledger.connection.prepare(`
    INSERT INTO dispatch_work_queue
      (parcel_identifier, attempt_number, search_radius_km, ticket_stage, available_at_epoch_ms, created_epoch_ms)
    VALUES (?, 1, ?, 'QUEUED', ?, ?)
  `);
  const decrementCourierLoadStmt = ledger.connection.prepare(`
    UPDATE courier_fleet
    SET active_load = CASE WHEN active_load > 0 THEN active_load - 1 ELSE 0 END
    WHERE courier_identifier = ?
  `);
  const cancelPendingOffersForParcelStmt = ledger.connection.prepare(`
    UPDATE dispatch_offers
    SET offer_stage = 'CANCELLED', responded_epoch_ms = ?
    WHERE parcel_identifier = ? AND offer_stage = 'PENDING'
  `);
  const releaseAssignmentLockStmt = ledger.connection.prepare(
    'DELETE FROM parcel_assignment_locks WHERE parcel_identifier = ?'
  );

  function serializeParcelView(parcelRow, includeHistory = true) {
    let parsedBasketItems = [];
    try {
      parsedBasketItems = JSON.parse(parcelRow.basket_items_json);
    } catch {
      parsedBasketItems = [];
    }

    const baseProjection = {
      id: parcelRow.parcel_identifier,
      status: parcelRow.lifecycle_stage,
      total: parcelRow.grand_total,
      subtotal: parcelRow.basket_subtotal,
      surge_multiplier: parcelRow.surge_multiplier,
      payment_status: parcelRow.payment_stage,
      payment_event_id: parcelRow.payment_event_reference,
      customer_id: parcelRow.diner_identifier,
      restaurant_id: parcelRow.kitchen_identifier,
      assigned_rider_id: parcelRow.assigned_courier_identifier,
      batch_id: parcelRow.batch_group_identifier,
      items: parsedBasketItems,
      pickup_location: { lat: parcelRow.pickup_lat, lng: parcelRow.pickup_lng },
      dropoff_location: { lat: parcelRow.dropoff_lat, lng: parcelRow.dropoff_lng },
      eta_minutes: parcelRow.estimated_eta_minutes,
      cancellation_reason: parcelRow.cancellation_cause,
      created_at: new Date(parcelRow.created_epoch_ms).toISOString(),
      updated_at: new Date(parcelRow.updated_epoch_ms).toISOString(),
      accepted_at: parcelRow.accepted_epoch_ms ? new Date(parcelRow.accepted_epoch_ms).toISOString() : null,
      ready_at: parcelRow.ready_epoch_ms ? new Date(parcelRow.ready_epoch_ms).toISOString() : null,
      picked_up_at: parcelRow.picked_up_epoch_ms ? new Date(parcelRow.picked_up_epoch_ms).toISOString() : null,
      delivered_at: parcelRow.delivered_epoch_ms ? new Date(parcelRow.delivered_epoch_ms).toISOString() : null,
      cancelled_at: parcelRow.cancelled_epoch_ms ? new Date(parcelRow.cancelled_epoch_ms).toISOString() : null,
    };

    if (includeHistory) {
      baseProjection.timeline = selectHistoryStmt.all(parcelRow.parcel_identifier).map((stageEvent) => ({
        from: stageEvent.previous_stage,
        to: stageEvent.reached_stage,
        actor_id: stageEvent.actor_identifier,
        actor_role: stageEvent.actor_role,
        note: stageEvent.transition_note,
        at: new Date(stageEvent.recorded_epoch_ms).toISOString(),
      }));
    }

    return baseProjection;
  }

  function assertParcelVisibility(parcelRow, callerPrincipal) {
    if (callerPrincipal.actorRole === 'admin') {
      return;
    }
    if (callerPrincipal.actorRole === 'customer' && callerPrincipal.actorIdentifier === parcelRow.diner_identifier) {
      return;
    }
    if (callerPrincipal.actorRole === 'restaurant' && callerPrincipal.actorIdentifier === parcelRow.kitchen_identifier) {
      return;
    }
    if (
      callerPrincipal.actorRole === 'rider' &&
      callerPrincipal.actorIdentifier === parcelRow.assigned_courier_identifier
    ) {
      return;
    }
    throw craftForbiddenFault('You do not have permission to view this order.');
  }

  function normalizeOrderItems(rawRequestPayload) {
    if (rawRequestPayload.items !== undefined) {
      if (!Array.isArray(rawRequestPayload.items) || rawRequestPayload.items.length === 0) {
        throw craftValidationFault('items must be a non-empty array.');
      }
      let accumulatedSubtotal = 0;
      const sanitizedItems = rawRequestPayload.items.map((lineEntry, linePosition) => {
        const verifiedEntry = assertPlainObject(lineEntry, `items[${linePosition}]`);
        const dishTitle = assertNonBlankText(verifiedEntry.name || 'Menu Item', `items[${linePosition}].name`, 120);
        const unitPrice = assertPositiveMoneyAmount(
          verifiedEntry.price ?? verifiedEntry.unit_price,
          `items[${linePosition}].price`
        );
        const quantityUnits = assertPositiveInteger(
          verifiedEntry.qty ?? verifiedEntry.quantity ?? 1,
          `items[${linePosition}].quantity`,
          100
        );
        accumulatedSubtotal += unitPrice * quantityUnits;
        return { name: dishTitle, price: unitPrice, quantity: quantityUnits };
      });
      return {
        sanitizedItems,
        computedSubtotal: Math.round(accumulatedSubtotal * 100) / 100,
      };
    }

    if (rawRequestPayload.total !== undefined) {
      const explicitTotal = assertPositiveMoneyAmount(rawRequestPayload.total, 'total');
      return {
        sanitizedItems: [{ name: 'Standard Order Basket', price: explicitTotal, quantity: 1 }],
        computedSubtotal: explicitTotal,
      };
    }

    throw craftValidationFault('Order must include a non-empty items array or a positive total.');
  }

  function placeIdempotentParcel({ rawRequestPayload, idempotencyHeader, callerPrincipal }) {
    if (callerPrincipal.actorRole !== 'customer' && callerPrincipal.actorRole !== 'admin') {
      throw craftForbiddenFault('Only customers or admins can place orders.');
    }

    const cleanedIdempotencyKey = assertNonBlankText(idempotencyHeader, 'Idempotency-Key header', 128);
    const verifiedPayload = assertPlainObject(rawRequestPayload, 'order payload');

    const kitchenIdentifier = assertNonBlankText(verifiedPayload.restaurant_id, 'restaurant_id', 80);
    const kitchenActor = selectActorStmt.get(kitchenIdentifier);
    if (!kitchenActor || kitchenActor.actor_role !== 'restaurant') {
      throw craftMissingResourceFault('RESTAURANT_NOT_FOUND', `Restaurant ${kitchenIdentifier} was not found.`);
    }

    const dinerIdentifier =
      callerPrincipal.actorRole === 'admin' && verifiedPayload.customer_id
        ? assertNonBlankText(verifiedPayload.customer_id, 'customer_id', 80)
        : callerPrincipal.actorIdentifier;

    const { sanitizedItems, computedSubtotal } = normalizeOrderItems(verifiedPayload);

    const pickupCoordsSource = verifiedPayload.pickup_location || verifiedPayload.pickup || null;
    const resolvedPickup = pickupCoordsSource
      ? assertFiniteCoordinatePair(pickupCoordsSource.lat, pickupCoordsSource.lng, 'pickup_location')
      : {
          lat: kitchenActor.default_lat ?? 19.076,
          lng: kitchenActor.default_lng ?? 72.8777,
        };

    const dropoffCoordsSource = verifiedPayload.dropoff_location || verifiedPayload.dropoff || verifiedPayload.delivery_location || null;
    const resolvedDropoff = dropoffCoordsSource
      ? assertFiniteCoordinatePair(dropoffCoordsSource.lat, dropoffCoordsSource.lng, 'dropoff_location')
      : {
          lat: Math.round((resolvedPickup.lat + 0.015) * 1e6) / 1e6,
          lng: Math.round((resolvedPickup.lng + 0.015) * 1e6) / 1e6,
        };

    const canonicalRequestDigest = computeCanonicalFingerprint({
      kitchenIdentifier,
      sanitizedItems,
      resolvedPickup,
      resolvedDropoff,
    });

    const existingOrder = selectByIdempotencyStmt.get(dinerIdentifier, cleanedIdempotencyKey);
    if (existingOrder) {
      if (existingOrder.request_fingerprint !== canonicalRequestDigest) {
        throw craftConflictFault(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different order payload.'
        );
      }
      return { parcel: serializeParcelView(existingOrder, true), replayed: true };
    }

    const surgeSnapshot = surgeBalancer.computeZoneSurge(resolvedPickup.lat, resolvedPickup.lng);
    const shouldApplySurge = Boolean(verifiedPayload.apply_surge);
    const appliedSurgeFactor = shouldApplySurge ? surgeSnapshot.surgeMultiplier : 1.0;
    const computedGrandTotal =
      verifiedPayload.total !== undefined
        ? assertPositiveMoneyAmount(verifiedPayload.total, 'total')
        : Math.round(computedSubtotal * appliedSurgeFactor * 100) / 100;

    const tripDistanceKm = computeHaversineKilometers(
      resolvedPickup.lat,
      resolvedPickup.lng,
      resolvedDropoff.lat,
      resolvedDropoff.lng
    );
    const initialEtaMinutes = estimateTravelMinutes(tripDistanceKm, settings.defaultCourierSpeedKmh, 10);
    const mintedParcelId = mintPrefixedIdentifier('ord');
    const createdEpochMs = Date.now();

    const persistedOutcome = ledger.runAtomicTransaction(() => {
      const raceExistingRow = selectByIdempotencyStmt.get(dinerIdentifier, cleanedIdempotencyKey);
      if (raceExistingRow) {
        if (raceExistingRow.request_fingerprint !== canonicalRequestDigest) {
          throw craftConflictFault(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different order payload.'
          );
        }
        return { parcelRow: raceExistingRow, replayed: true };
      }

      ledger.connection
        .prepare(`
          INSERT INTO parcel_orders (
            parcel_identifier, diner_identifier, kitchen_identifier,
            lifecycle_stage, payment_stage,
            basket_items_json, basket_subtotal, surge_multiplier, grand_total,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            idempotency_token, request_fingerprint, estimated_eta_minutes,
            created_epoch_ms, updated_epoch_ms
          ) VALUES (?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          mintedParcelId,
          dinerIdentifier,
          kitchenIdentifier,
          JSON.stringify(sanitizedItems),
          computedSubtotal,
          appliedSurgeFactor,
          computedGrandTotal,
          resolvedPickup.lat,
          resolvedPickup.lng,
          resolvedDropoff.lat,
          resolvedDropoff.lng,
          cleanedIdempotencyKey,
          canonicalRequestDigest,
          initialEtaMinutes,
          createdEpochMs,
          createdEpochMs
        );

      insertHistoryStmt.run(
        mintedParcelId,
        null,
        'PLACED',
        callerPrincipal.actorIdentifier,
        callerPrincipal.actorRole,
        'Order placed and awaiting payment webhook confirmation.',
        createdEpochMs
      );

      return { parcelRow: selectParcelStmt.get(mintedParcelId), replayed: false };
    });

    return {
      parcel: serializeParcelView(persistedOutcome.parcelRow, true),
      replayed: persistedOutcome.replayed,
    };
  }

  function advanceParcelStage({ parcelIdentifier, rawRequestPayload, callerPrincipal }) {
    const verifiedPayload = assertPlainObject(rawRequestPayload, 'status update body');
    const requestedNextStage = assertMemberOfEnumeration(
      verifiedPayload.status,
      LIFECYCLE_STAGES,
      'status'
    );
    const transitionNote =
      typeof verifiedPayload.reason === 'string' && verifiedPayload.reason.trim().length > 0
        ? verifiedPayload.reason.trim().slice(0, 300)
        : `Transitioned to ${requestedNextStage}`;

    let shouldSignalDispatchWorker = false;
    let releasedCourierId = null;

    const updatedParcelRow = ledger.runAtomicTransaction(() => {
      const currentSnapshot = selectParcelStmt.get(parcelIdentifier);
      if (!currentSnapshot) {
        throw craftMissingResourceFault('ORDER_NOT_FOUND', `Order ${parcelIdentifier} was not found.`);
      }

      validateLifecycleTransition({
        parcelSnapshot: currentSnapshot,
        requestedNextStage,
        callerPrincipal,
        customerCancelWindowSeconds: settings.customerCancelWindowSeconds,
      });

      const transitionEpochMs = Date.now();
      let computedEtaMinutes = currentSnapshot.estimated_eta_minutes;

      if (requestedNextStage === 'PICKED_UP') {
        const dropoffLegKm = computeHaversineKilometers(
          currentSnapshot.pickup_lat,
          currentSnapshot.pickup_lng,
          currentSnapshot.dropoff_lat,
          currentSnapshot.dropoff_lng
        );
        computedEtaMinutes = estimateTravelMinutes(dropoffLegKm, settings.defaultCourierSpeedKmh, 0);
      } else if (requestedNextStage === 'DELIVERED') {
        computedEtaMinutes = 0;
      }

      const stageColumnPatch = {
        ACCEPTED: 'accepted_epoch_ms',
        READY: 'ready_epoch_ms',
        PICKED_UP: 'picked_up_epoch_ms',
        DELIVERED: 'delivered_epoch_ms',
        CANCELLED: 'cancelled_epoch_ms',
      }[requestedNextStage];

      ledger.connection
        .prepare(`
          UPDATE parcel_orders
          SET lifecycle_stage = ?,
              ${stageColumnPatch} = ?,
              cancellation_cause = CASE WHEN ? = 'CANCELLED' THEN ? ELSE cancellation_cause END,
              estimated_eta_minutes = ?,
              updated_epoch_ms = ?
          WHERE parcel_identifier = ?
        `)
        .run(
          requestedNextStage,
          transitionEpochMs,
          requestedNextStage,
          transitionNote,
          computedEtaMinutes,
          transitionEpochMs,
          parcelIdentifier
        );

      insertHistoryStmt.run(
        parcelIdentifier,
        currentSnapshot.lifecycle_stage,
        requestedNextStage,
        callerPrincipal.actorIdentifier,
        callerPrincipal.actorRole,
        transitionNote,
        transitionEpochMs
      );

      if (requestedNextStage === 'READY') {
        enqueueDispatchStmt.run(
          parcelIdentifier,
          settings.dispatchInitialRadiusKm,
          transitionEpochMs,
          transitionEpochMs
        );
        shouldSignalDispatchWorker = true;
      }

      if (requestedNextStage === 'DELIVERED' && currentSnapshot.assigned_courier_identifier) {
        decrementCourierLoadStmt.run(currentSnapshot.assigned_courier_identifier);
        releasedCourierId = currentSnapshot.assigned_courier_identifier;
      }

      if (requestedNextStage === 'CANCELLED') {
        cancelPendingOffersForParcelStmt.run(transitionEpochMs, parcelIdentifier);
        if (currentSnapshot.assigned_courier_identifier) {
          decrementCourierLoadStmt.run(currentSnapshot.assigned_courier_identifier);
          releaseAssignmentLockStmt.run(parcelIdentifier);
          releasedCourierId = currentSnapshot.assigned_courier_identifier;
        }
      }

      return selectParcelStmt.get(parcelIdentifier);
    });

    const serializedParcel = serializeParcelView(updatedParcelRow, true);

    trackingHub.publishParcelEvent(parcelIdentifier, 'status', {
      order_id: parcelIdentifier,
      status: serializedParcel.status,
      rider_id: serializedParcel.assigned_rider_id,
      eta_minutes: serializedParcel.eta_minutes,
      reason: transitionNote,
      at: new Date().toISOString(),
    });

    if (shouldSignalDispatchWorker && typeof onDispatchEnqueued === 'function') {
      onDispatchEnqueued(parcelIdentifier);
    }

    if (releasedCourierId) {
      spatialStore.flushDirtySnapshots();
    }

    return serializedParcel;
  }

  function fetchParcelById({ parcelIdentifier, callerPrincipal }) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow) {
      throw craftMissingResourceFault('ORDER_NOT_FOUND', `Order ${parcelIdentifier} was not found.`);
    }
    assertParcelVisibility(parcelRow, callerPrincipal);
    return serializeParcelView(parcelRow, true);
  }

  function fetchParcelForSystem(parcelIdentifier) {
    const parcelRow = selectParcelStmt.get(parcelIdentifier);
    if (!parcelRow) {
      return null;
    }
    return serializeParcelView(parcelRow, true);
  }

  function listParcelsForPrincipal(callerPrincipal, statusFilter = null) {
    const filterClauses = [];
    const boundArguments = [];

    if (callerPrincipal.actorRole === 'customer') {
      filterClauses.push('diner_identifier = ?');
      boundArguments.push(callerPrincipal.actorIdentifier);
    } else if (callerPrincipal.actorRole === 'restaurant') {
      filterClauses.push('kitchen_identifier = ?');
      boundArguments.push(callerPrincipal.actorIdentifier);
    } else if (callerPrincipal.actorRole === 'rider') {
      filterClauses.push('assigned_courier_identifier = ?');
      boundArguments.push(callerPrincipal.actorIdentifier);
    }

    if (statusFilter && LIFECYCLE_STAGES.includes(statusFilter)) {
      filterClauses.push('lifecycle_stage = ?');
      boundArguments.push(statusFilter);
    }

    const whereFragment = filterClauses.length > 0 ? `WHERE ${filterClauses.join(' AND ')}` : '';
    const matchingRows = ledger.connection
      .prepare(`SELECT * FROM parcel_orders ${whereFragment} ORDER BY created_epoch_ms DESC LIMIT 200`)
      .all(...boundArguments);

    return matchingRows.map((parcelRow) => serializeParcelView(parcelRow, false));
  }

  return {
    placeIdempotentParcel,
    advanceParcelStage,
    fetchParcelById,
    fetchParcelForSystem,
    listParcelsForPrincipal,
    serializeParcelView,
    assertParcelVisibility,
  };
}
