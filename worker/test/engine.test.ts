import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { model, run, sensitivity as inMemory } from "../src/engine.ts";
import { compile } from "../src/formula.ts";
import type { ModelCell } from "../src/surface.ts";
import { fake } from "./fake.ts";

const book = JSON.parse(readFileSync(new URL("./fixtures/book.json", import.meta.url), "utf8"));
const markets = { SOL: { lotSize: 0.01 } };
const books = async () => book;
const value = (formula: string, names: Record<string, number> = {}) => compile(formula).run((n) => new Map(Object.entries(names)).get(n)!);

test("arithmetic as a spreadsheet does it", () => {
  for (const [f, want] of [["1+2*3", 7], ["(1+2)*3", 9], ["-2^2", 4], ["2^3^2", 64], ["10/4", 2.5], ["5%*200", 10], ["IF(a>1, 10, 20)", 10], ["=MAX(1, a, -3)+MIN(2,5)+ABS(-1)", 8], ["ROUND(1.2345, 2)", 1.23], ["SUM(a, a, a)", 15], ["[SOL price]*2", 120], ["a<>5", 0]] as const) {
    assert.equal(value(f, { a: 5, "sol price": 60 }), want, f);
  }
});

test("nothing in JavaScript can be reached, and bad input is refused", () => {
  const cells: ModelCell[] = [{ name: "t", role: "target", formula: "1" }];
  for (const name of ["__proto__", "constructor", "toString", "prototype", "process", "globalThis", "require", "eval", "hasOwnProperty", "valueOf"]) {
    assert.throws(() => model(cells).value(name), /no cell called/, name);
    assert.throws(() => model([{ name: "t", role: "target", formula: `${name}+1` }]).value("t"), /no cell called/, name);
    assert.throws(() => compile(`${name}(1)`), /no function/, name);
  }
  for (const bad of ["a.b", "a['x']", "1;2", "`x`", '"x"', "a=>1", "{}", "x=1;", "1+", "((1)", "IF(1,2)", "2**3", "a b"]) assert.throws(() => compile(bad), bad);
  assert.throws(() => compile("(".repeat(60) + "1" + ")".repeat(60)), /deeply/);
  assert.throws(() => compile("1+".repeat(300) + "1"), /characters/);
  assert.equal(value("-".repeat(400) + "1"), 1);
  // random characters: a number, or an ordinary error, never anything else
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const chars = "ab1 .+-*/^()[]<>=,%_'\"`;{}\\IF";
  for (let i = 0; i < 3000; i++) {
    const f = Array.from({ length: 1 + rnd(20) }, () => chars[rnd(chars.length)]).join("");
    try {
      const got = model([{ name: "a", role: "line", value: 2 }, { name: "t", role: "target", formula: f }]).value("t");
      assert.ok(Number.isFinite(got), f);
    } catch (e) {
      assert.ok(e instanceof Error && !(e instanceof TypeError), `${f}: ${e}`);
    }
  }
});

test("cycles, division by zero and a hedge line in the target are errors, never numbers", async () => {
  const driver: ModelCell = { name: "SOL price", role: "driver", value: 60, kind: "continuous", bump: 1, market: "SOL" };
  const status = async (...rest: ModelCell[]) => (await run([driver, ...rest], markets, books))[0];
  const target = (formula: string): ModelCell => ({ name: "treasury", role: "target", formula });
  for (const [cells, why] of [
    [[target("[SOL price] / (a - a)"), { name: "a", role: "line", value: 1 }], /division by zero/],
    [[target("b"), { name: "b", role: "line", formula: "treasury" }], /depends on itself/],
    [[target("[SOL price]*2 + h"), { name: "h", role: "hedge", value: 0 }], /circular/],
    [[target("[SOL price]*2 + b"), { name: "b", role: "line", formula: "h" }, { name: "h", role: "hedge", value: 0 }], /circular/],
    [[], /exactly one target/],
  ] as [ModelCell[], RegExp][]) {
    const got = await status(...cells);
    assert.match(got.status, why);
    assert.equal(got.units, null);
  }
});

test("the V2 case: 110,000 shares, $41,800", async () => {
  const [got] = await run(
    [
      { name: "tariff", role: "driver", value: 0.38, kind: "binary", market: "0.38" },
      { name: "EBITDA", role: "target", formula: "500000 - 110000 * tariff" },
    ],
    markets,
    books,
  );
  assert.deepEqual([got.units, Math.round(got.notional!), got.residual, got.status], [110_000, 41_800, 0, "ok"]);
});
