import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildTomatoDispatchApp } from '../src/server.js';
import { computeWebhookSignatureHeader } from '../src/security/webhookVerifier.js';

const WEBHOOK_TEST_SECRET = 'whsec_aiopen_r2_test';

let edgeHarness;
let edgeBaseUrl;
let edgeWsOrigin;

async function invokeEdgeApi(routePath, { httpMethod = 'GET', bearerToken = '', requestBody = null, extraHeaders = {} } = {}) {
  const headerBag = { ...extraHeaders };
  if (bearerToken) {
    headerBag.Authorization = `Bearer ${bearerToken}`;
  }
  let serializedPayload;
  if (requestBody !== null) {
    serializedPayload = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
    headerBag['Content-Type'] = headerBag['Content-Type'] || 'application/json';
  }
  const fetchReply = await fetch(`${edgeBaseUrl}${routePath}`, {
    method: httpMethod,
    headers: headerBag,
    body: serializedPayload,
  });
  const responseText = await fetchReply.text();
  let parsedPayload;
  try {
    parsedPayload = JSON.parse(responseText);
  } catch {
    parsedPayload = responseText;
  }
  return { statusCode: fetchReply.status, payload: parsedPayload, headers: fetchReply.headers };
}

before(async () => {
  edgeHarness = buildTomatoDispatchApp({
    listenPort: 0,
    sqliteLedgerPath: ':memory:',
    evalHooksEnabled: true,
    paymentWebhookSecret: WEBHOOK_TEST_SECRET,
    offerLifetimeSeconds: 5,
    riderStalenessSeconds: 60,
    dispatchSweepIntervalMs: 100,
    rateLimitEnabled: true,
    rateLimitGeneralPerMin: 50,
    rateLimitPingPerMin: 200,
    requestLogsEnabled: false,
  });
  const boundAddress = await edgeHarness.startListening();
  edgeBaseUrl = boundAddress.baseUrl;
  edgeWsOrigin = boundAddress.baseUrl.replace(/^http/, 'ws');
});

after(async () => {
  await edgeHarness.stopGracefully();
});

test('Tampered JWT signature and eval hook disabled flag are strictly rejected', async () => {
  const actorsOutcome = await invokeEdgeApi('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: { riders: 0, restaurants: 0, customers: 1, near: { lat: 19.076, lng: 72.8777 } },
  });
  const validToken = actorsOutcome.payload.customers[0].token;
  const tamperedToken = `${validToken.slice(0, -4)}zzzz`;

  const tamperedReply = await invokeEdgeApi('/api/orders', { bearerToken: tamperedToken });
  assert.equal(tamperedReply.statusCode, 401);
  assert.equal(tamperedReply.payload.error.code, 'INVALID_TOKEN_SIGNATURE');

  const lockedHarness = buildTomatoDispatchApp({
    listenPort: 0,
    sqliteLedgerPath: ':memory:',
    evalHooksEnabled: false,
    requestLogsEnabled: false,
  });
  const lockedBound = await lockedHarness.startListening();
  try {
    const disabledReply = await fetch(`${lockedBound.baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 19.076, lng: 72.8777 } }),
    });
    assert.equal(disabledReply.status, 403);
  } finally {
    await lockedHarness.stopGracefully();
  }
});

test('Webhook amount mismatch returns 422, customer cannot cancel after PICKED_UP, and WebSocket streams live ETA', async () => {
  const provisioned = await invokeEdgeApi('/api/eval/actors', {
    httpMethod: 'POST',
    requestBody: { riders: 1, restaurants: 1, customers: 1, near: { lat: 19.15, lng: 72.88 }, rider_capacity: 2 },
  });
  const chosenRider = provisioned.payload.riders[0];
  const chosenKitchen = provisioned.payload.restaurants[0];
  const chosenDiner = provisioned.payload.customers[0];

  const createdOrder = await invokeEdgeApi('/api/orders', {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    extraHeaders: { 'Idempotency-Key': 'idem-edge-ws-001' },
    requestBody: {
      restaurant_id: chosenKitchen.id,
      items: [{ name: 'Paneer Tikka Roll', price: 240, quantity: 1 }],
      pickup_location: { lat: 19.15, lng: 72.88 },
      dropoff_location: { lat: 19.165, lng: 72.895 },
    },
  });
  assert.equal(createdOrder.statusCode, 201);
  const parcelId = createdOrder.payload.id;

  // Mismatched amount rejected with 422
  const badAmountBody = JSON.stringify({
    id: 'evt_bad_amount_001',
    type: 'payment.succeeded',
    data: { order_id: parcelId, amount: 99 },
  });
  const badAmountSig = computeWebhookSignatureHeader(WEBHOOK_TEST_SECRET, badAmountBody, Math.floor(Date.now() / 1000));
  const badAmountReply = await invokeEdgeApi('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: badAmountBody,
    extraHeaders: { 'X-Signature': badAmountSig },
  });
  assert.equal(badAmountReply.statusCode, 422);
  assert.equal(badAmountReply.payload.error.code, 'PAYMENT_AMOUNT_MISMATCH');

  // Matching amount succeeds
  const validAmountBody = JSON.stringify({
    id: 'evt_good_amount_001',
    type: 'payment.succeeded',
    data: { order_id: parcelId, amount: 240 },
  });
  const validAmountSig = computeWebhookSignatureHeader(WEBHOOK_TEST_SECRET, validAmountBody, Math.floor(Date.now() / 1000));
  const validAmountReply = await invokeEdgeApi('/api/payments/webhook', {
    httpMethod: 'POST',
    requestBody: validAmountBody,
    extraHeaders: { 'X-Signature': validAmountSig },
  });
  assert.equal(validAmountReply.statusCode, 200);

  await invokeEdgeApi(`/api/orders/${parcelId}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'ACCEPTED' },
  });
  await invokeEdgeApi(`/api/orders/${parcelId}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenKitchen.token,
    requestBody: { status: 'READY' },
  });

  // Wait for async dispatch offer and accept
  let pendingOffer = null;
  for (let probeStep = 0; probeStep < 25; probeStep += 1) {
    const offersReply = await invokeEdgeApi(`/api/riders/${chosenRider.id}/offers`, {
      bearerToken: chosenRider.token,
    });
    pendingOffer = offersReply.payload.offers.find((offerCandidate) => offerCandidate.order_id === parcelId);
    if (pendingOffer) break;
    await new Promise((resolvePause) => setTimeout(resolvePause, 40));
  }
  assert.ok(pendingOffer);

  const acceptReply = await invokeEdgeApi(
    `/api/riders/${chosenRider.id}/offers/${pendingOffer.offer_id}/accept`,
    { httpMethod: 'POST', bearerToken: chosenRider.token }
  );
  assert.equal(acceptReply.statusCode, 200);

  await invokeEdgeApi(`/api/orders/${parcelId}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { status: 'PICKED_UP' },
  });

  // Customer forbidden from cancelling after PICKED_UP
  const cancelAfterPickup = await invokeEdgeApi(`/api/orders/${parcelId}/status`, {
    httpMethod: 'POST',
    bearerToken: chosenDiner.token,
    requestBody: { status: 'CANCELLED' },
  });
  assert.equal(cancelAfterPickup.statusCode, 403);
  assert.equal(cancelAfterPickup.payload.error.code, 'FORBIDDEN_ACCESS');

  // Connect native WebSocket client and confirm snapshot + live location frames arrive
  const receivedFrames = [];
  const trackingSocket = new WebSocket(
    `${edgeWsOrigin}/ws/orders/${parcelId}/track?token=${encodeURIComponent(chosenDiner.token)}`
  );

  await new Promise((resolveConnected, rejectConnected) => {
    trackingSocket.addEventListener('open', resolveConnected, { once: true });
    trackingSocket.addEventListener('error', rejectConnected, { once: true });
  });

  trackingSocket.addEventListener('message', (socketMessage) => {
    receivedFrames.push(JSON.parse(String(socketMessage.data)));
  });

  await new Promise((resolvePause) => setTimeout(resolvePause, 60));
  await invokeEdgeApi(`/api/riders/${chosenRider.id}/location`, {
    httpMethod: 'POST',
    bearerToken: chosenRider.token,
    requestBody: { lat: 19.156, lng: 72.887, speed_kmh: 28 },
  });
  await new Promise((resolvePause) => setTimeout(resolvePause, 80));
  trackingSocket.close();

  assert.ok(receivedFrames.some((frameEntry) => frameEntry.event === 'snapshot'));
  const locationFrame = receivedFrames.find((frameEntry) => frameEntry.event === 'location');
  assert.ok(locationFrame, 'Expected WebSocket location event after rider ping');
  assert.equal(typeof locationFrame.eta_minutes, 'number');
});

