// Plain words to one exact pending order. A fixed grammar: the whole sentence must match,
// and anything else is a question back to the writer, never a guess.

export type Parsed = {
  side: "buy" | "sell" | "close";
  size: { units: number } | { usd: number } | { pct: number };
  market: string;
  price: { limit: number; bound?: "<=" | ">=" } | { within: number; dflt?: true };
  from: number;
  to: number;
  /** written as a swap: the readback says it is a perp position */
  swap?: true;
  /** no price was written, on a surface where that means "at market" */
  assumed?: true;
};
/** A sale set off by a price move, watched for `hours` once armed; without `units` it is all the coins held. */
export type StopWords = { coin: string; units?: number; stopPct?: number; takePct?: number; trailPct?: number; hours: number };
export type Outcome = { ignore: true } | { fix: string } | { stop: StopWords } | Parsed;

const NUM = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const HHMM = "([01]?\\d|2[0-3]):([0-5]\\d)";
const DAY = "(today|tomorrow|\\d{4}-\\d{2}-\\d{2})";
const OFFSET: Record<string, number> = { utc: 0, ist: 330 };
const AT_MARKET_PCT = 1;

const SIZE = `(?:(?<usd>\\$)?(?<n>${NUM}))`;
const MARKET = "(?<market>[a-z0-9]+)(?:-perp)?";
const PRICE = `(?:(?:at |@ ?)\\$?(?<at>${NUM})|(?<bound><=|>=) ?\\$?(?<bounded>${NUM})|(?<mkt>at market)(?: within (?<mktpct>${NUM}) ?%)?|within (?<pct>${NUM}) ?%)`;
const TIME = `(?: (?<d1>${DAY}))?(?: (?:between ${HHMM} and ${HHMM}|(?:at|from) ${HHMM}))?(?: (?<tz>utc|ist))?(?: (?<d2>${DAY}))?`;
const TRADE = new RegExp(`^(?<verb>buy|sell|long|short) ${SIZE} ${MARKET}(?: ${PRICE})?${TIME}$`);
const CLOSE = new RegExp(`^close (?<share>all|half|${NUM} ?%)(?: of)? (?:my )?${MARKET}(?: position)?(?: ${PRICE})?${TIME}$`);
// dollars in, or units out, always against USDC
const SWAP = new RegExp(
  `^(?<verb>swap) (?:\\$?(?<spend>${NUM}) usdc (?:to|for|into) (?<into>[a-z0-9]+)(?:-perp)?|(?<give>${NUM}) (?<outof>[a-z0-9]+)(?:-perp)? (?:to|for|into) usdc)(?: ${PRICE})?${TIME}$`,
);
const LASTS = `(?: for (?<hours>${NUM}) hours?)?`;
const COINS = `(?:(?<n>${NUM}) )?(?<market>[a-z0-9]+)`;
const STOPS = [
  new RegExp(`^sell ${COINS} if (?:- ?(?<fall>${NUM})|\\+ ?(?<rise>${NUM})) ?%${LASTS}$`),
  new RegExp(`^trail ${COINS} (?<trail>${NUM}) ?%${LASTS}$`),
  new RegExp(`^bracket ${COINS} - ?(?<fall>${NUM}) ?% \\+ ?(?<rise>${NUM}) ?%${LASTS}$`),
];
export const STOP_EXAMPLES = '"sell PULSE if -5%" or "trail PULSE 15%"; for a coin with room to rise, "sell COIN if +20%" or "bracket COIN -5% +20%"';
const FIRST = ["SOL", "BTC", "ETH", "GOLD", "SPY", "EURUSD"];

const num = (s: string) => Number(s.replaceAll(",", ""));

