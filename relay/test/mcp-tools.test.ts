import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, worst, type Deps } from "../src/mcp.ts";

const wallet = "7vKCPeQsW515wsJ5hpAirJkSwuZmXi7n1u4jCmhcvtw6";
const MINT = "AX8THq4kE2utvd22KPJTau1ZKx92VzFw8SRUoyWYZXBg";
const market = { mark: 2.4e-7, takerFee: 0.01, tickSizeUsd: 1e-10, lotSize: 1, mint: MINT, priceSol: 2.4e-9 };

function fake(extra: Partial<Deps> = {}) {
  const calls: string[] = [];
  const deps: Deps = {
    wallet,
    holdings: async (network, fiat) => (calls.push(`holdings ${network} ${fiat}`), { total: 529.95, rows: [{ symbol: "SOL", amount: 10.0354, priced: true, value: 529.93, weekPct: -3.82 }, { symbol: "ZZZ", amount: 5, priced: false, value: null }] }),
    markets: async (names, network) => (calls.push(`markets ${network} ${names}`), { PULSE: market }),
    solUsd: async () => 100,
    check: async (mint, network) => (calls.push(`check ${network} ${mint}`), { verdict: "unknown", mintable: false }),
    rows: async () => [],
    put: async (id, body: any) => ((calls.push(`put ${id} ${body.market} ${body.side} ${body.mode}`), { link: `https://site/r/${id}?k=k` })),
    remove: async () => ({}),
    own: () => true,
    draftsToday: () => 0,
    recordDraft: () => void calls.push("recorded"),
    now: () => 1_800_000_000_000,
    ...extra,
  };
  const call = async (name: string, args: object = {}) => ((await handle(deps, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as any).result;
  return { calls, call };
}

test("get_holdings says each coin in plain words, counts only priced ones, and credits CoinGecko", async () => {
  const w = fake();
  const r = await w.call("get_holdings", { currency: "EUR" });
  const text = r.content[0].text;
  assert.match(text, /^Holdings of 7vKC…vtw6 on devnet, in EUR:/);
  assert.match(text, /- SOL: 10\.04 \(529\.93 EUR, -3\.8% this week\)/);
  assert.match(text, /- ZZZ: 5 \(no price we trust, not counted\)/);
  assert.match(text, /Total counted: 529\.95 EUR\nPrices: Data by CoinGecko/);
  assert.deepEqual(w.calls, ["holdings devnet eur"]);
  assert.equal((await w.call("get_holdings", { network: "solana" })).isError, true);
});

test("get_price gives USD and SOL; check_token passes the mint on", async () => {
  const w = fake();
  const price = (await w.call("get_price", { coin: "pulse" })).content[0].text;
  assert.match(price, /^PULSE: 0\.00000024 USD, 0\.0000000024 SOL each \(devnet\)/);
  assert.match(price, /Prices: Data by CoinGecko$/);
  const check = await w.call("check_token", { mint: MINT });
  assert.match(check.content[0].text, /"verdict":"unknown"[\s\S]*Data: Data by CoinGecko/);
  assert.equal((await w.call("check_token", { mint: "nope" })).isError, true);
  assert.deepEqual(w.calls, ["markets devnet PULSE,pulse", `check devnet ${MINT}`]);
});

test("a buy by dollars is sized from the worst price, fee and room included, and is a sign-mode draft", async () => {
  const w = fake();
  // 1% room + 1% fee on 2.4e-7: at most 2.447e-7 each (rounded down to the tick), so $0.01 buys 40,866 whole coins
  assert.equal(worst("buy", market), 2.447e-7);
  assert.equal(worst("sell", market), 2.352e-7);
  const r = await w.call("draft_buy", { coin: "PULSE", usd: 0.01 });
  assert.match(r.content[0].text, /Buy 40,866 PULSE, paying at most 0\.0000002447 USD each/);
  assert.match(r.content[0].text, /before 2027-01-15 08:30 UTC/);
  assert.deepEqual(w.calls.slice(1), [w.calls[1], "recorded"]);
  assert.match(w.calls[1], / PULSE buy sign$/);
  // a buy by units, a window outside 5 to 1440, and a number that is not one
  assert.equal((await w.call("draft_buy", { coin: "PULSE", units: 1000, window_minutes: 2 })).isError, true);
  assert.equal((await w.call("draft_buy", { coin: "PULSE", usd: -1 })).isError, true);
  assert.equal((await w.call("draft_buy", { coin: "PULSE" })).isError, true);
});

test("a coin with no price, and a failure on our side, are said plainly", async () => {
  assert.match((await fake({ markets: async () => ({ PULSE: { ...market, mark: null } }) }).call("draft_buy", { coin: "PULSE", units: 1 })).content[0].text, /has no price right now/);
  const broken = fake({ holdings: async () => Promise.reject(new Error("rpc secret detail")) });
  const r = await broken.call("get_holdings");
  assert.deepEqual([r.isError, r.content[0].text], [true, "something went wrong on our side; try again in a minute"]);
});
