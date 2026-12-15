// What a wallet holds, in the user's currency. On mainnet CoinGecko prices every token by its mint.
// CoinGecko has no devnet, so there a token is priced from its own pool in SOL, and SOL from CoinGecko.
// A token with no price stays unpriced; nothing is guessed.
import { address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { inFiat, prices, weekChange, type Priced } from "./coingecko.ts";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
// classic coins and Token-2022 coins (pump.fun's newer ones) live under different programs
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"].map((p) => address(p));
// shortcut: week change for the 20 largest holdings only, to bound CoinGecko calls; raise if wallets need more
const WEEK_FOR = 20;

export type Network = "devnet" | "mainnet";

export async function holdings(rpc: Rpc<SolanaRpcApi>, wallet: string, fiat: string, network: Network, poolPrice: (mint: string) => Promise<number | null>, names: Record<string, string> = {}) {
  const [{ value: lamports }, ...lists] = await Promise.all([
    rpc.getBalance(address(wallet), { commitment: "confirmed" }).send(),
    ...TOKEN_PROGRAMS.map((programId) => rpc.getTokenAccountsByOwner(address(wallet), { programId }, { encoding: "jsonParsed", commitment: "confirmed" }).send()),
  ]);
  const held = new Map<string, number>();
  for (const a of lists.flatMap((l) => l.value) as any[]) {
    const { mint, tokenAmount } = a.account.data.parsed.info;
    held.set(mint, (held.get(mint) ?? 0) + Number(tokenAmount.amount) / 10 ** tokenAmount.decimals);
  }
  const sol = Number(lamports) / 1e9 + (held.get(SOL_MINT) ?? 0);
  held.delete(SOL_MINT);
  const coins = [...held].filter(([, amount]) => amount > 0);
  const usd = await prices([SOL_MINT, ...(network === "mainnet" ? coins.map(([m]) => m) : [])]);
  const solUsd = usd.get(SOL_MINT) ?? null;
  const tokens = await Promise.all(
    coins.map(async ([mint, amount]): Promise<Priced> => {
      const inSol = network === "devnet" ? await poolPrice(mint).catch(() => null) : null;
      const p = network === "mainnet" ? (usd.get(mint) ?? null) : inSol && solUsd ? inSol * solUsd : null;
      // a listed coin by its name; any other by its shortened mint
      return { symbol: names[mint] ?? `${mint.slice(0, 4)}…${mint.slice(-4)}`, mint, amount, usd: p, weekPct: null, source: network === "mainnet" ? "CoinGecko" : "devnet pool" };
    }),
  );
  const items: Priced[] = [{ symbol: "SOL", mint: SOL_MINT, amount: sol, usd: solUsd, weekPct: null, source: "CoinGecko" }, ...tokens];
  // the week's change comes from CoinGecko, so only for what it prices
  const largest = items.filter((i) => i.usd && i.source === "CoinGecko").sort((a, b) => b.amount * b.usd! - a.amount * a.usd!).slice(0, WEEK_FOR);
  await Promise.all(largest.map(async (i) => (i.weekPct = await weekChange(i.mint).catch(() => null))));
  return { wallet, network, ...(await inFiat(items, fiat)) };
}