/** `window` is set when the surface itself says when (a calendar event, a Notion date). */
export function parseIntent(
  text: string,
  ctx: { now: number; markets: string[]; window?: { from: number; to: number }; priceOptional?: boolean },
): Outcome {
  const raw = text.trim().replace(/≤/g, "<=").replace(/≥/g, ">=")
    // phones and documents turn a typed minus into a longer dash
    .replace(/(?<= )[−–](?= ?\d)/g, "-");
  // only sentences that start like an order are ours to answer
  const start = raw.normalize("NFKC").replace(/\p{Cf}/gu, "");
  const plainly = start.toLowerCase().replace(/\s+/g, " ").replace(/[.!]$/, "");
  // "trail" and "bracket" are ours only as a stop, or with a percent and a coin we know: a calendar may say "Trail run"
  const stopLike = /^(trail|bracket) /.test(plainly) && (STOPS.some((r) => r.test(plainly)) || (/\d ?%/.test(plainly) && ctx.markets.some((m) => plainly.split(" ").includes(m.toLowerCase()))));
  if (!/^\W*(buy|sell|long|short|close|swap)\b/i.test(start) && !stopLike) return { ignore: true };
  if (/[^\x20-\x7e]/.test(raw)) return { fix: "the text has characters that are not plain letters; type it again" };
  const s = raw.toLowerCase().replace(/\s+/g, " ").replace(/[.!]$/, "");
  const asStop = STOPS.map((r) => r.exec(s)?.groups).find(Boolean);
  if (!asStop && /^(trail|bracket)\b/.test(s)) return { fix: `write a stop like ${STOP_EXAMPLES}, with "for 12 hours" after it if you like` };
  if (!asStop && /\bif\b/.test(s)) return { fix: `conditions are not orders; to sell a coin on a price move write ${STOP_EXAMPLES}, and for anything else make a watch instead` };
  if (/\b(when|unless|once)\b/.test(s)) return { fix: "conditions are not orders; make a watch instead" };
  if (/\bevery\b/.test(s)) return { fix: "for repeats use a repeating calendar event or the Recurring tab" };
  const g = asStop ?? (TRADE.exec(s) ?? CLOSE.exec(s) ?? SWAP.exec(s))?.groups;
  if (!g) return { fix: 'write it like "buy 0.5 SOL at 59 between 14:00 and 14:30 UTC" or "close half SOL at market"' };

  const asked = g.market ?? g.into ?? g.outof;
  const found = ctx.markets.filter((m) => m.toLowerCase() === asked);
  if (found.length > 1) return { fix: `which market is "${asked}"?` };
  if (!found.length) {
    // a mint the relay could not find on a curve or a pool
    if (/^[1-9a-z]{32,44}$/.test(asked)) return { fix: "we can't find where this coin trades (no launch curve and no pool against SOL), so we can't place this order" };
    const list = [...FIRST.filter((m) => ctx.markets.includes(m)), ...ctx.markets.filter((m) => !FIRST.includes(m))];
    return { fix: `unknown market ${asked.toUpperCase()}; markets: ${list.slice(0, 8).join(", ")}${list.length > 8 ? `, … (${list.length} in all)` : ""}` };
  }

  if (asStop) {
    const [units, stopPct, takePct, trailPct] = [g.n, g.fall, g.rise, g.trail].map((v) => (v === undefined ? undefined : num(v)));
    const hours = num(g.hours ?? "24");
    if (units === 0) return { fix: "the size must be above 0" };
    if ([stopPct, trailPct].some((v) => v !== undefined && !(v >= 0.1 && v <= 99))) return { fix: "a fall is from 0.1% to 99%" };
    if (takePct !== undefined && !(takePct >= 0.1 && takePct <= 10_000)) return { fix: "a rise is from 0.1% to 10,000%" };
    if (!(hours >= 1 && hours <= 168)) return { fix: "a stop is watched for 1 to 168 hours" };
    return { stop: { coin: found[0], ...(units && { units }), ...(stopPct && { stopPct }), ...(takePct && { takePct }), ...(trailPct && { trailPct }), hours } };
  }

  let size: Parsed["size"];
  if (g.share) {
    const pct = g.share === "all" ? 100 : g.share === "half" ? 50 : num(g.share.replace(/ ?%/, ""));
    if (!(pct > 0 && pct <= 100)) return { fix: "close takes a share above 0, up to 100%" };
    size = { pct };
  } else {
    const n = num(g.n ?? g.spend ?? g.give);
    if (!(n > 0)) return { fix: "the size must be above 0" };
    size = g.usd || g.spend ? { usd: n } : { units: n };
  }

  let price: Parsed["price"];
  if (g.at ?? g.bounded) {
    const limit = num(g.at ?? g.bounded);
    if (!(limit > 0)) return { fix: "the price must be above 0" };
    price = { limit, ...(g.bound ? { bound: g.bound as "<=" | ">=" } : {}) };
  } else if (g.mkt || g.pct || ctx.priceOptional) price = { within: num(g.mktpct ?? g.pct ?? String(AT_MARKET_PCT)), ...(g.mktpct ?? g.pct ? {} : { dflt: true as const }) };
  else return { fix: 'say a price, like "at 59", or "at market"' };

  // the time groups are positional: the day words, then HH MM pairs
  const times = [...s.matchAll(new RegExp(` (?:between ${HHMM} and ${HHMM}|(?:at|from) ${HHMM})(?= |$)`, "g"))].at(-1);
  const hasTime = times !== undefined;
  if (g.d1 && g.d2) return { fix: "say the day once" };
  const day = g.d1 ?? g.d2;
  let from: number;
  let to: number;
  if (ctx.window) {
    if (hasTime || day || g.tz) return { fix: "the date already says when; leave the time out of the words" };
    ({ from, to } = ctx.window);
  } else if (!hasTime) {
    if (day || g.tz) return { fix: "say the time too, like 14:00" };
    from = Math.ceil((ctx.now + 5 * 60_000) / 60_000) * 60_000;
    to = from + 3_600_000;
  } else {
    const offset = OFFSET[g.tz ?? "utc"] * 60_000;
    const local = ctx.now + offset;
    let date = Math.floor(local / 86_400_000) * 86_400_000;
    if (day === "tomorrow") date += 86_400_000;
    else if (day && day !== "today") {
      date = Date.parse(`${day}T00:00:00Z`);
      if (Number.isNaN(date) || new Date(date).toISOString().slice(0, 10) !== day) return { fix: `${day} is not a date` };
    }
    const [, h1, m1, h2, m2, h3, m3] = times;
    const at = (h: string, m: string) => date + (Number(h) * 60 + Number(m)) * 60_000 - offset;
    from = at(h1 ?? h3, m1 ?? m3);
    to = h1 ? at(h2, m2) : from + 3_600_000;
    if (to <= from) return { fix: "the window ends before it starts" };
  }
  if (to <= ctx.now) return { fix: "that time has passed; say a later one, or tomorrow" };
  if (to - Math.max(from, ctx.now) < 300_000) return { fix: "the window must still have at least 5 minutes" };

  const side = g.share ? "close" : g.verb === "buy" || g.verb === "long" || g.spend ? "buy" : "sell";
  const assumed = !(g.at ?? g.bounded ?? g.mkt ?? g.pct);
  return { side, size, market: found[0], price, from, to, ...(g.verb === "swap" ? { swap: true as const } : {}), ...(assumed ? { assumed: true as const } : {}) };
}

