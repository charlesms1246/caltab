import assert from "node:assert/strict";
import { test } from "node:test";
import { line, occurrence, orderId, recurring, sizeOrder } from "../src/recurring.ts";
import { syncOrders } from "../src/orders.ts";
import { tick } from "../src/sync.ts";
import { fake } from "./fake.ts";

const DAY = 86_400_000;
// a Friday, 13:30 UTC
const FRIDAY = Date.UTC(2027, 0, 8, 13, 30);
const serial = (t: number) => t / DAY + 25_569;
const wallet = "W".repeat(32);
const markets = { SOL: { mark: 100, tickSizeUsd: 0.01, lotSize: 0.1 } };
const held = (size: number | null) => ({ markets, account: { positions: [{ market: "SOL", size }] } });

/** Columns B to L of a recurring line: every Friday 14:00, reduce SOL by 10%. */
const LINE = { B: "SOL", C: "reduce", D: 10, E: "fri", F: 14 / 24, G: 60, H: 60, I: 1, J: "sign", K: "", L: true };

function sheet(change: Record<string, any> = {}, row = 2) {
  const m = fake({});
  for (const [c, v] of Object.entries({ ...LINE, ...change })) m.cells.set(`Recurring!${c}${row}`, v);
  const s = { ...m.sheets, meta: async () => ({ sheets: [{ properties: { title: "Recurring" } }] }) };
  const cell = (ref: string) => m.cells.get(ref) ?? "";
  const orders = () => Array.from({ length: 100 }, (_, i) => i + 2).filter((n) => cell(`Orders!B${n}`));
  const run = (now: number, state: any = held(5), network = "testnet", relay: any = null) => recurring(s, relay, wallet, network, state, now);
  return { ...m, s, cell, orders, run };
}

test("one dated row per period, over repeated ticks and weeks", async () => {
  const m = sheet();
  await m.run(FRIDAY - DAY);
  assert.equal(m.orders().length, 0);
  assert.match(String(m.cell("Recurring!O2")), /^next: 2027-01-08 14:00/);
  for (const week of [0, 1, 2]) {
    for (const minutes of [0, 5, 40, 80]) await m.run(FRIDAY + week * 7 * DAY + minutes * 60_000);
    assert.equal(m.orders().length, week + 1);
    // filled, so the next week is not blocked
    m.cells.set(`Orders!K${m.orders()[week]}`, "filled");
  }
  const id = String(m.cell("Recurring!A2"));
  const when = Date.UTC(2027, 0, 8, 14);
  const [a, b, c] = m.orders().map((n) => ["A", "B", "C", "D", "E", "F", "G", "H", "I", "T"].map((col) => m.cell(`Orders!${col}${n}`)));
  assert.deepEqual(a, [orderId(id, when), "SOL", "sell", 0.5, 99, serial(when), serial(when + 3_600_000), "sign", true, id]);
  assert.equal(new Set([a[0], b[0], c[0]]).size, 3);
});

test("a deleted row is not made again, and an open row blocks the next period", async () => {
  const m = sheet();
  await m.run(FRIDAY);
  for (const c of "ABCDEFGHIJT") m.cells.delete(`Orders!${c}2`);
  await m.run(FRIDAY + 600_000);
  assert.equal(m.orders().length, 0);

  const open = sheet({ E: "daily" });
  await open.run(FRIDAY);
  open.cells.set("Orders!K2", "signed");
  await open.run(FRIDAY + DAY);
  assert.equal(open.orders().length, 1);
  assert.match(String(open.cell("Recurring!O2")), /^waiting/);
  open.cells.set("Orders!K2", "missed");
  await open.run(FRIDAY + DAY);
  assert.equal(open.orders().length, 2);

  // signed and removed from the tab: the relay still holds it
  const gone = sheet({ E: "daily" });
  await gone.run(FRIDAY);
  gone.cells.set("_caltab!AH1", JSON.stringify({ [String(gone.cell("Recurring!N2"))]: {} }));
  gone.cells.delete("Orders!B2");
  await gone.run(FRIDAY + DAY);
  assert.equal(gone.orders().length, 0);
});

test("after downtime only the current period is made", async () => {
  const m = sheet();
  await m.run(FRIDAY + 21 * DAY + 45 * 60_000);
  assert.equal(m.orders().length, 1);
  assert.equal(m.cell("Orders!F2"), serial(Date.UTC(2027, 0, 29, 14)));
  // fewer than five minutes of the window left: that week is passed over
  assert.equal(occurrence("fri", 14 * 60, 60, Date.UTC(2027, 0, 8, 14, 56)), Date.UTC(2027, 0, 15, 14));
});

