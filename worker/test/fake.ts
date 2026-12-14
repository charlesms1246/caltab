import type { Cell, Sheets } from "../src/google.ts";

const col = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const name = (n: number): string => (n > 26 ? name(Math.floor((n - 1) / 26)) : "") + String.fromCharCode(65 + ((n - 1) % 26));
const range = (r: string) => {
  const [tab, a, b] = r.replaceAll("'", "").split(/[!:]/);
  const [, c1, r1] = a.match(/([A-Z]+)(\d+)/)!;
  const [, c2, r2] = (b ?? a).match(/([A-Z]+)(\d+)/)!;
  return { tab, c1: col(c1), r1: +r1, c2: col(c2), r2: +r2 };
};

// A tiny spreadsheet: constants, plus formulas given as functions of other cells.
export function fake(constants: Record<string, Cell>, formulas: Record<string, (v: (c: string) => number) => number> = {}) {
  const cells = new Map<string, Cell>(Object.entries(constants));
  const value = (key: string): Cell => (formulas[key] && !cells.has(key) ? formulas[key]((c) => Number(value(c))) : (cells.get(key) ?? ""));
  const sheets: Sheets = {
    async get(ranges, render) {
      return ranges.map((r) => {
        if (!r.includes("!")) {
          const tab = r.replaceAll("'", "");
          return [[...cells, ...Object.keys(formulas).map((k) => [k, "=f"])].filter(([k]) => String(k).startsWith(`${tab}!`)).map((e) => e[1] as Cell)];
        }
        const { tab, c1, r1, c2, r2 } = range(r);
        return Array.from({ length: r2 - r1 + 1 }, (_, i) =>
          Array.from({ length: c2 - c1 + 1 }, (_, j) => {
            const key = `${tab}!${name(c1 + j)}${r1 + i}`;
            return render === "FORMULA" && formulas[key] && !cells.has(key) ? "=f" : value(key);
          }),
        );
      });
    },
    async set(data) {
      for (const [r, values] of data) {
        const { tab, c1, r1 } = range(r);
        values.forEach((row, i) => row.forEach((v, j) => cells.set(`${tab}!${name(c1 + j)}${r1 + i}`, v)));
      }
    },
    async clear(ranges) {
      for (const r of ranges) cells.delete(r);
    },
    meta: async () => ({ sheets: ["Settings", "Drivers", "Orders", "Audit", "Intents", "Model"].map((title) => ({ properties: { title } })) }),
    update: async () => ({}),
  };
  return { sheets, cells, value };
}
