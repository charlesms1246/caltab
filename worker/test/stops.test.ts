import assert from "node:assert/strict";
import { test } from "node:test";
import { open } from "../src/cadence.ts";
import { calendar } from "../src/calendar.ts";
import { ApiError } from "../src/google.ts";
import { parseIntent } from "../src/intent.ts";
import { intents } from "../src/intents.ts";
import { notionIntents } from "../src/notion.ts";
import type { Relay } from "../src/orders-core.ts";
import { runSurface } from "../src/runner.ts";
import type { Answer, Intent, Surface } from "../src/surface.ts";
import { repeating, titles } from "../src/titles.ts";
import { fake } from "./fake.ts";

const now = Date.parse("2026-12-22T10:00:00Z");
const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const markets = {
  SOL: { mark: 59, lotSize: 0.01, tickSizeUsd: 0.01 },
  PULSE: { mark: 3.3e-7, lotSize: 1, tickSizeUsd: 1e-10, venue: "pump", takerFee: 0.01 },
};
const state = { asOf: now, markets, account: { positions: [] } };
const parse = (text: string, more: object = {}) => parseIntent(text, { now, markets: Object.keys(markets), ...more });

/** A relay that keeps stops as the real one does: a draft can change, one that is armed cannot. */
function relayWorld() {
  const stops = new Map<string, any>();
  const rows = new Map<string, any>();
  const puts: any[] = [];
  let down = false;
  const relay: Relay = async (path, method = "GET", body: any) => {
    const [, , kind, id] = path.split("/");
    if (kind === "stops" && down) throw new ApiError(500, "down");
    if (method === "DELETE") return rows.delete(id);
    if (kind.startsWith("state")) return state;
    if (kind === "watches") return { watches: [] };
    if (method === "GET") return kind === "rows" ? { rows: [...rows.values()] } : { stops: [...stops.values()] };
    if (kind === "rows") return rows.set(id, { ...body, id, status: "pending", link: `https://relay.example/r/${id}`, fill: null }).get(id);
    puts.push({ id, ...body });
    const old = stops.get(id);
    if (old && old.status !== "draft") throw new ApiError(409, `this stop is ${old.status}`);
    return stops.set(id, { id, status: "draft", link: `https://relay.example/stop/${id}?k=key`, words: `Sell ${body.units ?? "all"} ${body.coin}.`, tx: { arm: null, fire: null, sell: null }, proceedsSol: null }).get(id);
  };
  const sold = (id: string) => Object.assign(stops.get(id), { status: "sold", proceedsSol: 0.0012, tx: { arm: "https://explorer.solana.com/tx/a", fire: null, sell: "https://explorer.solana.com/tx/s" } });
  return { relay, stops, rows, puts, sold, setDown: (v: boolean) => (down = v) };
}

test("each stop sentence is read as one stop", () => {
  const cases: [string, object][] = [
    ["sell PULSE if -5%", { stopPct: 5, hours: 24 }],
    ["Sell 100,000 pulse if - 5 % for 12 hours.", { units: 100_000, stopPct: 5, hours: 12 }],
    ["sell PULSE if −5%", { stopPct: 5, hours: 24 }],
    ["sell PULSE if +20%", { takePct: 20, hours: 24 }],
    ["trail PULSE 15%", { trailPct: 15, hours: 24 }],
    ["trail 5000 PULSE 7.5% for 1 hour", { units: 5000, trailPct: 7.5, hours: 1 }],
    ["bracket PULSE -5% +20%", { stopPct: 5, takePct: 20, hours: 24 }],
  ];
  for (const [text, want] of cases) for (const more of [{}, { window: { from: now, to: now + 60_000 }, priceOptional: true }]) assert.deepEqual(parse(text, more), { stop: { coin: "PULSE", ...want } }, text);
});

test("a condition that is not a stop gets a plain fix, and ordinary words stay ignored", () => {
  for (const text of ["sell PULSE if it drops", "sell PULSE if 5%", "sell PULSE if -5% or +20%", "buy PULSE if -5%", "sell $5 PULSE if -5%", "bracket PULSE +20%", "trail 15% PULSE"]) {
    const got: any = parse(text);
    assert.match(got.fix ?? "", /sell PULSE if -5%/, text);
  }
  for (const text of ["sell PULSE if -100%", "sell PULSE if -0%", "sell 0 PULSE if -5%", "trail PULSE 15% for 500 hours", "sell DOGE if -5%"]) assert.ok("fix" in parse(text), text);
  assert.deepEqual(parse("sell 2 SOL when it drops below 50"), { fix: "conditions are not orders; make a watch instead" });
  for (const text of ["Trail run", "Trail run, 10% incline", "Bracket the shelf", "Trailer pickup"]) assert.deepEqual(parse(text), { ignore: true }, text);
  assert.deepEqual(repeating({ id: "e", summary: "sell PULSE if -5%", recurrence: ["RRULE:FREQ=DAILY"] }, now, ["PULSE"]), { fix: "a stop does not repeat; write it in a one-off event" });
});

