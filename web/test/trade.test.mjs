import assert from "node:assert/strict";
import { test } from "node:test";
import { worst } from "../lib/trade.ts";

test("the page's worst price leaves 1% room plus the pump.fun fee, on the coin's tick, at prices like 2e-7", () => {
  const coin = { mark: 1.8e-7, takerFee: 0.01, tickSizeUsd: 1e-10 };
  assert.equal(worst("buy", coin), 1.836e-7);
  assert.equal(worst("sell", coin), 1.764e-7);
});
