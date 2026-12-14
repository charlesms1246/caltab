import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Calendar } from "../src/calendar.ts";
import type { Relay } from "../src/orders-core.ts";
import { runSurface } from "../src/runner.ts";
import { MemoryRejected, type Answer, type Intent, type Published, type Surface } from "../src/surface.ts";

const book = JSON.parse(readFileSync(new URL("./fixtures/book.json", import.meta.url), "utf8"));
const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const now = Date.parse("2026-12-08T10:00:00Z");

// A relay that answers rows with all their order fields, and a surface with no spreadsheet.
function world() {
  const rows = new Map<string, any>();
  const puts: string[] = [];
  const relay: Relay = async (path, method = "GET", body: any) => {
    if (path.startsWith("/v1/state")) return { asOf: now, markets: { SOL: { mark: 58.8, index: 58.8, lotSize: 0.01, tickSizeUsd: 0.01, fundingRatePct: 0.001, nextFundingTime: now } }, account: { positions: [] } };
    if (path.startsWith("/v1/book/")) return book;
    if (path === "/v1/rows") return { rows: [...rows.values()] };
    if (path === "/v1/watches") return { watches: [...watches.values()] };
    if (path.startsWith("/v1/watches/")) {
      const [, , , id, verb] = path.split("/");
      if (verb === "fired") return watches.get(id);
      if (method === "DELETE") return watches.delete(id);
      return watches.set(id, { ...body, id }).get(id);
    }
    if (path.endsWith("/audit")) return { memo: `caltab:${path.split("/")[3]}`, matches: true, order: rows.get(path.split("/")[3]) };
    if (method === "DELETE") return rows.delete(path.split("/")[3]);
    assert.equal(method, "PUT");
    const id = path.split("/")[3];
    puts.push(id);
    rows.set(id, { ...body, id, status: "pending", link: `https://relay.example/r/${id}`, fill: null });
    return rows.get(id);
  };
  const intents = new Map<string, Intent>([
    ["p1", { id: "p1", words: "buy 0.5 SOL at 59", create: true }],
    ["p2", { id: "p2", words: "buy 0.5 SOL at 590", create: true }],
  ]);
  const answers = new Map<string, Answer>();
  let shown!: Published;
  let memory = "";
  const lines: any[] = [];
  const watching: any[] = [];
  const told = new Map<string, string>();
  const watches = new Map<string, any>();
  // pages of the Orders database: those answered with an order, and those publish made
  const pages = new Set<string>();
  const surface: Surface = {
    name: "notion",
    settings: async () => ({ wallets: [wallet], positions: "testnet" }),
    intents: async () => [...intents.values()].map((i) => ({ ...i })),
    answer: async (id, a) => {
      answers.set(id, a);
      if (a.rowId) Object.assign(intents.get(id)!, { rowId: a.rowId, create: false }), pages.add(a.rowId);
    },
    publish: async (p) => void ((shown = p), p.orders.forEach((o) => pages.add(o.id))),
    lines: async () => structuredClone(lines),
    watches: async () => structuredClone(watching),
    note: async (id, text) => void told.set(id, text),
    orderPages: async () => [...pages],
    memory: async () => memory,
    remember: async (v) => void (memory = v),
  };
  const events = new Map<string, any>();
  const cal = { list: async () => [...events.values()], put: async (e: any) => void events.set(e.id, e), remove: async (id: string) => events.delete(id) } as unknown as Calendar;
  return { relay, surface, cal, rows, puts, intents, answers, events, pages, lines, watching, told, watches, shown: () => shown };
}

test("from words to pending orders on the relay, with no spreadsheet", async () => {
  const w = world();
  await runSurface(w.surface, w.relay, w.cal, now);
  await runSurface(w.surface, w.relay, w.cal, now + 60_000);
  assert.equal(w.puts.length, 1);
  assert.equal(w.answers.get("p1")!.status, "pending");
  assert.match(w.answers.get("p2")!.readback, /^\[NEEDS FIX\] limit 590/);
  assert.deepEqual(w.shown().orders.map((o) => [o.side, o.units, o.status]), [["buy", 0.5, "pending"]]);
  assert.equal(w.events.size, 1);

  const id = w.answers.get("p1")!.rowId!;
  Object.assign(w.rows.get(id), { status: "filled", fill: { price: 58.8 } });
  await runSurface(w.surface, w.relay, w.cal, now + 120_000);
  assert.equal(w.answers.get("p1")!.status, "filled");
  assert.deepEqual(w.shown().audit.map((a) => a.verdict), ["verified"]);
});

