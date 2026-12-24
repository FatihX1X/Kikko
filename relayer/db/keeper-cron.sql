-- Wakes the relayer's keeper from the database, so repeating payments and
-- price orders run within a minute even where the relayer itself has no
-- timer (serverless hosting runs its own cron job once a day at most).
--
-- Needs pg_cron and pg_net, which hosted Postgres providers usually offer.
-- Apply after schema.sql, as the database owner. Safe to run again.
--
-- The call carries no secret: anyone may wake the keeper, and it can only
-- carry out what vault owners already signed.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- Every minute while some vault has a plan. Otherwise every ten minutes, for
-- the keeper's look at all vaults, which finds plans made without Kikko.
create or replace function kikko.wake_keeper(p_url text)
returns bigint
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from kikko.vaults where has_plans)
     or extract(minute from now())::integer % 10 = 0 then
    return net.http_post(
      url := p_url,
      body := '{}'::jsonb,
      headers := '{"Content-Type": "application/json"}'::jsonb,
      timeout_milliseconds := 55000
    );
  end if;
  return null;
end
$$;
revoke all on function kikko.wake_keeper(text) from public;

-- Change the address when you host your own relayer. To stop:
--   select cron.unschedule('kikko-keeper');
select cron.schedule(
  'kikko-keeper',
  '* * * * *',
  $$select kikko.wake_keeper('https://kikko-relayer.vercel.app/api/keeper')$$
);
