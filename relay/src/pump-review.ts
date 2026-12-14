// Reads a pump.fun order transaction back into plain terms, without using the code that built it,
// and says where it differs from the row.
import { MEMO_PROGRAM_ADDRESS } from "@solana-program/memo";
import { decompileTransactionMessage, getCompiledTransactionMessageDecoder, type Instruction, type Transaction } from "@solana/kit";
import { parseCreateAccountWithSeedInstruction, SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import { IntegerOperator, parseAssertSysvarClockInstruction } from "lighthouse-sdk";
import { ONCE_LAMPORTS, onceAddress, onceSeed } from "./once.ts";
import type { Row } from "./order.ts";
import { AMM, CURVE, scale, solBound, tokenAccount, type PumpVenue } from "./pump.ts";
import { LIGHTHOUSE } from "./tx.ts";

const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const BUY = "66063d1201daebea";
const SELL = "33e685a4017f83ad";
const AMM_BUY = "b817ee6167c5d33d";
const AMM_SELL = "5df6823ce7e940b2";
const WSOL = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

// Throws on anything that is not: nonce advance, two clock checks, the run-once account, a token
// account for the buyer, one curve order, one memo.
export async function describePump(tx: Transaction, venue: PumpVenue) {
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes), { lastValidBlockHeight: 0n });
  const ixs = [...message.instructions] as Instruction[];
  const wallet = message.feePayer.address as string;
  if (Object.keys(tx.signatures).join() !== wallet) throw new Error("another signer is required");

  const durable = ixs[0]?.programAddress === SYSTEM_PROGRAM_ADDRESS;
  if (durable) {
    const data = ixs.shift()!.data ?? new Uint8Array();
    if (data.length !== 4 || data[0] !== 4 || data[1] || data[2] || data[3]) throw new Error("a system instruction that is not a nonce advance");
  }
  const clock = (ix: Instruction | undefined, operator: IntegerOperator) => {
    if (ix?.programAddress !== LIGHTHOUSE) throw new Error("unexpected instructions");
    const { assertion } = parseAssertSysvarClockInstruction(ix as never).data;
    if (assertion.__kind !== "UnixTimestamp" || assertion.operator !== operator) throw new Error("unexpected time check");
    return Number(assertion.value);
  };
  const notBefore = clock(ixs.shift(), IntegerOperator.GreaterThanOrEqual);
  const notAfter = clock(ixs.shift(), IntegerOperator.LessThanOrEqual);

  const memoIx = ixs.pop();
  if (memoIx?.programAddress !== MEMO_PROGRAM_ADDRESS) throw new Error("unexpected instructions");
  const memo = new TextDecoder().decode(memoIx.data as Uint8Array);
  const rowId = memo.replace(/^caltab:/, "");

  let deposit = 0;
  if (!durable) {
    const once = ixs.shift();
    if (once?.programAddress !== SYSTEM_PROGRAM_ADDRESS) throw new Error("unexpected instructions");
    const { data, accounts: a } = parseCreateAccountWithSeedInstruction(once as never);
    const ok =
      data.discriminator === 3 && data.base === wallet && a.payer.address === wallet && data.seed === onceSeed(rowId) &&
      data.amount === ONCE_LAMPORTS && data.space === 0n && data.programAddress === SYSTEM_PROGRAM_ADDRESS &&
      a.newAccount.address === (await onceAddress(wallet, rowId));
    if (!ok) throw new Error("a system instruction that is not this row's run-once account");
    deposit = Number(ONCE_LAMPORTS);
  }

  // a PumpSwap order ends with closing the wrapped-SOL account; a curve order ends with the order itself
  const last = ixs.pop();
  const close = last?.programAddress === TOKEN_PROGRAM ? last : undefined;
  const order = close ? ixs.pop() : last;
  let side: "buy" | "sell" | null = null;
  let mint: string;
  let units: bigint;
  let bound: bigint;
  if (order?.programAddress === AMM) {
    // PumpSwap: [wrapped-SOL account][a buy puts its worst case in it, then makes the buyer's own token account] swap, close
    const wsol = await tokenAccount(wallet, WSOL, TOKEN_PROGRAM);
    const a = order.accounts!.map((x) => x.address as string);
    const data = Buffer.from(order.data as Uint8Array);
    const head = data.subarray(0, 8).toString("hex");
    side = head === AMM_BUY ? "buy" : head === AMM_SELL ? "sell" : null;
    if (!side || data.length !== 24 || a.length !== 17 || a[1] !== wallet || a[4] !== WSOL || a[6] !== wsol) throw new Error("not a plain PumpSwap buy or sell");
    mint = a[3];
    units = data.readBigUInt64LE(8);
    bound = data.readBigUInt64LE(16);
    const closeOk = close && close.data?.length === 1 && close.data[0] === 9 && close.accounts?.map((x) => x.address as string).join() === [wsol, wallet, wallet].join();
    if (!closeOk) throw new Error("unexpected instructions");
    const ata = (ix: Instruction | undefined, forMint: string) => {
      const x = ix?.accounts?.map((y) => y.address as string) ?? [];
      return ix?.programAddress === ATA && ix.data?.length === 1 && ix.data[0] === 1 && x[0] === wallet && x[2] === wallet && x[3] === forMint;
    };
    const expectedShape = side === "buy" ? 4 : 1;
    if (ixs.length !== expectedShape || !ata(ixs[0], WSOL)) throw new Error("unexpected instructions");
    if (side === "buy") {
      const [, transfer, sync, base] = ixs;
      const t = Buffer.from((transfer?.data as Uint8Array) ?? []);
      const tAccounts = transfer?.accounts?.map((y) => y.address as string) ?? [];
      // the worst case, and no more, goes into the wrapped-SOL account the order spends from
      const wraps = transfer?.programAddress === SYSTEM_PROGRAM_ADDRESS && t.length === 12 && t.readUInt32LE(0) === 2 && t.readBigUInt64LE(4) === bound && tAccounts[0] === wallet && tAccounts[1] === wsol;
      const synced = sync?.programAddress === TOKEN_PROGRAM && sync.data?.length === 1 && sync.data[0] === 17 && sync.accounts?.[0]?.address === wsol;
      if (!wraps || !synced || !ata(base, mint)) throw new Error("unexpected instructions");
    }
  } else {
    if (close || order?.programAddress !== CURVE) throw new Error("unexpected instructions");
    // what is left, if anything, is the buyer's own token account, made only for the buyer
    for (const ix of ixs) {
      const a = ix.accounts?.map((x) => x.address as string) ?? [];
      if (ix.programAddress !== ATA || ix.data?.length !== 1 || ix.data[0] !== 1 || a[0] !== wallet || a[2] !== wallet) throw new Error("unexpected instructions");
    }
    if (ixs.length > 1) throw new Error("unexpected instructions");
    const data = Buffer.from(order.data as Uint8Array);
    const head = data.subarray(0, 8).toString("hex");
    side = head === BUY ? "buy" : head === SELL ? "sell" : null;
    if (!side || data.length !== (side === "buy" ? 25 : 24) || (side === "buy" && data[24] !== 0)) throw new Error("not a plain pump.fun buy or sell");
    const accounts = order.accounts!.map((a) => a.address as string);
    if (accounts[6] !== wallet) throw new Error("order is not for this wallet");
    mint = accounts[2];
    units = data.readBigUInt64LE(8);
    bound = data.readBigUInt64LE(16);
  }
  const market = venue.markets.find((m) => m.mint === mint);
  if (!market) throw new Error("unknown coin");
  return {
    wallet,
    market: market.symbol,
    mint: market.mint,
    side,
    units: Number(units) / 1e6,
    // the most SOL a buy may cost, or the least a sell may return
    bound,
    notBefore,
    notAfter,
    deposit,
    memo,
  };
}

