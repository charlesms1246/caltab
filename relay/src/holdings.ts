// A wallet's devnet test tokens, each valued at the CoinGecko price of the mainnet token it stands for.
import { address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { value } from "./coingecko.ts";

export type Spot = { tusdMint: string; markets: { symbol: string; mint: string; mirror: string; decimals: number }[] };

const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
// one test dollar is worth one US dollar
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export async function holdings(rpc: Rpc<SolanaRpcApi>, spot: Spot, wallet: string, fiat: string) {
  const { value: accounts } = await rpc.getTokenAccountsByOwner(address(wallet), { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }).send();
  const raw = new Map<string, bigint>();
  for (const a of accounts as any[]) {
    const info = a.account.data.parsed.info;
    raw.set(info.mint, (raw.get(info.mint) ?? 0n) + BigInt(info.tokenAmount.amount));
  }
  const listed = [{ symbol: "tUSD", mint: spot.tusdMint, mirror: USDC, decimals: 6 }, ...spot.markets];
  const held = listed.filter((m) => raw.get(m.mint)).map((m) => ({ symbol: m.symbol, mirror: m.mirror, amount: Number(raw.get(m.mint)!) / 10 ** m.decimals }));
  return { wallet, network: "devnet", ...(await value(held, fiat)) };
}
