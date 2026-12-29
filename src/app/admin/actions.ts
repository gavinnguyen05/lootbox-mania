"use server";
// Every function here is a public POST endpoint: anyone can call it with any
// arguments, whether or not they use our UI. So each one:
//   1. checks the admin session (requireAdmin),
//   2. validates every argument at runtime,
//   3. lets the database decide the outcome (RNG, rules, limits),
//   4. returns a safe message and logs details on the server only.
// CSRF: Next.js only accepts server actions as POSTs whose Origin matches the
// site, and the session cookie is SameSite=Lax, so other sites can't trigger them.

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { serviceClient } from "@/lib/supabase/service";
import { fetchDiscordProfile } from "@/lib/discord";
import { discordMessage, type ChecklistSummary } from "@/lib/discord-message";
import { ALMOST_THERE, missingNames, progress } from "@/lib/progress";
import { CHECKLIST_RARITIES } from "@/lib/rarity";
import { rateLimited } from "@/lib/rate-limit";
import * as v from "@/lib/validate";
import type { Item, PlayerItem, RollResult, TreatResult } from "@/lib/types";
import { eventMessage, leaderboardText, treatMessage, type CandyPlayer } from "@/lib/candy";

export interface ActionResult {
  ok: boolean;
  error?: string;
  notice?: string;
}

export interface OpenResult extends ActionResult {
  results: RollResult[];
  discordText: string;
}

// Error codes raised by the SQL functions, mapped to messages for the admin.
const GAME_ERRORS: Record<string, string> = {
  NO_BOXES_LEFT: "No boxes left in this window.",
  PLAYER_ESCAPED: "This player already escaped.",
  PLAYER_INACTIVE: "This player is deactivated.",
  PLAYER_NOT_FOUND: "Player not found.",
  NO_ELIGIBLE_ITEMS: "No eligible items left. Check this player's exclusions.",
  NOTHING_TO_UNDO: "No roll to undo.",
  MANUAL_EDIT_AFTER_ROLL: "This player was edited by hand after their last roll. Undo would erase that edit, so fix it manually instead.",
  ITEM_NOT_FOUND: "Item not found.",
  PLAYER_NOT_ESCAPED: "Only escaped players can trick-or-treat.",
  NO_TREATS_LEFT: "No treats left in this window.",
  NEIGHBOR_NOT_FOUND: "That neighbor isn't set up.",
  PLAYER_ALREADY_OUT: "That player is already out, so they can't have immunity.",
  INVALID_REMAINING: "Pick a number from 1 up to one less than the players still on the island.",
  INVALID_PLAYERS: "Pick at least one player (each only once).",
  CANDY_BELOW_ZERO: "That would put someone below 0 candy. Nobody was changed.",
  LATER_CANDY_CHANGES: "Someone in that event has gained or lost candy since, so it can't be undone. Fix totals with Edit instead.",
  EVENT_NOT_FOUND: "That event doesn't exist.",
  EVENT_ALREADY_UNDONE: "That event was already undone.",
  MANUAL_EDIT_AFTER_TREAT: "Their candy was changed by hand after that treat, so it can't be undone. Fix the total instead.",
  NO_BONUS_TO_REMOVE: "This player has no bonus boxes to remove.",
  TOO_MANY_BONUS: "That's the most bonus boxes a player can hold (99).",
  INVALID_COUNT: "Invalid number.",
  PLAYER_EXISTS: "That Discord user is already a player.",
  RAFFLE_STARTED: "The raffle has started, so tickets are locked. Undo every draw (or start a new raffle) to change them.",
  RAFFLE_FINISHED: "All the draws are done.",
  NO_TICKETS: "No tickets left in the pool.",
  NO_DRAW_TO_UNDO: "No draw to undo.",
};

/** Turn any failure into a safe message. Unknown errors are logged, never shown. */
function fail(e: unknown, fallback = "Something went wrong. Try again."): ActionResult {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof v.InvalidInput) return { ok: false, error: message };
  if (message === "UNAUTHORIZED") return { ok: false, error: "Your session expired. Sign in again." };
  const code = Object.keys(GAME_ERRORS).find((k) => message.includes(k));
  if (code) return { ok: false, error: GAME_ERRORS[code] };
  console.error("[admin action]", message);
  return { ok: false, error: fallback };
}

/** Run a database function; throw its error so fail() can map it. */
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await serviceClient().rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

