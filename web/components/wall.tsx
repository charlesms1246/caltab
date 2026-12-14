"use client";

// The sphere behind every public page, the five coloured pointers, and the way from one page to the
// next: the words turn to dust, the tiles pop and the pointers leave, the sphere turns, the pointers
// carry the new tiles into place, and then the words arrive. On the home page the pointers wander,
// and a try at scrolling calls them to the button that leads on.
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const STEP = Math.PI / 12;
const SPAN = Array.from({ length: 49 }, (_, i) => (i / 48) * 2 * Math.PI);
const LINES = [
  // longitudes, then latitudes, every fifteen degrees: turned by whole steps it looks the same again
  ...Array.from({ length: 24 }, (_, i) => SPAN.map((a) => [Math.sin(i * STEP) * Math.cos(a), Math.sin(a), Math.cos(i * STEP) * Math.cos(a)])),
  ...Array.from({ length: 11 }, (_, i) => SPAN.map((a) => [Math.sin(a) * Math.cos((i - 5) * STEP), Math.sin((i - 5) * STEP), Math.cos(a) * Math.cos((i - 5) * STEP)])),
];

function draw(yaw: number, pitch: number) {
  let d = "";
  for (const line of LINES) {
    let pen = "M";
    for (const [px, py, pz] of line) {
      const x = px * Math.cos(yaw) + pz * Math.sin(yaw);
      const turned = pz * Math.cos(yaw) - px * Math.sin(yaw);
      const y = py * Math.cos(pitch) - turned * Math.sin(pitch);
      const z = turned * Math.cos(pitch) + py * Math.sin(pitch);
      if (z < -0.2) {
        pen = "M";
        continue;
      }
      // seen from a little behind the centre, which bows every line
      const k = 760 / (z + 0.55);
      d += `${pen}${(720 + x * k).toFixed(0)} ${(450 + y * k).toFixed(0)}`;
      pen = "L";
    }
  }
  return d;
}

const REST = draw(0, 0);
const POINTERS = [
  { name: "Sheets", colour: "#1f9d4c" },
  { name: "Notion", colour: "#111111" },
  { name: "Calendar", colour: "#2f7fe0" },
  { name: "Web", colour: "#d97757" },
  { name: "Wallet", colour: "#9951f5" },
];
// around the button: above, left, right and below it, clear of its words
const RING = [[-130, -34], [-150, 30], [96, -30], [118, 26], [-20, 46]];
const SCROLLS = ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "End", " "];
const WORDS = "h1, h2, h3, p, dl, ul, ol, a, button, label, input";
const LEAVE = 950;
// one way of a pointer's flight, off the page or back
const FLIGHT = 600;
const EASE = "cubic-bezier(.45,.05,.25,1)";

const CHANGE = "caltab:change";
const QUIET = "caltab:quiet";
const HOME = "caltab:home";
/** Change what the page shows with the same five steps as a change of page. */
export const changeScene = (swap: () => void) => void window.dispatchEvent(new CustomEvent(CHANGE, { detail: swap }));
/** The next change of page is not to be performed: what is on screen already matches it. */
export const quietly = () => void window.dispatchEvent(new Event(QUIET));
/** The home page's scene is on screen under another address. */
export const stageHome = (on: boolean) => void window.dispatchEvent(new CustomEvent(HOME, { detail: on }));

const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
// pages left behind stay in the document, hidden
const shown = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.getClientRects().length);
const inView = (el: Element) => {
  const box = el.getBoundingClientRect();
  return box.bottom > 0 && box.top < innerHeight;
};
const at = (x: number, y: number) => `translate(${x}px, ${y}px)`;
// where a pointer goes when it leaves, and comes from
const outside = (i: number) => at(i % 2 ? innerWidth + 60 : -90, innerHeight * (0.15 + i * 0.18));

// anywhere but over the words: across the middle of the page they keep to its two sides
const anywhere = () => {
  const y = 12 + Math.random() * 80;
  const x = y > 20 && y < 80 ? (Math.random() < 0.5 ? 3 : 81) + Math.random() * 12 : 4 + Math.random() * 88;
  return at((x / 100) * innerWidth, (y / 100) * innerHeight);
};

