# Architecture

One deployable (a Node process) with clear modules. The API and the dispatch worker share
nothing in memory that matters for correctness, so `ROLE=api` and `ROLE=worker` can run as
separate, horizontally scaled processes without code changes.

```mermaid
flowchart LR
  C[Customer app] -->|REST + SSE| API
  R[Restaurant app] -->|REST| API
  D[Rider app] -->|ping every 5 s / poll offers / accept| API
  P[Payment provider] -->|signed webhook| API

  subgraph APP["Node process (ROLE=all)"]
    API[Fastify API<br/>auth · validation · /docs]
    BUS[(in-process<br/>event bus)]
    W[Dispatch worker<br/>N loops, SKIP LOCKED]
    SW[Offline sweeper<br/>+ reconciler]
    AI[Support agent<br/>tool calls]
  end

  API -- orders, offers, payments,<br/>jobs (same tx) --> PG[(PostgreSQL<br/>Neon)]
  API -- GEOADD / ZADD / HSET<br/>one pipelined round trip --> RD[(Redis<br/>Upstash)]
  W -- claim jobs, lock rows --> PG
  W -- GEOSEARCH nearest --> RD
  SW --> RD
  API --> BUS -->|status / location / eta| C
  AI -->|messages + tools| CL["LLM API<br/>Gemini (live) or Claude"]
  AI --> PG
```

## Modules

| Module | Responsibility |
|---|---|
| `lib/` | config, DB pool + `tx()`, Redis keys, JWT/roles, error format, geo/ETA math, event bus, idle tracking |
| `modules/auth` | register / login / me |
| `modules/orders` | idempotent create, state machine (`stateMachine.ts` is a pure function), timeline |
| `modules/queue` | Postgres job queue: enqueue (dedupe), claim (`FOR UPDATE SKIP LOCKED`), retry, dead-letter |
| `modules/dispatch` | candidate search, offer creation, accept/reject, expiry, reconciler, worker loop |
| `modules/riders` | location ingestion (Redis only), offers endpoints |
| `modules/tracking` | SSE endpoint; pushes rider location + ETA to subscribers |
| `modules/payments` | HMAC verification on the raw body, idempotent processing |
| `modules/support` | Claude tool-use loop, deterministic delay classifier, rules fallback |
| `modules/admin`, `modules/eval` | ops endpoints, grader test hook |

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "role=restaurant"
  users ||--o| customers : "role=customer"
  users ||--o| riders : "role=rider"
  orders }o--|| users : customer_id
  orders }o--|| restaurants : restaurant_id
  orders }o--o| riders : rider_id
  offers }o--|| orders : order_id
  offers }o--|| riders : rider_id
  order_events }o--|| orders : order_id
  payment_events }o--o| orders : order_id
```

| Table | Key columns | Invariants enforced by the database |
|---|---|---|
| `users` | id, role, email, password_hash (scrypt) | role ∈ 4 roles, unique email |
| `riders` | capacity, active_orders, is_online | **CHECK 0 ≤ active_orders ≤ capacity** |
| `orders` | status, payment_status, total, pickup/dropoff, promised_at, per-step timestamps | **UNIQUE (customer_id, idempotency_key)**, status enum |
| `offers` | order_id, rider_id, status, expires_at | **UNIQUE (order_id) WHERE status='PENDING'** and **UNIQUE (order_id) WHERE status='ACCEPTED'** |
| `jobs` | type, payload, run_at, locked_until, dedupe_key, rerun, dead | UNIQUE dedupe_key (one live dispatch job per order) |
| `payment_events` | event_id PK, outcome | PK on the provider event id = exactly-once processing |
| `order_events` | order_id, type, data | append-only audit trail (feeds timeline, support, delay analysis) |

Redis (hot, high-frequency, disposable):

| Key | Type | Use |
|---|---|---|
| `riders:geo` | GEO | `GEOSEARCH ... BYRADIUS ... ASC WITHDIST` nearest online riders |
| `riders:seen` | ZSET (score = last ping ms) | offline detection by range query |
| `rider:<id>:loc` | HASH, 1 h TTL | latest lat/lng/speed/heading for tracking and ETA |
| `rider:<id>:orders` | SET | which orders a ping should be broadcast to |

## Order lifecycle and dispatch

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API
  participant PG as Postgres
  participant W as Worker
  participant RD as Redis
  participant Rider
  Rest->>API: POST status READY
  API->>PG: BEGIN · lock order · status=READY · INSERT job(dispatch) · COMMIT
  W->>PG: claim job (SKIP LOCKED)
  W->>RD: GEOSEARCH 3 km → 6 km → 10 km (+15 km when the pickup's zone is surging), filter by last-seen
  W->>PG: riders' capacity + pending offers, skip riders who declined this order
  W->>PG: BEGIN · lock order · lock rider · recount · INSERT offer(expires +30 s) · INSERT job(offer_timeout) · COMMIT
  Rider->>API: GET offers → POST accept
  API->>PG: BEGIN · lock order → offer → rider · checks · rider.active_orders+1 · offer ACCEPTED · order.rider_id · COMMIT
  Note over W,PG: no accept in 30 s → offer_timeout job: PENDING→EXPIRED, re-enqueue dispatch → next rider
```

