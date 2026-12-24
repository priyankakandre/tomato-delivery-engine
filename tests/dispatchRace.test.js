import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildTomatoDispatchApp } from '../src/server.js';
import { computeWebhookSignatureHeader } from '../src/security/webhookVerifier.js';

const WEBHOOK_TEST_SECRET = 'whsec_aiopen_r2_test';

let raceHarness;
let raceBaseUrl;

async function callRaceEndpoint(routePath, { httpMethod = 'GET', bearerToken = '', requestBody = null, extraHeaders = {} } = {}) {
  const headerBag = { ...extraHeaders };
  if (bearerToken) headerBag.Authorization = `Bearer ${bearerToken}`;
  let serializedBody;
  if (requestBody !== null) {
    serializedBody = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
    headerBag['Content-Type'] = 'application/json';
  }
  const fetchReply = await fetch(`${raceBaseUrl}${routePath}`, {
    method: httpMethod,
    headers: headerBag,
    body: serializedBody,
  });
  const payload = await fetchReply.json();
  return { statusCode: fetchReply.status, payload };
}

async function seedPaidReadyOrder({ kitchen, diner, labelSuffix, pickupCoords, dropoffCoords }) {
  const created = await callRaceEndpoint('/api/orders', {
    httpMethod: 'POST',
    bearerToken: diner.token,
    extraHeaders: { 'Idempotency-Key': `idem-race-${labelSuffix}` },
    requestBody: {
      restaurant_id: kitchen.id,
      items: [{ name: 'Butter Chicken Combo', price: 299, quantity: 1 }],
      pickup_location: pickupCoords,
      dropoff_location: dropoffCoords,
    },
  });
  assert.equal(created.statusCode, 201);

  const rawWebhookBody = JSON.stringify({
    id: `evt_race_${labelSuffix}`,
    type: 'payment.succeeded',
    data: { order_id: created.payload.id, amount: 299 },
  });
  const webhookSig = computeWebhookSignatureHeader(
    WEBHOOK_TEST_SECRET,
    rawWebhookBody,
    Math.floor(Date.now() / 1000)
  );
  const webhookReply = await callRaceEndpoint('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: rawWebhookBody,
    extraHeaders: { 'X-Signature': webhookSig },
  });
  assert.equal(webhookReply.statusCode, 200);

  await callRaceEndpoint(`/api/orders/${created.payload.id}/status`, {
    httpMethod: 'POST',
    bearerToken: kitchen.token,
    requestBody: { status: 'ACCEPTED' },
  });
  await callRaceEndpoint(`/api/orders/${created.payload.id}/status`, {
    httpMethod: 'POST',
    bearerToken: kitchen.token,
    requestBody: { status: 'READY' },
  });

  return created.payload.id;
}

before(async () => {
  raceHarness = buildTomatoDispatchApp({
    listenPort: 0,
    sqliteLedgerPath: ':memory:',
    evalHooksEnabled: true,
    paymentWebhookSecret: WEBHOOK_TEST_SECRET,
    offerLifetimeSeconds: 1,
    riderStalenessSeconds: 60,
    dispatchSweepIntervalMs: 80,
    dispatchRetryBackoffMs: 100,
    batchingEnabled: true,
    rateLimitEnabled: false,
    requestLogsEnabled: false,
  });
  const boundAddress = await raceHarness.startListening();
  raceBaseUrl = boundAddress.baseUrl;
});

after(async () => {
  await raceHarness.stopGracefully();
});

