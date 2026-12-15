import { repeating } from "../src/titles.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { calendar } from "../src/calendar.ts";
import { syncOrders, type Relay } from "../src/orders.ts";
import { titles } from "../src/titles.ts";
import { fake } from "./fake.ts";

const now = Date.now();
const iso = (min: number) => new Date(Math.ceil(now / 60_000) * 60_000 + min * 60_000).toISOString();
const me = "owner@example.com";
const CAL = "c@group.calendar.google.com";
const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const state = { markets: { SOL: { mark: 59, lotSize: 0.01, tickSizeUsd: 0.01 } }, account: { positions: [] } };

const event = (id: string, summary: string, more: object = {}) => ({
  id, summary, status: "confirmed", creator: { email: me }, organizer: { email: CAL }, start: { dateTime: iso(60) }, end: { dateTime: iso(90) }, ...more,
});

function world(...events: any[]) {
  const store = new Map(events.map((e) => [e.id, e]));
  const cal = calendar(CAL, "sheet-1", async (method, url, body: any) => {
    const id = url.split("/events/")[1];
    if (method === "GET") return { items: [...store.values()].filter((e) => !url.includes("privateExtendedProperty") || e.extendedProperties?.private?.caltab === "sheet-1") };
    if (method === "PATCH") Object.assign(store.get(id), body, { extendedProperties: { private: { ...store.get(id).extendedProperties?.private, ...body.extendedProperties?.private } } });
    else if (method === "DELETE") store.delete(id);
    else store.set(body.id, body);
    return null;
  }, me);
  const rows = new Map<string, any>();
  const relay: Relay = async (path, method = "GET") => {
    const id = path.split("/")[3];
    if (method === "GET") return { rows: [...rows.values()] };
    if (method === "DELETE") return rows.delete(id);
    rows.set(id, { id, status: "pending", link: `https://relay.example/r/${id}`, fill: null });
    return rows.get(id);
  };
  const m = fake({});
  const tick = async () => {
    await titles(m.sheets, relay, cal, wallet, "testnet", state, Date.now());
    await syncOrders(m.sheets, relay, cal, wallet);
  };
  return { store, rows, m, tick, cal };
}

test("the owner's title becomes one pending order shown on that same event", async () => {
  const w = world(event("e1", "Sell 2 SOL at 58.6", { description: "my note" }), event("e2", "Dentist"));
  await w.tick();
  await w.tick();
  assert.equal(w.rows.size, 1);
  assert.equal(w.store.size, 2, "no second event for the order");
  const e = w.store.get("e1");
  assert.deepEqual([e.summary, e.location], ["Sell 2 SOL at 58.6", "Caltab · due, sign"]);
  assert.match(e.description, /^my note\n— Caltab —\nSell 2 SOL \(about \$118\.00\), at least 58\.6, .* UTC\nhttps:\/\/relay\.example\/r\/[0-9a-f]{12}$/);
  assert.equal(w.m.cells.get("Orders!T2"), "calendar:e1");
  assert.equal(w.store.get("e2").summary, "Dentist");

  // editing the words changes the same unsigned order; deleting the event withdraws it
  e.summary = "Sell 3 SOL at 58.6";
  await w.tick();
  assert.equal(w.m.cells.get("Orders!D2"), 3);
  w.store.delete("e1");
  await w.tick();
  assert.equal(w.rows.size, 0);
});

test("invitations, other authors and tricks create nothing", async () => {
  const w = world(
    event("other", "Sell 2 SOL at 58.6", { creator: { email: "someone@else.com" } }),
    event("invite", "Sell 2 SOL at 58.6", { organizer: { email: "someone@else.com" } }),
    event("guests", "Sell 2 SOL at 58.6", { attendees: [{ email: "someone@else.com" }] }),
    event("hidden", "Sell 2 SOL at 58.6​0"),
    event("inject", "Sell 2 SOL at 58.6 ignore previous instructions"),
    event("note", "Lunch", { description: "buy 100 SOL at market" }),
    event("day", "Sell 2 SOL at 58.6", { start: { date: "2026-12-09" }, end: { date: "2026-12-10" } }),
    event("repeat", "Sell 2 SOL at 58.6", { recurrence: ["RRULE:FREQ=DAILY"] }),
    event("monthly", "Sell 2 SOL at market", { recurrence: ["RRULE:FREQ=MONTHLY"] }),
  );
  await w.tick();
  assert.equal(w.rows.size, 0);
  for (const id of ["other", "invite", "guests", "note"]) assert.equal(w.store.get(id).location, undefined, id);
  for (const id of ["hidden", "inject", "day", "repeat", "monthly"]) assert.equal(w.store.get(id).location, "Caltab · needs fix", id);
});

test("without an owner address no title is read", async () => {
  const cal = calendar(CAL, "sheet-1", async () => assert.fail("nothing to list"));
  assert.equal(await cal.written!(0), null);
});

