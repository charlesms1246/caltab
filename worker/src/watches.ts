// Watches tab <-> the relay's watches, checked each tick with plain arithmetic. A watch that
// becomes true is recorded on the relay, listed on the Alerts tab and put in the calendar.
// Nothing here makes or signs an order; the relay may draft a pending one for a watch that says so.
import { randomBytes } from "node:crypto";
import { LAYOUT as L } from "../template/template.ts";
import type { Calendar } from "./calendar.ts";
import type { ApiError, Cell, Sheets, Write } from "./google.ts";
import { safeLink, type Relay } from "./orders.ts";
import { decimal } from "./decimal.ts";

// the conditions a coin has: its price, and a time. Funding, liquidation and prediction markets belong to other venues.
export const CONDITIONS = ["price_above", "price_below", "time"];
const serial = (t: number) => t / 86_400_000 + 25_569;
const ms = (v: number) => Math.round((v - 25_569) * 86_400) * 1000;

/** The relay watch for one sheet row (columns B to H), or why it cannot be one. */
export function parseWatch([, market, condition, value, wallet, cooldown, paused, note]: Cell[]) {
  const kind = String(condition ?? "");
  if (!CONDITIONS.includes(kind)) return `condition must be one of ${CONDITIONS.join(", ")}`;
  if (typeof value !== "number") return kind === "time" ? "value must be a date and time (UTC)" : "value must be a number";
  if (typeof cooldown !== "number" || !(cooldown >= 1)) return "cooldown must be 1 minute or more";
  if (kind === "liq_below" && !wallet) return "a liquidation watch needs the wallet";
  return {
    market: String(market), condition: kind, value: kind === "time" ? ms(value) : value, cooldownMinutes: cooldown, paused: paused === true,
    ...(wallet ? { wallet: String(wallet) } : {}), ...(note ? { note: String(note) } : {}),
  };
}

const rowOf = (w: any): Cell[] => [
  w.id, w.market, w.condition, w.condition === "time" ? serial(w.value) : w.value, w.wallet ?? "", w.cooldownMinutes, w.paused === true, w.note ?? "",
];
// what the sheet can express, to tell a change here from a change there
const mine = (w: any) => JSON.stringify(parseWatch(rowOf(w)));

/** The number a watch looks at, or null when there is none to judge. */
export async function reading(w: any, state: any, positions: any[], relay: Relay, now: number): Promise<number | null> {
  if (w.condition === "time") return now;
  if (w.condition.startsWith("price")) return state.markets[w.market]?.mark ?? null;
  if (w.condition.startsWith("funding")) return state.markets[w.market]?.fundingRatePct ?? null;
  if (w.condition === "liq_below") {
    const distances = positions
      .filter((p) => p[0] === w.wallet && p[2] === w.market && typeof p[9] === "number")
      .map((p) => Math.abs(p[9] as number));
    return distances.length ? Math.min(...distances) : null;
  }
  const pm = await relay(`/v1/pm/${encodeURIComponent(w.market)}`);
  return pm.status === "live" ? pm.yes : null;
}

export const holds = (w: any, x: number) => (w.condition === "time" || w.condition.endsWith("above") ? x >= w.value : x <= w.value);