async function logAction(action_type: string, player_id: string | null, metadata: Record<string, unknown> = {}) {
  const { error } = await serviceClient().from("admin_actions").insert({ action_type, player_id, metadata });
  if (error) console.error("[admin log]", error.message);
}

/** Clears Next's client router cache so public pages show the change. */
function refreshPages() {
  revalidatePath("/", "layout");
}

/** Public site address for the Discord link. */
async function siteUrl() {
  const fixed = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, "");
  if (fixed) return fixed;
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  return `${host.startsWith("localhost") ? "http" : "https"}://${host}`;
}

/**
 * After a roll: which rarities this batch finished, and (when the player is
 * close) which candies they still need. Read from the database, not the browser.
 */
async function checklistSummary(playerId: string, results: RollResult[]): Promise<ChecklistSummary | undefined> {
  try {
    const db = serviceClient();
    const [itemsRes, stateRes] = await Promise.all([
      db.from("lootbox_items").select("id, name, rarity, base_probability, required, sort_order, icon_path, active"),
      db.from("player_lootbox_items").select("item_id, times_rolled, collected, excluded_by_roberts_rule, first_rolled_at").eq("player_id", playerId),
    ]);
    if (itemsRes.error || stateRes.error) throw new Error((itemsRes.error ?? stateRes.error)!.message);
    const items = itemsRes.data as Item[];
    const state = stateRes.data as PlayerItem[];
    const pr = progress(items, state);
    // A set was finished by this batch if it's full now and one of these rolls was a new candy in it.
    const completedSets = CHECKLIST_RARITIES.filter((r) =>
      pr.byRarity[r].total > 0 && pr.byRarity[r].collected === pr.byRarity[r].total &&
      results.some((x) => x.rarity === r && x.was_new_item));
    const trapped = results[results.length - 1].status === "trapped";
    const stillNeeded = trapped && pr.collected >= ALMOST_THERE ? missingNames(items, state) : [];
    return { completedSets, stillNeeded };
  } catch (e) {
    console.error("[checklistSummary]", e instanceof Error ? e.message : e);
    return undefined; // the message still works, just without the extra lines
  }
}

/**
 * Opens one or two boxes. The browser only says which player; the database
 * picks the candy (crypto-strength RNG), applies every rule, and records the
 * roll in one transaction per box. Each requestId is an idempotency key:
 * resending the same click returns the saved result instead of rolling again.
 */
export async function openBoxes(playerId: unknown, requestIds: unknown): Promise<OpenResult> {
  const results: RollResult[] = [];
  try {
    await requireAdmin();
    const player = v.uuid(playerId, "player");
    if (!Array.isArray(requestIds) || requestIds.length < 1 || requestIds.length > 2) throw new v.InvalidInput("Invalid request.");
    const ids = requestIds.map((id) => v.uuid(id, "request"));

    for (const id of ids) {
      const r = await rpc<RollResult>("open_lootbox", { p_player_id: player, p_request_id: id });
      results.push(r);
      if (r.status === "escaped") break; // nothing left to roll for
    }
    refreshPages();
    return { ok: true, results, discordText: discordMessage(results, await siteUrl(), await checklistSummary(player, results)) };
  } catch (e) {
    const err = fail(e, "Couldn't open the lootbox. Try again.");
    if (results.length) {
      refreshPages();
      const summary = await checklistSummary(results[0].player_id, results);
      return { ...err, ok: true, error: `Opened ${results.length}. ${err.error}`, results, discordText: discordMessage(results, await siteUrl(), summary) };
    }
    return { ...err, results, discordText: "" };
  }
}

export async function undoLastRoll(playerId: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    const data = await rpc<{ roll_id: number }>("undo_last_roll", { p_player_id: v.uuid(playerId, "player") });
    refreshPages();
    return { ok: true, notice: `Undid roll #${data.roll_id}.` };
  } catch (e) {
    return fail(e);
  }
}

export interface TreatActionResult extends ActionResult {
  result?: TreatResult;
  discordText?: string;
  leaderboard?: string;
}

/** Leaderboard text read straight from the database, so it's never stale. */
async function freshLeaderboard(): Promise<string | undefined> {
  const { data, error } = await serviceClient().from("players").select("id, discord_user_id, candy, candy_reached_at, active, liatao");
  if (error) {
    console.error("[leaderboard]", error.message);
    return undefined;
  }
  return leaderboardText(data as CandyPlayer[]);
}

