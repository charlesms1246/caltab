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

test("a newly shared sheet is set up once, with one styling batch and charts", async () => {
  const w = sheet();
  assert.equal(await ensure(w.m.sheets), true);
  assert.deepEqual(w.sheets.map((x) => x.properties.title).sort(), ["Sheet1", ...TABS].sort());
  assert.equal(w.batches.length, 2, "structure, then styling");
  assert.equal(w.sheets.find((x) => x.properties.title === "Dashboard")!.charts.length, 10);
  assert.equal(w.m.cells.get("_caltab!AP1"), VERSION);
  assert.equal(await ensure(w.m.sheets), false);
});

test("an upgrade restyles without piling up and without touching what was typed", async () => {
  const w = sheet({ "Settings!A1": "Wallet (public key)", "Orders!A1": "id", "Risk!A1": "Data as of (UTC)", "Settings!B1": "MyWallet", "Settings!B3": "mainnet", "Orders!B2": "SOL", "Risk!L6": -33 }, ["Sheet1", "Settings", "Orders", "Risk"]);
  await setup(w.m.sheets);
  const once = w.count();
  w.m.cells.set("_caltab!AP1", VERSION - 1);
  assert.equal(await ensure(w.m.sheets), true);
  assert.deepEqual(w.count(), once);
  assert.deepEqual(["Settings!B1", "Settings!B3", "Orders!B2", "Risk!L6"].map((c) => w.m.cells.get(c)), ["MyWallet", "mainnet", "SOL", -33]);
  assert.equal(w.m.cells.get("Orders!T1"), "recurring line", "a missing header is filled");
  assert.deepEqual(w.sheets[0].conditionalFormats, [], "the user's tab is left alone");
  const styled = w.batches.flat().filter((r: any) => r.repeatCell || r.updateCells);
  assert.ok(styled.every((r: any) => !r.repeatCell?.cell.userEnteredValue && (r.updateCells?.fields ?? "note") === "note"), "styling writes no values");
});

test("marks are recorded for the charts only where setup made a Dashboard, oldest first", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  let asOf = 0;
  const relay = async (path: string) => (path.startsWith("/v1/hedges/") || path === "/v1/policy" ? {} : path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : { asOf: (asOf += 60_000), markets: { SOL: { mark: 59 + asOf / 60_000, fundingIntervalSeconds: 3600 } }, account: null });
  await tick(w.m.sheets, relay);
  await tick(w.m.sheets, relay);
  assert.deepEqual([w.m.cells.get("_caltab!B400"), w.m.cells.get("_caltab!B401")], [60, 61]);

  const plain = fake({});
  await tick(plain.sheets, relay);
  assert.equal(plain.cells.get("_caltab!B400"), undefined);
});

