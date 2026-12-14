import assert from "node:assert/strict";
import { test } from "node:test";
import { oneTick } from "../src/google.ts";
import { ensure, setup } from "../src/setup.ts";
import { tick } from "../src/sync.ts";
import { GRID, TABS, VERSION } from "../template/template.ts";
import { fake } from "./fake.ts";

// A spreadsheet that keeps its tabs and the things styling adds to them.
function sheet(cells: Record<string, string | number | boolean> = {}, tabs: string[] = ["Sheet1"]) {
  const m = fake(cells);
  let next = 0;
  const sheets = tabs.map((title) => ({ properties: { title, sheetId: next++, gridProperties: { ...GRID } }, conditionalFormats: [] as any[], bandedRanges: [] as any[], protectedRanges: [] as any[], charts: [] as any[] }));
  const batches: any[][] = [];
  const by = (id: number) => sheets.find((x) => x.properties.sheetId === id)!;
  m.sheets.meta = async () => structuredClone({ sheets });
  m.sheets.update = async (requests: any[]) => {
    batches.push(requests);
    for (const r of requests) {
      if (r.addSheet) sheets.push({ properties: { ...r.addSheet.properties, sheetId: next++ }, conditionalFormats: [], bandedRanges: [], protectedRanges: [], charts: [] });
      if (r.addConditionalFormatRule) by(r.addConditionalFormatRule.rule.ranges[0].sheetId).conditionalFormats.push(r);
      if (r.deleteConditionalFormatRule) by(r.deleteConditionalFormatRule.sheetId).conditionalFormats.pop();
      if (r.addBanding) by(r.addBanding.bandedRange.range.sheetId).bandedRanges.push({ bandedRangeId: next++ });
      if (r.addProtectedRange) by(r.addProtectedRange.protectedRange.range.sheetId).protectedRanges.push({ protectedRangeId: next++, description: "Caltab" });
      if (r.addChart) by(r.addChart.chart.position.overlayPosition.anchorCell.sheetId).charts.push({ chartId: next++ });
      if (r.deleteBanding) for (const x of sheets) x.bandedRanges = x.bandedRanges.filter((b) => b.bandedRangeId !== r.deleteBanding.bandedRangeId);
      if (r.deleteProtectedRange) for (const x of sheets) x.protectedRanges = x.protectedRanges.filter((b) => b.protectedRangeId !== r.deleteProtectedRange.protectedRangeId);
      if (r.deleteEmbeddedObject) for (const x of sheets) x.charts = x.charts.filter((c) => c.chartId !== r.deleteEmbeddedObject.objectId);
    }
    return {};
  };
  const count = () => sheets.map((x) => [x.properties.title, x.conditionalFormats.length, x.bandedRanges.length, x.protectedRanges.length, x.charts.length]);
  return { m, batches, count, sheets };
}

test("an upgrade restyles without piling up and without touching what was typed", async () => {
  const w = sheet({ "Settings!A1": "Wallet (public key)", "Orders!A1": "id", "Watches!A1": "id", "Settings!B1": "MyWallet", "Settings!B3": "mainnet", "Orders!B2": "SOL", "Watches!D2": -33 }, ["Sheet1", "Settings", "Orders", "Risk"]);
  await setup(w.m.sheets);
  const once = w.count();
  w.m.cells.set("_caltab!AP1", VERSION - 1);
  assert.equal(await ensure(w.m.sheets), true);
  assert.deepEqual(w.count(), once);
  assert.deepEqual(["Settings!B1", "Settings!B3", "Orders!B2", "Watches!D2"].map((c) => w.m.cells.get(c)), ["MyWallet", "mainnet", "SOL", -33]);
  assert.equal(w.m.cells.get("Orders!T1"), "recurring line", "a missing header is filled");
  assert.deepEqual(w.sheets[0].conditionalFormats, [], "the user's tab is left alone");
  const styled = w.batches.flat().filter((r: any) => r.repeatCell || r.updateCells);
  assert.ok(styled.every((r: any) => !r.repeatCell?.cell.userEnteredValue && (r.updateCells?.fields ?? "note") === "note"), "styling writes no values");
});

test("a user's own tab with one of our names stops setup before anything is written", async () => {
  for (const tab of ["Orders", "Watches", "Alerts", "Audit"]) {
    const w = sheet({ [`${tab}!B2`]: "my numbers" }, ["Sheet1", tab]);
    await assert.rejects(ensure(w.m.sheets), new RegExp(`own tab called "${tab}"`));
    assert.equal(w.batches.length, 0);
    assert.deepEqual([...w.m.cells], [[`${tab}!B2`, "my numbers"]]);
  }
});

test("a tick reads the tab list once, and a tab added meanwhile is still seen", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  let lists = 0;
  const read = w.m.sheets.meta;
  w.m.sheets.meta = async (...a) => (lists++, read(...a));
  const relay = async (path: string) => (path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : { asOf: 0, markets: {}, account: null });
  await tick(w.m.sheets, relay);
  assert.equal(lists, 1);

  const s = oneTick(w.m.sheets);
  const titles = async () => (await s.meta()).sheets.map((x: any) => x.properties.title);
  assert.ok(!(await titles()).includes("New"));
  await s.update([{ addSheet: { properties: { title: "New" } } }]);
  assert.ok((await titles()).includes("New"));
});