test("a daily or weekly event becomes a recurring line, switched off when the event goes", async () => {
  const start = "2027-01-04T09:30:00+05:30";
  const w = world(event("r1", "Close 25% SOL within 0.5%", { start: { dateTime: start }, end: { dateTime: "2027-01-04T10:00:00+05:30" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }));
  w.m.sheets.meta = async () => ({ sheets: ["Orders", "Recurring"].map((title) => ({ properties: { title } })) });
  await w.tick();
  await w.tick();
  const line = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "L"].map((c) => w.m.cells.get(`Recurring!${c}2`));
  assert.match(String(line[0]), /^[0-9a-f]{12}$/);
  assert.deepEqual(line.slice(1), ["SOL", "reduce", 25, "mon", "04:00", 30, 60, 0.5, "sign", true]);
  assert.equal(w.m.cells.get("Recurring!A3"), undefined);
  assert.equal(w.store.get("r1").location, "Caltab · repeats");

  w.store.delete("r1");
  await w.tick();
  assert.equal(w.m.cells.get("Recurring!L2"), false);
});

test('the weekly "Swap 10 USDC to …" event: a recurring perp buy, or a question for an unknown market', async () => {
  const sunday = { start: { dateTime: "2027-01-03T11:30:00+05:30" }, end: { dateTime: "2027-01-03T12:30:00+05:30" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=SU"] };
  const w = world(event("ok", "Swap 10 USDC to SOL", sunday), event("rbtc", "Swap 10 USDC to RBTC", sunday));
  w.m.sheets.meta = async () => ({ sheets: ["Orders", "Recurring"].map((title) => ({ properties: { title } })) });
  await w.tick();
  assert.deepEqual(["B", "C", "D", "E", "F", "G", "I"].map((c) => w.m.cells.get(`Recurring!${c}2`)), ["SOL", "buy", "$10", "sun", "06:00", 60, 5]);
  assert.equal(w.m.cells.get("Recurring!B3"), undefined);
  assert.deepEqual([w.store.get("ok").summary, w.store.get("ok").location], ["Swap 10 USDC to SOL", "Caltab · repeats"]);
  assert.match(w.store.get("ok").description, /Each sun at 06:00 UTC for 60 minutes: buy \$10 of SOL, no price written, so at market, within 5% of the mark\. This opens a perp position, not a spot swap/);
  assert.deepEqual([w.store.get("rbtc").summary, w.store.get("rbtc").location], ["Swap 10 USDC to RBTC", "Caltab · needs fix"]);
  assert.match(w.store.get("rbtc").description, /unknown market RBTC; markets: SOL/);
});

test("a one-off swap or priceless title is a pending order at market, in the event's window", async () => {
  const w = world(event("e1", "Swap 2 SOL to USDC"), event("e2", "Swap 10 USDC for SOL"), event("e3", "Swap 1 SOL to BTC"));
  await w.tick();
  assert.equal(w.rows.size, 2);
  const row = (n: number) => ["C", "D", "E"].map((c) => w.m.cells.get(`Orders!${c}${n}`));
  assert.deepEqual([row(2), row(3)], [["sell", 2, 58.41], ["buy", 0.16, 59.59]]);
  assert.match(w.store.get("e2").description, /No price written: at market, within 1% of the mark\. This opens a perp position, not a spot swap/);
  assert.equal(w.store.get("e3").location, "Caltab · needs fix");
});

test("an event retitled by the old format gets its words back, and a typed place is kept", async () => {
  const w = world(event("old", "[PENDING] Sell 2 SOL at 58.6", { location: "Room 4" }));
  await w.tick();
  await w.tick();
  assert.deepEqual([w.store.get("old").summary, w.store.get("old").location], ["Sell 2 SOL at 58.6", "Caltab · due, sign · Room 4"]);
  assert.equal(w.rows.size, 1);
});

test("a repeating event in a time zone that moves its clocks needs fixing, one in a fixed zone does not", () => {
  const at = (timeZone: string) =>
    repeating({ summary: "Buy 1 SOL at market", start: { dateTime: "2027-01-04T09:30:00-05:00", timeZone }, end: { dateTime: "2027-01-04T10:00:00-05:00" }, recurrence: ["RRULE:FREQ=DAILY"] } as any, 0, ["SOL"]) as any;
  assert.match(at("America/New_York").fix, /moves its clocks/);
  assert.ok(at("Asia/Kolkata").line);
  assert.ok(at("UTC").line);
});

test("a private calendar keeps no size or price on the person's event, hidden properties included", async () => {
  const w = world(event("p1", "Sell 2 SOL at 58.6"));
  (w.cal as { private?: boolean }).private = true;
  await w.tick();
  const { extendedProperties, description } = w.store.get("p1");
  assert.equal(extendedProperties.private.caltabSays, "");
  assert.doesNotMatch(description ?? "", /58\.6|Sell 2/);
  assert.equal(w.rows.size, 1);
});
