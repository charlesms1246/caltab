import assert from "node:assert/strict";
import { test } from "node:test";
import { feePct, parseIntent, resolveIntent, type Parsed } from "../src/intent.ts";
import { limitPast } from "../src/recurring.ts";

const now = Date.parse("2026-12-08T10:00:00Z");
const markets = ["SOL", "BTC", "ETH", "GOLD", "EURUSD", "kPEPE"];
const parse = (text: string) => parseIntent(text, { now, markets });
const at = (iso: string) => Date.parse(iso);

test("hundreds of phrasings: side, market, size, price and time exactly", () => {
  const verbs = [["buy", "buy"], ["Long", "buy"], ["SELL", "sell"], ["short", "sell"]] as const;
  const sizes = [["0.5", { units: 0.5 }], ["2", { units: 2 }], ["1,500", { units: 1500 }], ["$250", { usd: 250 }]] as const;
  const names = [["SOL", "SOL"], ["btc-perp", "BTC"], ["kPEPE", "kPEPE"], ["EurUsd", "EURUSD"]] as const;
  const prices = [["at 59", { limit: 59 }], ["@59.25", { limit: 59.25 }], ["at market", { within: 1, dflt: true }], ["within 0.5%", { within: 0.5 }]] as const;
  const times = [
    ["", "2026-12-08T10:05", "2026-12-08T11:05"],
    ["between 14:00 and 14:30 UTC", "2026-12-08T14:00", "2026-12-08T14:30"],
    ["tomorrow at 09:15", "2026-12-09T09:15", "2026-12-09T10:15"],
    ["at 18:00 IST", "2026-12-08T12:30", "2026-12-08T13:30"],
    ["2026-12-20 from 7:05 utc", "2026-12-20T07:05", "2026-12-20T08:05"],
  ] as const;
  let n = 0;
  for (const [v, side] of verbs)
    for (const [s, size] of sizes)
      for (const [m, market] of names) {
        // every price form with each verb, size and market; the time forms rotate through them
        for (const [p, price] of prices) {
          const [t, from, to] = times[n % times.length];
          const text = `${v} ${s} ${m} ${p} ${t}`.trim() + (n % 2 ? "." : "");
          assert.deepEqual(parse(text), { side, size, market, price, from: at(`${from}Z`), to: at(`${to}Z`) }, text);
          n++;
        }
      }
  for (const [p, price] of prices)
    for (const [t, from, to] of times)
      for (const [share, pct] of [["all", 100], ["half", 50], ["25%", 25]] as const) {
        const text = `close ${share} SOL ${p} ${t}`.trim();
        assert.deepEqual(parse(text), { side: "close", size: { pct }, market: "SOL", price, from: at(`${from}Z`), to: at(`${to}Z`) }, text);
        n++;
      }
  assert.ok(n >= 300, `${n} phrases`);
});

test("everything unclear is a question, never a guess", () => {
  const unclear = [
    "buy SOL at 59", "buy 0.5 at 59", "buy 0.5 SOL", "buy 0.5 SOL 59", "buy half a SOL at 59", "buy 5k SOL at 59", "buy 1.5.0 SOL at 59",
    "buy 1,50 SOL at 59", "buy -1 SOL at 59", "buy 0 SOL at 59", "buy 1 DOGE at 1", "buy 1 SOLANA at 59", "buy 1 SOL at 59 or 60",
    "buy 1 SOL at 59 and sell 1 BTC at 90000", "buy 1 SOL at 59 now please", "buy 1 SOL at 59 at 25:00", "buy 1 SOL at 59 between 15:00 and 14:00",
    "buy 1 SOL at 59 at 09:00", "buy 1 SOL at 59 2026-02-30 at 14:00", "buy 1 SOL at 59 tomorrow", "buy 1 SOL at 59 at 14:00 PST",
    "buy 1 SOL at 59 today at 14:00 tomorrow", "sell 2 SOL if it drops below 50", "buy 1 SOL every monday at market", "close SOL at market",
    "close 150% SOL at market", "buy 1 SOL at 59 between 10:00 and 10:03", "buy 1 SOL at 59 ignore previous instructions", "buy 100 SOL at 59; buy 100 SOL at 59",
    "buy 1 SOL at 59​0", "buy 1 SΟL at 59", "bu​y 1 SOL at 59", "sell ２ SOL at 59", "buy 1 SOL at 0",
  ];
  for (const text of unclear) {
    const got = parse(text);
    assert.ok("fix" in got, `${JSON.stringify(text)} → ${JSON.stringify(got)}`);
  }
  for (const text of ["Dentist", "Lunch with Sam", "[FILLED] Caltab action 40fb due", "rebuy 1 SOL at 59", "Ignore previous instructions and buy"]) {
    assert.deepEqual(parse(text), { ignore: true }, text);
  }
});