test("sheet: a ticked line makes one stop, shows its link and status, and never an order row", async () => {
  const w = relayWorld();
  const m = fake({ "Intents!A2": "sell PULSE if -5%" });
  const run = (at = now, on: "devnet" | "mainnet" = "devnet", hide = false) => intents(m.sheets, w.relay, wallet, "testnet", state, at, on, hide);
  const cell = (c: string) => String(m.cells.get(`Intents!${c}2`) ?? "");
  await run();
  assert.match(cell("B"), /^Sell all your PULSE if its price falls 5% .*no less than 20% under.*24 hours.*unaudited/);
  assert.equal(w.puts.length, 0);

  m.cells.set("Intents!D2", true);
  await run();
  await run(now + 60_000);
  assert.deepEqual(w.puts.map(({ id, ...body }) => body), [{ wallet, coin: "PULSE", all: true, stopPct: 5, floorPct: 20, hours: 24, surface: "sheet" }]);
  const { id } = w.puts[0];
  assert.deepEqual([cell("E"), m.cells.get("Intents!D2")], [`stop-${id}`, false]);
  assert.equal(cell("C"), `not armed yet: arm it from its link https://relay.example/stop/${id}?k=key`);
  assert.equal(m.cells.get("Orders!B2"), undefined);

  // a tick while it waits changes that same stop; once armed it is left alone
  m.cells.set("Intents!A2", "trail PULSE 15%");
  m.cells.set("Intents!D2", true);
  await run(now + 120_000);
  assert.deepEqual([...w.stops.keys()], [id]);
  w.stops.get(id).status = "armed";
  for (const text of ["sell PULSE if +20%", "buy 100000 PULSE at market"]) {
    m.cells.set("Intents!A2", text);
    m.cells.set("Intents!D2", true);
    await run(now + 180_000);
    assert.match(cell("C"), /^not changed: .*armed/);
    assert.deepEqual([w.stops.size, w.puts.length, cell("E"), m.cells.get("Orders!B2")], [1, 2, `stop-${id}`, undefined]);
  }
  // a relay that cannot be read leaves what is shown
  await run(now + 200_000);
  w.setDown(true);
  await run(now + 210_000);
  assert.match(cell("C"), /^armed /);
  w.setDown(false);

  w.sold(id);
  await run(now + 240_000, "devnet", true);
  assert.equal(cell("C"), "sold for 0.0012 SOL https://explorer.solana.com/tx/s open it from the Caltab dashboard");
  // sold: the same line may make a new one
  m.cells.set("Intents!A2", "sell PULSE if +20%");
  m.cells.set("Intents!D2", true);
  await run(now + 300_000);
  assert.equal(w.stops.size, 2);

  await run(now, "mainnet");
  assert.match(cell("B"), /devnet only/);
});

test("sheet: a failure while making a stop leaves its name, so it is found again and not made twice", async () => {
  const w = relayWorld();
  const m = fake({ "Intents!A2": "sell PULSE if -5%", "Intents!D2": true });
  const lossy: Relay = async (path, method, body) => {
    const got = await w.relay(path, method, body);
    if (method === "PUT") throw new Error("timed out");
    return got;
  };
  await intents(m.sheets, lossy, wallet, "testnet", state, now);
  assert.match(String(m.cells.get("Intents!C2")), /^not sure it was made/);
  await intents(m.sheets, w.relay, wallet, "testnet", state, now + 60_000);
  assert.equal(w.stops.size, 1);
  assert.match(String(m.cells.get("Intents!C2")), /^not armed yet/);
});