export type PumpView = Awaited<ReturnType<typeof describePump>>;

// The names of the fields where the transaction is not the row.
export function pumpDifferences(view: PumpView, row: Row): string[] {
  const checks: [string, boolean][] = [
    ["wallet", view.wallet === row.wallet],
    ["coin", view.market === row.market],
    ["side", view.side === row.side],
    ["amount", BigInt(Math.round(view.units * 1e6)) === scale(row.units, 6)],
    ["worst case", view.bound === solBound(row)],
    ["not before", view.notBefore === row.notBefore],
    ["not after", view.notAfter === row.notAfter],
    ["receipt", view.memo === `caltab:${row.id}`],
  ];
  return checks.filter(([, ok]) => !ok).map(([name]) => name);
}

// dollars the way a person reads a small amount: two figures, never in e-notation
export const money = (usd: number) => {
  if (!(usd > 0)) return "0";
  // two significant figures, then no trailing zeros past the cents
  const fixed = usd >= 1 ? usd.toFixed(2) : usd.toFixed(Math.min(10, 1 - Math.floor(Math.log10(usd))));
  return fixed.replace(/(\.\d\d\d*?)0+$/, "$1");
};

// A SOL amount, with its dollars beside it when SOL has a price; without one, the SOL alone, never a guess.
const sol = (lamports: bigint | number, solUsd: number | null = null) => {
  const amount = Number(lamports) / 1e9;
  return `${amount.toFixed(9).replace(/0+$/, "").replace(/\.$/, "")} SOL${solUsd ? ` (about $${money(amount * solUsd)})` : ""}`;
};
const tokens = (n: number) => `${n.toLocaleString("en-US", { maximumFractionDigits: 6 })}`;

// What the review page says, in plain words. `est` is the pool's own figure right now, or null if it cannot be read.
// `solUsd` is CoinGecko's price of SOL in dollars, or null when it has none.
export function pumpLines(view: PumpView, est: { sol: bigint; fee: bigint; feeBps: number } | null, symbol = view.market, solUsd: number | null = null): [string, string][] {
  const buy = view.side === "buy";
  const coins = `${tokens(view.units)} ${symbol}`;
  const about = est ? `about ${sol(est.sol, solUsd)}` : "about the pool's price (we couldn't read it just now)";
  return [
    ["You give", buy ? `${about}, never more than ${sol(view.bound, solUsd)}` : coins],
    ["You get", buy ? coins : `${about}, never less than ${sol(view.bound, solUsd)}`],
    [buy ? "Worst case you pay" : "Worst case you receive", sol(view.bound, solUsd)],
    ["pump.fun fee", est ? `about ${sol(est.fee, solUsd)} (${est.feeBps / 100}%), already counted above` : "included in the amounts above"],
    ["This order expires", new Date(view.notAfter * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC")],
    ["Wallet", view.wallet],
  ];
}