**Candidate ranking.** Nearest first by straight-line distance, with a 2 km bonus for a rider
who already carries a not-yet-picked-up order from (within 300 m of) the same restaurant whose
drop-off is within 2 km of this one: that is the **batching** bonus (two orders, one route).
A rider is eligible only if `active_orders + pending_offers < capacity`, and not if they let
this same order expire or declined it in the last 2 minutes.

**No rider free.** The dispatch job reschedules itself every 2 s until a rider frees up (a delivery
or cancellation) or the order is cancelled. A reconciler runs every 15 s and re-queues any READY
order that has no rider, no live offer and no job, a safety net against lost triggers.

### How double assignment is prevented (walkthrough Q1)

Four independent layers. Any one of them alone prevents the bug:

1. **One live offer per order.** Partial unique index `offers(order_id) WHERE PENDING`. Parallel
   workers dispatching the same order also serialize on the order row lock.
2. **Accept is a single transaction with row locks taken in a fixed order: order → offer → rider.**
   Same order in dispatch, accept and status changes, so there are no lock cycles and no deadlocks.
   Under the locks it re-checks: offer still PENDING and `expires_at > now()`, order READY with
   `rider_id IS NULL`.
3. **Capacity is taken with a conditional update:** `UPDATE riders SET active_orders = active_orders + 1
   WHERE id = $1 AND active_orders < capacity`. Zero rows updated → 409 `RIDER_AT_CAPACITY`.
4. **The schema refuses bad states anyway:** unique index `offers(order_id) WHERE ACCEPTED`, and
   `CHECK (active_orders <= capacity)`. Even a bug in layers 1-3 makes the transaction fail
   instead of writing a double assignment.

`GET /api/admin/integrity` checks these invariants against live data. A subtle bug found by the
simulator: counting a rider's pending offers in a subquery of the same `SELECT ... FOR UPDATE`
reads the pre-lock snapshot under READ COMMITTED, so two workers could both offer to a full rider.
Accept-time layer 3 still blocked the overload, but offers were wasted. Fixed by locking first and
counting in a separate statement. The regression test fails on the old code.

### Rider accepts after the timeout (walkthrough Q2)

- The deadline is `offers.expires_at`, compared with the **database clock** (`now()`) inside the
  accept transaction, so clock skew between servers doesn't matter.
- If the `offer_timeout` job already ran: the offer is EXPIRED → 409 `OFFER_EXPIRED`.
- If the job has not run yet (worker busy or paused), the accept itself notices `expires_at <= now()`,
  marks the offer EXPIRED, enqueues the next dispatch, commits, and *then* returns 409 `OFFER_EXPIRED`.
- Accept and expiry both use `UPDATE ... WHERE status = 'PENDING'` under the same row lock, so exactly
  one of them wins: the rider can never get an order that was already offered to someone else.
- That rider is skipped for this order for 2 minutes; the order goes to the next nearest rider.

### How location writes scale (walkthrough Q3)

- A ping is **one Redis round trip**: a Lua script runs the ping guard (`INCR` a per-rider counter,
  max 10 per 10 s, else 429) and then `GEOADD`, `ZADD`, `HSET`, `EXPIRE`, `SMEMBERS`, atomically.
  **Zero Postgres writes.** Postgres is touched only on the offline→online edge (`ZADD` returns 1).
  The guard protects the write path from a buggy app pinging in a loop, without costing a round trip.
- 50k orders/day needs a few thousand riders: 5,000 riders / 5 s = 1,000 writes/s, trivial for
  Redis (~100k ops/s per core). 100k riders = 20k pings/s is still one Redis; beyond that, shard
  the GEO set by city or geohash prefix and route pings by rider region.
- Offline detection is a range query on `riders:seen` (O(log N + stale)), every 10 s, not a scan.
- Nearest-rider queries filter by last-seen as well, so a rider is never offered work in the gap
  before the sweeper runs.
- Tracking fan-out happens only for orders that have subscribers, using a 3 s order cache, so a
  ping for a rider nobody is watching does no extra work.
- The API is stateless, so ingestion scales horizontally behind a load balancer. For history and
  analytics, append pings to a stream (Redis Streams / Kafka) and batch them into a column store,
  never row-by-row into Postgres.

