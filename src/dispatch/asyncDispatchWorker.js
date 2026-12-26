export function createAsyncDispatchWorker({
  ledger,
  settings,
  spatialStore,
  offerCoordinator,
  batchingAdvisor,
  surgeBalancer,
}) {
  let drainInProgress = false;
  let drainRequestedAgain = false;
  let workerActive = true;

  const claimQueuedTicketStmt = ledger.connection.prepare(`
    SELECT q.*
    FROM dispatch_work_queue q
    LEFT JOIN parcel_orders p ON p.parcel_identifier = q.parcel_identifier
    WHERE (q.ticket_stage = 'QUEUED' AND q.available_at_epoch_ms <= ?)
       OR (q.ticket_stage = 'PROCESSING' AND q.leased_until_epoch_ms <= ?)
    ORDER BY COALESCE(p.ready_epoch_ms, q.created_epoch_ms) ASC,
             q.available_at_epoch_ms ASC,
             q.ticket_sequence ASC
    LIMIT 1
  `);
  const leaseTicketStmt = ledger.connection.prepare(`
    UPDATE dispatch_work_queue
    SET ticket_stage = 'PROCESSING', leased_until_epoch_ms = ?
    WHERE ticket_sequence = ?
  `);
  const completeTicketStmt = ledger.connection.prepare(`
    UPDATE dispatch_work_queue SET ticket_stage = 'DONE', leased_until_epoch_ms = NULL WHERE ticket_sequence = ?
  `);
  const rescheduleTicketStmt = ledger.connection.prepare(`
    UPDATE dispatch_work_queue
    SET ticket_stage = 'QUEUED',
        attempt_number = ?,
        search_radius_km = ?,
        available_at_epoch_ms = ?,
        leased_until_epoch_ms = NULL
    WHERE ticket_sequence = ?
  `);
  const insertRedispatchTicketStmt = ledger.connection.prepare(`
    INSERT INTO dispatch_work_queue
      (parcel_identifier, attempt_number, search_radius_km, ticket_stage, available_at_epoch_ms, created_epoch_ms)
    VALUES (?, 1, ?, 'QUEUED', ?, ?)
  `);
  const selectParcelStmt = ledger.connection.prepare(
    'SELECT * FROM parcel_orders WHERE parcel_identifier = ?'
  );
  const selectPreviouslyOfferedStmt = ledger.connection.prepare(`
    SELECT DISTINCT courier_identifier
    FROM dispatch_offers
    WHERE parcel_identifier = ?
  `);
  const selectActiveOfferStmt = ledger.connection.prepare(`
    SELECT offer_identifier FROM dispatch_offers
    WHERE parcel_identifier = ? AND offer_stage = 'PENDING' AND expires_epoch_ms > ?
    LIMIT 1
  `);
  const selectCourierCapacitiesStmt = ledger.connection.prepare(
    'SELECT courier_identifier, carry_capacity, active_load FROM courier_fleet WHERE courier_identifier = ?'
  );

  function enqueueRedispatch(parcelIdentifier) {
    const enqueueEpochMs = Date.now();
    const alreadyQueued = ledger.connection
      .prepare(`
        SELECT ticket_sequence FROM dispatch_work_queue
        WHERE parcel_identifier = ? AND ticket_stage IN ('QUEUED', 'PROCESSING')
        LIMIT 1
      `)
      .get(parcelIdentifier);

    if (!alreadyQueued) {
      insertRedispatchTicketStmt.run(
        parcelIdentifier,
        settings.dispatchInitialRadiusKm,
        enqueueEpochMs,
        enqueueEpochMs
      );
    }
    nudgeWorker();
  }

  function processSingleTicket(workTicket) {
    const parcelRow = selectParcelStmt.get(workTicket.parcel_identifier);
    if (!parcelRow || parcelRow.lifecycle_stage !== 'READY' || parcelRow.assigned_courier_identifier !== null) {
      completeTicketStmt.run(workTicket.ticket_sequence);
      return;
    }

    const activeOffer = selectActiveOfferStmt.get(workTicket.parcel_identifier, Date.now());
    if (activeOffer) {
      completeTicketStmt.run(workTicket.ticket_sequence);
      return;
    }

    const surgeAssessment = surgeBalancer.computeZoneSurge(parcelRow.pickup_lat, parcelRow.pickup_lng);
    const activeSearchRadiusKm = Math.max(
      workTicket.search_radius_km,
      surgeAssessment.recommendedRadiusKm
    );

    const priorCourierRows = selectPreviouslyOfferedStmt.all(workTicket.parcel_identifier);
    const excludedCourierIds = new Set(priorCourierRows.map((priorRow) => priorRow.courier_identifier));

    const nearbyCandidates = spatialStore.locateNearbyOnlineCouriers({
      centerLat: parcelRow.pickup_lat,
      centerLng: parcelRow.pickup_lng,
      radiusKm: activeSearchRadiusKm,
      excludedCourierIds,
      ceilingCount: 60,
    });

    const rankedCandidates = [];
    for (const candidateCourier of nearbyCandidates) {
      const fleetRow = selectCourierCapacitiesStmt.get(candidateCourier.courierIdentifier);
      if (!fleetRow || fleetRow.active_load >= fleetRow.carry_capacity) {
        continue;
      }
      const batchSynergy = batchingAdvisor.scoreBatchSynergyForCourier(
        candidateCourier.courierIdentifier,
        parcelRow
      );
      const effectiveRankDistance = Math.max(0, candidateCourier.distanceKm - batchSynergy.bonusKm);
      const loadPenalty = fleetRow.active_load * 0.6;
      rankedCandidates.push({
        courierIdentifier: candidateCourier.courierIdentifier,
        distanceKm: candidateCourier.distanceKm,
        effectiveScore: effectiveRankDistance + loadPenalty,
        companionParcelIds: batchSynergy.companionParcelIds,
      });
    }

    rankedCandidates.sort((alphaEntry, betaEntry) => alphaEntry.effectiveScore - betaEntry.effectiveScore);

    for (const chosenCandidate of rankedCandidates) {
      const dispatchedOffer = offerCoordinator.createOfferForParcel({
        parcelIdentifier: workTicket.parcel_identifier,
        courierIdentifier: chosenCandidate.courierIdentifier,
        pickupDistanceKm: chosenCandidate.distanceKm,
        searchRadiusKm: activeSearchRadiusKm,
        companionParcelIds: chosenCandidate.companionParcelIds,
      });
      if (dispatchedOffer) {
        completeTicketStmt.run(workTicket.ticket_sequence);
        return;
      }
    }

    // No free candidate right now; widen radius up to expanded ceiling and retry shortly.
    const nextAttempt = workTicket.attempt_number + 1;
    const widenedRadiusKm = Math.min(
      settings.dispatchExpandedRadiusKm * 2,
      activeSearchRadiusKm < settings.dispatchExpandedRadiusKm
        ? settings.dispatchExpandedRadiusKm
        : activeSearchRadiusKm * 1.35
    );
    const backoffDelayMs = Math.min(
      15000,
      settings.dispatchRetryBackoffMs * Math.min(6, nextAttempt)
    );
    rescheduleTicketStmt.run(
      nextAttempt,
      Math.round(widenedRadiusKm * 100) / 100,
      Date.now() + backoffDelayMs,
      workTicket.ticket_sequence
    );
  }

  function drainPendingTickets() {
    if (!workerActive) {
      return;
    }
    if (drainInProgress) {
      drainRequestedAgain = true;
      return;
    }

    drainInProgress = true;
    try {
      let processedBudget = 200;
      while (processedBudget > 0 && workerActive) {
        processedBudget -= 1;
        const currentEpochMs = Date.now();
        const claimedTicket = ledger.runAtomicTransaction(() => {
          const candidateTicket = claimQueuedTicketStmt.get(currentEpochMs, currentEpochMs);
          if (!candidateTicket) {
            return null;
          }
          leaseTicketStmt.run(currentEpochMs + 10000, candidateTicket.ticket_sequence);
          return candidateTicket;
        });

        if (!claimedTicket) {
          break;
        }
        processSingleTicket(claimedTicket);
      }
    } finally {
      drainInProgress = false;
      if (drainRequestedAgain && workerActive) {
        drainRequestedAgain = false;
        setImmediate(drainPendingTickets);
      }
    }
  }

  function nudgeWorker() {
    if (!workerActive) {
      return;
    }
    setImmediate(drainPendingTickets);
  }

  function runMaintenanceSweep() {
    if (!workerActive) {
      return;
    }
    try {
      spatialStore.evictStaleCouriers();
      offerCoordinator.expireOverdueOffers();
      drainPendingTickets();
    } catch {
      // Resilient background loop
    }
  }

  const sweepTimerHandle = setInterval(runMaintenanceSweep, settings.dispatchSweepIntervalMs);
  sweepTimerHandle.unref?.();

  function gatherQueueMetrics() {
    const queueCounts = ledger.connection
      .prepare(`
        SELECT ticket_stage, COUNT(*) AS tally
        FROM dispatch_work_queue
        GROUP BY ticket_stage
      `)
      .all();
    const mappedCounts = { QUEUED: 0, PROCESSING: 0, DONE: 0 };
    for (const tallyRow of queueCounts) {
      mappedCounts[tallyRow.ticket_stage] = tallyRow.tally;
    }
    return mappedCounts;
  }

  function shutdownWorker() {
    workerActive = false;
    clearInterval(sweepTimerHandle);
  }

  return {
    nudgeWorker,
    enqueueRedispatch,
    runMaintenanceSweep,
    gatherQueueMetrics,
    shutdownWorker,
  };
}
