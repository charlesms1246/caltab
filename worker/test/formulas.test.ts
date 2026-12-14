// Runs every template formula over a sheet the worker filled, in a local spreadsheet engine.
// The engine has no LET or XMATCH, so both are rewritten first; Google Sheets stays the final check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HyperFormula } from "hyperformula";
import { account, markets } from "../../relay/src/state.ts";
import { tick } from "../src/sync.ts";
import { CONTENT, NAMED_FUNCTIONS, TABS } from "../template/template.ts";
import { fake } from "./fake.ts";
import { readFileSync } from "node:fs";

process.env.TZ = "UTC";
const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const fx = read("../../relay/test/fixtures/phoenix.json");
const book = read("./fixtures/book.json");
const wallet = fx.traderState.authority;

/** Top-level arguments of the call whose "(" is at `open`, and the index of its ")". */
function call(f: string, open: number) {
  const args: string[] = [];
  let depth = 0;
  let quoted = false;
  for (let i = open + 1, from = i; ; i++) {
    const c = f[i];
    assert.ok(c !== undefined, `unbalanced: ${f}`);
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === "(" || c === "{") depth++;
    else if ((c === ")" || c === "}") && depth) depth--;
    else if (!depth && (c === "," || c === ")")) {
      args.push(f.slice(from, i).trim());
      from = i + 1;
      if (c === ")") return { args, end: i };
    }
  }
}

/** The columns of a multi-column range or array literal, or null for a single column. */
function columns(source: string) {
  if (source.startsWith("{")) return call("(" + source.slice(1, -1) + ")", 0).args;
  const m = source.match(/^(\w+)!\$([A-Z]+)\$(\d+):\$([A-Z]+)\$(\d+)$/);
  if (!m || m[2] === m[4]) return null;
  const [, tab, first, top, last, bottom] = m;
  const num = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  const letters = (n: number): string => (n > 26 ? letters(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26));
  return Array.from({ length: num(last) - num(first) + 1 }, (_, i) => {
    const c = letters(num(first) + i);
    return [tab, "!$", c, "$", top, ":$", c, "$", bottom].join("");
  });
}

/** The engine cannot look up a column of keys at once, so those cells are checked on their first row. */
const firstRow = (f: string) => (f.includes("XLOOKUP(") ? f.replace(/\b([A-C])(7|110):\1\d+/g, "$1$2") : f);

