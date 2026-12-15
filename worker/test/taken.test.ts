import assert from "node:assert/strict";
import { test } from "node:test";
import { calendar } from "../src/calendar.ts";
import { TAKEN, UNCHECKED } from "../src/calendar.ts";
import { tick } from "../src/sync.ts";
import { fake } from "./fake.ts";

const MINE = "1LuR5ZI_ldydekFBjIrLVjLTSpBEg5wz43RFGX7Gu4bw";
const OTHER = "1dAa9L1RbgtHYJkGhPKuqAFnXF3FE_3ggRgcEl8ATFeo";
const now = Date.parse("2026-12-09T03:00:00Z");
const at = (days: number) => new Date(now - days * 86_400_000).toISOString();

const on = (events: object[]) => calendar("c@example.com", MINE, async () => ({ items: events }));
const event = (marker: object, updated = at(1), status = "confirmed") => ({ id: "x", status, updated, extendedProperties: { private: marker } });

test("a calendar another setup has written on lately is taken; one's own, old, legacy or cancelled marks are not", async () => {
  assert.equal(await on([event({ caltab: OTHER })]).taken(now), true);
  assert.equal(await on([event({ caltabAlert: OTHER })]).taken(now), true);
  assert.equal(await on([event({ caltabBy: OTHER })]).taken(now), true);
  assert.equal(await on([event({ caltab: MINE, caltabBy: MINE })]).taken(now), false);
  assert.equal(await on([event({ caltab: "1" })]).taken(now), false, "the first versions' plain 1");
  assert.equal(await on([event({ caltab: OTHER }, at(1), "cancelled")]).taken(now), false);
  assert.equal(await on([]).taken(now), false);
  // markers older than the owner's proof for this setup are history; newer ones are not
  const proved = (events: object[]) => calendar("c@example.com", MINE, async () => ({ items: events }), "", now - 3_600_000);
  assert.equal(await proved([event({ caltab: OTHER }, at(1))]).taken(now), false);
  assert.equal(await proved([event({ caltab: OTHER }, at(0.01))]).taken(now), true);
  // the question asks only for what changed in the last week
  let asked = "";
  await calendar("c@example.com", MINE, async (_m, url) => (asked = url, { items: [] })).taken(now);
  assert.match(asked, new RegExp(`updatedMin=${encodeURIComponent(at(7))}`));
  await calendar("c@example.com", MINE, async (_m, url) => (asked = url, { items: [] }), "", now - 3_600_000).taken(now);
  assert.match(asked, new RegExp(`updatedMin=${encodeURIComponent(new Date(now - 3_600_000).toISOString())}`));
});

test("a sheet whose calendar is taken uses none of it and says why", async () => {
  const m = fake({ "Settings!B1": "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN" });
  await m.sheets.set([["Orders!A2:J2", [["", "SOL", "sell", 1, 58.6, 47_000, 47_000.05, "sign", false, ""]]]]);
  const touched: string[] = [];
  // the tick runs on the real clock, so the other setup wrote a day ago by that clock
  const cal = { ...on([event({ caltab: OTHER }, new Date(Date.now() - 86_400_000).toISOString())]), put: async () => void touched.push("put"), written: async () => (touched.push("written"), []), list: async () => [], remove: async () => {} } as never;
  await tick(m.sheets, async (path, method) => (path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : method === "PUT" ? { id: "a", status: "pending", link: "https://relay.example/r/a", fill: null } : { asOf: 1, markets: {}, account: null }), cal);
  assert.deepEqual(touched, []);
  assert.equal(m.cells.get("Settings!C4"), TAKEN);
});

const rows = async (path: string, method?: string) =>
  path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : method === "PUT" ? { id: "a", status: "pending", link: "https://relay.example/r/a", fill: null } : { asOf: 1, markets: {}, account: null };

test("through a hosted refresh: a mark older than the proof does not take the calendar, a newer one does", async () => {
  for (const [updated, used] of [[new Date(Date.now() - 3_600_000).toISOString(), true], [new Date().toISOString(), false]] as const) {
    const m = fake({ "Settings!B1": "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN" });
    let read = false;
    const call = async (_m: string, url: string) => (url.includes("updatedMin") ? { items: [event({ caltab: OTHER }, updated)] } : ((read = true), { items: [] }));
    // proved half an hour ago: the first mark is from before that, the second from now
    await tick(m.sheets, rows, calendar("c@example.com", MINE, call, "me@example.com", Date.now() - 1_800_000));
    assert.equal(read, used);
    assert.equal(m.cells.get("Settings!C4") === TAKEN, !used);
  }
});

test("a check that cannot be made does not stop the calendar, and the sheet does not claim it was made", async () => {
  const m = fake({ "Settings!B1": "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN" });
  const call = async (_m: string, url: string) => (url.includes("updatedMin") ? Promise.reject(new Error("503")) : { items: [] });
  await tick(m.sheets, rows, calendar("c@example.com", MINE, call, "me@example.com"));
  assert.equal(m.cells.get("Settings!C4"), UNCHECKED);
});
