// Stops: coins put aside on devnet and sold when a price is crossed. They live on the relay beside the orders,
// never among them: a surface names one as "stop-<id>", so it is never read as an order row.
import { annotated, type Written } from "./calendar.ts";
import type { ApiError } from "./google.ts";
import type { StopWords } from "./intent.ts";
import { intentId } from "./intents.ts";
import { safeLink, type Relay } from "./orders-core.ts";
import { decimal } from "./decimal.ts";

export const FLOOR_PCT = 20;
const CUSTODY = "Devnet only and unaudited: once armed, these coins sit in a program account until they are sold or you cancel. One large trade can set it off, and coins the pool can't pay enough for stay unsold until you accept less";

/** The stop a cell, page or event names, or "" when it names none. */
export const stopRef = (cell: unknown) => /^stop-([0-9a-f]{12})$/.exec(String(cell ?? ""))?.[1] ?? "";

export type Stops = Map<string, any>;
/** The relay's stops, or null when there is no need or no answer: what is shown is then left as it is. */
export const readStops = (relay: Relay, wanted: boolean): Promise<Stops | null> =>
  wanted ? relay("/v1/stops").then((got) => new Map<string, any>(got.stops.map((s: any) => [s.id, s]))).catch(() => null) : Promise.resolve(null);

/** Its coins are in the program and may be sold: nothing is made in its place. */
export const holding = (s: any) => s?.status === "armed" || s?.status === "fired";

const SAYS: Record<string, string> = { draft: "not armed yet: arm it from its link", fired: "price reached, selling", cancelled: "cancelled, coins on their way back", expired: "ended without a sale, coins on their way back", refunded: "ended, coins returned" };

/** A stop as a surface shows it. */
export const shownStop = (s: any) => ({
  readback: `${s.words} ${CUSTODY}`,
  status: s.status === "sold" && s.proceedsSol ? `sold for ${decimal(s.proceedsSol)} SOL` : (SAYS[s.status] ?? String(s.status)),
  link: safeLink(s.link),
  tx: safeLink(s.tx?.sell ?? s.tx?.arm),
});

/** What the words would do, before anything is made; or why they can't be a stop here. */
export function readStop(p: StopWords, markets: Record<string, any>, ordersOn: "devnet" | "mainnet") {
  if (ordersOn === "mainnet") return { fix: "stops are on devnet only; set Orders network to Testnet to use one" };
  if (markets[p.coin]?.venue !== "pump") return { fix: `a stop is only for a pump.fun test coin, and ${p.coin} is not one` };
  const when = [
    p.stopPct && `falls ${p.stopPct}% from what it is when the stop is made`,
    p.takePct && `rises ${p.takePct}% from what it is when the stop is made`,
    p.trailPct && `drops ${p.trailPct}% from its highest while armed`,
  ].filter(Boolean);
  return { readback: `Sell ${p.units ? decimal(p.units) : "all your"} ${p.coin} if its price ${when.join(", or ")}; accept no less than ${FLOOR_PCT}% under that price. Watched for ${p.hours} hours once you arm it. ${CUSTODY}` };
}

type Made = { ref: string; status: string; readback?: string; link?: string; tx?: string };

/**
 * Makes the stop, or changes the one `held` while it waits to be armed; one that holds coins is never replaced.
 * `name` writes the stop's name down before it is offered, so a failure cannot make a second one.
 */
export async function placeStop(relay: Relay, held: string, fresh: string, p: StopWords, wallet: string, surface: string, name?: (ref: string) => Promise<void>): Promise<Made> {
  let id = fresh;
  if (held) {
    const stops = await readStops(relay, true);
    if (!stops) return { ref: held, status: "not changed: the relay's stops can't be read right now" };
    const old = stops.get(held);
    if (holding(old)) return { ...shownStop(old), ref: held, status: `not changed: the stop made here is ${old.status}; cancel it from its link first` };
    if (old?.status === "draft") id = held;
  }
  await name?.(`stop-${id}`);
  const { coin, units, hours, stopPct, takePct, trailPct } = p;
  try {
    const made = await relay(`/v1/stops/${id}`, "PUT", { wallet, coin, ...(units ? { units } : { all: true }), ...(stopPct && { stopPct }), ...(takePct && { takePct }), ...(trailPct && { trailPct }), floorPct: FLOOR_PCT, hours, surface });
    return { ...shownStop(made), ref: id };
  } catch (e) {
    const { status, message } = e as ApiError;
    if (![400, 404, 409, 429].includes(status)) throw e;
    return { ref: id === held ? held : "", status: `refused: ${status === 404 ? "stops are not switched on for this relay" : message}` };
  }
}

const note = (e: Written, s: any, hide: boolean) => {
  const { readback, status, link, tx } = shownStop(s);
  return annotated(e, status, [readback, link, tx], hide);
};

/** An event whose words made a stop: its status now, or null when nothing changed. */
export function eventStatus(e: Written, stops: Stops | null, hide = false) {
  const s = stops?.get(stopRef(e.extendedProperties?.private?.caltabRow));
  return s ? note(e, s, hide) : null;
}

/** The stop an event's title asks for; null when the relay failed, and the same event asks again next time. The event's time is not used: a stop is watched from when it is armed. */
export async function eventStop(relay: Relay, e: Written, p: StopWords, markets: Record<string, any>, ordersOn: "devnet" | "mainnet", wallet: string, hash: string, hide = false) {
  const held = stopRef(e.extendedProperties?.private?.caltabRow);
  const read = readStop(p, markets, ordersOn);
  const got: Made | null = "fix" in read ? { ref: held, status: read.fix! } : !wallet ? { ref: held, status: "set the wallet first" }
    : await placeStop(relay, held, intentId("calendar", "stop", e.id, hash), p, wallet, "calendar").catch(() => null);
  if (!got) return null;
  const says = got.readback && !got.status.startsWith("not changed");
  return {
    rowId: got.ref && `stop-${got.ref}`,
    change: {
      ...annotated(e, says ? got.status : "NEEDS FIX", says ? [got.readback!, got.link ?? "", got.tx ?? ""] : [got.status, got.link ?? ""], hide),
      extendedProperties: { private: { caltabWords: hash, caltabSays: "", caltabRow: got.ref && `stop-${got.ref}` } },
    },
  };
}
