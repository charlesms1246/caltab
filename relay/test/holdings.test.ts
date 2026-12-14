import assert from "node:assert/strict";
import { test } from "node:test";
import { holdings, SOL_MINT } from "../src/holdings.ts";

process.env.COINGECKO_API_KEY = "test";
globalThis.fetch = (async (url: string) =>
  new Response(JSON.stringify(url.includes("/token_price/") ? { data: { attributes: { token_prices: { [SOL_MINT]: "100" } } } } : url.includes("/exchange_rates") ? { rates: { usd: { value: 1, type: "fiat" } } } : {}))) as typeof fetch;

const COIN = "CoinMint11111111111111111111111111111111111";
const NOPOOL = "NoPoolMint111111111111111111111111111111111";
const account = (mint: string, amount: string, decimals = 6) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });
const rpc = {
  getBalance: () => ({ send: async () => ({ value: 1_500_000_000n }) }),
  getTokenAccountsByOwner: () => ({ send: async () => ({ value: [account(SOL_MINT, "500000000", 9), account(COIN, "2000000000"), account(NOPOOL, "7000000"), account("EmptyMint111111111111111111111111111111111", "0")] }) }),
};

test("SOL from CoinGecko, a token from its pool in SOL, a token without a pool left unpriced", async () => {
  const h = await holdings(rpc as never, "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN", "usd", async (m) => (m === COIN ? 0.001 : null));
  assert.deepEqual(h.rows.map((r) => [r.mint, r.amount, r.priced]), [[SOL_MINT, 2, true], [COIN, 2000, true], [NOPOOL, 7, false]]);
  assert.equal(h.total, 2 * 100 + 2000 * 0.001 * 100);
  assert.equal(h.network, "devnet");
});