test("an order the relay no longer knows is never offered again from the same words", async () => {
  const w = world();
  // a timed sentence names one order; one without a time means a new order each time it is ticked
  w.intents.get("p1")!.words = "buy 0.5 SOL at 59 at 14:00";
  await runSurface(w.surface, w.relay, w.cal, now);
  w.rows.clear();
  w.puts.length = 0;
  await runSurface(w.surface, w.relay, w.cal, now + 1000);
  w.intents.get("p1")!.create = true;
  await runSurface(w.surface, w.relay, w.cal, now + 2000);
  assert.deepEqual(w.puts, []);
  assert.equal(w.answers.get("p1")!.status, "unknown to this relay");
});

test("a removed page withdraws its unsigned order, and only that", async () => {
  const w = world();
  await runSurface(w.surface, w.relay, w.cal, now);
  const id = w.answers.get("p1")!.rowId!;
  w.intents.delete("p1");
  w.pages.delete(id);
  await runSurface(w.surface, w.relay, w.cal, now + 1000);
  assert.equal(w.rows.has(id), false);
  assert.equal(w.rows.size, 0);
});

test("untrusted settings draft nothing and say why", async () => {
  const w = world();
  w.surface.settings = async () => Promise.reject(new Error("a setting was last edited by someone else"));
  await runSurface(w.surface, w.relay, w.cal, now);
  assert.deepEqual(w.puts, []);
  assert.match(w.shown().status, /someone else/);
});

test("the owner's event title becomes one order on that event; deleting it withdraws it", async () => {
  const w = world();
  w.intents.clear();
  const at = (min: number) => ({ dateTime: new Date(now + min * 60_000).toISOString() });
  const written = new Map<string, any>([["e1", { id: "e1", summary: "Sell 2 SOL", start: at(60), end: at(90) }]]);
  Object.assign(w.cal, {
    written: async () => [...written.values()].filter((e) => !e.attendees),
    exists: async (id: string) => written.has(id),
    change: async (id: string, body: any) => void Object.assign(written.get(id), body),
  });
  await runSurface(w.surface, w.relay, w.cal, now);
  await runSurface(w.surface, w.relay, w.cal, now + 1000);
  assert.equal(w.puts.length, 1);
  assert.deepEqual([written.get("e1").summary, written.get("e1").location], ["Sell 2 SOL", "Caltab · due, sign"]);
  assert.equal(w.events.size, 0, "no second event");
  // a guest takes the event out of what is read; the order stays
  written.get("e1").attendees = [{}];
  await runSurface(w.surface, w.relay, w.cal, now + 2000);
  assert.deepEqual([w.rows.size, w.events.size], [1, 0]);
  written.clear();
  await runSurface(w.surface, w.relay, w.cal, now + 3000);
  assert.equal(w.rows.size, 0);
});

test("memory that cannot be trusted withdraws nothing, is reported once and replaced", async () => {
  const w = world();
  await runSurface(w.surface, w.relay, w.cal, now);
  const before = w.rows.size;
  w.pages.clear();
  w.intents.clear();
  const good = w.surface.memory;
  w.surface.memory = async () => Promise.reject(new MemoryRejected("the Caltab memory line was changed or cut, so it was ignored"));
  await runSurface(w.surface, w.relay, w.cal, now + 1000);
  assert.equal(w.rows.size, before);
  assert.match(w.shown().status, /ignored/);
  w.surface.memory = good;
  await runSurface(w.surface, w.relay, w.cal, now + 2000);
  assert.equal(w.shown().status, "");
});

