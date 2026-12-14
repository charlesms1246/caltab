// Adds and styles the worker's tabs in a sheet shared with it. Safe to run again: it only
// writes into cells that are empty, and replaces the formatting it added before.
import { styleRequests } from "../template/style.ts";
import { CONTENT, GRID, LAYOUT, TABS, VERSION } from "../template/template.ts";
import type { Cell, Sheets, Write } from "./google.ts";

const DETAILS = "sheets(properties,conditionalFormats,bandedRanges,protectedRanges,charts.chartId)";
const column = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const letters = (n: number): string => (n > 26 ? letters(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26));

/** Runs setup when tabs are missing or the layout is older; true when it did. */
export async function ensure(s: Sheets) {
  const titles: string[] = (await s.meta()).sheets.map((x: any) => x.properties.title);
  if (TABS.every((t) => titles.includes(t)) && Number((await s.get([LAYOUT.version]))[0][0]?.[0]) >= VERSION) return false;
  await setup(s);
  return true;
}

/** What each tab's A1 says when it is ours. */
const FIRST_CELL = new Map(CONTENT.filter(([range]) => /!A1(:|$)/.test(range)).map(([range, v]) => [range.split("!")[0], String(v[0][0])]));

/** Throws when a tab with one of our names holds something that is not ours. An empty one is adopted. */
export async function checkOurs(s: Sheets, existing: string[]) {
  const named = existing.filter((t) => TABS.includes(t));
  if (!named.length) return;
  // the headings, and the whole of each tab: anything typed anywhere in it counts
  const grids = await s.get(named.flatMap((t) => [`'${t}'!A1:B1`, `'${t}'`]), "FORMULA");
  named.forEach((tab, i) => {
    const [head, all] = [grids[2 * i], grids[2 * i + 1]];
    const first = String(head[0]?.[0] ?? "");
    const ours = tab === "Settings" ? first.startsWith("Wallet") : first === FIRST_CELL.get(tab);
    if (!ours && all.some((row) => row.some((v) => v !== ""))) {
      throw new Error(`the sheet already has its own tab called "${tab}": rename it and Caltab will set up`);
    }
  });
}

export async function setup(s: Sheets) {
  const found: any[] = (await s.meta()).sheets.map((x: any) => x.properties);
  const existing: string[] = found.map((p) => p.title);
  const missing = TABS.filter((t) => !existing.includes(t));
  await checkOurs(s, existing);
  const structure: unknown[] = [
    // every minute, or NOW() would not move once the worker stops and nothing would read as stale
    { updateSpreadsheetProperties: { properties: { timeZone: "Etc/GMT", autoRecalc: "MINUTE" }, fields: "timeZone,autoRecalc" } },
    // grows a worker tab that is too small; nothing is ever shrunk
    ...found
      .filter((p) => TABS.includes(p.title) && p.gridProperties && (p.gridProperties.rowCount < GRID.rowCount || p.gridProperties.columnCount < GRID.columnCount))
      .map((p) => ({
        updateSheetProperties: {
          properties: { sheetId: p.sheetId, gridProperties: { rowCount: Math.max(p.gridProperties.rowCount, GRID.rowCount), columnCount: Math.max(p.gridProperties.columnCount, GRID.columnCount) } },
          fields: "gridProperties(rowCount,columnCount)",
        },
      })),
    // an empty one already there, as in a copied template, is hidden like one we make
    ...found.filter((p) => p.title === "_caltab" && !p.hidden).map((p) => ({ updateSheetProperties: { properties: { sheetId: p.sheetId, hidden: true }, fields: "hidden" } })),
    ...missing.map((title) => ({ addSheet: { properties: { title, hidden: title === "_caltab", gridProperties: GRID } } })),
  ];
  await s.update(structure);

  // new tabs get everything; older ones only the cells still empty, so nothing typed is replaced
  const writes: Write[] = CONTENT.filter(([range]) => missing.includes(range.split("!")[0]));
  const older = CONTENT.filter(([range]) => !missing.includes(range.split("!")[0]));
  if (older.length) {
    const now = await s.get(older.map(([range]) => range), "FORMULA");
    older.forEach(([range, values], k) => {
      const [tab, start] = range.split("!");
      const [, c, r] = start.match(/^([A-Z]+)(\d+)/)!;
      values.forEach((row, i) => row.forEach((value: Cell, j) => {
        if (value !== "" && (now[k][i]?.[j] ?? "") === "") writes.push([`${tab}!${letters(column(c) + j)}${Number(r) + i}`, [[value]]]);
      }));
    });
  }
  await s.set(writes, "USER_ENTERED");

  await s.update(styleRequests((await s.meta(DETAILS)).sheets));
  await s.set([[LAYOUT.version, [[VERSION]]]]);
}