export async function watches(s: Sheets, relay: Relay, cal: Calendar | null, state: any, positions: any[], sheetUrl: string, now: number) {
  const tabs = (await s.meta()).sheets.map((x: any) => x.properties.title);
  if (!tabs.includes("Watches") || !tabs.includes("Alerts")) return;
  const [rows, stored, alerts] = await s.get([L.watches, L.watchState, L.alerts]);
  // per id: what the sheet and relay last agreed on, and whether the condition held last time
  const known: Record<string, { body?: string; held?: boolean }> = JSON.parse(String(stored[0]?.[0] || "{}"));
  // a relay without watches yet: leave the tab as typed
  const list = await relay("/v1/watches").catch((e: ApiError) => (e.status === 404 ? null : Promise.reject(e)));
  if (!list) return;
  const relayed = new Map<string, any>(list.watches.map((w: any) => [w.id, w]));
  const grid: Cell[][] = Array.from({ length: 50 }, (_, i) => Array.from({ length: 8 }, (_, j) => rows[i]?.[j] ?? ""));
  const notes: string[] = Array(50).fill("");
  const seen = new Set<string>();
  // watches whose row changes only if the grid is written: taken from the relay, or removed there
  const notShown = new Set<string>();

  for (const [i, r] of grid.entries()) {
    if (!r[1] && !r[2]) {
      r.fill("");
      continue;
    }
    let id = String(r[0]);
    if (!/^[0-9a-f]{12}$/.test(id) || seen.has(id)) id = r[0] = randomBytes(6).toString("hex");
    seen.add(id);
    const there = relayed.get(id);
    const agreed = known[id]?.body;
    // gone from the relay: removed elsewhere
    if (!there && agreed) {
      r.fill("");
      notShown.add(id);
      delete known[id];
      continue;
    }
    const body = parseWatch(r);
    const edited = typeof body === "string" || JSON.stringify(body) !== agreed;
    if (!edited && there && mine(there) !== agreed) {
      grid[i] = rowOf(there);
      notShown.add(id);
      known[id] = { ...known[id], body: mine(there) };
    } else if (typeof body === "string") notes[i] = body;
    else if (edited || !there) {
      try {
        const saved = await relay(`/v1/watches/${id}`, "PUT", { ...body, ...(there?.action ? { action: there.action } : {}) });
        relayed.set(id, saved);
        // a changed condition is judged afresh
        known[id] = { body: JSON.stringify(body) };
      } catch (e) {
        notes[i] = (e as ApiError).message;
      }
    }
  }
  // removed here: remove there. Unknown there: made elsewhere, so show it.
  for (const [id, w] of relayed) {
    if (seen.has(id)) continue;
    if (known[id]?.body) {
      await relay(`/v1/watches/${id}`, "DELETE");
      relayed.delete(id);
      delete known[id];
    } else {
      const free = grid.findIndex((r) => !r[1] && !r[2]);
      if (free < 0) break;
      grid[free] = rowOf(w);
      notShown.add(id);
      known[id] = { body: mine(w) };
    }
  }
  for (const id of Object.keys(known)) if (!relayed.has(id)) delete known[id];

  const fired: Cell[][] = [];
  const status: Cell[][] = [];
  for (const [i, r] of grid.entries()) {
    const w = relayed.get(String(r[0]));
    if (!w) {
      status.push(["", "", "", "", notes[i]]);
      continue;
    }
    let value: number | null = null;
    let note = notes[i];
    try {
      value = await reading(w, state, positions, relay, now);
      if (value === null) note ||= "no reading right now";
      else if (!w.paused) {
        const held = holds(w, value);
        if (held && !known[w.id]?.held) {
          let got: any = {};
          try {
            got = await relay(`/v1/watches/${w.id}/fired`, "POST", { at: now, value });
            const what = `${w.condition} ${w.condition === "time" ? new Date(w.value).toISOString() : decimal(w.value)} ${w.market}: now ${w.condition === "time" ? new Date(value).toISOString() : decimal(value)}${w.note ? ` (${w.note})` : ""}`;
            fired.push([serial(now), w.id, what, got.rowId ?? "", got.draftError ?? ""]);
            // the event says only that something fired; the details stay in the sheet
            await cal?.alert?.(`${w.id}${Math.floor(now / 60_000)}`, now, safeLink(sheetUrl));
          } catch (e) {
            // inside its cooldown, or paused meanwhile
            if ((e as ApiError).status !== 409) throw e;
          }
        }
        known[w.id] = { ...known[w.id], held };
      }
    } catch (e) {
      note ||= (e as Error).message;
    }
    status.push([w.action?.kind ?? "notify", w.source ?? "", w.lastFired ? serial(w.lastFired) : "", value === null || w.condition === "time" ? "" : value, note]);
  }

  // the rows are typed by hand: written only when changed, and not over typing done since they were read.
  // Skipped rows are sorted out next time from what is remembered here.
  const typed = (g: Cell[][]) => JSON.stringify(Array.from({ length: 50 }, (_, i) => Array.from({ length: 8 }, (_, j) => g[i]?.[j] ?? "")));
  const changed = typed(grid) !== typed(rows);
  const moved = changed && typed((await s.get([L.watches]))[0]) !== typed(rows);
  // rows left unwritten were not shown: forget that they were, or next time they read as removed here
  if (moved) {
    const before = JSON.parse(String(stored[0]?.[0] || "{}"));
    for (const id of notShown) known[id] = { ...known[id], body: before[id]?.body };
  }
  const writes: Write[] = [
    ...(changed && !moved ? [[L.watches, grid] as Write] : []),
    ...(moved ? [] : [[L.watchStatus, status] as Write]),
    [L.watchState, [[JSON.stringify(known)]]],
  ];
  if (fired.length) {
    // newest first, the oldest drop off the end
    const log = [...fired, ...alerts.filter((a) => a[0])].slice(0, 200);
    writes.push([L.alerts, Array.from({ length: 200 }, (_, i) => Array.from({ length: 5 }, (_, j) => log[i]?.[j] ?? ""))]);
  }
  await s.set(writes);
}
