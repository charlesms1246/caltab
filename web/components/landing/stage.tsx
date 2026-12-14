"use client";

// An order's way round the headline: panes standing on the inside of a sphere, joined by one curved line.
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { Blob } from "@/components/landing/art";
import { cn } from "@/lib/utils";

const logo = (file: string, size: number) => <Image src={`/logos/${file}`} width={size} height={size} alt="" unoptimized style={{ width: size, height: size }} className="shrink-0 object-contain" />;
const pane = "rounded-2xl border bg-white shadow-[0_18px_40px_-12px_rgb(20_30_70/0.22)]";
const tag = (tone: string, text: string) => <span className={cn("rounded-md px-3 py-1 text-base whitespace-nowrap", tone)}>{text}</span>;
const circle = "grid size-12 place-items-center rounded-full border bg-white shadow-md";

type Stop = { id: string; at: [number, number]; narrow?: [number, number]; body: React.ReactNode };

// `at` is where it stands, as parts of the stage's width and height; in the order the line visits them
const STOPS: Stop[] = [
  {
    id: "words", at: [0.13, 0.16], narrow: [0.33, 0.08],
    body: (
      <div className="relative">
        <div className={cn(pane, "rounded-3xl px-6 py-5 text-left text-[28px] leading-tight tracking-tight whitespace-nowrap")}>
          <span className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">{logo("notion.svg", 20)} Notion</span>
          Sell 2 SOL
          <br />
          at 59.5 tonight
        </div>
        <span aria-hidden className="absolute -bottom-2 left-8 size-5 rotate-45 border-r border-b bg-white" />
        <div className="absolute -bottom-10 left-20 flex items-center"><Blob tone="green" /> <span className="absolute left-14">{tag("bg-[#b9f2b0]", "Order in words")}</span></div>
      </div>
    ),
  },
  {
    id: "tools", at: [0.45, 0.07],
    body: (
      <div className="flex rounded-full border bg-white p-1 shadow-lg">
        {["google-sheets.png", "google-calendar.png", "notion.svg", "claude.svg"].map((f) => <span key={f} className={cn(circle, "-ml-1 first:ml-0")}>{logo(f, 26)}</span>)}
      </div>
    ),
  },
  { id: "ai", at: [0.67, 0.13], body: <span className={circle}>{logo("claude.svg", 24)}</span> },
  {
    id: "sheet", at: [0.86, 0.22], narrow: [0.71, 0.23],
    body: (
      <div className={cn(pane, "flex items-center gap-3 p-4 pr-6 text-left")}>
        <Blob tone="yellow" className="size-14" />
        <div>
          {tag("bg-[#eff77a]", '=PRICE("PULSE")')}
          <p className="mt-2 flex items-center gap-2 text-lg whitespace-nowrap">{logo("google-sheets.png", 22)} buy $5 PULSE</p>
        </div>
      </div>
    ),
  },
  {
    id: "filled", at: [0.87, 0.76], narrow: [0.66, 0.92],
    body: (
      <div className={cn(pane, "flex items-center gap-4 px-6 py-5 text-[26px] tracking-tight whitespace-nowrap")}>
        <span className="grid size-11 place-items-center rounded-full bg-green text-white"><Check aria-hidden strokeWidth={3} /></span>
        Order filled!
      </div>
    ),
  },
  {
    id: "wallet", at: [0.66, 0.93],
    body: (
      <div className={cn(pane, "flex items-center gap-4 px-5 py-3 text-xl whitespace-nowrap")}>
        Sign in your wallet <span className="rounded-full bg-foreground px-4 py-1.5 text-base font-medium text-background">Approve</span>
      </div>
    ),
  },
  { id: "agents", at: [0.38, 0.94], body: <div className="flex rounded-full border bg-white p-1 shadow-lg"><Blob tone="pink" className="size-12" /><Blob tone="purple" className="-ml-2 size-12" /></div> },
  { id: "guard", at: [0.21, 0.92], narrow: [0.28, 0.86], body: <div className="flex items-center gap-2"><Blob tone="purple" className="size-14" />{tag("bg-[#c9b8ff]", "Time guard")}</div> },
  {
    id: "calendar", at: [0.11, 0.73],
    body: (
      <div className={cn(pane, "flex items-center gap-4 px-6 py-5 text-left text-[22px] tracking-tight whitespace-nowrap")}>
        {logo("google-calendar.png", 40)}
        <span>23:00 – 23:30<span className="block text-sm text-muted-foreground">Google Calendar</span></span>
      </div>
    ),
  },
];

