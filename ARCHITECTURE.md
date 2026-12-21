# Architecture — Tomato Real-Time Delivery Dispatch Engine

## 1. High-Level System Diagram

```mermaid
flowchart TD
    Diner[Customer App / API] -->|POST /api/orders + Idempotency-Key| HttpGateway[HTTP / SSE / WebSocket Server]
    Kitchen[Restaurant App / API] -->|POST /api/orders/:id/status| HttpGateway
    Rider[Rider App / API] -->|POST /api/riders/:id/location every 5s| HttpGateway
    Rider -->|POST /api/riders/:id/offers/:offerId/accept| HttpGateway
    PaymentProvider[Payment Provider] -->|POST /api/payments/webhook + X-Signature| HttpGateway
    SupportUser[Customer / Ops] -->|POST /api/support/ask| HttpGateway

    HttpGateway --> SecurityLayer[Auth / RBAC / Rate Limiter / HMAC Verifier]
    SecurityLayer --> ParcelSvc[Order Service & State Machine]
    SecurityLayer --> SettlementSvc[Payment Settlement Service]
    SecurityLayer --> OfferCoord[Atomic Offer Coordinator]
    SecurityLayer --> SpatialStore[Geohash Spatial Store + 60s Eviction]
    SecurityLayer --> SupportAgent[Grounded AI Support Tool Agent]

    ParcelSvc -->|Same atomic tx on READY| DispatchQueue[(dispatch_work_queue)]
    DispatchQueue --> AsyncWorker[Async Dispatch Worker + 1s Expiry Sweeper]
    AsyncWorker --> SpatialStore
    AsyncWorker --> BatchAdvisor[2-Order Route Batching Advisor]
    AsyncWorker --> SurgeCalc[Surge Balancer & Radius Expander]
    AsyncWorker --> OfferCoord

    ParcelSvc --> LedgerDB[(SQLite WAL Ledger)]
    SettlementSvc --> LedgerDB
    OfferCoord --> LedgerDB
    SpatialStore -->|Write-behind batched flush| LedgerDB
    SpatialStore -.->|Optional REDIS_URL mirror| RedisGeo[(Redis GEO + Heartbeat ZSET)]

    ParcelSvc --> TrackingHub[Realtime Tracking Hub]
    OfferCoord --> TrackingHub
    SpatialStore --> TrackingHub
    TrackingHub -->|SSE /api/orders/:id/track| Diner
    TrackingHub -->|WebSocket /ws/orders/:id/track| Diner
```

## 2. Async Dispatch & Race-Safe Acceptance Sequence

```mermaid
sequenceDiagram
    participant Kitchen
    participant API as HTTP API
    participant DB as SQLite WAL Ledger
    participant Worker as Async Dispatch Worker
    participant Grid as Geohash Spatial Store
    participant RiderA as Nearest Rider
    participant RiderB as Backup Rider

    Kitchen->>API: POST /api/orders/:id/status { status: "READY" }
    API->>DB: BEGIN IMMEDIATE -> UPDATE stage='READY' + INSERT dispatch_work_queue -> COMMIT
    API-->>Kitchen: 200 OK (never dispatches inline!)
    Worker->>DB: Claim queued ticket atomically
    Worker->>Grid: Query online riders (heartbeat <= 60s) in covering geohash cells
    Worker->>DB: INSERT dispatch_offers (PENDING, expires_at = now + 30s)
    RiderA->>API: POST /api/riders/:id/offers/:offerId/accept
    alt Before 30s timeout & order unassigned & load < capacity
        API->>DB: BEGIN IMMEDIATE -> Increment load + INSERT parcel_assignment_locks PK + UPDATE order -> COMMIT
        API-->>RiderA: 200 OK (assigned, other offers cancelled)
    else After 30s timeout (even between sweeper ticks)
        API->>DB: Mark offer EXPIRED
        API-->>RiderA: 409 CONFLICT (OFFER_EXPIRED)
        Worker->>DB: Re-enqueue & offer to RiderB
    else Concurrent accept race by RiderB
        API->>DB: Primary key / conditional update conflict -> ROLLBACK
        API-->>RiderB: 409 CONFLICT (ORDER_ALREADY_ASSIGNED)
    end
```

