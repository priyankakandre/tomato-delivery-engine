# Tomato Real-Time Delivery Dispatch Backend

A zero-dependency, production-grade Node.js 24 backend for high-concurrency food delivery dispatch — built with SQLite WAL persistence (atomic `BEGIN IMMEDIATE` locks), a geohash spatial index with optional Redis GEO mirroring, an async dispatch worker queue, real-time SSE + WebSocket tracking with live ETA recalculation, HMAC-signed payment webhooks, grounded AI support with tool calls, route-aware 2-order batching, surge-aware radius expansion, and sliding-window rate limiting.

## Quick Start

```bash
# Requires Node.js >= 22.5 (Node 24 recommended — zero npm install needed!)
cp .env.example .env
npm start
```

- Live API (Render): `https://tomato-delivery-engine.onrender.com`
- Live SSE tracking & ops console: `https://tomato-delivery-engine.onrender.com/dashboard`
- Live Swagger UI: `https://tomato-delivery-engine.onrender.com/docs`
- Local API root: `http://localhost:3000/`
- Local SSE tracking & ops console: `http://localhost:3000/dashboard`
- Interactive OpenAPI docs: `http://localhost:3000/docs`
- OpenAPI 3.1 JSON spec: `http://localhost:3000/openapi.json`
- Health check: `http://localhost:3000/health`
- Architecture & diagrams: [ARCHITECTURE.md](./ARCHITECTURE.md)

## Environment Configuration (`.env.example`)

| Variable | Default / Required | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `0.0.0.0` | Listen interface |
| `NODE_ENV` | `development` | Set `production` on live deploy |
| `JWT_SIGNING_KEY` | *(set strong secret)* | HS256 signing secret for JWT tokens |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Exact secret used to verify `X-Signature` HMAC-SHA256 |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Replay window tolerance (seconds) |
| `ENABLE_EVAL_HOOKS` | `true` on eval deploy | Enables `POST /api/eval/actors` test hook |
| `SQLITE_LEDGER_PATH` | `./data/tomato-dispatch.sqlite` | SQLite WAL ledger file path |
| `REDIS_URL` | *(optional)* | When set, mirrors pings to Redis GEO (`GEOADD` + `ZADD`) |
| `OFFER_TTL_SECONDS` | `30` | Dispatch offer accept window before timeout rotation |
| `RIDER_STALE_SECONDS` | `60` | Silence window before rider goes `OFFLINE` |
| `BATCHING_ENABLED` | `true` | Enables 2-order route-aware batching |
| `RATE_LIMIT_ENABLED` | `true` | Enables sliding-window rate limiter |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | *(optional)* | Optional LLM for `/api/support/ask`; grounded deterministic tool agent runs when unset |

## Test Logins & Actor Provisioning

No hardcoded admin credentials are committed to the repo. Create fresh test actors in either of two ways:

1. **Automated Eval Hook** (enabled when `ENABLE_EVAL_HOOKS=true`):
   ```bash
   curl -X POST http://localhost:3000/api/eval/actors \
     -H "Content-Type: application/json" \
     -d '{"riders": 3, "restaurants": 1, "customers": 1, "near": {"lat": 19.076, "lng": 72.8777}, "rider_capacity": 2}'
   ```
   Returns ready-to-use `id`, `token` (JWT), and `capacity` for every minted rider, restaurant, and customer.

2. **Standard Register / Login** (for manual testing across all 4 roles: `customer`, `restaurant`, `rider`, `admin`):
   ```bash
   curl -X POST http://localhost:3000/api/auth/register \
     -H "Content-Type: application/json" \
     -d '{"email":"demo.customer@example.com","password":"demoPassword123","role":"customer","name":"Demo Diner"}'

   curl -X POST http://localhost:3000/api/auth/login \
     -H "Content-Type: application/json" \
     -d '{"email":"demo.customer@example.com","password":"demoPassword123"}'
   ```

## Feature Status