test("a user's own tab with one of our names stops setup before anything is written", async () => {
  for (const tab of ["Dashboard", "Orders", "Risk", "Policy"]) {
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

test("the mark charts plot the change, against times shown as HH:mm", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  const requests = w.batches.flat() as any[];
  const data = w.sheets.find((x) => x.properties.title === "_caltab")!.properties.sheetId;
  const time = requests.find((r) => r.repeatCell?.range.sheetId === data)!.repeatCell;
  assert.deepEqual([time.range.startRowIndex, time.range.startColumnIndex, time.cell.userEnteredFormat.numberFormat.pattern], [399, 0, "HH:mm"]);
  const lines = requests.flatMap((r) => (r.addChart?.chart.spec.basicChart.chartType === "LINE" ? [r.addChart.chart.spec] : []));
  assert.deepEqual(lines.map((s) => s.basicChart.series[0].series.sourceRange.sources[0].startColumnIndex), [8, 9, 10, 11, 12, 13]);
  assert.match(lines[0].title, /% change .*UTC/);
  assert.match(String(w.m.cells.get("_caltab!I400")), /B400:B519\/XLOOKUP\(TRUE, B400:B519<>"", B400:B519\)-1/);
});

test("each group of tabs has its colour, states are coloured, and only Caltab's tabs are touched", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  const requests = w.batches.flat() as any[];
  const id = (title: string) => w.sheets.find((x) => x.properties.title === title)!.properties.sheetId;
  const colour = (title: string) => JSON.stringify(requests.find((r) => r.updateSheetProperties?.properties.sheetId === id(title) && r.updateSheetProperties.properties.tabColorStyle)!.updateSheetProperties.properties.tabColorStyle);
  assert.equal(colour("Orders"), colour("Intents"));
  assert.equal(new Set(["Orders", "Risk", "Drivers", "Watches", "Audit", "Settings"].map(colour)).size, 6);
  const rules = requests.flatMap((r) => (r.addConditionalFormatRule ? [r.addConditionalFormatRule.rule] : []));
  for (const state of ["pending", "signed", "sent", "filled", "missed", "cancelled"]) assert.ok(rules.some((r) => r.booleanRule?.condition.values[0].userEnteredValue === `=$K2="${state}"`), state);
  assert.ok(rules.filter((r) => r.gradientRule).length >= 3);
  const theirs = id("Sheet1");
  assert.ok(requests.every((r) => !JSON.stringify(r).includes(`"sheetId":${theirs},`) && !JSON.stringify(r).includes(`"sheetId":${theirs}}`)), "the user's own tab is never styled");
});

test("Inter is set on Caltab's tabs and charts, after every other format", async () => {
  const w = sheet({}, ["Sheet1"]);
  await setup(w.m.sheets);
  const requests: any[] = w.batches.flat();
  const fonts = requests.filter((r) => r.repeatCell?.fields === "userEnteredFormat.textFormat.fontFamily");
  assert.equal(fonts.length, TABS.length);
  assert.ok(requests.indexOf(fonts[0]) > requests.findLastIndex((r) => r.repeatCell && !fonts.includes(r)));
  const charts = requests.filter((r) => r.addChart);
  assert.ok(charts.length > 0 && charts.every((r) => r.addChart.chart.spec.fontName === "Inter"));
});

test("a user's own limits table headed \"market\" is still refused", async () => {
  const w = sheet({ "Policy!A1": "market", "Policy!B1": "owner" }, ["Sheet1", "Policy"]);
  await assert.rejects(ensure(w.m.sheets), /own tab called "Policy"/);
  assert.equal(w.batches.length, 0);
});

test("a Policy write that fails does not stop the rest of the refresh", async () => {
  const w = sheet();
  await setup(w.m.sheets);
  const set = w.m.sheets.set;
  w.m.sheets.set = async (data, input) => {
    if (data.some(([range]) => range.startsWith("Policy!"))) throw new Error("refused");
    return set(data, input);
  };
  const asked: string[] = [];
  const relay = async (path: string) => (asked.push(path), path === "/v1/policy" ? { policy: {}, today: { day: "d", totalUsd: 0, markets: {} } } : path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : { asOf: 1, markets: {}, account: null });
  await tick(w.m.sheets, relay);
  assert.ok(asked.indexOf("/v1/watches") > asked.indexOf("/v1/policy"));
});

test("a copied template's empty tabs with our names are adopted and filled", async () => {
  const w = sheet({}, ["Sheet1", "_caltab", "Drivers", "Watches"]);
  assert.equal(await ensure(w.m.sheets), true);
  assert.equal(w.m.cells.get("Drivers!A1"), "name");
  assert.equal(w.m.cells.get("_caltab!AP1"), VERSION);
  assert.equal(w.m.cells.get("Watches!A1"), "id");
  assert.deepEqual(w.sheets.map((s) => s.properties.title).sort(), [...TABS, "Sheet1"].sort());
  assert.ok(w.batches.flat().some((r) => r.updateSheetProperties?.fields === "hidden" && r.updateSheetProperties.properties.sheetId === 1));
});

test("a tab with our name that holds anything, anywhere, is still refused", async () => {
  for (const cell of ["Drivers!AB500", "_caltab!B7", "Watches!A2"]) {
    const w = sheet({ [cell]: "mine" }, ["Sheet1", "_caltab", "Drivers", "Watches"]);
    await assert.rejects(ensure(w.m.sheets), new RegExp(`own tab called "${cell.split("!")[0]}"`));
    assert.equal(w.batches.length, 0);
    assert.deepEqual([...w.m.cells], [[cell, "mine"]]);
  }
});

test("sharing is a yes/no list, and an older sheet's checkbox keeps its meaning in the list's words", async () => {
  for (const [was, now] of [[true, "yes"], ["maybe", "maybe"], [false, "no"]] as const) {
    const old = sheet({ "Settings!A1": "Wallet (public key)", "Settings!B5": was, "_caltab!AP1": VERSION - 1 }, ["Sheet1", "Settings"]);
    await ensure(old.m.sheets);
    assert.equal(old.m.cells.get("Settings!B5"), now);
  }
  const w = sheet({ "Settings!A1": "Wallet (public key)", "Settings!B5": false, "_caltab!AP1": VERSION - 1 }, ["Sheet1", "Settings"]);
  assert.equal(await ensure(w.m.sheets), true);
  const settings = w.sheets.find((s) => s.properties.title === "Settings")!.properties.sheetId;
  const rules = w.batches.flat().filter((r) => r.setDataValidation?.range.sheetId === settings && r.setDataValidation.range.startRowIndex === 4);
  assert.deepEqual(rules.map((r) => r.setDataValidation.rule.condition.type), ["ONE_OF_LIST"]);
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
