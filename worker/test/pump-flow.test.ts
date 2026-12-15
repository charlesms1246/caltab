// The worker's sheet and calendar paths against the real relay code, with a fake devnet chain and CoinGecko:
// a coin line must become a correct pump.fun PUT (tokens, a USD limit with the fee in it) and a review page that opens.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { relay as makeRelay } from "../../relay/src/server.ts";
import { bondingCurve, CURVE, GLOBAL } from "../../relay/src/pump.ts";
import { calendar } from "../src/calendar.ts";
import { intents } from "../src/intents.ts";
import { syncOrders } from "../src/orders.ts";
import { recurring } from "../src/recurring.ts";
import { relayClient } from "../src/relay.ts";
import { titles } from "../src/titles.ts";
import { fake } from "./fake.ts";

const SOL = "So11111111111111111111111111111111111111112";
const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const fx = read("../../relay/test/fixtures/pump-devnet.json");
const phoenix = read("../../relay/test/fixtures/venue.json");
const wallet = fx.buy.accounts[6].key;
const mint = fx.buy.accounts[2].key;
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
// CoinGecko says SOL is 60 USD; every other call, including the worker's to the relay, is real
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "60" } } } })) : real(url, init)) as typeof fetch;

// a coin on its curve at 3e-9 SOL per token: 3 SOL against 1,000,000,000 tokens, fees 95 + 5 basis points
const curveKey = await bondingCurve(mint);
const curve = Buffer.alloc(206);
curve.writeBigUInt64LE(1_000_000_000_000_000n, 8);
curve.writeBigUInt64LE(3_000_000_000n, 16);
const global = Buffer.alloc(1088);
global.writeBigUInt64LE(95n, 105);
global.writeBigUInt64LE(5n, 154);
const rpc = { getAccountInfo: (a: string) => ({ send: async () => ({ value: a === curveKey ? { owner: CURVE, data: [curve.toString("base64"), "base64"] } : a === GLOBAL ? { owner: CURVE, data: [global.toString("base64"), "base64"] } : null }) }) } as never;
const pump = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "PULSE", mint, program: CURVE as string, pool: curveKey, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};