test("the events remembered do not grow with finished orders, and none gets a second event", async () => {
  const w = world();
  w.intents.clear();
  const at = (min: number) => ({ dateTime: new Date(now + min * 60_000).toISOString() });
  const written = new Map<string, any>([["e1", { id: "e1", summary: "Sell 2 SOL", start: at(60), end: at(90) }]]);
  Object.assign(w.cal, { written: async () => [...written.values()], exists: async (id: string) => written.has(id), change: async (id: string, body: any) => void Object.assign(written.get(id), body) });
  await runSurface(w.surface, w.relay, w.cal, now);
  assert.match(await w.surface.memory(), /e1/);
  for (const row of w.rows.values()) row.status = "filled";
  written.clear(); // two days later the event is no longer listed
  await runSurface(w.surface, w.relay, w.cal, now + 2 * 86_400_000);
  await runSurface(w.surface, w.relay, w.cal, now + 2 * 86_400_000 + 1000);
  assert.doesNotMatch(await w.surface.memory(), /e1/);
  assert.equal(w.events.size, 0);
});

test("what could not be read this time is not published as empty", async () => {
  const w = world();
  w.surface.settings = async () => Promise.reject(new Error("notion 502"));
  await runSurface(w.surface, w.relay, w.cal, now);
  assert.equal(w.shown().positions, null);
});

test("a recurring line and a repeating event each make one order per period", async () => {
  const w = world();
  w.intents.clear();
  w.lines.push({ id: "L1", market: "SOL", action: "buy", amount: "$10", every: "daily", time: "10:30", window: 30, before: 60, limitPct: 1, mode: "sign", on: true });
  const event = { id: "r1", summary: "Swap 10 USDC to SOL", start: { dateTime: "2026-12-08T10:40:00Z" }, end: { dateTime: "2026-12-08T11:40:00Z" }, recurrence: ["RRULE:FREQ=DAILY"] };
  const written = new Map<string, any>([["r1", event]]);
  Object.assign(w.cal, { written: async () => [...written.values()], exists: async (id: string) => written.has(id), change: async (id: string, body: any) => void Object.assign(written.get(id), body) });
  for (const minute of [0, 1, 2, 90]) await runSurface(w.surface, w.relay, w.cal, now + minute * 60_000);
  assert.deepEqual(w.puts.map((id) => [w.rows.get(id).units, new Date(w.rows.get(id).notBefore).toISOString().slice(11, 16)]).sort(), [[0.17, "10:30"], [0.17, "10:40"]]);
  assert.match(w.told.get("L1")!, /^added for 2026-12-08 10:30/);
  assert.equal(written.get("r1").location, "Caltab · repeats");
  // the next day: the open ones have ended, one new order each
  for (const r of w.rows.values()) r.status = "missed";
  await runSurface(w.surface, w.relay, w.cal, now + 86_400_000);
  assert.equal(w.puts.length, 4);
});

test("watches are kept on the relay, fire once on becoming true, and go with their page", async () => {
  const w = world();
  w.intents.clear();
  const alerts: string[] = [];
  Object.assign(w.cal, { alert: async (key: string) => void alerts.push(key) });
  w.watching.push({ id: "W1", market: "SOL", condition: "price_below", value: 60, cooldownMinutes: 5, paused: false });
  await runSurface(w.surface, w.relay, w.cal, now);
  await runSurface(w.surface, w.relay, w.cal, now + 60_000);
  assert.equal(w.watches.size, 1);
  assert.equal(alerts.length, 1);
  assert.match(w.told.get("W1")!, /^fired 2026-12-08 10:00 UTC at 58\.8/);
  w.watching.length = 0;
  await runSurface(w.surface, w.relay, w.cal, now + 120_000);
  assert.equal(w.watches.size, 0);
});

