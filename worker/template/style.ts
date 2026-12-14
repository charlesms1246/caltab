// The look of the tabs: a colour per group of tabs and per market, and states shown as colour.
// Everything here is formatting; no cell value is written by these requests.
import { TEMPLATES } from "./gallery.ts";
import { readFileSync } from "node:fs";

export const HISTORY_MARKETS = ["SOL", "BTC", "ETH", "GOLD", "SPY", "EURUSD"];
export const HISTORY_ROWS = 120;
const FILLS: { bands: number[]; markets: Record<string, [number, number[]][]> } = JSON.parse(readFileSync(new URL("./fill-rates.json", import.meta.url), "utf8"));

const rgb = (hex: string) => ({ red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 });
const gray = (v: number) => ({ red: v, green: v, blue: v });
const INK = gray(0.07);
const WHITE = gray(1);

/** header colour and the pale tint of its banding, per group of tabs */
const GROUPS = {
  orders: ["#3730a3", "#eef2ff"],
  risk: ["#0f766e", "#ecfdf9"],
  model: ["#7e22ce", "#faf5ff"],
  watch: ["#b45309", "#fff7ed"],
  audit: ["#15803d", "#f0fdf4"],
  settings: ["#334155", "#f1f5f9"],
} as const;

/** pale background and strong text for a state */
const TONE = {
  amber: ["#fef3c7", "#92400e"],
  blue: ["#dbeafe", "#1e40af"],
  violet: ["#ede9fe", "#5b21b6"],
  green: ["#dcfce7", "#166534"],
  red: ["#fee2e2", "#b91c1c"],
  gray: ["#e5e7eb", "#4b5563"],
  teal: ["#ccfbf1", "#115e59"],
} as const;
const tone = (name: keyof typeof TONE, bold = true) => ({ backgroundColor: rgb(TONE[name][0]), textFormat: { foregroundColor: rgb(TONE[name][1]), bold } });
const words = (name: keyof typeof TONE) => ({ textFormat: { foregroundColor: rgb(TONE[name][1]), bold: true } });

const MARKET_COLOR: Record<string, string> = { SOL: "#9945ff", BTC: "#f7931a", ETH: "#3b6ee8", GOLD: "#c99a06", SPY: "#0d9488", EURUSD: "#16a34a" };
const SERIES = ["#6366f1", "#14b8a6", "#f59e0b", "#ec4899", "#22c55e"];

const lead = (ms: number) => (ms < 3_600_000 ? `${ms / 60_000}m` : `${ms / 3_600_000}h`);

/** The Dashboard's own cells, rewritten on every setup. */
export const DASHBOARD: [string, (string | number)[][]][] = [
  // heads the price history; the worker records one only where this is present
  ["_caltab!A399:G399", [["time", ...HISTORY_MARKETS]]],
  // what the charts plot: Sheets starts a value axis at zero, which flattens a price; its change does not
  ["_caltab!I399:N399", [[...HISTORY_MARKETS]]],
  // each from its first recorded mark: a market may have none in the oldest sample
  ["_caltab!I400:N400", [HISTORY_MARKETS.map((_, i) => {
    const marks = `${String.fromCharCode(66 + i)}400:${String.fromCharCode(66 + i)}519`;
    return `=ARRAYFORMULA(IF(${marks}="", "", (${marks}/XLOOKUP(TRUE, ${marks}<>"", ${marks})-1)*100))`;
  })]],
  ["Dashboard!A1:D1", [["market", "mark", "funding %", "last two hours"]]],
  [
    "Dashboard!A2:D7",
    HISTORY_MARKETS.map((m, i) => {
      const column = String.fromCharCode(66 + i);
      const at = (c: string) => `=IFERROR(XLOOKUP("${m}", _caltab!$A$5:$A$304, _caltab!$${c}$5:$${c}$304), "")`;
      return [m, at("B"), at("E"), `=IFERROR(SPARKLINE(_caltab!${column}400:${column}519, {"color", "${MARKET_COLOR[m]}"; "linewidth", 2}), "")`];
    }),
  ],
  ["Dashboard!A9", [["Past fill rate % for a SOL limit this far from the mark, by how far ahead"]]],
  [
    "Dashboard!A10",
    [
      ["ahead", ...FILLS.bands.map((b) => `${b}% band`)],
      ...(FILLS.markets.SOL ?? []).map(([ms, rates]) => [lead(ms), ...rates]),
    ],
  ],
];