test('Parallel accept race on same order grants exactly one winner (zero double assignment)', async () => {
  const provisioned = await callRaceEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 5,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.05, lng: 72.83 },
      rider_capacity: 1,
    },
  });

  const kitchen = provisioned.payload.restaurants[0];
  const diner = provisioned.payload.customers[0];
  const competingRiders = provisioned.payload.riders;

  const parcelId = await seedPaidReadyOrder({
    kitchen,
    diner,
    labelSuffix: 'double-assign-guard',
    pickupCoords: { lat: 19.05, lng: 72.83 },
    dropoffCoords: { lat: 19.07, lng: 72.85 },
  });

  // Deliberately create competing pending offers for all 5 riders to stress-test simultaneous accept race!
  const competingOffers = competingRiders.map((riderActor, slotOffset) => {
    const mintedOffer = raceHarness.ledger.connection.prepare(`
      INSERT INTO dispatch_offers
        (offer_identifier, parcel_identifier, courier_identifier, offer_stage, pickup_distance_km, search_radius_km, offered_epoch_ms, expires_epoch_ms)
      VALUES (?, ?, ?, 'PENDING', ?, 5, ?, ?)
    `);
    const fakeOfferId = `ofr_race_${slotOffset}_${Date.now()}`;
    const currentMs = Date.now();
    mintedOffer.run(fakeOfferId, parcelId, riderActor.id, 0.2 + slotOffset * 0.1, currentMs, currentMs + 10000);
    return { riderActor, fakeOfferId };
  });

  const simultaneousReplies = await Promise.all(
    competingOffers.map(({ riderActor, fakeOfferId }) =>
      callRaceEndpoint(`/api/riders/${riderActor.id}/offers/${fakeOfferId}/accept`, {
        httpMethod: 'POST',
        bearerToken: riderActor.token,
      })
    )
  );

  const winners = simultaneousReplies.filter((entry) => entry.statusCode === 200);
  const losers = simultaneousReplies.filter((entry) => entry.statusCode === 409);

  assert.equal(winners.length, 1, `Expected exactly 1 winning rider, got ${winners.length}`);
  assert.equal(losers.length, competingRiders.length - 1);

  const lockCountRow = raceHarness.ledger.connection
    .prepare('SELECT COUNT(*) AS tally FROM parcel_assignment_locks WHERE parcel_identifier = ?')
    .get(parcelId);
  assert.equal(lockCountRow.tally, 1);
});

test('Late accept after offer timeout is rejected and worker moves order to next nearest rider', async () => {
  const provisioned = await callRaceEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.22, lng: 72.97 },
      rider_capacity: 1,
    },
  });

  const kitchen = provisioned.payload.restaurants[0];
  const diner = provisioned.payload.customers[0];
  const [closerRider, backupRider] = provisioned.payload.riders;

  // Position closerRider directly at kitchen and backupRider 300m away
  await callRaceEndpoint(`/api/riders/${closerRider.id}/location`, {
    httpMethod: 'POST',
    bearerToken: closerRider.token,
    requestBody: { lat: 19.2201, lng: 72.9701 },
  });
  await callRaceEndpoint(`/api/riders/${backupRider.id}/location`, {
    httpMethod: 'POST',
    bearerToken: backupRider.token,
    requestBody: { lat: 19.223, lng: 72.972 },
  });

  const parcelId = await seedPaidReadyOrder({
    kitchen,
    diner,
    labelSuffix: 'timeout-failover',
    pickupCoords: { lat: 19.22, lng: 72.97 },
    dropoffCoords: { lat: 19.235, lng: 72.985 },
  });

  // Wait for closerRider to receive the first offer
  let firstOffer = null;
  for (let probeIndex = 0; probeIndex < 25; probeIndex += 1) {
    const offersReply = await callRaceEndpoint(`/api/riders/${closerRider.id}/offers`, {
      bearerToken: closerRider.token,
    });
    firstOffer = offersReply.payload.offers.find((offerCandidate) => offerCandidate.order_id === parcelId);
    if (firstOffer) break;
    await new Promise((resolvePause) => setTimeout(resolvePause, 40));
  }
  assert.ok(firstOffer, 'Expected closer rider to receive initial offer');

  // Wait past the 1s offer timeout so offer expires and rotates to backupRider
  await new Promise((resolvePause) => setTimeout(resolvePause, 1300));

  const lateAcceptReply = await callRaceEndpoint(
    `/api/riders/${closerRider.id}/offers/${firstOffer.offer_id}/accept`,
    { httpMethod: 'POST', bearerToken: closerRider.token }
  );
  assert.equal(lateAcceptReply.statusCode, 409);
  assert.equal(lateAcceptReply.payload.error.code, 'OFFER_EXPIRED');

  // Verify backupRider gets the re-dispatched offer
  let failoverOffer = null;
  for (let probeIndex = 0; probeIndex < 30; probeIndex += 1) {
    const backupOffersReply = await callRaceEndpoint(`/api/riders/${backupRider.id}/offers`, {
      bearerToken: backupRider.token,
    });
    failoverOffer = backupOffersReply.payload.offers.find((offerCandidate) => offerCandidate.order_id === parcelId);
    if (failoverOffer) break;
    await new Promise((resolvePause) => setTimeout(resolvePause, 50));
  }
  assert.ok(failoverOffer, 'Expected backup rider to receive re-dispatched offer after timeout');

  const backupAccept = await callRaceEndpoint(
    `/api/riders/${backupRider.id}/offers/${failoverOffer.offer_id}/accept`,
    { httpMethod: 'POST', bearerToken: backupRider.token }
  );
  assert.equal(backupAccept.statusCode, 200);
});