async function treatResponse(result: TreatResult, notice?: string): Promise<TreatActionResult> {
  refreshPages();
  return {
    ok: true,
    notice,
    result,
    discordText: treatMessage(result.message, result.emoji_code, result.base_candy, result.candy),
    leaderboard: await freshLeaderboard(),
  };
}

/** Trick-or-treat at a neighbor's house. The database picks the outcome. */
export async function trickOrTreat(playerId: unknown, neighborId: unknown, requestId: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    const result = await rpc<TreatResult>("trick_or_treat", {
      p_player_id: v.uuid(playerId, "player"), p_neighbor_id: v.neighborId(neighborId), p_request_id: v.uuid(requestId, "request"),
    });
    return treatResponse(result);
  } catch (e) {
    return fail(e, "Couldn't trick-or-treat. Try again.");
  }
}

/** Cancel the player's latest treat and roll again in the same slot. */
export async function rerollTreat(playerId: unknown, requestId: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    const result = await rpc<TreatResult>("reroll_treat", { p_player_id: v.uuid(playerId, "player"), p_request_id: v.uuid(requestId, "request") });
    return treatResponse(result, "Rerolled.");
  } catch (e) {
    return fail(e, "Couldn't reroll. Try again.");
  }
}

export async function undoTreat(playerId: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    await rpc("undo_last_treat", { p_player_id: v.uuid(playerId, "player") });
    refreshPages();
    return { ok: true, notice: "Undid the last treat.", leaderboard: await freshLeaderboard() };
  } catch (e) {
    return fail(e);
  }
}

/** +1 or -1 bonus trick-or-treat. Bonus treats never expire and are used after the window's 1. */
export async function grantTreat(playerId: unknown, delta: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    const d = v.int(delta, -1, 1, "change");
    if (d === 0) throw new v.InvalidInput("Invalid change.");
    const now = await rpc<number>("admin_grant_treat", { p_player_id: v.uuid(playerId, "player"), p_delta: d });
    refreshPages();
    return { ok: true, notice: d > 0 ? `Added a bonus treat (${now} bonus).` : `Removed a bonus treat (${now} bonus).` };
  } catch (e) {
    return fail(e);
  }
}

export interface EventActionResult extends ActionResult {
  changes?: { player_id: string; from: number; to: number }[];
  discordText?: string;
  leaderboard?: string;
}

/** Give (or take) the same amount of candy to a group, all at once. Logged and undoable. */
/** boost: apply the Liatao 1.3x to boosted players' winnings (never to candy taken away). */
export async function giveCandy(playerIds: unknown, amount: unknown, name: unknown, boost: unknown = true): Promise<EventActionResult> {
  try {
    await requireAdmin();
    const ids = v.uuidList(playerIds, 100);
    const n = v.int(amount, -1000, 1000, "amount");
    if (n === 0) throw new v.InvalidInput("Enter an amount other than 0.");
    const title = typeof name === "string" ? name.trim().slice(0, 60) : "";
    const res = await rpc<{ event_id: number; players: { player_id: string; candy_before: number; candy_after: number }[] }>(
      "admin_give_candy", { p_player_ids: ids, p_amount: n, p_name: title, p_boost: boost !== false });
    const { data: rows } = await serviceClient().from("players").select("id, discord_user_id").in("id", ids);
    const discordOf = (id: string) => rows?.find((r) => r.id === id)?.discord_user_id;
    const discordIds = ids.map(discordOf).filter((x): x is string => Boolean(x));
    // Anyone who got more than the base amount was Liatao-boosted.
    const boosted = res.players
      .filter((p) => p.candy_after - p.candy_before !== n && discordOf(p.player_id))
      .map((p) => ({ id: discordOf(p.player_id)!, amount: p.candy_after - p.candy_before }));
    refreshPages();
    return {
      ok: true,
      notice: `${n > 0 ? "Gave" : "Took"} ${Math.abs(n)} candy ${n > 0 ? "to" : "from"} ${ids.length} player${ids.length === 1 ? "" : "s"}.`,
      changes: res.players.map((p) => ({ player_id: p.player_id, from: p.candy_before, to: p.candy_after })),
      discordText: eventMessage(title, n, discordIds, boosted),
      leaderboard: await freshLeaderboard(),
    };
  } catch (e) {
    return fail(e, "Couldn't give candy. Nobody was changed. Try again.");
  }
}

