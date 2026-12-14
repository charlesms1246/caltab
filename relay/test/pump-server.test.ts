import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { relay } from "../src/server.ts";
import type { PumpVenue } from "../src/pump.ts";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
// CoinGecko says SOL is 100 USD; everything else, including calls to the relay under test, is real
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100" } } } })) : real(url, init)) as typeof fetch;

const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
const phoenix = JSON.parse(readFileSync(new URL("fixtures/venue.json", import.meta.url), "utf8"));
const wallet = fx.buy.accounts[6].key;
const pump: PumpVenue = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "DEMO", mint: fx.buy.accounts[2].key, program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", pool: fx.buy.accounts[3].key, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

test("a coin limit that JavaScript prints as 4.205e-7 goes from the PUT to the review page without losing a digit", async () => {
  const server = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, pump, blockhash: async () => life, publicUrl: "https://relay.example" }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const now = Date.now();
    for (const [id, side, bound] of [["0123456789ab", "buy", "0.000004205 SOL"], ["0123456789ac", "sell", "0.000004205 SOL"]] as const) {
      const put = await fetch(`${base}/v1/rows/${id}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ wallet, market: "DEMO", side, units: 1000, limitPrice: 4.205e-7, notBefore: now + 60_000, notAfter: now + 660_000, mode: "sign", reduceOnly: false }),
      });
      const body: any = await put.json();
      assert.equal(put.status, 200, body.error);
      const k = new URL(body.link).searchParams.get("k");
      // the SOL limit is frozen from the USD limit and the SOL price (100): 4.205e-9, so 1000 tokens cost at most 4205 lamports
      const stored: any = ((await (await fetch(`${base}/v1/rows`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).rows.find((r: any) => r.id === id);
      assert.equal(stored.limitPrice, 4.205e-7); // stored as "4.205e-7", which reads back exactly
      const html = await (await fetch(`${base}/r/${id}?k=${k}`)).text();
      assert.doesNotMatch(html, /Do not sign/);
      assert.match(html, side === "buy" ? /Worst case you pay<\/th><td>0\.000004205 SOL/ : /Worst case you receive<\/th><td>0\.000004205 SOL/);
      assert.match(html, /1,000 DEMO/);
      // SOL is 100 dollars: 0.000004205 SOL is about $0.00042, and the deposit of 0.001 SOL is $0.10
      assert.match(html, side === "buy" ? /Worst case you pay<\/th><td>0\.000004205 SOL \(about \$0\.00042\)/ : /Worst case you receive<\/th><td>0\.000004205 SOL \(about \$0\.00042\)/);
      assert.match(html, /0\.001 SOL \(about \$0\.10\) deposit/);
      assert.match(html, /Before you buy|Worst case/);
      assert.equal(/Before you buy/.test(html), side === "buy"); // advice on buys only
    }
  } finally {
    server.close();
  }
});

test("the receipt (audit) of a filled pump row matches the transaction that landed, and a changed row does not", async () => {
  const { buildTransaction } = await import("../src/order.ts");
  const { getBase64EncodedWireTransaction } = await import("@solana/kit");
  let landed = "";
  const rpc = { getTransaction: () => ({ send: async () => ({ blockTime: 1_800_000_000n, meta: { err: null }, transaction: [landed, "base64"] }) }) } as never;
  const server = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, pump, rpc, blockhash: async () => life, publicUrl: "https://relay.example" }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${token}` };
  try {
    const now = Date.now();
    const id = "0123456789ab";
    const put = await fetch(`${base}/v1/rows/${id}`, { method: "PUT", headers: auth, body: JSON.stringify({ wallet, market: "DEMO", side: "buy", units: 1000, limitPrice: 4.205e-7, notBefore: now + 60_000, notAfter: now + 660_000, mode: "sign", reduceOnly: false }) });
    assert.equal(put.status, 200);
    const row = server.rows.get(id)!;
    landed = getBase64EncodedWireTransaction(await buildTransaction(row, pump, life));
    server.rows.save(id, "pending", { status: "filled", fill: { price: 4e-9, units: 1000, fee: 0, currency: "SOL", signature: "5".repeat(87), time: 1 } } as never, row.v, row.tenant);
    const audit: any = await (await fetch(`${base}/v1/rows/${id}/audit`, { headers: auth })).json();
    assert.equal(audit.matches, true);
    assert.equal(audit.memo, `caltab:${id}`);
    assert.deepEqual([audit.order.market, audit.order.side, audit.order.units, audit.order.currency], ["DEMO", "buy", 1000, "SOL"]);
    assert.equal(audit.order.limitPrice, 4.205e-9); // the worst SOL price the transaction itself allows
    // another amount landed: the receipt says it is not this row's order
    landed = getBase64EncodedWireTransaction(await buildTransaction({ ...row, units: "2000" }, pump, life));
    assert.equal(((await (await fetch(`${base}/v1/rows/${id}/audit`, { headers: auth })).json()) as any).matches, false);
  } finally {
    server.close();
  }
});

test("a pump row never calls Phoenix; a Phoenix row still does", async () => {
  const asked: string[] = [];
  const server = relay(token, async (path: string) => { asked.push(path); return { markets: [{ symbol: "SOL", mark_price: 58.75 }] }; }, { testVenue: phoenix, pump, blockhash: async () => life }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${token}` };
  try {
    const now = Date.now();
    const row = { wallet, side: "buy", units: 1, notBefore: now + 60_000, notAfter: now + 660_000, mode: "sign", reduceOnly: false };
    const coin = await fetch(`${base}/v1/rows/0123456789ab`, { method: "PUT", headers: auth, body: JSON.stringify({ ...row, market: "DEMO", units: 1000, limitPrice: 4.205e-7 }) });
    assert.equal(coin.status, 200);
    assert.deepEqual(asked, [], "a coin row asked Phoenix something");
    const perp = await fetch(`${base}/v1/rows/0123456789ac`, { method: "PUT", headers: auth, body: JSON.stringify({ ...row, market: "SOL", units: 0.1, limitPrice: 58.75 }) });
    assert.equal(perp.status, 200);
    assert.ok(asked.some((p) => p.includes("stats")), "a Phoenix row did not read its stats");
  } finally {
    server.close();
  }
});