test("a memory that could not be read fails the tick; a rejected one starts empty", async () => {
  const w = world();
  w.intents.clear();
  w.lines.push({ id: "L1", market: "SOL", action: "buy", amount: 1, every: "daily", time: "10:30", window: 30, before: 60, limitPct: 1, mode: "sign", on: true });
  await runSurface(w.surface, w.relay, null, now);
  const saved = await w.surface.memory();
  w.rows.clear();
  const read = w.surface.memory;
  w.surface.memory = async () => Promise.reject(new Error("notion 502"));
  await assert.rejects(runSurface(w.surface, w.relay, null, now + 1000), /502/);
  w.surface.memory = read;
  assert.equal(await w.surface.memory(), saved);
  await runSurface(w.surface, w.relay, null, now + 2000);
  assert.equal(w.puts.length, 1, "the period stays handled");
  w.surface.memory = async () => Promise.reject(new MemoryRejected("changed"));
  await runSurface(w.surface, w.relay, null, now + 3000);
  assert.match(w.shown().status, /changed/);
});

test("without a calendar old periods are still forgotten; a bad amount is not counted as handled", async () => {
  const w = world();
  w.intents.clear();
  w.lines.push({ id: "L1", market: "SOL", action: "target", amount: Number("abc"), every: "daily", time: "10:30", window: 30, before: 60, limitPct: 1, mode: "sign", on: true });
  await runSurface(w.surface, w.relay, null, now);
  assert.match(w.told.get("L1")!, /^\[NEEDS FIX\] amount/);
  assert.deepEqual(JSON.parse(await w.surface.memory()).periods, {});
  w.lines[0].amount = 1;
  await runSurface(w.surface, w.relay, null, now + 1000);
  assert.ok(JSON.parse(await w.surface.memory()).periods.L1);
  w.lines.length = 0;
  await runSurface(w.surface, w.relay, null, now + 2000);
  assert.deepEqual(JSON.parse(await w.surface.memory()).periods, {});
});

test("clearing a note reaches the relay; a page someone else edited stops only itself", async () => {
  const w = world();
  w.intents.clear();
  const spec = (id: string) => ({ id, market: "SOL", condition: "price_below", value: 60, cooldownMinutes: 5, paused: false, note: "mine" });
  w.watching.push(spec("W1"), spec("W2"));
  await runSurface(w.surface, w.relay, null, now);
  delete w.watching[0].note;
  w.watching[1] = { id: "W2", skipped: "last edited by someone else" };
  for (let i = 1; i < 3; i++) await runSurface(w.surface, w.relay, null, now + i * 1000);
  const notes = [...w.watches.values()].map((x) => x.note);
  assert.deepEqual(notes.sort(), ["mine", undefined]);
  assert.equal(w.watches.size, 2);
  assert.match(w.shown().status, /someone else/);
});

test("a page is named and unticked before its order is offered, so a lost answer cannot make a second one", async () => {
  const w = world();
  w.intents.clear();
  w.intents.set("p9", { id: "p9", words: "buy 0.5 SOL at market", create: true });
  const answer = w.surface.answer;
  const before: number[] = [];
  w.surface.answer = async (id, a) => {
    if (a.status !== "placing") throw new Error("notion 502");
    before.push(w.puts.length);
    return answer(id, a);
  };
  await runSurface(w.surface, w.relay, null, now).catch(() => {});
  w.surface.answer = answer;
  await runSurface(w.surface, w.relay, null, now + 60_000);
  assert.deepEqual(before, [0]);
  assert.equal(w.puts.length, 1);
});

test("editing an order's words updates the one waiting to be signed", async () => {
  const w = world();
  w.intents.clear();
  const window = { from: now + 3_600_000, to: now + 7_200_000 };
  w.intents.set("p8", { id: "p8", words: "buy 0.5 SOL at 59", window, create: true });
  await runSurface(w.surface, w.relay, null, now);
  Object.assign(w.intents.get("p8")!, { words: "buy 0.7 SOL at 59", create: true });
  await runSurface(w.surface, w.relay, null, now + 60_000);
  assert.deepEqual([...w.rows.values()].map((r) => r.units), [0.7]);
  assert.equal(w.puts.length, 2);
  // a new time is a new order, and the one the page held does not stay beside it
  Object.assign(w.intents.get("p8")!, { window: { from: window.from + 3_600_000, to: window.to + 3_600_000 }, create: true });
  await runSurface(w.surface, w.relay, null, now + 120_000);
  assert.deepEqual([...w.rows.values()].map((r) => r.notBefore), [window.from + 3_600_000]);
});