const FONT = "Inter";

const NOTES: Record<string, string> = {
  Settings: "Your wallet's public address, and what the sheet shows. Never type a private key or seed phrase anywhere.",
  Drivers: "Name a driver cell and a target cell of your model, then tick 'run sensitivities' in Settings.",
  Orders: "One order per row. Every order is signed in your own wallet from its link.",
  Intents: "Write an order in words, read what was understood, tick 'create'.",
  Recurring: "Each line adds one dated order per day or week.",
  Watches: "Tells you when a level is crossed. It never trades.",
  Alerts: "Watches that have fired, newest first.",
  Audit: "Filled orders re-read from the chain through the relay.",
  Risk: "Funding, shocks and liquidation distance. Shock sizes in row 6 are yours to change.",
  Dashboard: "Charts of what the worker writes.",
  Policy: "Your relay's limits on order value, and what today's orders take of them. Reduce-only orders are outside them.",
  ModelCells: "Name cells, write formulas with those names, mark drivers and one target. Say \"hedge <driver>\" anywhere.",
};

type Format = "usd" | "pct" | "rate" | "units" | "time" | "clock" | "int";
const PATTERN: Record<Format, { type: string; pattern: string }> = {
  usd: { type: "NUMBER", pattern: "#,##0.00" },
  pct: { type: "NUMBER", pattern: "0.00" },
  // hourly funding is around a thousandth of a percent
  rate: { type: "NUMBER", pattern: "0.00000" },
  units: { type: "NUMBER", pattern: "#,##0.####" },
  time: { type: "DATE_TIME", pattern: "yyyy-mm-dd hh:mm" },
  clock: { type: "TIME", pattern: "hh:mm" },
  int: { type: "NUMBER", pattern: "0" },
};

type Tab = {
  group: keyof typeof GROUPS;
  /** zero-based header rows */
  header: number[];
  frozen?: [rows: number, cols: number];
  widths: number[];
  /** columns by letter, from row `from` (zero-based) */
  formats?: [cols: string, format: Format, from?: number][];
  lists?: [col: string, values: string[]][];
  checks?: [col: string, rows: number][];
  /** columns the worker writes: editing them only warns */
  written?: string[];
};

