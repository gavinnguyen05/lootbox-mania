-- Lootbox Mania: reset raffle progress. Run after 0020. Safe to run again.
--
-- Undoes every draw of the current raffle, newest first: winners lose the
-- candy they won and every ticket goes back in the pool. Tickets stay entered.
-- All or nothing: if any winner's candy changed since their draw (a treat,
-- an event, a hand edit), nothing is undone.

create or replace function public.raffle_reset_progress()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_season int;
  v_d raffle_draws%rowtype;
  v_n int := 0;
  v_candy int := 0;
begin
  select season into v_season from raffle_meta where id = 1 for update;
  perform 1 from players where id in (select player_id from raffle_draws where season = v_season and not undone) order by id for update;

  for v_d in select * from raffle_draws where season = v_season and not undone order by draw_no desc loop
    if candy_changed_since(array[v_d.player_id], v_d.created_at) then raise exception 'LATER_CANDY_CHANGES'; end if;
    update players set candy = v_d.candy_before, candy_reached_at = v_d.reached_before where id = v_d.player_id;
    update raffle_draws set undone = true, undone_at = clock_timestamp() where id = v_d.id;
    v_n := v_n + 1;
    v_candy := v_candy + v_d.candy;
  end loop;

  insert into admin_actions (action_type, player_id, metadata)
  values ('raffle_reset_progress', null, jsonb_build_object('season', v_season, 'draws', v_n, 'candy', v_candy));
  return jsonb_build_object('draws', v_n, 'candy', v_candy);
end $$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;

-- Check: should list the function once.
select proname from pg_proc where proname = 'raffle_reset_progress';
