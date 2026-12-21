-- Kikko relayer database (Postgres, e.g. a free hosted Postgres project).
--
-- The relayer runs as several short-lived copies at once (serverless). This
-- is the state they share: activity history, the vaults the chain follower
-- watches, treasury proposals waiting for approvals, request limits, who runs
-- the background jobs, and x402 payments it settled.
--
-- Nothing here can move funds: vaults check every signature on-chain. The
-- relayer connects as `kikko_relayer`, a role that can only use this schema.
-- Apply with `psql -f relayer/db/schema.sql`, then give the role a password:
--   alter role kikko_relayer with login password '...';
-- Safe to run again.

create schema if not exists kikko;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'kikko_relayer') then
    create role kikko_relayer nologin;
  end if;
end
$$;

-- Kikko vaults and treasuries; `has_plans` marks vaults with repeating
-- payments or price orders, which the keeper looks at first.
create table if not exists kikko.vaults (
  address text primary key,
  has_plans boolean not null default false,
  added_at timestamptz not null default now()
);
create index if not exists vaults_added on kikko.vaults (added_at);
create index if not exists vaults_with_plans on kikko.vaults (address) where has_plans;

-- Activity per address, newest kept (see kikko.add_activity).
create table if not exists kikko.activity (
  address text not null,
  id text not null,
  ledger integer not null,
  at timestamptz not null,
  item jsonb not null,
  primary key (address, id)
);
create index if not exists activity_latest on kikko.activity (address, ledger desc, at desc);

-- Which treasuries a key (sha256 of its ML-DSA public key, hex) signs for.
create table if not exists kikko.treasury_members (
  key_hash text not null,
  treasury text not null,
  joined_at timestamptz not null default now(),
  primary key (key_hash, treasury)
);

-- Small values: where the chain follower is, when jobs last ran.
create table if not exists kikko.state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- One relayer copy at a time runs each background job.
create table if not exists kikko.leases (
  name text primary key,
  holder text not null,
  expires_at timestamptz not null
);

-- Request counters shared by every relayer copy.
create table if not exists kikko.rate_limits (
  key text primary key,
  hits integer not null,
  reset_at timestamptz not null
);

-- Treasury proposals. `data` is the whole proposal; the other columns are
-- copies for lookups.
create table if not exists kikko.proposals (
  id text primary key,
  treasury text not null,
  status text not null,
  approvals integer not null default 0,
  valid_until_ledger integer not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  data jsonb not null
);
create index if not exists proposals_by_treasury on kikko.proposals (treasury, created_at desc);
create index if not exists proposals_by_status on kikko.proposals (status, updated_at);

-- x402 payments the relayer settled as facilitator, so one payment is never
-- settled twice and a repeated request gets the same answer.
create table if not exists kikko.x402_payments (
  id text primary key,
  payer text not null,
  pay_to text not null,
  asset text not null,
  amount text not null,
  status text not null check (status in ('settling', 'settled', 'failed')),
  tx_hash text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists x402_by_payer on kikko.x402_payments (payer, created_at desc);
create index if not exists x402_by_age on kikko.x402_payments (created_at);

-- Adds activity rows ([{address, id, ledger, at, item}]) once each and keeps
-- the newest 100 per address.
create or replace function kikko.add_activity(p_rows jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  touched text[];
begin
  insert into kikko.activity (address, id, ledger, at, item)
  select r->>'address', r->>'id', (r->>'ledger')::integer, (r->>'at')::timestamptz, r->'item'
  from jsonb_array_elements(p_rows) as r
  on conflict (address, id) do nothing;

  select array_agg(distinct r->>'address') into touched from jsonb_array_elements(p_rows) as r;
  delete from kikko.activity a
  using (
    select address, id
    from (
      select address, id, row_number() over (partition by address order by ledger desc, at desc) as n
      from kikko.activity
      where address = any(touched)
    ) ranked
    where n > 100
  ) old
  where a.address = old.address and a.id = old.id;
end
$$;

-- Takes or renews the lease `p_name` for `p_seconds`. True when `p_holder`
-- holds it afterwards.
create or replace function kikko.take_lease(p_name text, p_holder text, p_seconds integer)
returns boolean
language sql
set search_path = ''
as $$
  with taken as (
    insert into kikko.leases as l (name, holder, expires_at)
    values (p_name, p_holder, now() + make_interval(secs => p_seconds))
    on conflict (name) do update
      set holder = excluded.holder, expires_at = excluded.expires_at
      where l.holder = excluded.holder or l.expires_at <= now()
    returning 1
  )
  select exists (select 1 from taken);
$$;

-- Counts one request for `p_key`. False once it is over `p_max` in the
-- current window of `p_window_ms`.
create or replace function kikko.hit(p_key text, p_max integer, p_window_ms integer)
returns boolean
language sql
set search_path = ''
as $$
  insert into kikko.rate_limits as r (key, hits, reset_at)
  values (p_key, 1, now() + make_interval(secs => p_window_ms / 1000.0))
  on conflict (key) do update
    set hits = case when r.reset_at <= now() then 1 else r.hits + 1 end,
        reset_at = case when r.reset_at <= now() then excluded.reset_at else r.reset_at end
  returning hits <= p_max;
$$;

-- Keeps the database small: drops finished counters and leases, old
-- finished proposals and old x402 records.
create or replace function kikko.cleanup()
returns void
language sql
set search_path = ''
as $$
  delete from kikko.rate_limits where reset_at < now() - interval '1 minute';
  delete from kikko.leases where expires_at < now() - interval '1 day';
  delete from kikko.proposals
    where status in ('executed', 'expired') and updated_at < now() - interval '90 days';
  delete from kikko.x402_payments where created_at < now() - interval '180 days';
$$;

-- Access: only the relayer role, only this schema.
revoke all on schema kikko from public;
grant usage on schema kikko to kikko_relayer;
grant select, insert, update, delete on all tables in schema kikko to kikko_relayer;
revoke all on all functions in schema kikko from public;
grant execute on all functions in schema kikko to kikko_relayer;
alter role kikko_relayer set statement_timeout = '15s';

do $$
declare
  t text;
begin
  foreach t in array array['vaults', 'activity', 'treasury_members', 'state', 'leases', 'rate_limits', 'proposals', 'x402_payments']
  loop
    execute format('alter table kikko.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'kikko' and tablename = t and policyname = 'relayer') then
      execute format('create policy relayer on kikko.%I for all to kikko_relayer using (true) with check (true)', t);
    end if;
  end loop;
end
$$;
