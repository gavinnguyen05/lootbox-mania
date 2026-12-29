"use client";
// Raffle broadcast stage (16:9, built for 1920x1080 full screen).
// Left: the candy leaderboard. Right: the draw: a ticket shuffles through
// names, lands on the winner, holds long enough to read it out, then the
// board counts their candy up and slides everyone into their new places.
//
// The board never jumps ahead of the animation: a draw the server has made
// but the stage hasn't revealed yet is shown at its "before" values.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import Image from "next/image";
import type { AdminPlayer, RaffleDrawRow } from "@/lib/types";
import { displayName } from "@/lib/names";
import Avatar from "@/components/Avatar";

// ---- Timing (ms). Tuned so each name can be read out. ----
const SPIN_MIN = 1600;         // fast shuffle before slowing down
const SPIN_MIN_FINAL = 2600;
const FINAL_INTRO = 1800;      // "FINAL DRAW" banner before the last shuffle
const SLOW_STEPS = [110, 140, 180, 230, 300, 390, 500];  // the shuffle slowing to a stop
const REVEAL_HOLD = 3000;      // winner's name on the ticket before the board moves
const REVEAL_HOLD_FINAL = 4000;
const BOARD_MOVE = 1300;       // count-up + rows sliding (matches the CSS transition)
const VIEW_FADE = 450;        // cross-fade between the board and the ticket (matches the CSS)
const AUTO_GAP = 2600;         // pause after the board settles, in auto mode

type Phase = "idle" | "intro" | "spin" | "reveal" | "update";

export type DrawFn = () => Promise<RaffleDrawRow | null>;

/** Counts from the old number to the new one when it changes. */
function CountUp({ value, ms = BOARD_MOVE }: { value: number; ms?: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    if (a === value) return;
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - start) / ms);
      const eased = 1 - (1 - k) ** 3;
      setShown(Math.round(a + (value - a) * eased));
      if (k < 1) raf = requestAnimationFrame(tick);
      else from.current = value;
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); from.current = value; };
  }, [value, ms]);
  return <>{shown}</>;
}

function TicketIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 40" className={className} aria-hidden>
      <path d="M4 4h56v10a6 6 0 0 0 0 12v10H4V26a6 6 0 0 0 0-12z" fill="#3d8be0" stroke="#1d5fa8" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M44 6v28" stroke="#cfe3fa" strokeWidth="2" strokeDasharray="3 3" />
      <text x="27" y="24.5" textAnchor="middle" fontSize="7.5" fontWeight="700" fill="#fff" fontFamily="Arial">TICKET</text>
    </svg>
  );
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new Error("cancelled"));
  const t = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled")); }, { once: true });
});