const SIDE = ["buy", "sell"];
const MODE = ["sign", "presigned"];
const ORDER_MODE = [...MODE, "tap (quick button)"];
const TABS: Record<string, Tab> = {
  Settings: { group: "settings", header: [], widths: [330, 420, 260] },
  Drivers: { group: "model",
    header: [0], frozen: [1, 1], widths: [110, 110, 120, 70, 110, 130, 140, 80, 80, 90, 110, 100, 90, 100, 220, 90],
    formats: [["H", "usd"], ["I", "units"], ["K", "units"], ["L:N", "usd"]], lists: [["C", ["binary", "continuous"]]], checks: [["P", 50]], written: ["H:O"],
  },
  Orders: { group: "orders",
    header: [0], frozen: [1, 2], widths: [100, 70, 60, 80, 80, 130, 130, 90, 70, 70, 110, 240, 220, 80, 70, 50, 220, 130, 90, 120, 90],
    formats: [["D", "units"], ["E", "usd"], ["F:G", "time"], ["J", "units"], ["N", "usd"], ["O", "units"], ["P", "usd"], ["R", "time"], ["S", "pct"]],
    lists: [["C", SIDE], ["H", ORDER_MODE], ["U", ["yes"]]], checks: [["I", 100]], written: ["A", "K:T"],
  },
  Intents: { group: "orders", header: [0], frozen: [1, 0], widths: [420, 520, 130, 70, 110], checks: [["D", 50]], written: ["B:C", "E"] },
  Recurring: { group: "orders",
    header: [0], frozen: [1, 1], widths: [100, 70, 90, 90, 80, 70, 80, 90, 90, 90, 70, 50, 130, 100, 280],
    formats: [["F", "clock"], ["G:H", "int"], ["I", "pct"], ["M", "time"]],
    lists: [["C", ["reduce", "buy", "sell", "target"]], ["E", ["daily", "mon", "tue", "wed", "thu", "fri", "sat", "sun"]], ["J", MODE]], checks: [["L", 50]], written: ["A", "M:O"],
  },
  Watches: { group: "watch",
    header: [0], frozen: [1, 0], widths: [100, 110, 130, 100, 120, 80, 60, 160, 60, 60, 130, 90, 200], formats: [["K", "time"]],
    lists: [["C", ["price_above", "price_below", "time"]]], checks: [["G", 50]], written: ["A", "I:M"],
  },
  Alerts: { group: "watch", header: [0], frozen: [1, 0], widths: [130, 100, 420, 130, 220], formats: [["A", "time"]], written: ["A:E"] },
  Audit: { group: "audit", header: [1], frozen: [2, 1], widths: [110, 160, 70, 60, 80, 80, 360, 180], formats: [["E", "units", 2], ["F", "usd", 2]], written: ["A:H"] },
  Risk: { group: "risk",
    header: [5, 108], frozen: [0, 1], widths: [220, 120, 80, 80, 80, 80, 80, 90, 80, 90, 90, 80, 80, 80, 80, 80, 80, 80, 80, 80, 80],
    formats: [["D", "units", 6], ["E:I", "usd", 6], ["J", "pct", 6], ["K", "rate", 6], ["L:P", "usd", 6], ["Q:U", "pct", 6], ["B", "usd", 1]],
  },
  ModelCells: { group: "model",
    header: [0], frozen: [1, 1], widths: [140, 90, 100, 260, 110, 100, 70, 100, 100, 100, 90, 100, 240], formats: [["H", "units"], ["I", "units"], ["J:L", "usd"]],
    lists: [["B", ["driver", "line", "target", "hedge"]], ["F", ["binary", "continuous"]]], written: ["H:M"],
  },
  Policy: { group: "risk", header: [0], frozen: [1, 1], widths: [130, 130, 130, 130, 130, 20, 420], formats: [["B:E", "usd", 1]], written: ["A:E"] },
  Dashboard: { group: "risk", header: [0, 9], widths: [90, 90, 90, 160, 80, 80], formats: [["B", "usd", 1], ["C", "rate", 1]], written: ["A:F"] },
};

