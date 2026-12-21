import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS platform_actors (
  actor_identifier TEXT PRIMARY KEY,
  actor_role TEXT NOT NULL CHECK(actor_role IN ('customer', 'restaurant', 'rider', 'admin')),
  email_address TEXT UNIQUE,
  password_digest TEXT,
  display_title TEXT NOT NULL,
  default_lat REAL,
  default_lng REAL,
  created_epoch_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS courier_fleet (
  courier_identifier TEXT PRIMARY KEY,
  carry_capacity INTEGER NOT NULL DEFAULT 2 CHECK(carry_capacity >= 1),
  active_load INTEGER NOT NULL DEFAULT 0 CHECK(active_load >= 0 AND active_load <= carry_capacity),
  presence_state TEXT NOT NULL DEFAULT 'OFFLINE' CHECK(presence_state IN ('ONLINE', 'OFFLINE')),
  last_lat REAL,
  last_lng REAL,
  last_heading_deg REAL DEFAULT 0,
  last_speed_kmh REAL DEFAULT 24,
  last_beacon_epoch_ms INTEGER,
  FOREIGN KEY (courier_identifier) REFERENCES platform_actors(actor_identifier)
);

CREATE TABLE IF NOT EXISTS parcel_orders (
  parcel_identifier TEXT PRIMARY KEY,
  diner_identifier TEXT NOT NULL,
  kitchen_identifier TEXT NOT NULL,
  assigned_courier_identifier TEXT,
  batch_group_identifier TEXT,
  lifecycle_stage TEXT NOT NULL CHECK(lifecycle_stage IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_stage TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_stage IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  payment_event_reference TEXT,
  paid_epoch_ms INTEGER,
  basket_items_json TEXT NOT NULL,
  basket_subtotal REAL NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  grand_total REAL NOT NULL,
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  idempotency_token TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  cancellation_cause TEXT,
  estimated_eta_minutes REAL,
  created_epoch_ms INTEGER NOT NULL,
  updated_epoch_ms INTEGER NOT NULL,
  accepted_epoch_ms INTEGER,
  ready_epoch_ms INTEGER,
  picked_up_epoch_ms INTEGER,
  delivered_epoch_ms INTEGER,
  cancelled_epoch_ms INTEGER,
  UNIQUE(diner_identifier, idempotency_token),
  FOREIGN KEY (diner_identifier) REFERENCES platform_actors(actor_identifier),
  FOREIGN KEY (kitchen_identifier) REFERENCES platform_actors(actor_identifier)
);

CREATE TABLE IF NOT EXISTS parcel_assignment_locks (
  parcel_identifier TEXT PRIMARY KEY,
  courier_identifier TEXT NOT NULL,
  offer_identifier TEXT NOT NULL,
  locked_epoch_ms INTEGER NOT NULL,
  FOREIGN KEY (parcel_identifier) REFERENCES parcel_orders(parcel_identifier),
  FOREIGN KEY (courier_identifier) REFERENCES courier_fleet(courier_identifier)
);

CREATE TABLE IF NOT EXISTS parcel_stage_history (
  entry_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  parcel_identifier TEXT NOT NULL,
  previous_stage TEXT,
  reached_stage TEXT NOT NULL,
  actor_identifier TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  transition_note TEXT,
  recorded_epoch_ms INTEGER NOT NULL,
  FOREIGN KEY (parcel_identifier) REFERENCES parcel_orders(parcel_identifier)
);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  offer_identifier TEXT PRIMARY KEY,
  parcel_identifier TEXT NOT NULL,
  courier_identifier TEXT NOT NULL,
  offer_stage TEXT NOT NULL CHECK(offer_stage IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  pickup_distance_km REAL NOT NULL,
  search_radius_km REAL NOT NULL,
  batch_companion_ids_json TEXT NOT NULL DEFAULT '[]',
  offered_epoch_ms INTEGER NOT NULL,
  expires_epoch_ms INTEGER NOT NULL,
  responded_epoch_ms INTEGER,
  FOREIGN KEY (parcel_identifier) REFERENCES parcel_orders(parcel_identifier),
  FOREIGN KEY (courier_identifier) REFERENCES courier_fleet(courier_identifier)
);

CREATE TABLE IF NOT EXISTS dispatch_work_queue (
  ticket_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  parcel_identifier TEXT NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  search_radius_km REAL NOT NULL,
  ticket_stage TEXT NOT NULL DEFAULT 'QUEUED' CHECK(ticket_stage IN ('QUEUED', 'PROCESSING', 'DONE')),
  available_at_epoch_ms INTEGER NOT NULL,
  leased_until_epoch_ms INTEGER,
  created_epoch_ms INTEGER NOT NULL,
  FOREIGN KEY (parcel_identifier) REFERENCES parcel_orders(parcel_identifier)
);

CREATE TABLE IF NOT EXISTS payment_webhook_receipts (
  webhook_event_identifier TEXT PRIMARY KEY,
  event_category TEXT NOT NULL,
  parcel_identifier TEXT NOT NULL,
  settled_amount REAL NOT NULL,
  processing_outcome TEXT NOT NULL,
  received_epoch_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_parcel_stage ON parcel_orders(lifecycle_stage);
CREATE INDEX IF NOT EXISTS idx_parcel_courier ON parcel_orders(assigned_courier_identifier);
CREATE INDEX IF NOT EXISTS idx_parcel_diner ON parcel_orders(diner_identifier);
CREATE INDEX IF NOT EXISTS idx_parcel_kitchen ON parcel_orders(kitchen_identifier);
CREATE INDEX IF NOT EXISTS idx_offers_courier_stage ON dispatch_offers(courier_identifier, offer_stage);
CREATE INDEX IF NOT EXISTS idx_offers_parcel_stage ON dispatch_offers(parcel_identifier, offer_stage);
CREATE INDEX IF NOT EXISTS idx_offers_expiry ON dispatch_offers(offer_stage, expires_epoch_ms);
CREATE INDEX IF NOT EXISTS idx_queue_ready ON dispatch_work_queue(ticket_stage, available_at_epoch_ms);
CREATE INDEX IF NOT EXISTS idx_history_parcel ON parcel_stage_history(parcel_identifier, recorded_epoch_ms);
CREATE INDEX IF NOT EXISTS idx_fleet_presence ON courier_fleet(presence_state, last_beacon_epoch_ms);
`;

export function openLedgerDatabase(ledgerFilePath) {
  if (ledgerFilePath !== ':memory:') {
    mkdirSync(dirname(ledgerFilePath), { recursive: true });
  }

  const ledgerConnection = new DatabaseSync(ledgerFilePath);
  ledgerConnection.exec('PRAGMA journal_mode = WAL;');
  ledgerConnection.exec('PRAGMA synchronous = NORMAL;');
  ledgerConnection.exec('PRAGMA busy_timeout = 5000;');
  ledgerConnection.exec('PRAGMA foreign_keys = ON;');
  ledgerConnection.exec(SCHEMA_MIGRATION_SQL);

  let nestedTransactionDepth = 0;

  function runAtomicTransaction(transactionRoutine) {
    if (nestedTransactionDepth > 0) {
      return transactionRoutine();
    }
    ledgerConnection.exec('BEGIN IMMEDIATE;');
    nestedTransactionDepth += 1;
    try {
      const routineOutcome = transactionRoutine();
      ledgerConnection.exec('COMMIT;');
      return routineOutcome;
    } catch (caughtTransactionFailure) {
      ledgerConnection.exec('ROLLBACK;');
      throw caughtTransactionFailure;
    } finally {
      nestedTransactionDepth -= 1;
    }
  }

  return {
    connection: ledgerConnection,
    runAtomicTransaction,
    closeLedger: () => ledgerConnection.close(),
  };
}