export default function RaffleStage({ players, tickets, prizes, draws, serverDrawNos, onDraw, onPhase }: {
  players: AdminPlayer[];
  tickets: Record<string, number>;
  prizes: number[];
  /** Every draw so far, including one just made that the server data hasn't caught up with. */
  draws: RaffleDrawRow[];
  /** Draw numbers already in the server data (so players' candy includes them). */
  serverDrawNos: Set<number>;
  onDraw: DrawFn;
  /** Tells the tab when the stage is busy (locks undo etc.). */
  onPhase?: (busy: boolean) => void;
}) {
  const active = useMemo(() => players.filter((p) => p.active), [players]);
  const byId = useMemo(() => Object.fromEntries(players.map((p) => [p.id, p])), [players]);
  const [shown, setShown] = useState(draws.length);       // draws revealed on the board
  const [phase, setPhase] = useState<Phase>("idle");
  const [ticketName, setTicketName] = useState<string | null>(null);  // name on the ticket right now
  const [current, setCurrent] = useState<RaffleDrawRow | null>(null);  // the draw being revealed
  const [highlight, setHighlight] = useState<RaffleDrawRow | null>(null); // last revealed, highlighted on the board
  const [auto, setAuto] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const fsRef = useRef<HTMLDivElement>(null);
  const run = useRef<AbortController | null>(null);

  const busy = phase !== "idle";
  useEffect(() => { onPhase?.(busy); }, [busy, onPhase]);
  useEffect(() => () => run.current?.abort(), []);

  // Undo (or anything else) took draws away: show what's left.
  useEffect(() => {
    if (draws.length < shown) { setShown(draws.length); setHighlight(null); setTicketName(null); }
    else if (!busy && draws.length > shown) setShown(draws.length);
  }, [draws.length, shown, busy]);

  // ---- What the board shows: unrevealed draws at their "before" values ----
  const board = useMemo(() => {
    const rows = active.map((p) => {
      const mine = draws.filter((d) => d.player_id === p.id).sort((a, b) => a.draw_no - b.draw_no);
      const hidden = mine.filter((d) => d.draw_no > shown);
      const newestShown = mine.filter((d) => d.draw_no <= shown && !serverDrawNos.has(d.draw_no)).pop();
      let candy = p.candy, reached = p.candy_reached_at;
      if (hidden.length) { candy = hidden[0].candy_before; reached = hidden[0].reached_before; }
      else if (newestShown) { candy = newestShown.candy_before + newestShown.candy; reached = newestShown.created_at; }
      const won = mine.filter((d) => d.draw_no <= shown).length;
      return { p, candy, reached, ticketsLeft: Math.max(0, (tickets[p.id] ?? 0) - won), tickets: tickets[p.id] ?? 0 };
    });
    rows.sort((a, b) => b.candy - a.candy || a.reached.localeCompare(b.reached));
    return rows;
  }, [active, draws, shown, serverDrawNos, tickets]);
  const rankOf = useMemo(() => Object.fromEntries(board.map((r, i) => [r.p.id, i])), [board]);

  const totalTickets = Object.values(tickets).reduce((a, b) => a + b, 0);
  const ticketsLeft = totalTickets - shown;
  const totalCandy = prizes.reduce((a, b) => a + b, 0);
  const candyGiven = draws.filter((d) => d.draw_no <= shown).reduce((a, d) => a + d.candy, 0);
  const nextNo = (current?.draw_no ?? shown + 1);
  const finished = shown >= prizes.length && !busy;
  const isFinal = nextNo === prizes.length;
  const prizeNow = prizes[nextNo - 1] ?? 0;

  // Names for the shuffle: one per ticket still in the pool, so it looks like the real odds.
  const pool = useMemo(() => board.flatMap((r) => Array(r.ticketsLeft).fill(displayName(r.p)) as string[]), [board]);

  const canDraw = !busy && shown < prizes.length && ticketsLeft > 0;

  const drawNext = useCallback(async () => {
    if (!canDraw || run.current) return;
    const ctrl = new AbortController();
    run.current = ctrl;
    const s = ctrl.signal;
    setError(null);
    setHighlight(null);
    const final = shown + 1 === prizes.length;
    const names = pool.length ? pool : ["?"];
    const randomName = () => names[Math.floor(Math.random() * names.length)];
    try {
      setTicketName(null);
      if (final) { setPhase("intro"); await wait(VIEW_FADE + FINAL_INTRO, s); }
      setPhase("spin");
      if (!final) await wait(VIEW_FADE, s);
      // Start the server draw while the ticket shuffles.
      const result = onDraw();
      const started = performance.now();
      let d: RaffleDrawRow | null | undefined;
      result.then((r) => { d = r; }, () => { d = null; });
      while (d === undefined || performance.now() - started < (final ? SPIN_MIN_FINAL : SPIN_MIN)) {
        setTicketName(randomName());
        await wait(70, s);
      }
      if (!d) throw new Error("draw failed");
      setCurrent(d);
      // Slow down, landing on the winner.
      for (const ms of SLOW_STEPS) { setTicketName(randomName()); await wait(ms, s); }
      setTicketName(byId[d.player_id] ? displayName(byId[d.player_id]) : "Removed player");
      setPhase("reveal");
      await wait(final ? REVEAL_HOLD_FINAL : REVEAL_HOLD, s);
      // Back to the board, then count up and slide.
      setPhase("update");
      await wait(VIEW_FADE + 150, s);
      setShown(d.draw_no);
      setHighlight(d);
      await wait(BOARD_MOVE + 200, s);
      setPhase("idle");
      setCurrent(null);
    } catch (e) {
      if ((e as Error).message !== "cancelled") setError("The draw didn't go through. Nothing changed on the board.");
      setPhase("idle");
      setCurrent(null);
      setTicketName(null);
    } finally {
      run.current = null;
    }
  }, [canDraw, shown, prizes.length, pool, onDraw, byId]);

  // Auto mode: next draw after a pause.
  useEffect(() => {
    if (!auto || !canDraw) return;
    const t = setTimeout(drawNext, AUTO_GAP);
    return () => clearTimeout(t);
  }, [auto, canDraw, drawNext]);
  useEffect(() => { if (shown >= prizes.length) setAuto(false); }, [shown, prizes.length]);

  // Space draws (also in full screen). Ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== " " || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (!fsRef.current?.isConnected) return;
      e.preventDefault();
      drawNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawNext]);

  useEffect(() => {
    const on = () => setFullscreen(document.fullscreenElement === fsRef.current);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await fsRef.current?.requestFullscreen();
    } catch { /* not allowed here */ }
  }

  const winner = current ? byId[current.player_id] : null;
  const perCol = Math.ceil(board.length / 2);       // two columns, so rows can be big
  const ticketView = phase === "intro" || phase === "spin" || phase === "reveal";
  const lastWinner = highlight ? byId[highlight.player_id] : null;

  return (
    <section className="rf-wrap" aria-label="Raffle animation">
      <div className="rf-controls">
        <button className="btn btn-primary" disabled={!canDraw} onClick={drawNext}>
          {busy ? "Drawing..." : finished ? "All draws done" : `🎟️ Draw ${shown + 1} of ${prizes.length}`}
        </button>
        <label className="rf-auto">
          <input type="checkbox" checked={auto} disabled={finished} onChange={(e) => setAuto(e.target.checked)} />
          Auto draw (one every few seconds)
        </label>
        <button className="btn btn-sm" onClick={toggleFullscreen}>⛶ Full screen</button>
        <span className="muted small">Space draws, in full screen too.</span>
        {error && <p className="error small" role="alert">{error}</p>}
      </div>

      <div ref={fsRef} className={`rf-fs${fullscreen ? " is-full" : ""}`}>
        <div className={`rf-stage${isFinal && busy ? " final" : ""}`} style={{ "--per-col": perCol } as CSSProperties}>
          {/* ---------- Board view ---------- */}
          <div className={`rf-view rf-board-view${ticketView ? " away" : ""}`} aria-hidden={ticketView}>
            <div className="rf-topbar">
              <div className="rf-top-draw">
                {finished ? "Raffle complete" : <>Draw {Math.min(shown + 1, prizes.length)}<span>/{prizes.length}</span></>}
              </div>
              <div className="rf-top-stat">
                <TicketIcon className="rf-top-icon" />
                <span className="rf-top-num"><CountUp value={ticketsLeft} ms={600} /></span>
                <span className="rf-top-label">tickets<br />left</span>
              </div>
              <div className={`rf-top-prize${isFinal && !finished ? " jackpot" : ""}`}>
                {finished ? <>{candyGiven} candy won</> : <>{isFinal ? "Final: " : "Next: "}{prizeNow}</>}
                <Image src="/assets/lootbox-mania-logo.png" alt="" width={96} height={96} className="rf-top-candy" />
              </div>
            </div>
            <div className="rf-rows">
              {board.map((r) => {
                const rank = rankOf[r.p.id];
                const hot = highlight?.player_id === r.p.id;
                return (
                  <div key={r.p.id} className={`rf-row${hot ? " hot" : ""}${rank < 3 ? ` top${rank + 1}` : ""}`}
                    style={{ "--col": rank < perCol ? 0 : 1, "--row": rank % perCol } as CSSProperties}>
                    <span className="rf-rank">{rank + 1}</span>
                    <span className="rf-av"><Avatar src={r.p.discord_avatar_url} name={displayName(r.p)} size={128} /></span>
                    <span className="rf-name">{displayName(r.p)}</span>
                    {r.tickets > 0 && (
                      <span className={`rf-tix${r.ticketsLeft === 0 ? " empty" : ""}`}><TicketIcon className="rf-tix-icon" />{r.ticketsLeft}</span>
                    )}
                    <span className="rf-candy">
                      {hot && <span className="rf-plus">+{highlight!.candy}</span>}
                      <CountUp value={r.candy} />
                    </span>
                  </div>
                );
              })}
            </div>
            {lastWinner && highlight && (
              <p className="rf-last" key={highlight.draw_no}>
                Draw {highlight.draw_no}: <strong>{displayName(lastWinner)}</strong> +{highlight.candy}
              </p>
            )}
          </div>

          {/* ---------- Ticket view (whole screen while drawing) ---------- */}
          <div className={`rf-view rf-ticket-view${ticketView ? "" : " away"}`} aria-hidden={!ticketView}>
            <p className="rf-tv-draw">{isFinal ? "Final draw" : <>Draw {nextNo}<span> of {prizes.length}</span></>}</p>
            <div className="rf-ticket-area">
              {phase === "intro" && <p className="rf-final-banner">Final draw</p>}
              <div className={`rf-ticket${phase === "reveal" ? " landed" : ""}${phase === "spin" ? " spinning" : ""}`}>
                <div className="rf-ticket-inner">
                  {phase === "reveal" && winner ? (
                    <>
                      <span className="rf-win-av"><Avatar src={winner.discord_avatar_url} name={displayName(winner)} size={320} /></span>
                      <span className="rf-win-name">{displayName(winner)}</span>
                    </>
                  ) : phase === "spin" ? (
                    <span className="rf-spin-name">{ticketName}</span>
                  ) : (
                    <span className="rf-ticket-idle">🎟️</span>
                  )}
                </div>
              </div>
            </div>
            <p className={`rf-prize${isFinal ? " jackpot" : ""}`}>
              {phase === "reveal" && current ? <>+{current.candy} candy</> : <>{prizeNow} candy</>}
              <Image src="/assets/lootbox-mania-logo.png" alt="" width={96} height={96} className="rf-prize-icon" />
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
