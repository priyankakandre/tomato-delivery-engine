import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildTomatoDispatchApp } from '../src/server.js';
import { computeWebhookSignatureHeader } from '../src/security/webhookVerifier.js';

const WEBHOOK_TEST_SECRET = 'whsec_aiopen_r2_test';

let runningHarness;
let serviceOrigin;

async function callJsonEndpoint(routePath, { httpMethod = 'GET', bearerToken = '', requestBody = null, extraHeaders = {} } = {}) {
  const headerBag = { ...extraHeaders };
  if (bearerToken) {
    headerBag.Authorization = `Bearer ${bearerToken}`;
  }
  let serializedBody;
  if (requestBody !== null) {
    serializedBody = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
    headerBag['Content-Type'] = headerBag['Content-Type'] || 'application/json';
  }
  const fetchOutcome = await fetch(`${serviceOrigin}${routePath}`, {
    method: httpMethod,
    headers: headerBag,
    body: serializedBody,
  });
  const responseText = await fetchOutcome.text();
  let parsedPayload = null;
  try {
    parsedPayload = JSON.parse(responseText);
  } catch {
    parsedPayload = responseText;
  }
  return { statusCode: fetchOutcome.status, payload: parsedPayload, headers: fetchOutcome.headers };
}

before(async () => {
  runningHarness = buildTomatoDispatchApp({
    listenPort: 0,
    sqliteLedgerPath: ':memory:',
    evalHooksEnabled: true,
    paymentWebhookSecret: WEBHOOK_TEST_SECRET,
    offerLifetimeSeconds: 2,
    riderStalenessSeconds: 3,
    dispatchSweepIntervalMs: 120,
    dispatchRetryBackoffMs: 150,
    rateLimitEnabled: true,
    rateLimitGeneralPerMin: 2000,
    rateLimitPingPerMin: 2000,
    requestLogsEnabled: false,
  });
  const boundInfo = await runningHarness.startListening();
  serviceOrigin = boundInfo.baseUrl;
});

after(async () => {
  await runningHarness.stopGracefully();
});

test('OpenAPI spec and interactive Swagger docs respond cleanly', async () => {
  const specOutcome = await callJsonEndpoint('/openapi.json');
  assert.equal(specOutcome.statusCode, 200);
  assert.equal(specOutcome.payload.openapi, '3.1.0');
  assert.ok(specOutcome.payload.paths['/api/orders']);
  assert.ok(specOutcome.payload.paths['/api/eval/actors']);
  assert.ok(specOutcome.payload.paths['/api/payments/webhook']);

  const docsOutcome = await callJsonEndpoint('/docs');
  assert.equal(docsOutcome.statusCode, 200);
  assert.match(String(docsOutcome.payload), /Tomato Dispatch API Docs/);
});

test('Auth register/login, eval actor hook, validation, and consistent error envelope', async () => {
  const missingAuthOutcome = await callJsonEndpoint('/api/orders');
  assert.equal(missingAuthOutcome.statusCode, 401);
  assert.equal(missingAuthOutcome.payload.error.code, 'MISSING_TOKEN');
  assert.ok(missingAuthOutcome.payload.error.request_id);

  const registerOutcome = await callJsonEndpoint('/api/auth/register', {
    httpMethod: 'POST',
    requestBody: { email: 'diner.alpha@tomato.test', password: 'strongPassword123', role: 'customer', name: 'Diner Alpha' },
  });
  assert.equal(registerOutcome.statusCode, 201);
  assert.ok(registerOutcome.payload.token);

  const loginOutcome = await callJsonEndpoint('/api/auth/login', {
    httpMethod: 'POST',
    requestBody: { email: 'diner.alpha@tomato.test', password: 'strongPassword123' },
  });
  assert.equal(loginOutcome.statusCode, 200);
  assert.equal(loginOutcome.payload.id, registerOutcome.payload.id);

  const evalActorsOutcome = await callJsonEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.076, lng: 72.8777 },
      rider_capacity: 2,
    },
  });
  assert.equal(evalActorsOutcome.statusCode, 200);
  assert.equal(evalActorsOutcome.payload.riders.length, 2);
  assert.equal(evalActorsOutcome.payload.riders[0].capacity, 2);
  assert.equal(evalActorsOutcome.payload.restaurants.length, 1);
  assert.equal(evalActorsOutcome.payload.customers.length, 1);
});