| Requirement | Status | Notes |
| --- | --- | --- |
| M1 Auth, RBAC, validation & error envelope | ✅ Complete | HS256 JWT, `scrypt` hashing, 4 roles, `{ error: { code, message, details, request_id } }` |
| M2 Order state machine & idempotency | ✅ Complete | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel guards + `Idempotency-Key` fingerprint |
| M3 Rider location store & offline detection | ✅ Complete | O(1) precision-6 geohash grid, write-behind SQLite batch flush, 60s silent eviction, optional Redis GEO |
| M4 Async dispatch & race safety | ✅ Complete | Durable queue worker, 30s expiry sweeper, late-accept `409`, `BEGIN IMMEDIATE` + PK lock + capacity `CHECK` |
| M5 Live tracking & ETA | ✅ Complete | SSE (`GET /api/orders/:id/track`) & native WebSocket (`/ws/orders/:id/track`) with live ETA updates |
| M6 Signed payment webhook | ✅ Complete | Raw-body HMAC-SHA256, replay window, idempotent receipt table, amount check, payment-before-accept |
| M7 Grounded AI support & delay classifier | ✅ Complete | `POST /api/support/ask` read-only tool calls, never invents status, ops classifier at `GET /api/ops/delays` |
| G1 Dispatch race integration tests | ✅ Complete | `tests/dispatchRace.test.js` (5-rider parallel race, timeout failover, capacity overflow, batching) |
| G2 Load simulator | ✅ Complete | `scripts/simulateLoad.js` — 200 & 300 orders / 100 moving riders, 0 double assignments, 0 capacity breaches |
| Bonus: 2-order route batching | ✅ Complete | Pairs compatible orders on one route (at offer & accept time) within rider capacity |
| Bonus: Surge-aware assignment | ✅ Complete | Computes zone demand/supply multiplier (`1.0x–2.5x`) and widens search radius dynamically |
| Bonus: Sliding-window rate limiting | ✅ Complete | Per-IP/endpoint buckets with `X-RateLimit-*` headers and `429` error envelope |
| OpenAPI docs | ✅ Complete | `/docs` (Swagger UI + offline fallback) and `/openapi.json` (OpenAPI 3.1) |

## AI Usage Log

- **Tools used:** Antigravity (Gemini) for architecture review, scaffolding modular zero-dependency Node.js 24 source files, generating unit/race tests, authoring the load simulator, and drafting documentation (`README.md`, `ARCHITECTURE.md`).
- **Verification & ownership:** Every module uses clean separation of concerns, strict database-level invariants (`UNIQUE`, `PRIMARY KEY` lock table, `CHECK` constraints), and was verified locally with `npm test` (7/7 passing) and `npm run simulate` / `npm run simulate:eval` (300/300 delivered in 1.81s, 0 double assignments, 0 capacity breaches).
- **Bug caught & fixed during testing:** Initial batching only scored synergy when creating an offer; if two orders became `READY` before the rider accepted the first one, the second order lacked `batch_id`. Updated `offerCoordinator.acceptDispatchOffer` to evaluate route synergy atomically at accept time as well.
- **No external secrets committed:** All credentials are injected via environment variables (see `.env.example`), and `.env` / `data/` are excluded in `.gitignore`.

## Running Tests & Simulator

```bash
# All unit + integration tests (M1–M7 + dispatch race tests)
npm test

# Race-condition integration suite (G1)
npm run test:race

# Load simulator: 200 orders, 100 moving riders (G2)
npm run simulate

# Evaluator-scale simulator: 300 orders, 100 moving riders
npm run simulate:eval
```

## Architecture Overview

```
HTTP / SSE / WebSocket Server (src/server.js)
  ├── Security: JWT HS256 (jwtAuthority), scrypt passwords, HMAC-SHA256 webhook verifier, sliding-window rate limiter
  ├── Orders & State Machine (src/orders/)
  │     └── Idempotent creation (UNIQUE customer_id + idempotency_key + payload fingerprint)
  │     └── Legal transitions: PLACED → ACCEPTED (paid only!) → READY (enqueues async job) → PICKED_UP → DELIVERED | CANCELLED
  ├── Location Store (src/locations/)
  │     └── In-memory precision-6 Geohash cell grid (O(1) ping write, O(k) nearby cell ring query)
  │     └── Write-behind batched SQLite snapshot flusher + 60s heartbeat offline eviction
  │     └── Optional Redis GEO RESP2 mirror (auto-enabled via REDIS_URL)
  ├── Async Dispatch Queue & Offer Coordinator (src/dispatch/)
  │     └── NEVER dispatches inside the HTTP request! READY transition inserts a durable dispatch_work_queue ticket
  │     └── Background worker polls tickets, filters online free riders, ranks with batching synergy & surge radius
  │     └── 30s offer TTL + 1s expiry sweeper automatically rotates timed-out offers to the next nearest rider
  ├── Realtime Tracking Hub (src/realtime/)
  │     └── SSE stream at GET /api/orders/:id/track (Authorization Bearer or ?token=<jwt>)
  │     └── Native RFC 6455 WebSocket channel at ws://host/ws/orders/:id/track?token=<jwt>
  │     └── Live ETA recalculated on every rider GPS ping
  ├── Payments (src/payments/)
  │     └── Verifies X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<rawBody>")>
  │     └── Replay protection (tolerance window) + idempotent webhook receipt ledger + amount validation
  └── AI Support & Ops Delay Classifier (src/support/)
        └── Explicit read-only tool calls: snapshot, timeline, rider telemetry, dispatch diagnostics, delay classifier
        └── Optional Gemini/OpenAI grounded LLM mode with strict status verification; deterministic fallback with zero keys
```

