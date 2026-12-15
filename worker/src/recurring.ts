// Recurring tab: each line adds one ordinary Orders row per period. syncOrders, the relay and the
// calendar treat it like any other row.
import { createHash, randomBytes } from "node:crypto";
import { LAYOUT as L } from "../template/template.ts";
import type { Cell, Sheets, Write } from "./google.ts";
import type { Relay } from "./orders.ts";
import { exact, feePct } from "./intent.ts";
import { withMints } from "./mints.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** The relay's default price band and shortest window. */
const BAND_PCT = 10; // a coin's room; the relay checks the rest
const MIN_WINDOW_MIN = 5;

const serial = (t: number) => t / DAY + 25_569;
const msOf = (v: number) => Math.round((v - 25_569) * 86_400) * 1000;

/** A typed time arrives as a fraction of a day, or as text. */
function minutes(v: Cell) {
  if (typeof v === "number" && v >= 0 && v < 1) return Math.round(v * 1440);
  const [, h, m] = String(v).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/) ?? [];
  return h === undefined ? null : Number(h) * 60 + Number(m);
}

/** The line's inputs, or what is wrong with them. */
export function line(r: Cell[]) {
  const [, market, action, amount, every, time, window, before, limitPct, mode, cap] = r;
  const day = String(every ?? "").trim().toLowerCase();
  const at = minutes(time ?? "");
  if (!["reduce", "buy", "sell", "target"].includes(String(action))) return "action must be reduce, buy, sell or target";
  // "$10" buys or sells that much, at the mark when the row is made
  const usd = typeof amount === "string" && (action === "buy" || action === "sell") ? Number(amount.match(/^\$(\d+(?:\.\d+)?)$/)?.[1]) : undefined;
  if (usd === undefined && !Number.isFinite(amount)) return "amount must be a number";
  if (usd !== undefined && !(usd > 0)) return 'amount must be a number, or dollars like "$10"';
  if (action === "reduce" && !(Number(amount) > 0 && Number(amount) <= 100)) return "reduce takes a percent above 0, up to 100";
  if (usd === undefined && (action === "buy" || action === "sell") && !(Number(amount) > 0)) return "units must be above 0";
  if (day !== "daily" && !DAYS.includes(day)) return "every must be daily or mon to sun";
  if (at === null) return "time must be HH:MM (UTC)";
  if (typeof window !== "number" || !(window >= MIN_WINDOW_MIN && window <= 1440)) return `window must be ${MIN_WINDOW_MIN} to 1440 minutes`;
  if (typeof before !== "number" || !(before >= 0)) return "create minutes before must be 0 or more";
  if (typeof limitPct !== "number" || !(limitPct >= 0 && limitPct <= BAND_PCT)) return `limit % must be 0 to ${BAND_PCT}, the relay's price band`;
  if (mode !== "sign" && mode !== "presigned") return "mode must be sign or presigned";
  if (cap !== undefined && cap !== "" && !(typeof cap === "number" && cap > 0)) return "cap must be a number above 0, or empty";
  return { market: String(market), action: String(action), amount: Number(usd ?? amount), usd: usd !== undefined, day, at, window, before, limitPct, mode, cap: cap ?? "" };
}

/** First time of the schedule whose window still has room for an order. */
export function occurrence(day: string, at: number, window: number, now: number) {
  for (let d = Math.floor(now / DAY) - 1; ; d++) {
    const t = d * DAY + at * MINUTE;
    if (t + (window - MIN_WINDOW_MIN) * MINUTE < now) continue;
    if (day === "daily" || DAYS[new Date(t).getUTCDay()] === day) return t;
  }
}

/** When a line next makes an order: its current period's time, or the one after if that is done. */
export function nextRun(day: string, at: number, window: number, before: number, handledDay: number, now: number) {
  let when = occurrence(day, at, window, now);
  if (handledDay >= Math.floor(when / DAY)) when = occurrence(day, at, window, when + window * MINUTE);
  return when - before * MINUTE;
}

export const orderId = (lineId: string, time: number) =>
  createHash("sha256").update(`${lineId}:${new Date(time).toISOString()}`).digest("hex").slice(0, 12);

/** Side and units, rounded down to the market's step; null when there is nothing to do. */
export function sizeOrder(action: string, amount: number, position: number, lot: number) {
  const delta =
    action === "reduce" ? (-position * amount) / 100 : action === "target" ? amount - position : action === "buy" ? amount : -amount;
  const units = Number((Math.floor(Math.abs(delta) / lot + 1e-9) * lot).toFixed(10));
  return units ? { side: delta > 0 ? "buy" : "sell", units } : null;
}

/** A past-the-mark limit on the tick, rounded back toward the mark so it stays inside the band. */
export function limitPast(side: string, mark: number, pct: number, tick: number, fee = 0) {
  const buy = side === "buy";
  return exact((buy ? Math.floor : Math.ceil)((mark * (1 + ((buy ? 1 : -1) * (pct + fee)) / 100)) / tick) * tick);
}

/** Orders go to testnet, so they are sized from testnet positions, whatever the sheet shows. */
export function testnetPositions(relay: Relay, wallet: string, network: string, state: any) {
  let testnet: Promise<any> | null = network === "testnet" ? Promise.resolve(state.account) : null;
  return async (market: string) => {
    testnet ??= relay(`/v1/state?network=testnet&wallet=${encodeURIComponent(wallet)}`).then((x) => x.account);
    const account = await testnet;
    if (!account) throw new Error("no testnet positions yet");
    const held = account.positions.filter((p: any) => p.market === market);
    if (held.some((p: any) => typeof p.size !== "number")) throw new Error(`the size of the ${market} position is unknown`);
    return held.reduce((sum: number, p: any) => sum + p.size, 0) as number;
  };
}

