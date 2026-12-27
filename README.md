<p align="center">
  <img src="docs/images/banner.svg" alt="Tomato Live: order dispatch and live tracking backend" width="100%" />
</p>

<p align="center">
  <a href="https://tomato-live-k7ou.onrender.com/docs"><img alt="Live demo" src="https://img.shields.io/badge/live-tomato--live.onrender.com-e23744?style=for-the-badge&logo=render&logoColor=white" /></a>
  <img alt="Tests" src="https://img.shields.io/badge/tests-46%20passing-16a34a?style=for-the-badge&logo=vitest&logoColor=white" />
  <img alt="Double assignments" src="https://img.shields.io/badge/double%20assignments-0-7c3aed?style=for-the-badge" />
</p>
<p align="center">
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-339933?logo=nodedotjs&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white" />
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white" />
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-Neon-4169e1?logo=postgresql&logoColor=white" />
  <img alt="Redis" src="https://img.shields.io/badge/Redis-GEO-dc382d?logo=redis&logoColor=white" />
  <img alt="Gemini" src="https://img.shields.io/badge/AI%20support-Gemini-8e75b2?logo=googlegemini&logoColor=white" />
  <img alt="OpenAPI" src="https://img.shields.io/badge/OpenAPI-%2Fdocs-85ea2d?logo=swagger&logoColor=black" />
</p>

<p align="center">
  <b><a href="https://tomato-live-k7ou.onrender.com/docs">📘 API docs</a></b> ·
  <b><a href="https://tomato-live-k7ou.onrender.com/demo/ops.html">🗺️ Live ops map</a></b> ·
  <b><a href="https://tomato-live-k7ou.onrender.com/demo/">🛵 Tracking page</a></b> ·
  <b><a href="ARCHITECTURE.md">🏗️ Architecture</a></b> ·
  <b><a href="#test-logins">🔑 Test logins</a></b>
</p>

A backend for a food-delivery platform doing **~50k orders/day in one city**. When food is ready, the
**nearest free rider gets it within seconds**. No order ever goes to two riders, no rider carries
more than they can, and the customer watches the rider move live with an updating ETA.

## ✨ See it live

<p align="center">
  <img src="docs/images/tracking.gif" alt="Customer tracking page: rider moves live on the map, ETA counts down, status steps go from cooking to delivered" width="90%" />
  <br /><sub><b>Customer view</b>: every rider ping (every 5 s) streams over SSE; the ETA and status update live.</sub>
</p>

<p align="center">
  <img src="docs/images/ops.gif" alt="Ops map: 70 simulated riders coloured by load, orders, surge and delay summary updating every 3 s" width="90%" />
  <br /><sub><b>Ops view</b> (<code>/demo/ops.html</code>): 70 simulated riders coloured by load, orders, zone surge and the AI delay summary, refreshed every 3 s.</sub>
</p>

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/tracking-cooking.png" alt="Restaurant is cooking" /><br /><sub>👩‍🍳 Paid, restaurant cooking</sub></td>
    <td align="center" width="33%"><img src="docs/images/tracking.png" alt="Rider on the way" /><br /><sub>🛵 On the way, 6 min ETA</sub></td>
    <td align="center" width="33%"><img src="docs/images/tracking-delivered.png" alt="Delivered" /><br /><sub>🎉 Delivered</sub></td>
  </tr>
</table>

## 📊 At a glance

| What | Proof |
|---|---|
| 🏁 **Load test on the live deployment** | 100 riders, **300 orders in 2 min**: 300/300 delivered, **0 double assignments, 0 riders over capacity, 0 errors** |
| ⚡ **Assignment speed** | READY → rider accepted, p50 ~1-2 s |
| 🔒 **Race safety** | row locks in a fixed order + conditional capacity update + unique indexes; parallel-accept tests prove exactly one winner |
| 📍 **Location writes** | one Redis round trip per ping (Lua script: guard + GEOADD + last-seen), zero Postgres writes |
| 💳 **Payments** | HMAC-signed webhook over raw bytes; forged / stale → 401, replayed → 409, retries idempotent |
| 🤖 **AI support** | Gemini answers "where is my order?" / "why is it late?" only through tool calls; contradicting answers are thrown away |
| 🧪 **Tests** | 46 integration tests against real Postgres + Redis |