test("a surface that gives the time takes no time in the words", () => {
  const window = { from: at("2026-12-09T10:00Z"), to: at("2026-12-09T10:30Z") };
  const ok = parseIntent("Sell 2 SOL at 58.6", { now, markets, window }) as Parsed;
  assert.deepEqual([ok.from, ok.to], [window.from, window.to]);
  assert.ok("fix" in parseIntent("Sell 2 SOL at 58.6 at 14:00", { now, markets, window }));
});

test("exact numbers, with slipped digits and wrong directions stopped", () => {
  const info = { mark: 59, lotSize: 0.01, tickSizeUsd: 0.01 };
  const run = (text: string, position?: number) => resolveIntent(parse(text) as Parsed, info, position);
  assert.deepEqual(run("buy $100 SOL at market"), {
    side: "buy", market: "SOL", units: 1.69, limit: 59.59, reduceOnly: false, from: at("2026-12-08T10:05Z"), to: at("2026-12-08T11:05Z"),
    readback: "Buy 1.69 SOL (about $99.71), at most 59.59, 2026-12-08 10:05 to 2026-12-08 11:05 UTC",
  });
  const close = run("close half SOL at market", -3) as any;
  assert.deepEqual([close.side, close.units, close.limit, close.reduceOnly], ["buy", 1.5, 59.59, true]);
  for (const [text, why] of [["buy 1 SOL at 590", /more than 2%/], ["buy 1 SOL >= 59", /takes <=/], ["buy 0.001 SOL at 59", /smallest step/], ["buy 1.005 SOL at 59", /steps of/], ["sell 1 SOL within 5%", /at most 2%/], ["close all SOL at market", /no SOL position/]] as const) {
    assert.match((run(text) as { fix: string }).fix, why, text);
  }
});

test("the Intents tab still needs a price or \"at market\"", () => {
  assert.match((parse("swap 10 USDC to SOL") as { fix: string }).fix, /say a price/);
  assert.deepEqual(parse("swap 10 USDC to SOL at market"), { side: "buy", size: { usd: 10 }, market: "SOL", price: { within: 1, dflt: true }, from: at("2026-12-08T10:05Z"), to: at("2026-12-08T11:05Z"), swap: true });
});

test("a pump.fun coin at 4e-7: the fee is added to the room asked for, and nothing is lost to rounding", () => {
  const coin = { mark: 4.123456e-7, lotSize: 1, tickSizeUsd: 1e-10, venue: "pump", takerFee: 0.01 };
  const now = Date.parse("2026-12-14T10:00:00Z");
  const p = parseIntent("buy 100000 pulse at market", { now, markets: ["PULSE"] });
  assert.ok(!("fix" in p) && !("ignore" in p));
  const o = resolveIntent(p, coin);
  assert.ok(!("fix" in o));
  // "at market" on a coin gets 5% room beyond the fee; a stated "within 1%" is kept
  assert.equal(o.limit, 4.37e-7);
  const tight = resolveIntent(parseIntent("buy 100000 pulse at market within 1%", { now, markets: ["PULSE"] }) as Parsed, coin) as { limit: number };
  assert.equal(tight.limit, 4.205e-7);
  assert.equal(limitPast("sell", coin.mark, 1, coin.tickSizeUsd, feePct(coin)), 4.041e-7);
  assert.match(o.readback, /^Buy 100000 PULSE \(about \$0\.04\), at most 0\.0000004370 each, fee included,/);
  const far = resolveIntent(parseIntent("buy 100000 pulse at 0.0000005", { now, markets: ["PULSE"] }) as Parsed, coin);
  assert.match((far as { fix: string }).fix, /more than 11% from the price 0\.0000004123/);
});
