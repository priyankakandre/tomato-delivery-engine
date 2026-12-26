import { buildTomatoDispatchApp } from '../src/server.js';
import { computeWebhookSignatureHeader } from '../src/security/webhookVerifier.js';

function readCliNumericArg(flagName, fallbackValue) {
  const flagPosition = process.argv.indexOf(flagName);
  if (flagPosition === -1 || flagPosition + 1 >= process.argv.length) {
    return fallbackValue;
  }
  const parsedValue = Number.parseInt(process.argv[flagPosition + 1], 10);
  return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : fallbackValue;
}

function readCliStringArg(flagName, fallbackValue) {
  const flagPosition = process.argv.indexOf(flagName);
  if (flagPosition === -1 || flagPosition + 1 >= process.argv.length) {
    return fallbackValue;
  }
  return process.argv[flagPosition + 1];
}

async function runLoadSimulation() {
  const totalOrdersTarget = readCliNumericArg('--orders', 200);
  const totalRidersTarget = readCliNumericArg('--riders', 100);
  const externalBaseUrl = readCliStringArg('--url', '');
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

  let embeddedApp = null;
  let targetOrigin = externalBaseUrl;

  if (!targetOrigin) {
    embeddedApp = buildTomatoDispatchApp({
      listenPort: 0,
      sqliteLedgerPath: ':memory:',
      evalHooksEnabled: true,
      paymentWebhookSecret: webhookSecret,
      dispatchSweepIntervalMs: 120,
      dispatchRetryBackoffMs: 250,
      rateLimitEnabled: false,
      requestLogsEnabled: false,
    });
    const boundInfo = await embeddedApp.startListening();
    targetOrigin = boundInfo.baseUrl;
  }

  console.log(
    `Starting Tomato simulation: ${totalOrdersTarget} orders, ${totalRidersTarget} moving riders against ${targetOrigin}`
  );
  const simulationStartMs = Date.now();

  async function requestApi(routePath, { httpMethod = 'GET', bearerToken = '', requestBody = null, extraHeaders = {} } = {}) {
    const headerBag = { ...extraHeaders };
    if (bearerToken) headerBag.Authorization = `Bearer ${bearerToken}`;
    let serializedPayload;
    if (requestBody !== null) {
      serializedPayload = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
      headerBag['Content-Type'] = 'application/json';
    }
    const fetchReply = await fetch(`${targetOrigin}${routePath}`, {
      method: httpMethod,
      headers: headerBag,
      body: serializedPayload,
    });
    return { statusCode: fetchReply.status, payload: await fetchReply.json() };
  }

  const mintedActors = await requestApi('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: totalRidersTarget,
      restaurants: 12,
      customers: 30,
      near: { lat: 19.076, lng: 72.8777 },
      rider_capacity: 2,
    },
  });

  if (mintedActors.statusCode !== 200) {
    throw new Error(`Failed to provision eval actors: ${JSON.stringify(mintedActors.payload)}`);
  }

  const riderPool = mintedActors.payload.riders.map((riderEntry, slotOffset) => ({
    ...riderEntry,
    lat: 19.076 + Math.sin(slotOffset * 0.41) * 0.018,
    lng: 72.8777 + Math.cos(slotOffset * 0.41) * 0.018,
    activeOrderIds: new Set(),
  }));
  const kitchenPool = mintedActors.payload.restaurants;
  const dinerPool = mintedActors.payload.customers;

  const assignedOwners = new Map();
  let completedDeliveries = 0;
  let raceConflictsCaught = 0;
  let doubleAssignmentsDetected = 0;
  let capacityBreachesDetected = 0;
  let simulationRunning = true;

  // Background moving riders + offer responder
  const riderLoopsPromise = (async () => {
    while (simulationRunning) {
      await Promise.all(
        riderPool.map(async (courierActor) => {
          courierActor.lat += (Math.random() - 0.5) * 0.0012;
          courierActor.lng += (Math.random() - 0.5) * 0.0012;

          await requestApi(`/api/riders/${courierActor.id}/location`, {
            httpMethod: 'POST',
            bearerToken: courierActor.token,
            requestBody: { lat: courierActor.lat, lng: courierActor.lng, speed_kmh: 26 },
          });

          const offersReply = await requestApi(`/api/riders/${courierActor.id}/offers`, {
            bearerToken: courierActor.token,
          });
          if (offersReply.statusCode === 200) {
            for (const pendingOffer of offersReply.payload.offers || []) {
              const acceptReply = await requestApi(
                `/api/riders/${courierActor.id}/offers/${pendingOffer.offer_id}/accept`,
                { httpMethod: 'POST', bearerToken: courierActor.token }
              );
              if (acceptReply.statusCode === 200) {
                const previousOwner = assignedOwners.get(pendingOffer.order_id);
                if (previousOwner && previousOwner !== courierActor.id) {
                  doubleAssignmentsDetected += 1;
                }
                assignedOwners.set(pendingOffer.order_id, courierActor.id);
                courierActor.activeOrderIds.add(pendingOffer.order_id);
                if (courierActor.activeOrderIds.size > courierActor.capacity) {
                  capacityBreachesDetected += 1;
                }

                // Quickly complete pickup + delivery so capacity cycles across 200+ orders
                await requestApi(`/api/orders/${pendingOffer.order_id}/status`, {
                  httpMethod: 'POST',
                  bearerToken: courierActor.token,
                  requestBody: { status: 'PICKED_UP' },
                });
                await requestApi(`/api/orders/${pendingOffer.order_id}/status`, {
                  httpMethod: 'POST',
                  bearerToken: courierActor.token,
                  requestBody: { status: 'DELIVERED' },
                });
                courierActor.activeOrderIds.delete(pendingOffer.order_id);
                completedDeliveries += 1;
              } else if (acceptReply.statusCode === 409) {
                raceConflictsCaught += 1;
              }
            }
          }
        })
      );
      await new Promise((resolvePause) => setTimeout(resolvePause, 80));
    }
  })();

  // Dispatch orders in concurrent waves
  const waveSize = 20;
  for (let waveStart = 0; waveStart < totalOrdersTarget; waveStart += waveSize) {
    const waveTasks = [];
    for (let waveOffset = 0; waveOffset < waveSize && waveStart + waveOffset < totalOrdersTarget; waveOffset += 1) {
      const sequenceOrdinal = waveStart + waveOffset;
      waveTasks.push(
        (async () => {
          const kitchenActor = kitchenPool[sequenceOrdinal % kitchenPool.length];
          const dinerActor = dinerPool[sequenceOrdinal % dinerPool.length];
          const orderPrice = 150 + (sequenceOrdinal % 9) * 35;

          const createdOrder = await requestApi('/api/orders', {
            httpMethod: 'POST',
            bearerToken: dinerActor.token,
            extraHeaders: { 'Idempotency-Key': `sim-${simulationStartMs}-${sequenceOrdinal}` },
            requestBody: {
              restaurant_id: kitchenActor.id,
              items: [{ name: `Dish #${sequenceOrdinal}`, price: orderPrice, quantity: 1 }],
              pickup_location: {
                lat: 19.076 + ((sequenceOrdinal % 7) - 3) * 0.003,
                lng: 72.8777 + ((sequenceOrdinal % 5) - 2) * 0.003,
              },
              dropoff_location: {
                lat: 19.086 + ((sequenceOrdinal % 6) - 3) * 0.004,
                lng: 72.888 + ((sequenceOrdinal % 4) - 2) * 0.004,
              },
            },
          });

          const rawWebhookText = JSON.stringify({
            id: `evt_sim_${simulationStartMs}_${sequenceOrdinal}`,
            type: 'payment.succeeded',
            data: { order_id: createdOrder.payload.id, amount: createdOrder.payload.total },
          });
          const signatureHeader = computeWebhookSignatureHeader(
            webhookSecret,
            rawWebhookText,
            Math.floor(Date.now() / 1000)
          );
          await requestApi('/api/payments/webhook', {
            httpMethod: 'POST',
            requestBody: rawWebhookText,
            extraHeaders: { 'X-Signature': signatureHeader },
          });
          await requestApi(`/api/orders/${createdOrder.payload.id}/status`, {
            httpMethod: 'POST',
            bearerToken: kitchenActor.token,
            requestBody: { status: 'ACCEPTED' },
          });
          await requestApi(`/api/orders/${createdOrder.payload.id}/status`, {
            httpMethod: 'POST',
            bearerToken: kitchenActor.token,
            requestBody: { status: 'READY' },
          });
        })()
      );
    }
    await Promise.all(waveTasks);
  }

  // Wait for all orders to finish assignment & delivery
  const drainDeadlineMs = Date.now() + 30000;
  while (completedDeliveries < totalOrdersTarget && Date.now() < drainDeadlineMs) {
    await new Promise((resolvePause) => setTimeout(resolvePause, 120));
  }

  simulationRunning = false;
  await riderLoopsPromise;

  const elapsedSeconds = Math.round(((Date.now() - simulationStartMs) / 1000) * 100) / 100;

  let dbDoubleAssignments = doubleAssignmentsDetected;
  let dbCapacityBreaches = capacityBreachesDetected;
  if (embeddedApp) {
    dbDoubleAssignments = embeddedApp.ledger.connection
      .prepare(`
        SELECT COUNT(*) AS dup_count FROM (
          SELECT parcel_identifier, COUNT(DISTINCT courier_identifier) AS c_cnt
          FROM parcel_assignment_locks GROUP BY parcel_identifier HAVING c_cnt > 1
        )
      `)
      .get().dup_count;
    dbCapacityBreaches = embeddedApp.ledger.connection
      .prepare('SELECT COUNT(*) AS breach_count FROM courier_fleet WHERE active_load > carry_capacity')
      .get().breach_count;
  }

  console.log(
    JSON.stringify(
      {
        orders_created: totalOrdersTarget,
        orders_delivered: completedDeliveries,
        riders_active: totalRidersTarget,
        elapsed_seconds: elapsedSeconds,
        race_conflicts_safely_rejected: raceConflictsCaught,
        double_assignments: dbDoubleAssignments,
        capacity_breaches: dbCapacityBreaches,
      },
      null,
      2
    )
  );

  if (embeddedApp) {
    await embeddedApp.stopGracefully();
  }

  if (dbDoubleAssignments > 0 || dbCapacityBreaches > 0 || completedDeliveries < totalOrdersTarget) {
    process.exitCode = 1;
  }
}

runLoadSimulation().catch((simulationFailure) => {
  console.error(simulationFailure);
  process.exit(1);
});
