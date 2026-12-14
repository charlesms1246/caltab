import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenCheck } from "../src/check.ts";

process.env.COINGECKO_API_KEY = "test";
const NOW = Date.parse("2026-12-14T00:00:00Z");
let info: unknown;
let pools: unknown[];
globalThis.fetch = (async (url: string) =>
  url.endsWith("/info") && !info ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(url.endsWith("/info") ? { data: { attributes: info } } : { data: pools }))) as typeof fetch;

test("a risky new coin: each warning said plainly", async () => {
  info = { name: "Risky", symbol: "RSK", mint_authority: "yes", freeze_authority: "yes", is_honeypot: "yes", holders: { distribution_percentage: { top_10: "82.4" } }, developer_holding_percentage: "30" };
  pools = [{ attributes: { reserve_in_usd: "4200", pool_created_at: "2026-12-13T10:00:00Z" } }];
  const c = await tokenCheck("RiskyMint111111111111111111111111111111111", "mainnet", NOW);
  assert.ok(c.known);
  assert.deepEqual(c.points.map((p) => p.ok), [false, false, false, false, false, false, false]);
  assert.match(c.points.map((p) => p.say).join(" | "), /freeze your coins.*82%.*creator still holds 30%.*\$4k.*started trading today/);
});

test("a settled coin passes, and unknown authorities are said as unknown", async () => {
  info = { name: "Bonk", symbol: "Bonk", mint_authority: "no", freeze_authority: "unknown", is_honeypot: "unknown", holders: { distribution_percentage: { top_10: "40.36" } }, developer_holding_percentage: "0.0" };
  pools = [{ attributes: { reserve_in_usd: "180781", pool_created_at: "2026-05-01T00:00:04Z" } }, { attributes: { reserve_in_usd: "145990", pool_created_at: "2026-05-01T01:08:20Z" } }];
  const c = await tokenCheck("BonkMint1111111111111111111111111111111111", "mainnet", NOW);
  assert.ok(c.known);
  assert.deepEqual(c.points, [
    { ok: true, say: "Nobody can create more of it" },
    { ok: null, say: "We don't know if anyone can freeze your coins" },
    { ok: true, say: "The 10 biggest holders own 40% of it" },
    { ok: true, say: "About $327k sits in its trading pools" },
    { ok: true, say: "It has traded for 226 days" },
  ]);
});

test("a token CoinGecko doesn't know, and any devnet coin, get no verdict", async () => {
  info = undefined;
  assert.equal((await tokenCheck("UnknownMint111111111111111111111111111111", "mainnet", NOW)).known, false);
  const devnet = await tokenCheck("X", "devnet");
  assert.ok(!devnet.known && /devnet test coin/.test(devnet.say));
});
