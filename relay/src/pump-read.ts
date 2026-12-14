// The live side of pump.fun: a coin's pool and price, read through the relay's own RPC.
// Kept apart from the builders, which the browser bundles also import.
import { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Rpc as R, type SolanaRpcApi } from "@solana/kit";
import { AMM, bondingCurve, CURVE, GLOBAL, type PumpMarket } from "./pump.ts";

const dec = getAddressDecoder();

type Rpc = R<SolanaRpcApi>;

export type Quote = { out: bigint; priceSolPerToken: number; pool: string; program: string };
type Reserves = { token: bigint; sol: bigint; feeBps: bigint; pool: string; program: string };

async function account(rpc: Rpc, addr: string) {
  const { value } = await rpc.getAccountInfo(address(addr), { encoding: "base64" }).send();
  return value ? { owner: value.owner as string, data: Buffer.from(value.data[0], "base64") } : null;
}

async function reserves(rpc: Rpc, mint: string): Promise<Reserves | null> {
  const curve = await bondingCurve(mint);
  const c = await account(rpc, curve);
  if (c && c.owner === CURVE && c.data.length >= 49 && c.data[48] === 0) {
    const g = (await account(rpc, GLOBAL))!.data;
    // virtual reserves, so the quote prices the curve the way the program does
    return { token: c.data.readBigUInt64LE(8), sol: c.data.readBigUInt64LE(16), feeBps: g.readBigUInt64LE(105) + g.readBigUInt64LE(154), pool: curve, program: CURVE };
  }
  // off its curve: its PumpSwap pool, priced on the two vaults' balances and the pool's virtual SOL
  const found = await ammPool(rpc, mint);
  if (!found) return null;
  const [config] = await getProgramDerivedAddress({ programAddress: AMM, seeds: [Buffer.from("global_config")] });
  const g = (await account(rpc, config))!.data;
  const base = BigInt((await rpc.getTokenAccountBalance(address(found.baseVault)).send()).value.amount);
  // liquidity provider, protocol and creator fees, in basis points
  return { token: base, sol: found.sol + found.virtualSol, feeBps: g.readBigUInt64LE(40) + g.readBigUInt64LE(48) + g.readBigUInt64LE(313), pool: found.pool, program: AMM };
}

// SOL per whole token (6 decimals) from the pool, or null when the coin has no pool
export async function poolPrice(rpc: Rpc, mint: string): Promise<number | null> {
  const r = await reserves(rpc, mint);
  return r && r.token > 0n ? (Number(r.sol) / 1e9) / (Number(r.token) / 1e6) : null;
}

// What `amountIn` buys or sells right now: buy spends lamports (fee included) for raw tokens, sell gives raw tokens for lamports.
export async function quote(rpc: Rpc, mint: string, side: "buy" | "sell", amountIn: bigint): Promise<Quote | null> {
  const r = await reserves(rpc, mint);
  if (!r) return null;
  const fee = 10_000n + r.feeBps;
  let out: bigint;
  if (side === "buy") {
    const net = (amountIn * 10_000n) / fee;
    out = (r.token * net) / (r.sol + net);
  } else {
    const gross = (r.sol * amountIn) / (r.token + amountIn);
    out = gross - (gross * r.feeBps) / 10_000n;
  }
  return { out, priceSolPerToken: (Number(r.sol) / 1e9) / (Number(r.token) / 1e6), pool: r.pool, program: r.program };
}

// What an exact token amount costs (buy, fee included) or pays out (sell, fee taken), about, from the pool now.
export async function expected(rpc: Rpc, mint: string, side: "buy" | "sell", tokens: bigint) {
  const r = await reserves(rpc, mint);
  if (!r || (side === "buy" && tokens >= r.token)) return null;
  const gross = side === "buy" ? (r.sol * tokens) / (r.token - tokens) + 1n : (r.sol * tokens) / (r.token + tokens);
  const fee = (gross * r.feeBps) / 10_000n;
  return { sol: side === "buy" ? gross + fee : gross - fee, fee, feeBps: Number(r.feeBps) };
}

