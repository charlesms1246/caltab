import assert from "node:assert/strict";
import { test } from "node:test";
import type { Cell, Sheets } from "../src/google.ts";
import { oneTick } from "../src/google.ts";
import { setup } from "../src/setup.ts";
import { snapshot } from "../src/snapshot.ts";
import { tick } from "../src/sync.ts";
import { TABS } from "../template/template.ts";
import { fake } from "./fake.ts";

async function sheet(cells: Record<string, Cell> = {}) {
  const m = fake(cells);
  const count = { reads: 0, writes: 0 };
  const s = {
    ...m.sheets,
    meta: async () => (count.reads++, { sheets: [...TABS, "Sheet1"].map((title, i) => ({ properties: { title, sheetId: i, gridProperties: { rowCount: 1000, columnCount: 50 } } })) }),
    update: async () => ({}),
  } as unknown as Sheets;
  await setup(s);
  const counted: Sheets = {
    ...s,
    get: async (r, o) => (count.reads++, s.get(r, o)),
    set: async (d, i) => (count.writes++, s.set(d, i)),
  };
  return { m, counted, count };
}

const relay = async (path: string) =>
  path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : path === "/v1/policy" ? { policy: {}, today: { day: "d", totalUsd: 0, markets: {} } }
    : path.startsWith("/v1/state") ? { asOf: 1_796_000_000_000, markets: { SOL: { mark: 59, fundingIntervalSeconds: 3600 } }, account: null } : {};

async function cost(wrap: (s: Sheets) => Sheets) {
  const w = await sheet();
  await tick(wrap(w.counted), relay);
  w.count.reads = w.count.writes = 0;
  await tick(wrap(w.counted), relay);
  // an empty cell and an absent one are the same thing in a sheet
  return { ...w.count, cells: [...w.m.cells].filter(([, v]) => v !== "").map((e) => JSON.stringify(e)).sort() };
}

test("an idle sheet is read less, and ends up exactly the same", async () => {
  const plain = await cost((s) => s);
  const early = await cost((s) => snapshot(oneTick(s)));
  console.log(`idle tick: ${plain.reads} reads without, ${early.reads} with; ${early.writes} writes`);
  assert.ok(early.reads <= 8 && early.reads < plain.reads, `${early.reads} of ${plain.reads}`);
  assert.deepEqual(early.cells, plain.cells);
});

test("a range is read again after the tick writes into it, and typed rows are never served early", async () => {
  const w = await sheet();
  await w.m.sheets.set([["Orders!B2", [["SOL"]]]]);
  const s = snapshot(w.counted);
  await s.get(["Drivers!H2:J51"]);
  await s.set([["Drivers!H3:J3", [[1, 2, "x"]]]]);
  assert.equal((await s.get(["Drivers!H2:J51"]))[0][1][0], 1);
  // typed between the early read and the use
  await w.m.sheets.set([["Orders!B3", [["BTC"]]]]);
  assert.equal((await s.get(["Orders!A2:T101"]))[0][1][1], "BTC");
});

test("what a person types after the early read is never written over, and an unticked box is not acted on", async () => {
  const w = await sheet();
  // the early read happens, then the person types a watch and a recurring line
  const s = snapshot(w.counted);
  await s.get(["Settings!B1"]);
  await w.m.sheets.set([["Watches!B2:D2", [["SOL", "price_above", 100]]], ["Recurring!B2", [["SOL"]]]]);
  const [watches, lines] = await s.get(["Watches!A2:H51", "Recurring!A2:O51"]);
  assert.deepEqual([watches[0][1], lines[0][1]], ["SOL", "SOL"]);

  const ticked = await sheet();
  await ticked.m.sheets.set([["Drivers!P2", [[true]]]]);
  const t = snapshot(ticked.counted);
  await t.get(["Settings!B1"]);
  await ticked.m.sheets.set([["Drivers!P2", [[false]]]]);
  assert.equal((await t.get(["Drivers!P2:P51"]))[0][0][0], false);
});

test("a write that fails still drops what it may have changed", async () => {
  const w = await sheet();
  const s = snapshot({ ...w.counted, set: async (d) => { await w.m.sheets.set(d); throw new Error("timed out"); } });
  await s.get(["Drivers!H2:J51"]);
  await assert.rejects(s.set([["Drivers!H2", [[5]]]]));
  assert.equal((await s.get(["Drivers!H2:J51"]))[0][0][0], 5);
});

test("an idle tick sends no write that would change nothing, and ends up the same", async () => {
  const plain = await cost((s) => s);
  const lean = await cost((s) => snapshot(oneTick(s)));
  console.log(`idle tick writes: ${plain.writes} without, ${lean.writes} with`);
  assert.ok(lean.writes <= 2, `${lean.writes} writes`);
  assert.deepEqual(lean.cells, plain.cells);
});

test("a changed value is written, and one that changed and changed back is too", async () => {
  const w = await sheet();
  const s = snapshot(w.counted);
  await s.get(["Watches!I2:M51"]);
  w.count.writes = 0;
  await s.set([["Watches!I2:J2", [["", ""]]]]);
  assert.equal(w.count.writes, 0);
  await s.set([["Watches!I2:J2", [["live", 0.4]]]]);
  await s.set([["Watches!I2:J2", [["", ""]]]]);
  assert.equal(w.count.writes, 2);
  assert.equal(w.m.cells.get("Watches!I2"), "");
});
