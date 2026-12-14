// The sheet's whole tick against a coins-only relay (the real relay code, a fake chain): the market list, the Intents tab
// and the order sync all work with coins and nothing from Phoenix.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bondingCurve, CURVE, GLOBAL } from "../../relay/src/pump.ts";
import { relay as makeRelay } from "../../relay/src/server.ts";
import { relayClient } from "../src/relay.ts";
import { tick } from "../src/sync.ts";
import { fake } from "./fake.ts";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "60" } } } })) : real(url, init)) as typeof fetch;

const fx = JSON.parse(readFileSync(new URL("../../relay/test/fixtures/pump-devnet.json", import.meta.url), "utf8"));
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
const pump = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "PULSE", mint, program: CURVE as string, pool: curveKey, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

test("the sheet tick with only coins: a clean market list, an Intents sentence read back, an order made and put", async () => {
  const asked: string[] = [];
  const get = async (path: string) => { asked.push(path); throw new Error(`Phoenix was asked ${path}`); };
  const server = makeRelay(token, get, { pump, rpc, spotOnly: true, chainTime: async () => Math.floor(Date.now() / 1000), blockhash: async () => life, publicUrl: "https://relay.example", linkSecret: "l".repeat(32) }).listen(0);
  const client = relayClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`, token);
  try {
    const m = fake({ "Settings!B1": wallet, "Intents!A2": "buy 100000 pulse at market" });
    await tick(m.sheets, client);
    // the market table in the sheet: the coin, its price, and no invented funding time
    const row = ["A", "B", "C", "D", "E", "F", "G", "H"].map((c) => m.cells.get(`_caltab!${c}5`));
    assert.equal(row[0], "PULSE");
    assert.ok(Math.abs(Number(row[1]) - 1.8e-7) < 1e-12, `mark ${row[1]}`);
    // columns: symbol, price, index, price time, funding rate, funding hours, next funding, status
    for (const i of [2, 4, 5, 6]) assert.ok(row[i] === "" || row[i] === undefined || row[i] === null, `column ${i} reads ${JSON.stringify(row[i])}`);
    assert.ok(Number(row[3]) > 46_000, "the price time is a real date");
    assert.ok(!["A", "B", "C", "D", "E", "F", "G", "H"].some((c) => String(m.cells.get(`_caltab!${c}5`)).includes("NaN")));
    // the sentence is read back
    assert.match(String(m.cells.get("Intents!B2")), /^Buy 100000 PULSE \(about \$0\.02\)/);
    // ticked, it becomes an Orders row, and the next tick puts it on the relay
    m.cells.set("Intents!D2", true);
    await tick(m.sheets, client);
    await tick(m.sheets, client);
    assert.equal(m.cells.get("Orders!B2"), "PULSE");
    assert.equal(m.cells.get("Orders!K2"), "pending", String(m.cells.get("Orders!L2")));
    assert.match(String(m.cells.get("Orders!M2")), /\/r\/[0-9a-f]{12}\?k=/);
    assert.deepEqual(asked, [], "a coins-only relay asked Phoenix something");
  } finally {
    server.close();
  }
});
