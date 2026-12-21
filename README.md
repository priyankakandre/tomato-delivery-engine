# Tomato Real-Time Delivery Dispatch Backend

A zero-dependency, production-grade Node.js 24 backend for high-concurrency food delivery dispatch — built with SQLite WAL persistence (atomic `BEGIN IMMEDIATE` locks), a geohash spatial index with optional Redis GEO mirroring, an async dispatch worker queue, real-time SSE + WebSocket tracking with live ETA recalculation, HMAC-signed payment webhooks, grounded AI support with tool calls, route-aware 2-order batching, surge-aware radius expansion, and sliding-window rate limiting.

## Quick Start

```bash
# Requires Node.js >= 22.5 (Node 24 recommended — zero npm install needed!)
cp .env.example .env
npm start
```

- API root: `http://localhost:3000/`
- Interactive OpenAPI docs: `http://localhost:3000/docs`
- OpenAPI 3.1 JSON spec: `http://localhost:3000/openapi.json`
- Health check: `http://localhost:3000/health`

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
