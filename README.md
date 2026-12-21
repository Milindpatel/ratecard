# ratecard

**A usage-based billing engine in TypeScript and PostgreSQL.** Ratecard does what Stripe Billing, Orb or Metronome do at their core. It takes in raw usage events (idempotently), turns them into billable quantities with configurable meters, prices them with versioned plans (per-unit, graduated, volume and package pricing), prorates mid-period plan changes, applies prepaid credits and tax, and closes each billing period into an immutable, gap-free-numbered invoice. Usage that arrives after a period was invoiced is never lost and never rewrites history. It shows up as a correction on the next invoice. A pure, property-tested rating core sits underneath a Fastify API, a `SKIP LOCKED` job worker, and a React console that shows a live draft invoice for every customer.

## Features

- **Idempotent event ingestion.** Batches of up to 1,000 events are deduplicated on `(customer, eventId)`. If a retry sends an identical payload, it counts as a duplicate. If an id is reused with a _different_ payload, the event is rejected as an idempotency conflict. Each event is validated on its own (schema, unknown customer, late window, future skew, numeric values for the meters it feeds), so one bad event never fails the batch.
- **Meters:** `sum`, `count`, `max`, `unique_count` and `latest` over any event property, with property-equality filters (e.g. tokens where `model = large`). Aggregation runs in SQL. A property test checks it against an in-memory reference implementation on random event streams.
- **Pricing models:** flat recurring fees, `per_unit` (with included units), `graduated` tiers (with per-tier flat fees), `volume` tiers and `package` pricing. Maths uses exact decimals, so sub-cent unit prices like `$0.0000025/token` come out right. Each line is rounded once, half-even, to the currency's minor unit.
- **Immutable plan versions.** Changing prices publishes a new version, and invoices can always be re-rated against exactly the prices that were in force.
- **Mid-period plan changes with proration.** The period is split into segments. Flat fees, included units, tier bounds and tier flat fees all scale with each segment's share of the period, so switching plans can't be used to reset a free tier.
- **Calendar-correct billing periods.** Month-end anchors clamp without drifting (Jan 31 → Feb 28 → Mar 31), and yearly plans handle Feb 29.
- **Prepaid credits** are consumed soonest-expiring first, never beyond what is owed, and exactly once under concurrency. A negative balance (from corrections) carries forward as a new credit.
- **Late usage corrections.** Finalized invoices are immutable. Late events within the window are re-rated against the original plan versions, and the difference is billed on the next invoice with a link back to the source.
- **Period close worker.** A scheduler enqueues one deduplicated job per due period, and workers claim jobs with `FOR UPDATE SKIP LOCKED`. The worker has leases, exponential backoff and a dead-letter state. It catches up on missed periods in order, and invoice numbers stay gap-free across any number of workers.
- **Live draft invoices:** `GET /v1/subscriptions/:id/preview` runs the exact code path used at finalization.
- **Operator console** (React + Vite). It shows customers, the plan-phase timeline for the current period, the live draft invoice, daily usage per meter, invoice history with corrections, and credit balances.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    P[Product backends] -->|POST /v1/events| API
    O[Operator console<br/>React + Vite] -->|REST| API
  end

  subgraph API[Fastify API]
    ING[Ingest<br/>validate · dedupe · hash]
    CAT[Catalog<br/>meters · plan versions]
    SUB[Subscriptions<br/>phases · plan changes]
    PRE[Invoice preview]
  end

  subgraph Core["@ratecard/core (pure)"]
    RATE[rateUsage<br/>per_unit · graduated · volume · package]
    PER[periods & proration]
    INV[computeInvoice<br/>credits · tax · corrections]
  end

  subgraph Worker[Period-close worker ×N]
    SCH[scheduleDuePeriods] --> Q[(jobs<br/>SKIP LOCKED)]
    Q --> FIN[finalizePeriod<br/>one transaction]
  end

  ING --> DB[(PostgreSQL<br/>usage_events · invoices<br/>credit_grants · counters)]
  CAT --> DB
  SUB --> DB
  PRE --> Core
  FIN --> Core
  PRE -->|SQL aggregation| DB
  FIN -->|lock sub · number · apply credits · advance| DB