// A coin's price in SOL and the fee the program charges on it, or null when it has no pool.
export async function poolInfo(rpc: Rpc, mint: string) {
  const r = await reserves(rpc, mint);
  return r && r.token > 0n ? { priceSol: Number(r.sol) / 1e9 / (Number(r.token) / 1e6), feeBps: Number(r.feeBps), pool: r.pool, program: r.program } : null;
}

// The coin's curve as it is now: who its creator is (the creator vault depends on it) and whether it has graduated.
export async function liveCoin(rpc: Rpc, mint: string) {
  const c = await account(rpc, await bondingCurve(mint));
  if (!c || c.owner !== CURVE || c.data.length < 81) return null;
  return { creator: dec.decode(c.data.subarray(49, 81)), complete: c.data[48] === 1 };
}

const WSOL = "So11111111111111111111111111111111111111112";

// The pool a coin trades on after it leaves its curve, with the SOL in it, or null. A coin that migrated has one
// canonical pool (index 0 under its pool-authority address), which is read directly: the large RPC providers refuse
// to list a busy program's accounts. Otherwise the pools against SOL are listed, and the one with the most SOL wins.
export async function ammPool(rpc: Rpc, mint: string) {
  const read = async (pool: string, d: Buffer) => {
    const quoteVault = dec.decode(d.subarray(171, 203));
    const sol = BigInt((await rpc.getTokenAccountBalance(address(quoteVault)).send()).value.amount);
    // the pool's own virtual SOL (a signed 128-bit number; the low half is all that is ever used)
    return { pool, baseVault: dec.decode(d.subarray(139, 171)), quoteVault, sol, virtualSol: d.length >= 261 ? d.readBigInt64LE(245) : 0n };
  };
  const enc = getAddressEncoder();
  const [authority] = await getProgramDerivedAddress({ programAddress: CURVE, seeds: [Buffer.from("pool-authority"), enc.encode(address(mint))] });
  const [canonical] = await getProgramDerivedAddress({ programAddress: AMM, seeds: [Buffer.from("pool"), Buffer.alloc(2), enc.encode(authority), enc.encode(address(mint)), enc.encode(address(WSOL))] });
  const known = await account(rpc, canonical);
  if (known && known.owner === AMM) return read(canonical, known.data);

  const found = (await rpc
    .getProgramAccounts(AMM, { encoding: "base64", filters: [{ memcmp: { offset: 43n, bytes: mint as never, encoding: "base58" } }, { memcmp: { offset: 75n, bytes: WSOL as never, encoding: "base58" } }] })
    .send()
    .catch(() => [])) as unknown as { pubkey: string; account: { data: [string, string] } }[];
  let best: Awaited<ReturnType<typeof read>> | null = null;
  for (const f of found) {
    const here = await read(f.pubkey, Buffer.from(f.account.data[0], "base64"));
    if (!best || here.sol > best.sol) best = here;
  }
  return best;
}

// A coin named by its mint alone: its curve gives the creator, its mint account gives the token program.
// On its bonding curve, or else on a PumpSwap pool; null if it has neither.
export async function resolveCoin(rpc: Rpc, mint: string, symbol = mint): Promise<PumpMarket | null> {
  const [curve, token] = await Promise.all([liveCoin(rpc, mint), account(rpc, mint)]);
  if (!token) return null;
  if (curve && !curve.complete) return { symbol, mint, program: CURVE as string, pool: await bondingCurve(mint), tokenProgram: token.owner, creator: curve.creator };
  // off its curve: PumpSwap, if there is a pool against SOL
  const pool = await ammPool(rpc, mint);
  return pool ? { symbol, mint, program: AMM as string, pool: pool.pool, tokenProgram: token.owner, creator: "", amm: { baseVault: pool.baseVault, quoteVault: pool.quoteVault } } : null;
}