const column = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** Requests that style the Caltab tabs, replacing what an earlier setup put there. */
export function styleRequests(found: any[]): unknown[] {
  const out: unknown[] = [];
  const ids = new Map<string, number>(found.map((x) => [x.properties.title, x.properties.sheetId]));
  const grid = (tab: string, row: number, rows: number, col: number, cols = 1) => ({
    sheetId: ids.get(tab), startRowIndex: row, endRowIndex: row + rows, startColumnIndex: col, endColumnIndex: col + cols,
  });
  const span = (tab: string, cols: string, row: number, rows: number) => {
    const [a, b = a] = cols.split(":");
    return grid(tab, row, rows, column(a), column(b) - column(a) + 1);
  };
  const cell = (range: object, format: object, fields: string) => out.push({ repeatCell: { range, cell: { userEnteredFormat: format }, fields } });

  // what an earlier setup added to these tabs goes first, so nothing piles up
  for (const sheet of found) {
    if (!TABS[sheet.properties.title] && sheet.properties.title !== "_caltab") continue;
    for (let i = (sheet.conditionalFormats?.length ?? 0) - 1; i >= 0; i--) out.push({ deleteConditionalFormatRule: { sheetId: sheet.properties.sheetId, index: i } });
    for (const b of sheet.bandedRanges ?? []) out.push({ deleteBanding: { bandedRangeId: b.bandedRangeId } });
    for (const p of sheet.protectedRanges ?? []) if (p.description === "Caltab") out.push({ deleteProtectedRange: { protectedRangeId: p.protectedRangeId } });
    for (const c of sheet.charts ?? []) if (sheet.properties.title === "Dashboard") out.push({ deleteEmbeddedObject: { objectId: c.chartId } });
  }

  for (const [title, tab] of Object.entries(TABS)) {
    const sheetId = ids.get(title);
    if (sheetId === undefined) continue;
    const [frozenRowCount, frozenColumnCount] = tab.frozen ?? [0, 0];
    out.push({
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount, frozenColumnCount }, tabColorStyle: { rgbColor: rgb(GROUPS[tab.group][0]) } },
        fields: "gridProperties(frozenRowCount,frozenColumnCount),tabColorStyle",
      },
    });
    tab.widths.forEach((pixelSize, i) =>
      out.push({ updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 }, properties: { pixelSize }, fields: "pixelSize" } }),
    );
    for (const row of tab.header) {
      cell(grid(title, row, 1, 0, tab.widths.length), { backgroundColor: rgb(GROUPS[tab.group][0]), textFormat: { foregroundColor: WHITE, bold: true, fontSize: 11 }, verticalAlignment: "MIDDLE", wrapStrategy: "WRAP" }, "userEnteredFormat(backgroundColor,textFormat,verticalAlignment,wrapStrategy)");
    }
    for (const [cols, format, from = 1] of tab.formats ?? []) {
      cell(span(title, cols, from, title === "Risk" && from === 1 ? 1 : 200), { numberFormat: PATTERN[format], horizontalAlignment: "RIGHT" }, "userEnteredFormat(numberFormat,horizontalAlignment)");
    }
    for (const [col, values] of tab.lists ?? []) {
      out.push({ setDataValidation: { range: span(title, col, 1, 100), rule: { condition: { type: "ONE_OF_LIST", values: values.map((v) => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } });
    }
    for (const [col, rows] of tab.checks ?? []) out.push({ setDataValidation: { range: span(title, col, 1, rows), rule: { condition: { type: "BOOLEAN" } } } });
    for (const cols of tab.written ?? []) {
      out.push({ addProtectedRange: { protectedRange: { range: span(title, cols, 1, 200), description: "Caltab", warningOnly: true } } });
    }
    if (tab.header.length === 1 && title !== "Risk") {
      out.push({ addBanding: { bandedRange: { range: grid(title, tab.header[0], 101, 0, tab.widths.length), rowProperties: { headerColor: rgb(GROUPS[tab.group][0]), firstBandColor: WHITE, secondBandColor: rgb(GROUPS[tab.group][1]) } } } });
    }
    out.push({ updateCells: { range: grid(title, 0, 1, 0), rows: [{ values: [{ note: NOTES[title] }] }], fields: "note" } });
  }

  const settings = ids.get("Settings");
  if (settings !== undefined) {
    cell(grid("Settings", 0, 8, 0), { backgroundColor: rgb(GROUPS.settings[0]), textFormat: { foregroundColor: WHITE, bold: true } }, "userEnteredFormat(backgroundColor,textFormat)");
    // the cells the owner types into
    cell(grid("Settings", 0, 8, 1), { backgroundColor: rgb("#fefce8"), textFormat: { bold: true } }, "userEnteredFormat(backgroundColor,textFormat)");
    out.push({ setDataValidation: { range: grid("Settings", 1, 1, 1), rule: { condition: { type: "BOOLEAN" } } } });
    // not a checkbox: an empty one would look unticked while the dashboard says yes
    out.push({ setDataValidation: { range: grid("Settings", 4, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: [{ userEnteredValue: "yes" }, { userEnteredValue: "no" }] }, strict: false, showCustomUi: true } } });
    out.push({ setDataValidation: { range: grid("Settings", 6, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: [{ userEnteredValue: "yes" }, { userEnteredValue: "no" }] }, strict: false, showCustomUi: true } } });
    out.push({ setDataValidation: { range: grid("Settings", 2, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: [{ userEnteredValue: "testnet" }, { userEnteredValue: "mainnet" }] }, strict: true, showCustomUi: true } } });
    out.push({ setDataValidation: { range: grid("Settings", 5, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: Object.keys(TEMPLATES).map((v) => ({ userEnteredValue: v })) }, strict: false, showCustomUi: true } } });
  }
  if (ids.has("Audit")) out.push({ setDataValidation: { range: grid("Audit", 0, 1, 1), rule: { condition: { type: "BOOLEAN" } } } });

  const rule = (tab: string, range: object, formula: string, format: object) => {
    if (ids.has(tab)) out.push({ addConditionalFormatRule: { index: 0, rule: { ranges: [range], booleanRule: { condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: formula }] }, format } } } });
  };
  const gradient = (tab: string, range: object, low: string, mid: string, high: string, midpoint: object) => {
    if (!ids.has(tab)) return;
    const point = (hex: string, at: object) => ({ colorStyle: { rgbColor: rgb(hex) }, ...at });
    out.push({ addConditionalFormatRule: { index: 0, rule: { ranges: [range], gradientRule: { minpoint: point(low, { type: "MIN" }), midpoint: point(mid, midpoint), maxpoint: point(high, { type: "MAX" }) } } } });
  };
  /** each value of one column in its own colour; `first` is the column's first cell */
  const states = (tab: string, range: object, first: string, of: [string, keyof typeof TONE][]) => {
    for (const [value, name] of of) rule(tab, range, `=${first}="${value}"`, tone(name));
  };
  /** green above zero, red below */
  const signed = (tab: string, range: object, first: string) => {
    rule(tab, range, `=AND(ISNUMBER(${first}), ${first}<0)`, words("red"));
    rule(tab, range, `=AND(ISNUMBER(${first}), ${first}>0)`, words("green"));
  };

  // row first, then the status cell on top of it
  rule("Orders", grid("Orders", 1, 100, 0, 20), '=$K2="refused"', { backgroundColor: rgb(TONE.red[0]) });
  states("Orders", grid("Orders", 1, 100, 10), "$K2", [["pending", "amber"], ["signed", "blue"], ["sent", "violet"], ["filled", "green"], ["missed", "red"], ["cancelled", "gray"], ["refused", "red"]]);
  rule("Orders", grid("Orders", 1, 100, 10), '=LEFT($K2,3)="ran"', tone("teal"));
  states("Orders", grid("Orders", 1, 100, 2), "$C2", [["buy", "green"], ["sell", "red"]]);
  gradient("Orders", grid("Orders", 1, 100, 18), "#fecaca", "#fef9c3", "#bbf7d0", { type: "NUMBER", value: "75" });

  rule("Intents", grid("Intents", 1, 50, 1), '=LEFT($B2,11)="[NEEDS FIX]"', tone("red", false));
  rule("Intents", grid("Intents", 1, 50, 1), '=AND($B2<>"", LEFT($B2,11)<>"[NEEDS FIX]")', { backgroundColor: rgb(TONE.green[0]) });
  states("Intents", grid("Intents", 1, 50, 2), "$C2", [["pending", "amber"], ["filled", "green"], ["missed", "red"]]);

  states("Audit", grid("Audit", 2, 998, 1), "$B3", [["verified", "green"]]);
  rule("Audit", grid("Audit", 2, 998, 0, 8), '=LEFT($B3,8)="MISMATCH"', tone("red"));

  states("Drivers", grid("Drivers", 1, 50, 14), "$O2", [["ok", "green"]]);
  rule("Drivers", grid("Drivers", 1, 50, 14), '=AND($O2<>"", $O2<>"ok")', tone("amber"));
  signed("Drivers", grid("Drivers", 1, 50, 10), "K2");

  states("ModelCells", grid("ModelCells", 1, 200, 1), "$B2", [["driver", "violet"], ["target", "green"], ["line", "gray"], ["hedge", "amber"]]);
  states("ModelCells", grid("ModelCells", 1, 200, 12), "$M2", [["ok", "green"]]);
  signed("ModelCells", grid("ModelCells", 1, 200, 8), "I2");

  rule("Watches", grid("Watches", 1, 50, 10), "=ISNUMBER($K2)", tone("amber"));
  rule("Alerts", grid("Alerts", 1, 200, 2), '=$C2<>""', tone("amber", false));

  // profit and loss: positions and funding by sign, the price shocks as a heat map around zero
  signed("Risk", span("Risk", "G", 6, 100), "G7");
  signed("Risk", span("Risk", "K", 6, 100), "K7");
  signed("Risk", span("Risk", "D", 6, 100), "D7");
  gradient("Risk", span("Risk", "L:P", 6, 100), "#f87171", "#ffffff", "#4ade80", { type: "NUMBER", value: "0" });
  gradient("Risk", span("Risk", "L:U", 109, 50), "#f87171", "#ffffff", "#4ade80", { type: "NUMBER", value: "0" });
  signed("Dashboard", grid("Dashboard", 1, 6, 2), "C2");
  gradient("Dashboard", grid("Dashboard", 10, 7, 1, 5), "#f87171", "#fde047", "#4ade80", { type: "PERCENTILE", value: "50" });
  // under 10% from liquidation
  rule("Risk", span("Risk", "J", 6, 100), "=AND(ISNUMBER(J7), ABS(J7)<10)", tone("red"));
  // added last, so it wins: stale numbers never look live
  rule("Risk", grid("Risk", 0, 320, 0, 21), "=NOW()-$B$1>10/1440", { backgroundColor: gray(0.85), textFormat: { foregroundColor: gray(0.5), strikethrough: true } });

  for (const [i, m] of HISTORY_MARKETS.entries()) {
    if (ids.has("Dashboard")) cell(grid("Dashboard", 1 + i, 1, 0), { backgroundColor: rgb(MARKET_COLOR[m]), textFormat: { foregroundColor: WHITE, bold: true } }, "userEnteredFormat(backgroundColor,textFormat)");
  }
  if (ids.has("ModelCells")) cell(grid("ModelCells", 1, 200, 7, 6), { backgroundColor: rgb("#faf5ff") }, "userEnteredFormat.backgroundColor");
  if (ids.has("_caltab")) cell(grid("_caltab", 399, HISTORY_ROWS, 0), { numberFormat: { type: "TIME", pattern: "HH:mm" } }, "userEnteredFormat.numberFormat");
  // last, because the formats above replace a cell's whole text format
  for (const title of [...Object.keys(TABS), "_caltab"]) {
    if (ids.has(title)) cell({ sheetId: ids.get(title) }, { textFormat: { fontFamily: FONT } }, "userEnteredFormat.textFormat.fontFamily");
  }
  out.push(...charts(ids));
  return out;
}