test("each group of tabs has its colour, states are coloured, and only Caltab's tabs are touched", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  const requests = w.batches.flat() as any[];
  const id = (title: string) => w.sheets.find((x) => x.properties.title === title)!.properties.sheetId;
  const colour = (title: string) => JSON.stringify(requests.find((r) => r.updateSheetProperties?.properties.sheetId === id(title) && r.updateSheetProperties.properties.tabColorStyle)!.updateSheetProperties.properties.tabColorStyle);
  assert.equal(colour("Orders"), colour("Intents"));
  assert.equal(new Set(["Orders", "Watches", "Audit", "Settings"].map(colour)).size, 4);
  const rules = requests.flatMap((r) => (r.addConditionalFormatRule ? [r.addConditionalFormatRule.rule] : []));
  for (const state of ["pending", "signed", "sent", "filled", "missed", "cancelled"]) assert.ok(rules.some((r) => r.booleanRule?.condition.values[0].userEnteredValue === `=$K2="${state}"`), state);
  assert.ok(rules.filter((r) => r.gradientRule).length >= 1, "the fill-rate column is shaded");
  const theirs = id("Sheet1");
  assert.ok(requests.every((r) => !JSON.stringify(r).includes(`"sheetId":${theirs},`) && !JSON.stringify(r).includes(`"sheetId":${theirs}}`)), "the user's own tab is never styled");
});

test("Inter is set on Caltab's tabs, after every other format", async () => {
  const w = sheet({}, ["Sheet1"]);
  await setup(w.m.sheets);
  const requests: any[] = w.batches.flat();
  const fonts = requests.filter((r) => r.repeatCell?.fields === "userEnteredFormat.textFormat.fontFamily");
  assert.equal(fonts.length, TABS.length);
  assert.ok(requests.indexOf(fonts[0]) > requests.findLastIndex((r) => r.repeatCell && !fonts.includes(r)));
});

test("a copied template's empty tabs with our names are adopted and filled", async () => {
  const w = sheet({}, ["Sheet1", "_caltab", "Orders", "Watches"]);
  assert.equal(await ensure(w.m.sheets), true);
  assert.equal(w.m.cells.get("Orders!A1"), "id");
  assert.equal(w.m.cells.get("_caltab!AP1"), VERSION);
  assert.equal(w.m.cells.get("Watches!A1"), "id");
  assert.deepEqual(w.sheets.map((s) => s.properties.title).sort(), [...TABS, "Sheet1"].sort());
  assert.ok(w.batches.flat().some((r) => r.updateSheetProperties?.fields === "hidden" && r.updateSheetProperties.properties.sheetId === 1));
});

test("a tab with our name that holds anything, anywhere, is still refused", async () => {
  for (const cell of ["Orders!AB500", "_caltab!B7", "Watches!A2"]) {
    const w = sheet({ [cell]: "mine" }, ["Sheet1", "_caltab", "Orders", "Watches"]);
    await assert.rejects(ensure(w.m.sheets), new RegExp(`own tab called "${cell.split("!")[0]}"`));
    assert.equal(w.batches.length, 0);
    assert.deepEqual([...w.m.cells], [[cell, "mine"]]);
  }
});

test("the Settings tab says where prices come from", async () => {
  const { CONTENT } = await import("../template/template.ts");
  const row = CONTENT.find(([range]) => range === "Settings!A11:B11");
  assert.equal(row?.[1][0][0], "Prices: Data by CoinGecko (coingecko.com)");
});

test("the template speaks of coins: a coin example, one way to sign, no prediction-market tab, price and time watches only", async () => {
  const { CONTENT, TABS: tabs } = await import("../template/template.ts");
  const { CONDITIONS } = await import("../src/watches.ts");
  const head = (range: string) => CONTENT.find(([r]) => r === range)![1][0];
  assert.equal(head("Intents!A1:E1")[0], "say it, e.g. buy 100000 PULSE at market");
  assert.ok(!tabs.includes("Odds"));
  assert.ok(!CONTENT.some(([r]) => r.startsWith("Odds!")));
  const orders = head("Orders!A1:U1");
  assert.equal(orders[7], "mode (sign)");
  assert.equal(orders[20], "", "the price guard column has no header: it is not used for coins");
  assert.deepEqual(CONDITIONS, ["price_above", "price_below", "time"]);
  assert.match(String(head("Watches!A1:M1")[2]), /^condition \(price_above\/below, time\)$/);
});

test("price columns show a coin's tiny price, not 0.00", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  const requests: any[] = w.batches.flat();
  const orders = w.sheets.find((x) => x.properties.title === "Orders")!.properties.sheetId;
  const pattern = (column: number) =>
    requests.find((r) => r.repeatCell?.range.sheetId === orders && r.repeatCell.range.startColumnIndex === column && r.repeatCell.cell.userEnteredFormat?.numberFormat)?.repeatCell.cell.userEnteredFormat.numberFormat.pattern;
  // limit (E), fill price (N), fee (P)
  for (const column of [4, 13, 15]) assert.equal(pattern(column), "#,##0.00########");
  assert.equal(2.328e-7.toFixed(8), "0.00000023");
});
