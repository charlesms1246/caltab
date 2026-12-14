"use client";

// A short walk round the dashboard: a drawn pointer glides to each place and says what it is for.
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { href, type Section } from "@/lib/sections";

const DONE = "caltab.tour";
const START = "caltab:tour";
export const startTour = () => void window.dispatchEvent(new Event(START));

const STOPS: { section: Section; target: string; text: string }[] = [
  { section: "connections", target: "nav-connections", text: "Start here: connect the tools you use." },
  { section: "connections", target: "connections", text: "Add a sheet, calendar or Notion page here and see how each is doing." },
  { section: "overview", target: "holdings", text: "What your coins are worth, in your own money." },
  { section: "orders", target: "nav-orders", text: "Everything you ordered, and what happened to it." },
  { section: "orders", target: "orders", text: "Status per order, with a log below." },
];

const WIDTH = 256;

export function Tour() {
  const router = useRouter();
  const [stops, setStops] = useState<typeof STOPS>([]);
  const [at, setAt] = useState(0);
  const [spot, setSpot] = useState<{ x: number; y: number; at: number } | null>(null);
  const next = useRef<HTMLButtonElement>(null);
  const stop = stops[at];

  const start = useCallback(() => {
    // on a phone the sidebar is tucked away, so only the controls are shown
    setStops(window.matchMedia("(max-width: 767px)").matches ? STOPS.filter((s) => !s.target.startsWith("nav-")) : STOPS);
    setAt(0);
    setSpot(null);
  }, []);
  const end = useCallback(() => {
    localStorage.setItem(DONE, "done");
    setStops([]);
    router.push("/app");
  }, [router]);

  useEffect(() => {
    window.addEventListener(START, start);
    const first = localStorage.getItem(DONE) || (!api.sample && !sessionStorage.getItem("caltab.address")) ? undefined : setTimeout(start, 600);
    return () => {
      window.removeEventListener(START, start);
      clearTimeout(first);
    };
  }, [start]);

  useEffect(() => {
    if (!stop) return;
    router.push(href(stop.section));
    // the section loads its data first, so look until the target is there
    const place = () => {
      // pages left behind stay in the document, hidden
      const el = [...document.querySelectorAll(`[data-tour="${stop.target}"]`)].find((found) => found.getClientRects().length);
      if (!el) return;
      el.scrollIntoView({ block: "nearest" });
      const box = el.getBoundingClientRect();
      const x = box.left + Math.min(box.width / 2, 120);
      const y = box.top + Math.min(box.height / 2, 60);
      setSpot((old) => (old && old.at === at && old.x === x && old.y === y ? old : { x, y, at }));
    };
    const timer = setInterval(place, 150);
    const escape = (e: KeyboardEvent) => e.key === "Escape" && end();
    window.addEventListener("keydown", escape);
    return () => {
      clearInterval(timer);
      window.removeEventListener("keydown", escape);
    };
  }, [stop, at, end, router]);

  const ready = spot?.at === at;
  useEffect(() => {
    if (ready) next.current?.focus({ preventScroll: true });
  }, [ready]);

  if (!stop || !spot) return null;
  const left = Math.max(8, Math.min(spot.x + 16, window.innerWidth - WIDTH - 8));
  const above = spot.y > window.innerHeight - 200;
  const glide = "motion-safe:transition-all motion-safe:duration-700";
  return (
    <>
      <div aria-hidden className={`pointer-events-none fixed top-0 left-0 z-50 ${glide} motion-reduce:hidden`} style={{ transform: `translate(${spot.x}px, ${spot.y}px)` }}>
        <span key={at} className="absolute -top-4 -left-4 size-8 rounded-full bg-blue opacity-0 motion-safe:animate-[ping_0.7s_ease-out_0.7s_2]" />
        <svg width="22" height="22" viewBox="0 0 22 22" className="relative drop-shadow">
          <path d="M1 1 L1 17 L5.5 13 L8.5 20 L12 18.5 L9 12 L15 12 Z" fill="#000" stroke="#fff" strokeWidth="1.5" />
        </svg>
      </div>
      <div
        role="dialog"
        aria-label="Dashboard tour"
        aria-describedby="tour-text"
        className={`fixed z-50 rounded-2xl border bg-popover p-4 text-sm shadow-xl ${glide}`}
        style={{ width: WIDTH, left, top: above ? undefined : spot.y + 24, bottom: above ? window.innerHeight - spot.y + 16 : undefined }}
      >
        <p className="text-xs text-muted-foreground">{at + 1} of {stops.length}</p>
        <p id="tour-text" aria-live="polite" className="mt-1">{stop.text}</p>
        <div className="mt-3 flex gap-2">
          <Button ref={next} size="sm" onClick={() => (at + 1 < stops.length ? setAt(at + 1) : end())}>{at + 1 < stops.length ? "Next" : "Done"}</Button>
          {at > 0 && <Button size="sm" variant="outline" onClick={() => setAt(at - 1)}>Back</Button>}
          <Button size="sm" variant="ghost" className="ml-auto" onClick={end}>Skip</Button>
        </div>
      </div>
    </>
  );
}