function charts(ids: Map<string, number>) {
  const dashboard = ids.get("Dashboard");
  const data = ids.get("_caltab");
  if (dashboard === undefined || data === undefined) return [];
  const source = (sheetId: number | undefined, row: number, rows: number, col: number) => ({
    sourceRange: { sources: [{ sheetId, startRowIndex: row, endRowIndex: row + rows, startColumnIndex: col, endColumnIndex: col + 1 }] },
  });
  const chart = (title: string, chartType: string, domain: object, series: object[], at: number, colors: string[], legend = "NO_LEGEND", headerCount = 0) => {
    // two to a row, to the right of the tables
    const anchorCell = { sheetId: dashboard, rowIndex: Math.floor(at / 2) * 14, columnIndex: 7 + (at % 2) * 5 };
    return {
      addChart: {
        chart: {
          spec: {
            title,
            fontName: FONT,
            hiddenDimensionStrategy: "SHOW_ALL",
            basicChart: {
              chartType, legendPosition: legend, headerCount,
              domains: [{ domain }],
              series: series.map((s, i) => ({ series: s, targetAxis: "LEFT_AXIS", colorStyle: { rgbColor: rgb(colors[i % colors.length]) } })),
              axis: [{ position: "LEFT_AXIS", viewWindowOptions: { viewWindowMode: "PRETTY" } }],
            },
          },
          position: { overlayPosition: { anchorCell, widthPixels: 460, heightPixels: 270 } },
        },
      },
    };
  };
  const rates = FILLS.markets.SOL?.length ?? 0;
  return [
    ...HISTORY_MARKETS.map((m, i) => chart(`${m} mark, % change over two hours (UTC)`, "LINE", source(data, 399, HISTORY_ROWS, 0), [source(data, 399, HISTORY_ROWS, 8 + i)], i, [MARKET_COLOR[m]])),
    chart("Funding % per interval", "COLUMN", source(dashboard, 1, 6, 0), [source(dashboard, 1, 6, 2)], 6, ["#0f766e"]),
    chart("Unrealised P&L by position, USD", "COLUMN", source(data, 4, 100, 11), [source(data, 4, 100, 15)], 7, ["#6366f1"]),
    chart("Hedge swing per driver, USD", "COLUMN", source(ids.get("Drivers"), 1, 50, 0), [source(ids.get("Drivers"), 1, 50, 7)], 8, ["#9333ea"]),
    chart("SOL: past fill rate % by lead time and band", "COLUMN", source(dashboard, 9, rates + 1, 0), FILLS.bands.map((_, i) => source(dashboard, 9, rates + 1, 1 + i)), 9, SERIES, "BOTTOM_LEGEND", 1),
  ];
}