export async function undoCandyEvent(eventId: unknown): Promise<EventActionResult> {
  try {
    await requireAdmin();
    await rpc("admin_undo_candy_event", { p_event_id: v.int(eventId, 1, Number.MAX_SAFE_INTEGER, "event") });
    refreshPages();
    return { ok: true, notice: "Event undone. Everyone is back to their total from before it.", leaderboard: await freshLeaderboard() };
  } catch (e) {
    return fail(e);
  }
}

export interface IslandActionResult extends ActionResult {
  round?: number;
  picked?: string[];
  remaining?: string[];
}

/** Draw names until `remaining` are left. The server shuffles; those left over are out. */
export async function islandRun(remaining: unknown, requestId: unknown): Promise<IslandActionResult> {
  try {
    await requireAdmin();
    const r = await rpc<{ round: number; picked: string[]; remaining: string[] }>("island_run", {
      p_remaining: v.int(remaining, 1, 1000, "number to remain"), p_request_id: v.uuid(requestId, "request"),
    });
    refreshPages();
    return { ok: true, round: r.round, picked: r.picked, remaining: r.remaining };
  } catch (e) {
    return fail(e, "Couldn't run the draw. Try again.");
  }
}

/** Immunity for the next draw (null clears it). The draw can never leave this player over. */
export async function islandSetImmunity(playerId: unknown): Promise<IslandActionResult> {
  try {
    await requireAdmin();
    const id = playerId === null || playerId === "" ? null : v.uuid(playerId, "player");
    await rpc("island_set_immunity", { p_player_id: id });
    refreshPages();
    return { ok: true, notice: id ? "Immunity set for the next draw." : "Immunity cleared." };
  } catch (e) {
    return fail(e);
  }
}

export async function islandUndo(): Promise<IslandActionResult> {
  try {
    await requireAdmin();
    const r = await rpc<{ round: number }>("island_undo", {});
    refreshPages();
    return { ok: true, notice: `Undid round ${r.round}. Those players are back on the island.` };
  } catch (e) {
    return fail(e);
  }
}

export async function islandReset(): Promise<IslandActionResult> {
  try {
    await requireAdmin();
    await rpc("island_reset", {});
    refreshPages();
    return { ok: true, notice: "New game started. Everyone is back on the island." };
  } catch (e) {
    return fail(e);
  }
}

// ---------- Raffle ----------

export interface RaffleDraw {
  draw_id: number;
  draw_no: number;
  draws_total: number;
  player_id: string;
  candy: number;
  candy_before: number;
  reached_before: string;
  created_at: string;
  total: number;
  tickets_left: number;
  replayed: boolean;
}

export interface RaffleActionResult extends ActionResult {
  draw?: RaffleDraw;
  undone?: { draw_no: number; player_id: string; candy: number; from: number; to: number };
  leaderboard?: string;
}

/** Replace the ticket list. Only before the first draw. */
export async function raffleSetTickets(entries: unknown): Promise<RaffleActionResult> {
  try {
    await requireAdmin();
    if (!Array.isArray(entries) || entries.length > 100) throw new v.InvalidInput("Invalid ticket list.");
    const list = entries.map((e) => {
      const o = (e ?? {}) as { player_id?: unknown; tickets?: unknown };
      return { player_id: v.uuid(o.player_id, "player"), tickets: v.int(o.tickets, 1, 1000, "tickets") };
    });
    const r = await rpc<{ players: number }>("raffle_set_tickets", { p_tickets: list });
    return { ok: true, notice: `Tickets saved for ${r.players} player${r.players === 1 ? "" : "s"}.` };
  } catch (e) {
    return fail(e, "Couldn't save the tickets. Try again.");
  }
}

/** One draw. The database picks the ticket and pays the candy. */
export async function raffleDraw(requestId: unknown): Promise<RaffleActionResult> {
  try {
    await requireAdmin();
    const draw = await rpc<RaffleDraw>("raffle_draw", { p_request_id: v.uuid(requestId, "request") });
    refreshPages();
    return { ok: true, draw, leaderboard: await freshLeaderboard() };
  } catch (e) {
    return fail(e, "Couldn't draw. Try again.");
  }
}