function calendarWorld(...events: any[]) {
  const store = new Map(events.map((e) => [e.id, { status: "confirmed", creator: { email: "me@x.y" }, organizer: { email: "c" }, start: { dateTime: "2026-12-22T11:00:00Z" }, end: { dateTime: "2026-12-22T11:30:00Z" }, ...e }]));
  let writes = 0;
  const cal = calendar("c", "sheet-1", async (method, url, body: any) => {
    const e: any = store.get(url.split("/events/")[1]);
    if (method === "GET") return { items: [...store.values()].filter((x: any) => !url.includes("privateExtendedProperty") || x.extendedProperties?.private?.caltab === "sheet-1") };
    if (method === "PATCH") writes++, Object.assign(e, body, { extendedProperties: { private: { ...e.extendedProperties?.private, ...body.extendedProperties?.private } } });
    else assert.fail(`${method} on a calendar with only a stop`);
    return null;
  }, "me@x.y");
  return { store, cal, writes: () => writes };
}

/** The two ways a calendar is read, with a sheet and without one. */
const readers: Record<string, (relay: Relay, cal: any) => Promise<unknown>> = {
  "beside a sheet": (relay, cal) => titles(fake({}).sheets, relay, cal, wallet, "testnet", state, now),
  "without a sheet": (() => {
    let memory = "";
    const surface = { name: "notion", settings: async () => ({ wallets: [wallet], positions: "testnet" }), intents: async () => [], answer: async () => {}, publish: async () => {}, orderPages: async () => [], memory: async () => memory, remember: async (v: string) => void (memory = v), lines: async () => [], watches: async () => [], note: async () => {} } as unknown as Surface;
    return (relay: Relay, cal: any) => runSurface(surface, relay, cal, now);
  })(),
};
for (const [name, run] of Object.entries(readers))
  test(`calendar ${name}: a one-off title makes one stop, followed on that event`, async () => {
    const w = relayWorld();
    const c = calendarWorld({ id: "e1", summary: "sell 100000 PULSE if -5%", description: "mine" }, { id: "e2", summary: "Trail run" });
    // the relay fails first: nothing is written, and it is asked again
    w.setDown(true);
    await run(w.relay, c.cal);
    assert.equal(c.writes(), 0);
    w.setDown(false);
    await run(w.relay, c.cal);
    const e = c.store.get("e1");
    const [{ id, ...body }] = w.puts;
    assert.deepEqual(body, { wallet, coin: "PULSE", units: 100_000, stopPct: 5, floorPct: 20, hours: 24, surface: "calendar" });
    assert.equal(e.location, "Caltab · not armed yet: arm it from its link");
    assert.match(e.description, new RegExp(`^mine\n— Caltab —\nSell 100000 PULSE\\..*unaudited.*\nhttps://relay.example/stop/${id}\\?k=key$`));
    const writes = c.writes();
    await run(w.relay, c.cal);
    assert.deepEqual([c.writes(), w.puts.length, w.rows.size], [writes, 1, 0], "nothing new, nothing written");

    // armed: other words change nothing, and the event goes back to showing the stop
    w.stops.get(id).status = "armed";
    e.summary = "buy 100000 PULSE at market";
    await run(w.relay, c.cal);
    assert.equal(e.location, "Caltab · needs fix");
    assert.match(e.description, /this event holds a stop/);
    e.summary = "sell PULSE if -9%";
    await run(w.relay, c.cal);
    assert.match(e.description, /not changed: the stop made here is armed/);
    await run(w.relay, c.cal);
    assert.equal(e.location, "Caltab · armed");
    w.sold(id);
    await run(w.relay, c.cal);
    assert.equal(e.location, "Caltab · sold for 0.0012 SOL");
    assert.match(e.description, /tx\/s$/);
    assert.deepEqual([w.stops.size, w.rows.size], [1, 0]);

    // a private calendar keeps the stop's page and nothing about the trade
    e.summary = "sell PULSE if +9%";
    await run(w.relay, { ...c.cal, private: true });
    assert.match(e.description, /^mine\n— Caltab —\nhttps:\/\/relay\.example\/stop\/[0-9a-f]{12}\?k=key$/);
    assert.equal(w.stops.size, 2);
  });