test('Rider capacity ceiling strictly enforced and compatible 2nd order batches cleanly on same route', async () => {
  const provisioned = await callRaceEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.4, lng: 72.8 },
      rider_capacity: 2,
    },
  });

  const kitchen = provisioned.payload.restaurants[0];
  const diner = provisioned.payload.customers[0];
  const singleCourier = provisioned.payload.riders[0];

  await callRaceEndpoint(`/api/riders/${singleCourier.id}/location`, {
    httpMethod: 'POST',
    bearerToken: singleCourier.token,
    requestBody: { lat: 19.4002, lng: 72.8002 },
  });

  const firstOrderId = await seedPaidReadyOrder({
    kitchen,
    diner,
    labelSuffix: 'batch-1',
    pickupCoords: { lat: 19.4, lng: 72.8 },
    dropoffCoords: { lat: 19.412, lng: 72.812 },
  });
  const secondOrderId = await seedPaidReadyOrder({
    kitchen,
    diner,
    labelSuffix: 'batch-2',
    pickupCoords: { lat: 19.401, lng: 72.801 },
    dropoffCoords: { lat: 19.414, lng: 72.813 },
  });
  const thirdOrderId = await seedPaidReadyOrder({
    kitchen,
    diner,
    labelSuffix: 'batch-3-overflow',
    pickupCoords: { lat: 19.4, lng: 72.8 },
    dropoffCoords: { lat: 19.415, lng: 72.815 },
  });

  // Accept order 1
  let acceptedCount = 0;
  let batchedObserved = false;
  for (let roundCursor = 0; roundCursor < 30 && acceptedCount < 2; roundCursor += 1) {
    raceHarness.dispatchWorker.runMaintenanceSweep();
    const offersReply = await callRaceEndpoint(`/api/riders/${singleCourier.id}/offers`, {
      bearerToken: singleCourier.token,
    });
    for (const activeOffer of offersReply.payload.offers) {
      if (activeOffer.order_id === firstOrderId || activeOffer.order_id === secondOrderId) {
        const acceptReply = await callRaceEndpoint(
          `/api/riders/${singleCourier.id}/offers/${activeOffer.offer_id}/accept`,
          { httpMethod: 'POST', bearerToken: singleCourier.token }
        );
        if (acceptReply.statusCode === 200) {
          acceptedCount += 1;
          if (acceptReply.payload.batch_id) {
            batchedObserved = true;
          }
        }
      }
    }
    if (acceptedCount < 2) {
      await new Promise((resolvePause) => setTimeout(resolvePause, 40));
    }
  }

  assert.equal(acceptedCount, 2, 'Rider with capacity 2 should accept both compatible orders');
  assert.equal(batchedObserved, true, 'Second order along same route should attach a batch_id');

  // Verify third order CANNOT exceed rider capacity of 2
  const currentMs = Date.now();
  const overflowOfferId = `ofr_overflow_${currentMs}`;
  raceHarness.ledger.connection
    .prepare(`
      INSERT INTO dispatch_offers
        (offer_identifier, parcel_identifier, courier_identifier, offer_stage, pickup_distance_km, search_radius_km, offered_epoch_ms, expires_epoch_ms)
      VALUES (?, ?, ?, 'PENDING', 0.1, 5, ?, ?)
    `)
    .run(overflowOfferId, thirdOrderId, singleCourier.id, currentMs, currentMs + 10000);

  const overflowAccept = await callRaceEndpoint(
    `/api/riders/${singleCourier.id}/offers/${overflowOfferId}/accept`,
    { httpMethod: 'POST', bearerToken: singleCourier.token }
  );
  assert.equal(overflowAccept.statusCode, 409);
  assert.equal(overflowAccept.payload.error.code, 'RIDER_CAPACITY_FULL');

  const riderSummary = await callRaceEndpoint(`/api/riders/${singleCourier.id}`, {
    bearerToken: singleCourier.token,
  });
  assert.equal(riderSummary.payload.active_load, 2);
});