export async function raffleUndo(): Promise<RaffleActionResult> {
  try {
    await requireAdmin();
    const undone = await rpc<RaffleActionResult["undone"]>("raffle_undo", {});
    refreshPages();
    return { ok: true, undone, notice: `Undid draw ${undone?.draw_no}. The ticket is back in the pool.`, leaderboard: await freshLeaderboard() };
  } catch (e) {
    if (e instanceof Error && e.message.includes("LATER_CANDY_CHANGES")) {
      return { ok: false, error: "That player's candy changed after the draw, so it can't be undone. Fix the total with Edit instead." };
    }
    return fail(e);
  }
}

/** Undo every draw of this raffle (tickets stay). All or nothing. */
export async function raffleResetProgress(): Promise<RaffleActionResult> {
  try {
    await requireAdmin();
    const r = await rpc<{ draws: number; candy: number }>("raffle_reset_progress", {});
    refreshPages();
    return { ok: true, notice: r.draws ? `Reset: undid ${r.draws} draw${r.draws === 1 ? "" : "s"} (${r.candy} candy taken back). Tickets are all back in the pool.` : "Nothing to reset.", leaderboard: await freshLeaderboard() };
  } catch (e) {
    if (e instanceof Error && e.message.includes("LATER_CANDY_CHANGES")) {
      return { ok: false, error: "A winner's candy changed after their draw, so the raffle can't be reset. Nothing was changed. Fix totals with Edit instead." };
    }
    return fail(e);
  }
}

export async function raffleReset(): Promise<RaffleActionResult> {
  try {
    await requireAdmin();
    await rpc("raffle_reset", {});
    refreshPages();
    return { ok: true, notice: "New raffle started. Enter the tickets." };
  } catch (e) {
    return fail(e);
  }
}

export async function setCandy(playerId: unknown, amount: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    await rpc("admin_set_candy", { p_player_id: v.uuid(playerId, "player"), p_amount: v.int(amount, 0, 100000, "candy amount") });
    refreshPages();
    return { ok: true, notice: "Candy updated.", leaderboard: await freshLeaderboard() };
  } catch (e) {
    return fail(e);
  }
}

/** +1 or -1 bonus box. Bonus boxes never expire and are used after the window's 2. */
export async function grantBox(playerId: unknown, delta: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    const d = v.int(delta, -1, 1, "change");
    if (d === 0) throw new v.InvalidInput("Invalid change.");
    const now = await rpc<number>("admin_grant_box", { p_player_id: v.uuid(playerId, "player"), p_delta: d });
    refreshPages();
    return { ok: true, notice: d > 0 ? `Added a bonus box (${now} bonus).` : `Removed a bonus box (${now} bonus).` };
  } catch (e) {
    return fail(e);
  }
}

export async function setItem(playerId: unknown, itemId: unknown, timesRolled: unknown, collected: unknown, excluded: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    await rpc("admin_set_item", {
      p_player_id: v.uuid(playerId, "player"),
      p_item_id: v.itemId(itemId),
      p_times_rolled: v.int(timesRolled, 0, 999, "copy count"),
      p_collected: v.bool(collected),
      p_excluded: v.bool(excluded),
    });
    refreshPages();
    return { ok: true, notice: "Saved." };
  } catch (e) {
    return fail(e);
  }
}

export async function resetProgress(playerId: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    await rpc("admin_reset_progress", { p_player_id: v.uuid(playerId, "player") });
    refreshPages();
    return { ok: true, notice: "Progress reset." };
  } catch (e) {
    return fail(e);
  }
}

export async function setStatus(playerId: unknown, status: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    const s = v.oneOf(status, ["trapped", "escaped"] as const, "status");
    await rpc("admin_set_status", { p_player_id: v.uuid(playerId, "player"), p_status: s });
    refreshPages();
    return { ok: true, notice: `Marked ${s}.` };
  } catch (e) {
    return fail(e);
  }
}

export async function setActive(playerId: unknown, active: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    const id = v.uuid(playerId, "player");
    const on = v.bool(active);
    const { error } = await serviceClient().from("players").update({ active: on }).eq("id", id);
    if (error) throw new Error(error.message);
    await logAction(on ? "reactivate_player" : "deactivate_player", id);
    refreshPages();
    return { ok: true, notice: on ? "Player reactivated." : "Player deactivated." };
  } catch (e) {
    return fail(e);
  }
}

function slugify(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "player";
}

