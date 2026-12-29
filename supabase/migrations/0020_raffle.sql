-- Lootbox Mania: candy raffle. Run after 0001-0019. Safe to run again.
--
-- Each draw picks one of the tickets still in the pool, at random (server-side,
-- crypto RNG). Its owner wins that draw's candy and the ticket leaves the pool.
-- Prizes: 19 draws of 20 candy, then a final draw of 100 (480 in all).
-- No Latiao boost. Ties on the candy board: whoever reached a total first.
-- Only the latest draw can be undone, and only if that player's candy hasn't
-- changed since. One raffle at a time; "new raffle" starts a fresh one.

create table if not exists public.raffle_meta (
  id      int primary key default 1 check (id = 1),   -- single row
  season  int not null default 1,
  prizes  int[] not null
);
insert into public.raffle_meta (id, season, prizes)
values (1, 1, array_fill(20, array[19]) || 100)
on conflict (id) do nothing;

create table if not exists public.raffle_tickets (
  season     int not null,
  player_id  uuid not null references public.players(id) on delete cascade,
  tickets    int not null check (tickets between 1 and 1000),
  primary key (season, player_id)
);

create table if not exists public.raffle_draws (
  id              bigserial primary key,
  request_id      uuid not null unique,              -- idempotency key from the admin UI
  season          int not null,
  draw_no         int not null,
  player_id       uuid not null references public.players(id) on delete cascade,
  candy           int not null,
  candy_before    int not null,
  reached_before  timestamptz not null,
  created_at      timestamptz not null default clock_timestamp(),
  undone          boolean not null default false,
  undone_at       timestamptz
);
create index if not exists raffle_draws_season on public.raffle_draws (season, draw_no) where not undone;

alter table public.raffle_meta    enable row level security;
alter table public.raffle_tickets enable row level security;
alter table public.raffle_draws   enable row level security;
revoke all on public.raffle_meta, public.raffle_tickets, public.raffle_draws from anon, authenticated;
grant all on public.raffle_meta, public.raffle_tickets, public.raffle_draws to service_role;
grant usage, select on sequence public.raffle_draws_id_seq to service_role;

-- Treat, event and set-candy undos also refuse if a raffle draw changed that player since.
create or replace function public.candy_changed_since(p_player_ids uuid[], p_since timestamptz, p_except_event bigint default null)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from treats t where t.player_id = any(p_player_ids) and not t.undone and t.created_at > p_since)
      or exists (select 1 from admin_actions a where a.player_id = any(p_player_ids) and a.action_type = 'set_candy' and a.created_at > p_since)
      or exists (select 1 from candy_events e
                 where not e.undone and e.created_at > p_since and e.id is distinct from p_except_event
                   and exists (select 1 from jsonb_array_elements(e.players) x where (x->>'player_id')::uuid = any(p_player_ids)))
      or exists (select 1 from raffle_draws r where r.player_id = any(p_player_ids) and not r.undone and r.created_at > p_since);
$$;

