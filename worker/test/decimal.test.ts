import assert from "node:assert/strict";
import { test } from "node:test";
import { mirror, type Calendar } from "../src/calendar.ts";
import { decimal } from "../src/decimal.ts";

test("a price reads as a plain decimal with about 4 significant figures, never in e-notation", () => {
  assert.deepEqual([2.328e-7, 2.3284e-7, 0.0000212429, 0.5, 58.84, 58.8432, 1234.5678, 123456, 0, 1e-12].map(decimal), [
    "0.0000002328", "0.0000002328", "0.00002124", "0.5", "58.84", "58.84", "1235", "123456", "0", "0.000000000001",
  ]);
  for (const x of [2.328e-7, 1e-9, 3.3e-15, 5e-21 * 1e3]) assert.doesNotMatch(decimal(x), /e/i);
});

test("a calendar title shows a coin's limit as a plain decimal", async () => {
  const put: any[] = [];
  const cal = { list: async () => [], put: async (e: any) => void put.push(e), remove: async () => {} } as unknown as Calendar;
  const order = { side: "buy", units: 100000, market: "PULSE", limitPrice: 2.328e-7 };
  await mirror(cal, [{ id: "d331f9932fb9", status: "pending", link: "https://x/r/1", order, notBefore: 0, notAfter: 3_600_000 }]);
  assert.equal(put[0].summary, "Buy 100000 PULSE at 0.0000002328 or better");
  assert.doesNotMatch(JSON.stringify(put[0]), /e-\d/);
});
