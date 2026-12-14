import assert from "node:assert/strict";
import { test } from "node:test";
import { holdings } from "../src/holdings.ts";

process.env.COINGECKO_API_KEY = "test";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
globalThis.fetch = (async (url: string) =>
  new Response(JSON.stringify(url.includes("/token_price/") ? { data: { attributes: { token_prices: { [BONK]: "0.00002", [USDC]: "1" } } } } : url.includes("/exchange_rates") ? { rates: { usd: { value: 1, type: "fiat" } } } : {}))) as typeof fetch;

const spot = { tusdMint: "TusdMint11111111111111111111111111111111111", markets: [{ symbol: "BONK", mint: "TbonkMint1111111111111111111111111111111111", mirror: BONK, decimals: 6 }, { symbol: "JUP", mint: "TjupMint11111111111111111111111111111111111", mirror: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals: 6 }] };
const account = (mint: string, amount: string) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount } } } } } });
const rpc = { getTokenAccountsByOwner: () => ({ send: async () => ({ value: [account(spot.tusdMint, "25000000"), account(spot.markets[0].mint, "1000000000000"), account(spot.markets[1].mint, "0"), account("SomeOtherMint111111111111111111111111111111", "5")] }) }) };

test("listed test tokens with a balance, as 6-decimal amounts, valued at the mirrored mainnet price", async () => {
  const h = await holdings(rpc as never, spot, "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN", "usd");
  assert.deepEqual(h.rows.map((r) => [r.symbol, r.amount]), [["tUSD", 25], ["BONK", 1_000_000]]);
  assert.equal(h.total, 25 + 20);
  assert.equal(h.network, "devnet");
});
