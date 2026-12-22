// Intents tab: a sentence in A is read back in B each tick. Only ticking "create" in D turns it
// into a pending Orders row, which still needs a signature like any other.
import { createHash } from "node:crypto";
import { LAYOUT as L } from "../template/template.ts";
import type { Cell, Sheets, Write } from "./google.ts";
import { parseIntent, STOP_EXAMPLES, understand, type Order, type StopWords } from "./intent.ts";
import { withMints } from "./mints.ts";
import type { Relay } from "./orders.ts";
import { testnetPositions } from "./recurring.ts";
import { holding, placeStop, readStop, readStops, shownStop, stopRef } from "./stops.ts";

const serial = (t: number) => t / 86_400_000 + 25_569;

/** The Orders row (columns A to T) for one understood sentence. */
export const orderRow = (id: string, o: Order, source: string): Cell[] => [
  id, o.market, o.side, o.units, o.limit, serial(o.from), serial(o.to), "sign", o.reduceOnly, o.units,
  "", "", "", "", "", "", "", "", "", source,
];

/** Set by the hosted worker: row ids are one space on the relay, and two owners can type the same words. */
export const idScope = { get: (): string => "" };
export const intentId = (...parts: (string | number)[]) =>
  createHash("sha256").update([...(idScope.get() ? [idScope.get()] : []), ...parts].join("\n")).digest("hex").slice(0, 12);

export async function intents(s: Sheets, relay: Relay, wallet: string, network: string, state: any, now: number, ordersOn: "devnet" | "mainnet" = "devnet", hideLinks = false) {
  const tabs = (await s.meta()).sheets.map((x: any) => x.properties.title);
  if (!tabs.includes("Intents")) return;
  const [lines, orders] = await s.get([L.intents, L.orderStatus]);
  if (!lines.some((r) => r[0])) return;
  const rows = Array.from({ length: 100 }, (_, i) => orders[i] ?? []);
  state = await withMints(relay, ordersOn, lines.map((r) => String(r[0] ?? "")), state);
  const position = testnetPositions(relay, wallet, network, state);
  const markets = Object.keys(state.markets);
  const writes: Write[] = [];
  const stops = await readStops(relay, lines.some((r) => stopRef(r[4])));
  // on a sheet others can view, a stop's link is not written
  const said = (x: { status: string; link?: string; tx?: string }) => [x.status, x.tx, hideLinks ? x.link && "open it from the Caltab dashboard" : x.link].filter(Boolean).join(" ");

  for (let i = 0; i < 50; i++) {
    const [text = "", , , create, drafted = ""] = lines[i] ?? [];
    const at = `Intents!B${i + 2}:E${i + 2}`;
    if (!String(text).trim()) {
      if (lines[i]?.length) writes.push([at, [["", "", false, ""]]]);
      continue;
    }
    let order: Order | undefined;
    let stop: StopWords | undefined;
    let readback: string;
    try {
      const parsed = parseIntent(String(text), { now, markets });
      if ("ignore" in parsed) readback = `[NEEDS FIX] start with buy, sell, long, short, close or swap, or write a stop like ${STOP_EXAMPLES}`;
      else if ("fix" in parsed) readback = `[NEEDS FIX] ${parsed.fix}`;
      else if ("stop" in parsed) {
        const got = readStop(parsed.stop, state.markets, ordersOn);
        if ("fix" in got) readback = `[NEEDS FIX] ${got.fix}`;
        else [readback, stop] = [got.readback!, parsed.stop];
      } else {
        const got = await understand(parsed, state, position);
        if ("fix" in got) readback = `[NEEDS FIX] ${got.fix}`;
        else readback = (order = got).readback;
      }
    } catch (e) {
      readback = `[NEEDS FIX] ${(e as Error).message}`;
    }

    const held = stopRef(drafted);
    if (create === true && stop && wallet) {
      try {
        const made = await placeStop(relay, held, intentId("sheet", "stop", String(text), Math.floor(now / 60_000), i), stop, wallet, "sheet", (ref) => s.set([[at, [[readback, "placing", false, ref]]]]));
        writes.push([at, [[made.readback ?? readback, said(made), false, made.ref && `stop-${made.ref}`]]]);
      } catch (e) {
        // the name written before it was offered stays, so the next look finds the stop if it was made after all
        writes.push([`Intents!B${i + 2}:D${i + 2}`, [[readback, `not sure it was made: ${(e as Error).message}`, false]]]);
      }
      continue;
    }
    if (held && (create !== true || holding(stops?.get(held)) || !stops)) {
      const there = stops?.get(held);
      const shown = String(lines[i][2] ?? "");
      // offered and never arrived is said as such; one that was seen before is never called gone
      const lost = /^(placing|not )/.test(shown) ? "not made: tick create again" : "unknown to this relay";
      const status = there ? said(shownStop(there)) : stops ? lost : shown;
      const refused = create !== true ? status : there ? `not changed: this line holds a stop that is ${there.status}; use another line` : "not changed: the relay's stops can't be read right now";
      writes.push([at, [[there && stop ? shownStop(there).readback : readback, refused, false, stops && !there && lost.startsWith("not made") ? "" : drafted]]]);
      continue;
    }

    let id = String(drafted);
    let status = String(rows.find((r) => r[0] === id && r[1])?.[10] ?? "");
    if (create === true) {
      const slot = rows.findIndex((r) => !r[1]);
      if (order && wallet && slot >= 0) {
        id = intentId("sheet", String(text), order.from, i);
        if (!rows.some((r) => r[0] === id)) {
          rows[slot] = orderRow(id, order, "intent");
          writes.push([`Orders!A${slot + 2}:T${slot + 2}`, [rows[slot]]]);
        }
        status = "drafted";
      } else if (stop) status = "set the wallet in Settings";
      else if (order) status = wallet ? "Orders tab is full" : "set the wallet in Settings";
    }
    // the box is unticked in the same write as the row, so one tick makes one order
    writes.push([at, [[readback, status || (id ? "removed" : ""), false, id]]]);
  }
  await s.set(writes);
}