async function world() {
  // Phoenix is answered empty: the coin must not need it
  const get = async (path: string) => (path.includes("exchange/markets") ? [] : path.includes("stats") ? { markets: [] } : { snapshot: { subaccounts: [] } });
  const server = makeRelay(token, get, { testVenue: phoenix, pump, rpc, blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = relayClient(base, token);
  const state = await client("/v1/state?network=testnet");
  return { server, client, state, rows: async () => ((await client("/v1/rows")) as any).rows as any[] };
}

test("the relay serves the coin in the markets shape the worker reads", async () => {
  const w = await world();
  try {
    const m = w.state.markets.PULSE;
    assert.equal(m.venue, "pump");
    assert.ok(Math.abs(m.mark - 1.8e-7) < 1e-12, `mark ${m.mark}`); // 3e-9 SOL x 60 USD
    assert.equal(m.lotSize, 1);
    assert.ok(Math.abs(m.tickSizeUsd - 1e-10) < 1e-20);
    assert.equal(m.takerFee, 0.01);
  } finally {
    w.server.close();
  }
});

test("Intents: 'buy 100000 pulse at market' becomes a correct pump PUT and a review page that opens", async () => {
  const w = await world();
  try {
    const now = Date.now();
    const m = fake({ "Intents!A2": "buy 100000 pulse at market" });
    const run = () => intents(m.sheets, w.client, wallet, "testnet", w.state, now);
    await run();
    const readback = String(m.cells.get("Intents!B2"));
    console.log("readback:", readback);
    assert.doesNotMatch(readback, /NEEDS FIX/);
    // a coin's dollars say where they come from
    assert.match(readback, /\(about \$0\.02\).*\. Prices: Data by CoinGecko$/);
    m.cells.set("Intents!D2", true);
    await run();
    await syncOrders(m.sheets, w.client, null, wallet, w.state.markets);
    const [row] = await w.rows();
    assert.ok(row, "the relay received no row");
    assert.deepEqual([row.market, row.side, row.units, row.mode, row.reduceOnly], ["PULSE", "buy", 100000, "sign", false]);
    // all-in USD limit: the mark plus 5% room and the 1% fee, never below the mark and never more than the band plus the fee
    assert.ok(row.limitPrice >= 1.8e-7 && row.limitPrice <= 1.8e-7 * 1.07, `limit ${row.limitPrice}`);
    const html = await (await fetch(row.link.replace("https://relay.example", w.server.address() ? `http://127.0.0.1:${(w.server.address() as any).port}` : ""))).text();
    assert.doesNotMatch(html, /Do not sign/);
    assert.match(html, /Worst case you pay/);
    assert.match(html, /100,000 PULSE/);
  } finally {
    w.server.close();
  }
});

test("Recurring: '$1 PULSE every sun 06:00' becomes a correct pump PUT when its time comes", async () => {
  const w = await world();
  try {
    // 05:30 UTC on the next Sunday: inside the hour the line makes its order ahead of the 06:00 window
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(5, 30, 0, 0);
    const m = fake({});
    for (const [c, v] of Object.entries({ B: "PULSE", C: "buy", D: "$1", E: "sun", F: "06:00", G: 60, H: 60, I: 1, J: "sign", K: "", L: true })) m.cells.set(`Recurring!${c}2`, v);
    const s = { ...m.sheets, meta: async () => ({ sheets: [{ properties: { title: "Recurring" } }] }) };
    await recurring(s, w.client, wallet, "testnet", w.state, d.getTime());
    console.log("recurring row:", ["B", "C", "D", "E", "F", "G", "H"].map((c) => m.cells.get(`Orders!${c}2`)).join(" | "), "|", m.cells.get("Recurring!O2"));
    await syncOrders(s, w.client, null, wallet, w.state.markets);
    const [row] = await w.rows();
    assert.ok(row, "the relay received no row");
    assert.deepEqual([row.market, row.side, row.mode], ["PULSE", "buy", "sign"]);
    // $1 at 1.8e-7 USD a token, to the whole token
    assert.equal(row.units, Math.floor(1 / 1.8e-7));
    assert.ok(row.limitPrice >= 1.8e-7 && row.limitPrice <= 1.8e-7 * 1.07, `limit ${row.limitPrice}`);
  } finally {
    w.server.close();
  }
});

test("Calendar: an event titled 'Buy 100000 PULSE at market' becomes a correct pump PUT, and its event carries the review link", async () => {
  const w = await world();
  try {
    const me = "owner@example.com";
    const CAL = "c@group.calendar.google.com";
    const at = (min: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + min * 60_000).toISOString();
    const store = new Map<string, any>([["e1", { id: "e1", summary: "Buy 100000 PULSE at market", status: "confirmed", creator: { email: me }, organizer: { email: CAL }, start: { dateTime: at(60) }, end: { dateTime: at(90) } }]]);
    const cal = calendar(CAL, "sheet-1", async (method, url, body: any) => {
      const id = url.split("/events/")[1];
      if (method === "GET") return { items: [...store.values()].filter((e) => !url.includes("privateExtendedProperty") || e.extendedProperties?.private?.caltab === "sheet-1") };
      if (method === "PATCH") Object.assign(store.get(id), body, { extendedProperties: { private: { ...store.get(id).extendedProperties?.private, ...body.extendedProperties?.private } } });
      else if (method === "DELETE") store.delete(id);
      else store.set(body.id, body);
      return null;
    }, me);
    const m = fake({});
    await titles(m.sheets, w.client, cal, wallet, "testnet", w.state, Date.now());
    await syncOrders(m.sheets, w.client, cal, wallet, w.state.markets);
    const [row] = await w.rows();
    assert.ok(row, "the relay received no row");
    assert.deepEqual([row.market, row.side, row.units, row.mode], ["PULSE", "buy", 100000, "sign"]);
    assert.ok(row.limitPrice >= 1.8e-7 && row.limitPrice <= 1.8e-7 * 1.07, `limit ${row.limitPrice}`);
    // the window is the event's own
    assert.equal(row.notBefore, Date.parse(store.get("e1").start.dateTime));
    // the review link is on the event, for the user to open, and the readback beside it carries the credit
    assert.match(JSON.stringify(store.get("e1")), /relay\.example\/r\//);
    assert.match(String(store.get("e1").description), /about \$.*Prices: Data by CoinGecko/);
  } finally {
    w.server.close();
  }
});

test("Calendar: a weekly event 'Buy $1 PULSE' becomes a Recurring line, then a correct pump PUT in its week", async () => {
  const w = await world();
  try {
    const me = "owner@example.com";
    const CAL = "c@group.calendar.google.com";
    // the next Sunday 06:00 UTC, and 05:30 that day, when the line makes its order
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(6, 0, 0, 0);
    const start = d.getTime();
    const store = new Map<string, any>([["e1", { id: "e1", summary: "Buy $1 PULSE", status: "confirmed", creator: { email: me }, organizer: { email: CAL }, start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 3_600_000).toISOString() }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"] }]]);
    const cal = calendar(CAL, "sheet-1", async (method, url, body: any) => {
      const id = url.split("/events/")[1];
      if (method === "GET") return { items: [...store.values()].filter((e) => !url.includes("privateExtendedProperty") || e.extendedProperties?.private?.caltab === "sheet-1") };
      if (method === "PATCH") Object.assign(store.get(id), body, { extendedProperties: { private: { ...store.get(id).extendedProperties?.private, ...body.extendedProperties?.private } } });
      else if (method === "DELETE") store.delete(id);
      else store.set(body.id, body);
      return null;
    }, me);
    const m = fake({});
    const s = { ...m.sheets, meta: async () => ({ sheets: [{ properties: { title: "Recurring" } }] }) };
    const now = start - 30 * 60_000;
    await titles(s, w.client, cal, wallet, "testnet", w.state, now);
    console.log("recurring line:", ["B", "C", "D", "E", "F", "G", "H", "I", "J", "L", "O"].map((c) => m.cells.get(`Recurring!${c}2`)).join(" | "));
    assert.match(String(store.get("e1").extendedProperties?.private?.caltabSays), /within 5% of the mark\. The limit also includes pump\.fun's 1% fee\. Every occurrence needs your signature/);
    await recurring(s, w.client, wallet, "testnet", w.state, now);
    await syncOrders(s, w.client, cal, wallet, w.state.markets);
    const [row] = await w.rows();
    assert.ok(row, "the relay received no row");
    assert.deepEqual([row.market, row.side, row.mode], ["PULSE", "buy", "sign"]);
    assert.equal(row.units, Math.floor(1 / 1.8e-7));
    assert.ok(row.limitPrice >= 1.8e-7 && row.limitPrice <= 1.8e-7 * 1.07, `limit ${row.limitPrice}`);
    assert.equal(row.notBefore, start);
  } finally {
    w.server.close();
  }
});
