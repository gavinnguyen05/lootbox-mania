"use client";
// "How the raffle works" explainer, drawn on the projector screen.
// One step per line of the script; → / ← (or Space in full screen) to move.
//
//  1. Twenty tickets get drawn.
//  2. Every time your name is called, you win 20 candy.
//  3. That ticket is discarded, but your other tickets stay in the drum.
//  4. So you can win more than once.
//  5. The 20th and final ticket wins 100 candy.

import { useEffect, useRef, useState, type CSSProperties } from "react";
import Image from "next/image";

const CHEF = { name: "Chef", pfp: "/assets/chefpfp.jpeg" };
const STEPS = ["Title", "20 tickets", "+20 per win", "Ticket out, rest stay in", "Win again", "Final: 100"];

/** Projector screen inside raffle-projector.png, in % of the picture. */
const SCREEN = { left: 24.25, top: 24.57, width: 49.7, height: 47.44 };

const d = (i: number) => ({ "--d": `${i}ms` } as CSSProperties);

function Ticket({ chef = false, className = "", style }: { chef?: boolean; className?: string; style?: CSSProperties }) {
  return (
    <span className={`dm-ticket ${className}`} style={style}>
      <Image src="/assets/ticket.png" alt="" width={256} height={256} className="dm-ticket-img" />
      {chef && <Image src={CHEF.pfp} alt="" width={96} height={96} className="dm-ticket-pfp" />}
    </span>
  );
}

function Candy({ className = "dm-candy" }: { className?: string }) {
  return <Image src="/assets/lootbox-mania-logo.png" alt="candy" width={128} height={128} className={className} />;
}

function Chef({ size = "md" }: { size?: "md" | "lg" }) {
  return (
    <span className={`dm-chef ${size}`}>
      <Image src={CHEF.pfp} alt="" width={256} height={256} className="dm-chef-pfp" />
      <span className="dm-chef-name">{CHEF.name}</span>
    </span>
  );
}

/** Tickets in the drum (centre x/y in cqw of the scene). Chef owns three; one gets drawn. */
const POOL = [
  { x: 9, y: 12.5 }, { x: 21, y: 12.5, chef: true, leaves: true }, { x: 33, y: 12.5 }, { x: 45, y: 12.5, chef: true },
  { x: 9, y: 22.5, chef: true }, { x: 21, y: 22.5 }, { x: 33, y: 22.5 }, { x: 45, y: 22.5 },
] as { x: number; y: number; chef?: boolean; leaves?: boolean }[];

function Beat({ step }: { step: number }) {
  switch (step) {
    case 0:
      return (
        <div className="dm-beat dm-title">
          <Ticket className="dm-pop dm-title-ticket" />
          <p className="dm-pop dm-big" style={d(150)}>Candy Raffle</p>
        </div>
      );
    case 1:
      return (
        <div className="dm-beat">
          <p className="dm-head dm-pop"><span className="dm-num">20</span> tickets</p>
          <div className="dm-grid">
            {Array.from({ length: 20 }, (_, i) => <Ticket key={i} className="dm-pop" style={d(200 + i * 70)} />)}
          </div>
        </div>
      );
    case 2:
      return (
        <div className="dm-beat">
          <p className="dm-head dm-pop">Your name is called</p>
          <div className="dm-row">
            <Ticket chef className="dm-pop dm-ticket-lg" style={d(150)} />
            <span className="dm-arrow dm-pop" style={d(600)}>→</span>
            <span className="dm-pop" style={d(900)}><Chef size="lg" /></span>
            <span className="dm-win dm-pop" style={d(1400)}>+20 <Candy /></span>
          </div>
        </div>
      );
    case 3:
      // One scene: Chef's drawn ticket leaves the drum and is crossed out;
      // his other two tickets stay in and light up.
      return (
        <div className="dm-beat">
          <p className="dm-head dm-pop">Only the drawn ticket leaves</p>
          <div className="dm-pool dm-pop" style={d(100)}>
            <div className="dm-drum2"><span className="dm-label">drum</span></div>
            <div className="dm-bin2"><span className="dm-label">out</span></div>
            {POOL.map((t, i) => (
              <Ticket key={i} chef={t.chef} style={{ left: `${t.x}cqw`, top: `${t.y}cqw` } as CSSProperties}
                className={`dm-pt${t.leaves ? " leaves" : t.chef ? " stays" : ""}`} />
            ))}
          </div>
          <p className="dm-note dm-late"><Image src={CHEF.pfp} alt="" width={96} height={96} className="dm-chef-pfp" /> Chef&apos;s other 2 tickets stay in</p>
        </div>
      );
    case 4:
      return (
        <div className="dm-beat">
          <p className="dm-head dm-pop">You can win more than once</p>
          <div className="dm-row">
            <Chef size="lg" />
            <span className="dm-win dm-pop" style={d(300)}>+20</span>
            <span className="dm-win dm-pop" style={d(900)}>+20</span>
            <span className="dm-eq dm-pop" style={d(1500)}>= 40 <Candy /></span>
          </div>
        </div>
      );
    default:
      return (
        <div className="dm-beat">
          <p className="dm-head dm-pop">Ticket 20 of 20</p>
          <p className="dm-final dm-pop" style={d(500)}>100 <Candy className="dm-candy-lg" /></p>
          <p className="dm-final-tag dm-pop" style={d(1100)}>final ticket</p>
        </div>
      );
  }
}

export default function RaffleDemo() {
  const [step, setStep] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const fsRef = useRef<HTMLDivElement>(null);
  const last = STEPS.length - 1;
  const next = () => setStep((s) => Math.min(last, s + 1));
  const prev = () => setStep((s) => Math.max(0, s - 1));

  // → / ← step through. Space too, but only while the demo is full screen
  // (Space draws a real ticket on the raffle stage above).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const fs = document.fullscreenElement;
      if (fs && fs !== fsRef.current) return; // the raffle stage is full screen
      const mine = fs === fsRef.current;
      if (e.key === "ArrowRight" || (mine && e.key === " ")) { e.preventDefault(); setStep((s) => Math.min(last, s + 1)); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); setStep((s) => Math.max(0, s - 1)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [last]);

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

  return (
    <section className="dm-wrap" aria-labelledby="dm-h">
      <div className="dm-controls">
        <h3 id="dm-h">How it works (demo)</h3>
        <button className="btn btn-sm" disabled={step === 0} onClick={prev}>← Back</button>
        <button className="btn btn-sm btn-primary" disabled={step === last} onClick={next}>Next →</button>
        <button className="btn btn-sm" disabled={step === 0} onClick={() => setStep(0)}>Restart</button>
        <button className="btn btn-sm" onClick={toggleFullscreen}>⛶ Full screen</button>
        <span className="muted small">Step {step + 1} of {STEPS.length}: {STEPS[step]}. Arrow keys step through (Space too, in full screen).</span>
      </div>
      <div ref={fsRef} className={`dm-fs${fullscreen ? " is-full" : ""}`}>
        <div className="dm-stage">
          <Image src="/assets/raffle-projector.png" alt="" fill sizes="100vw" className="dm-bg" priority />
          <div className="dm-screen" style={{ left: `${SCREEN.left}%`, top: `${SCREEN.top}%`, width: `${SCREEN.width}%`, height: `${SCREEN.height}%` }}>
            <Beat key={step} step={step} />
          </div>
        </div>
      </div>
    </section>
  );
}