-- SET TICKETS: replaces the whole list for the current raffle. Only before the first draw.
-- p_tickets: [{"player_id": "...", "tickets": 11}, ...]
create or replace function public.raffle_set_tickets(p_tickets jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_season int;
  v_n int;
begin
  select season into v_season from raffle_meta where id = 1 for update;
  if exists (select 1 from raffle_draws where season = v_season and not undone) then raise exception 'RAFFLE_STARTED'; end if;
  if jsonb_typeof(p_tickets) <> 'array' or jsonb_array_length(p_tickets) > 100 then raise exception 'INVALID_PLAYERS'; end if;
  if exists (select 1 from jsonb_array_elements(p_tickets) x
             where (x->>'tickets')::int not between 1 and 1000) then raise exception 'INVALID_COUNT'; end if;
  if (select count(distinct x->>'player_id') from jsonb_array_elements(p_tickets) x) <> jsonb_array_length(p_tickets) then raise exception 'INVALID_PLAYERS'; end if;
  select count(*) into v_n from players p join jsonb_array_elements(p_tickets) x on p.id = (x->>'player_id')::uuid where p.active;
  if v_n <> jsonb_array_length(p_tickets) then raise exception 'PLAYER_NOT_FOUND'; end if;

  delete from raffle_tickets where season = v_season;
  insert into raffle_tickets (season, player_id, tickets)
  select v_season, (x->>'player_id')::uuid, (x->>'tickets')::int from jsonb_array_elements(p_tickets) x;

  insert into admin_actions (action_type, player_id, metadata)
  values ('raffle_tickets', null, jsonb_build_object('season', v_season, 'players', v_n,
          'tickets', (select coalesce(sum(tickets), 0) from raffle_tickets where season = v_season)));
  return jsonb_build_object('season', v_season, 'players', v_n);
end $$;

-- One draw's result (also used to replay a repeated request).
create or replace function public.raffle_draw_result(p_draw_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'draw_id',      d.id,
    'draw_no',      d.draw_no,
    'draws_total',  array_length(m.prizes, 1),
    'player_id',    d.player_id,
    'candy',        d.candy,
    'candy_before', d.candy_before,
    'reached_before', d.reached_before,
    'created_at',   d.created_at,
    'total',        p.candy,
    'tickets_left', (select coalesce(sum(t.tickets), 0) from raffle_tickets t where t.season = d.season)
                  - (select count(*) from raffle_draws x where x.season = d.season and not x.undone)
  )
  from raffle_draws d join raffle_meta m on m.id = 1 join players p on p.id = d.player_id
  where d.id = p_draw_id;
$$;

-- DRAW: one ticket from the pool, weighted by tickets each player still has in it.
create or replace function public.raffle_draw(p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_meta raffle_meta%rowtype;
  v_existing raffle_draws%rowtype;
  v_draw_no int;
  v_total int;
  v_pick int;
  v_acc int := 0;
  v_row record;
  v_winner uuid;
  v_prize int;
  v_player players%rowtype;
  v_id bigint;
begin
  -- One draw at a time.
  select * into v_meta from raffle_meta where id = 1 for update;

  select * into v_existing from raffle_draws where request_id = p_request_id;
  if found then return raffle_draw_result(v_existing.id) || jsonb_build_object('replayed', true); end if;

  select count(*) + 1 into v_draw_no from raffle_draws where season = v_meta.season and not undone;
  if v_draw_no > array_length(v_meta.prizes, 1) then raise exception 'RAFFLE_FINISHED'; end if;
  v_prize := v_meta.prizes[v_draw_no];

  -- Tickets still in the pool, per player (a won ticket leaves the pool).
  select coalesce(sum(left_), 0) into v_total from (
    select t.tickets - (select count(*) from raffle_draws d where d.season = t.season and d.player_id = t.player_id and not d.undone) as left_
    from raffle_tickets t join players p on p.id = t.player_id
    where t.season = v_meta.season and p.active) s;
  if v_total < 1 then raise exception 'NO_TICKETS'; end if;

  v_pick := floor(secure_random() * v_total)::int;   -- 0 .. v_total-1
  for v_row in
    select t.player_id,
           t.tickets - (select count(*) from raffle_draws d where d.season = t.season and d.player_id = t.player_id and not d.undone) as left_
    from raffle_tickets t join players p on p.id = t.player_id
    where t.season = v_meta.season and p.active
    order by t.player_id
  loop
    continue when v_row.left_ < 1;
    v_acc := v_acc + v_row.left_;
    v_winner := v_row.player_id;
    exit when v_pick < v_acc;
  end loop;

  select * into v_player from players where id = v_winner for update;

  insert into raffle_draws (request_id, season, draw_no, player_id, candy, candy_before, reached_before)
  values (p_request_id, v_meta.season, v_draw_no, v_winner, v_prize, v_player.candy, v_player.candy_reached_at)
  returning id into v_id;

  update players set candy = candy + v_prize, candy_reached_at = clock_timestamp() where id = v_winner;

  insert into admin_actions (action_type, player_id, metadata)
  values ('raffle_draw', v_winner, jsonb_build_object('season', v_meta.season, 'draw_no', v_draw_no, 'candy', v_prize));

  return raffle_draw_result(v_id) || jsonb_build_object('replayed', false);
end $$;

-- UNDO the latest draw: the candy comes back off and the ticket goes back in the pool.
create or replace function public.raffle_undo()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_season int;
  v_d raffle_draws%rowtype;
begin
  select season into v_season from raffle_meta where id = 1 for update;
  select * into v_d from raffle_draws where season = v_season and not undone order by draw_no desc limit 1;
  if not found then raise exception 'NO_DRAW_TO_UNDO'; end if;
  perform 1 from players where id = v_d.player_id for update;
  if candy_changed_since(array[v_d.player_id], v_d.created_at) then raise exception 'LATER_CANDY_CHANGES'; end if;

  update players set candy = v_d.candy_before, candy_reached_at = v_d.reached_before where id = v_d.player_id;
  update raffle_draws set undone = true, undone_at = clock_timestamp() where id = v_d.id;
  insert into admin_actions (action_type, player_id, metadata)
  values ('raffle_undo', v_d.player_id, jsonb_build_object('season', v_season, 'draw_no', v_d.draw_no, 'candy', v_d.candy));
  return jsonb_build_object('draw_no', v_d.draw_no, 'player_id', v_d.player_id, 'candy', v_d.candy,
                            'from', v_d.candy_before + v_d.candy, 'to', v_d.candy_before);
end $$;

-- NEW RAFFLE: a fresh, empty one. Past draws stay in the log; candy already won stays won.
create or replace function public.raffle_reset()
returns int language plpgsql security definer set search_path = public as $$
declare v_season int;
begin
  update raffle_meta set season = season + 1 where id = 1 returning season into v_season;
  insert into admin_actions (action_type, player_id, metadata) values ('raffle_reset', null, jsonb_build_object('season', v_season));
  return v_season;
end $$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;

-- Check: 20 prizes, 480 candy in all.
select array_length(prizes, 1) as draws, (select sum(x) from unnest(prizes) x) as total_candy from public.raffle_meta;
