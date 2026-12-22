// Event titles as orders: "Sell 2 SOL at 58.6", written by the owner at the time to trade.
// Each becomes a pending Orders row; syncOrders then shows its status on the same event.
import { LAYOUT as L } from "../template/template.ts";
import { annotated, words, type Calendar, type Written } from "./calendar.ts";
import type { Sheets, Write } from "./google.ts";
import { COIN_BAND_PCT, COIN_ROOM_PCT, feePct, parseIntent, understand, SWAP_NOTE, type Parsed } from "./intent.ts";
import { intentId, orderRow } from "./intents.ts";
import { withMints } from "./mints.ts";
import type { Relay } from "./orders.ts";
import { testnetPositions } from "./recurring.ts";
import { eventStatus, eventStop, holding, readStops, stopRef } from "./stops.ts";

const OPEN = ["", "pending", "refused"];
export const STOP_HERE = "not changed: this event holds a stop; cancel it on its page first, or write the order in a new event";
const source = (e: { id: string }) => `calendar:${e.id}`;

export async function titles(s: Sheets, relay: Relay, cal: Calendar, wallet: string, network: string, state: any, now: number, ordersOn: "devnet" | "mainnet" = "devnet") {
  const written = await cal.written?.(now - 86_400_000);
  if (!written) return;
  state = await withMints(relay, ordersOn, written.map((e) => String(e.summary ?? "")), state);
  const tabs = (await s.meta()).sheets.map((x: any) => x.properties.title);
  const [orders, stored] = await s.get([L.orderStatus, L.repeats]);
  // recurring lines made from events: line id to event id
  const repeats: Record<string, string> = JSON.parse(String(stored[0]?.[0] || "{}"));
  const lines = tabs.includes("Recurring") ? (await s.get([L.recurring]))[0] : null;
  const stop = (id: string) => {
    const i = lines?.findIndex((r) => r[0] === id && r[1]) ?? -1;
    if (i >= 0) writes.push([`Recurring!L${i + 2}`, [[false]]]);
    delete repeats[id];
  };
  const rows = Array.from({ length: 100 }, (_, i) => orders[i] ?? []);
  const stops = await readStops(relay, written.some((e) => stopRef(e.extendedProperties?.private?.caltabRow)));
  const position = testnetPositions(relay, wallet, network, state);
  const writes: Write[] = [];
  const changes: [string, object][] = [];
  const put = (slot: number, row: unknown[]) => {
    rows[slot] = row as (typeof rows)[number];
    writes.push([`Orders!A${slot + 2}:T${slot + 2}`, [rows[slot]]]);
  };

  for (const e of written) {
    const seen = e.extendedProperties?.private;
    const hash = intentId(words(e.summary), e.start?.dateTime ?? "", e.end?.dateTime ?? "");
    const slot = rows.findIndex((r) => r[1] && r[19] === source(e));
    // unchanged words are never read again: "at market" is fixed when first read
    const held = stopRef(seen?.caltabRow);
    if (seen?.caltabWords === hash && held) {
      const change = eventStatus(e, stops, cal.private);
      if (change) changes.push([e.id, change]);
      continue;
    }
    if (seen?.caltabWords === hash) {
      if (slot < 0 && seen.caltabRow) {
        const change = annotated(e, "REMOVED", ["its row was removed from the Orders tab"], cal.private);
        if (change) changes.push([e.id, change]);
      }
      continue;
    }
    const answer = (tag: string, line: string, row = "") => {
      const change = annotated(e, tag, [line], cal.private);
      changes.push([e.id, { ...change, extendedProperties: { private: { caltabWords: hash, caltabSays: cal.private ? "" : line, caltabRow: row, caltabBy: cal.owner } } }]);
    };
    if (e.recurrence) {
      const lineId = intentId("calendar", e.id);
      const got = repeating(e, now, Object.keys(state.markets));
      if (got === null) continue;
      const at = lines?.findIndex((r) => r[0] === lineId && r[1]) ?? -1;
      const free = at >= 0 ? at : lines ? Array.from({ length: 50 }, (_, i) => lines[i] ?? []).findIndex((r) => !r[1]) : -1;
      if ("fix" in got || free < 0) {
        stop(lineId);
        answer("NEEDS FIX", "fix" in got ? got.fix : "the Recurring tab is missing or full");
      } else {
        const row = [lineId, ...got.line];
        lines![free] = row;
        repeats[lineId] = e.id;
        writes.push([`Recurring!A${free + 2}:L${free + 2}`, [row]]);
        // a coin's limit has the pump.fun fee on top of the room asked for: the sentence says so
        const fee = feePct(state.markets[String(got.line[0])] ?? {});
        answer("REPEATS", fee ? `${got.says.replace(" Every occurrence", ` The limit also includes pump.fun's ${fee}% fee. Every occurrence`)}` : got.says);
      }
      continue;
    }
    // a signed or finished order is not changed by editing its event
    if (slot >= 0 && !OPEN.includes(String(rows[slot][10] ?? ""))) continue;

    const parsed = read(e, now, Object.keys(state.markets));
    if (parsed === null) continue;
    if ("stop" in parsed) {
      const got = await eventStop(relay, e, parsed.stop, state.markets, ordersOn, wallet, hash, cal.private);
      if (!got) continue;
      const { change } = got;
      if (slot >= 0) put(slot, Array(20).fill(""));
      changes.push([e.id, { ...change, extendedProperties: { private: { ...change.extendedProperties.private, caltabBy: cal.owner } } }]);
      continue;
    }
    if (held && (!stops || holding(stops.get(held)))) {
      answer("NEEDS FIX", STOP_HERE, `stop-${held}`);
      continue;
    }
    let problem = "fix" in parsed ? parsed.fix : "";
    if (!("fix" in parsed)) {
      try {
        const order = await understand(parsed, state, position);
        const free = slot >= 0 ? slot : rows.findIndex((r) => !r[1]);
        if ("fix" in order) problem = order.fix;
        else if (!wallet) problem = "set the wallet in the sheet's Settings";
        else if (free < 0) problem = "the Orders tab is full";
        else {
          const id = intentId("calendar", e.id, order.from);
          put(free, orderRow(id, order, source(e)));
          answer("PENDING", order.readback, id);
          continue;
        }
      } catch (error) {
        problem = (error as Error).message;
      }
    }
    // an unsigned order the words no longer describe is withdrawn
    if (slot >= 0) put(slot, Array(20).fill(""));
    answer("NEEDS FIX", problem);
  }

  // a deleted event withdraws its order, if nothing is signed and its window is still ahead
  const ids = new Set(written.map(source));
  rows.forEach((r, i) => {
    const ahead = typeof r[6] === "number" && (r[6] - 25_569) * 86_400_000 > now;
    if (r[1] && String(r[19] ?? "").startsWith("calendar:") && !ids.has(String(r[19])) && OPEN.includes(String(r[10] ?? "")) && ahead) put(i, Array(20).fill(""));
  });

  for (const [lineId, eventId] of Object.entries(repeats)) if (!written.some((e) => e.id === eventId)) stop(lineId);
  if (JSON.stringify(repeats) !== String(stored[0]?.[0] || "{}")) writes.push([L.repeats, [[JSON.stringify(repeats)]]]);

  // rows first: an event says it is pending only once its row exists
  if (writes.length) await s.set(writes);
  for (const [id, change] of changes) await cal.change(id, change);
}

/** The parsed title, or null when the event is not an order. */
function read(e: Written, now: number, markets: string[]) {
  const from = Date.parse(e.start?.dateTime ?? "");
  const to = Date.parse(e.end?.dateTime ?? "");
  const parsed = parseIntent(words(e.summary), { now, markets, window: { from, to }, priceOptional: true });
  if ("ignore" in parsed) return null;
  if ("stop" in parsed) return parsed;
  if (Number.isNaN(from) || Number.isNaN(to)) return { fix: "give the event a start and end time, not a whole day" };
  return parsed;
}

/** Whether a time zone's offset differs between January and July. */
function shifts(zone: string) {
  try {
    const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    const at = (month: number) => offset.formatToParts(Date.UTC(2027, month, 15)).find((p) => p.type === "timeZoneName")!.value;
    return at(0) !== at(6);
  } catch {
    return false; // a zone this runtime does not know
  }
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** A daily or weekly event as the columns B to L of a recurring line. */
export function repeating(e: Written, now: number, markets: string[]): null | { fix: string } | { line: (string | number | boolean)[]; says: string } {
  // the first occurrence may be past: the words are checked as if it were ahead
  const parsed = parseIntent(words(e.summary), { now, markets, window: { from: now + 600_000, to: now + 4_200_000 }, priceOptional: true });
  if ("ignore" in parsed) return null;
  if ("fix" in parsed) return parsed;
  if ("stop" in parsed) return { fix: "a stop does not repeat; write it in a one-off event" };
  const { side, size, price, market, swap, assumed } = parsed as Parsed;
  const from = Date.parse(e.start?.dateTime ?? "");
  const minutes = (Date.parse(e.end?.dateTime ?? "") - from) / 60_000;
  const rule = e.recurrence!.length === 1 ? e.recurrence![0].match(/^RRULE:FREQ=(DAILY|WEEKLY)(?:;WKST=[A-Z]{2})?(?:;BYDAY=([A-Z]{2}))?$/) : null;
  if (!rule || (rule[1] === "DAILY" && rule[2])) return { fix: "only plain daily or weekly repeats are read; use the Recurring tab for others" };
  if (!(minutes >= 5 && minutes <= 1440)) return { fix: "a repeating event needs a start and an end, 5 minutes to a day apart" };
  if (!("within" in price)) return { fix: 'a repeat has no fixed price: say "at market" or "within 1%"' };
  // a repeat is for coins: "at market" alone gets a coin's usual room
  const room = price.dflt ? COIN_ROOM_PCT : price.within;
  if (!(room <= COIN_BAND_PCT)) return { fix: `"within" can be at most ${COIN_BAND_PCT}%` };
  const zone = e.start?.timeZone;
  if (zone && shifts(zone)) return { fix: `${zone} moves its clocks, and a repeat is kept in UTC: make the event in a time zone without summer time, such as UTC` };
  const every = rule[1] === "DAILY" ? "daily" : WEEKDAYS[new Date(from).getUTCDay()];
  const time = new Date(from).toISOString().slice(11, 16);
  const action = side === "close" ? "reduce" : side;
  const amount = "pct" in size ? size.pct : "usd" in size ? `$${size.usd}` : size.units;
  return {
    line: [market, action, amount, every, time, minutes, 60, room, "sign", "", true],
    says: `Each ${every === "daily" ? "day" : every} at ${time} UTC for ${minutes} minutes: ${action} ${amount}${action === "reduce" ? "% of" : "usd" in size ? " of" : ""} ${market}, ${assumed ? "no price written, so at market, " : ""}within ${room}% of the mark.${swap ? ` ${SWAP_NOTE}.` : ""} Every occurrence needs your signature.`,
  };
}
