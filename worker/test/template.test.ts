import assert from "node:assert/strict";
import { test } from "node:test";
import { kind } from "../scripts/measure.ts";
import { setup } from "../src/setup.ts";
import { CONTENT, GRID, LAYOUT, NAMED_FUNCTIONS } from "../template/template.ts";

const header = (range: string) => CONTENT.find(([r]) => r === range)![1][0] as string[];
const column = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

test("every column a Named function reads is the one it means", () => {
  const caltab = (c: string) => [...header("_caltab!A4:H4"), ...Array(18).fill(""), ...header("_caltab!AA4:AH4")][column(c)];
  const reads: Record<string, string[]> = {
    PRICE: ["market", "mark"],
    HOLDINGS: ["wallet"],
  };
  for (const f of NAMED_FUNCTIONS) {
    const used = new Set([...f.formula.matchAll(/(?:_caltab!|:)\$([A-Z]+)\$(?:5|104|304)\b/g)].map((m) => caltab(m[1])));
    for (const name of reads[f.name]) assert.ok(used.has(name), `${f.name} should read ${name}, reads ${[...used]}`);
    const depth = [...f.formula.replace(/"[^"]*"/g, "")].reduce((d, ch) => (assert.ok(d >= 0), d + (ch === "(" ? 1 : ch === ")" ? -1 : 0)), 0);
    assert.equal(depth, 0, `${f.name} parentheses`);
  }
});

test("requests are counted against the right quota", () => {
  assert.equal(kind("https://sheets.googleapis.com/v4/spreadsheets/x/values:batchGet", "GET"), "sheets read");
  assert.equal(kind("https://sheets.googleapis.com/v4/spreadsheets/x:batchUpdate", "POST"), "sheets write");
  assert.equal(kind("https://www.googleapis.com/calendar/v3/calendars/c/events", "GET"), "calendar");
  assert.equal(kind("http://localhost:8787/v1/state", "GET"), "relay");
});

test("every range the worker touches fits the tabs setup creates", () => {
  for (const range of [...Object.values(LAYOUT), ...CONTENT.map(([r]) => r)]) {
    for (const cell of range.split("!")[1].split(":")) {
      const [, c, r] = cell.match(/^([A-Z]+)(\d+)$/)!;
      assert.ok(column(c) < GRID.columnCount && Number(r) <= GRID.rowCount, range);
    }
  }
});
