// The look of the tabs: a colour per group of tabs and per market, and states shown as colour.
// Everything here is formatting; no cell value is written by these requests.


const rgb = (hex: string) => ({ red: parseInt(hex.slice(1, 3), 16) / 255, green: parseInt(hex.slice(3, 5), 16) / 255, blue: parseInt(hex.slice(5, 7), 16) / 255 });
const gray = (v: number) => ({ red: v, green: v, blue: v });
const INK = gray(0.07);
const WHITE = gray(1);

/** header colour and the pale tint of its banding, per group of tabs */
const GROUPS = {
  orders: ["#3730a3", "#eef2ff"],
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

const FONT = "Inter";

const NOTES: Record<string, string> = {
  Settings: "Your wallet's public address, and what the sheet shows. Never type a private key or seed phrase anywhere.",
  Orders: "One order per row. Every order is signed in your own wallet from its link.",
  Intents: "Write an order in words, read what was understood, tick 'create'.",
  Recurring: "Each line adds one dated order per day or week.",
  Watches: "Tells you when a level is crossed. It never trades.",
  Alerts: "Watches that have fired, newest first.",
  Audit: "Filled orders re-read from the chain through the relay.",
};

type Format = "usd" | "price" | "pct" | "rate" | "units" | "time" | "clock" | "int";
const PATTERN: Record<Format, { type: string; pattern: string }> = {
  usd: { type: "NUMBER", pattern: "#,##0.00" },
  // a coin can cost 0.0000002 SOL: two decimals at least, then as many as the number needs
  price: { type: "NUMBER", pattern: "#,##0.00########" },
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
  Orders: { group: "orders",
    header: [0], frozen: [1, 2], widths: [100, 70, 60, 80, 80, 130, 130, 90, 70, 70, 110, 240, 220, 80, 70, 50, 220, 130, 90, 120, 90],
    formats: [["D", "units"], ["E", "price"], ["F:G", "time"], ["J", "units"], ["N", "price"], ["O", "units"], ["P", "price"], ["R", "time"], ["S", "pct"]],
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
  Audit: { group: "audit", header: [1], frozen: [2, 1], widths: [110, 160, 70, 60, 80, 80, 360, 180], formats: [["E", "units", 2], ["F", "price", 2]], written: ["A:H"] },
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
      cell(span(title, cols, from, 200), { numberFormat: PATTERN[format], horizontalAlignment: "RIGHT" }, "userEnteredFormat(numberFormat,horizontalAlignment)");
    }
    for (const [col, values] of tab.lists ?? []) {
      out.push({ setDataValidation: { range: span(title, col, 1, 100), rule: { condition: { type: "ONE_OF_LIST", values: values.map((v) => ({ userEnteredValue: v })) }, showCustomUi: true, strict: false } } });
    }
    for (const [col, rows] of tab.checks ?? []) out.push({ setDataValidation: { range: span(title, col, 1, rows), rule: { condition: { type: "BOOLEAN" } } } });
    for (const cols of tab.written ?? []) {
      out.push({ addProtectedRange: { protectedRange: { range: span(title, cols, 1, 200), description: "Caltab", warningOnly: true } } });
    }
    if (tab.header.length === 1) {
      out.push({ addBanding: { bandedRange: { range: grid(title, tab.header[0], 101, 0, tab.widths.length), rowProperties: { headerColor: rgb(GROUPS[tab.group][0]), firstBandColor: WHITE, secondBandColor: rgb(GROUPS[tab.group][1]) } } } });
    }
    out.push({ updateCells: { range: grid(title, 0, 1, 0), rows: [{ values: [{ note: NOTES[title] }] }], fields: "note" } });
  }

  const settings = ids.get("Settings");
  if (settings !== undefined) {
    cell(grid("Settings", 0, 8, 0), { backgroundColor: rgb(GROUPS.settings[0]), textFormat: { foregroundColor: WHITE, bold: true } }, "userEnteredFormat(backgroundColor,textFormat)");
    // the cells the owner types into
    cell(grid("Settings", 0, 8, 1), { backgroundColor: rgb("#fefce8"), textFormat: { bold: true } }, "userEnteredFormat(backgroundColor,textFormat)");
    out.push({ setDataValidation: { range: grid("Settings", 6, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: [{ userEnteredValue: "yes" }, { userEnteredValue: "no" }] }, strict: false, showCustomUi: true } } });
    out.push({ setDataValidation: { range: grid("Settings", 2, 1, 1), rule: { condition: { type: "ONE_OF_LIST", values: [{ userEnteredValue: "devnet" }, { userEnteredValue: "mainnet" }] }, strict: false, showCustomUi: true } } });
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

  rule("Watches", grid("Watches", 1, 50, 10), "=ISNUMBER($K2)", tone("amber"));
  rule("Alerts", grid("Alerts", 1, 200, 2), '=$C2<>""', tone("amber", false));

  // last, because the formats above replace a cell's whole text format
  for (const title of [...Object.keys(TABS), "_caltab"]) {
    if (ids.has(title)) cell({ sheetId: ids.get(title) }, { textFormat: { fontFamily: FONT } }, "userEnteredFormat.textFormat.fontFamily");
  }
  return out;
}
