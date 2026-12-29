"use client";
// Raffle: enter everyone's tickets, then draw. Each draw picks one ticket still
// in the pool (server-side, crypto RNG); its owner wins that draw's candy and
// the ticket leaves the pool. 19 draws of 20 candy, then a final draw of 100.
// No Latiao boost. Only the latest draw can be undone.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AdminPlayer, RaffleDrawRow, RaffleState } from "@/lib/types";
import { displayName } from "@/lib/names";
import { CANDY_EMOJI, leaderboardText } from "@/lib/candy";
import Avatar from "@/components/Avatar";
import RaffleStage from "./RaffleStage";
import { raffleDraw, raffleReset, raffleResetProgress, raffleSetTickets, raffleUndo, type ActionResult } from "./actions";
import RaffleDemo from "./RaffleDemo";

const TICKET_EMOJI = "🎟️";

/** Letters and numbers only, lowercased: "@Mudkip🍁" and "mudkip" match. Symbol-only names match exactly. */
function core(s: string) {
  const letters = s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return letters || s.trim(); // names like "." or "*" match exactly
}

/** Lines like "#1. @gabi - 11 🎟" (copied from Discord) → name + count. */
function parseTicketList(text: string) {
  const out: { name: string; tickets: number }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^(?:>\s*)?(?:#\d+\.?\s*)?@?(.+?)\s*[-–:]?\s*(\d+)\D*$/u);
    if (m) out.push({ name: m[1].trim(), tickets: Number(m[2]) });
  }
  return out;
}

