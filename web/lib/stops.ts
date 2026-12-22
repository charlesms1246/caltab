// What a stop will do, in words, before it is made.
import type { Stop } from "./api.ts";

/** Percent moves from the price now; one left out is off. */
export type Triggers = { stopPct?: number; takePct?: number; trailPct?: number };
/** The least accepted, as a percent under the price that sets the sale off. */
export const FLOOR_PCT = 20;

/** The typed percents: an empty box is off, and null means they make no stop. */
export function triggers(fall: string, rise: string, trail: string): Triggers | null {
  const [stopPct, takePct, trailPct] = [fall, rise, trail].map((s) => (s.trim() ? Number(s) : undefined));
  const within = (n: number | undefined, most: number) => n === undefined || (n >= 0.1 && n <= most);
  const bad = !within(stopPct, 99) || !within(takePct, 10_000) || !within(trailPct, 99);
  if (bad || !(stopPct || takePct || trailPct)) return null;
  return { ...(stopPct && { stopPct }), ...(takePct && { takePct }), ...(trailPct && { trailPct }) };
}

/** One sentence of what happens, and the least accepted at each trigger; `worth` is what the coins are worth now. */
export function promise(coin: string, units: number, worth: number, t: Triggers, money: (n: number) => string) {
  const when = [
    t.stopPct && `falls ${t.stopPct}% from its price now`,
    t.takePct && `rises ${t.takePct}% from its price now`,
    t.trailPct && `drops ${t.trailPct}% from its highest price while armed`,
  ].filter(Boolean);
  const least = (move: number) => money(worth * (1 + move / 100) * (1 - FLOOR_PCT / 100));
  const accept = [
    t.stopPct && `${least(-t.stopPct)} after the fall`,
    t.takePct && `${least(t.takePct)} after the rise`,
    t.trailPct && `${least(-t.trailPct)} after the drop, more if the price climbs first`,
  ].filter(Boolean);
  return {
    what: `If ${coin} ${when.join(", or ")}, all ${units.toLocaleString("en-US", { maximumFractionDigits: 6 })} you hold are sold.`,
    least: `The least you accept is ${FLOOR_PCT}% below the price that sets it off: about ${accept.join(", or about ")}.`,
  };
}

/** Something is being watched or sold, so the list is worth reading often. */
export const moving = (stops?: Pick<Stop, "status">[]) => !!stops?.some((s) => s.status === "armed" || s.status === "fired");

/** Every price that sells, in SOL per coin; a trailing one follows the highest price so far. */
export function sellsAt(s: Pick<Stop, "stop" | "take" | "trailPct" | "highPriceSol" | "priceSol">): [word: string, price: number][] {
  const high = s.highPriceSol || s.priceSol;
  const out: [string, number][] = [];
  if (s.stop) out.push(["at or below", s.stop]);
  if (s.trailPct && high) out.push(["trailing, at or below", high * (1 - s.trailPct / 100)]);
  if (s.take) out.push(["at or above", s.take]);
  return out;
}
