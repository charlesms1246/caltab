// Orders tab <-> relay rows <-> calendar events. The relay validates; this keeps them in step.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { LAYOUT as L } from "../template/template.ts";
import { annotated, mirror, type Calendar } from "./calendar.ts";
import type { Cell, Sheets } from "./google.ts";
import { actionsFor, FINISHED, isLost, offer, relayRows, withdraw, type Known, type OrderBody, type Relay, GUARDED, NO_GUARD } from "./orders-core.ts";

export { RAN, safeLink, type Relay } from "./orders-core.ts";

const ms = (serial: number) => Math.round((serial - 25_569) * 86_400) * 1000;
const serial = (t: number) => t / 86_400_000 + 25_569;

const REPLAY: { bands: number[]; markets: Record<string, [number, number[]][]> } = JSON.parse(
  readFileSync(new URL("../template/fill-rates.json", import.meta.url), "utf8"),
);

/** Replayed share of past times a limit this far from the mark still filled this far ahead. */
export function fillEstimate(r: Cell[], mark: number | null | undefined, now: number): Cell {
  const [, market, side, , limit, from] = r;
  if (!mark || typeof limit !== "number" || typeof from !== "number" || (side !== "buy" && side !== "sell")) return "";
  // rounded down to a replayed band and up to a replayed lead, so it never flatters
  const room = (side === "buy" ? limit / mark - 1 : 1 - limit / mark) * 100 + 0.02;
  const band = REPLAY.bands.findLastIndex((b) => b <= room);
  const rates = REPLAY.markets[String(market)]?.find(([lead]) => lead >= ms(from) - now);
  return band < 0 || !rates ? "" : rates[1][band];
}

export const TAP_LABEL = "tap (quick button)";

/** The relay row for one sheet row, or the reason it cannot be one. */
export function parse(r: Cell[], wallet: string, ordersOn: "devnet" | "mainnet" = "devnet"): OrderBody | string {
  const [, market, side, units, limitPrice, from, to, mode, reduceOnly, cap] = r;
  if (!wallet) return "set the wallet in Settings";
  if (side !== "buy" && side !== "sell") return "side must be buy or sell";
  if (typeof units !== "number" || !(units > 0)) return "units must be a number above 0";
  if (typeof limitPrice !== "number" || !(limitPrice > 0)) return "limit must be a number above 0";
  if (typeof from !== "number" || typeof to !== "number") return "not before / not after must be date-times (UTC)";
  // "tap" is signed ahead for a quick button; the button's link is never written to the sheet
  const how = mode === TAP_LABEL ? "tap" : mode;
  if (how !== "sign" && how !== "presigned" && how !== "tap") return "mode must be sign, presigned or tap (quick button)";
  const capped = typeof cap === "number" && cap > 0;
  if (cap !== undefined && cap !== "" && !capped) return "cap must be a number above 0, or empty";
  // column U: a guard asked for and not possible is said, never quietly left out
  const guard = ["yes", "true"].includes(String(r[20] ?? "").trim().toLowerCase());
  if (guard && (how === "sign" || !GUARDED.includes(String(market)))) return NO_GUARD;
  return {
    wallet, market: String(market), side, units, limitPrice, notBefore: ms(from), notAfter: ms(to), mode: how,
    reduceOnly: reduceOnly === true, ...(capped ? { maxUnits: cap } : {}), ...(guard ? { pyth: true } : {}),
    ...(ordersOn === "mainnet" ? { network: "mainnet" as const } : {}),
  };
}

