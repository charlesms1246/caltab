// Orders on mainnet from the sheet and the calendar, against the real relay code with a fake mainnet chain and CoinGecko:
// the worker sends the network only for mainnet, asks the relay for a coin named by its mint, and says why a row is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { relay as makeRelay } from "../../relay/src/server.ts";
import { bondingCurve, CURVE, GLOBAL } from "../../relay/src/pump.ts";
import { calendar } from "../src/calendar.ts";
import { intents } from "../src/intents.ts";
import { syncOrders, type Relay } from "../src/orders.ts";
import { recurring } from "../src/recurring.ts";
import { relayClient } from "../src/relay.ts";
import { titles } from "../src/titles.ts";
import { fake } from "./fake.ts";

const SOL = "So11111111111111111111111111111111111111112";
const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const phoenix = read("../../relay/test/fixtures/venue.json");
const fx = read("../../relay/test/fixtures/pump-devnet.json");
const wallet = fx.buy.accounts[6].key;
// an address is 32 bytes in base58; these need not be on the curve
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (bytes: Buffer) => {
  let n = BigInt("0x" + bytes.toString("hex"));
  let out = "";
  for (; n > 0n; n /= 58n) out = A[Number(n % 58n)] + out;
  return "1".repeat(bytes.findIndex((b) => b !== 0)) + out;
};
const creatorBytes = randomBytes(32);
creatorBytes[0] |= 0x80;
const key = () => { const b = randomBytes(32); b[0] |= 0x80; return b58(b); };
const mint = key();
const creator = b58(creatorBytes);
// lowercased, this one has i, l and o in it: a lowercased address can, whatever its capitals
const unknown = "LiooLiooLiooLiooLiooLiooLiooLiooLioo1";
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
// CoinGecko: SOL is 60 USD, the coin is 1.8e-7 USD; everything else, including the worker's calls to the relay, is real
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "60", [mint]: "1.8e-7" } } } })) : real(url, init)) as typeof fetch;

