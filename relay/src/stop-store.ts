// Stop orders: drafts kept here, everything after arming read from the chain. The relay holds no coins and signs
// nothing for an owner; its optional fee key can only push a sale that has already fired, on the order's own terms.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { address, createKeyPairSignerFromBytes, getAddressDecoder, getBase64Encoder, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getTransactionDecoder, partiallySignTransaction, type Base64EncodedWireTransaction, type KeyPairSigner, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { logEvent } from "./db.ts";
import { signedWithBudget } from "./order.ts";
import { plain } from "./plain.ts";
import { CURVE, scale, type PumpVenue } from "./pump.ts";
import { poolInfo, poolPrice } from "./pump-read.ts";
import { money } from "./pump-review.ts";
import { RowError } from "./rows.ts";
import { sendIfSimulates } from "./send.ts";
import {
  armInstruction, cancelInstruction, compile, computeLimit, crossed, curvePrice, delegateInstruction, floorInstruction, fromSol, idOf, leastOut, moved, ownerTokensIfMissing, readOrder, REASON,
  refundInstruction, sellInstruction, startInstruction, STATUS, stopAccounts, toSol, triggers, type StopCoin, type StopOrder, type StopsFile,
} from "./stops.ts";

type Chain = Rpc<SolanaRpcApi>;
type Status = "draft" | (typeof STATUS)[number];
export type Action = "arm" | "cancel" | "sell" | "refund" | "floor";
// whole numbers too large for JSON are kept as text; "0" is off
export type Stop = {
  id: string; tenant: string; wallet: string; coin: string; mint: string; tokenProgram: string; amount: string; stop: string; take: string; trailBps: number; floorBps: number; hours: number;
  asked: string; stopPct?: number; takePct?: number; status: Status; reason: string | null; armedPrice: string; high: string; firedPrice: string; minOut: string; proceeds: string; ticks: number;
  expiry: number | null; tx: { arm: string | null; fire: string | null; sell: string | null; refund: string | null }; surface: string | null; savedAt: number; changedAt: number; offeredUntil?: number;
};
type Live = { at: number; readAt: number; reading: Promise<void> | null; baseAt: number; price: number | null; ticks: number; settled: boolean; tries: number; sellAt: number; note: string; quietSince: number | null; tickAt: number; unstarted: boolean };

const FIELDS = ["wallet", "coin", "units", "all", "stopPct", "takePct", "stopUsd", "takeUsd", "trailPct", "floorPct", "hours", "surface"];
// what the stop program can hold: the classic token program only
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const NOBODY = "11111111111111111111111111111111";
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// a price has to stay across a trigger for this many checks, one every this many rollup slots (10 ms each, so 0.4 s)
export const CONFIRM = 2;
export const INTERVAL = 40;
/** How long the sale that follows a trigger has before the relay, or the owner, may push it. */
export const SALE_MS = 8_000;
const OFFER_MS = 150_000;
const RETRY_MS = 30_000;
// no answer from the rollup, or no price check, for this long: the owner is offered the coins straight from Solana
const QUIET_MS = 15_000;
const STUCK_MS = 60_000;
const MAX_FLOOR_PCT = 50;
const OPEN_MAX = 20;
// one call to a network that never answers must not hold up the watcher or a page
const CALL_MS = 8_000;
// the program stops selling this long after the order's end; from then on the coins go back
const LATE_MS = 600_000;
const RANK: Record<Status, number> = { draft: 0, armed: 1, fired: 2, cancelled: 2, expired: 2, sold: 3, refunded: 3 };
const amountText = (raw: string) => (Number(raw) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 });

const within = <T>(work: Promise<T>, signal: AbortSignal) => Promise.race([work, new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }))]);
// every call ends, whether or not the network does
const bounded = (chain: Chain) =>
  new Proxy(chain, {
    get: (all: any, method) => (...asked: unknown[]) => ({
      send(options: { abortSignal?: AbortSignal } = {}) {
        const abortSignal = options.abortSignal ?? AbortSignal.timeout(CALL_MS);
        return within(all[method](...asked).send({ ...options, abortSignal }), abortSignal);
      },
    }),
  }) as Chain;

// pump.fun's "too little SOL received" and this program's own floor; any other refusal has nothing to do with the price
const tooLittle = (err: unknown) => [6003, 6012].includes(Number((err as any)?.InstructionError?.[1]?.Custom));

/** The two optional settings. A bad one leaves its part off and says so, without a word of what is in it. */
export async function stopSettings(env: NodeJS.ProcessEnv, log: (line: string) => void = console.error) {
  const attempt = async <T>(what: string, work: () => T | Promise<T>): Promise<T | null> => {
    try {
      return await work();
    } catch (e) {
      log(`${what} (${(e as { code?: string }).code ?? (e as Error).name})`);
      return null;
    }
  };
  const stops = env.STOPS_FILE ? await attempt("stops are off: STOPS_FILE can't be used", () => {
    const f: StopsFile = JSON.parse(readFileSync(env.STOPS_FILE!, "utf8"));
    for (const a of [f.programId, f.delegationProgram, f.validator]) address(a);
    new URL(f.er);
    return f;
  }) : null;
  const stopFeeKey = stops && (env.STOP_FEE_KEY || env.STOP_FEE_KEY_FILE)
    ? await attempt("the stop fee key is off: it can't be used", () => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(env.STOP_FEE_KEY || readFileSync(env.STOP_FEE_KEY_FILE!, "utf8")))))
    : null;
  return { stops, stopFeeKey };
}