export async function syncOrders(s: Sheets, relay: Relay, cal: Calendar | null, wallet: string, markets: any = {}, hideLinks = false, surface = "sheet", ordersOn: "devnet" | "mainnet" = "devnet") {
  // on a sheet others can view, the signing link stays in the calendar only
  const shown = (i: number, link: string) =>
    !hideLinks || !link ? link : Number(rows[i][6]) - Number(rows[i][5]) < 15 / 1440 ? "hidden (no calendar event under 15 minutes)" : "open from your calendar";
  const [rows, stored, repeating] = await s.get([L.orderStatus, L.known, L.repeats]);
  // the recurring lines that came from a repeating calendar event
  const fromEvents: Record<string, string> = JSON.parse(String(repeating?.[0]?.[0] || "{}"));
  for (let i = 0; i < rows.length; i++) rows[i] ??= [];
  // what the relay last accepted from this sheet, by row id; only these are ever deleted
  const known: Known = JSON.parse(String(stored[0]?.[0] || "{}"));
  const states = await relayRows(relay);

  // orders drafted by the owner's AI exist only on the relay until they are written here
  const here = new Set(rows.filter((r) => r[1]).map((r) => String(r[0])));
  for (const x of states.values()) {
    if (x.source !== "agent" || x.status !== "pending" || x.wallet !== wallet || here.has(x.id) || known[x.id]) continue;
    let slot = 0;
    while (rows[slot]?.[1]) slot++;
    if (slot >= 100) break;
    const row: Cell[] = [
      x.id, String(x.market), x.side, x.units, x.limitPrice, serial(x.notBefore), serial(x.notAfter), "sign", x.reduceOnly === true, "",
      "", "", "", "", "", "", "", "", "", "drafted by your AI",
    ];
    const body = parse(row, wallet, ordersOn);
    if (typeof body === "string") continue;
    await s.set([[`Orders!A${slot + 2}:T${slot + 2}`, [row]]]);
    while (rows.length < slot) rows.push([]);
    rows[slot] = row;
    // the relay already holds exactly this, so it is not put again
    known[x.id] = body;
  }

  const seen = new Set<string>();
  const ids = Array.from({ length: 100 }, (_, i) => {
    const r = rows[i] ?? [];
    if (!r[1]) return "";
    let id = String(r[0] ?? "");
    // a pasted copy of a row is a new order
    if (!/^[0-9a-f]{12}$/.test(id) || seen.has(id)) id = randomBytes(6).toString("hex");
    seen.add(id);
    return id;
  });
  // rows are written back by position: if they moved since they were read, leave this tick
  const moved = async (want: string[]) => {
    const [now] = await s.get([L.orders]);
    return rows.some((r, i) => String(now[i]?.[1] ?? "") !== String(r[1] ?? "") || String(now[i]?.[0] ?? "") !== want[i]);
  };
  if (await moved(rows.map((r) => String(r[0] ?? "")))) return;
  // ids are saved before the relay hears of them, so a crash cannot duplicate an order
  await s.set([[L.orderIds, ids.map((id) => [id])]]);

  const lost = (i: number) => String(rows[i]?.[0]) === ids[i] && isLost(states, ids[i], rows[i]?.[10]);

  const out: Cell[][] = [];
  for (const [i, id] of ids.entries()) {
    if (!id) {
      out.push(Array(8).fill(""));
      continue;
    }
    if (lost(i)) {
      const kept = Array.from({ length: 8 }, (_, j) => rows[i][10 + j] ?? "");
      kept[1] = "unknown to this relay";
      kept[2] = shown(i, String(kept[2]));
      out.push(kept);
      continue;
    }
    // an order stays with the wallet it was made for, whatever Settings lists first now
    // the line column says when a row came from a calendar title or a Notion page instead
    const line = String(rows[i][19] ?? "");
    const from = line.startsWith("calendar:") || Object.hasOwn(fromEvents, line) ? "calendar" : line === "notion" ? "notion" : surface;
    const { status, problem, state } = await offer(relay, states, known, id, parse(rows[i], known[id]?.wallet ?? wallet, ordersOn), from);
    const f = state?.fill;
    out.push([status, problem, shown(i, state?.link ?? ""), f?.price ?? "", f?.units ?? "", f?.fee ?? "", state?.receipt ?? "", f ? serial(f.time) : ""]);
  }

  const kept = (await withdraw(relay, states, known, seen)).map(
    (h) => `order ${h.id} was removed here but the relay still holds it: ${h.reason}${hideLinks ? "" : ` (${h.link || "no link"})`}`,
  );
  const estimates = ids.map((id, i) => {
    const open = id && !FINISHED.includes(states.get(id)?.status);
    return [open ? fillEstimate(rows[i], markets[String(rows[i][1])]?.mark, Date.now()) : ""];
  });
  // what the relay accepted is remembered even if the rows have moved meanwhile
  await s.set([[L.known, [[JSON.stringify(known)]]], [L.held, [[kept.join("; ")]]]]);
  if (await moved(Array.from({ length: rows.length }, (_, i) => ids[i] ?? ""))) return;
  await s.set([[L.orderStates, out], [L.estimates, estimates],
    // a slot whose order was removed forgets its guard; one typed ahead in an empty slot stays
    ...rows.flatMap((r, i) => (!ids[i] && r[0] && r[20] ? [[`Orders!U${i + 2}`, [[""]]] as Write] : [])),
    // a slot with no order forgets which recurring line filled it
    [L.orderLines, ids.map((id, i) => [id ? (rows[i]?.[19] ?? "") : ""])]]);

  if (!cal) return;
  const actions = actionsFor(states, known);
  // an order written as a calendar event lives on that event, not on a second one
  const from = new Map(ids.flatMap((id, i) => (String(rows[i]?.[19] ?? "").startsWith("calendar:") ? [[id, String(rows[i][19]).slice(9)] as const] : [])));
  // the events of finished orders this relay does not know stay as they are
  await mirror(cal, actions.filter((a) => !from.has(a.id)), ids.filter((id, i) => id && lost(i)));
  if (!from.size) return;
  const written = (await cal.written?.(Date.now() - 86_400_000)) ?? [];
  for (const a of actions) {
    const event = written.find((e) => e.id === from.get(a.id));
    const change = event && annotated(event, a.status, [event.extendedProperties?.private?.caltabSays ?? "", a.link, a.receipt ?? ""], cal.private);
    if (change) await cal.change(event!.id, change);
  }
}