export type Order = { side: "buy" | "sell"; market: string; units: number; limit: number; reduceOnly: boolean; from: number; to: number; readback: string };
type Info = { mark: number | null; lotSize: number; tickSizeUsd: number; venue?: string; takerFee?: number };

/** A pump.fun coin's limit is all-in, so the fee is added on top of the price room asked for. */
export const feePct = (m: { venue?: string; takerFee?: number }) => (m.venue === "pump" ? (m.takerFee ?? 0) * 100 : 0);
/** Coin prices can be 4e-7: keep significant figures, not a fixed count of decimals. */
export const exact = (x: number) => Number(x.toPrecision(12));
/** A price as people read it, never in e-notation. */
export const shown = (x: number) => (x >= 0.01 ? String(exact(x)) : x.toFixed(Math.min(20, 3 - Math.floor(Math.log10(x)))));

const BAND_PCT = 2;
/** A coin order often waits for its signature while the price moves: more room by default, and a wider band. */
export const COIN_ROOM_PCT = 5;
export const COIN_BAND_PCT = 10;
export const SWAP_NOTE = "This opens a perp position, not a spot swap: you receive no coins";
const when = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");

/** Turns a parsed sentence into exact numbers. `position` is the testnet position, for closes. */
export function resolveIntent(p: Parsed, m: Info, position = 0): Order | { fix: string } {
  if (!m.mark) return { fix: `no price for ${p.market} right now` };
  if (p.side === "close" && !position) return { fix: `no ${p.market} position to close` };
  const side = p.side === "close" ? (position > 0 ? "sell" : "buy") : p.side;
  const buy = side === "buy";

  const fee = feePct(m);
  const coin = m.venue === "pump";
  const band = coin ? COIN_BAND_PCT : BAND_PCT;
  let limit: number;
  if ("within" in p.price) {
    // "at market" with no number asks for the usual room for its kind of market
    const within = p.price.dflt && coin ? COIN_ROOM_PCT : p.price.within;
    if (!(within >= 0 && within <= band)) return { fix: `"within" can be at most ${band}%` };
    const raw = m.mark * (1 + ((buy ? 1 : -1) * (within + fee)) / 100);
    limit = exact((buy ? Math.floor : Math.ceil)(raw / m.tickSizeUsd) * m.tickSizeUsd);
  } else {
    if (p.price.bound && p.price.bound !== (buy ? "<=" : ">=")) return { fix: `a ${side} takes ${buy ? "<=" : ">="} a price` };
    limit = p.price.limit;
    // also catches a slipped digit
    if (Math.abs(limit / m.mark - 1) * 100 > band + fee) return { fix: `limit ${shown(limit)} is more than ${band + fee}% from the price ${shown(m.mark)}` };
  }

  const raw = "units" in p.size ? p.size.units : "usd" in p.size ? p.size.usd / m.mark : (Math.abs(position) * p.size.pct) / 100;
  const units = Number((Math.floor(raw / m.lotSize + 1e-9) * m.lotSize).toFixed(10));
  if (!units) return { fix: `the size is below the smallest step of ${m.lotSize} ${p.market}` };
  if ("units" in p.size && Math.abs(units - p.size.units) > 1e-9) return { fix: `${p.market} trades in steps of ${m.lotSize}` };

  const usd = (units * m.mark).toFixed(2);
  const readback = `${buy ? "Buy" : "Sell"} ${units} ${p.market} (about $${usd}), ${buy ? "at most" : "at least"} ${shown(limit)}${fee ? " each, fee included" : ""}, ${when(p.from)} to ${when(p.to)} UTC${p.side === "close" ? ", reduce only" : ""}${p.assumed ? `. No price written: at market, within ${(p.price as { within: number }).within}% of the mark` : ""}${p.swap ? `. ${SWAP_NOTE}` : ""}`;
  // a coin's dollars are its pool's price in SOL times CoinGecko's SOL price: say so wherever the words are shown
  return { side, market: p.market, units, limit, reduceOnly: p.side === "close", from: p.from, to: p.to, readback: m.venue === "pump" ? `${readback}. Prices: Data by CoinGecko` : readback };
}

type World = { markets: Record<string, Info | undefined> };

/** Exact numbers for any parsed sentence: from the market, or the testnet position for a close. */
export async function understand(p: Parsed, world: World, position: (market: string) => Promise<number>): Promise<Order | { fix: string }> {
  return resolveIntent(p, world.markets[p.market]!, p.side === "close" ? await position(p.market) : 0);
}
