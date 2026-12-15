import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bondingCurve, CURVE, GLOBAL, type PumpVenue } from "../src/pump.ts";
import { relay } from "../src/server.ts";
import { generateKeyPairSigner, getBase64Encoder, getTransactionDecoder, getBase64EncodedWireTransaction, partiallySignTransaction, type Transaction } from "@solana/kit";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100" } } } })) : real(url, init)) as typeof fetch;

const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
const signer = await generateKeyPairSigner();
const wallet = signer.address;
const mint = fx.buy.accounts[2].key;
const curveKey = await bondingCurve(mint);
const curve = Buffer.alloc(206);
curve.writeBigUInt64LE(1_000_000_000_000_000n, 8);
curve.writeBigUInt64LE(3_000_000_000n, 16);
const global = Buffer.alloc(1088);
global.writeBigUInt64LE(95n, 105);
global.writeBigUInt64LE(5n, 154);
const sent: string[] = [];
const base_rpc: any = ({ getAccountInfo: (a: string) => ({ send: async () => ({ value: a === curveKey ? { owner: CURVE, data: [curve.toString("base64"), "base64"] } : a === GLOBAL ? { owner: CURVE, data: [global.toString("base64"), "base64"] } : null }) }) });
const rpc = {
  ...base_rpc,
  simulateTransaction: () => ({ send: async () => ({ value: { err: null } }) }),
  sendTransaction: (wire: string) => ({ send: async () => (sent.push(wire), "5igSigForTest") }),
} as never;
const pump: PumpVenue = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "PULSE", mint, program: CURVE as string, pool: curveKey, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);


function start() {
  const server = relay(token, async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { pump, rpc, spotOnly: true, chainTime: async () => Math.floor(Date.now() / 1000), blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const put = async (id: string, extra: object = {}) => {
    const r = await call(`/v1/rows/${id}`, { method: "PUT", body: JSON.stringify({ wallet, market: "PULSE", side: "buy", units: 1000, limitPrice: 4.205e-7, notBefore: Date.now() - 5_000, notAfter: Date.now() + 600_000, mode: "sign", reduceOnly: false, ...extra }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.link).searchParams.get("k")!;
  };
  // what /pay gives a phone wallet, signed by the row's wallet
  const signed = async (id: string, k: string) => {
    const pay = await call(`/pay/${id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) });
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(pay.body.transaction)) as Transaction;
    const wire = getBase64EncodedWireTransaction(await partiallySignTransaction([signer.keyPair], tx));
    return { pay: pay.body, message: Buffer.from(tx.messageBytes).toString("hex"), body: { transaction: wire, blockhash: pay.body.blockhash, lastValidBlockHeight: pay.body.lastValidBlockHeight } };
  };
  return { server, base, call, put, signed };
}

test('a sign-mode coin row has one "Sign in your wallet" button while open', async () => {
  const w = start();
  try {
    const k = await w.put("0123456789a1");
    const html = await (await fetch(`${w.base}/r/0123456789a1?k=${k}`)).text();
    // one button, to the page that picks the wallet; no separate wallet links or phone section
    assert.match(html, /Sign in your wallet/);
    assert.match(html, /href="https:\/\/relay\.example\/sign\/0123456789a1\?k=/);
    assert.doesNotMatch(html, /Phone wallet|Open in Phantom|Open in Solflare|Open in wallet|solana:/);
    assert.equal((html.match(/class="go"/g) ?? []).length, 1);
  } finally {
    w.server.close();
  }
});

test("the signing page's step is the order, and its bytes are /pay's", async () => {
  const w = start();
  try {
    const k = await w.put("0123456789a2");
    const step = await w.call(`/sign/0123456789a2/step?k=${k}`);
    assert.deepEqual([step.status, step.body.step, step.body.row.mode], [200, "order", "sign"]);
    // what the page needs for a phone and for a computer without a wallet
    assert.match(step.body.payLink, /^solana:https%3A%2F%2Frelay\.example%2Fpay%2F0123456789a2%3Fk%3D/);
    assert.match(step.body.qr, /^<svg/);
    const shell = await (await fetch(`${w.base}/sign/0123456789a2?k=${k}`)).text();
    assert.match(shell, /<p>Devnet<\/p>/);
    const a = await w.signed("0123456789a2", k);
    const b = await w.signed("0123456789a2", k);
    assert.equal(a.message, b.message);
    assert.equal(a.pay.blockhash, life.blockhash);
  } finally {
    w.server.close();
  }
});

test("a signed order is accepted and sent after a simulation; a different message is refused", async () => {
  const w = start();
  try {
    const k = await w.put("0123456789a3");
    const other = await w.put("0123456789a4", { units: 2000 });
    const mine = await w.signed("0123456789a3", k);
    // another order's bytes, signed by the same wallet
    const theirs = await w.signed("0123456789a4", other);
    sent.length = 0;
    const refused = await w.call(`/sign/0123456789a3?k=${k}`, { method: "POST", body: JSON.stringify(theirs.body) });
    assert.deepEqual([refused.status, refused.body.error], [400, "not this row's order signed by its wallet"]);
    // a lifetime the order was not built with is another message too
    const moved = await w.call(`/sign/0123456789a3?k=${k}`, { method: "POST", body: JSON.stringify({ ...mine.body, blockhash: "11111111111111111111111111111111" }) });
    assert.equal(moved.status, 400);
    assert.deepEqual(sent, []);
    const ok = await w.call(`/sign/0123456789a3?k=${k}`, { method: "POST", body: JSON.stringify(mine.body) });
    assert.deepEqual([ok.status, ok.body.signature], [200, "5igSigForTest"]);
    assert.deepEqual(sent, [mine.body.transaction]);
  } finally {
    w.server.close();
  }
});

test("an open coin order the pool has moved past is not offered for signing, on the review page, the signing page or /pay", async () => {
  const w = start();
  try {
    const sorry = /The price has moved past your worst case since this order was made\. Make a new order\./;
    // a limit far below what the pool charges now, as if the price had risen since the order was made
    const k = await w.put("0123456789b1", { limitPrice: 1e-7 });
    const html = await (await fetch(`${w.base}/r/0123456789b1?k=${k}`)).text();
    assert.match(html, sorry);
    assert.doesNotMatch(html, /Sign in your wallet|Open in wallet|solana:/);
    const step = await w.call(`/sign/0123456789b1/step?k=${k}`);
    assert.match(step.body.moved, sorry);
    const pay = await w.call(`/pay/0123456789b1?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) });
    assert.deepEqual([pay.status, /moved past/.test(pay.body.error)], [409, true]);
    // an order with room is offered as before
    const fine = await w.put("0123456789b2");
    assert.doesNotMatch(await (await fetch(`${w.base}/r/0123456789b2?k=${fine}`)).text(), sorry);
    assert.equal((await w.call(`/sign/0123456789b2/step?k=${fine}`)).body.moved, undefined);
  } finally {
    w.server.close();
  }
});
