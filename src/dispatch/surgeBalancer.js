import { computeHaversineKilometers } from '../kernel/haversineMath.js';

export function createSurgeBalancer({
  ledger,
  spatialStore,
  initialRadiusKm = 5,
  expandedRadiusKm = 15,
}) {
  const queryUnassignedReadyStmt = ledger.connection.prepare(`
    SELECT pickup_lat, pickup_lng
    FROM parcel_orders
    WHERE lifecycle_stage = 'READY' AND assigned_courier_identifier IS NULL
  `);

  function computeZoneSurge(centerLat, centerLng, zoneRadiusKm = Math.max(4, initialRadiusKm)) {
    const waitingReadyParcels = queryUnassignedReadyStmt.all();
    let nearbyDemandCount = 0;
    for (const waitingParcel of waitingReadyParcels) {
      const distanceKm = computeHaversineKilometers(
        centerLat,
        centerLng,
        waitingParcel.pickup_lat,
        waitingParcel.pickup_lng
      );
      if (distanceKm <= zoneRadiusKm) {
        nearbyDemandCount += 1;
      }
    }

    const nearbyOnlineCouriers = spatialStore.locateNearbyOnlineCouriers({
      centerLat,
      centerLng,
      radiusKm: zoneRadiusKm,
      ceilingCount: 500,
    });
    const availableSupplyCount = nearbyOnlineCouriers.length;

    const demandSupplyRatio = nearbyDemandCount / Math.max(1, availableSupplyCount);
    let surgeMultiplier = 1.0;
    let surgeBand = 'NORMAL';

    if (demandSupplyRatio >= 2.5) {
      surgeMultiplier = 2.5;
      surgeBand = 'CRITICAL';
    } else if (demandSupplyRatio >= 1.75) {
      surgeMultiplier = 2.0;
      surgeBand = 'HIGH';
    } else if (demandSupplyRatio >= 1.2) {
      surgeMultiplier = 1.5;
      surgeBand = 'ELEVATED';
    } else if (demandSupplyRatio >= 0.8) {
      surgeMultiplier = 1.2;
      surgeBand = 'MODERATE';
    }

    const recommendedRadiusKm =
      surgeBand === 'CRITICAL' || surgeBand === 'HIGH' ? expandedRadiusKm : initialRadiusKm;

    return {
      surgeMultiplier,
      surgeBand,
      nearbyDemandCount,
      availableSupplyCount,
      demandSupplyRatio: Math.round(demandSupplyRatio * 100) / 100,
      recommendedRadiusKm,
    };
  }

  return {
    computeZoneSurge,
  };
}