/** From one stop to the next with two soft corners. */
function leg([x1, y1]: number[], [x2, y2]: number[], across: boolean) {
  const [dx, dy] = [Math.sign(x2 - x1), Math.sign(y2 - y1)];
  const r = Math.min(36, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2);
  if (across) {
    const m = (x1 + x2) / 2;
    return `M${x1} ${y1}H${m - dx * r}Q${m} ${y1} ${m} ${y1 + dy * r}V${y2 - dy * r}Q${m} ${y2} ${m + dx * r} ${y2}H${x2}`;
  }
  const m = (y1 + y2) / 2;
  return `M${x1} ${y1}V${m - dy * r}Q${x1} ${m} ${x1 + dx * r} ${m}H${x2 - dx * r}Q${x2} ${m} ${x2} ${m + dy * r}V${y2}`;
}

export function Stage() {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const seen = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    seen.observe(box.current!);
    return () => seen.disconnect();
  }, []);

  const { w, h } = size;
  // half the width of each as laid out, to keep it wholly on the page
  const [halves, setHalves] = useState<Record<string, number>>({});
  useEffect(() => {
    const found = [...box.current!.querySelectorAll<HTMLElement>("[data-stop]")].map((el) => [el.dataset.stop!, el.offsetWidth / 2]);
    const next = requestAnimationFrame(() => setHalves(Object.fromEntries(found)));
    return () => cancelAnimationFrame(next);
  }, [w, h]);
  const narrow = w < 900;
  const scale = narrow ? Math.min(0.62, h / 1000) : Math.min(1.1, w / 1440, h / 740);
  const stops = narrow ? STOPS.filter((s) => s.narrow) : STOPS;
  const where = (s: Stop) => (narrow ? s.narrow! : s.at);
  const points = stops.map((s) => {
    // the turn towards the middle makes the near edge a little larger
    const edge = (halves[s.id] ?? 0) * scale * 1.12 + 10;
    return [Math.round(Math.min(Math.max(where(s)[0] * w, edge), w - edge)), Math.round(where(s)[1] * h)];
  });

  const legs = points
    .map((p, i) => [p, points[(i + 1) % points.length]])
    // on a phone the line would cross the words, so top and bottom stay apart
    .filter(([p, q]) => !narrow || p[1] < h / 2 === q[1] < h / 2);

  return (
    <div ref={box} className="pointer-events-none absolute inset-0 overflow-hidden">
      {w > 0 && h > 420 && (
        <>
          <svg aria-hidden width={w} height={h} className="absolute inset-0 motion-safe:animate-draw">
            <linearGradient id="wire" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w} y2={h}>
              <stop offset="0" stopColor="#c86bf0" />
              <stop offset="0.35" stopColor="#f0685c" />
              <stop offset="0.7" stopColor="#5ea8f3" />
              <stop offset="1" stopColor="#2fbf6b" />
            </linearGradient>
            {legs.map(([p, q], i) => (
              <g key={i}>
                <path d={leg(p, q, Math.abs(q[0] - p[0]) > Math.abs(q[1] - p[1]))} fill="none" stroke="url(#wire)" strokeWidth="1.5" />
                <circle cx={(p[0] + q[0]) / 2} cy={(p[1] + q[1]) / 2} r="4" fill="#333" />
              </g>
            ))}
          </svg>
          {stops.map((s, i) => {
            const [x, y] = where(s);
            return (
              <div key={s.id} className="absolute size-0" style={{ left: points[i][0], top: points[i][1] }}>
                {/* each faces the middle, as on a wall curving round the reader */}
                <div data-stop={s.id} data-tile className="w-max" style={{ transform: `translate(-50%, -50%) scale(${scale}) perspective(700px) rotateY(${(0.5 - x) * 44}deg) rotateX(${(y - 0.5) * 24}deg)` }}>{s.body}</div>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