/** The words in view break into specks that drift off. */
function dust(canvas: HTMLCanvasElement, words: HTMLElement[]) {
  const pen = canvas.getContext("2d");
  if (!pen) return () => {};
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  const range = document.createRange();
  const boxes = words.flatMap((el) => {
    range.selectNodeContents(el);
    return [...range.getClientRects()].filter((r) => r.width > 4 && r.bottom > 0 && r.top < innerHeight);
  });
  const area = boxes.reduce((sum, r) => sum + r.width * r.height, 0);
  const specks = boxes.flatMap((r) =>
    Array.from({ length: Math.ceil((900 * r.width * r.height) / (area || 1)) }, () => [r.left + Math.random() * r.width, r.top + Math.random() * r.height, (Math.random() - 0.3) * 90, -20 - Math.random() * 70, 1 + Math.random() * 2]),
  );
  const start = performance.now();
  let frame = requestAnimationFrame(function drift(now) {
    const t = (now - start) / 450;
    pen.clearRect(0, 0, canvas.width, canvas.height);
    if (t >= 1) return;
    pen.fillStyle = `rgba(40, 40, 50, ${0.55 * (1 - t)})`;
    for (const [x, y, dx, dy, size] of specks) pen.fillRect(x + dx * t, y + dy * t, size, size);
    frame = requestAnimationFrame(drift);
  });
  return () => {
    cancelAnimationFrame(frame);
    pen.clearRect(0, 0, canvas.width, canvas.height);
  };
}