```

**Finalizing a period** happens in a single transaction that holds the subscription's row lock:

1. Re-check that the period is still the current one. A duplicate or retried job becomes a no-op.
2. Split the period into plan segments and aggregate every meter each segment needs, in SQL.
3. Re-rate recent finalized invoices to find late-usage corrections.
4. Lock the customer's credit grants and run the pure `computeInvoice`.
5. Take the next number from `invoice_counters`. The row lock plus rollback-on-failure keeps numbering gap-free.
6. Insert the invoice, debit credits, record corrections, then advance or cancel the subscription. If the next period is already due, the worker enqueues it right away.

### Repository layout

```
packages/core   pure rating engine: money, pricing, periods, meters, invoice (no I/O)
apps/api        Fastify API, SQL migrations, services, job queue + worker, seed script
apps/web        React operator console
```

## Tech stack

TypeScript 6 · Node.js 22 · Fastify 5 · PostgreSQL 16+ (`pg`) · Zod 4 · decimal.js · React 19 + Vite 8 · Vitest 5 + fast-check (property tests) · ESLint 10 + typescript-eslint · Prettier · Docker Compose · GitHub Actions

## Quick start

### With Docker

```bash
cp .env.example .env
docker compose up --build -d          # postgres + api (serves the console) + worker
docker compose run --rm seed          # demo customers, a month of usage, invoices
open http://localhost:3000            # sign in with the API_KEY value from .env.example
```

### Without Docker (Node 22.12+ and a local PostgreSQL)

```bash
npm install
createdb ratecard && createdb ratecard_test     # or point DATABASE_URL elsewhere
set -a && source .env.example && set +a   # DATABASE_URL, API_KEY, …
npm run build
npm run db:migrate
npm run seed
node apps/api/dist/server.js          # API + console on http://localhost:3000
node apps/api/dist/worker-main.js     # in a second terminal
```

For development with hot reload, use `npm run dev:api`, `npm run dev:worker` and `npm run dev:web` (Vite on :5173, proxying `/v1` to the API).

### Try the API

```bash
set -a && source .env.example && set +a
KEY="x-api-key: $API_KEY"
curl -s localhost:3000/v1/events -H "$KEY" -H 'content-type: application/json' -d '{
  "events": [{ "eventId": "req-001", "customerId": "acme", "eventName": "llm.request",
               "timestamp": "'"$(date -u +%FT%TZ)"'", "properties": { "tokens": 1200, "model": "large" } }]
}'
# -> {"accepted":1,"duplicates":0,"rejected":[]}   (send it again -> duplicates: 1)