/** `state` is the tick's state of the first wallet, read from `network`. */
export async function recurring(s: Sheets, relay: Relay, wallet: string, network: string, state: any, now: number, ordersOn: "devnet" | "mainnet" = "devnet") {
  const tabs = (await s.meta()).sheets.map((x: any) => x.properties.title);
  if (!tabs.includes("Recurring")) return;
  const [lines, orders, stored] = await s.get([L.recurring, L.orderStatus, L.known]);
  if (!lines.some((r) => r[1])) return;
  const known: Record<string, unknown> = JSON.parse(String(stored[0]?.[0] || "{}"));
  const rows = Array.from({ length: 100 }, (_, i) => orders[i] ?? []);
  state = await withMints(relay, ordersOn, lines.map((r) => String(r[1] ?? "")), state);

  const position = testnetPositions(relay, wallet, network, state);

  // line ids are saved before any order id is derived from them
  const seen = new Set<string>();
  const ids: string[] = [];
  const reset: Write[] = [];
  for (const [i, r] of Array.from({ length: 50 }, (_, i) => lines[i] ?? []).entries()) {
    let id = String(r[0] ?? "");
    if (!r[1]) id = "";
    else if (!/^[0-9a-f]{12}$/.test(id) || seen.has(id)) {
      // a copied line is a new one, with nothing handled yet
      if (seen.has(id)) {
        reset.push([`Recurring!M${i + 2}:N${i + 2}`, [["", ""]]]);
        if (lines[i]) lines[i] = lines[i].map((v, j) => (j === 12 || j === 13 ? "" : v));
      }
      id = randomBytes(6).toString("hex");
    }
    seen.add(id);
    ids.push(id);
  }
  await s.set([[L.recurringIds, ids.map((id) => [id])], ...reset]);

  // one write at the end: an order row and its period marker land together, within the write quota
  const writes: Write[] = [];
  let soonest: number | undefined;
  for (const [i, id] of ids.entries()) {
    const r = lines[i] ?? [];
    const say = (text: string, extra: Write[] = []) => writes.push([`Recurring!O${i + 2}`, [[text]]], ...extra);
    const done = (period: number, order: string) => [`Recurring!M${i + 2}:N${i + 2}`, [[serial(period), order]]] as Write;
    try {
      if (!id || r[11] !== true) {
        say("");
        continue;
      }
      const l = line(r);
      if (typeof l === "string") {
        say(l);
        continue;
      }
      const handled = typeof r[12] === "number" ? Math.floor(r[12]) - 25_569 : 0;
      soonest = Math.min(soonest ?? Infinity, nextRun(l.day, l.at, l.window, l.before, handled, now));
      const when = occurrence(l.day, l.at, l.window, now);
      const iso = new Date(when).toISOString().slice(0, 16).replace("T", " ");
      // one per period: a handled day stays handled, so a deleted row is not made again
      if (typeof r[12] === "number" && Math.floor(r[12]) >= Math.floor(serial(when))) continue;
      if (now < when - l.before * MINUTE) {
        say(`next: ${iso} UTC`);
        continue;
      }
      const last = String(r[13] ?? "");
      const row = last ? rows.find((o) => o[0] === last && o[1]) : undefined;
      const open = row
        ? ["signed", "sent"].includes(String(row[10])) ||
          (["", "pending", "refused"].includes(String(row[10] ?? "")) && typeof row[6] === "number" && msOf(row[6]) > now)
        : // gone from the tab but still held: signed, so it cannot be deleted
          Boolean(last && known[last]);
      if (open) {
        say(`waiting: order ${last} is still open`);
        continue;
      }
      const next = orderId(id, when);
      if (rows.some((o) => o[0] === next)) {
        say(`added for ${iso} UTC`, [done(when, next)]);
        continue;
      }
      if (!wallet) throw new Error("set the wallet in Settings");
      const m = state.markets[l.market];
      if (!m) throw new Error(`unknown market ${l.market}`);
      if (!m.mark) throw new Error(`no mark for ${l.market}`);
      const held = l.action === "reduce" || l.action === "target" ? await position(l.market) : 0;
      const order = sizeOrder(l.action, l.usd ? l.amount / m.mark : l.amount, held, m.lotSize);
      if (!order) {
        say(`nothing to do for ${iso} UTC`, [done(when, last)]);
        continue;
      }
      const slot = rows.findIndex((o) => !o[1]);
      if (slot < 0) throw new Error("Orders tab is full");
      const limit = limitPast(order.side, m.mark, l.limitPct, m.tickSizeUsd, feePct(m));
      const added: Cell[] = [
        next, l.market, order.side, order.units, limit, serial(when), serial(when + l.window * MINUTE),
        l.mode, l.action === "reduce", l.cap as Cell,
        // the status and estimate columns of whatever held this slot before
        "", "", "", "", "", "", "", "", "", id,
      ];
      const note = l.window < 15 ? " (under 15 minutes: no calendar event)" : "";
      say(`added for ${iso} UTC${note}`, [[`Orders!A${slot + 2}:T${slot + 2}`, [added]], done(when, next)]);
      rows[slot] = added;
    } catch (e) {
      say((e as Error).message);
    }
  }
  await s.set(writes);
  return soonest;
}