export type StopDeps = {
  db: DatabaseSync; linkSecret: string; publicUrl: string; home: string; file: StopsFile; pump: PumpVenue; rpc: Chain; er: Chain;
  solUsd: () => Promise<number | null>; feeKey?: KeyPairSigner | null; now?: () => number;
};

export function stopStore({ db, linkSecret, publicUrl, home, file, pump, rpc: anyRpc, er: anyEr, solUsd: anySolUsd, feeKey = null, now = () => Date.now() }: StopDeps) {
  const [rpc, er] = [bounded(anyRpc), bounded(anyEr)];
  const solUsd = () => within(anySolUsd(), AbortSignal.timeout(CALL_MS));
  // the tenant is the column's: a row may have been moved to another since its body was written
  const parse = (x: unknown): Stop => ({ ...JSON.parse((x as { body: string }).body), tenant: (x as { tenant: string }).tenant });
  const load = (tenant: string, id: string) => {
    const hit = db.prepare("SELECT body, tenant FROM stops WHERE tenant = ? AND id = ?").get(tenant, id);
    return hit ? parse(hit) : null;
  };
  const write = (s: Stop) => void db.prepare("INSERT OR REPLACE INTO stops (id, body, tenant) VALUES (?, ?, ?)").run(s.id, JSON.stringify(s), s.tenant);
  // Changes the stored order, never an older copy of it: it may have been offered, priced again or removed meanwhile.
  function save(s: Stop, change: Partial<Stop>) {
    const kept = load(s.tenant, s.id);
    if (kept) write(Object.assign(s, kept, change));
  }
  const same = (a: Stop | null, b: Stop | null) => JSON.stringify(a) === JSON.stringify(b);
  const of = (tenant: string) => db.prepare("SELECT body, tenant FROM stops WHERE tenant = ? ORDER BY rowid").all(tenant).map(parse);
  // apart from a row's key, so neither opens the other
  const key = (s: Stop) => createHmac("sha256", linkSecret).update(`stop:${s.tenant && s.tenant !== home ? `${s.tenant}:` : ""}${s.id}`).digest("base64url");
  const listed = (mint: string) => pump.markets.find((m) => m.mint === mint);

  const lives = new Map<string, Live>();
  const liveOf = (s: Stop) => {
    const name = `${s.tenant}:${s.id}`;
    let l = lives.get(name);
    if (!l) lives.set(name, (l = { at: 0, readAt: 0, reading: null, baseAt: 0, price: null, ticks: s.ticks, settled: false, tries: 0, sellAt: 0, note: "", quietSince: null, tickAt: now(), unstarted: false }));
    return l;
  };
  // what each page was given to sign, so what comes back can be held against it
  const offered = new Map<string, { action: Action; message: Uint8Array; at: number }[]>();

  const quick = () => ({ abortSignal: AbortSignal.timeout(5_000) });
  async function read(chain: Chain, addr: string) {
    const { value } = await chain.getAccountInfo(address(addr), { encoding: "base64", commitment: "confirmed" }).send(quick());
    return value ? { owner: value.owner as string, data: Buffer.from(value.data[0], "base64") } : null;
  }

  // one read of a coin's price serves everyone who asks within two seconds
  const priced = new Map<string, { until: number; value: Promise<number | null> }>();
  function priceNow(mint: string) {
    const hit = priced.get(mint);
    if (hit && hit.until > now()) return hit.value;
    const value = poolPrice(rpc, mint).catch(() => null);
    priced.set(mint, { until: now() + 2_000, value });
    return value;
  }

  const terms = (s: Stop) => ({ stop: BigInt(s.stop), take: BigInt(s.take), trailBps: s.trailBps });
  const pct = (bps: number) => `${plain(bps / 100)}%`;
  function words(s: Stop) {
    const when = [
      s.stop !== "0" && `falls ${s.stopPct ? `${plain(s.stopPct)}% ` : ""}to ${plain(toSol(BigInt(s.stop)))} SOL`,
      s.take !== "0" && `rises ${s.takePct ? `${plain(s.takePct)}% ` : ""}to ${plain(toSol(BigInt(s.take)))} SOL`,
      s.trailBps && `drops ${pct(s.trailBps)} from its highest price while armed`,
    ].filter(Boolean);
    return `Sell ${amountText(s.amount)} ${s.coin} if its price ${when.join(", or ")}; accept no less than ${pct(s.floorBps)} under that price.`;
  }

  // armed, but the rollup does not answer, never took the order, or has stopped checking the price
  const stuck = (s: Stop, l: Live) => s.status === "armed" && (l.settled || (l.quietSince !== null && now() - l.quietSince > QUIET_MS) || now() - l.tickAt > STUCK_MS);

  // fired, never sold, and past the time the program still sells
  const late = (s: Stop) => s.expiry !== null && now() >= s.expiry * 1000 + LATE_MS;

  /** What an owner can do with the order now. The program gives an owner the coins back at any point. */
  function actions(s: Stop, l: Live): Action[] {
    if (s.status === "draft") return ["arm"];
    if (s.status === "armed") return [...(l.settled ? [] : ["cancel" as const]), ...(stuck(s, l) ? ["refund" as const] : [])];
    // the program's own sale or refund goes first
    if (RANK[s.status] === 3 || now() - s.changedAt < SALE_MS) return [];
    return s.status === "fired" && l.settled && !late(s) ? ["sell", "floor", "refund"] : ["refund"];
  }

  function say(s: Stop, l: Live) {
    if (s.status === "draft") return "Not armed yet. Nothing has moved: the coins are in your wallet.";
    if (stuck(s, l)) return "Armed, but the price is not being checked right now. You can get your coins back, or wait.";
    if (s.status === "armed") return "Armed. The program holds these coins and checks the price.";
    const note = l.note && ` ${l.note}`;
    if (s.status === "fired" && late(s)) return `The price reached your trigger, but the coins were not sold before the time ran out. They still have to come back to your wallet.${note}`;
    if (s.status === "fired") return `The price reached your trigger. ${now() - s.changedAt < SALE_MS ? "The sale is a second transaction, on its way." : `The coins are not sold yet. ${l.note || "The pool may be paying less than the least you accept."} You can try again, accept less, or take the coins back.`}`;
    if (s.status === "sold") return `Sold for ${plain(Number(s.proceeds) / 1e9)} SOL, paid to your wallet.`;
    if (s.status === "refunded") return "The coins are back in your wallet.";
    return `${s.status === "cancelled" ? "Cancelled." : "Ended without a sale: the time ran out, or the coin finished its launch."} The coins still have to come back to your wallet, in a second transaction.${note}`;
  }

  const sol = (p: string) => (p === "0" ? null : toSol(BigInt(p)));
  function view(s: Stop, price: number | null, usd: number | null) {
    const l = liveOf(s);
    return {
      id: s.id, coin: s.coin, mint: s.mint, wallet: s.wallet, units: Number(s.amount) / 1e6, status: s.status, reason: s.reason, stop: sol(s.stop), take: sol(s.take),
      trailPct: s.trailBps ? s.trailBps / 100 : null, floorPct: s.floorBps / 100, priceSol: price, priceUsd: price && usd ? price * usd : null,
      armedPriceSol: sol(s.armedPrice), highPriceSol: sol(s.high), firedPriceSol: sol(s.firedPrice), proceedsSol: s.status === "sold" ? Number(s.proceeds) / 1e9 : null,
      ticks: Math.max(l.ticks, s.ticks), expiry: s.expiry === null ? null : s.expiry * 1000, link: `${publicUrl}/stop/${s.id}?k=${key(s)}`, tx: s.tx, words: words(s), surface: s.surface,
    };
  }
  const viewed = async (s: Stop) => {
    const l = liveOf(s);
    const [price, usd] = await Promise.all([now() - l.at < 5_000 && l.price ? l.price : priceNow(s.mint), solUsd().catch(() => null)]);
    return view(s, price, usd);
  };

  // where it would sell, and the least SOL each would bring; before arming a trailing price starts from the price now
  const sells = (s: Stop, price: number | null) =>
    triggers(terms(s), BigInt(s.high) || fromSol(price ?? 0)).map((t) => ({ reason: t.reason, priceSol: toSol(t.price), leastSol: Number(leastOut(BigInt(s.amount), t.price, s.floorBps)) / 1e9 }));
  /** The order in lines, for its page. */
  function facts(s: Stop, price: number | null, usd: number | null): [string, string][] {
    // the least is shown to the lamport: it is what the program holds the sale to
    const exact = (n: number) => `${n.toFixed(9).replace(/\.?0+$/, "")} SOL${usd ? ` (about $${money(n * usd)})` : ""}`;
    const names = { stop: "Sells after a fall", take: "Sells after a rise", trail: "Sells after a drop from the highest price" };
    return [
      ["Coins protected", `${amountText(s.amount)} ${s.coin}`],
      ...sells(s, price).map((t): [string, string] => [names[t.reason], `at ${plain(t.priceSol)} SOL a coin or ${t.reason === "take" ? "higher" : "lower"}${t.reason === "trail" ? `, ${pct(s.trailBps)} under the highest price while armed` : ""}. You accept at least ${exact(t.leastSol)} for all of them${t.reason === "trail" ? ", more once the price climbs" : ""}`]),
      ["The least you accept", s.minOut === "0" ? `${pct(s.floorBps)} under the price that sets it off. A sale that would bring less does not happen` : `${exact(Number(s.minOut) / 1e9)}. A sale that would bring less does not happen`],
      ...(["draft", "armed"].includes(s.status) ? [["Stops watching", s.expiry === null ? `${plain(s.hours)} hours after you arm it` : `${new Date(s.expiry * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`]] as [string, string][] : []),
      ["Wallet", s.wallet],
    ];
  }

  async function held(s: Pick<Stop, "wallet" | "id" | "mint" | "tokenProgram">) {
    const { ownerTokens } = await stopAccounts(file, s.wallet, s.id, s);
    const found = await read(rpc, ownerTokens);
    return found && found.data.length >= 72 ? found.data.readBigUInt64LE(64) : 0n;
  }
  // The coin as pump.fun has it now: its creator is named in every sale, and its reserves say what it can still do.
  async function coinNow(mint: string): Promise<StopCoin & { sol: bigint; token: bigint; left: bigint }> {
    const market = listed(mint);
    const c = market && (await read(rpc, market.pool));
    if (!market || !c || c.owner !== CURVE || c.data.length < 81 || c.data[48] !== 0) throw new RowError(409, "this coin has left its launch curve, so a stop can't sell it");
    // the program refuses these: their sales need accounts it does not pass, or do not pay SOL
    if (c.data.subarray(81, 115).some(Boolean)) throw new RowError(400, "a stop can't sell this coin: it uses a special kind of launch curve");
    const at = (n: number) => c.data.readBigUInt64LE(n);
    return { mint, tokenProgram: market.tokenProgram, creator: getAddressDecoder().decode(c.data.subarray(49, 81)), feeRecipient: pump.feeRecipient, buyback: pump.buyback, token: at(8), sol: at(16), left: at(24) };
  }

  // Refuses what could be armed but not sold: a rise the coin can't make on its curve, or a sale that would bring
  // less than its own floor. Each says what would work.
  function sellable(name: string, c: { sol: bigint; token: bigint; left: bigint }, feeBps: number, t: ReturnType<typeof terms>, amount: bigint, floorBps: number) {
    const p = curvePrice(c.sol, c.token);
    const k = c.sol * c.token;
    // the price once the last coin on the curve is bought, which is when the coin leaves it
    const end = c.token - c.left;
    const top = end > 0n ? (k * 10n ** 12n) / (end * end) : null;
    if (t.take && top !== null && t.take >= top) {
      const most = Number(((top - 1n - p) * 10_000n) / p) / 100;
      throw new RowError(400, `${name} leaves its launch curve before its price gets that high, and a stop can't sell it after that. ${most >= 0.1 ? `A rise of ${plain(most)}% or less would work` : "Use a fall or a trailing drop instead"}`);
    }
    const fee = 1 - feeBps / 10_000;
    // at the highest trigger the pool has the fewest coins, so a sale moves the price most
    const price = triggers(t, p).reduce((x, y) => (y.price > x ? y.price : x), 0n);
    const pool = Math.sqrt((Number(k) * 1e12) / Number(price));
    const full = (coins: number) => (coins * Number(price)) / 1e12;
    const brings = (coins: number) => full(coins) * (pool / (pool + coins)) * fee - 3; // each of pump.fun's fees is rounded up
    const passes = (coins: number) => brings(coins) >= Number(leastOut(BigInt(coins), price, floorBps));
    if (passes(Number(amount))) return;
    const floor = Math.ceil((1 - brings(Number(amount)) / full(Number(amount))) * 100);
    const fits = Math.floor((pool * (fee / (1 - floorBps / 10_000) - 1) * 0.999) / 1e6);
    const ways = [...(floor <= MAX_FLOOR_PCT ? [`accept ${floor}% less`] : []), ...(fits >= 1 && fits * 1e6 < Number(amount) && passes(fits * 1e6) ? [`sell ${fits.toLocaleString("en-US")} ${name} or fewer`] : [])];
    throw new RowError(400, `after fees and its own push on the price, this sale would bring more than ${pct(floorBps)} less than the price that sets it off, so it would not go through. ${ways.length ? `To make it work, ${ways.join(", or ")}` : "Try a different amount"}`);
  }

  async function put(tenant: string, id: string, body: any, surface: string | null) {
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RowError(400, "body must be an object");
    const extra = Object.keys(body).find((k) => !FIELDS.includes(k));
    if (extra) throw new RowError(400, extra === "network" ? "stops are on devnet only" : `unknown field ${extra}`);
    const { wallet, coin, units, all, stopPct, takePct, stopUsd, takeUsd, trailPct, floorPct = 20, hours = 24 } = body;
    if (typeof wallet !== "string" || !MINT.test(wallet)) throw new RowError(400, "bad wallet");
    if (tenant && tenant !== home && wallet !== tenant) throw new RowError(400, `this account makes stops for its own wallet ${tenant} only`);
    const asked = JSON.stringify([wallet, coin, units, all, stopPct, takePct, stopUsd, takeUsd, trailPct, floorPct, hours]);
    const old = load(tenant, id);
    // surfaces send the same line again and again: its prices were set the first time
    if (old?.asked === asked) return viewed(old);
    if (old) await mayChange(old);

    const number = (name: string, v: unknown, low: number, high: number) => {
      if (v !== undefined && !(typeof v === "number" && v >= low && v <= high)) throw new RowError(400, `${name} must be a number from ${low} to ${high}`);
    };
    number("the fall in percent", stopPct, 0.1, 99);
    number("the rise in percent", takePct, 0.1, 10_000);
    number("the trailing drop in percent", trailPct, 0.1, 99);
    number("the least you accept, in percent under the trigger,", floorPct, 0, MAX_FLOOR_PCT);
    number("hours", hours, 0.1, 168);
    for (const v of [stopUsd, takeUsd]) if (v !== undefined && !(typeof v === "number" && v > 0 && Number.isFinite(v))) throw new RowError(400, "a price must be above 0");
    if ((stopPct && stopUsd) || (takePct && takeUsd)) throw new RowError(400, "give a percent or a price, not both");
    if (!stopPct && !takePct && !stopUsd && !takeUsd && !trailPct) throw new RowError(400, "say when to sell: a fall, a rise or a trailing drop");
    if (all !== undefined && typeof all !== "boolean") throw new RowError(400, "all must be true or false");
    if (Boolean(all) === (units !== undefined)) throw new RowError(400, "say how many coins, or all of them");

    const market = pump.markets.find((m) => m.symbol === coin || m.mint === coin);
    if (!market) throw new RowError(400, "we don't list this coin");
    if (market.program !== CURVE) throw new RowError(400, "a stop works only for a coin still on its pump.fun launch curve");
    if (market.tokenProgram !== TOKEN) throw new RowError(400, "a stop can't hold this coin: it uses a newer kind of token");
    const [balance, info, usd, curve] = await Promise.all([held({ wallet, id, mint: market.mint, tokenProgram: market.tokenProgram }), poolInfo(rpc, market.mint), stopUsd || takeUsd ? solUsd().catch(() => null) : null, coinNow(market.mint)]);
    if (!info) throw new RowError(409, "we can't read this coin's price right now; try again in a minute");
    if ((stopUsd || takeUsd) && !usd) throw new RowError(400, "we couldn't price SOL, so we won't guess");
    const text = String(units);
    const amount = all ? balance : typeof units === "number" && /^\d{1,12}(\.\d{1,6})?$/.test(text) ? scale(text, 6)! : 0n;
    if (all && !amount) throw new RowError(400, `this wallet holds no ${market.symbol}`);
    if (amount < 1n) throw new RowError(400, "amount must be at least 0.000001 and have at most 6 decimals");
    if (amount > balance) throw new RowError(400, `this wallet holds ${amountText(String(balance))} ${market.symbol}, less than that`);
    const p = curvePrice(curve.sol, curve.token);
    const at = (percent: number | undefined, dollars: number | undefined, sign: number) => (percent ? moved(p, sign * Math.round(percent * 100)) : dollars ? fromSol(dollars / usd!) : 0n);
    const s: Stop = {
      id, tenant, wallet, coin: market.symbol, mint: market.mint, tokenProgram: market.tokenProgram, amount: String(amount), stop: String(at(stopPct, stopUsd, -1)), take: String(at(takePct, takeUsd, 1)),
      trailBps: Math.round((trailPct ?? 0) * 100), floorBps: Math.round(floorPct * 100), hours, asked, stopPct, takePct, status: "draft", reason: null, armedPrice: "0", high: "0", firedPrice: "0", minOut: "0", proceeds: "0", ticks: 0,
      expiry: null, tx: { arm: null, fire: null, sell: null, refund: null }, surface: old?.surface ?? surface, savedAt: now(), changedAt: now(),
    };
    if ((stopPct || stopUsd) && s.stop === "0") throw new RowError(400, "the price to sell at is too small");
    if (s.stop !== "0" && BigInt(s.stop) >= p) throw new RowError(400, "the price to sell at after a fall must be below the price now");
    if (s.take !== "0" && BigInt(s.take) <= p) throw new RowError(400, "the price to sell at after a rise must be above the price now");
    if (triggers(terms(s), p).some((t) => leastOut(amount, t.price, s.floorBps) < 1n)) throw new RowError(400, "amount is too small to sell");
    sellable(market.symbol, curve, info.feeBps, terms(s), amount, s.floorBps);
    if (!old && of(tenant).filter((x) => RANK[x.status] < 3).length >= OPEN_MAX) throw new RowError(429, `${OPEN_MAX} open stops is the limit; remove one first`);
    // it may have been offered to a wallet while all that was read: nothing is awaited between this and the write
    if (!same(load(tenant, id), old)) throw new RowError(409, "this stop changed while it was being saved; try again");
    write(s);
    logEvent(db, tenant, "stop-saved", id, words(s));
    return viewed(s);
  }

  // A draft handed to a wallet may be armed any moment, so it stays as it is until that can no longer land.
  async function mayChange(s: Stop) {
    const asked = now();
    const l = s.offeredUntil ? await refresh(s, true) : null;
    // an armed order must not lose its page because the network could not be asked
    if (l && s.status === "draft" && l.readAt < asked) throw new RowError(503, "we can't check right now whether this stop was armed; try again in a minute");
    if (s.status !== "draft") throw new RowError(409, s.status === "armed" ? "this stop is armed: cancel it from its page" : `this stop is ${s.status}; make a new one`);
    if ((s.offeredUntil ?? 0) > now()) throw new RowError(409, "this stop was just offered to a wallet; change it in a few minutes");
  }

  function remove(s: Stop) {
    if (!same(load(s.tenant, s.id), s)) throw new RowError(409, "this stop changed while it was being removed; try again");
    db.prepare("DELETE FROM stops WHERE tenant = ? AND id = ?").run(s.tenant, s.id);
  }

  // ---- what the chain says

  function apply(s: Stop, o: StopOrder, settled: boolean) {
    if (o.owner !== s.wallet || o.id !== idOf(s.id) || o.mint !== s.mint) return;
    const status = STATUS[o.status];
    // an RPC node may trail another: an order never goes backwards
    if (RANK[status] < RANK[s.status]) return;
    const l = liveOf(s);
    l.settled = settled;
    // taken by the rollup, but its price check was never scheduled
    l.unstarted = !settled && o.crank === NOBODY;
    if (l.ticks !== Number(o.ticks)) l.tickAt = now();
    l.ticks = Number(o.ticks);
    // the order as it is stored by now; one removed meanwhile stays removed
    const kept = load(s.tenant, s.id);
    if (!kept || RANK[status] < RANK[kept.status]) return;
    Object.assign(s, kept);
    const before = JSON.stringify(s);
    const from = s.status;
    Object.assign(s, {
      status,
      // while armed it only says which price is being confirmed
      reason: status === "armed" ? null : REASON[o.reason], amount: String(o.amount), stop: String(o.stop), take: String(o.take), trailBps: o.trailBps, floorBps: o.floorBps, high: String(o.high),
      armedPrice: String(o.armedPrice), firedPrice: String(o.firedPrice), minOut: String(o.minOut), proceeds: String(o.proceeds), expiry: Number(o.expiry),
    });
    if (from !== status) {
      s.changedAt = now();
      s.ticks = l.ticks;
      l.tries = 0;
      l.note = "";
      if (status === "armed") l.tickAt = now();
    }
    if (JSON.stringify(s) === before) return;
    write(s);
    if (from !== status) logEvent(db, s.tenant, `stop-${status}`, s.id, `${amountText(s.amount)} ${s.coin}: ${say(s, l)}`);
  }

  async function follow(s: Stop) {
    const l = liveOf(s);
    // one never offered, as far as we know, is still looked for now and then while its page is open
    if (s.status === "draft" && !s.offeredUntil && now() - l.baseAt < 30_000) return void (l.price = await priceNow(s.mint));
    const { order, curve, vaultTokens } = await stopAccounts(file, s.wallet, s.id, s);
    const onRollup = async () => {
      try {
        const [found, c] = await Promise.all([read(er, order), read(er, curve)]);
        l.quietSince = null;
        if (c && c.owner === CURVE && c.data.length >= 49 && c.data.readBigUInt64LE(8) > 0n) l.price = toSol(curvePrice(c.data.readBigUInt64LE(16), c.data.readBigUInt64LE(8)));
        const o = found && readOrder(found.data);
        if (o) apply(s, o, false);
      } catch {
        l.quietSince ??= now();
      }
    };
    // while it is armed the rollup has the order; Solana is asked now and then, and as soon as that changes
    if (s.status === "armed" && now() - l.baseAt < 30_000) await onRollup();
    if (s.status !== "armed" || now() - l.baseAt >= 30_000) {
      // read together: an order whose coin account is gone was refunded, whatever a later commit from the rollup says
      l.baseAt = now(); // before asking: Solana not answering must not keep the rollup from being read
      const { value } = await rpc.getMultipleAccounts([address(order), address(vaultTokens)], { encoding: "base64", commitment: "confirmed" }).send(quick());
      const [found, vault] = value;
      const data = found && (getBase64Encoder().encode(found.data[0]) as Uint8Array);
      const o = data && [file.programId, file.delegationProgram].includes(found.owner) ? readOrder(data) : null;
      if (o && !vault && o.status !== STATUS.indexOf("sold")) apply(s, { ...o, status: STATUS.indexOf("refunded") }, true);
      else if (found?.owner === file.delegationProgram) await onRollup();
      else if (o) apply(s, o, true);
      // an order that is there but could not be read is not known to be a draft
      if (!found || s.status !== "draft") l.readAt = l.baseAt;
      if (found?.owner !== file.delegationProgram) l.price = await priceNow(s.mint);
    }
    await links(s, l, order).catch(() => {});
  }

  // The transactions behind the order, for its page. Missing ones are looked for a few times, then left out.
  async function links(s: Stop, l: Live, order: string) {
    const last = s.status === "sold" ? "sell" : s.status === "refunded" ? "refund" : null;
    const wantFire = s.reason !== null && !s.tx.fire;
    if (s.status === "draft" || l.tries >= 5 || !(!s.tx.arm || wantFire || (last && !s.tx[last]))) return;
    l.tries++;
    const list = async (chain: Chain) => (await chain.getSignaturesForAddress(address(order), { limit: 50, commitment: "confirmed" }).send(quick())).filter((x) => x.err === null).map((x) => x.signature as string);
    const base = !s.tx.arm || (last && !s.tx[last]) ? await list(rpc) : [];
    const add: Partial<Stop["tx"]> = {};
    if (!s.tx.arm && base.length) add.arm = base.at(-1)!;
    if (last && !s.tx[last] && base.length > 1) add[last] = base[0];
    if (wantFire) {
      // the last price check that ran is the one that fired; the rollup's own bookkeeping comes after it
      for (const sig of (await list(er)).slice(0, 12)) {
        const found: any = await er.getTransaction(sig as Signature, { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 1 } as never).send(quick()).catch(() => null);
        if (!found?.meta?.logMessages?.some((x: string) => x.endsWith("Instruction: Tick"))) continue;
        add.fire = sig;
        break;
      }
    }
    const url = (name: string, sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${name === "fire" ? `custom&customUrl=${encodeURIComponent(file.er)}` : "devnet"}`;
    if (Object.keys(add).length) save(s, { tx: { ...s.tx, ...Object.fromEntries(Object.entries(add).map(([name, sig]) => [name, url(name, sig!)])) } });
  }

  /** Reads the order's chain state at most once a second however many ask; `s` is brought up to date. */
  async function refresh(s: Stop, fresh = false) {
    const l = liveOf(s);
    if (l.reading) await l.reading.catch(() => {});
    if (fresh || now() - l.at >= 1_000) {
      if (!l.reading) {
        l.at = now();
        // the reading works on the stored order, not on whichever copy asked first
        const kept = load(s.tenant, s.id);
        l.reading = (kept ? follow(kept) : Promise.resolve()).finally(() => (l.reading = null));
      }
      await l.reading.catch(() => {});
    }
    Object.assign(s, load(s.tenant, s.id) ?? {});
    return l;
  }

  // ---- signing

  async function build(s: Stop, action: Action, floorBps: number) {
    if (action === "cancel") return { instructions: [await cancelInstruction(file, s.wallet, s.id)], chain: er, compute: 0 };
    if (action === "floor") return { instructions: [await floorInstruction(file, s.wallet, s.id, floorBps)], chain: rpc, compute: 0 };
    if (action === "refund") {
      return { instructions: await refund(s), chain: rpc, compute: 0 };
    }
    const coin = await coinNow(s.mint);
    if (action === "sell") return { instructions: [await sellInstruction(file, s.wallet, s.id, coin)], chain: rpc, compute: 400_000 };
    const info = await poolInfo(rpc, s.mint);
    if (!info) throw new RowError(409, "we can't read this coin's price right now; try again in a minute");
    const p = curvePrice(coin.sol, coin.token);
    if (crossed(terms(s), p, p)) throw new RowError(409, "the price has already passed where this stop would sell; make a new one");
    if ((await held(s)) < BigInt(s.amount)) throw new RowError(409, `this wallet holds fewer than ${amountText(s.amount)} ${s.coin} now; make a new stop`);
    sellable(s.coin, coin, info.feeBps, terms(s), BigInt(s.amount), s.floorBps);
    const armTerms = { ...terms(s), amount: BigInt(s.amount), floorBps: s.floorBps, confirm: CONFIRM, interval: INTERVAL, expiry: BigInt(Math.floor(now() / 1000) + Math.round(s.hours * 3600)) };
    return { instructions: [await armInstruction(file, s.wallet, s.id, coin, armTerms), await delegateInstruction(file, s.wallet, s.id)], chain: rpc, compute: 400_000 };
  }

  // the owner's token account may have been closed since, and the coins need somewhere to land
  const refund = async (s: Stop) => [await ownerTokensIfMissing(s.wallet, s.wallet, s), await refundInstruction(file, s.wallet, s.id, s, true)];

  const life = async (chain: Chain) => (await chain.getLatestBlockhash({ commitment: "confirmed" }).send(quick())).value;

  async function tx(s: Stop, body: any) {
    const action = body?.action as Action;
    if (!["arm", "cancel", "sell", "refund", "floor"].includes(action)) throw new RowError(400, "action is arm, cancel, sell, refund or floor");
    const l = await refresh(s, true);
    if (!actions(s, l).includes(action)) throw new RowError(409, `nothing to do: ${say(s, l)}`);
    const floorPct = body.floorPct;
    if (action === "floor" && !(typeof floorPct === "number" && floorPct >= 0 && floorPct <= MAX_FLOOR_PCT)) throw new RowError(400, "the least you accept is 0 to 50 percent under the trigger");
    const { instructions, chain, compute } = await build(s, action, Math.round((floorPct ?? 0) * 100));
    const until = await life(chain);
    // the terms in it must still be the stored ones
    if (action === "arm" && !same(load(s.tenant, s.id), s)) throw new RowError(409, "this stop changed while it was being prepared; look at it again");
    const name = `${s.tenant}:${s.id}`;
    // held without the compute limit, which a wallet may set its own way
    const recent = (offered.get(name) ?? []).filter((o) => now() - o.at < 2 * OFFER_MS).slice(-9);
    offered.set(name, [...recent, { action, message: compile(s.wallet, instructions, until).messageBytes as unknown as Uint8Array, at: now() }]);
    if (action === "arm") save(s, { offeredUntil: now() + OFFER_MS });
    return { transaction: getBase64EncodedWireTransaction(compile(s.wallet, [...(compute ? [computeLimit(compute)] : []), ...instructions], until)), send: chain === er ? ("rollup" as const) : ("base" as const) };
  }

  /** What the wallet signed, or the signature of what it sent itself: taken only if it is what tx() gave out. */
  async function send(s: Stop, body: any) {
    const { action, transaction, signature } = body ?? {};
    const given = (offered.get(`${s.tenant}:${s.id}`) ?? []).filter((o) => o.action === action);
    const wrong = () => new RowError(400, "that is not this stop's transaction signed by its wallet");
    if (!given.length) throw new RowError(409, "open the page again and start over");
    const chain = action === "cancel" ? er : rpc;
    let sent: string;
    if (typeof transaction === "string") {
      let ok = false;
      for (const o of given) ok ||= await signedWithBudget(transaction, o.message as unknown as ArrayLike<number>, s.wallet).catch(() => false);
      if (!ok) throw wrong();
      const result = await sendIfSimulates(chain, transaction as Base64EncodedWireTransaction).catch(() => null);
      if (!result) throw new RowError(502, "the network did not answer; look at the status above before trying again");
      if (!result.sent) throw new RowError(409, action === "sell" && tooLittle(result.err) ? "the pool would pay less than the least you accept" : "the network refused it in a test run, so it was not sent");
      sent = result.signature;
    } else {
      if (chain === er || typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new RowError(400, "a signed transaction or its signature is required");
      const found = await landed(signature);
      if (!found) return { signature, confirmed: false };
      const message = getTransactionDecoder().decode(getBase64Encoder().encode(found.transaction[0])).messageBytes as unknown as Uint8Array;
      // It is on the chain already, so only what it did matters: a wallet may have put checks of its own around our part.
      const did = ourPart(message, s.wallet);
      if (!did || !given.some((o) => ourPart(o.message, s.wallet) === did)) throw wrong();
      if (found.meta?.err) throw new RowError(409, "the network ran that transaction and it failed");
      sent = signature;
    }
    Object.assign(liveOf(s), { at: 0, baseAt: 0 });
    return { signature: sent, confirmed: typeof transaction !== "string" };
  }
  // this program's instructions in a transaction the wallet paid for, as text to compare
  function ourPart(message: Uint8Array, wallet: string) {
    const m = getCompiledTransactionMessageDecoder().decode(message) as any;
    const ours = m.instructions.filter((i: any) => m.staticAccounts[i.programAddressIndex] === file.programId);
    return m.staticAccounts[0] === wallet && ours.length ? JSON.stringify(ours.map((i: any) => [i.accountIndices.map((n: number) => m.staticAccounts[n]), Buffer.from(i.data ?? []).toString("hex")])) : null;
  }
  async function landed(signature: string) {
    for (let i = 0; i < 15; i++) {
      const found = await rpc.getTransaction(signature as Signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 }).send(quick()).catch(() => null);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  }

  // The fee key signs as payer only. The program pays the owner and nobody else, and enforces the order's own floor.
  // A sale comes after a trigger; the coins go back after a cancel, an expiry, or once the coin has left its curve.
  async function push(s: Stop) {
    const l = liveOf(s);
    if (feeKey && l.unstarted && s.status === "armed" && now() - s.changedAt >= SALE_MS && now() >= l.sellAt) {
      l.sellAt = now() + RETRY_MS;
      await sendIfSimulates(er, getBase64EncodedWireTransaction(await partiallySignTransaction([feeKey.keyPair], compile(feeKey.address, [await startInstruction(file, s.wallet, s.id)], await life(er)))));
      return;
    }
    if (!feeKey || RANK[s.status] !== 2 || !l.settled || now() - s.changedAt < SALE_MS || now() < l.sellAt) return;
    l.sellAt = now() + RETRY_MS;
    const { ownerTokens, curve } = await stopAccounts(file, s.wallet, s.id, s);
    const c = s.status === "fired" ? await read(rpc, curve) : null;
    const selling = s.status === "fired" && !late(s) && c?.data[48] === 0;
    if (!selling && !(await read(rpc, ownerTokens))) {
      // opening it costs a deposit that the owner would keep, so it is the owner's to pay
      l.note = "Your wallet's account for this coin is closed: the button here opens it again.";
      return;
    }
    const instructions = selling ? [computeLimit(400_000), await sellInstruction(file, s.wallet, s.id, await coinNow(s.mint))] : [await refundInstruction(file, s.wallet, s.id, s, false)];
    const result = await sendIfSimulates(rpc, getBase64EncodedWireTransaction(await partiallySignTransaction([feeKey.keyPair], compile(feeKey.address, instructions, await life(rpc)))));
    l.note = selling && !result.sent && tooLittle(result.err) ? "The pool is paying less than the least you accept." : "";
  }

  return {
    put,
    async list(tenant: string) {
      return { stops: await Promise.all(of(tenant).map(viewed)) };
    },
    async delete(tenant: string, id: string) {
      const s = load(tenant, id);
      if (!s) throw new RowError(404, "no such stop");
      await mayChange(s);
      remove(s);
      logEvent(db, tenant, "stop-removed", id);
      return { deleted: true };
    },
    /** By the key in its link, whoever's it is. */
    open(id: string, k: string) {
      const got = Buffer.from(k);
      const s = db.prepare("SELECT body, tenant FROM stops WHERE id = ?").all(id).map(parse).find((x) => {
        const want = Buffer.from(key(x));
        return got.length === want.length && timingSafeEqual(got, want);
      });
      if (!s) throw new RowError(404, "no such stop");
      return s;
    },
    async state(s: Stop) {
      const l = await refresh(s);
      const [seen, usd] = await Promise.all([viewed(s), solUsd().catch(() => null)]);
      return { ...seen, asOf: now(), say: say(s, l), actions: actions(s, l), facts: facts(s, seen.priceSol, usd), sells: sells(s, seen.priceSol) };
    },
    tx,
    send,
    /** One pass over the orders still moving. A failure of one is that one's alone. */
    async watch() {
      const active = (db.prepare("SELECT body, tenant FROM stops WHERE json_extract(body, '$.status') IN ('armed', 'fired', 'cancelled', 'expired') OR (json_extract(body, '$.status') = 'draft' AND json_extract(body, '$.offeredUntil') > ?)").all(now() - 600_000)).map(parse);
      const due = active.filter((s) => now() - liveOf(s).at >= (s.status === "armed" || now() - s.changedAt < 300_000 ? 2_000 : 30_000));
      for (let i = 0; i < due.length; i += 5)
        await Promise.all(due.slice(i, i + 5).map(async (s) => {
          await refresh(s);
          await push(s).catch((e: Error) => console.error(`stop ${s.id}: not sent: ${e.name}`));
        }));
      for (const [name, l] of lives) if (!l.reading && now() - Math.max(l.at, l.sellAt) > 600_000) lives.delete(name);
      for (const [name, list] of offered) if (list.every((o) => now() - o.at > 2 * OFFER_MS)) offered.delete(name);
    },
    /** For an owner who deletes their data: drafts go, what the chain holds, or may hold, stays. */
    async clear(tenant: string) {
      const kept: { id: string; why: string }[] = [];
      let removed = 0;
      await Promise.all(of(tenant).map(async (s) => {
        if (RANK[s.status] === 3) return void kept.push({ id: s.id, why: "it ran: a public record on chain" });
        try {
          await mayChange(s);
          remove(s);
          removed++;
        } catch (e) {
          if (!(e instanceof RowError)) throw e;
          kept.push({ id: s.id, why: s.status === "draft" ? e.message : RANK[s.status] === 3 ? "it ran: a public record on chain" : "a stop that may hold your coins: finish it from its page first" });
        }
      }));
      return { removed, kept };
    },
  };
}
