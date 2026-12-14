import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bondingCurve, CURVE, GLOBAL, type PumpVenue } from "../src/pump.ts";
import { relay } from "../src/server.ts";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100" } } } })) : real(url, init)) as typeof fetch;

const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
const wallet = fx.buy.accounts[6].key;
const mint = fx.buy.accounts[2].key;
const curveKey = await bondingCurve(mint);
const curve = Buffer.alloc(206);
curve.writeBigUInt64LE(1_000_000_000_000_000n, 8);
curve.writeBigUInt64LE(3_000_000_000n, 16);
const global = Buffer.alloc(1088);
global.writeBigUInt64LE(95n, 105);
global.writeBigUInt64LE(5n, 154);
const rpc = { getAccountInfo: (a: string) => ({ send: async () => ({ value: a === curveKey ? { owner: CURVE, data: [curve.toString("base64"), "base64"] } : a === GLOBAL ? { owner: CURVE, data: [global.toString("base64"), "base64"] } : null }) }) } as never;
const pump: PumpVenue = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "PULSE", mint, program: CURVE as string, pool: curveKey, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

function start(spotOnly: boolean) {
  const asked: string[] = [];
  const get = async (path: string) => { asked.push(path); return path.includes("exchange/markets") ? [] : { markets: [{ symbol: "SOL", mark_price: 58.75 }] }; };
  const server = relay(token, get, { pump, rpc, spotOnly, chainTime: async () => Math.floor(Date.now() / 1000), blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    return { status: res.status, body: await res.json().catch(() => ({})), res };
  };
  const row = (extra: object) => ({ wallet, market: "PULSE", side: "buy", units: 1000, limitPrice: 4.205e-7, notBefore: Date.now() - 5_000, notAfter: Date.now() + 600_000, mode: "sign", reduceOnly: false, ...extra });
  const put = (id: string, extra: object = {}) => call(`/v1/rows/${id}`, { method: "PUT", body: JSON.stringify(row(extra)) });
  return { server, asked, call, put, base };
}

test("a coins-only relay refuses any other market in plain words and asks Phoenix nothing", async () => {
  const w = start(true);
  try {
    const perp = await w.put("0123456789ab", { market: "SOL", units: 0.1, limitPrice: 58.75 });
    assert.deepEqual([perp.status, perp.body.error], [400, "we only trade the coins listed here"]);
    // the same words about a market nobody lists
    assert.equal((await w.put("0123456789ac", { market: "DOGE" })).body.error, "we only trade the coins listed here");
    assert.deepEqual((await w.call("/v1/book/SOL")).status, 404);
    assert.deepEqual(w.asked, [], "Phoenix was asked something");
  } finally {
    w.server.close();
  }
});

test("a coins-only relay lists only the coins, has no account, and signs without a Phoenix venue", async () => {
  const w = start(true);
  try {
    const state = (await w.call("/v1/state?network=testnet&wallet=" + wallet)).body;
    assert.deepEqual(Object.keys(state.markets), ["PULSE"]);
    assert.equal(state.markets.PULSE.venue, "pump");
    assert.equal(state.account, null);
    assert.deepEqual(w.asked, [], "Phoenix was asked something");
    assert.equal((await w.call("/health")).body.signing, true);

    // a coin order goes all the way to a wallet's transaction: PUT, the review page, /pay
    const put = await w.put("0123456789ad");
    assert.equal(put.status, 200, put.body.error);
    const k = new URL(put.body.link).searchParams.get("k");
    const html = await (await fetch(`${w.base}/r/0123456789ad?k=${k}`)).text();
    assert.doesNotMatch(html, /Do not sign|Signing opens when/);
    assert.match(html, /Worst case you pay/);
    const pay = await w.call(`/pay/0123456789ad?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) });
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.match(pay.body.message, /buy 1000 PULSE/);
    assert.deepEqual(w.asked, [], "Phoenix was asked something");
  } finally {
    w.server.close();
  }
});

test("a coin is only ever signed in the wallet at the time: ahead-of-time, quick-tap and bonded modes are refused, with or without Phoenix", async () => {
  for (const spotOnly of [true, false]) {
    const w = start(spotOnly);
    try {
      for (const mode of ["presigned", "tap", "bonded"]) {
        const r = await w.put("0123456789ae", { mode });
        assert.equal(r.status, 400, `${mode} on a coin was accepted (spotOnly ${spotOnly})`);
        assert.match(r.body.error, /mode must be|on a coin you sign each order in your wallet/);
      }
      // the way that works
      assert.equal((await w.put("0123456789af")).status, 200);
    } finally {
      w.server.close();
    }
  }
});