## 3. Data Model & Enforced Database Invariants

```mermaid
erDiagram
    platform_actors ||--o| courier_fleet : extends
    platform_actors ||--o{ parcel_orders : places_or_fulfills
    parcel_orders ||--o| parcel_assignment_locks : locked_by
    parcel_orders ||--o{ parcel_stage_history : audits
    parcel_orders ||--o{ dispatch_offers : offered_via
    parcel_orders ||--o{ dispatch_work_queue : queued_in
    courier_fleet ||--o{ dispatch_offers : receives
    courier_fleet ||--o{ parcel_assignment_locks : holds

    platform_actors {
        TEXT actor_identifier PK
        TEXT actor_role CHECK_enum
        TEXT email_address UNIQUE
        TEXT password_digest
        TEXT display_title
    }
    courier_fleet {
        TEXT courier_identifier PK
        INTEGER carry_capacity CHECK_ge_1
        INTEGER active_load CHECK_0_to_capacity
        TEXT presence_state CHECK_online_offline
        REAL last_lat
        REAL last_lng
        INTEGER last_beacon_epoch_ms
    }
    parcel_orders {
        TEXT parcel_identifier PK
        TEXT diner_identifier FK
        TEXT kitchen_identifier FK
        TEXT assigned_courier_identifier
        TEXT batch_group_identifier
        TEXT lifecycle_stage CHECK_enum
        TEXT payment_stage CHECK_enum
        TEXT idempotency_token
        TEXT request_fingerprint
        REAL grand_total
        REAL surge_multiplier
        REAL estimated_eta_minutes
    }
    parcel_assignment_locks {
        TEXT parcel_identifier PK
        TEXT courier_identifier FK
        TEXT offer_identifier
        INTEGER locked_epoch_ms
    }
    dispatch_offers {
        TEXT offer_identifier PK
        TEXT parcel_identifier FK
        TEXT courier_identifier FK
        TEXT offer_stage CHECK_enum
        REAL pickup_distance_km
        TEXT batch_companion_ids_json
        INTEGER expires_epoch_ms
    }
    dispatch_work_queue {
        INTEGER ticket_sequence PK
        TEXT parcel_identifier FK
        INTEGER attempt_number
        REAL search_radius_km
        TEXT ticket_stage CHECK_enum
        INTEGER available_at_epoch_ms
    }
    payment_webhook_receipts {
        TEXT webhook_event_identifier PK
        TEXT parcel_identifier
        REAL settled_amount
        TEXT processing_outcome
    }
```

### Hard Invariants Enforced by the Database Layer
| Invariant | Mechanism |
| --- | --- |
| No duplicate idempotent orders | `UNIQUE(diner_identifier, idempotency_token)` + SHA-256 canonical payload fingerprint (`409` on mismatch) |
| No order assigned to two riders | `parcel_assignment_locks.parcel_identifier PRIMARY KEY` + conditional `WHERE assigned_courier_identifier IS NULL AND lifecycle_stage = 'READY'` |
| No rider exceeds carry capacity | `CHECK(active_load >= 0 AND active_load <= carry_capacity)` + conditional `WHERE active_load < carry_capacity` |
| No replayed payment webhook double-credit | `payment_webhook_receipts.webhook_event_identifier PRIMARY KEY` + timestamp window check + timing-safe HMAC-SHA256 |
| Legal order transitions only | Centralized transition matrix (`src/orders/lifecycleRules.js`) + payment-succeeded guard before `ACCEPTED` |

## 4. Deep-Dive on Walkthrough Questions

### A. How do you prevent double assignment & capacity overflow under parallel dispatch?
Three independent layers operate together inside `src/dispatch/offerCoordinator.js`:
1. **Atomic `BEGIN IMMEDIATE` SQLite transaction** serializes concurrent acceptance requests before reading or writing lock state.
2. **Conditional load increment + `CHECK` constraint** prevents exceeding `carry_capacity` even if a rider accepts two offers at the exact same instant.
3. **Unique assignment lock row (`parcel_assignment_locks`) + conditional order `UPDATE`** guarantees that if two different riders accept different offers for the same order simultaneously, the second writer immediately hits a PK conflict, rolls back cleanly, and receives `409 Conflict` (`ORDER_ALREADY_ASSIGNED`).