SUB=$(curl -s localhost:3000/v1/customers -H "$KEY" | jq -r '.data[] | select(.externalId=="acme") | .subscriptionId')
curl -s localhost:3000/v1/subscriptions/$SUB/preview -H "$KEY" | jq '.lines[] | {description, amountMinor}'
```

| Endpoint                                                          | Purpose                                                  |
| ----------------------------------------------------------------- | -------------------------------------------------------- |
| `POST /v1/customers`, `GET /v1/customers[/:id]`                   | Customers (by id or external id) with their current plan |
| `POST /v1/meters`, `GET /v1/meters`                               | Meter definitions                                        |
| `POST /v1/plans`, `POST /v1/plans/:key/versions`, `GET /v1/plans` | Plans and immutable price versions                       |
| `POST /v1/subscriptions`, `GET /v1/subscriptions/:id`             | Subscribe (optionally backdated within the late window)  |
| `POST /v1/subscriptions/:id/change-plan`                          | Prorated upgrade/downgrade, now or scheduled             |
| `POST /v1/subscriptions/:id/cancel`                               | Cancel at period end                                     |
| `GET /v1/subscriptions/:id/preview`                               | Live draft invoice for the current period                |
| `POST /v1/events`                                                 | Batch ingest (≤1,000), per-event results                 |
| `GET /v1/customers/:id/usage?meter&from&to&granularity`           | Usage time series (hour/day)                             |
| `GET /v1/invoices?customerId=`, `GET /v1/invoices/:id-or-number`  | Finalized invoices, credit applications and corrections  |
| `POST /v1/credit-grants`, `GET /v1/customers/:id/credit-grants`   | Prepaid credits                                          |
| `POST /v1/admin/schedule`, `GET /v1/admin/jobs`                   | Trigger period scheduling, inspect the queue             |

## Testing

```bash
npm run lint          # eslint + prettier --check
npm run typecheck
npm test              # all workspaces
npm run test:unit     # core only: no database needed
npm run test:integration   # API + worker against TEST_DATABASE_URL (schema is reset per file)
```

There are 67 tests:

- **Core (38):** unit tests for every pricing model, rounding, period clamping, proration and credit ordering. Property tests (fast-check) check that graduated pricing is monotonic, that tier quantities sum to the total, that periods tile time with no gaps, that invoices always add up with credits never exceeding what is owed, and that splitting a period never undercharges.
- **API (26):** run against real PostgreSQL. They cover the full lifecycle with exact amounts (preview == finalized invoice), proration across an upgrade, credits across periods, late-usage corrections, cancellation, catch-up of missed periods, and job deferral, retry, dead-lettering and lease recovery. Concurrency tests check that 6 workers racing over duplicated jobs produce exactly one invoice per period numbered 1..N, that parallel duplicate deliveries count once, and that concurrent plan changes serialize. A property test runs 60 random event streams and meters through SQL aggregation and checks the result against the reference implementation.
- **Web (3):** formatting helpers.

CI (`.github/workflows/ci.yml`) runs install, lint, build, typecheck and all tests against a PostgreSQL service container, then builds the Docker image.

## Design decisions & trade-offs

- **Pure core, I/O at the edges.** Everything that decides money lives in `@ratecard/core` and is deterministic. Preview and finalization share one code path, which is why the tests can assert that a draft equals the invoice it becomes.
- **Round once, per line.** Intermediate maths uses 50-digit decimals, and each invoice line is rounded half-even to minor units. Totals are sums of rounded lines, so an invoice always adds up exactly. The trade-off is that a per-line rounding difference of up to ½ minor unit per line is possible versus rounding the grand total.
- **Corrections instead of mutation.** Finalized invoices are legal documents. Late usage is handled by _recomputing_ recent periods and billing the delta. It doesn't track which events are "new", which makes it idempotent and immune to races between ingest and finalization. The cost is re-rating up to roughly two periods at each close. The late window (default 35 days) bounds both ingestion and correction look-back.
- **Prorated allowances.** Free tiers and tier bounds scale with segment length. This is stricter than some billing systems (which reset tiers on plan change). It prevents gaming, and splitting usage across segments can never cost less than the same usage in one period.
- **PostgreSQL as the queue.** `SKIP LOCKED` plus a dedupe key gives exactly-once _effects_. Delivery is at-least-once, so finalization is idempotent, all without adding Redis or Kafka. That's a good fit at this scale. A high-volume deployment would move ingestion onto a log (Kafka, or a commit-log broker) and pre-aggregate.
- **Gap-free numbering via a counter row.** This serializes the very end of finalization per year, which is fine for invoice volumes and much simpler than sequences (which leave gaps on rollback).
- **Single API key.** The auth model is deliberately minimal. Per-tenant keys and RBAC are on the roadmap.

## Roadmap

- Webhooks (`invoice.finalized`, `credit.depleted`) via a transactional outbox
- Spend thresholds and usage alerts that close an invoice early
- Credit burn-down forecasting in the console
- Billing for late usage after cancellation (a final "true-up" invoice)
- Pre-aggregated hourly rollups for very high event volumes
- PDF invoice rendering and a hosted invoice page
- Multi-currency price books per plan version
- Commit a lockfile and add Renovate for reproducible dependency upgrades

## License

[MIT](LICENSE)
