-- Non-destructive bootstrap schema. Safe to run on every startup.
-- This creates missing tables but deliberately never drops existing data.
create table if not exists agents (
  id text primary key,
  budget bigint not null check (budget >= 0),
  held bigint not null default 0 check (held >= 0),
  spent bigint not null default 0 check (spent >= 0),
  max_per_minute int not null,
  window_start timestamptz not null default clock_timestamp(),
  window_count int not null default 0,
  key_hash text unique,
  stopped boolean not null default false
  -- Do not constrain held + spent to budget: provider overcharges must remain visible.
);

-- Remove the legacy aggregate cap if this database was initialized by an older
-- Tollgate version. Individual non-negative checks remain in place.
do $migration$
declare legacy record;
begin
  for legacy in
    select conname
    from pg_constraint
    where conrelid = 'agents'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%held%'
      and pg_get_constraintdef(oid) ilike '%spent%'
      and pg_get_constraintdef(oid) ilike '%budget%'
  loop
    execute format('alter table agents drop constraint %I', legacy.conname);
  end loop;
end;
$migration$;

create table if not exists allowed (
  agent_id text references agents,
  recipient text,
  primary key (agent_id, recipient)
);
create table if not exists intents (
  id text primary key,
  agent_id text not null references agents,
  request_key text not null,
  recipient text not null,
  amount bigint not null check (amount > 0),
  state text not null check (state in ('held','sending','settled','released','denied')),
  reason text,
  actual bigint check (actual is null or actual >= 0),
  kind text not null default 'payment' check (kind in ('payment','model')),
  response jsonb,
  overhead_ms double precision,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (agent_id, request_key)
);
create table if not exists events (
  seq bigserial primary key,
  intent_id text not null,
  state text not null,
  at timestamptz not null default clock_timestamp()
);