const one = () => {
  const w = world();
  w.intents.clear();
  const answer = w.surface.answer;
  // as Notion does: the page keeps what it was told
  w.surface.answer = async (id, a) => {
    await answer(id, a);
    Object.assign(w.intents.get(id)!, { status: a.status }, a.rowId !== undefined && { rowId: a.rowId || undefined, create: false });
  };
  const window = { from: now + 3_600_000, to: now + 7_200_000 };
  const type = (change: object) => w.intents.set("p", { ...(w.intents.get("p") ?? { id: "p", words: "buy 0.5 SOL at 59", window }), create: true, ...change });
  const tickBox = (relay = w.relay, minute = 0) => runSurface(w.surface, relay, null, now + minute * 60_000);
  return { w, window, type, tickBox };
};

test("an offer that failed in passing can be ticked again", async () => {
  const { w, type, tickBox } = one();
  type({});
  const down: Relay = async (path, method, body) => (method === "PUT" ? Promise.reject(new Error("relay 502")) : w.relay(path, method, body));
  await tickBox(down);
  await tickBox(w.relay, 1);
  assert.equal(w.rows.size, 0);
  type({});
  await tickBox(w.relay, 2);
  assert.equal(w.rows.size, 1);
});

test("words refused after others were accepted leave no second order behind", async () => {
  const { w, window, type, tickBox } = one();
  type({});
  await tickBox();
  const later = { from: window.from + 3_600_000, to: window.to + 3_600_000 };
  const refuses: Relay = async (path, method, body) => (method === "PUT" ? Promise.reject(Object.assign(new Error("policy: no"), { status: 400 })) : w.relay(path, method, body));
  type({ window: later });
  await tickBox(refuses, 1);
  type({});
  await tickBox(w.relay, 2);
  assert.equal(w.rows.size, 1);
});

test("moving the time of a signed order makes no second one", async () => {
  const { w, window, type, tickBox } = one();
  type({});
  await tickBox();
  const id = [...w.rows.keys()][0];
  w.rows.get(id).status = "signed";
  type({ window: { from: window.from + 3_600_000, to: window.to + 3_600_000 } });
  await tickBox(w.relay, 1);
  assert.equal(w.rows.size, 1);
  assert.match(w.intents.get("p")!.status!, /^not changed: .* signed/);
  assert.equal(w.intents.get("p")!.rowId, id);
});

test("moving the event of a signed order makes no second one", async () => {
  const { w, window, tickBox } = one();
  const at = (from: number) => ({ dateTime: new Date(from).toISOString() });
  const event: any = { id: "e1", summary: "Buy 0.5 SOL at 59", start: at(window.from), end: at(window.to), extendedProperties: { private: {} } };
  const cal = { ...w.cal, written: async () => [structuredClone(event)], change: async (_id: string, c: any) => void Object.assign(event, c) } as unknown as Calendar;
  await runSurface(w.surface, w.relay, cal, now);
  const id = [...w.rows.keys()][0];
  w.rows.get(id).status = "signed";
  Object.assign(event, { start: at(window.from + 3_600_000), end: at(window.to + 3_600_000) });
  await runSurface(w.surface, w.relay, cal, now + 60_000);
  assert.deepEqual([...w.rows.keys()], [id]);
  assert.match(event.extendedProperties.private.caltabSays, /^not changed: this event's order is signed/);
});

test("a guarded recurring line asks the relay for the guard", async () => {
  const w = world();
  w.intents.clear();
  const bodies: any[] = [];
  const relay: Relay = async (path, method, body) => (method === "PUT" && path.startsWith("/v1/rows/") && bodies.push(body), w.relay(path, method, body));
  w.lines.push({ id: "L", market: "SOL", action: "buy", amount: 0.1, every: "daily", time: "10:05", window: 30, before: 10, limitPct: 1, mode: "presigned", on: true, guard: true });
  await runSurface(w.surface, relay, null, now);
  assert.equal(bodies[0].pyth, true);
});
