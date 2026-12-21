import {
  computeBearingDegrees,
  computeBearingDifferenceDegrees,
  computeHaversineKilometers,
} from '../kernel/haversineMath.js';

export function createBatchingAdvisor({
  ledger,
  batchingEnabled = true,
  maxPickupSeparationKm = 1.5,
  maxRouteDetourKm = 2.0,
  maxHeadingDivergenceDeg = 65,
}) {
  const fetchActiveOrdersForCourierStmt = ledger.connection.prepare(`
    SELECT parcel_identifier, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, batch_group_identifier
    FROM parcel_orders
    WHERE assigned_courier_identifier = ?
      AND lifecycle_stage IN ('READY', 'PICKED_UP')
  `);

  function evaluateRouteCompatibility(existingParcelRow, candidateParcelRow) {
    const pickupSeparationKm = computeHaversineKilometers(
      existingParcelRow.pickup_lat,
      existingParcelRow.pickup_lng,
      candidateParcelRow.pickup_lat,
      candidateParcelRow.pickup_lng
    );

    if (pickupSeparationKm > maxPickupSeparationKm) {
      return { compatible: false, detourKm: Infinity, pickupSeparationKm };
    }

    const existingBearing = computeBearingDegrees(
      existingParcelRow.pickup_lat,
      existingParcelRow.pickup_lng,
      existingParcelRow.dropoff_lat,
      existingParcelRow.dropoff_lng
    );
    const candidateBearing = computeBearingDegrees(
      candidateParcelRow.pickup_lat,
      candidateParcelRow.pickup_lng,
      candidateParcelRow.dropoff_lat,
      candidateParcelRow.dropoff_lng
    );
    const headingDivergenceDeg = computeBearingDifferenceDegrees(existingBearing, candidateBearing);

    const dropoffSeparationKm = computeHaversineKilometers(
      existingParcelRow.dropoff_lat,
      existingParcelRow.dropoff_lng,
      candidateParcelRow.dropoff_lat,
      candidateParcelRow.dropoff_lng
    );

    const existingDirectKm = computeHaversineKilometers(
      existingParcelRow.pickup_lat,
      existingParcelRow.pickup_lng,
      existingParcelRow.dropoff_lat,
      existingParcelRow.dropoff_lng
    );
    const candidateDirectKm = computeHaversineKilometers(
      candidateParcelRow.pickup_lat,
      candidateParcelRow.pickup_lng,
      candidateParcelRow.dropoff_lat,
      candidateParcelRow.dropoff_lng
    );

    const chainedRouteKm =
      pickupSeparationKm +
      Math.min(existingDirectKm, candidateDirectKm) +
      dropoffSeparationKm;
    const standaloneBaselineKm = existingDirectKm + candidateDirectKm;
    const detourKm = Math.max(0, chainedRouteKm - Math.max(existingDirectKm, candidateDirectKm));

    const routeCompatible =
      headingDivergenceDeg <= maxHeadingDivergenceDeg ||
      dropoffSeparationKm <= maxRouteDetourKm ||
      detourKm <= maxRouteDetourKm;

    return {
      compatible: routeCompatible,
      pickupSeparationKm: Math.round(pickupSeparationKm * 1000) / 1000,
      dropoffSeparationKm: Math.round(dropoffSeparationKm * 1000) / 1000,
      headingDivergenceDeg: Math.round(headingDivergenceDeg * 10) / 10,
      detourKm: Math.round(Math.min(detourKm, standaloneBaselineKm) * 1000) / 1000,
    };
  }

  function scoreBatchSynergyForCourier(courierIdentifier, candidateParcelRow) {
    if (!batchingEnabled) {
      return { isBatchMatch: false, bonusKm: 0, companionParcelIds: [], batchGroupId: null };
    }

    const carriedParcels = fetchActiveOrdersForCourierStmt.all(courierIdentifier);
    if (carriedParcels.length === 0) {
      return { isBatchMatch: false, bonusKm: 0, companionParcelIds: [], batchGroupId: null };
    }
    if (carriedParcels.length >= 2) {
      return { isBatchMatch: false, bonusKm: 0, companionParcelIds: [], batchGroupId: null };
    }

    const anchorParcel = carriedParcels[0];
    const compatibility = evaluateRouteCompatibility(anchorParcel, candidateParcelRow);
    if (!compatibility.compatible) {
      return { isBatchMatch: false, bonusKm: 0, companionParcelIds: [], batchGroupId: null };
    }

    return {
      isBatchMatch: true,
      bonusKm: 0.75,
      companionParcelIds: [anchorParcel.parcel_identifier],
      batchGroupId: anchorParcel.batch_group_identifier || `bat_${anchorParcel.parcel_identifier.slice(-10)}`,
      compatibility,
    };
  }

  return {
    evaluateRouteCompatibility,
    scoreBatchSynergyForCourier,
  };
}
