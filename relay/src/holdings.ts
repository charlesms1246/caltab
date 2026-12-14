// What a wallet holds on devnet, in the user's currency. CoinGecko has no devnet, so a token is priced
// from its own pool in SOL, and SOL from CoinGecko. A token with no pool stays unpriced.
import { address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { inFiat, price, weekChange, type Priced } from "./coingecko.ts";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export async function holdings(rpc: Rpc<SolanaRpcApi>, wallet: string, fiat: string, poolPrice: (mint: string) => Promise<number | null>) {
  const [{ value: lamports }, { value: accounts }] = await Promise.all([
    rpc.getBalance(address(wallet), { commitment: "confirmed" }).send(),
    rpc.getTokenAccountsByOwner(address(wallet), { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }).send(),
  ]);
  const held = new Map<string, number>();
  for (const a of accounts as any[]) {
    const { mint, tokenAmount } = a.account.data.parsed.info;
    held.set(mint, (held.get(mint) ?? 0) + Number(tokenAmount.amount) / 10 ** tokenAmount.decimals);
  }
  const sol = (Number(lamports) / 1e9) + (held.get(SOL_MINT) ?? 0);
  held.delete(SOL_MINT);
  const [solUsd, solWeek] = await Promise.all([price(SOL_MINT), weekChange(SOL_MINT).catch(() => null)]);
  const tokens = await Promise.all(
    [...held].filter(([, amount]) => amount > 0).map(async ([mint, amount]): Promise<Priced> => {
      const inSol = await poolPrice(mint).catch(() => null);
      // shortcut: symbol is the shortened mint, upgrade to token metadata if the page needs names
      return { symbol: `${mint.slice(0, 4)}…${mint.slice(-4)}`, mint, amount, usd: inSol && solUsd ? inSol * solUsd : null, weekPct: null, source: "devnet pool" };
    }),
  );
  const items: Priced[] = [{ symbol: "SOL", mint: SOL_MINT, amount: sol, usd: solUsd, weekPct: solWeek, source: "CoinGecko" }, ...tokens];
  return { wallet, network: "devnet", ...(await inFiat(items, fiat)) };
}
