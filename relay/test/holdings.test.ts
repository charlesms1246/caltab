import assert from "node:assert/strict";
import { test } from "node:test";
import { holdings, SOL_MINT } from "../src/holdings.ts";

process.env.COINGECKO_API_KEY = "test";
globalThis.fetch = (async (url: string) =>
  new Response(JSON.stringify(url.includes("/token_price/") ? { data: { attributes: { token_prices: { [SOL_MINT]: "100", [COIN]: "0.5" } } } } : url.includes("/exchange_rates") ? { rates: { usd: { value: 1, type: "fiat" } } } : {}))) as typeof fetch;

const COIN = "CoinMint11111111111111111111111111111111111";
const T22 = "T22Mint111111111111111111111111111111111111";
const NOPOOL = "NoPoodMint111111111111111111111111111111111";
const account = (mint: string, amount: string, decimals = 6) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });
const rpc = {
  getBalance: () => ({ send: async () => ({ value: 1_500_000_000n }) }),
  getTokenAccountsByOwner: (_: unknown, { programId }: { programId: string }) => ({ send: async () => ({ value: programId.startsWith("Tokenz") ? [account(T22, "3000000")] : [account(SOL_MINT, "500000000", 9), account(COIN, "2000000000"), account(NOPOOL, "7000000"), account("EmptyMint111111111111111111111111111111111", "0")] }) }),
};

test("devnet: SOL from CoinGecko, a token from its pool in SOL, Token-2022 coins too, no pool left unpriced", async () => {
  const h = await holdings(rpc as never, "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN", "usd", "devnet", async (m) => (m === COIN ? 0.001 : null));
  assert.deepEqual(h.rows.map((r) => [r.mint, r.amount, r.priced]), [[SOL_MINT, 2, true], [COIN, 2000, true], [NOPOOL, 7, false], [T22, 3, false]]);
  assert.equal(h.total, 2 * 100 + 2000 * 0.001 * 100);
  assert.equal(h.network, "devnet");
});

test("mainnet: every token priced by CoinGecko from its mint, never from a pool", async () => {
  const h = await holdings(rpc as never, "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN", "usd", "mainnet", async () => { throw new Error("no pool reads on mainnet"); });
  assert.deepEqual(h.rows.map((r) => [r.mint, r.priced]), [[SOL_MINT, true], [COIN, true], [NOPOOL, false], [T22, false]]);
  assert.equal(h.total, 2 * 100 + 2000 * 0.5);
});

test("a listed coin shows by its name, any other by its shortened mint", async () => {
  const h = await holdings(rpc as never, "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN", "usd", "devnet", async (m) => (m === COIN ? 0.001 : null), { [COIN]: "PULSE" });
  assert.deepEqual(h.rows.map((r) => r.symbol), ["SOL", "PULSE", "NoPo…1111", "T22M…1111"]);
});