export default function RaffleTab({ players, raffle, setFlash }: {
  players: AdminPlayer[];
  raffle: RaffleState;
  setFlash: (f: ActionResult | null) => void;
}) {
  const router = useRouter();
  const active = useMemo(() => players.filter((p) => p.active), [players]);
  const byId = useMemo(() => Object.fromEntries(players.map((p) => [p.id, p])), [players]);
  const started = raffle.draws.length > 0;

  // ---- Tickets (editable until the first draw) ----
  const [counts, setCounts] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(raffle.tickets).map(([id, n]) => [id, String(n)])));
  useEffect(() => {
    setCounts(Object.fromEntries(Object.entries(raffle.tickets).map(([id, n]) => [id, String(n)])));
  }, [raffle.tickets, raffle.season]);
  const [paste, setPaste] = useState("");
  const [unmatched, setUnmatched] = useState<string[]>([]);
  const savedKey = JSON.stringify(Object.entries(raffle.tickets).sort());
  const draftEntries = Object.entries(counts).filter(([, v]) => v.trim() !== "" && Number(v) > 0);
  const draftKey = JSON.stringify(draftEntries.map(([id, v]) => [id, Number(v)]).sort());
  const dirty = draftKey !== savedKey;
  const draftValid = draftEntries.every(([, v]) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 1000);
  const draftTotal = draftEntries.reduce((a, [, v]) => a + (Number(v) || 0), 0);
  const savedTotal = Object.values(raffle.tickets).reduce((a, b) => a + b, 0);

  function applyPaste() {
    const lines = parseTicketList(paste);
    const next: Record<string, string> = {};
    const missing: string[] = [];
    for (const { name, tickets } of lines) {
      const want = core(name);
      const p = active.find((x) => [x.discord_display_name, x.discord_username].some((s) => s && core(s) === want));
      if (p) next[p.id] = String(tickets);
      else missing.push(`${name} (${tickets})`);
    }
    setCounts(next);
    setUnmatched(missing);
  }

  // ---- Draws: server data plus results the server data hasn't caught up with yet ----
  const [local, setLocal] = useState<RaffleDrawRow[]>([]);
  useEffect(() => { setLocal((l) => l.filter((d) => !raffle.draws.some((s) => s.draw_no === d.draw_no))); }, [raffle.draws]);
  useEffect(() => { setLocal([]); }, [raffle.season]);
  const draws = useMemo(() => {
    const all = [...raffle.draws, ...local.filter((d) => !raffle.draws.some((s) => s.draw_no === d.draw_no))];
    return all.sort((a, b) => a.draw_no - b.draw_no);
  }, [raffle.draws, local]);
  const serverDrawNos = useMemo(() => new Set(raffle.draws.map((d) => d.draw_no)), [raffle.draws]);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [stageBusy, setStageBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  async function run(task: () => Promise<ActionResult>, after?: () => void) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFlash(null);
    try {
      const res = await task();
      setFlash(res);
      if (res.ok) after?.();
      router.refresh();
    } catch {
      setFlash({ ok: false, error: "Couldn't reach the server. Check your connection and try again." });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const saveTickets = () => run(() => raffleSetTickets(draftEntries.map(([player_id, v]) => ({ player_id, tickets: Number(v) }))));
  const undo = () => {
    const last = draws[draws.length - 1];
    if (!last) return;
    const who = byId[last.player_id] ? displayName(byId[last.player_id]) : "that player";
    if (!confirm(`Undo draw ${last.draw_no}? ${who} loses ${last.candy} candy and the ticket goes back in the pool.`)) return;
    run(() => raffleUndo(), () => setLocal([]));
  };
  const resetProgress = () => confirm(`Reset the raffle? All ${draws.length} draw${draws.length === 1 ? "" : "s"} get undone: winners lose that candy and every ticket goes back in the pool. Tickets stay entered.`) &&
    run(() => raffleResetProgress(), () => setLocal([]));
  const reset = () => confirm("Start a new raffle? Candy already won stays won. You'll enter tickets again.") &&
    run(() => raffleReset(), () => setLocal([]));

  // The stage calls this for each draw. Errors show on the stage and in the flash.
  const onDraw = useCallback(async (): Promise<RaffleDrawRow | null> => {
    try {
      const res = await raffleDraw(crypto.randomUUID());
      if (!res.ok || !res.draw) { setFlash(res); return null; }
      const d = res.draw;
      const row: RaffleDrawRow = { draw_no: d.draw_no, player_id: d.player_id, candy: d.candy, candy_before: d.candy_before, reached_before: d.reached_before, created_at: d.created_at };
      setLocal((l) => [...l.filter((x) => x.draw_no !== row.draw_no), row]);
      router.refresh();
      return row;
    } catch {
      setFlash({ ok: false, error: "Couldn't reach the server. Check your connection and try again." });
      return null;
    }
  }, [router, setFlash]);

  async function copy(kind: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(kind);
    setTimeout(() => setCopied((c) => (c === kind ? null : c)), 2500);
  }
  const mention = (id: string) => `<@${byId[id]?.discord_user_id ?? id}>`;
  const lastDraw = draws[draws.length - 1];
  const drawLine = (d: RaffleDrawRow) =>
    `${TICKET_EMOJI} **Draw ${d.draw_no}/${raffle.prizes.length}${d.draw_no === raffle.prizes.length ? " (FINAL)" : ""}:** ${mention(d.player_id)} wins **${d.candy} Candy** ${CANDY_EMOJI}`;
  const resultsText = [`## ${TICKET_EMOJI} __**CANDY RAFFLE RESULTS**__`, ...draws.map(drawLine)].join("\n");
  const ticketHolders = Object.keys(raffle.tickets).length;

  return (
    <div className="rf-tab">
      <div className="rf-tab-top">
        <div>
          <h2 className="isl-title">🎟️ Candy Raffle <span className="isl-game">Raffle {raffle.season}</span></h2>
          <p className="muted small">
            {raffle.prizes.length} draws: {raffle.prizes.slice(0, -1).every((x) => x === raffle.prizes[0]) ? `${raffle.prizes.length - 1} × ${raffle.prizes[0]} candy, then a final draw of ${raffle.prizes[raffle.prizes.length - 1]}` : raffle.prizes.join(", ")}
            {" "}({raffle.prizes.reduce((a, b) => a + b, 0)} total). No Latiao boost.
          </p>
        </div>
        <div className="isl-top-actions">
          <button className="btn btn-danger" disabled={busy || stageBusy || draws.length === 0} onClick={undo}>Undo last draw</button>
          <button className="btn btn-danger" disabled={busy || stageBusy || draws.length === 0} onClick={resetProgress}>Reset raffle</button>
          <button className="btn" disabled={busy || stageBusy || (draws.length === 0 && savedTotal === 0)} onClick={reset}>New raffle</button>
        </div>
      </div>

      {!started ? (
        <section className="panel rf-setup" aria-labelledby="rf-setup-h">
          <h3 id="rf-setup-h">Tickets</h3>
          <div className="rf-setup-grid">
            <div className="rf-paste">
              <label htmlFor="rf-paste">Paste the ticket leaderboard from Discord</label>
              <textarea id="rf-paste" className="input" rows={8} placeholder={"#1. @gabi - 11 🎟️\n#2. @justin - 10 🎟️"} value={paste} onChange={(e) => setPaste(e.target.value)} />
              <button className="btn btn-sm" disabled={!paste.trim()} onClick={applyPaste}>Fill in from paste</button>
              {unmatched.length > 0 && (
                <p className="error small" role="alert">
                  Not on the site: {unmatched.join(", ")}. Add them first (Trick-or-Treat → Add a trick-or-treater), then paste again.
                </p>
              )}
            </div>
            <ul className="rf-counts">
              {[...active].sort((a, b) => (Number(counts[b.id]) || 0) - (Number(counts[a.id]) || 0) || displayName(a).localeCompare(displayName(b))).map((p) => (
                <li key={p.id}>
                  <Avatar src={p.discord_avatar_url} name={displayName(p)} size={26} />
                  <label htmlFor={`rf-t-${p.id}`} className="rf-count-name">{displayName(p)}</label>
                  <input id={`rf-t-${p.id}`} className="input rf-count" type="number" inputMode="numeric" min={0} max={1000} step={1} placeholder="0"
                    value={counts[p.id] ?? ""} onChange={(e) => setCounts((c) => ({ ...c, [p.id]: e.target.value }))} />
                </li>
              ))}
            </ul>
          </div>
          <div className="rf-setup-foot">
            <span><strong>{draftTotal}</strong> tickets, {draftEntries.length} players{dirty ? " (not saved)" : ""}</span>
            <button className="btn btn-primary" disabled={busy || !dirty || !draftValid || draftEntries.length === 0} onClick={saveTickets}>Save tickets</button>
          </div>
          <p className="muted small">Tickets lock at the first draw. Save before drawing.</p>
        </section>
      ) : (
        <p className="muted small">{savedTotal} tickets from {ticketHolders} players. Tickets are locked. Undo every draw to change them.</p>
      )}

      {savedTotal > 0 && (
        <RaffleStage players={players} tickets={raffle.tickets} prizes={raffle.prizes} draws={draws}
          serverDrawNos={serverDrawNos} onDraw={onDraw} onPhase={setStageBusy} />
      )}

      <RaffleDemo />

      {draws.length > 0 && (
        <section className="panel rf-results" aria-labelledby="rf-results-h">
          <div className="discord-head">
            <h3 id="rf-results-h">Results so far</h3>
            <div className="rf-copy">
              {lastDraw && <button className="btn btn-sm" disabled={stageBusy} onClick={() => copy("last", drawLine(lastDraw))}>{copied === "last" ? "Copied" : "Copy last draw"}</button>}
              <button className="btn btn-sm" disabled={stageBusy} onClick={() => copy("all", resultsText)}>{copied === "all" ? "Copied" : "Copy all results"}</button>
              <button className="btn btn-sm btn-orange" disabled={stageBusy} onClick={() => copy("board", leaderboardText(players))}>{copied === "board" ? "Copied" : "Copy leaderboard"}</button>
            </div>
          </div>
          <ol className="rf-result-list">
            {[...draws].reverse().map((d) => (
              <li key={d.draw_no}>
                <span className="rf-recent-no">#{d.draw_no}</span>
                <span>{byId[d.player_id] ? displayName(byId[d.player_id]) : "Removed player"}</span>
                <span className="ev-plus">+{d.candy}</span>
                <span className="muted small">{d.candy_before} → {d.candy_before + d.candy}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
