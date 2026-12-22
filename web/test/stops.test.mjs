import assert from "node:assert/strict";
import { test } from "node:test";
import { moving, promise, sellsAt, triggers } from "../lib/stops.ts";

const money = (n) => `$${n.toFixed(2)}`;

test("an empty box is off, and percents that make no stop are refused", () => {
  assert.deepEqual(triggers("5", "", " "), { stopPct: 5 });
  assert.deepEqual(triggers("5", "20", ""), { stopPct: 5, takePct: 20 });
  assert.deepEqual(triggers("", "150", ""), { takePct: 150 });
  for (const bad of [["", "", ""], ["0", "", ""], ["-5", "", ""], ["100", "", ""], ["", "", "100"], ["five", "", ""], ["5", "x", ""]]) assert.equal(triggers(...bad), null, bad.join());
});

test("the words name each trigger and the least accepted, 20% below it", () => {
  const both = promise("PULSE", 1_200_000, 100, { stopPct: 5, takePct: 20 }, money);
  assert.equal(both.what, "If PULSE falls 5% from its price now, or rises 20% from its price now, all 1,200,000 you hold are sold.");
  assert.equal(both.least, "The least you accept is 20% below the price that sets it off: about $76.00 after the fall, or about $96.00 after the rise.");
  assert.match(promise("PULSE", 10, 100, { trailPct: 15 }, money).least, /about \$68\.00 after the drop, more if the price climbs first/);
});

test("a trailing price follows the high, and only armed or fired stops are read often", () => {
  const s = { stop: null, take: null, trailPct: 10, highPriceSol: 2, priceSol: 1.9 };
  assert.deepEqual(sellsAt(s), [["trailing, at or below", 1.8]]);
  assert.deepEqual(sellsAt({ ...s, stop: 1, take: 3, trailPct: null }), [["at or below", 1], ["at or above", 3]]);
  assert.equal(moving(undefined), false);
  assert.equal(moving([{ status: "draft" }, { status: "sold" }]), false);
  assert.equal(moving([{ status: "sold" }, { status: "fired" }]), true);
});