### Rider goes silent after accepting (lost-rider recovery)

Offline after 60 s only stops *new* offers. If a rider has **accepted** an order and sent nothing for
120 s (`RIDER_LOST_SECONDS`, longer on purpose so a tunnel doesn't cost them the order) and the food
is **not picked up yet**, the worker's 15 s timer takes it back: in one transaction (order lock, then
rider lock, as everywhere) the accepted offer is cancelled, the rider's `active_orders` drops by one,
`rider_id` is cleared, a `RIDER_LOST` event is written and a dispatch job is queued. The silence is
re-checked under the lock, so a ping that arrives meanwhile wins. The customer's stream gets
`status` with `reassigning:true`; the rider's offer stream gets `order_revoked`; a late
`PICKED_UP` from the old rider is refused. After `PICKED_UP` we never reassign (the food is with
the rider): the delay report shows `RIDER_SIGNAL_LOST` for ops instead.

**Off on the live deployment** (`REASSIGN_LOST_RIDERS=false`). Automated test riders accept and then
stop pinging, so with recovery on their abandoned orders come back into dispatch and take riders from
later tests; the first time it ran live it re-released 121 such orders. In production, where riders
are real apps, it would be on.

## Realtime tracking and ETA

SSE (`GET /api/orders/:id/track`) instead of WebSocket: the traffic is one-way, works through
proxies and plain HTTP, and `EventSource` reconnects on its own. Status changes and pings publish
to an in-process bus keyed by order id. With multiple API instances, the bus swaps to Redis
pub/sub (`order:<id>` channels) behind the same `publish`/`subscribe` interface.

Riders can also get offers pushed instead of polling: `GET /api/riders/:id/stream` (SSE) sends
`offer` as soon as the offer is committed, `offer_closed` on expiry / decline / cancellation, and
`order_revoked`. It subscribes before reading its snapshot, so an offer made in between is not lost.
Polling `GET /api/riders/:id/offers` stays (the test contract uses it).

ETA (`lib/geo.ts`): road distance ≈ haversine × 1.3; speed = the rider's reported speed when
plausible (1.5-25 m/s), else 20 km/h.

| status | ETA = |
|---|---|
| PLACED | prep + 2 min + assignment buffer + restaurant→customer |
| ACCEPTED | remaining prep + 2 min assignment buffer + restaurant→customer |
| READY, no rider | 2 min assignment buffer + restaurant→customer |
| READY, rider assigned | rider→restaurant + 1 min handover + restaurant→customer |
| PICKED_UP | rider→customer |

## Payments

- Verified over the **raw body bytes** (an encapsulated content-type parser keeps them), HMAC-SHA256,
  compared with `crypto.timingSafeEqual`.
- **Replay protection, two layers.** (1) The timestamp must be within ±300 s, else 401 `STALE_TIMESTAMP`.
  (2) Every accepted signature is stored in `webhook_deliveries` (PK = `t:v1`). A byte-identical resend
  inside the window is a replay and gets 409 `WEBHOOK_REPLAYED`. Rows older than the window are pruned,
  because such a signature would fail the timestamp check anyway, so the table stays small.
- **Idempotency.** A real provider retry re-signs with a fresh timestamp, so it passes the replay check.
  The event id is the primary key of `payment_events`, so a retry returns 200 `{duplicate:true}` with no
  side effects and the provider stops retrying. Concurrent deliveries serialize on both primary keys.
- A delivery that fails (unknown order, amount mismatch) rolls back entirely, including its signature
  row, so a corrected retry is not mistaken for a replay.
- `amount` must match the order total, or total + the surge-priced delivery fee (`amount_payable`),
  in rupees or paise; otherwise 422, and nothing is recorded.

### Surge pricing

The delivery fee is ₹30 × a stepped multiplier from the pickup zone's surge factor (waiting orders /
online riders within 5 km): ×1.25 above 1.5, ×1.5 above 3, ×2 above 5. It is fixed when the order is
created (an idempotent replay returns the same price) and stored in `delivery_fee` /
`surge_multiplier`. `total` stays the food total, so the payment contract does not change.
- Payment only sets `payment_status = PAID`; `PLACED → ACCEPTED` is refused until then.
  A payment for a cancelled order is recorded as `order_cancelled_refund_due`.

## AI support

`POST /api/support/ask` runs an LLM tool-use loop: Claude (`claude-opus-5-5`) when `ANTHROPIC_API_KEY` is set,
otherwise any OpenAI-compatible API. The live deployment uses **Gemini** (`gemini-3.5-flash-lite`, falling back
to `gemini-3.5-flash`, thinking off: ~1-4 s per answer). Overloaded/rate-limited models are skipped for 60 s,
and the whole LLM conversation has a 15 s budget, after which the planner answers. Tools: `list_my_orders`, `get_order_status`, `get_rider_location`,
`get_order_timeline` and `classify_delay`. Every tool is scoped to the asking user (it goes through
the same `getOrderForUser` access check as the REST API).