## Required API Contract & Test Hooks

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, `rider`, or `admin` |
| `POST` | `/api/auth/login` | Public | Authenticate and receive HS256 JWT |
| `POST` | `/api/eval/actors` | Env Flag (`ENABLE_EVAL_HOOKS=true`) | Mint actors, tokens & capacities around `near` |
| `POST` | `/api/orders` | `customer` / `admin` + `Idempotency-Key` | Create order idempotently (returns `id`, `status`, `total`) |
| `GET` | `/api/orders/:id` | Owning actors / `admin` | Fetch order JSON and transition timeline |
| `POST` | `/api/orders/:id/status` | Role-guarded | Transition state machine (`READY` enqueues async dispatch) |
| `GET` | `/api/orders/:id/track` | Owning actors / `admin` (`Bearer` or `?token=`) | Real-time SSE tracking stream with live ETA |
| `WS` | `/ws/orders/:id/track` | `?token=<jwt>` | Real-time RFC 6455 WebSocket tracking channel |
| `POST` | `/api/riders/:id/location` | Owning `rider` / `admin` | High-frequency GPS ping ingestion |
| `GET` | `/api/riders/:id/offers` | Owning `rider` / `admin` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Owning `rider` / `admin` | Atomic accept with timeout, single-rider lock & capacity check |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Owning `rider` / `admin` | Reject offer and immediately re-dispatch |
| `GET` | `/api/riders/nearby` | Any authenticated | Nearest online riders within radius |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC-SHA256 | Process signed payment webhooks idempotently (`whsec_aiopen_r2_test`) |
| `POST` | `/api/support/ask` | Owning actors / `admin` | Grounded AI support with tool-call trace & delay reason |
| `GET` | `/api/ops/delays` | `restaurant` / `admin` | Classified delay reasons across active orders |
| `GET` | `/api/ops/metrics` | `admin` | Dispatch metrics, surge status, queue depth & invariant audit |

## Walkthrough Notes

### 1. How do you prevent double assignment & capacity overflow?
Three independent layers enforce both invariants simultaneously:
1. **Atomic SQLite `BEGIN IMMEDIATE` transaction** in `offerCoordinator.acceptDispatchOffer` — serializes concurrent accepts so only the first writer enters.
2. **Conditional capacity update** (`UPDATE courier_fleet SET active_load = active_load + 1 WHERE courier_identifier = ? AND active_load < carry_capacity`) plus a table-level `CHECK(active_load >= 0 AND active_load <= carry_capacity)` constraint.
3. **Database-level primary-key lock table** (`parcel_assignment_locks(parcel_identifier PRIMARY KEY, ...)`) and conditional order update (`WHERE assigned_courier_identifier IS NULL AND lifecycle_stage = 'READY'`). Even if two riders accept different offers for the same order in the exact same millisecond, the second insert throws a constraint violation and cleanly rolls back with `409 Conflict` (`ORDER_ALREADY_ASSIGNED`).

### 2. What happens when a rider accepts after the 30-second timeout?
Two mechanisms guarantee strict timeout safety:
- A background expiry sweeper runs every second, marking `PENDING` offers with `expires_epoch_ms <= now` as `EXPIRED` and re-enqueuing the order for the next nearest eligible rider.
- Even if a rider submits `/accept` between sweeper ticks after `expires_at`, `acceptDispatchOffer` checks `offerRecord.expires_epoch_ms <= acceptanceEpochMs` **inside the atomic transaction**, marks the offer `EXPIRED`, and returns `409 Conflict` (`OFFER_EXPIRED`). The order is never assigned to the late rider.

### 3. How do rider location writes scale?
Every 5-second ping hits an **O(1) in-memory precision-6 Geohash cell bucket map** (`geohashSpatialStore.js`), updating the rider's cell and timestamp without blocking on disk I/O. Dirty rider coordinates are coalesced into a `Set` and flushed in **batched SQLite WAL transactions** every 1.5 seconds (write-behind coalescing), turning thousands of individual fsyncs into one bulk commit. When `REDIS_URL` is configured, pings are simultaneously pipelined to Redis (`GEOADD` + heartbeat `ZADD`) for multi-instance horizontal scaling.