export function Wall() {
  const path = usePathname();
  const router = useRouter();
  const lines = useRef<SVGPathElement>(null);
  const hands = useRef<(HTMLDivElement | null)[]>([]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = useRef(`${path} 0`);
  const [scene, setScene] = useState(0);
  const [staged, setStaged] = useState(false);
  // what is in motion now, and how to be done with it at once
  const leaving = useRef<{ now: () => void; end: () => void } | null>(null);
  const arriving = useRef<{ end: () => void; built: number } | null>(null);
  const skip = useRef(false);
  const [called, setCalled] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const home = path === "/" || staged;

  /** The words turn to dust, the tiles pop and the pointers leave; then `after` brings what is next. */
  const leave = useCallback((after: () => void) => {
    setBusy(true);
    setCalled(null);
    const words = shown(`[data-page] :is(${WORDS})`).filter(inView);
    const tiles = shown("[data-tile]").filter(inView);
    const running = words.map((el) => el.animate([{ opacity: 1, filter: "blur(0)", translate: "0 0" }, { opacity: 0, filter: "blur(6px)", translate: "0 -8px" }], { duration: 280, fill: "forwards" }));
    const clear = dust(canvas.current!, words);
    running.push(...tiles.map((el, i) => el.animate([{ opacity: 1, scale: 1 }, { opacity: 0.9, scale: 1.07, offset: 0.6 }, { opacity: 0, scale: 1.16 }], { duration: 230, delay: 220 + Math.min(i, 5) * 20, easing: "ease-in", fill: "forwards" })));
    // what is not a tile goes with them
    running.push(...shown("[data-page]").map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, delay: LEAVE - 160, fill: "forwards" })));
    running.push(...hands.current.flatMap((hand, i) => (hand ? [hand.animate([{ opacity: 1, transform: getComputedStyle(hand).transform }, { opacity: 1, transform: outside(i) }], { duration: FLIGHT, delay: 80 + i * 60, easing: EASE, fill: "both" })] : [])));
    const timer = setTimeout(after, LEAVE);
    leaving.current = {
      now: after,
      end: () => {
        clearTimeout(timer);
        clear();
        for (const animation of running) animation.cancel();
        leaving.current = null;
        setBusy(false);
      },
    };
  }, []);

  /** A second press does not wait: finishes what is in motion, and says whether the press is used up. */
  const hurry = useCallback((instead?: () => void) => {
    if (leaving.current) {
      skip.current = true;
      const next = instead ?? leaving.current.now;
      leaving.current.end();
      next();
      return true;
    }
    if (!arriving.current) return false;
    // once the page is built only the pointers are still leaving, and the next change is a full one
    const building = performance.now() < arriving.current.built;
    arriving.current.end();
    return building;
  }, []);

  useEffect(() => {
    const click = (e: MouseEvent) => {
      const a = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      const plain = !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
      const inside = a && plain && !a.target && !a.hasAttribute("download") && a.origin === location.origin && a.pathname !== location.pathname && !/\.\w+$/.test(a.pathname);
      const go = inside ? () => router.push(a.pathname + a.search + a.hash) : undefined;
      if (leaving.current) {
        e.preventDefault();
        hurry(go);
        return;
      }
      if (arriving.current) {
        const used = hurry();
        skip.current = used && !!inside;
        if (used) return;
      }
      // the dashboard is a tool: it opens and closes without ceremony
      if (!go || !a || calm() || a.pathname.startsWith("/app") || location.pathname.startsWith("/app")) return;
      e.preventDefault();
      leave(go);
    };
    // the slides change the same way, without changing the page's address
    const change = (e: Event) => {
      const swap = (e as CustomEvent<() => void>).detail;
      if (hurry()) return;
      if (calm()) return swap();
      leave(() => {
        swap();
        setScene((n) => n + 1);
      });
    };
    const quiet = () => (skip.current = true);
    const asHome = (e: Event) => setStaged((e as CustomEvent<boolean>).detail);
    // ahead of the links' own handling, which then sees the click as taken
    document.addEventListener("click", click, true);
    window.addEventListener(CHANGE, change);
    window.addEventListener(QUIET, quiet);
    window.addEventListener(HOME, asHome);
    return () => {
      document.removeEventListener("click", click, true);
      window.removeEventListener(CHANGE, change);
      window.removeEventListener(QUIET, quiet);
      window.removeEventListener(HOME, asHome);
    };
  }, [router, leave, hurry]);

  useLayoutEffect(() => {
    const key = `${path} ${scene}`;
    if (last.current === key) return;
    last.current = key;
    // the scene on screen says whether this is the home page's
    const landing = shown("[data-home]").length > 0;
    leaving.current?.end();
    const hurried = skip.current;
    skip.current = false;

    // a reader starts at the top of the new page
    const title = shown("[data-page] h1")[0];
    if (title) {
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
    }
    if (hurried || path.startsWith("/app")) return;
    const pages = shown("[data-page]");
    if (calm()) {
      for (const el of pages) el.animate([{ opacity: 0 }, { opacity: 1 }], 250);
      return;
    }
    setBusy(true);
    const running = pages.map((el) => el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1, delay: 550, fill: "backwards" }));

    const grid = lines.current;
    const start = performance.now();
    let frame = requestAnimationFrame(function turn(now) {
      const t = Math.min(1, (now - start) / 900);
      const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
      grid?.setAttribute("d", t < 1 ? draw(eased * STEP * 3, Math.sin(Math.PI * eased) * 0.35) : REST);
      if (t < 1) frame = requestAnimationFrame(turn);
    });

    // the pointers wait where they will end up: off the page, or wandering the home page
    const rest = POINTERS.map((_, i) => (landing ? anywhere() : outside(i)));
    hands.current.forEach((hand, i) => {
      if (!hand) return;
      hand.style.transitionDuration = "0ms";
      hand.style.transform = rest[i];
    });

    const tiles = shown("[data-tile]").filter(inView);
    let built = 700;
    tiles.forEach((tile, i) => {
      const box = tile.getBoundingClientRect();
      const side = box.left + box.width / 2 < innerWidth / 2 ? -1 : 1;
      const [dx, dy] = [side * Math.min(260, innerWidth / 3), i % 2 ? 110 : -70];
      // a pointer with a second tile fetches it once the first is set down
      const again = i >= POINTERS.length;
      const timing = { duration: 550, delay: (again ? 900 : 550) + Math.min(i, 7) * 90, easing: EASE };
      built = Math.max(built, timing.delay + timing.duration);
      running.push(tile.animate([{ opacity: 0, translate: `${dx}px ${dy}px`, scale: 0.9 }, { opacity: 1, translate: "0 0", scale: 1 }], { ...timing, fill: "backwards" }));
      const hand = hands.current[i % POINTERS.length];
      if (!hand || i >= 8) return;
      const [x, y] = [box.left + box.width / 2, box.top + Math.min(box.height / 2, 110)];
      // in from outside (or from the last tile) to where this one starts, then with it into its slot
      const fetch = again ? 350 : 500;
      const total = fetch + timing.duration;
      const way = [{ opacity: 1, transform: at(x + dx, y + dy), offset: fetch / total, easing: EASE }, { opacity: 1, transform: at(x, y) }];
      running.push(hand.animate(again ? way : [{ opacity: 1, transform: outside(i % POINTERS.length), easing: EASE }, ...way], { duration: total, delay: timing.delay - fetch, fill: "forwards" }));
    });
    running.push(...shown(`[data-page] :is(${WORDS})`).map((el) => el.animate([{ opacity: 0, translate: "0 6px" }, { opacity: 1, translate: "0 0" }], { duration: 350, delay: built - 80, fill: "backwards" })));
    // the pointers let go and leave, one after another
    hands.current.forEach((hand, i) => {
      if (hand) running.push(hand.animate([{ opacity: landing ? 1 : 0, transform: rest[i] }], { duration: FLIGHT, delay: built + i * 60, easing: EASE, fill: "forwards" }));
    });

    const done = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      grid?.setAttribute("d", REST);
      for (const animation of running) animation.cancel();
      for (const hand of hands.current) if (hand) hand.style.transitionDuration = "2600ms";
      arriving.current = null;
      setBusy(false);
    };
    const timer = setTimeout(done, built + FLIGHT + 4 * 60);
    arriving.current = { end: done, built: start + built + 300 };
    return done;
  }, [path, scene]);

  // at rest the pointers wander the home page, and are away on the others
  useEffect(() => {
    if (!home) {
      hands.current.forEach((hand, i) => hand && (hand.style.transform = outside(i)));
      return;
    }
    const move = () => hands.current.forEach((hand) => hand && (hand.style.transform = anywhere()));
    const first = setTimeout(move, 100);
    let wander = setInterval(move, 2600);
    let back: ReturnType<typeof setTimeout>;
    const call = () => {
      const button = shown("#start")[0]?.getBoundingClientRect();
      if (!button) return;
      const [x, y] = [button.left + button.width / 2, button.top + button.height / 2];
      setCalled({ x, y });
      clearInterval(wander);
      hands.current.forEach((hand, i) => hand && (hand.style.transform = at(x + RING[i][0], y + RING[i][1])));
      clearTimeout(back);
      back = setTimeout(() => {
        setCalled(null);
        clearInterval(wander);
        wander = setInterval(move, 2600);
        move();
      }, 3000);
    };
    const key = (e: KeyboardEvent) => SCROLLS.includes(e.key) && !(e.target instanceof HTMLElement && e.target.closest("a, button")) && call();
    window.addEventListener("wheel", call, { passive: true });
    window.addEventListener("touchmove", call, { passive: true });
    window.addEventListener("keydown", key);
    return () => {
      clearTimeout(first);
      clearTimeout(back);
      clearInterval(wander);
      window.removeEventListener("wheel", call);
      window.removeEventListener("touchmove", call);
      window.removeEventListener("keydown", key);
      setCalled(null);
    };
  }, [home]);

  // the dashboard and the slides have their own ground
  const bare = path.startsWith("/app") || (path.startsWith("/pitch") && !staged);
  return (
    <>
      <div aria-hidden className={cn("pointer-events-none fixed inset-0 -z-10 overflow-hidden", bare && !busy && "hidden")}>
        <div className={cn("absolute inset-0 transition-opacity duration-500", !home && !busy && "opacity-50")}>
          <svg viewBox="0 0 1440 900" preserveAspectRatio="none" className="size-full text-foreground/[0.09]">
            <path ref={lines} d={REST} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" />
          </svg>
          {/* white in the middle, where the words are */}
          <div className={cn("absolute inset-0 bg-[radial-gradient(ellipse_at_center,#fff_30%,rgb(255_255_255/0.6)_55%,transparent_82%)] transition-opacity duration-500", busy && "opacity-0")} />
          {/* the wall turns away towards the rim */}
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_62%,rgb(94_110_160/0.16)_100%)]" />
        </div>
      </div>
      {home && called && (
        <div className="pointer-events-none fixed z-40" style={{ left: called.x, top: called.y }}>
          <span aria-hidden className="absolute h-14 w-40 -translate-1/2 rounded-full border-2 border-blue motion-safe:animate-ping" />
          <p role="status" className="absolute top-[4.75rem] -translate-x-1/2 rounded-full bg-foreground px-4 py-1.5 text-sm font-medium whitespace-nowrap text-background shadow-lg">Click Get started</p>
        </div>
      )}
      <canvas ref={canvas} aria-hidden className="pointer-events-none fixed inset-0 z-40" />
      <div aria-hidden className="pointer-events-none fixed inset-0 z-50 overflow-hidden motion-reduce:hidden">
        {POINTERS.map(({ name, colour }, i) => (
          <div
            key={name}
            ref={(el) => {
              hands.current[i] = el;
            }}
            style={{ transitionDuration: called ? "550ms" : "2600ms" }}
          >
            <div>
              <svg width="22" height="24" viewBox="0 0 20 22" className="drop-shadow">
                <path d="M2 2 L2 18 L6.5 14 L9.5 20.5 L13 19 L10 12.5 L16.5 12.5 Z" fill={colour} stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
              </svg>
              {home && <span className="ml-3 hidden rounded-full px-2 py-0.5 text-xs font-medium text-white sm:inline-block" style={{ background: colour }}>{name}</span>}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