Both paths answer **through tool calls**:
- **LLM path** (`source: "llm"`): Claude chooses which tools to call and writes the answer.
- **Planner path** (`source: "rules"`): used when there's no API key, on an API error or refusal, or when an
  answer fails a grounding check. It runs a fixed plan through the same tools (`list_my_orders` →
  `get_order_status` → `get_rider_location` → `classify_delay`) and composes the answer only from their outputs.
- Every response includes `tool_calls` (name, input, output) and, on fallback, `fallback_reason`.

"Never invent a status", enforced three ways:
1. The response's `status` field is read from the database, never from model text.
2. An LLM answer is used only if the model called `get_order_status` or `classify_delay` for that order.
3. Tools return ready-made IST times (`eta_time_ist`, `promised_time_ist`) and lateness comes only from
   `classify_delay`, so the model never computes times itself (it got UTC→IST conversion wrong in testing).
4. A **contradiction guard** re-reads the order and discards an LLM answer that claims a state the order
   isn't in (for example "has been delivered" while it is READY), then the planner answers instead.
   Future-tense phrasing ("will be delivered in 12 min") is allowed.

Delay classification (`support/delay.ts`) is deterministic: PAYMENT_PENDING, RESTAURANT_ACCEPT_DELAY,
KITCHEN_PREP_DELAY, NO_RIDER_AVAILABLE, RIDERS_DECLINING, RIDER_PICKUP_DELAY, RIDER_SIGNAL_LOST,
IN_TRANSIT_DELAY. Lateness compares (now + ETA) with `promised_at`. `GET /api/admin/delays` gives ops a
one-line summary, counts by reason with a suggested action for each (e.g. NO_RIDER_AVAILABLE → "add
riders / raise surge in this zone"), and every flagged order with its reasons, worst first.

## Observability

`GET /metrics` (Prometheus text format, no dependency): offers created (by `batched`), accepted,
expired, rejected, accept conflicts by code, dispatch runs with no rider, orders reassigned, pings
stored / throttled, webhooks by outcome, support answers by source, HTTP requests by route template
and status, and a **READY → accepted histogram**. Gauges (active orders by status, riders online,
queue backlog, dead jobs, open streams) are read fresh on each scrape. `/demo/ops.html` is the
human view: a live map of riders (coloured by load) and orders, zone surge and the delay summary.

## Trade-offs

| Decision | Why | Cost / what I'd change at scale |
|---|---|---|
| Postgres job queue, not BullMQ/Kafka | Job and state change commit atomically (outbox); no lost or phantom dispatches; one less moving part | Polling (250 ms) adds latency and DB load; at high volume use LISTEN/NOTIFY or a dedicated broker fed by an outbox relay |
| Sequential offers (one rider at a time) | Matches "30 s then next rider"; makes double assignment structurally impossible | Slower when riders ignore offers; could broadcast to top-3 with first-accept-wins (the same locks still make it safe) |
| Locations only in Redis | Write volume; Postgres stays small | Redis restart loses positions (riders re-appear on next ping within 5 s); no location history |
| In-process event bus | Single instance deploy, zero infra | Needs Redis pub/sub for multiple API instances (interface already isolated) |
| Straight-line × 1.3 ETA | No external routing API, deterministic | Use a routing engine (OSRM) plus historical speed by time of day |
| Surge measured per 5 km zone around the pickup (bounding-box count + GEOSEARCH) | A backlog in one area shouldn't send riders across the city | A count query per dispatch; at scale keep per-geohash counters in Redis |
| In-memory rate-limit counters | No extra Redis call per request (Upstash free tier) | With several API instances each has its own counters; use the Redis store of `@fastify/rate-limit` |
| Counters in process memory | No dependency, zero cost per event | Per instance; Prometheus scrapes each instance and sums, which is the normal model |
| Riders poll for offers, push offered too | Polling matches the required contract; `/api/riders/:id/stream` pushes offers over SSE | On mobile, use FCM/APNs so offers arrive with the app in the background |
| Free-tier hosting with idle pause | Must stay up until 31 Jan at zero cost | Cold start after idle; for production: always-on instances, separate worker processes |

## What I'd do next

Redis pub/sub bus for multi-instance (tracking and offer streams), OSRM-based ETA learning from
delivered-order history, refunds for payments on cancelled orders, broadcasting offers to the top 3
riders (first accept wins, same locks), and OpenTelemetry tracing across API → queue → worker.