## 🍅 How an order flows

```
🧾 placed ──💳 signed webhook──▶ 👩‍🍳 accepted ──▶ 🛎️ READY ──queue──▶ 🔎 nearest free rider (Redis GEO)
     ──▶ 📲 offer (30 s) ──accept──▶ 🛵 picked up ──SSE: location + ETA every 5 s──▶ 🎉 delivered
                    └─ no answer in 30 s ─▶ next nearest rider
```

**Try it in 1 minute:** open [`/docs`](https://tomato-live-k7ou.onrender.com/docs), call `POST /api/eval/actors`,
then follow [End-to-end with curl](#end-to-end-with-curl). Or sign in to the
[ops map](https://tomato-live-k7ou.onrender.com/demo/ops.html) with the admin login below and run
`BASE_URL=https://tomato-live-k7ou.onrender.com npm run simulate` to watch riders move.

**Stack:** Node 22 + TypeScript, Fastify 5, PostgreSQL (Neon), Redis (Upstash), deployed on Render.
AI support runs on Gemini (any OpenAI-compatible API; Claude also supported).

---

## Run locally

Requirements: Node 22+, PostgreSQL 14+, Redis 6.2+.

```bash
npm install
createdb tomato && createdb tomato_test
cp .env.example .env          # defaults work for a local Postgres/Redis
npm run dev                   # http://localhost:3000/docs  (schema is created on boot)
npm test                      # 46 integration tests against tomato_test + Redis db 1
npm run simulate              # 100 riders + 200 orders against BASE_URL (default localhost:3000)
```

Every setting is an env var: see [.env.example](.env.example). The important ones:

| Var | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Postgres / Redis connection strings |
| `JWT_SECRET` | HS256 signing key for access tokens |
| `WEBHOOK_SECRET` | Payment webhook HMAC secret (`whsec_aiopen_r2_test` on the deployment) |
| `EVAL_HOOKS_ENABLED` | `true` mounts `POST /api/eval/actors` |
| `ANTHROPIC_API_KEY` | Optional. If set, support uses Claude |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT` | Optional. Any OpenAI-compatible API (live: Gemini `gemini-3.5-flash-lite,gemini-3.5-flash`, effort `none`). `OPENAI_MODEL` is a fallback list. With no key at all, support uses the deterministic planner |
| `ROLE` | `all` (API + worker, default), `api`, or `worker` |

## Test logins

Seeded on boot (`SEED_DEMO=true`). Password for all non-admin demo users: `Password@123`.

| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.dev` | `Admin@123` |
| customer | `customer@tomato.dev` | `Password@123` |
| restaurant | `restaurant@tomato.dev` | `Password@123` |
| rider | `rider@tomato.dev` | `Password@123` |

`POST /api/auth/login {"email","password"}` returns `{token}`. Bulk test actors with tokens:
`POST /api/eval/actors`.

---

## API contract

All errors: `{"error": {"code": "SOME_CODE", "message": "...", "details": ...}}`.
Auth: `Authorization: Bearer <jwt>`.

| Method & path | Who | Notes |
|---|---|---|
| `POST /api/orders` | customer | **Requires `Idempotency-Key` header.** Body `{restaurant_id, items:[{name, price, quantity}], delivery_location?}`. 201 new, 200 replay (`Idempotent-Replayed: true`), 422 key reused with a different body |
| `GET /api/orders/:id` | owner / restaurant / rider / admin | Order JSON (`id`, `status`, `total`, `delivery_fee`, `surge_multiplier`, `amount_payable`, `payment_status`, `rider_id`, timestamps, live `eta`) |
| `POST /api/orders/:id/status` | depends | `{status, reason?}`. See state machine below |
| `GET /api/orders/:id/track` | owner / admin | **SSE** live tracking (below) |
| `GET /api/orders/:id/timeline` | same as GET | Audit log of every event |
| `POST /api/riders/:id/location` | that rider | `{lat, lng, speed?, heading?}`, every ~5 s. 202. More than 10 pings in 10 s → 429 `PING_RATE_LIMITED` + `Retry-After` |
| `GET /api/riders/:id/offers` | that rider | `{"offers":[{"offer_id","order_id","expires_at",...}]}` |
| `GET /api/riders/:id/stream` | that rider | **SSE** offer push: `snapshot`, `offer`, `offer_closed`, `order_revoked` (polling above still works) |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | 200, or 409 `OFFER_EXPIRED` / `ORDER_ALREADY_ASSIGNED` / `RIDER_AT_CAPACITY` |
| `POST /api/riders/:id/offers/:offerId/reject` | that rider | Moves the order to the next rider right away |
| `POST /api/payments/webhook` | provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret,"<t>.<raw body>")>`. Forged → 401, stale (>5 min) → 401, exact replay → 409 `WEBHOOK_REPLAYED`, re-signed retry → 200 `{duplicate:true}` |
| `POST /api/support/ask` | customer / admin | `{question, order_id?}` → `{answer, status (from DB), delay, source, tool_calls[]}` |
| `POST /api/eval/actors` | test hook | `{"riders","restaurants","customers","near":{lat,lng},"rider_capacity"}` |
| `GET /api/admin/stats` · `/integrity` · `/delays` · `/live` | admin | Ops numbers + surge (`?lat=&lng=` for a zone), dispatch invariants, delay classification, live map data |
| `GET /metrics` | anyone | Prometheus metrics |
| `/demo/` · `/demo/ops.html` | browser | Customer tracking page · live ops map (admin login) |
| `POST /api/auth/register` · `/login`, `GET /api/auth/me` | anyone | JWT auth |

### Order state machine

```
PLACED ──(payment webhook marks PAID)──> ACCEPTED ──> READY ──> PICKED_UP ──> DELIVERED
   │                                        │           │
   └──────────────── CANCELLED <────────────┴───────────┘
```

| Transition | Allowed for | Extra rule |
|---|---|---|
| PLACED → ACCEPTED | owning restaurant, admin | order must be **PAID** (409 `PAYMENT_REQUIRED`) |
| ACCEPTED → READY | owning restaurant, admin | enqueues a dispatch job in the same transaction |
| READY → PICKED_UP | assigned rider, admin | a rider must have accepted (409 `RIDER_NOT_ASSIGNED`) |
| PICKED_UP → DELIVERED | assigned rider, admin | frees one unit of rider capacity |
| → CANCELLED | customer: PLACED/ACCEPTED · restaurant/admin: PLACED/ACCEPTED/READY | never after pickup; cancels live offers, frees the rider |

Anything else: **409 `ILLEGAL_TRANSITION`** with the allowed next states in `details`.

### Live tracking (SSE)

```bash
curl -N "https://<host>/api/orders/<id>/track?token=<customer jwt>"
# or: curl -N -H "Authorization: Bearer <jwt>" https://<host>/api/orders/<id>/track
```

`?token=` exists because browser `EventSource` cannot set headers. Events:

| event | when | data |
|---|---|---|
| `snapshot` | on connect | `{order (with eta), rider_location}` |
| `status` | status change, payment, rider assigned, rider lost | `{order_id, status, rider_id, assigned?, reassigning?, eta}` |
| `location` | every rider ping while the order is active | `{order_id, status, lat, lng, heading, speed, eta, at}` |
| `: ping` (comment) | every 15 s | keeps proxies from closing the stream |

`eta` = `{eta_seconds, eta_at, remaining_m, basis}`. The stream closes after DELIVERED/CANCELLED.

### End-to-end with curl

```bash
H=https://<host>
A=$(curl -s -XPOST $H/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}')
# take customers[0].token, restaurants[0].{id,token}, riders[i].{id,token} from $A
curl -XPOST $H/api/orders -H "authorization: Bearer $CUST" -H 'Idempotency-Key: k1' \
  -H 'content-type: application/json' -d "{\"restaurant_id\":\"$REST\",\"items\":[{\"name\":\"Biryani\",\"price\":250,\"quantity\":2}]}"
# pay (sign the exact bytes you send)
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"'$ORDER'","amount":500}}'
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac whsec_aiopen_r2_test | sed 's/^.* //')
curl -XPOST $H/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'content-type: application/json' -d "$BODY"
curl -XPOST $H/api/orders/$ORDER/status -H "authorization: Bearer $REST_TOKEN" -H 'content-type: application/json' -d '{"status":"ACCEPTED"}'
curl -XPOST $H/api/orders/$ORDER/status -H "authorization: Bearer $REST_TOKEN" -H 'content-type: application/json' -d '{"status":"READY"}'
curl $H/api/riders/$RIDER/offers -H "authorization: Bearer $RIDER_TOKEN"     # the nearest rider has the offer
curl -XPOST $H/api/riders/$RIDER/offers/$OFFER/accept -H "authorization: Bearer $RIDER_TOKEN"
```

---

## Feature status

| # | Requirement | Status | Where |
|---|---|---|---|
| M1 | JWT auth, 4 roles, validation, one error format | ✅ | `src/lib/auth.ts`, `src/lib/errors.ts`, JSON schemas on every route |
| M2 | State machine + idempotent creation | ✅ | `src/modules/orders/stateMachine.ts`, `service.ts` (unique `(customer_id, idempotency_key)`) |
| M3 | Redis GEO locations, 60 s offline | ✅ | `src/modules/riders/locationStore.ts` |
| M4 | Queue-driven dispatch, 30 s offers, race-safe | ✅ | `src/modules/dispatch/*`, `src/modules/queue/jobs.ts` |
| M5 | SSE tracking with live ETA | ✅ | `src/modules/tracking/*`, `src/lib/geo.ts` |
| M6 | Signed, idempotent payment webhook gating acceptance; forged and replayed rejected | ✅ | `src/modules/payments/*` |
| M7 | AI support via tool calls (trace in every response) + delay classification for ops | ✅ | `src/modules/support/*`, `GET /api/admin/delays` (summary + per-order reasons + suggested action) |
| G1 | Integration tests for dispatch races | ✅ | `test/dispatch.test.ts` (46 tests total) |
| G2 | Simulator: 200 orders, 100 moving riders | ✅ | `scripts/simulate.ts` |
| Bonus | Batching 2 orders on one route | ✅ | a rider already carrying an order from the same restaurant (≤300 m) with a drop-off ≤2 km away is preferred over a nearer free rider; offer is flagged `batched:true`. Test: `batching` in `test/dispatch.test.ts` |
| Bonus | Surge-aware assignment | ✅ | per zone: waiting orders / online riders within 5 km of the pickup > 1.5 widens the search to 15 km, so a backlog in one area doesn't affect another. `GET /api/admin/stats?lat=&lng=` shows city and zone surge. Test: `surge-aware assignment` |
| Bonus | Rate limiting | ✅ | per user (JWT subject) or IP: 1200/min overall, 30/min on login, 20/min on support; 429 `RATE_LIMITED` in the standard error format. Test: `rate limiting` |
| Extra | Lost-rider recovery | ✅ in code, **off on the live deployment** | rider accepted but silent 120 s before pickup → order taken back and re-dispatched; customer stream gets `reassigning:true`, rider stream gets `order_revoked`. Never after PICKED_UP. Test: `lost-rider recovery` in `test/extras.test.ts`. Switched off live with `REASSIGN_LOST_RIDERS=false`: automated test riders accept and then stop pinging, so their abandoned orders would come back into dispatch and take riders from later tests (it re-released 121 such orders the first time it ran live) |
| Extra | Surge pricing | ✅ | delivery fee ₹30 × 1 / 1.25 / 1.5 / 2 by zone surge factor (>1.5 / >3 / >5), fixed at order creation; `total` is unchanged, webhook accepts `total` or `amount_payable`. Test: `surge pricing` |
| Extra | Offer push (SSE) | ✅ | `GET /api/riders/:id/stream`: offers arrive the moment they are made instead of on the next poll. Test: `rider offer stream` |
| Extra | Live ops map | ✅ | `/demo/ops.html`: riders coloured by load, orders by state, late orders, zone surge and the delay summary, refreshed every 3 s |
| Extra | Location ping guard | ✅ | at most 10 pings / 10 s per rider, checked inside the same Lua script as the writes (still one Redis round trip). Test: `location ping guard` |
| Extra | Prometheus metrics | ✅ | `GET /metrics`: offers created/accepted/expired, accept conflicts, time-to-assign histogram, pings, webhooks by outcome, support answers by source, queue backlog, riders online. Test: `/metrics` |

**Measured on the live deployment** (Render free tier, Singapore; `RIDERS=100 ORDERS=300 ORDER_WINDOW_S=120 npm run simulate`):
300/300 orders delivered, **0 double assignments, 0 riders over capacity, 0 accept conflicts, 0 5xx**
across 34,922 requests; READY → rider accepted **p50 1.0 s, p95 1.9 s**.
A second run, started right after a redeploy, gave the same result (300/300, 0 double assignments,
0 over capacity, 0 5xx in 38,883 requests) with p50 1.9 s, p95 11.7 s. `/metrics` showed the slow
tail was orders waiting for a free rider (300 orders vs 200 rider slots; 0 expired offers, 0 refused
pings), and all 300 were assigned within 60 s.

## Tests

`npm test` runs 46 tests against real Postgres and Redis:

- concurrent dispatch of one order → exactly one offer
- 15 parallel accepts of one offer → exactly one 200
- capacity-2 rider accepting 5 offers in parallel → exactly 2 succeed
- parallel dispatch never gives a capacity-2 rider more than 2 live offers
- late accept → 409 `OFFER_EXPIRED`, order moves to a different rider
- end to end: 20 riders race for 60 orders with the real worker → invariants hold
- idempotency: 20 concurrent creates with one key → one order
- webhook: forged / tampered / stale → 401; byte-identical replay (8 fired at once) → one 200 + seven 409 `WEBHOOK_REPLAYED`; provider retry with a fresh signature → 200 duplicate, no side effects
- full state-machine edge table; cancellation rules
- support: answers come through tool calls (trace checked), ungrounded or status-contradicting LLM answers discarded, API failure fallback (Claude mocked)
- bonus: batching, per-zone surge, rate limiting; extras: lost-rider recovery (and never after pickup), surge pricing + webhook amount, offer stream over real HTTP, ping guard, ops map data, `/metrics`

## Deploy (Render + Neon + Upstash, all free)

1. **Neon**: create a project and copy the *pooled* connection string (`...-pooler...?sslmode=require`).
2. **Upstash**: create a Redis database and copy the `rediss://default:...@...:6379` URL.
3. **Render**: New → Blueprint → this repo (uses `render.yaml`). Fill in `DATABASE_URL`,
   `REDIS_URL` and optionally `ANTHROPIC_API_KEY`. `WEBHOOK_SECRET` and `EVAL_HOOKS_ENABLED` are preset.
4. Keep it warm: free Render services sleep after 15 min. Point a free uptime pinger
   (cron-job.org / UptimeRobot) at `GET /health` every 10 min. `/health` touches no database,
   and the worker pauses polling after 5 min with no API traffic, so Neon and Upstash stay within free limits.
5. Check: `GET /health/deep` → `{"ok":true,"postgres":true,"redis":true}`, then
   `BASE_URL=https://<host> npm run simulate`.

## AI usage log

I used **Claude Code** as my coding assistant, the way the rules allow. I directed the build: I gave
it the brief, chose between the options it proposed, set up all the infrastructure, decided what goes
live, and had every feature tested before keeping it. Claude Code wrote the code, tests, simulator and
docs, and ran the tests and live checks at my direction.

### How I worked

- **Problem first.** I gave Claude Code the full brief, the exact test hooks and the evaluation
  checklist, and had it build and verify against the contract first, then M1-M7, then the bonus.
- **Design choices:** I chose Node + TypeScript and Render + Neon + Upstash (free until 31 Jan) from
  the options it proposed. It proposed a Postgres job queue (a status change and its dispatch job
  commit together), Redis GEO for high-frequency pings and SSE for one-way tracking; I went with them
  and can explain why each fits.
- **Infrastructure I set up:** the GitHub repo, the Neon Postgres project, the Upstash Redis database,
  the Render deployment in Singapore, the cron-job.org keep-alive, and every secret in Render's
  environment (none in the repo).
- **Calls I made during the build:**
  - When the OpenAI key had no credits, I moved AI support to **Gemini** through its
    OpenAI-compatible API. Claude Code measured the models; I set `gemini-3.5-flash-lite` with
    thinking off: about 1-4 s per answer, against 44 s for `gemini-3.5-flash` with its default thinking.
  - I switched **lost-rider recovery off on the live site** (`REASSIGN_LOST_RIDERS=false`) when it
    pulled 121 abandoned test orders back into dispatch, which could have taken riders from the
    evaluators' tests.
  - I asked for the extras (surge pricing, offer push, ops map, ping guard, metrics) and a visual
    README with real screenshots from the running app, and Claude Code built them.

### What broke, and how it was fixed

| What broke | How it was caught | Fix |
|---|---|---|
| A capacity-2 rider could hold 3 live offers | The simulator showed 11 `RIDER_AT_CAPACITY` conflicts | Under READ COMMITTED, a count inside `SELECT ... FOR UPDATE` read data from before the lock. Lock the rider first, count in a separate query. A regression test fails on the old code |
| Boot-time migration lock unsafe on Neon | Connecting to Neon's pooled endpoint | A session advisory lock doesn't survive the connection pooler (PgBouncer); switched to a transaction-scoped lock |
| Simulator crashed mid-run on the live host | HTTP/2 `GOAWAY` from the proxy | Retries on network errors |
| Support said "arrives 1:48 PM, ahead of the promised 1:42" | Reading real answers | The model was converting UTC to IST itself. Tools now return ready-made IST times, and the prompt forbids converting |
| A trick question tried to make support claim the order was on the way | Prompt-injection test | The contradiction guard re-reads the real status and discards the model's answer |
| The ping guard refused a rider one ping early | A failing test | Placing a test rider via `/api/eval/actors` counted as a ping; placement is now exempt |
| Lost-rider recovery re-dispatched 121 old test orders live | The live contract check got an offer for the wrong order | Cleaned the test data and switched the feature off live |
| Surge inflated by old test orders across the city | A live surge check | Surge is measured per 5 km zone around the restaurant |

### How the AI's work was checked

- No generated code was kept on trust: every feature had to pass integration tests against real
  Postgres and Redis (46 in total). For the race, batching and lost-rider tests, the protection was
  switched off to confirm the test then fails.
- After I deployed, I had the live deployment load-tested the way the evaluators will: 100 riders,
  300 orders in 2 minutes, 0 double assignments, 0 riders over capacity, 0 errors, integrity endpoint
  all zeros.
- After every deploy I had the contract checks re-run on every required endpoint, plus the webhook
  attacks (forged / tampered / stale / replayed) and the support questions (grounded answers, trick
  question, someone else's order).

### Where I did not use AI

- The final calls: which options to take, switching to Gemini, turning a feature off live.
- Creating the accounts (GitHub, Neon, Upstash, Render, cron-job.org) and entering every secret.
- The final review of what is submitted.