test('Idempotent orders, strict state machine, payment webhook verification, live SSE tracking, and grounded AI support', async () => {
  const actorsOutcome = await callJsonEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 19.12, lng: 72.85 },
      rider_capacity: 2,
    },
  });
  const chosenRider = actorsOutcome.payload.riders[0];
  const chosenKitchen = actorsOutcome.payload.restaurants[0];
  const chosenDiner = actorsOutcome.payload.customers[0];

  const orderDraft = {
    restaurant_id: chosenKitchen.id,
    items: [{ name: 'Margherita Pizza', price: 320, quantity: 1 }],
    pickup_location: { lat: 19.12, lng: 72.85 },
    dropoff_location: { lat: 19.135, lng: 72.865 },
  };

  // Missing Idempotency-Key rejected
  const missingKeyOutcome = await callJsonEndpoint('/api/orders', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: orderDraft,
  });
  assert.equal(missingKeyOutcome.statusCode, 400);

  // Create order with idempotency key
  const firstCreate = await callJsonEndpoint('/api/orders', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: orderDraft,
    extraHeaders: { 'Idempotency-Key': 'idem-core-001' },
  });
  assert.equal(firstCreate.statusCode, 201);
  assert.equal(firstCreate.payload.status, 'PLACED');
  assert.equal(firstCreate.payload.total, 320);

  // Replay identical key -> exact same order
  const replayedCreate = await callJsonEndpoint('/api/orders', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: orderDraft,
    extraHeaders: { 'Idempotency-Key': 'idem-core-001' },
  });
  assert.equal(replayedCreate.statusCode, 200);
  assert.equal(replayedCreate.payload.id, firstCreate.payload.id);
  assert.equal(replayedCreate.headers.get('idempotency-replayed'), 'true');

  // Reused key with different payload -> 409 Conflict
  const conflictCreate = await callJsonEndpoint('/api/orders', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: { ...orderDraft, items: [{ name: 'Truffle Pasta', price: 590, quantity: 1 }] },
    extraHeaders: { 'Idempotency-Key': 'idem-core-001' },
  });
  assert.equal(conflictCreate.statusCode, 409);

  const parcelIdentifier = firstCreate.payload.id;

  // Illegal state jump PLACED -> READY rejected
  const illegalJump = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'READY' },
  });
  assert.equal(illegalJump.statusCode, 409);
  assert.equal(illegalJump.payload.error.code, 'INVALID_STATE_TRANSITION');

  // Cannot accept before payment succeeds
  const unpaidAccept = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'ACCEPTED' },
  });
  assert.equal(unpaidAccept.statusCode, 409);
  assert.equal(unpaidAccept.payload.error.code, 'PAYMENT_REQUIRED');

  // Forged webhook rejected
  const rawWebhookString = JSON.stringify({
    id: 'evt_pay_core_001',
    type: 'payment.succeeded',
    data: { order_id: parcelIdentifier, amount: 320 },
  });
  const forgedWebhook = await callJsonEndpoint('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: rawWebhookString,
    extraHeaders: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}` },
  });
  assert.equal(forgedWebhook.statusCode, 401);

  // Stale timestamp replay rejected
  const staleTimestamp = Math.floor(Date.now() / 1000) - 900;
  const staleSig = computeWebhookSignatureHeader(WEBHOOK_TEST_SECRET, rawWebhookString, staleTimestamp);
  const staleWebhook = await callJsonEndpoint('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: rawWebhookString,
    extraHeaders: { 'X-Signature': staleSig },
  });
  assert.equal(staleWebhook.statusCode, 401);
  assert.equal(staleWebhook.payload.error.code, 'WEBHOOK_SIGNATURE_EXPIRED');

  // Valid signed webhook succeeds
  const freshTimestamp = Math.floor(Date.now() / 1000);
  const validSig = computeWebhookSignatureHeader(WEBHOOK_TEST_SECRET, rawWebhookString, freshTimestamp);
  const validWebhook = await callJsonEndpoint('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: rawWebhookString,
    extraHeaders: { 'X-Signature': validSig },
  });
  assert.equal(validWebhook.statusCode, 200);
  assert.equal(validWebhook.payload.payment_status, 'SUCCEEDED');
  assert.equal(validWebhook.payload.idempotent, false);

  // Duplicate valid webhook processed idempotently
  const duplicateWebhook = await callJsonEndpoint('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: rawWebhookString,
    extraHeaders: { 'X-Signature': validSig },
  });
  assert.equal(duplicateWebhook.statusCode, 200);
  assert.equal(duplicateWebhook.payload.idempotent, true);

  // Restaurant accepts & marks READY -> async worker offers rider
  const acceptOutcome = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'ACCEPTED' },
  });
  assert.equal(acceptOutcome.statusCode, 200);
  assert.equal(acceptOutcome.payload.status, 'ACCEPTED');

  // Ping rider close to kitchen
  const pingOutcome = await callJsonEndpoint(`/api/riders/${chosenRider.id}/location`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { lat: 19.1205, lng: 72.8504, speed_kmh: 25 },
  });
  assert.equal(pingOutcome.statusCode, 200);

  const readyOutcome = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'READY' },
  });
  assert.equal(readyOutcome.statusCode, 200);
  assert.equal(readyOutcome.payload.status, 'READY');

  // Poll rider offers until async worker delivers offer
  let discoveredOffer = null;
  for (let pollAttempt = 0; pollAttempt < 20; pollAttempt += 1) {
    const offersOutcome = await callJsonEndpoint(`/api/riders/${chosenRider.id}/offers`, {
      bearerToken: chosenRider.token,
    });
    const matched = offersOutcome.payload.offers.find((offerEntry) => offerEntry.order_id === parcelIdentifier);
    if (matched) {
      discoveredOffer = matched;
      break;
    }
    await new Promise((resolvePause) => setTimeout(resolvePause, 50));
  }
  assert.ok(discoveredOffer, 'Expected async dispatch worker to deliver an offer to the nearest rider');

  // Accept offer
  const riderAccept = await callJsonEndpoint(
    `/api/riders/${chosenRider.id}/offers/${discoveredOffer.offer_id}/accept`,
    { httpMethod: 'POST', bearerToken: chosenRider.token }
  );
  assert.equal(riderAccept.statusCode, 200);
  assert.equal(riderAccept.payload.status, 'ACCEPTED');

  // Open SSE tracking stream and verify live location + ETA event arrives
  const sseAbortController = new AbortController();
  const sseResponse = await fetch(`${serviceOrigin}/api/orders/${parcelIdentifier}/track`, {
    headers: { Authorization: `Bearer ${chosenDiner.token}` },
    signal: sseAbortController.signal,
  });
  assert.equal(sseResponse.status, 200);
  const streamReader = sseResponse.body.getReader();
  const textDecoder = new TextDecoder();

  const initialChunk = await streamReader.read();
  const initialFrameText = textDecoder.decode(initialChunk.value);
  assert.match(initialFrameText, /event: snapshot/);

  // Send moving rider ping -> should stream event: location with eta_minutes
  await callJsonEndpoint(`/api/riders/${chosenRider.id}/location`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { lat: 19.123, lng: 72.852, speed_kmh: 30 },
  });

  const liveChunk = await streamReader.read();
  const liveFrameText = textDecoder.decode(liveChunk.value);
  assert.match(liveFrameText, /event: location/);
  assert.match(liveFrameText, /eta_minutes/);
  sseAbortController.abort();

  // AI support answers grounded from tool calls
  const supportOutcome = await callJsonEndpoint('/api/support/ask', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: { order_id: parcelIdentifier, question: 'Where is my order and why is it taking time?' },
  });
  assert.equal(supportOutcome.statusCode, 200);
  assert.equal(supportOutcome.payload.grounded, true);
  assert.equal(supportOutcome.payload.order_status, 'READY');
  assert.ok(supportOutcome.payload.tool_calls.length >= 4);
  assert.match(supportOutcome.payload.answer, /READY/);

  // Rider picks up and delivers
  const pickupOutcome = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { status: 'PICKED_UP' },
  });
  assert.equal(pickupOutcome.statusCode, 200);

  const deliverOutcome = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { status: 'DELIVERED' },
  });
  assert.equal(deliverOutcome.statusCode, 200);

  // Terminal state rejects further transitions
  const postDeliverCancel = await callJsonEndpoint(`/api/orders/${parcelIdentifier}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: { status: 'CANCELLED' },
  });
  assert.equal(postDeliverCancel.statusCode, 409);
});

test('Location store evicts riders who go silent past staleness timeout', async () => {
  const actorsOutcome = await callJsonEndpoint('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: {
      riders: 1,
      restaurants: 0,
      customers: 0,
      near: { lat: 19.3, lng: 72.9 },
      rider_capacity: 1,
    },
  });
  const silentRider = actorsOutcome.payload.riders[0];

  // Confirm rider appears online right after spawn
  const initialStatus = await callJsonEndpoint(`/api/riders/${silentRider.id}`, {
    bearerToken: silentRider.token,
  });
  assert.equal(initialStatus.payload.online, true);

  // Wait past staleness window (3s in test harness)
  await new Promise((resolvePause) => setTimeout(resolvePause, 3250));
  runningHarness.spatialStore.evictStaleCouriers();

  const expiredStatus = await callJsonEndpoint(`/api/riders/${silentRider.id}`, {
    bearerToken: silentRider.token,
  });
  assert.equal(expiredStatus.payload.online, false);
});
