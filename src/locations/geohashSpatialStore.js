import {
  computeHaversineKilometers,
  encodeGeohashCell,
  enumerateCoveringCells,
} from '../kernel/haversineMath.js';

const SPATIAL_INDEX_PRECISION = 6;

export function createGeohashSpatialStore({
  ledger,
  stalenessSeconds = 60,
  flushIntervalMs = 1500,
  onCourierOffline = null,
}) {
  const stalenessWindowMs = stalenessSeconds * 1000;
  const courierBeacons = new Map();
  const cellBuckets = new Map();
  const dirtyCourierIds = new Set();

  const persistSnapshotStmt = ledger.connection.prepare(`
    UPDATE courier_fleet
    SET presence_state = ?,
        last_lat = ?,
        last_lng = ?,
        last_heading_deg = ?,
        last_speed_kmh = ?,
        last_beacon_epoch_ms = ?
    WHERE courier_identifier = ?
  `);

  const markOfflineStmt = ledger.connection.prepare(`
    UPDATE courier_fleet
    SET presence_state = 'OFFLINE'
    WHERE courier_identifier = ?
  `);

  function hydrateExistingFleet() {
    const hydrateCutoffMs = Date.now() - stalenessWindowMs;
    const fleetRecords = ledger.connection
      .prepare(`
        SELECT courier_identifier, last_lat, last_lng, last_heading_deg, last_speed_kmh, last_beacon_epoch_ms, presence_state
        FROM courier_fleet
        WHERE last_lat IS NOT NULL AND last_lng IS NOT NULL AND last_beacon_epoch_ms IS NOT NULL
      `)
      .all();

    for (const fleetSnapshot of fleetRecords) {
      if (fleetSnapshot.last_beacon_epoch_ms >= hydrateCutoffMs) {
        insertIntoMemoryGrid({
          courierIdentifier: fleetSnapshot.courier_identifier,
          lat: fleetSnapshot.last_lat,
          lng: fleetSnapshot.last_lng,
          headingDeg: fleetSnapshot.last_heading_deg ?? 0,
          speedKmh: fleetSnapshot.last_speed_kmh ?? 24,
          beaconEpochMs: fleetSnapshot.last_beacon_epoch_ms,
        });
      } else if (fleetSnapshot.presence_state === 'ONLINE') {
        markOfflineStmt.run(fleetSnapshot.courier_identifier);
      }
    }
  }

  function insertIntoMemoryGrid(beaconEntry) {
    const nextCellKey = encodeGeohashCell(beaconEntry.lat, beaconEntry.lng, SPATIAL_INDEX_PRECISION);
    const priorEntry = courierBeacons.get(beaconEntry.courierIdentifier);

    if (priorEntry && priorEntry.cellKey !== nextCellKey) {
      const priorBucketSet = cellBuckets.get(priorEntry.cellKey);
      if (priorBucketSet) {
        priorBucketSet.delete(beaconEntry.courierIdentifier);
        if (priorBucketSet.size === 0) {
          cellBuckets.delete(priorEntry.cellKey);
        }
      }
    }

    let destinationBucketSet = cellBuckets.get(nextCellKey);
    if (!destinationBucketSet) {
      destinationBucketSet = new Set();
      cellBuckets.set(nextCellKey, destinationBucketSet);
    }
    destinationBucketSet.add(beaconEntry.courierIdentifier);

    const storedRecord = {
      courierIdentifier: beaconEntry.courierIdentifier,
      lat: beaconEntry.lat,
      lng: beaconEntry.lng,
      headingDeg: beaconEntry.headingDeg,
      speedKmh: beaconEntry.speedKmh,
      beaconEpochMs: beaconEntry.beaconEpochMs,
      cellKey: nextCellKey,
      online: true,
    };
    courierBeacons.set(beaconEntry.courierIdentifier, storedRecord);
    return storedRecord;
  }

  function recordCourierPing({
    courierIdentifier,
    lat,
    lng,
    headingDeg = 0,
    speedKmh = 24,
    beaconEpochMs = Date.now(),
  }) {
    const storedRecord = insertIntoMemoryGrid({
      courierIdentifier,
      lat,
      lng,
      headingDeg,
      speedKmh,
      beaconEpochMs,
    });
    dirtyCourierIds.add(courierIdentifier);
    return storedRecord;
  }

  function fetchCourierBeacon(courierIdentifier) {
    const cachedBeacon = courierBeacons.get(courierIdentifier);
    if (!cachedBeacon) {
      return null;
    }
    const ageMs = Date.now() - cachedBeacon.beaconEpochMs;
    const currentlyOnline = ageMs <= stalenessWindowMs;
    return {
      ...cachedBeacon,
      online: currentlyOnline,
      heartbeatAgeSeconds: Math.round(ageMs / 100) / 10,
    };
  }

  function locateNearbyOnlineCouriers({
    centerLat,
    centerLng,
    radiusKm,
    excludedCourierIds = new Set(),
    ceilingCount = 40,
  }) {
    const activeCutoffMs = Date.now() - stalenessWindowMs;
    const coveringCells = enumerateCoveringCells(centerLat, centerLng, radiusKm, SPATIAL_INDEX_PRECISION);
    const matchingCandidates = [];

    for (const candidateCellKey of coveringCells) {
      const bucketMembers = cellBuckets.get(candidateCellKey);
      if (!bucketMembers) {
        continue;
      }
      for (const memberCourierId of bucketMembers) {
        if (excludedCourierIds.has(memberCourierId)) {
          continue;
        }
        const memberBeacon = courierBeacons.get(memberCourierId);
        if (!memberBeacon || memberBeacon.beaconEpochMs < activeCutoffMs) {
          continue;
        }
        const distanceKm = computeHaversineKilometers(centerLat, centerLng, memberBeacon.lat, memberBeacon.lng);
        if (distanceKm <= radiusKm) {
          matchingCandidates.push({
            courierIdentifier: memberBeacon.courierIdentifier,
            lat: memberBeacon.lat,
            lng: memberBeacon.lng,
            headingDeg: memberBeacon.headingDeg,
            speedKmh: memberBeacon.speedKmh,
            beaconEpochMs: memberBeacon.beaconEpochMs,
            distanceKm: Math.round(distanceKm * 1000) / 1000,
          });
        }
      }
    }

    matchingCandidates.sort((alphaCandidate, betaCandidate) => alphaCandidate.distanceKm - betaCandidate.distanceKm);
    return matchingCandidates.slice(0, ceilingCount);
  }

  function flushDirtySnapshots() {
    if (dirtyCourierIds.size === 0) {
      return 0;
    }
    const batchToFlush = Array.from(dirtyCourierIds);
    dirtyCourierIds.clear();
    const activeCutoffMs = Date.now() - stalenessWindowMs;

    ledger.runAtomicTransaction(() => {
      for (const queuedCourierId of batchToFlush) {
        const latestBeacon = courierBeacons.get(queuedCourierId);
        if (!latestBeacon) {
          markOfflineStmt.run(queuedCourierId);
          continue;
        }
        const presenceTag = latestBeacon.beaconEpochMs >= activeCutoffMs ? 'ONLINE' : 'OFFLINE';
        persistSnapshotStmt.run(
          presenceTag,
          latestBeacon.lat,
          latestBeacon.lng,
          latestBeacon.headingDeg,
          latestBeacon.speedKmh,
          latestBeacon.beaconEpochMs,
          queuedCourierId
        );
      }
    });
    return batchToFlush.length;
  }

  function evictStaleCouriers() {
    const expiryCutoffMs = Date.now() - stalenessWindowMs;
    const evictedIdentifiers = [];

    for (const [trackedCourierId, trackedBeacon] of courierBeacons.entries()) {
      if (trackedBeacon.online && trackedBeacon.beaconEpochMs < expiryCutoffMs) {
        trackedBeacon.online = false;
        const holdingBucket = cellBuckets.get(trackedBeacon.cellKey);
        if (holdingBucket) {
          holdingBucket.delete(trackedCourierId);
          if (holdingBucket.size === 0) {
            cellBuckets.delete(trackedBeacon.cellKey);
          }
        }
        evictedIdentifiers.push(trackedCourierId);
      }
    }

    if (evictedIdentifiers.length > 0) {
      ledger.runAtomicTransaction(() => {
        for (const staleCourierId of evictedIdentifiers) {
          markOfflineStmt.run(staleCourierId);
        }
      });
      if (typeof onCourierOffline === 'function') {
        for (const staleCourierId of evictedIdentifiers) {
          onCourierOffline(staleCourierId);
        }
      }
    }

    return evictedIdentifiers;
  }

  function gatherSpatialMetrics() {
    const activeCutoffMs = Date.now() - stalenessWindowMs;
    let onlineCount = 0;
    let offlineCount = 0;
    for (const trackedBeacon of courierBeacons.values()) {
      if (trackedBeacon.beaconEpochMs >= activeCutoffMs && trackedBeacon.online) {
        onlineCount += 1;
      } else {
        offlineCount += 1;
      }
    }
    return {
      backend: 'geohash-memory-writebehind',
      onlineCouriers: onlineCount,
      offlineTrackedCouriers: offlineCount,
      activeGeohashCells: cellBuckets.size,
      pendingWriteBehindCount: dirtyCourierIds.size,
      stalenessSeconds,
    };
  }

  hydrateExistingFleet();

  const flushTimerHandle = setInterval(() => {
    try {
      flushDirtySnapshots();
    } catch {
      // Keep periodic flusher resilient against transient lock waits
    }
  }, flushIntervalMs);
  flushTimerHandle.unref?.();

  function shutdownSpatialStore() {
    clearInterval(flushTimerHandle);
    try {
      flushDirtySnapshots();
    } catch {
      // Ignore shutdown flush failures on closed DB
    }
  }

  return {
    recordCourierPing,
    fetchCourierBeacon,
    locateNearbyOnlineCouriers,
    evictStaleCouriers,
    flushDirtySnapshots,
    gatherSpatialMetrics,
    shutdownSpatialStore,
  };
}