test("an id already in Orders is never added twice, and a reused slot starts clean", async () => {
  const m = sheet();
  await m.run(FRIDAY);
  m.cells.delete("Recurring!M2");
  m.cells.delete("Recurring!N2");
  m.cells.set("Orders!K2", "filled");
  await m.run(FRIDAY);
  assert.equal(m.orders().length, 1);

  const reused = sheet();
  reused.cells.set("Orders!K2", "filled");
  reused.cells.set("Orders!T2", "old line");
  await reused.run(FRIDAY);
  assert.equal(reused.cell("Orders!K2"), "");
  assert.equal(reused.cell("Orders!T2"), reused.cell("Recurring!A2"));
  reused.cells.delete("Orders!B2");
  await syncOrders(reused.s, async () => ({ rows: [] }), null, wallet);
  assert.equal(reused.cell("Orders!T2"), "");
});

test("size and side come from the action and the position, rounded down to the step", () => {
  assert.deepEqual(sizeOrder("reduce", 10, 5.55, 0.1), { side: "sell", units: 0.5 });
  assert.deepEqual(sizeOrder("reduce", 50, -3, 0.1), { side: "buy", units: 1.5 });
  assert.deepEqual(sizeOrder("target", -2, 1, 0.1), { side: "sell", units: 3 });
  assert.deepEqual(sizeOrder("buy", 0.35, 9, 0.1), { side: "buy", units: 0.3 });
  assert.equal(sizeOrder("reduce", 10, 0, 0.1), null);
  assert.equal(sizeOrder("target", 1, 1.05, 0.1), null);
});

test("nothing to do settles the period, missing data is retried, a formula amount is read then", async () => {
  const flat = sheet();
  await flat.run(FRIDAY, { markets, account: { positions: [] } });
  await flat.run(FRIDAY + 60_000);
  assert.equal(flat.orders().length, 0);

  const late = sheet();
  await late.run(FRIDAY, { markets, account: null });
  await late.run(FRIDAY, held(null));
  await late.run(FRIDAY, { markets: { SOL: { ...markets.SOL, mark: null } }, account: held(5).account });
  assert.equal(late.orders().length, 0);
  await late.run(FRIDAY);
  assert.equal(late.orders().length, 1);

  let hedge = 2;
  const m = fake({}, { "Recurring!D2": () => hedge });
  for (const [c, v] of Object.entries(LINE)) if (c !== "D") m.cells.set(`Recurring!${c}2`, v);
  m.cells.set("Recurring!C2", "target");
  const s = { ...m.sheets, meta: async () => ({ sheets: [{ properties: { title: "Recurring" } }] }) };
  hedge = -1;
  await recurring(s, null as any, wallet, "testnet", held(1), FRIDAY);
  assert.deepEqual([m.cells.get("Orders!C2"), m.cells.get("Orders!D2")], ["sell", 2]);
});

test("a bad line says why and does not stop the others", async () => {
  const m = sheet({ C: "dump" });
  for (const [c, v] of Object.entries({ ...LINE, G: 10 })) m.cells.set(`Recurring!${c}3`, v);
  await m.run(FRIDAY);
  assert.match(String(m.cell("Recurring!O2")), /action must be/);
  assert.match(String(m.cell("Recurring!O3")), /no calendar event/);
  assert.equal(m.orders().length, 1);
  const bad = ["SOL id", "SOL", "reduce", 10, "fri", "14:00", 60, 60, 12, "sign", ""];
  assert.match(String(line(bad)), /price band/);
});

test("with the sheet showing mainnet, orders are sized from testnet positions", async () => {
  const m = sheet();
  const asked: string[] = [];
  await m.run(FRIDAY, held(500), "mainnet", async (path: string) => {
    asked.push(path);
    return held(5);
  });
  assert.equal(m.cell("Orders!D2"), 0.5);
  assert.deepEqual(asked, [`/v1/state?network=testnet&wallet=${wallet}`]);

  const down = sheet();
  await down.run(FRIDAY, held(500), "mainnet", async () => {
    throw new Error("relay 502");
  });
  assert.equal(down.orders().length, 0);
  assert.equal(down.cell("Recurring!M2"), "");
});

test("a sheet made before the Recurring tab still syncs its orders", async () => {
  const m = fake({ "Settings!B1": wallet });
  const s = { ...m.sheets, get: async (ranges: string[], render?: any) => {
    assert.ok(!ranges.some((r) => r.startsWith("Recurring!")), "reading a missing tab fails");
    return m.sheets.get(ranges, render);
  } };
  let listed = false;
  await tick(s, async (path) => {
    if (path === "/v1/rows") return (listed = true), { rows: [] };
    return { asOf: FRIDAY, markets: {}, account: null };
  });
  assert.ok(listed);
});

test("a dollar amount is sized at the mark of the period", () => {
  const got = line(["", "SOL", "buy", "$10", "daily", "06:00", 60, 60, 1, "sign", ""]) as { amount: number; usd: boolean };
  assert.deepEqual([got.amount, got.usd], [10, true]);
  assert.equal(typeof line(["", "SOL", "reduce", "$10", "daily", "06:00", 60, 60, 1, "sign", ""]), "string");
});