// a mainnet where `mint` is on its curve (3e-9 SOL a token) and `unknown` has neither a curve nor a pool
const curveKey = await bondingCurve(mint);
const curve = Buffer.alloc(206);
curve.writeBigUInt64LE(1_000_000_000_000_000n, 8);
curve.writeBigUInt64LE(3_000_000_000n, 16);
creatorBytes.copy(curve, 49);
const global = Buffer.alloc(1088);
global.writeBigUInt64LE(95n, 105);
global.writeBigUInt64LE(5n, 154);
const mainnetRpc = {
  getAccountInfo: (a: string) => ({ send: async () => ({ value: a === curveKey ? { owner: CURVE, data: [curve.toString("base64"), "base64"] } : a === GLOBAL ? { owner: CURVE, data: [global.toString("base64"), "base64"] } : a === mint ? { owner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", data: [Buffer.alloc(82).toString("base64"), "base64"] } : null }) }),
  getProgramAccounts: () => ({ send: async () => [] }),
} as never;
const open = { feeRecipient: fx.buy.accounts[1].key, buyback: fx.buy.accounts[17].key, markets: [] };

async function world(gate: "shut" | "open") {
  const get = async (path: string) => (path.includes("exchange/markets") ? [] : { markets: [] });
  const server = makeRelay(token, get, { testVenue: phoenix, mainnetRpc, blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32), ...(gate === "open" ? { pumpMainnet: open } : {}) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const plain = relayClient(base, token);
  // what the worker sends, as the relay sees it
  const puts: any[] = [];
  const client: Relay = async (path, method, body) => {
    if (method === "PUT" && path.startsWith("/v1/rows/")) puts.push(body);
    return plain(path, method, body);
  };
  return { server, client, puts, state: () => client("/v1/state?network=mainnet") };
}
const status = (m: ReturnType<typeof fake>, row = 2) => [m.cells.get(`Orders!K${row}`), m.cells.get(`Orders!L${row}`)];

test("Orders tab: the network is sent for mainnet only, and a shut gate says so in the row's status", async () => {
  const w = await world("shut");
  try {
    const now = Date.now();
    const row = (m: ReturnType<typeof fake>) => {
      m.cells.set("Orders!B2", mint);
      m.cells.set("Orders!C2", "buy");
      m.cells.set("Orders!D2", 1000);
      m.cells.set("Orders!E2", 1.8e-7);
      m.cells.set("Orders!F2", now / 86_400_000 + 25_569 + 0.01);
      m.cells.set("Orders!G2", now / 86_400_000 + 25_569 + 0.03);
      m.cells.set("Orders!H2", "sign");
      m.cells.set("Orders!I2", false);
    };
    const main = fake({});
    row(main);
    await syncOrders(main.sheets, w.client, null, wallet, {}, false, "sheet", "mainnet");
    assert.equal(w.puts.at(-1).network, "mainnet");
    assert.equal(w.puts.at(-1).market, mint);
    // the relay's own sentence, in the row's status and message, not a crash
    assert.match(String(status(main)[1]), /mainnet isn't open yet/);
    assert.notEqual(status(main)[0], "");

    const test = fake({});
    row(test);
    test.cells.set("Orders!B2", "SOL");
    await syncOrders(test.sheets, w.client, null, wallet, {}, false, "sheet");
    assert.ok(!("network" in w.puts.at(-1)), "devnet rows say nothing of the network");
  } finally {
    w.server.close();
  }
});

test("Intents: a coin named by its mint is looked up on mainnet, read back, and made into a mainnet PUT when the gate is open", async () => {
  const w = await world("open");
  try {
    const now = Date.now();
    const m = fake({ "Intents!A2": `buy 100000 ${mint} at market`, "Intents!A3": `buy 100000 ${unknown} at market` });
    const state = await w.state();
    assert.ok(!(mint in state.markets), "the mint is not listed: it is asked for by name");
    const run = () => intents(m.sheets, w.client, wallet, "mainnet", state, now, "mainnet");
    await run();
    assert.match(String(m.cells.get("Intents!B2")), /^Buy 100000 .* \(about \$0\.02\), at most 0\.0000001836 each, fee included/);
    // a mint with no curve and no pool gets the plain refusal
    assert.match(String(m.cells.get("Intents!B3")), /^\[NEEDS FIX\] we can't find where this coin trades/);
    m.cells.set("Intents!D2", true);
    await run();
    await syncOrders(m.sheets, w.client, null, wallet, state.markets, false, "sheet", "mainnet");
    const put = w.puts.at(-1);
    assert.deepEqual([put.market, put.side, put.units, put.network, put.mode], [mint, "buy", 100000, "mainnet", "sign"]);
    // accepted by the relay's own checks: its CoinGecko price check and its curve lookup
    assert.equal(status(m)[0], "pending", String(status(m)[1]));
    assert.equal(w.server.rows.get(String(m.cells.get("Orders!A2")))!.network, "mainnet");
  } finally {
    w.server.close();
  }
});

test("Recurring and calendar titles: a coin named by its mint works the same", async () => {
  const w = await world("open");
  try {
    const state = await w.state();
    // Recurring: $1 every Sunday 06:00, made at 05:30 that day
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(6, 0, 0, 0);
    const start = d.getTime();
    const m = fake({});
    for (const [c, v] of Object.entries({ B: mint, C: "buy", D: "$1", E: "sun", F: "06:00", G: 60, H: 60, I: 1, J: "sign", K: "", L: true })) m.cells.set(`Recurring!${c}2`, v);
    const s = { ...m.sheets, meta: async () => ({ sheets: [{ properties: { title: "Recurring" } }] }) };
    await recurring(s, w.client, wallet, "mainnet", state, start - 30 * 60_000, "mainnet");
    assert.equal(m.cells.get("Orders!B2"), mint);
    assert.equal(m.cells.get("Orders!D2"), Math.floor(1 / 1.8e-7));

    // a calendar event with the mint in its title
    const me = "owner@example.com";
    const CAL = "c@group.calendar.google.com";
    const at = (min: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + min * 60_000).toISOString();
    const store = new Map<string, any>([["e1", { id: "e1", summary: `Buy 100000 ${mint} at market`, status: "confirmed", creator: { email: me }, organizer: { email: CAL }, start: { dateTime: at(60) }, end: { dateTime: at(90) } }]]);
    const cal = calendar(CAL, "sheet-1", async (method, url, body: any) => {
      const id = url.split("/events/")[1];
      if (method === "GET") return { items: [...store.values()].filter((e) => !url.includes("privateExtendedProperty") || e.extendedProperties?.private?.caltab === "sheet-1") };
      if (method === "PATCH") Object.assign(store.get(id), body, { extendedProperties: { private: { ...store.get(id).extendedProperties?.private, ...body.extendedProperties?.private } } });
      else store.set(body.id, body);
      return null;
    }, me);
    const c = fake({});
    await titles(c.sheets, w.client, cal, wallet, "mainnet", state, Date.now(), "mainnet");
    await syncOrders(c.sheets, w.client, cal, wallet, state.markets, false, "sheet", "mainnet");
    const put = w.puts.at(-1);
    assert.deepEqual([put.market, put.units, put.network], [mint, 100000, "mainnet"]);
    assert.equal(status(c)[0], "pending", String(status(c)[1]));
  } finally {
    w.server.close();
  }
});

// ---- the hosted runner (the Notion and dashboard path)

import type { Answer, Intent, Surface } from "../src/surface.ts";
import { runSurface } from "../src/runner.ts";

function surfaceFor(ordersNetwork: "devnet" | "mainnet" | undefined, words: string[]) {
  const answers = new Map<string, Answer>();
  const intentList = new Map<string, Intent>(words.map((w, i) => [`p${i + 1}`, { id: `p${i + 1}`, words: w, create: true }]));
  let memory = "";
  const surface: Surface = {
    name: "notion",
    settings: async () => ({ wallets: [wallet], positions: "testnet", ...(ordersNetwork ? { ordersNetwork } : {}) }),
    model: async () => [],
    intents: async () => [...intentList.values()].map((i) => ({ ...i })),
    answer: async (id, a) => {
      answers.set(id, a);
      if (a.rowId) Object.assign(intentList.get(id)!, { rowId: a.rowId, create: false });
    },
    placements: async () => [],
    clearPlacement: async () => {},
    publish: async () => {},
    lines: async () => [],
    watches: async () => [],
    note: async () => {},
    orderPages: async () => [],
    memory: async () => memory,
    remember: async (v) => void (memory = v),
  };
  return { surface, answers };
}

test("hosted runner: Orders network Mainnet and a coin named by its mint become a mainnet PUT, with the gate open", async () => {
  const w = await world("open");
  try {
    const { surface, answers } = surfaceFor("mainnet", [`buy 100000 ${mint} at market`, `buy 100000 ${unknown} at market`]);
    await runSurface(surface, w.client, null, Date.now());
    const put = w.puts.at(-1);
    assert.deepEqual([put.market, put.side, put.units, put.network], [mint, "buy", 100000, "mainnet"]);
    assert.equal(answers.get("p1")!.status, "pending");
    // the Notion and dashboard readback carries the credit too
    assert.match(answers.get("p1")!.readback, /\(about \$.*Prices: Data by CoinGecko$/);
    // a mint with no curve and no pool: the plain refusal, and nothing put for it
    assert.match(answers.get("p2")!.readback, /^\[NEEDS FIX\] we can't find where this coin trades/);
    assert.equal(w.puts.length, 1);
  } finally {
    w.server.close();
  }
});

test("hosted runner: with the gate shut the owner sees the relay's sentence, not a crash; devnet sends no network", async () => {
  const shut = await world("shut");
  try {
    const { surface, answers } = surfaceFor("mainnet", [`buy 100000 ${mint} at market`]);
    await runSurface(surface, shut.client, null, Date.now());
    assert.equal(shut.puts.at(-1).network, "mainnet");
    assert.match(answers.get("p1")!.status, /mainnet isn't open yet/);
  } finally {
    shut.server.close();
  }
  // a devnet owner: the same words about a listed coin, and the body carries no network
  const dev = await world("shut");
  try {
    const { surface } = surfaceFor(undefined, ["buy 1 SOL at market"]);
    await runSurface(surface, dev.client, null, Date.now()).catch(() => {});
    for (const put of dev.puts) assert.ok(!("network" in put), "a devnet row says nothing of the network");
  } finally {
    dev.server.close();
  }
});

test("hosted runner: a calendar event and a recurring line naming a mint become mainnet PUTs", async () => {
  const w = await world("open");
  try {
    // the event, in its own calendar
    const me = "owner@example.com";
    const CAL = "c@group.calendar.google.com";
    const at = (min: number) => new Date(Math.ceil(Date.now() / 60_000) * 60_000 + min * 60_000).toISOString();
    const store = new Map<string, any>([["e1", { id: "e1", summary: `Buy 100000 ${mint} at market`, status: "confirmed", creator: { email: me }, organizer: { email: CAL }, start: { dateTime: at(60) }, end: { dateTime: at(90) } }]]);
    const cal = calendar(CAL, "sheet-1", async (method, url, body: any) => {
      const id = url.split("/events/")[1];
      if (method === "GET") return { items: [...store.values()].filter((e) => !url.includes("privateExtendedProperty") || e.extendedProperties?.private?.caltab === "sheet-1") };
      if (method === "PATCH") Object.assign(store.get(id), body, { extendedProperties: { private: { ...store.get(id).extendedProperties?.private, ...body.extendedProperties?.private } } });
      else if (method === "DELETE") store.delete(id);
      else store.set(body.id, body);
      return null;
    }, me);
    const { surface } = surfaceFor("mainnet", []);
    await runSurface(surface, w.client, cal, Date.now());
    const put = w.puts.at(-1);
    assert.deepEqual([put.market, put.units, put.network], [mint, 100000, "mainnet"]);
    assert.match(String(store.get("e1").extendedProperties?.private?.caltabRow), /^[0-9a-f]{12}$/);

    // a recurring line: $1 every Sunday 06:00, run at 05:30 that day
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(6, 0, 0, 0);
    const line = { id: "a1b2c3d4e5f6", market: mint, action: "buy", amount: "$1", every: "sun", time: "06:00", window: 60, before: 60, limitPct: 1, mode: "sign", on: true };
    const other = surfaceFor("mainnet", []);
    other.surface.lines = async () => [line as never];
    const before = w.puts.length;
    await runSurface(other.surface, w.client, null, d.getTime() - 30 * 60_000);
    assert.equal(w.puts.length, before + 1);
    const again = w.puts.at(-1);
    assert.deepEqual([again.market, again.side, again.units, again.network], [mint, "buy", Math.floor(1 / 1.8e-7), "mainnet"]);
  } finally {
    w.server.close();
  }
});
