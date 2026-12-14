import assert from "node:assert/strict";
import { test } from "node:test";
import { tick } from "../src/sync.ts";
import type { Prefs } from "../src/surface.ts";
import { fake } from "./fake.ts";

const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";

async function run(cells: Record<string, string | boolean>, prefs?: Prefs) {
  const m = fake({ "Settings!B1": wallet, ...cells });
  const asked: string[] = [];
  await tick(m.sheets, async (path) => {
    asked.push(path);
    return path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : { asOf: 1, markets: {}, account: null };
  }, null, false, "", null, "sheet", prefs);
  return { network: m.cells.get("_caltab!D1"), asked: asked.find((p) => p.startsWith("/v1/state"))! };
}

const dashboard: Prefs = { positions: "mainnet", shareModelValues: false };

test("the dashboard's holdings network applies only where the sheet leaves its own empty", async () => {
  const empty = await run({}, dashboard);
  assert.equal(empty.network, "mainnet");
  assert.match(empty.asked, /network=mainnet/);
  // the sheet's own word wins, devnet or mainnet
  assert.equal((await run({ "Settings!B3": "devnet" }, dashboard)).network, "testnet");
  assert.equal((await run({ "Settings!B3": "mainnet" })).network, "mainnet");
  assert.equal((await run({})).network, "testnet");
});