export async function addPlayer(discordUserId: unknown): Promise<ActionResult> {
  try {
    await requireAdmin();
    const id = v.discordId(discordUserId);
    const db = serviceClient();

    const { data: existing } = await db.from("players").select("id").eq("discord_user_id", id).maybeSingle();
    if (existing) return { ok: false, error: "That Discord user is already a player." };

    const profile = await fetchDiscordProfile(id);

    // Readable, unique URL slug. One query for all taken slugs with this base.
    const base = slugify(profile.username);
    const { data: taken } = await db.from("players").select("slug").like("slug", `${base}%`);
    const used = new Set((taken ?? []).map((r) => r.slug));
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;

    const { data: row, error } = await db.from("players").insert({
      discord_user_id: id,
      slug,
      discord_username: profile.username,
      discord_display_name: profile.displayName,
      discord_avatar_url: profile.avatarUrl,
      profile_synced_at: new Date().toISOString(),
    }).select("id").single();
    if (error) throw new Error(error.message);

    await logAction("add_player", row.id, { discord_user_id: id, username: profile.username });
    refreshPages();
    return { ok: true, notice: `Added ${profile.displayName}.` };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("DISCORD_")) {
      console.error("[addPlayer]", e.message);
      return { ok: false, error: "Couldn't load that Discord profile. Check the ID and that the bot is in the server." };
    }
    return fail(e);
  }
}

/**
 * Adds a trick-or-treat-only player: on the candy leaderboard and Events tab,
 * never on the public site or Candy Island. Name and avatar come from Discord.
 */
export async function addTreatPlayer(discordUserId: unknown, candy: unknown): Promise<TreatActionResult> {
  try {
    await requireAdmin();
    const id = v.discordId(discordUserId);
    const start = v.int(candy, 0, 100000, "starting candy");
    const db = serviceClient();

    const { data: existing } = await db.from("players").select("id").eq("discord_user_id", id).maybeSingle();
    if (existing) return { ok: false, error: GAME_ERRORS.PLAYER_EXISTS };

    const profile = await fetchDiscordProfile(id);
    const base = slugify(profile.username);
    const { data: taken } = await db.from("players").select("slug").like("slug", `${base}%`);
    const used = new Set((taken ?? []).map((r) => r.slug));
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;

    await rpc("admin_add_treat_player", {
      p_discord_user_id: id, p_slug: slug, p_username: profile.username,
      p_display_name: profile.displayName, p_avatar_url: profile.avatarUrl, p_candy: start,
    });
    refreshPages();
    return { ok: true, notice: `Added ${profile.displayName} for trick-or-treat.`, leaderboard: await freshLeaderboard() };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("DISCORD_")) {
      console.error("[addTreatPlayer]", e.message);
      return { ok: false, error: "Couldn't load that Discord profile. Check the ID and that the bot is in the server." };
    }
    return fail(e);
  }
}

/**
 * Refreshes names and avatars from Discord. Only runs when the admin asks,
 * never on page loads, and at most once per 30 seconds per admin.
 */
export async function syncProfiles(playerId?: unknown): Promise<ActionResult> {
  try {
    const admin = await requireAdmin();
    if (rateLimited(`sync:${admin.id}`, 1, 30_000)) return { ok: false, error: "Synced recently. Wait 30 seconds." };
    const db = serviceClient();
    let q = db.from("players").select("id, discord_user_id");
    if (playerId !== undefined) q = q.eq("id", v.uuid(playerId, "player"));
    const { data: players, error } = await q;
    if (error) throw new Error(error.message);

    let updated = 0;
    let failed = 0;
    for (const p of players ?? []) {
      try {
        const prof = await fetchDiscordProfile(p.discord_user_id);
        await db.from("players").update({
          discord_username: prof.username,
          discord_display_name: prof.displayName,
          discord_avatar_url: prof.avatarUrl,
          profile_synced_at: new Date().toISOString(),
        }).eq("id", p.id);
        updated++;
      } catch (e) {
        failed++;
        console.error("[syncProfiles]", p.discord_user_id, e instanceof Error ? e.message : e);
      }
    }
    await logAction("sync_profiles", typeof playerId === "string" ? playerId : null, { updated, failed });
    refreshPages();
    return failed
      ? { ok: updated > 0, error: `Synced ${updated}. ${failed} couldn't be loaded from Discord.` }
      : { ok: true, notice: `Synced ${updated} profile${updated === 1 ? "" : "s"}.` };
  } catch (e) {
    return fail(e);
  }
}
