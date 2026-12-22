// One owner's worker is woken every minute but need not do everything every minute: a full refresh
// every five when nothing is open, and at once when one cheap look shows that the owner typed.
import { createHash } from "node:crypto";
import { LAYOUT as L } from "../template/template.ts";
import { api, type Sheets } from "./google.ts";
import type { Call } from "./notion.ts";
import type { Relay } from "./orders-core.ts";
import { holding } from "./stops.ts";

const ACTIVE_MS = 60_000;
const IDLE_MS = 5 * 60_000;
// a little early, so a wake-up that comes seconds before its time is not skipped
const EARLY_MS = 5_000;
// an order waiting for a signature matters from this long before its window
const SOON_MS = 30 * 60_000;
// a recurring line about to make its order
const DUE_MS = 10 * 60_000;

/**
 * `full` answers with when a recurring line next makes an order, if one will. `typed` changes when
 * there is something new to act on; `busy` is asked only after a full refresh.
 */
export function paced(full: () => Promise<number | void>, typed: () => Promise<string>, busy: () => Promise<boolean>, now = Date.now) {
  let due = 0;
  let seen = "";
  return async () => {
    const at = now();
    // a look that fails is answered by doing the work
    const before = await typed().catch(() => null);
    if (at < due && before === seen) return false;
    due = 0; // so a refresh that fails is tried again next minute
    const next = await full();
    const after = await typed().catch(() => null);
    seen = after ?? "";
    // changed while we worked, by the owner or by our own ids and ticks: look again next minute
    const soon = before !== after || (typeof next === "number" && next - at <= DUE_MS) || (await busy().catch(() => true));
    due = at + (soon ? ACTIVE_MS : IDLE_MS) - EARLY_MS;
    return true;
  };
}

/** A relay without stops has none. */
const stopsNow = async (relay: Relay): Promise<any[]> => (await relay("/v1/stops").catch(() => null))?.stops ?? [];

/**
 * Looked after every minute: orders on their way, orders waiting to be signed or sent whose window is
 * open or near, and watches waiting for their level.
 */
export const open = async (relay: Relay, now = Date.now()) => {
  const [{ rows }, { watches }, stops] = await Promise.all([relay("/v1/rows"), relay("/v1/watches").catch(() => ({ watches: [] })), stopsNow(relay)]);
  // a row without its window is taken as near
  const near = (r: any) => !(r.notBefore - now > SOON_MS);
  return rows.some((r: any) => r.status === "sent" || ((r.status === "pending" || r.status === "signed") && near(r))) || watches.some((w: any) => !w.paused) || stops.some(holding);
};

/** Orders and stops the relay made or moved on by itself (an AI draft, a fired watch, a tap, a fill). */
export const rowsNow = async (relay: Relay) => JSON.stringify([...(await relay("/v1/rows")).rows, ...(await stopsNow(relay))].map((r: any) => [r.id, r.status]));

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// what a person types, not what the worker writes beside it
const TYPED = [
  "Settings!B1:B8", "Orders!B2:J101", "Orders!U2:U101", "Intents!A2:A51", "Intents!D2:D51", "Recurring!B2:L51",
  "Watches!B2:H51", L.reverify,
];

/** One read. As formulas, so a live price inside a typed cell does not look like typing. */
export const sheetTyped = async (s: Sheets) => hash(await s.get(TYPED, "FORMULA"));

/** The latest change to the calendar in the last hour; an event just made or moved moves it. */
export const calendarTyped = async (calendarId: string, call = api) => {
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const { items } = await call("GET", `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?updatedMin=${encodeURIComponent(since)}&showDeleted=true&maxResults=250`);
  return items.reduce((latest: string, e: any) => (e.updated > latest ? e.updated : latest), "");
};

/** One search: the page or database the owner edited last. The worker's own writes do not count. */
export const notionTyped = async (call: Call, owner: string) => {
  const { results } = await call("POST", "/search", { sort: { direction: "descending", timestamp: "last_edited_time" }, page_size: 100 });
  const last = results.find((x: any) => x.last_edited_by?.id === owner);
  return last ? `${last.id} ${last.last_edited_time}` : "";
};
