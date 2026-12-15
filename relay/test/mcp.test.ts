import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bondingCurve, CURVE, GLOBAL, type PumpVenue } from "../src/pump.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { getAddressDecoder } from "@solana/kit";
import { relay } from "../src/server.ts";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100" } } } })) : real(url, init)) as typeof fetch;

const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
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
  getBalance: () => ({ send: async () => ({ value: 0n }) }),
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



const site = "https://caltab.example";
function person() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const wallet = getAddressDecoder().decode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  return { wallet, sign: (text: string) => sign(null, Buffer.from(text), privateKey).toString("base64") };
}

function start() {
  const server = relay(token, async () => ({ markets: [] }), { pump, rpc, spotOnly: true, site, chainTime: async () => Math.floor(Date.now() / 1000), blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, path: string, { body, cookie, bearer }: { body?: unknown; cookie?: string; bearer?: string } = {}) => {
    const headers: Record<string, string> = { ...(method !== "GET" && { origin: site }), ...(cookie && { cookie }), ...(bearer && { authorization: `Bearer ${bearer}` }) };
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) as any, res };
  };
  // a signed-in person with a token for the connector
  const user = async () => {
    const who = person();
    const { body: c } = await call("POST", "/v1/auth/challenge", { body: { wallet: who.wallet } });
    const cookie = (await fetch(base + "/v1/auth/verify", { method: "POST", headers: { origin: site }, body: JSON.stringify({ ticket: c.ticket, signature: who.sign(c.message) }) })).headers.get("set-cookie")!.split(";")[0];
    const { body } = await call("POST", "/v1/tokens", { cookie, body: { label: "AI" } });
    const rpcCall = (method: string, params?: object, id = 1, as = body.token) => call("POST", "/mcp", { bearer: as, body: { jsonrpc: "2.0", id, method, params } });
    const tool = async (name: string, args: object = {}) => (await rpcCall("tools/call", { name, arguments: args })).body.result;
    return { ...who, cookie, token: body.token as string, rpcCall, tool };
  };
  return { server, call, user, base };
}

