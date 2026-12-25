-- Idempotent schema: safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id               uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name             text NOT NULL,
  lat              double precision NOT NULL,
  lng              double precision NOT NULL,
  avg_prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE IF NOT EXISTS customers (
  id  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat double precision,
  lng double precision
);

-- Rider state that must be transactional. Live location is NOT here: it lives in Redis.
CREATE TABLE IF NOT EXISTS riders (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity      int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders int NOT NULL DEFAULT 0,
  is_online     boolean NOT NULL DEFAULT false,
  last_seen_at  timestamptz,
  -- Last line of defence: the database itself refuses to overload a rider.
  CONSTRAINT rider_within_capacity CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID')),
  items           jsonb NOT NULL,
  total           numeric(10, 2) NOT NULL CHECK (total >= 0),
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  dropoff_lat     double precision NOT NULL,
  dropoff_lng     double precision NOT NULL,
  prep_minutes    int NOT NULL DEFAULT 15,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  cancel_reason   text,
  cancelled_by    text,
  dispatch_attempts int NOT NULL DEFAULT 0,
  promised_at     timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  -- Idempotent creation: one order per (customer, Idempotency-Key), even under concurrent retries.
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key)
);
-- Surge pricing (added later; ADD COLUMN IF NOT EXISTS keeps boot-time migration idempotent).
-- `total` stays the food total that the payment webhook is checked against.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee numeric(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS surge_multiplier numeric(4, 2) NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS orders_active_status_idx ON orders (status) WHERE status NOT IN ('DELIVERED', 'CANCELLED');
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type       text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED')),
  distance_m   int,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- An order is offered to one rider at a time...
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
-- ...and can be accepted at most once. Double assignment is impossible at the storage level.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id);

-- Durable job queue (dispatch + offer timeouts). Workers claim with FOR UPDATE SKIP LOCKED.
CREATE TABLE IF NOT EXISTS jobs (
  id           bigserial PRIMARY KEY,
  type         text NOT NULL,
  payload      jsonb NOT NULL,
  dedupe_key   text,
  run_at       timestamptz NOT NULL DEFAULT now(),
  attempts     int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  rerun        boolean NOT NULL DEFAULT false,
  dead         boolean NOT NULL DEFAULT false,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe_idx ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (run_at) WHERE NOT dead;

-- Every signature we have accepted. A byte-identical resend (same t + v1) is a replay attack
-- and gets 409. Rows older than the timestamp tolerance can be pruned: such a signature would
-- be rejected as stale anyway, so the table stays small.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  signature   text PRIMARY KEY,
  event_id    text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Payment webhook events, keyed by provider event id: makes processing idempotent.
CREATE TABLE IF NOT EXISTS payment_events (
  event_id    text PRIMARY KEY,
  order_id    uuid,
  type        text NOT NULL,
  amount      numeric(10, 2),
  outcome     text NOT NULL,
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