/** Turns each ticked, current hedge into an Orders row to review: sign-at-time, one hour. */
export async function placeHedges(s: Sheets, markets: any, now: number) {
  const [drivers, ticks, orders] = await s.get([L.drivers, L.place, L.orders]);
  let free = 0;
  for (const [i, tick] of ticks.entries()) {
    if (tick[0] !== true) continue;
    const [row] = await s.get([`Drivers!K${i + 2}:O${i + 2}`]);
    const [units, , avgFill, , status] = row[0] ?? [];
    const m = markets[String(drivers[i]?.[5])];
    await s.set([[`Drivers!P${i + 2}`, [[false]]]]);
    if (status !== "ok" || !m || !units || typeof units !== "number" || typeof avgFill !== "number") continue;
    while (orders[free]?.[1]) free++;
    if (free >= 100) throw new Error("Orders tab is full");
    // 1% past the average fill (filled at least 95% of the time after 15 minutes in the replay), on the tick
    const buy = units > 0;
    const limit = (buy ? Math.ceil : Math.floor)((avgFill * (buy ? 1.01 : 0.99)) / m.tickSizeUsd) * m.tickSizeUsd;
    // the whole row, so a reused slot keeps no id, status or line of the order before it
    await s.set([[`Orders!A${free + 2}:U${free + 2}`, [[
      "", String(drivers[i][5]), buy ? "buy" : "sell", Math.abs(units), Number(limit.toFixed(8)),
      serial(now + 5 * 60_000), serial(now + 65 * 60_000), "sign", false, Math.abs(units),
      ...Array<string>(11).fill(""),
    ]]]]);
    free++;
  }
}
