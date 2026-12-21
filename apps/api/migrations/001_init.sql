-- ratecard schema. Money is stored as bigint minor units; quantities as numeric.

create table customers (
  id            uuid primary key default gen_random_uuid(),
  external_id   text not null unique,
  name          text not null,
  currency      text not null,
  tax_rate_bps  integer not null default 0 check (tax_rate_bps between 0 and 10000),
  created_at    timestamptz not null default now()
);

create table meters (
  key             text primary key,
  display_name    text not null,
  event_name      text not null,
  aggregation     text not null check (aggregation in ('sum', 'count', 'max', 'unique_count', 'latest')),
  value_property  text,
  filters         jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);
create index meters_event_name_idx on meters (event_name);

create table plans (
  key           text primary key,
  display_name  text not null,
  created_at    timestamptz not null default now()
);

-- Plan versions are immutable: changing prices publishes a new version, so invoices can always be
-- re-rated against exactly the prices that were in force.
create table plan_versions (
  id                uuid primary key default gen_random_uuid(),
  plan_key          text not null references plans (key),
  version           integer not null,
  currency          text not null,
  billing_interval  text not null check (billing_interval in ('month', 'year')),
  prices            jsonb not null,
  created_at        timestamptz not null default now(),
  unique (plan_key, version)
);

create table subscriptions (
  id                    uuid primary key default gen_random_uuid(),
  customer_id           uuid not null references customers (id),
  anchor_at             timestamptz not null,
  billing_interval      text not null check (billing_interval in ('month', 'year')),
  period_index          integer not null default 0,
  current_period_start  timestamptz not null,
  current_period_end    timestamptz not null,
  status                text not null default 'active' check (status in ('active', 'canceled')),
  cancel_at_period_end  boolean not null default false,
  canceled_at           timestamptz,
  created_at            timestamptz not null default now(),
  check (current_period_end > current_period_start)
);
create unique index subscriptions_one_active_per_customer on subscriptions (customer_id) where status = 'active';
create index subscriptions_due_idx on subscriptions (current_period_end) where status = 'active';

create table subscription_phases (
  id               uuid primary key default gen_random_uuid(),
  subscription_id  uuid not null references subscriptions (id),
  plan_version_id  uuid not null references plan_versions (id),
  starts_at        timestamptz not null,
  ends_at          timestamptz,
  check (ends_at is null or ends_at > starts_at)
);
create index subscription_phases_sub_idx on subscription_phases (subscription_id, starts_at);

create table usage_events (
  id            bigserial primary key,
  customer_id   uuid not null references customers (id),
  event_id      text not null,
  event_name    text not null,
  ts            timestamptz not null,
  properties    jsonb not null default '{}'::jsonb,
  payload_hash  text not null,
  received_at   timestamptz not null,
  unique (customer_id, event_id)
);
create index usage_events_rating_idx on usage_events (customer_id, event_name, ts);

create table invoices (
  id                uuid primary key default gen_random_uuid(),
  number            text not null unique,
  subscription_id   uuid not null references subscriptions (id),
  customer_id       uuid not null references customers (id),
  status            text not null default 'finalized' check (status in ('finalized')),
  period_start      timestamptz not null,
  period_end        timestamptz not null,
  currency          text not null,
  rated_minor       bigint not null,
  adjustments_minor bigint not null,
  subtotal_minor    bigint not null,
  credits_minor     bigint not null,
  tax_minor         bigint not null,
  total_minor       bigint not null,
  tax_rate_bps      integer not null,
  lines             jsonb not null,
  rated             jsonb not null,
  finalized_at      timestamptz not null,
  unique (subscription_id, period_start)
);
create index invoices_customer_idx on invoices (customer_id, period_start desc);

-- One row per year; the row lock taken by the increment makes numbering gap-free across workers.
create table invoice_counters (
  year        integer primary key,
  next_value  integer not null
);

create table invoice_adjustments (
  id                 uuid primary key default gen_random_uuid(),
  source_invoice_id  uuid not null references invoices (id),
  target_invoice_id  uuid not null references invoices (id),
  delta_minor        bigint not null,
  created_at         timestamptz not null
);
create index invoice_adjustments_source_idx on invoice_adjustments (source_invoice_id);

create table credit_grants (
  id                 uuid primary key default gen_random_uuid(),
  customer_id        uuid not null references customers (id),
  currency           text not null,
  amount_minor       bigint not null check (amount_minor > 0),
  remaining_minor    bigint not null check (remaining_minor >= 0 and remaining_minor <= amount_minor),
  effective_at       timestamptz not null,
  expires_at         timestamptz,
  reason             text not null,
  source_invoice_id  uuid references invoices (id),
  created_at         timestamptz not null default now(),
  check (expires_at is null or expires_at > effective_at)
);
create index credit_grants_customer_idx on credit_grants (customer_id) where remaining_minor > 0;

create table credit_applications (
  invoice_id    uuid not null references invoices (id),
  grant_id      uuid not null references credit_grants (id),
  amount_minor  bigint not null check (amount_minor > 0),
  primary key (invoice_id, grant_id)
);

create table jobs (
  id            bigserial primary key,
  kind          text not null,
  payload       jsonb not null,
  dedupe_key    text unique,
  status        text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'dead')),
  run_at        timestamptz not null,
  attempts      integer not null default 0,
  max_attempts  integer not null default 5,
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index jobs_claim_idx on jobs (run_at, id) where status in ('queued', 'running');
