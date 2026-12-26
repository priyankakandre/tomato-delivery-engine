import {
  craftConflictFault,
  craftForbiddenFault,
  craftMissingResourceFault,
  craftUnauthorizedFault,
  craftValidationFault,
} from '../kernel/domainFaults.js';
import {
  assertFiniteCoordinatePair,
  assertMemberOfEnumeration,
  assertNonBlankText,
  assertPlainObject,
  assertPositiveInteger,
} from '../kernel/jsonValidator.js';
import { mintPrefixedIdentifier } from '../kernel/uniqueTokens.js';
import { hashPassphrase, verifyPassphrase } from '../security/passwordCipher.js';
import { buildOpenApiDocument } from '../docs/openApiSpec.js';
import { renderSwaggerPortalHtml } from '../docs/swaggerPortalHtml.js';
import { renderLiveDashboardHtml } from '../docs/liveDashboardHtml.js';
import {
  extractBearerCredential,
  readParsedJsonBody,
  readRawBodyOctets,
  writeHtmlReply,
  writeJsonReply,
} from './httpEnvelope.js';

const PERMITTED_ROLES = ['customer', 'restaurant', 'rider', 'admin'];

export function registerApiRoutes({
  routeRegistry,
  ledger,
  settings,
  jwtAuthority,
  spatialStore,
  redisAdapter,
  parcelService,
  settlementService,
  offerCoordinator,
  dispatchWorker,
  trackingHub,
  surgeBalancer,
  supportToolbox,
  aiSupportAgent,
  actorProvisioner,
}) {
  const openApiDocument = buildOpenApiDocument();
  const swaggerPortalMarkup = renderSwaggerPortalHtml();
  const liveDashboardMarkup = renderLiveDashboardHtml();

  function authenticateCaller(incomingEnvelope, parsedSearchParams) {
    const bearerCredential = extractBearerCredential(incomingEnvelope, parsedSearchParams);
    return jwtAuthority.verifyAccessCredential(bearerCredential);
  }

  // Health & docs
  routeRegistry.mountRoute('GET', '/health', ({ outboundReply }) => {
    writeJsonReply(outboundReply, 200, {
      service: 'tomato-dispatch-backend',
      healthy: true,
      eval_hooks_enabled: settings.evalHooksEnabled,
      redis_connected: redisAdapter ? redisAdapter.isConnected() : false,
      spatial: spatialStore.gatherSpatialMetrics(),
      queue: dispatchWorker.gatherQueueMetrics(),
      realtime: trackingHub.gatherRealtimeMetrics(),
      at: new Date().toISOString(),
    });
  });

  routeRegistry.mountRoute('GET', '/openapi.json', ({ outboundReply }) => {
    writeJsonReply(outboundReply, 200, openApiDocument);
  });

  routeRegistry.mountRoute('GET', '/docs', ({ outboundReply }) => {
    writeHtmlReply(outboundReply, 200, swaggerPortalMarkup);
  });

  routeRegistry.mountRoute('GET', '/dashboard', ({ outboundReply }) => {
    writeHtmlReply(outboundReply, 200, liveDashboardMarkup);
  });

  routeRegistry.mountRoute('GET', '/', ({ outboundReply }) => {
    writeJsonReply(outboundReply, 200, {
      service: 'Tomato Real-Time Delivery Dispatch API',
      docs: '/docs',
      dashboard: '/dashboard',
      openapi: '/openapi.json',
      health: '/health',
    });
  });

  // Auth endpoints
  routeRegistry.mountRoute('POST', '/api/auth/register', async ({ incomingEnvelope, outboundReply }) => {
    const parsedBody = assertPlainObject(await readParsedJsonBody(incomingEnvelope), 'register payload');
    const normalizedEmail = assertNonBlankText(parsedBody.email, 'email', 160).toLowerCase();
    if (!normalizedEmail.includes('@')) {
      throw craftValidationFault('email must be a valid email address.');
    }
    const plainPassphrase = assertNonBlankText(parsedBody.password, 'password', 128);
    if (plainPassphrase.length < 6) {
      throw craftValidationFault('password must be at least 6 characters long.');
    }
    const chosenRole = assertMemberOfEnumeration(parsedBody.role, PERMITTED_ROLES, 'role');
    const displayTitle =
      typeof parsedBody.name === 'string' && parsedBody.name.trim().length > 0
        ? parsedBody.name.trim().slice(0, 120)
        : normalizedEmail.split('@')[0];

    const existingActor = ledger.connection
      .prepare('SELECT actor_identifier FROM platform_actors WHERE email_address = ?')
      .get(normalizedEmail);
    if (existingActor) {
      throw craftConflictFault('EMAIL_ALREADY_REGISTERED', 'An account with this email already exists.');
    }

    const rolePrefixMap = { customer: 'cst', restaurant: 'rst', rider: 'rdr', admin: 'adm' };
    const mintedActorId = mintPrefixedIdentifier(rolePrefixMap[chosenRole]);
    const passphraseDigest = hashPassphrase(plainPassphrase);
    const createdEpochMs = Date.now();
    const defaultLat = parsedBody.lat !== undefined ? Number(parsedBody.lat) : 19.076;
    const defaultLng = parsedBody.lng !== undefined ? Number(parsedBody.lng) : 72.8777;
    const carryCapacity =
      chosenRole === 'rider' ? assertPositiveInteger(parsedBody.capacity ?? 2, 'capacity', 10) : null;

    ledger.runAtomicTransaction(() => {
      ledger.connection
        .prepare(`
          INSERT INTO platform_actors
            (actor_identifier, actor_role, email_address, password_digest, display_title, default_lat, default_lng, created_epoch_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          mintedActorId,
          chosenRole,
          normalizedEmail,
          passphraseDigest,
          displayTitle,
          Number.isFinite(defaultLat) ? defaultLat : 19.076,
          Number.isFinite(defaultLng) ? defaultLng : 72.8777,
          createdEpochMs
        );

      if (chosenRole === 'rider') {
        ledger.connection
          .prepare(`
            INSERT INTO courier_fleet
              (courier_identifier, carry_capacity, active_load, presence_state, last_lat, last_lng, last_heading_deg, last_speed_kmh, last_beacon_epoch_ms)
            VALUES (?, ?, 0, 'OFFLINE', ?, ?, 0, 24, NULL)
          `)
          .run(mintedActorId, carryCapacity, defaultLat, defaultLng);
      }
    });

    const issuedToken = jwtAuthority.mintAccessCredential({
      actorIdentifier: mintedActorId,
      actorRole: chosenRole,
      displayTitle,
    });

    writeJsonReply(outboundReply, 201, {
      id: mintedActorId,
      role: chosenRole,
      email: normalizedEmail,
      name: displayTitle,
      ...(carryCapacity !== null ? { capacity: carryCapacity } : {}),
      token: issuedToken,
    });
  });

  routeRegistry.mountRoute('POST', '/api/auth/login', async ({ incomingEnvelope, outboundReply }) => {
    const parsedBody = assertPlainObject(await readParsedJsonBody(incomingEnvelope), 'login payload');
    const normalizedEmail = assertNonBlankText(parsedBody.email, 'email', 160).toLowerCase();
    const plainPassphrase = assertNonBlankText(parsedBody.password, 'password', 128);

    const actorRecord = ledger.connection
      .prepare('SELECT * FROM platform_actors WHERE email_address = ?')
      .get(normalizedEmail);
    if (!actorRecord || !verifyPassphrase(plainPassphrase, actorRecord.password_digest)) {
      throw craftUnauthorizedFault('INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }

    const issuedToken = jwtAuthority.mintAccessCredential({
      actorIdentifier: actorRecord.actor_identifier,
      actorRole: actorRecord.actor_role,
      displayTitle: actorRecord.display_title,
    });

    writeJsonReply(outboundReply, 200, {
      id: actorRecord.actor_identifier,
      role: actorRecord.actor_role,
      email: actorRecord.email_address,
      name: actorRecord.display_title,
      token: issuedToken,
    });
  });

  // Eval hook (exact contract)
  routeRegistry.mountRoute('POST', '/api/eval/actors', async ({ incomingEnvelope, outboundReply }) => {
    const parsedBody = await readParsedJsonBody(incomingEnvelope);
    const provisionedActors = actorProvisioner.provisionEvalActors(parsedBody);
    writeJsonReply(outboundReply, 200, provisionedActors);
  });

  // Orders
  routeRegistry.mountRoute('POST', '/api/orders', async ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    const idempotencyHeader = incomingEnvelope.headers['idempotency-key'];
    const parsedBody = await readParsedJsonBody(incomingEnvelope);
    const { parcel, replayed } = parcelService.placeIdempotentParcel({
      rawRequestPayload: parsedBody,
      idempotencyHeader,
      callerPrincipal,
    });

    writeJsonReply(
      outboundReply,
      replayed ? 200 : 201,
      parcel,
      replayed ? { 'Idempotency-Replayed': 'true' } : {}
    );
  });

  routeRegistry.mountRoute('GET', '/api/orders', ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    const statusQueryFilter = parsedSearchParams.get('status');
    const ordersCollection = parcelService.listParcelsForPrincipal(callerPrincipal, statusQueryFilter);
    writeJsonReply(outboundReply, 200, { orders: ordersCollection });
  });

  routeRegistry.mountRoute('GET', '/api/orders/:id', ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    const parcelDetails = parcelService.fetchParcelById({
      parcelIdentifier: routeSegments.id,
      callerPrincipal,
    });
    writeJsonReply(outboundReply, 200, parcelDetails);
  });

  routeRegistry.mountRoute(
    'POST',
    '/api/orders/:id/status',
    async ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      const parsedBody = await readParsedJsonBody(incomingEnvelope);
      const updatedParcel = parcelService.advanceParcelStage({
        parcelIdentifier: routeSegments.id,
        rawRequestPayload: parsedBody,
        callerPrincipal,
      });
      writeJsonReply(outboundReply, 200, updatedParcel);
    }
  );

  // Live SSE tracking
  routeRegistry.mountRoute(
    'GET',
    '/api/orders/:id/track',
    ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      parcelService.fetchParcelById({
        parcelIdentifier: routeSegments.id,
        callerPrincipal,
      });
      trackingHub.attachSseSubscriber(routeSegments.id, incomingEnvelope, outboundReply);
    }
  );

  // Riders & locations
  routeRegistry.mountRoute(
    'GET',
    '/api/riders/nearby',
    ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
      authenticateCaller(incomingEnvelope, parsedSearchParams);
      const validatedCoords = assertFiniteCoordinatePair(
        parsedSearchParams.get('lat'),
        parsedSearchParams.get('lng'),
        'query'
      );
      const radiusQueryRaw = Number.parseFloat(parsedSearchParams.get('radius_km') || '5');
      const clampedRadiusKm = Number.isFinite(radiusQueryRaw)
        ? Math.max(0.2, Math.min(30, radiusQueryRaw))
        : 5;

      const nearbyCouriers = spatialStore.locateNearbyOnlineCouriers({
        centerLat: validatedCoords.lat,
        centerLng: validatedCoords.lng,
        radiusKm: clampedRadiusKm,
        ceilingCount: 100,
      });

      writeJsonReply(outboundReply, 200, {
        center: validatedCoords,
        radius_km: clampedRadiusKm,
        riders: nearbyCouriers.map((courierMatch) => ({
          id: courierMatch.courierIdentifier,
          lat: courierMatch.lat,
          lng: courierMatch.lng,
          distance_km: courierMatch.distanceKm,
          heading_deg: courierMatch.headingDeg,
          speed_kmh: courierMatch.speedKmh,
          updated_at: new Date(courierMatch.beaconEpochMs).toISOString(),
        })),
      });
    }
  );

  routeRegistry.mountRoute(
    'GET',
    '/api/riders/:id',
    ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      if (
        callerPrincipal.actorRole !== 'admin' &&
        !(callerPrincipal.actorRole === 'rider' && callerPrincipal.actorIdentifier === routeSegments.id)
      ) {
        throw craftForbiddenFault('You can only inspect your own rider status.');
      }
      const fleetRow = ledger.connection
        .prepare('SELECT * FROM courier_fleet WHERE courier_identifier = ?')
        .get(routeSegments.id);
      if (!fleetRow) {
        throw craftMissingResourceFault('RIDER_NOT_FOUND', `Rider ${routeSegments.id} was not found.`);
      }
      const liveBeacon = spatialStore.fetchCourierBeacon(routeSegments.id);
      writeJsonReply(outboundReply, 200, {
        id: fleetRow.courier_identifier,
        capacity: fleetRow.carry_capacity,
        active_load: fleetRow.active_load,
        online: liveBeacon ? liveBeacon.online : false,
        location: liveBeacon
          ? {
              lat: liveBeacon.lat,
              lng: liveBeacon.lng,
              heading_deg: liveBeacon.headingDeg,
              speed_kmh: liveBeacon.speedKmh,
              heartbeat_age_seconds: liveBeacon.heartbeatAgeSeconds,
            }
          : null,
      });
    }
  );

  routeRegistry.mountRoute(
    'POST',
    '/api/riders/:id/location',
    async ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      if (
        callerPrincipal.actorRole !== 'admin' &&
        !(callerPrincipal.actorRole === 'rider' && callerPrincipal.actorIdentifier === routeSegments.id)
      ) {
        throw craftForbiddenFault('Riders can only publish locations for their own ID.');
      }

      const fleetRecord = ledger.connection
        .prepare('SELECT courier_identifier FROM courier_fleet WHERE courier_identifier = ?')
        .get(routeSegments.id);
      if (!fleetRecord) {
        throw craftMissingResourceFault('RIDER_NOT_FOUND', `Rider ${routeSegments.id} was not found.`);
      }

      const parsedBody = assertPlainObject(await readParsedJsonBody(incomingEnvelope), 'location payload');
      const verifiedCoords = assertFiniteCoordinatePair(parsedBody.lat, parsedBody.lng, 'location');
      const headingDeg =
        parsedBody.heading !== undefined && Number.isFinite(Number(parsedBody.heading))
          ? ((Number(parsedBody.heading) % 360) + 360) % 360
          : 0;
      const speedKmh =
        parsedBody.speed_kmh !== undefined && Number.isFinite(Number(parsedBody.speed_kmh))
          ? Math.max(0, Math.min(120, Number(parsedBody.speed_kmh)))
          : settings.defaultCourierSpeedKmh;

      const beaconEpochMs = Date.now();
      const storedBeacon = spatialStore.recordCourierPing({
        courierIdentifier: routeSegments.id,
        lat: verifiedCoords.lat,
        lng: verifiedCoords.lng,
        headingDeg,
        speedKmh,
        beaconEpochMs,
      });

      if (redisAdapter) {
        redisAdapter.mirrorPingToRedis({
          courierIdentifier: routeSegments.id,
          lat: verifiedCoords.lat,
          lng: verifiedCoords.lng,
          beaconEpochMs,
        });
      }

      const updatedOrders = trackingHub.broadcastCourierTelemetry(routeSegments.id, storedBeacon);
      dispatchWorker.nudgeWorker();

      writeJsonReply(outboundReply, 200, {
        rider_id: routeSegments.id,
        online: true,
        lat: storedBeacon.lat,
        lng: storedBeacon.lng,
        geohash_cell: storedBeacon.cellKey,
        updated_orders: updatedOrders,
        recorded_at: new Date(beaconEpochMs).toISOString(),
      });
    }
  );

  // Rider offers (exact contract)
  routeRegistry.mountRoute(
    'GET',
    '/api/riders/:id/offers',
    ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      const pendingOffersPayload = offerCoordinator.listPendingOffersForCourier(
        routeSegments.id,
        callerPrincipal
      );
      writeJsonReply(outboundReply, 200, pendingOffersPayload);
    }
  );

  routeRegistry.mountRoute(
    'POST',
    '/api/riders/:id/offers/:offerId/accept',
    ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      const acceptancePayload = offerCoordinator.acceptDispatchOffer({
        courierIdentifier: routeSegments.id,
        offerIdentifier: routeSegments.offerId,
        callerPrincipal,
      });
      writeJsonReply(outboundReply, 200, acceptancePayload);
    }
  );

  routeRegistry.mountRoute(
    'POST',
    '/api/riders/:id/offers/:offerId/reject',
    ({ incomingEnvelope, outboundReply, routeSegments, parsedSearchParams }) => {
      const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
      const rejectionPayload = offerCoordinator.rejectDispatchOffer({
        courierIdentifier: routeSegments.id,
        offerIdentifier: routeSegments.offerId,
        callerPrincipal,
      });
      writeJsonReply(outboundReply, 200, rejectionPayload);
    }
  );

  // Signed payment webhook (exact contract)
  routeRegistry.mountRoute('POST', '/api/payments/webhook', async ({ incomingEnvelope, outboundReply }) => {
    const rawBodyOctets = await readRawBodyOctets(incomingEnvelope);
    const signatureHeaderLine = incomingEnvelope.headers['x-signature'];
    const settlementOutcome = settlementService.ingestSignedWebhook({
      rawBodyOctets,
      signatureHeaderLine,
    });
    writeJsonReply(outboundReply, 200, settlementOutcome);
  });

  // Grounded AI Support (M7)
  routeRegistry.mountRoute('POST', '/api/support/ask', async ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    const parsedBody = await readParsedJsonBody(incomingEnvelope);
    const supportReply = await aiSupportAgent.answerOrderSupportQuery({
      rawRequestPayload: parsedBody,
      callerPrincipal,
    });
    writeJsonReply(outboundReply, 200, supportReply);
  });

  // Ops diagnostics & metrics (Bonus visibility)
  routeRegistry.mountRoute('GET', '/api/ops/delays', ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    if (callerPrincipal.actorRole !== 'admin' && callerPrincipal.actorRole !== 'restaurant') {
      throw craftForbiddenFault('Ops delay classifications are restricted to admin or restaurant roles.');
    }
    writeJsonReply(outboundReply, 200, supportToolbox.summarizeFleetDelays());
  });

  routeRegistry.mountRoute('GET', '/api/ops/metrics', ({ incomingEnvelope, outboundReply, parsedSearchParams }) => {
    const callerPrincipal = authenticateCaller(incomingEnvelope, parsedSearchParams);
    if (callerPrincipal.actorRole !== 'admin') {
      throw craftForbiddenFault('Ops metrics are restricted to admin role.');
    }

    const doubleAssignmentCheck = ledger.connection
      .prepare(`
        SELECT COUNT(*) AS duplicate_count
        FROM (
          SELECT parcel_identifier, COUNT(DISTINCT courier_identifier) AS courier_count
          FROM parcel_assignment_locks
          GROUP BY parcel_identifier
          HAVING courier_count > 1
        )
      `)
      .get();

    const capacityBreachCheck = ledger.connection
      .prepare('SELECT COUNT(*) AS breach_count FROM courier_fleet WHERE active_load > carry_capacity')
      .get();

    const orderStageCounts = ledger.connection
      .prepare('SELECT lifecycle_stage, COUNT(*) AS tally FROM parcel_orders GROUP BY lifecycle_stage')
      .all();

    const oldestWaitingRow = ledger.connection
      .prepare(`
        SELECT MIN(ready_epoch_ms) AS oldest_ready_ms
        FROM parcel_orders
        WHERE lifecycle_stage = 'READY' AND assigned_courier_identifier IS NULL AND ready_epoch_ms IS NOT NULL
      `)
      .get();
    const oldestWaitingReadySeconds = oldestWaitingRow?.oldest_ready_ms
      ? Math.max(0, Math.round((Date.now() - oldestWaitingRow.oldest_ready_ms) / 100) / 10)
      : 0;

    const latParam = Number.parseFloat(parsedSearchParams.get('lat') || '19.076');
    const lngParam = Number.parseFloat(parsedSearchParams.get('lng') || '72.8777');
    const surgeOverview = surgeBalancer.computeZoneSurge(
      Number.isFinite(latParam) ? latParam : 19.076,
      Number.isFinite(lngParam) ? lngParam : 72.8777
    );

    writeJsonReply(outboundReply, 200, {
      orders_by_status: Object.fromEntries(
        orderStageCounts.map((stageRow) => [stageRow.lifecycle_stage, stageRow.tally])
      ),
      invariants: {
        double_assignments: doubleAssignmentCheck.duplicate_count,
        capacity_breaches: capacityBreachCheck.breach_count,
      },
      dispatch_fairness: {
        oldest_waiting_ready_seconds: oldestWaitingReadySeconds,
      },
      surge: surgeOverview,
      spatial: spatialStore.gatherSpatialMetrics(),
      queue: dispatchWorker.gatherQueueMetrics(),
      realtime: trackingHub.gatherRealtimeMetrics(),
    });
  });
}