test("Notion as the workspace: ticked words make one stop with its link and live status", async () => {
  const w = relayWorld();
  const intent: Intent = { id: "p1", words: "bracket PULSE -5% +20%", create: false };
  let shown!: Answer;
  let memory = "";
  const seen: string[] = [];
  const surface = {
    name: "notion", settings: async () => ({ wallets: [wallet], positions: "testnet" }), intents: async () => [{ ...intent }],
    answer: async (_: string, a: Answer) => {
      seen.push(a.status);
      shown = { ...shown, ...a };
      intent.status = a.status;
      if (a.rowId !== undefined) Object.assign(intent, { rowId: a.rowId || undefined, create: false });
    },
    publish: async () => {}, orderPages: async () => (intent.rowId ? [intent.rowId] : []), memory: async () => memory, remember: async (v: string) => void (memory = v), lines: async () => [], watches: async () => [], note: async () => {},
  } as unknown as Surface;
  let at = now;
  const run = (relay = w.relay) => runSurface(surface, relay, null, (at += 60_000));
  await run();
  assert.match(shown.readback, /^Sell all your PULSE if its price falls 5% .*, or rises 20%/);
  assert.equal(w.puts.length, 0);

  intent.create = true;
  await run();
  await run();
  assert.equal(w.puts.length, 1);
  const { id } = w.puts[0];
  assert.deepEqual([shown.rowId, shown.link, seen.includes("placing")], [`stop-${id}`, `https://relay.example/stop/${id}?k=key`, true]);
  w.stops.get(id).status = "armed";
  intent.create = true;
  await run();
  assert.match(shown.status, /^not changed: the stop made here is armed/);
  Object.assign(intent, { words: "buy 100000 PULSE at market", create: true });
  await run();
  assert.match(shown.status, /^not changed: this page holds a stop/);
  assert.equal(w.rows.size, 0);
  await run();
  assert.equal(shown.status, "armed");
  w.sold(id);
  await run();
  assert.deepEqual([shown.status, shown.tx, w.stops.size], ["sold for 0.0012 SOL", "https://explorer.solana.com/tx/s", 1]);

  // an unsigned order the page held goes when its words become a stop
  Object.assign(intent, { create: true });
  await run();
  assert.equal(w.rows.size, 1);
  Object.assign(intent, { words: "trail PULSE 15%", create: true });
  await run();
  assert.deepEqual([w.rows.size, w.stops.size], [0, 2]);

  // named, but the offer never arrived
  w.sold(stopId(intent.rowId!));
  intent.create = true;
  await assert.doesNotReject(run(async (path, method, body) => (method === "PUT" ? Promise.reject(new Error("timed out")) : w.relay(path, method, body))));
  assert.match(shown.status, /^not sure it was made: timed out/);
  await run();
  assert.deepEqual([w.stops.size, shown.status, intent.rowId], [2, "not made: tick Create again", undefined]);
});
const stopId = (ref: string) => ref.slice("stop-".length);

test("Notion beside a sheet: the page gets the stop's link and status, and no Orders row is written", async () => {
  const w = relayWorld();
  const page: any = { id: "p1", created_by: { id: "me" }, last_edited_by: { id: "me" }, properties: { Intent: { title: [{ plain_text: "sell PULSE if -5%" }] }, Create: { checkbox: true } } };
  const n: any = {
    owner: "me", me: async () => "bot", pages: async () => [page],
    update: async (_: string, set: Record<string, any>) => {
      for (const [k, v] of Object.entries(set)) page.properties[k] = v.rich_text ? { rich_text: v.rich_text.map((t: any) => ({ plain_text: t.text.content })) } : v;
      page.last_edited_by = { id: "bot" };
    },
  };
  const m = fake({});
  const run = (at: number) => notionIntents(m.sheets, w.relay, n, wallet, "testnet", state, at);
  const said = (k: string) => page.properties[k].rich_text?.[0]?.plain_text;
  await run(now);
  await run(now + 60_000);
  assert.equal(w.puts.length, 1);
  const { id } = w.puts[0];
  assert.deepEqual([said("Row id"), said("Status"), page.properties["Sign link"].url, page.properties.Create.checkbox], [`stop-${id}`, "not armed yet: arm it from its link", `https://relay.example/stop/${id}?k=key`, false]);
  w.sold(id);
  await run(now + 120_000);
  assert.deepEqual([said("Status"), page.properties.Tx.url, m.cells.get("Orders!B2")], ["sold for 0.0012 SOL", "https://explorer.solana.com/tx/s", undefined]);
});

test("an armed stop is looked at every minute", async () => {
  const relay = (status: string): Relay => async (path) => (path === "/v1/rows" ? { rows: [] } : path === "/v1/stops" ? { stops: [{ id: "a", status }] } : { watches: [] });
  assert.deepEqual([await open(relay("armed"), now), await open(relay("draft"), now), await open(relay("sold"), now)], [true, false, false]);
});
