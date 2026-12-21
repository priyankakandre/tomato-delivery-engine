import { craftForbiddenFault } from '../kernel/domainFaults.js';
import {
  assertFiniteCoordinatePair,
  assertNonNegativeInteger,
  assertPlainObject,
  assertPositiveInteger,
} from '../kernel/jsonValidator.js';
import { offsetCoordinatesMeters } from '../kernel/haversineMath.js';
import { mintPrefixedIdentifier } from '../kernel/uniqueTokens.js';

export function createActorProvisioner({ ledger, settings, jwtAuthority, spatialStore }) {
  const insertActorStmt = ledger.connection.prepare(`
    INSERT INTO platform_actors
      (actor_identifier, actor_role, email_address, password_digest, display_title, default_lat, default_lng, created_epoch_ms)
    VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)
  `);
  const insertCourierStmt = ledger.connection.prepare(`
    INSERT INTO courier_fleet
      (courier_identifier, carry_capacity, active_load, presence_state, last_lat, last_lng, last_heading_deg, last_speed_kmh, last_beacon_epoch_ms)
    VALUES (?, ?, 0, 'ONLINE', ?, ?, 0, 24, ?)
  `);

  function provisionEvalActors(rawRequestPayload) {
    if (!settings.evalHooksEnabled) {
      throw craftForbiddenFault(
        'Evaluation actor provisioning is disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
      );
    }

    const verifiedPayload = assertPlainObject(rawRequestPayload, 'eval actors body');
    const riderCount = assertNonNegativeInteger(verifiedPayload.riders ?? 0, 'riders', 500);
    const restaurantCount = assertNonNegativeInteger(verifiedPayload.restaurants ?? 0, 'restaurants', 200);
    const customerCount = assertNonNegativeInteger(verifiedPayload.customers ?? 0, 'customers', 500);
    const riderCarryCapacity = assertPositiveInteger(verifiedPayload.rider_capacity ?? 2, 'rider_capacity', 10);

    const anchorSource = verifiedPayload.near || { lat: 19.076, lng: 72.8777 };
    const anchorCoords = assertFiniteCoordinatePair(anchorSource.lat, anchorSource.lng, 'near');

    const mintedEpochMs = Date.now();
    const mintedRiders = [];
    const mintedRestaurants = [];
    const mintedCustomers = [];

    ledger.runAtomicTransaction(() => {
      for (let riderSlot = 0; riderSlot < riderCount; riderSlot += 1) {
        const courierId = mintPrefixedIdentifier('rdr');
        const spreadAngleRad = ((riderSlot * 137.5) % 360) * (Math.PI / 180);
        const radialOffsetMeters = 120 + (riderSlot % 10) * 85;
        const seededPosition = offsetCoordinatesMeters(
          anchorCoords.lat,
          anchorCoords.lng,
          Math.sin(spreadAngleRad) * radialOffsetMeters,
          Math.cos(spreadAngleRad) * radialOffsetMeters
        );

        insertActorStmt.run(
          courierId,
          'rider',
          `Eval Rider ${riderSlot + 1}`,
          seededPosition.lat,
          seededPosition.lng,
          mintedEpochMs
        );
        insertCourierStmt.run(
          courierId,
          riderCarryCapacity,
          seededPosition.lat,
          seededPosition.lng,
          mintedEpochMs
        );

        spatialStore.recordCourierPing({
          courierIdentifier: courierId,
          lat: seededPosition.lat,
          lng: seededPosition.lng,
          headingDeg: 0,
          speedKmh: 24,
          beaconEpochMs: mintedEpochMs,
        });

        const issuedToken = jwtAuthority.mintAccessCredential({
          actorIdentifier: courierId,
          actorRole: 'rider',
          displayTitle: `Eval Rider ${riderSlot + 1}`,
        });
        mintedRiders.push({
          id: courierId,
          token: issuedToken,
          capacity: riderCarryCapacity,
        });
      }

      for (let kitchenSlot = 0; kitchenSlot < restaurantCount; kitchenSlot += 1) {
        const kitchenId = mintPrefixedIdentifier('rst');
        const spreadAngleRad = ((kitchenSlot * 97) % 360) * (Math.PI / 180);
        const seededPosition = offsetCoordinatesMeters(
          anchorCoords.lat,
          anchorCoords.lng,
          Math.sin(spreadAngleRad) * 200,
          Math.cos(spreadAngleRad) * 200
        );

        insertActorStmt.run(
          kitchenId,
          'restaurant',
          `Eval Restaurant ${kitchenSlot + 1}`,
          seededPosition.lat,
          seededPosition.lng,
          mintedEpochMs
        );

        const issuedToken = jwtAuthority.mintAccessCredential({
          actorIdentifier: kitchenId,
          actorRole: 'restaurant',
          displayTitle: `Eval Restaurant ${kitchenSlot + 1}`,
        });
        mintedRestaurants.push({
          id: kitchenId,
          token: issuedToken,
        });
      }

      for (let dinerSlot = 0; dinerSlot < customerCount; dinerSlot += 1) {
        const dinerId = mintPrefixedIdentifier('cst');
        const spreadAngleRad = ((dinerSlot * 73) % 360) * (Math.PI / 180);
        const seededPosition = offsetCoordinatesMeters(
          anchorCoords.lat,
          anchorCoords.lng,
          Math.sin(spreadAngleRad) * 650,
          Math.cos(spreadAngleRad) * 650
        );

        insertActorStmt.run(
          dinerId,
          'customer',
          `Eval Customer ${dinerSlot + 1}`,
          seededPosition.lat,
          seededPosition.lng,
          mintedEpochMs
        );

        const issuedToken = jwtAuthority.mintAccessCredential({
          actorIdentifier: dinerId,
          actorRole: 'customer',
          displayTitle: `Eval Customer ${dinerSlot + 1}`,
        });
        mintedCustomers.push({
          id: dinerId,
          token: issuedToken,
        });
      }
    });

    return {
      riders: mintedRiders,
      restaurants: mintedRestaurants,
      customers: mintedCustomers,
    };
  }

  return {
    provisionEvalActors,
  };
}