test('Sliding-window rate limiter enforces per-actor limit with 429 and headers', async () => {
  const tightHarness = buildTomatoDispatchApp({
    listenPort: 0,
    sqliteLedgerPath: ':memory:',
    evalHooksEnabled: true,
    rateLimitEnabled: true,
    rateLimitGeneralPerMin: 2,
    rateLimitPingPerMin: 50,
    requestLogsEnabled: false,
  });
  const tightBound = await tightHarness.startListening();
  try {
    const mintedReply = await fetch(`${tightBound.baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ riders: 0, restaurants: 0, customers: 1, near: { lat: 19.076, lng: 72.8777 } }),
    });
    const mintedPayload = await mintedReply.json();
    const customerToken = mintedPayload.customers[0].token;

    const firstHit = await fetch(`${tightBound.baseUrl}/api/orders`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(firstHit.status, 200);
    assert.equal(firstHit.headers.get('x-ratelimit-limit'), '2');

    const secondHit = await fetch(`${tightBound.baseUrl}/api/orders`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(secondHit.status, 200);

    const thirdHit = await fetch(`${tightBound.baseUrl}/api/orders`, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(thirdHit.status, 429);
    const throttledBody = await thirdHit.json();
    assert.equal(throttledBody.error.code, 'RATE_LIMIT_EXCEEDED');
  } finally {
    await tightHarness.stopGracefully();
  }
});

test('Live SSE dashboard renders and admin ops metrics report dispatch fairness wait time', async () => {
  const dashboardReply = await invokeEdgeApi('/dashboard');
  assert.equal(dashboardReply.statusCode, 200);
  assert.match(String(dashboardReply.payload), /Tomato Dispatch Live Console/);

  const adminRegister = await invokeEdgeApi('/api/auth/register', {
    httpMethod: 'POST',
    requestBody: {
      email: 'ops.admin@tomato.test',
      password: 'adminPassword123',
      role: 'admin',
      name: 'Ops Admin',
    },
  });
  assert.equal(adminRegister.statusCode, 201);

  const metricsReply = await invokeEdgeApi('/api/ops/metrics', {
    bearerToken: adminRegister.payload.token,
  });
  assert.equal(metricsReply.statusCode, 200);
  assert.equal(metricsReply.payload.invariants.double_assignments, 0);
  assert.equal(metricsReply.payload.invariants.capacity_breaches, 0);
  assert.equal(typeof metricsReply.payload.dispatch_fairness.oldest_waiting_ready_seconds, 'number');
});
