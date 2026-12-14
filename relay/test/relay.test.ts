import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { relay } from "../src/server.ts";
import { account } from "../src/state.ts";

const f = JSON.parse(readFileSync(new URL("fixtures/phoenix.json", import.meta.url), "utf8"));
const schema = JSON.parse(readFileSync(new URL("../schema/state.schema.json", import.meta.url), "utf8"));
const token = "t".repeat(32);
const get = async (path: string) =>
  path.endsWith("/markets") ? f.markets : path.includes("stats") ? { markets: f.stats } : f.traderState;

async function call(path: string, auth = `Bearer ${token}`, method = "GET") {
  const server = relay(token, get).listen(0);
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: auth } });
  server.close();
  return { status: res.status, body: (await res.json()) as any };
}

test("state matches the recorded account and the schema keys", async () => {
  const { status, body } = await call(`/v1/state?wallet=${f.traderState.authority}`);
  assert.equal(status, 200);
  const [p] = body.account.positions;
  assert.equal(p.market, "SOL");
  assert.equal(p.size, 1.88);
  assert.equal(p.entry, 58.8);
  assert.equal(p.liquidationPrice, 54.51);
  assert.equal(body.markets.SOL.tickSizeUsd, 0.01);
  const cross = body.account.subaccounts[0];
  assert.ok(Math.abs(cross.collateral + cross.unrealizedPnl - cross.effectiveCollateral) < 1e-5);
  const same = (value: object, def: any) => assert.deepEqual(Object.keys(value).sort(), [...def.required].sort());
  same(body, schema);
  same(body.markets.SOL, schema.$defs.market);
  same(body.account, schema.$defs.account);
  same(body.account.subaccounts[0], schema.$defs.subaccount);
  same(p, schema.$defs.position);
});

test("a liquidation price of -1 is null", () => {
  const state = structuredClone(f.traderState);
  state.snapshot.subaccounts.find((s: any) => s.margin.positions.SOL).margin.positions.SOL.liquidationPrice = { value: -10000, decimals: 4, ui: "-1.0000" };
  assert.equal((account(state, f.markets, f.stats).positions[0] as any).liquidationPrice, null);
});

test("health answers without a token and says nothing about rows", async () => {
  const { status, body } = await call("/health", "");
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, network: "devnet", signing: false });
});

test("every answer carries nosniff and strict transport security", async () => {
  const server = relay(token, get).listen(0);
  for (const path of ["/health", "/v1/state", "/nope"]) {
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000", path);
  }
  server.close();
});

test("market filter, and no account without a wallet", async () => {
  const { body } = await call("/v1/state?markets=GOLD");
  assert.deepEqual(Object.keys(body.markets), ["GOLD"]);
  assert.equal(body.account, null);
});

test("refuses bad tokens, writes and bad wallets", async () => {
  assert.equal((await call("/v1/state", "Bearer nope")).status, 401);
  assert.equal((await call("/v1/state", "")).status, 401);
  assert.equal((await call("/v1/state", undefined, "POST")).status, 405);
  assert.equal((await call("/v1/rows/0123456789ab", "Bearer nope", "DELETE")).status, 401);
  assert.equal((await call("/v1/state?wallet=../x")).status, 400);
  assert.throws(() => relay(""));
});

test("CORS opens /v1 to the configured add-in origin only", async () => {
  const ask = async (addinOrigin: string, method: string, origin: string, auth = `Bearer ${token}`) => {
    const server = relay(token, get, { addinOrigin }).listen(0);
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/state`, { method, headers: { origin, ...(auth && { authorization: auth }) } });
    server.close();
    return { status: res.status, allow: res.headers.get("access-control-allow-origin"), headers: res.headers };
  };
  const addin = "https://localhost:3000";
  const preflight = await ask(addin, "OPTIONS", addin, "");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.allow, addin);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, PUT, DELETE, OPTIONS");
  assert.equal(preflight.headers.get("vary"), "Origin");
  const refused = await ask(addin, "GET", addin, "");
  assert.deepEqual([refused.status, refused.allow], [401, addin]);
  assert.equal((await ask(addin, "GET", addin)).status, 200);
  assert.equal((await ask(addin, "OPTIONS", "https://evil.example", "")).allow, null);
  assert.equal((await ask(addin, "GET", "https://localhost:3000.evil.example")).allow, null);
  const closed = await ask("", "OPTIONS", addin, "");
  assert.deepEqual([closed.status, closed.allow], [401, null]);
});
