import assert from "node:assert/strict";
import { test } from "node:test";
import { prices, value, weekChange } from "../src/coingecko.ts";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const SOL = "So11111111111111111111111111111111111111112";
const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
const MISSING = "NoSuchMint1111111111111111111111111111111111";

process.env.COINGECKO_API_KEY = "test";
const asked: string[] = [];
globalThis.fetch = (async (url: string) => {
  asked.push(url);
  const body = url.includes("/token_price/")
    ? { data: { attributes: { token_prices: { [SOL]: "50", [BONK]: "0.00002", [MISSING]: null } } } }
    : url.includes("/exchange_rates")
      ? { rates: { usd: { value: 50_000, type: "fiat" }, inr: { value: 4_500_000, type: "fiat" }, eth: { value: 15, type: "crypto" } } }
      : url.includes("/pools?")
        ? { data: [{ id: `solana_${POOL}` }] }
        : { data: { attributes: { ohlcv_list: [0, 1, 2, 3, 4, 5, 6, 7].map((d) => [9_000_000 - d * 86_400, 0, 0, 0, d === 7 ? 0.00001 : 0.00002, 0]) } } };
  return new Response(JSON.stringify(body));
}) as typeof fetch;

test("prices by mint, with a missing token left unpriced rather than guessed", async () => {
  const p = await prices([SOL, BONK, MISSING]);
  assert.equal(p.get(SOL), 50);
  assert.equal(p.get(BONK), 0.00002);
  assert.equal(p.get(MISSING), null);
  await assert.rejects(prices(["not a mint"]));
});

test("week change compares the latest close with the close seven days before", async () => {
  assert.equal(Math.round((await weekChange(BONK))!), 100);
});

test("holdings in the user's currency; unpriced ones are listed but not totalled", async () => {
  const v = await value([{ symbol: "SOL", mirror: SOL, amount: 2 }, { symbol: "ODD", mirror: MISSING, amount: 5 }], "inr");
  assert.equal(v.total, 2 * 50 * 90);
  assert.deepEqual(v.rows[1], { symbol: "ODD", mirror: MISSING, amount: 5, priced: false });
  assert.equal(v.source, "Data by CoinGecko");
  await assert.rejects(value([], "eth"), /rate for ETH/);
  assert.ok(asked.every((u) => u.startsWith("https://pro-api.coingecko.com/api/v3/")));
});
