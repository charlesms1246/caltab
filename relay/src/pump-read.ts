// The live side of pump.fun: a coin's pool and price, read through the relay's own RPC.
// Kept apart from the builders, which the browser bundles also import.
import { address, getAddressDecoder, type Rpc as R, type SolanaRpcApi } from "@solana/kit";
import { AMM, bondingCurve, CURVE, GLOBAL } from "./pump.ts";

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
  // graduated coin: its pool by base mint, priced on the two vaults' balances
  const pools = await rpc
    .getProgramAccounts(AMM, { encoding: "base64", filters: [{ dataSize: 301n }, { memcmp: { offset: 43n, bytes: mint as never, encoding: "base58" } }] })
    .send();
  const first = (pools as unknown as { pubkey: string; account: { data: [string, string] } }[])[0];
  if (!first) return null;
  const p = Buffer.from(first.account.data[0], "base64");
  const bal = async (offset: number) => BigInt((await rpc.getTokenAccountBalance(dec.decode(p.subarray(offset, offset + 32))).send()).value.amount);
  return { token: await bal(139), sol: await bal(171), feeBps: 125n, pool: first.pubkey, program: AMM };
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

// A coin named by its mint alone: its curve gives the creator, its mint account gives the token program.
// Null unless the coin is still on its bonding curve.
export async function resolveCoin(rpc: Rpc, mint: string, symbol = mint) {
  const [curve, token] = await Promise.all([liveCoin(rpc, mint), account(rpc, mint)]);
  if (!curve || curve.complete || !token) return null;
  return { symbol, mint, program: CURVE as string, pool: await bondingCurve(mint), tokenProgram: token.owner, creator: curve.creator };
}
