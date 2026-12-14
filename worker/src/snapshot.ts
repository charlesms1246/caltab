// Hosted sheets share one account's quota, so a tick's inputs are read together, once. A range is
// read afresh as soon as the tick has written into it, and wherever a stale answer could cost typing.
// A write that would put back what was just read is not sent.
import { LAYOUT as L, TABS } from "../template/template.ts";
import type { Cell, Sheets, Write } from "./google.ts";

/** Read only to be used: nothing typed is written back over from them. */
const INPUTS = [
  "_caltab!AF1", L.version, L.walletCell, L.runCell, L.drivers, L.positionsFrom, L.share, L.template, L.privateCalendar, L.follow,
  L.fiat, L.ordersNetwork, L.stored, L.history, L.audit, L.alerts, L.watchState, L.known, L.repeats, "Policy!A1:B1",
];
/**
 * Ticks, ids and sentences a person types that a step acts on, and formulas that follow this tick's
 * own marks: taken from the early read only while empty or unticked, so the step then does nothing.
 * Never a range that is written back or searched for a free row (watches, recurring): always fresh.
 */
const IF_EMPTY = [L.place, L.reverify, L.oddsIds, L.intents, L.model];
/**
 * The order rows, read beside a step's own rows: used from the early read only when that step has
 * none (no intent, no hedge ticked) and so does not look at them.
 */
const unused = (range: string, asked: string[], have: Map<string, Cell[][]>) =>
  (range === L.orderStatus && asked.includes(L.intents) && have.has(L.intents)) ||
  (range === L.orders && asked.includes(L.place) && have.has(L.place));

/** Read in the same call only so that writing them again unchanged can be left out. */
const OUTPUTS = [L.holdings, L.held, L.odds, L.watchStatus, L.hedges, "Policy!A2:E102", "Policy!G1", "Settings!C1", L.shareInUse, L.network, L.calendarNote];

const column = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
function box(range: string) {
  const [tab, cells = "A1:ZZ1000000"] = range.split("!");
  const [a, b = a] = cells.split(":").map((x) => x.match(/^\$?([A-Z]+)\$?(\d+)$/)!);
  return { tab: tab.replaceAll("'", ""), top: Number(a[2]), left: column(a[1]), bottom: Number(b[2]), right: column(b[1]) };
}
/** A write names where it starts; its size comes from the values. */
function written([range, values]: Write) {
  const at = box(range);
  return { ...at, bottom: Math.max(at.bottom, at.top + values.length - 1), right: Math.max(at.right, at.left + Math.max(...values.map((r) => r.length)) - 1) };
}
const overlap = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) =>
  a.tab === b.tab && a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;

export function snapshot(s: Sheets): Sheets {
  // the cells of Caltab's tabs as last read or written in this tick
  const cells = new Map<string, Cell>();
  const note = (range: string, grid: Cell[][]) => {
    const b = box(range);
    if (!TABS.includes(b.tab)) return;
    for (let r = b.top; r <= b.bottom; r++) for (let c = b.left; c <= b.right; c++) cells.set(`${b.tab} ${r} ${c}`, grid[r - b.top]?.[c - b.left] ?? "");
  };
  const same = ([range, values]: Write) => {
    const b = box(range);
    return values.every((row, i) => row.every((v, j) => cells.get(`${b.tab} ${b.top + i} ${b.left + j}`) === v));
  };
  let early: Promise<Map<string, Cell[][]>> | undefined;
  const read = async () => {
    const tabs = (await s.meta()).sheets.map((x: any) => x.properties.title);
    const ranges = [...INPUTS, ...IF_EMPTY, L.orderStatus, L.orders, ...OUTPUTS].filter((r) => tabs.includes(r.split("!")[0]));
    const grids = ranges.length ? await s.get(ranges) : [];
    ranges.forEach((r, i) => note(r, grids[i]));
    return new Map(ranges.flatMap((r, i) => (IF_EMPTY.includes(r) && grids[i].some((row) => row.some((v) => v !== "" && v !== false)) ? [] : [[r, grids[i]] as const])));
  };
  const forget = async (drop: (range: string) => boolean) => {
    const have = await early;
    for (const range of [...(have?.keys() ?? [])]) if (drop(range)) have!.delete(range);
  };
  return {
    ...s,
    async get(ranges, render) {
      if (render === "FORMULA") return s.get(ranges, render);
      const have = await (early ??= read());
      const kept = (r: string) => have.has(r) && ((r !== L.orderStatus && r !== L.orders) || unused(r, ranges, have));
      const missing = ranges.filter((r) => !kept(r));
      const fresh = missing.length ? await s.get(missing) : [];
      missing.forEach((r, i) => note(r, fresh[i]));
      return ranges.map((r) => (kept(r) ? have.get(r)! : fresh[missing.indexOf(r)]));
    },
    async set(all, input) {
      // one that reaches the user's own cells is sent whole, as the step grouped it
      const whole = input === "USER_ENTERED" || all.some((w) => !TABS.includes(box(w[0]).tab));
      if (!whole) await (early ??= read());
      const data = whole ? all : all.filter((w) => !same(w));
      if (!data.length) return;
      const boxes = data.map(written);
      // a cell of the user's own may feed any formula, so everything is read again after it
      const mine = boxes.every((b) => TABS.includes(b.tab));
      // also when the call fails: it may have been applied all the same
      try {
        await s.set(data, input);
        // what a typed formula shows is not known without reading it
        if (input === "USER_ENTERED") cells.clear();
        else for (const w of data) {
          const b = written(w);
          if (TABS.includes(b.tab)) w[1].forEach((row, i) => row.forEach((v, j) => cells.set(`${b.tab} ${b.top + i} ${b.left + j}`, v)));
        }
      } catch (e) {
        cells.clear();
        throw e;
      } finally {
        await forget((range) => !mine || boxes.some((b) => overlap(box(range), b)));
      }
    },
    async clear(ranges) {
      cells.clear();
      try {
        await s.clear(ranges);
      } finally {
        await forget(() => true);
      }
    },
    async update(requests) {
      const done = await s.update(requests);
      early = undefined;
      cells.clear();
      return done;
    },
  };
}