### B. What happens when a rider accepts after the 30-second timeout?
- A background expiry sweeper runs every second (`dispatchSweepIntervalMs`), marks overdue `PENDING` offers (`expires_epoch_ms <= now`) as `EXPIRED`, and re-enqueues the order so the next nearest eligible rider gets offered immediately.
- If the rider sends `POST /api/riders/:id/offers/:offerId/accept` **after** `expires_at` even between sweeper ticks, the atomic transaction validates `offerRecord.expires_epoch_ms <= acceptanceEpochMs`, flips the offer to `EXPIRED`, and rejects with `409 Conflict` (`OFFER_EXPIRED`). The late rider never receives the order.

### C. How do rider location writes scale at 5-second ping frequency?
- Every ping writes in **O(1)** time into an in-memory precision-6 Geohash bucket map (`src/locations/geohashSpatialStore.js`), updating the rider's coordinates, geohash cell membership, and heartbeat timestamp with zero disk I/O on the hot path.
- Dirty rider IDs coalesce in a `Set` and flush to SQLite in a single **batched WAL transaction** every 1.5 seconds (write-behind coalescing), converting thousands of per-ping fsyncs into one bulk commit.
- Nearest-rider search only inspects covering geohash cells around the restaurant instead of scanning every rider.
- Riders silent beyond 60 seconds are evicted from the active grid and flipped to `OFFLINE`.
- When `REDIS_URL` is configured, `src/locations/redisGeoAdapter.js` pipelines `GEOADD` and heartbeat `ZADD` commands directly to Redis over TCP (RESP2) for horizontal multi-instance scaling.

## 5. Key Trade-Offs & Design Choices

| Decision | Chosen Approach | Alternative Considered | Rationale |
| --- | --- | --- | --- |
| Runtime & Dependencies | Zero-dependency Node.js 24 (`node:http`, `node:sqlite`, `node:crypto`, `node:test`) | Express + Prisma + BullMQ | Instant cold start, zero supply-chain bloat, native WAL transactions & reproducible deploy on free tiers |
| Persistence | SQLite WAL (`BEGIN IMMEDIATE`) | PostgreSQL | Single-file ACID ledger with strict `CHECK`/`UNIQUE`/PK constraints; clean boundary if swapping to Postgres for multi-node writes |
| Spatial Store | In-memory precision-6 Geohash grid + write-behind flush + optional Redis GEO mirror | PostGIS only | Sub-millisecond 5s ping ingestion out-of-the-box with zero external infra, plus real Redis GEO scaling path via `REDIS_URL` |
| Realtime Transport | Both SSE (`/api/orders/:id/track`) and RFC 6455 WebSocket (`/ws/orders/:id/track`) | Socket.IO | Browser/CLI-friendly SSE for unidirectional tracking plus native zero-dep WebSocket support |
| AI Support Grounding | Explicit read-only tool-call pipeline + deterministic grounded fallback + optional Gemini/OpenAI | Direct ungrounded LLM prompt | Guarantees order status is **never hallucinated** even without external API keys or during LLM outages |
| Packaging | Modular monolith (`src/` domain folders) | Multiple microservices | Matches brief ("one deployable with clear modules is fine"), eliminates cross-service distributed transaction failures on assignment locks |

## 6. Known Limitations & Next Scale-Up Steps
- For **multi-instance active-active** deployment across multiple machines, swap the SQLite ledger for PostgreSQL (`SELECT ... FOR UPDATE` / partial unique index) and make Redis GEO the primary spatial source of truth rather than a mirror.
- For **persistent SSE/WebSocket fan-out** across replicas, back `trackingHub` with Redis Pub/Sub.
- For **free-tier hosting with ephemeral disk**, SQLite persists within container lifetime; attach a persistent volume (as configured in `docker-compose.yml`) or external Postgres for durable restarts across redeploys.