function rewrite(f: string): string {
  const at = f.search(/\b(LET|XMATCH|FILTER)\(/);
  // the engine wants TRUE() where Sheets takes TRUE
  if (at < 0) return f.replace(/\bTRUE\b(?!\()/g, "TRUE()");
  const open = f.indexOf("(", at);
  const { args, end } = call(f, open);
  let body: string;
  if (f.startsWith("XMATCH", at)) body = `MATCH(${args[0]}, ${args[1]}, 0)`;
  else if (f.startsWith("FILTER", at)) {
    // the engine filters one column at a time; "Filter" is not matched again
    const [source, ...conditions] = args;
    const one = (c: string) => `Filter(${[c, ...conditions].join(", ")})`;
    const split = columns(source);
    body = split ? `HSTACK(${split.map(one).join(", ")})` : one(source);
  } else {
    body = args.at(-1)!;
    for (let i = args.length - 3; i >= 0; i -= 2) body = body.replace(new RegExp(`(?<![\\w"$])${args[i]}(?![\\w("])`, "g"), `(${args[i + 1]})`);
  }
  return rewrite(f.slice(0, at) + body + f.slice(end + 1));
}

async function workbook(from: "testnet" | "mainnet") {
  const m = fake({}, { "Model!B2": (v) => 5000 * v("Model!B1") });
  await m.sheets.set(CONTENT);
  for (const [k, v] of Object.entries({
    "Model!B1": 58.84, "Settings!B1": wallet, "Settings!B2": true, "Settings!B3": from, "Drivers!A2": "sol", "Drivers!B2": "Model!B1",
    "Drivers!C2": "continuous", "Drivers!D2": 1, "Drivers!E2": "Model!B2", "Drivers!F2": "SOL", "Drivers!G2": "none", "Odds!A2": "POLY-1",
  }))
    m.cells.set(k, v);
  const now = Date.now();
  await tick(m.sheets, async (path) =>
    path === "/v1/rows" ? { rows: [] }
    : path.startsWith("/v1/pm/") ? { status: "live", yes: 0.38, no: 0.63, question: "Q?", time: now }
    : path.startsWith("/v1/book/") ? book
    : path.startsWith("/v1/holdings") ? { rows: [{ symbol: "SOL", mint: "So11111111111111111111111111111111111111112", amount: 2, priced: true, price: 120, value: 240, weekPct: -1.5, source: "CoinGecko" }] }
    : { asOf: now, markets: markets(fx.markets, fx.stats, null, now), account: account(fx.traderState, fx.markets, fx.stats) },
  );

  const grids: Record<string, any[][]> = Object.fromEntries([...TABS, "Model", "Calls"].map((t) => [t, []]));
  for (const [key, value] of m.cells) {
    const [, tab, c, r] = key.match(/^(.+)!([A-Z]+)(\d+)$/)!;
    const col = [...c].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    (grids[tab][+r - 1] ??= [])[col] = typeof value === "string" && value.startsWith("=") ? rewrite(firstRow(value)) : value;
  }
  const filled = (g: any[][]) => Array.from(g, (row) => Array.from(row ?? [], (v) => (v === "" || v === undefined ? null : v)));
  const build = (calls: string[]) => {
    grids.Calls = calls.map((c) => [c]);
    const hf = HyperFormula.buildFromSheets(Object.fromEntries(Object.entries(grids).map(([k, g]) => [k, filled(g)])), { licenseKey: "gpl-v3" });
    return (tab: string, row: number, col: number) => hf.getCellValue({ sheet: hf.getSheetId(tab)!, row, col }) as any;
  };
  return { grids, build };
}

const named = (name: string, ...values: string[]) => {
  const f = NAMED_FUNCTIONS.find((x) => x.name === name)!;
  // arguments are whole words outside string literals
  const body = f.formula
    .split('"')
    .map((part, n) => (n % 2 ? part : f.args.reduce((text, arg, i) => text.replace(new RegExp(`(?<![\\w$!])${arg}(?![\\w!$])`, "g"), `"${values[i]}"`), part)))
    .join('"');
  return rewrite(body);
};

test("no template formula errors, and the Named functions return the worker's data", async () => {
  const { grids, build } = await workbook("mainnet");
  const position = account(fx.traderState, fx.markets, fx.stats).positions[0] as any;
  const calls = [
    named("PRICE", "SOL"), named("HOLDINGS", wallet), named("PRICE", "NOPE"),
  ];
  // one call per row, spaced so spills do not collide
  const at = build(calls.flatMap((c) => [c, ...Array(110).fill("")]));
  const result = (i: number, col = 0, row = 0) => at("Calls", i * 111 + row, col);

  for (const [tab, grid] of Object.entries(grids)) {
    if (tab === "Calls") continue;
    grid.forEach((cells, r) => cells?.forEach((v, c) => {
      if (typeof v === "string" && v.startsWith("=")) assert.ok(at(tab, r, c)?.type === undefined, `${tab} r${r + 1} c${c + 1}: ${at(tab, r, c)?.value} ${v}`);
    }));
  }

  const mark = fx.stats.find((s: any) => s.symbol === "SOL").mark_price;
  assert.equal(result(0), mark);
  assert.equal(result(1), "wallet");
  assert.deepEqual([0, 1, 2, 4].map((c) => result(1, c, 1)), [wallet, "SOL", 2, 240]);
  assert.equal(result(2), "#N/A: unknown coin NOPE");

  // risk tab: first position, its funding and shocks, then the driver block
  assert.equal(at("Risk", 6, 0), wallet);
  assert.equal(at("Risk", 6, 2), position.market);
  assert.ok(Math.abs(at("Risk", 6, 11) - position.size * position.mark * -0.1) < 1e-6);
  assert.equal(at("Risk", 109, 0), "sol");
  assert.ok(Math.abs(at("Risk", 109, 11) - 5000 * mark * -0.1) < 1e-6);
  assert.ok(Math.abs(at("Risk", 109, 16)) < 1e-6);
});

test("on testnet the margin line says so", async () => {
  const { build } = await workbook("testnet");
  assert.equal(build([])("Risk", 1, 1), "n/a on testnet");
});