test("initialize and tools/list answer; no token, a wrong token and GET are refused", async () => {
  const w = start();
  try {
    const ann = await w.user();
    const init = await ann.rpcCall("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.deepEqual([init.status, init.body.result.serverInfo.name, init.body.result.protocolVersion], [200, "caltab", "2025-03-26"]);
    assert.ok(init.body.result.capabilities.tools);
    const list = (await ann.rpcCall("tools/list")).body.result.tools.map((t: any) => t.name);
    assert.deepEqual(list, ["get_holdings", "get_price", "check_token", "list_orders", "draft_buy", "draft_sell", "cancel_draft"]);
    // a notification has no answer
    assert.equal((await w.call("POST", "/mcp", { bearer: ann.token, body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status, 202);
    assert.equal((await w.call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 401);
    assert.equal((await ann.rpcCall("tools/list", undefined, 1, "ct_" + "x".repeat(43))).status, 401);
    assert.equal((await ann.rpcCall("tools/list", undefined, 1, "not-a-token")).status, 401);
    assert.equal((await w.call("GET", "/mcp", { bearer: ann.token })).status, 405);
    // the token in the address works too, and a wrong one does not
    assert.equal((await w.call("POST", `/mcp/${ann.token}`, { body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).status, 200);
    assert.equal((await w.call("POST", `/mcp/ct_${"y".repeat(43)}`, { body: { jsonrpc: "2.0", id: 2, method: "tools/list" } })).status, 401);
    assert.equal((await ann.rpcCall("nope")).body.error.code, -32601);
  } finally {
    w.server.close();
  }
});

test("a draft is pending and sign mode only, for the token's wallet; the caps hold", async () => {
  const w = start();
  try {
    const ann = await w.user();
    const price = await ann.tool("get_price", { coin: "pulse" });
    assert.match(price.content[0].text, /^PULSE: [0-9.]+ USD, [0-9.]+ SOL each \(devnet\)[\s\S]*Prices: Data by CoinGecko/);
    const buy = await ann.tool("draft_buy", { coin: "PULSE", units: 1000 });
    assert.equal(buy.isError, undefined, buy.content[0].text);
    assert.match(buy.content[0].text, /Drafted, not placed: Buy 1,000 PULSE[\s\S]*Review and sign: https:\/\/caltab\.example\/r\/[0-9a-f]{12}\?k=[\s\S]*Data by CoinGecko/);
    const id = buy.content[0].text.match(/Order id ([0-9a-f]{12})/)![1];
    const stored = (await w.call("GET", "/v1/rows", { cookie: ann.cookie })).body.rows.find((r: any) => r.id === id);
    assert.deepEqual([stored.status, stored.mode, stored.surface, stored.wallet ?? ann.wallet], ["pending", "sign", "ai", ann.wallet]);
    // a sell is a sign-mode draft too
    const sell = await ann.tool("draft_sell", { coin: "PULSE", units: 500, window_minutes: 10 });
    assert.match(sell.content[0].text, /Drafted, not placed: Sell 500 PULSE, receiving at least/);
    // there is no tool that signs, sends or sets a mode, and unknown inputs are refused
    assert.equal((await ann.rpcCall("tools/call", { name: "sign_order", arguments: {} })).body.error.code, -32602);
    assert.match((await ann.tool("draft_buy", { coin: "PULSE", units: 1000, mode: "presigned" })).content[0].text, /no input called mode/);
    // the caps: $100 an order, 20 drafts a day, listed coins only
    const big = await ann.tool("draft_buy", { coin: "PULSE", units: 1e12 });
    assert.deepEqual([big.isError, /over the limit of \$100 per order/.test(big.content[0].text)], [true, true]);
    assert.match((await ann.tool("draft_buy", { coin: "NOPE", units: 1 })).content[0].text, /we don't list a coin called NOPE/);
    for (let i = 2; i < 20; i++) assert.equal((await ann.tool("draft_buy", { coin: "PULSE", units: 1 })).isError, undefined, `draft ${i}`);
    const last = await ann.tool("draft_buy", { coin: "PULSE", units: 1 });
    assert.deepEqual([last.isError, /used your 20 drafts/.test(last.content[0].text)], [true, true]);
    // removing one gives nothing back
    await ann.tool("cancel_draft", { id });
    assert.equal((await ann.tool("draft_buy", { coin: "PULSE", units: 1 })).isError, true);
  } finally {
    w.server.close();
  }
});

test("another tenant's orders are never visible, and only the connector's own drafts can be removed", async () => {
  const w = start();
  try {
    const ann = await w.user();
    const bob = await w.user();
    const made = await ann.tool("draft_buy", { coin: "PULSE", units: 1000 });
    const id = made.content[0].text.match(/Order id ([0-9a-f]{12})/)![1];
    assert.match((await ann.tool("list_orders")).content[0].text, new RegExp(`${id}.*pending.*https://caltab.example`));
    assert.equal((await bob.tool("list_orders")).content[0].text, "No orders yet.");
    assert.match((await bob.tool("cancel_draft", { id })).content[0].text, /not a draft this connector made/);
    // an order made from the dashboard is not the connector's to remove, and shows no link there
    const put = await w.call("PUT", "/v1/rows/aaaaaaaaaaaa", { cookie: ann.cookie, body: { wallet: ann.wallet, mode: "sign", market: "PULSE", side: "buy", units: 1000, limitPrice: 4.205e-7, notBefore: Date.now() - 5000, notAfter: Date.now() + 600_000, reduceOnly: false } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const listed = (await ann.tool("list_orders")).content[0].text;
    assert.match(listed, /aaaaaaaaaaaa: Buy 1000 PULSE.*\(pending\)\n/);
    assert.equal((await ann.tool("cancel_draft", { id: "aaaaaaaaaaaa" })).isError, true);
    assert.equal((await ann.tool("cancel_draft", { id })).content[0].text, `Draft ${id} removed.`);
    assert.doesNotMatch((await ann.tool("list_orders")).content[0].text, new RegExp(id));
    // a revoked token stops at once
    await w.call("DELETE", `/v1/tokens/${(await w.call("GET", "/v1/tokens", { cookie: ann.cookie })).body.tokens[0].id}`, { cookie: ann.cookie });
    assert.equal((await ann.rpcCall("tools/list")).status, 401);
  } finally {
    w.server.close();
  }
});
