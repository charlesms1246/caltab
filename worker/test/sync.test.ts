import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { account, markets } from "../../relay/src/state.ts";
import type { Cell } from "../src/google.ts";
import { fake } from "./fake.ts";
import { tick } from "../src/sync.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));

const fx = read("../../relay/test/fixtures/phoenix.json");
const book = read("./fixtures/book.json");
const wallet = fx.traderState.authority;
const relay = async (path: string) =>
  path === "/v1/rows"
    ? { rows: [] }
    : path.startsWith("/v1/book/")
    ? book
    : { asOf: 1_796_744_600_000, markets: markets(fx.markets, fx.stats, null, 1_796_744_600_000), account: account(fx.traderState, fx.markets, fx.stats) };

// V2: a tariff flag swings EBITDA by -110k; the hedge line sits outside the target.
const model = (circular: boolean) =>
  fake(
    { "Model!B1": 0.38, "Model!B3": 0 },
    { "Model!B2": (v) => 500_000 - 110_000 * v("Model!B1") + (circular ? v("Model!B3") : 0) },
  );

test("positions come from the network chosen in Settings, testnet unless it says mainnet", async () => {
  for (const [cell, want] of [["", "testnet"], ["mainnet", "mainnet"], ["Mainet", "testnet"]]) {
    const m = fake({ "Settings!B1": wallet, "Settings!B3": cell });
    const asked: string[] = [];
    await tick(m.sheets, async (path) => (asked.push(path), relay(path)));
    assert.equal(asked[0], `/v1/state?network=${want}&wallet=${wallet}`);
  }
});
