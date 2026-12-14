import assert from "node:assert/strict";
import { test } from "node:test";
import { client } from "../src/notion.ts";
import { runSurface } from "../src/runner.ts";
import { notionSurface, setupNotion } from "../src/notion-surface.ts";
import { ownerMark, type Published } from "../src/surface.ts";

const SECRET = "s".repeat(32);

// An in-memory Notion: two results a page, and our writes make the integration the last editor.
function workspace() {
  let n = 0;
  const databases: { id: string; title: string; source: string; properties: any }[] = [];
  const pages: any[] = [];
  const writes: string[] = [];
  let limited = 0;
  const batch = (all: any[], from?: string) => {
    const at = Number(from ?? 0);
    return { results: all.slice(at, at + 2), has_more: at + 2 < all.length, next_cursor: String(at + 2) };
  };
  // what GET /users/<id> answers: a kind of account, or nothing (an integration that may not read users)
  const accounts: Record<string, string> = {};
  const send = (async (address: string, init: any) => {
    if (limited) return limited--, new Response("", { status: 429, headers: { "retry-after": "7" } });
    const { pathname, searchParams } = new URL(address);
    const [, , kind, id, tail] = pathname.split("/");
    const body = init.body ? JSON.parse(init.body) : {};
    const json = (x: unknown) => Response.json(x);
    if (kind === "users") return id === "me" ? json({ id: "bot" }) : accounts[id] ? json({ id, type: accounts[id] }) : new Response("", { status: 403 });
    if (kind === "blocks") return json(batch(databases.map((d) => ({ id: d.id, type: "child_database", child_database: { title: d.title } })), searchParams.get("start_cursor") ?? undefined));
    if (kind === "databases") {
      if (init.method === "GET") return json({ data_sources: [{ id: databases.find((d) => d.id === id)!.source }] });
      const d = { id: `db${++n}`, source: `ds${n}`, title: body.title[0].text.content, properties: body.initial_data_source.properties };
      databases.push(d);
      return json({ id: d.id, data_sources: [{ id: d.source }] });
    }
    if (kind === "data_sources" && tail === "query") {
      // as since 2026-12-01: only the title comes back unless the columns are named, and an unknown name is refused
      const schema = databases.find((d) => d.source === id)!.properties;
      const named = searchParams.getAll("filter_properties");
      if (named.some((name) => !schema[name])) return new Response("", { status: 400 });
      const shown = named.length ? named : Object.keys(schema).filter((name) => "title" in schema[name]);
      const found = pages.filter((p) => p.source === id && !p.trashed);
      return json(batch(found.map((p) => structuredClone({ ...p, properties: Object.fromEntries(Object.entries(p.properties).filter(([name]) => shown.includes(name))) })), body.start_cursor));
    }
    if (kind === "data_sources") {
      const d = databases.find((x) => x.source === id)!;
      Object.assign(d.properties, body.properties);
      return json({ properties: d.properties });
    }
    if (init.method === "GET") return json(structuredClone(pages.find((p) => p.id === id)));
    writes.push(`${init.method} ${databases.find((d) => d.source === (body.parent?.data_source_id ?? pages.find((p) => p.id === id)?.source))!.title}`);
    const page = init.method === "POST" ? { id: `p${++n}`, source: body.parent.data_source_id, created_by: { id: "bot" }, properties: {} as any } : pages.find((p) => p.id === id);
    if (init.method === "POST") pages.push(page);
    Object.assign(page.properties, body.properties);
    if ("archived" in body) return new Response("", { status: 400 });
    if (body.in_trash) page.trashed = true;
    page.last_edited_by = { id: "bot" };
    return json(page);
  }) as unknown as typeof fetch;
  const waits: number[] = [];
  const call = client("secret-token", send, 0, async (ms) => void waits.push(ms));
  const named = (title: string) => databases.find((d) => d.title === title)!;
  const rows = (title: string) => pages.filter((p) => p.source === named(title).source && !p.trashed);
  const type = (title: string, properties: object, by = "me", created = by) => {
    const page = { id: `p${++n}`, source: named(title).source, created_by: { id: created }, last_edited_by: { id: by }, properties };
    pages.push(page);
    return page as any;
  };
  const edit = (page: any, properties: object, by = "me") => (Object.assign(page.properties, properties), (page.last_edited_by = { id: by }));
  return { call, named, rows, type, edit, writes, databases, waits, accounts, limit: (times: number) => (limited = times) };
}

const words = (s: string) => ({ title: [{ plain_text: s }] });
const textOf = (p: any) => (p?.title ?? p?.rich_text ?? []).map((t: any) => t.plain_text ?? t.text.content).join("");
const empty: Published = { asOf: 0, status: "", model: [], markets: [], positions: [], hedges: [], orders: [], audit: [] };

async function start() {
  const w = workspace();
  const sources = await setupNotion(w.call, "page", SECRET);
  return { ...w, sources, surface: notionSurface(w.call, sources, "me", SECRET) };
}

test("setup makes the databases once and keeps the orders database it finds", async () => {
  const w = await start();
  assert.deepEqual(w.databases.map((d) => d.title), ["Settings", "Model", "Markets", "Positions", "Hedges", "Policy", "Audit", "Recurring", "Watches", "Caltab orders"]);
  delete w.named("Caltab orders").properties.Mark;
  assert.deepEqual(await setupNotion(w.call, "page", SECRET), w.sources);
  assert.equal(w.databases.length, 10);
  assert.ok(w.named("Caltab orders").properties.Mark);
  assert.equal(w.rows("Settings").length, 6);
  assert.deepEqual(await w.surface.settings(), { wallets: [], positions: "testnet" });
});

test("settings and the model are read only as the owner left them", async () => {
  const w = await start();
  const wallet = w.rows("Settings")[0];
  w.edit(wallet, { Value: { rich_text: [{ plain_text: "W1, W2" }] } });
  assert.deepEqual((await w.surface.settings()).wallets, ["W1", "W2"]);
  w.edit(wallet, { Value: { rich_text: [{ plain_text: "THIEF" }] } }, "stranger");
  // a stranger's value is never used: the wallet is left out, with a note, and nothing is ordered for it
  const left = await w.surface.settings();
  assert.deepEqual([left.wallets, left.skipped?.length], [[], 1]);
  assert.match(left.skipped![0], /last edited by someone else/);
  // the integration being last editor is not enough without the matching mark
  w.edit(wallet, {}, "bot");
  assert.equal((await w.surface.settings()).skipped?.length, 1);

  w.type("Model", { Name: words("price"), Value: { number: 60 }, Role: { select: { name: "driver" } }, Market: { rich_text: [{ plain_text: "SOL" }] }, Kind: { select: { name: "continuous" } }, Bump: { number: 1 } });
  w.type("Model", { Name: words("revenue"), Formula: { rich_text: [{ plain_text: "100 * price" }] }, Role: { select: { name: "target" } } });
  const extra = w.type("Model", { Name: words("fees"), Value: { number: 1 } });
  assert.deepEqual((await w.surface.model()).map((c) => [c.name, c.role, c.value, c.formula]), [["price", "driver", 60, undefined], ["revenue", "target", undefined, "100 * price"], ["fees", "line", 1, undefined]]);
  w.edit(extra, {}, "stranger");
  await assert.rejects(w.surface.model(), /"fees"/);
});

test("only the owner's words are intents, and they stay the owner's after our answer", async () => {
  const w = await start();
  const mine = w.type("Caltab orders", { Intent: words("buy 0.5 SOL at 59"), Create: { checkbox: true }, When: { date: { start: "2026-12-10T10:00:00Z" } } });
  w.type("Caltab orders", { Intent: words("buy 9 SOL"), Create: { checkbox: true } }, "stranger");
  w.type("Caltab orders", { Intent: words("buy 9 SOL"), Create: { checkbox: true } }, "stranger", "me");
  const day = w.type("Caltab orders", { Intent: words("buy 1 SOL"), When: { date: { start: "2026-12-10" } } });
  const first = await w.surface.intents();
  const from = Date.parse("2026-12-10T10:00:00Z");
  assert.deepEqual(first, [{ id: mine.id, words: "buy 0.5 SOL at 59", window: { from, to: from + 3_600_000 }, create: true }]);
  assert.match(textOf(day.properties.Readback), /time of day/);

  await w.surface.answer(mine.id, { readback: "Buy 0.5 SOL at 59", status: "drafted", rowId: "abc", link: "https://relay/r/abc", tx: "javascript:alert(1)" });
  assert.deepEqual([mine.properties.Create.checkbox, textOf(mine.properties["Row id"]), mine.properties["Sign link"].url, mine.properties["Tx URL"]?.url ?? null], [false, "abc", "https://relay/r/abc", null]);
  assert.equal(textOf(mine.properties.Mark), ownerMark(SECRET, mine.id, "buy 0.5 SOL at 59", { from, to: from + 3_600_000 }));
  assert.equal((await w.surface.intents())[0].rowId, "abc");
  // the same answer again writes nothing
  const before = w.writes.length;
  await w.surface.answer(mine.id, { readback: "Buy 0.5 SOL at 59", status: "drafted", rowId: "abc", link: "https://relay/r/abc" });
  assert.equal(w.writes.length, before);
  // words changed behind our mark are nobody's
  w.edit(mine, { Intent: words("buy 900 SOL at 59") }, "bot");
  assert.deepEqual(await w.surface.intents(), []);
});

test("a hedge is placed only on the owner's own tick, and our writes never cover one", async () => {
  const w = await start();
  const hedge = { driver: "price", market: "SOL", swing: 100, units: -50, notional: 3000, avgFill: 60, residual: 0, status: "ok" };
  await w.surface.publish({ ...empty, hedges: [hedge] });
  const page = w.rows("Hedges")[0];
  w.edit(page, { Place: { checkbox: true } });
  await w.surface.publish({ ...empty, hedges: [{ ...hedge, units: -51 }] });
  assert.equal(page.properties.Units.number, -50);
  assert.deepEqual(await w.surface.placements(), ["price"]);
  await w.surface.clearPlacement("price", "drafted", "r1");
  assert.deepEqual([page.properties.Place.checkbox, textOf(page.properties.Status), textOf(page.properties["Row id"])], [false, "drafted", "r1"]);
  w.edit(page, { Place: { checkbox: true } }, "stranger");
  assert.deepEqual(await w.surface.placements(), []);
  await w.surface.clearPlacement("price", "not yours");
  assert.equal(page.properties.Place.checkbox, false);
});

test("publish writes only what changed, drops what is gone and shows orders last", async () => {
  const w = await start();
  const mark = { symbol: "SOL", mark: 60, index: 60, fundingRatePct: 0.01, nextFundingTime: 1_800_000_000_000 };
  const position = { wallet: "W", subaccount: 0, market: "SOL", size: 1, entry: 60, mark: 60, unrealizedPnl: 0, liquidationPrice: null };
  const order = { id: "abc", market: "SOL", side: "buy" as const, units: 1, limit: 59, from: 1_800_000_000_000, to: 1_800_003_600_000, status: "pending", link: "https://relay/r/abc", tx: "" };
  const theirs = w.type("Positions", { Name: words("my note") });
  const state = { ...empty, markets: [mark, { ...mark, symbol: "DOGE" }], positions: [position, { ...position, subaccount: 1 }], orders: [order] };
  await w.surface.publish(state);
  assert.equal(w.writes.at(-1), "POST Caltab orders");
  assert.deepEqual([w.rows("Markets").length, w.rows("Positions").length, w.rows("Caltab orders").length], [1, 3, 1]);
  assert.deepEqual(await w.surface.intents(), []); // the worker's own order page is not an intent
  const before = w.writes.length;
  await w.surface.publish(state);
  assert.equal(w.writes.length, before);
  await w.surface.publish({ ...state, positions: [position], orders: [{ ...order, status: "filled", tx: "https://explorer/tx" }] });
  assert.deepEqual(w.rows("Positions").map((p) => textOf(p.properties.Name)).sort(), ["SOL", "my note"]);
  assert.equal(textOf(w.rows("Caltab orders")[0].properties.Status), "filled");
  assert.ok(theirs);
});

test("asked to slow down, the client waits as told and tries again", async () => {
  const w = workspace();
  w.limit(2);
  await w.call("GET", "/users/me");
  assert.deepEqual(w.waits, [7000, 7000]);
  w.limit(4);
  await assert.rejects(w.call("GET", "/users/me"), /notion 429/);
});

test("a long memory comes back whole; one anyone changed is refused", async () => {
  const w = await start();
  assert.equal(await w.surface.memory(), "");
  const value = JSON.stringify({ pages: Array.from({ length: 600 }, (_, i) => `${i}`.padStart(12, "0")), events: {} });
  await w.surface.remember(value);
  assert.equal(await w.surface.memory(), value);
  const line = w.rows("Settings").find((p) => textOf(p.properties.Name) === "Caltab memory")!;
  assert.ok(line.properties.Value.rich_text.length > 3 && line.properties.Value.rich_text.every((t: any) => t.text.content.length <= 2000));
  const text = textOf(line.properties.Value);
  for (const forged of [text.replace("000000000001", "ffffffffffff"), text.slice(0, 2000), '{"pages":["abc"]}']) {
    w.edit(line, { Value: { rich_text: [{ plain_text: forged }] } }, "stranger");
    await assert.rejects(w.surface.memory(), /ignored/);
  }
});

test("a page edited while the worker was computing is left as the owner left it", async () => {
  const w = await start();
  const cell = w.type("Model", { Name: words("price"), Value: { number: 60 } });
  const order = w.type("Caltab orders", { Intent: words("buy 1 SOL at 59"), Create: { checkbox: true } });
  await w.surface.model();
  await w.surface.intents();
  w.edit(cell, { Value: { number: 61 } });
  w.edit(order, { Intent: words("buy 2 SOL at 59") });
  const before = w.writes.length;
  await w.surface.publish({ ...empty, model: [{ name: "price", value: 60 }] });
  await w.surface.answer(order.id, { readback: "Buy 1 SOL", status: "pending", rowId: "abc" });
  assert.equal(w.writes.length, before);
  assert.deepEqual((await w.surface.model())[0].value, 61);
  assert.equal((await w.surface.intents())[0].words, "buy 2 SOL at 59");
});

test("what was not read keeps its pages", async () => {
  const w = await start();
  const position = { wallet: "W", subaccount: 0, market: "SOL", size: 1, entry: 60, mark: 60, unrealizedPnl: 0, liquidationPrice: null };
  const hedge = { driver: "price", market: "SOL", swing: 1, units: 1, notional: 60, avgFill: 60, residual: 0, status: "ok" };
  const markets = [{ symbol: "SOL", mark: 60, index: 60, fundingRatePct: 0, nextFundingTime: null }];
  await w.surface.publish({ ...empty, markets, positions: [position], hedges: [hedge] });
  await w.surface.publish({ ...empty, markets, positions: null, hedges: null });
  assert.deepEqual([w.rows("Positions").length, w.rows("Hedges").length, w.rows("Markets").length], [1, 1, 1]);
});

test("a renamed \"Row id\" column withdraws nothing, adds no pages and says why, also after a restart", async () => {
  const w = await start();
  const wallet = w.rows("Settings")[0];
  w.edit(wallet, { Value: { rich_text: [{ plain_text: "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN" }] } });
  const orders = new Map<string, any>([["abc", { id: "abc", status: "pending", market: "SOL", side: "buy", units: 1, limitPrice: 59, notBefore: 1_800_000_000_000, notAfter: 1_800_003_600_000, link: "https://relay/r/abc" }]]);
  const relay = async (path: string, method = "GET") => {
    assert.equal(method, "GET", path);
    return path === "/v1/rows" ? { rows: [...orders.values()] } : { asOf: 0, markets: {}, account: null };
  };
  const tick = () => runSurface(w.surface, relay, null, 1_799_000_000_000);
  await tick();
  assert.equal(w.rows("Caltab orders").length, 1);

  const database = w.named("Caltab orders");
  database.properties.Order = database.properties["Row id"];
  delete database.properties["Row id"];
  for (const page of w.rows("Caltab orders")) {
    page.properties.Order = page.properties["Row id"];
    delete page.properties["Row id"];
  }
  await tick(); // a withdrawal would be a DELETE, which the relay above refuses
  await setupNotion(w.call, "page", SECRET);
  assert.equal(database.properties["Row id"], undefined);
  await tick();
  assert.equal(w.rows("Caltab orders").length, 1);
  const status = w.rows("Settings").find((p) => textOf(p.properties.Name) === "Status")!;
  assert.match(textOf(status.properties.Value), /"Row id" column .* missing or renamed/);
});

test("recurring lines and watches are read only as the owner wrote them, and notes keep them theirs", async () => {
  const w = await start();
  const text = (v: string) => ({ rich_text: [{ plain_text: v }] });
  const line = w.type("Recurring", { Name: words("weekly"), Market: text("SOL"), Action: { select: { name: "buy" } }, Amount: text("$10"), Every: { select: { name: "sun" } }, "Time UTC": text("06:00"), "Window minutes": { number: 60 }, "Create minutes before": { number: 60 }, "Limit %": { number: 1 }, Mode: { select: { name: "sign" } }, On: { checkbox: true } });
  w.type("Watches", { Name: words("dip"), Market: text("SOL"), Condition: { select: { name: "price_below" } }, Value: { number: 58 }, "Cooldown minutes": { number: 10 } });
  const [l] = await w.surface.lines();
  assert.deepEqual([l.market, l.action, l.amount, l.every, l.time, l.on], ["SOL", "buy", "$10", "sun", "06:00", true]);
  const [watch] = await w.surface.watches();
  assert.deepEqual([watch.condition, watch.value, watch.cooldownMinutes, watch.paused], ["price_below", 58, 10, false]);
  await w.surface.note(l.id, "added");
  assert.equal((await w.surface.lines()).length, 1, "our note leaves it the owner's");
  w.edit(w.rows("Recurring")[0] ?? line, { Amount: text("$999") }, "stranger");
  await assert.rejects(w.surface.lines(), /someone else/);
});

test("one watch page edited by someone else is skipped, not the whole list", async () => {
  const w = await start();
  const text = (v: string) => ({ rich_text: [{ plain_text: v }] });
  const watch = (name: string) => w.type("Watches", { Name: words(name), Market: text("SOL"), Condition: { select: { name: "price_below" } }, Value: { number: 58 }, "Cooldown minutes": { number: 10 } });
  watch("a");
  watch("b");
  w.edit(w.rows("Watches")[1], { Value: { number: 1 } }, "stranger");
  const got = await w.surface.watches();
  assert.equal(got.length, 2);
  assert.equal(got.filter((x) => "skipped" in x).length, 1);
});

test("a column renamed while running is picked up at once, not refused for ever", async () => {
  const w = await start();
  w.type("Model", { Name: words("a"), Value: { number: 1 } });
  assert.equal((await w.surface.model())[0].value, 1);
  const { properties } = w.named("Model");
  properties.Size = properties.Bump;
  delete properties.Bump;
  assert.equal((await w.surface.model())[0].value, 1);
});

test("the Policy database shows each limit, and is blanked when the limits cannot be read", async () => {
  const w = await start();
  const line = { market: "SOL", perOrderUsd: null, perDayUsd: 100, usedUsd: 40, leftUsd: 60 };
  const state = { asOf: 0, status: "", model: [], markets: [], positions: [], hedges: [], orders: [], audit: [] };
  await w.surface.publish({ ...state, policy: [line] });
  await w.surface.publish({ ...state, policy: null });
  assert.deepEqual(w.rows("Policy").map((p: any) => [p.properties["Per day USD"].number, p.properties["Left today USD"].number]), [[null, null]]);
});

test("empty Notion settings take the hosted dashboard's, and typed ones win", async () => {
  const w = await start();
  const hosted = notionSurface(w.call, w.sources, "me", SECRET, { positions: "mainnet", shareModelValues: true });
  assert.deepEqual(await hosted.settings(), { wallets: [], positions: "mainnet", shareValues: true });
  const [, positions, share] = w.rows("Settings");
  w.edit(positions, { Value: { rich_text: [{ plain_text: "testnet" }] } });
  w.edit(share, { Value: { rich_text: [{ plain_text: "no" }] } });
  assert.deepEqual(await hosted.settings(), { wallets: [], positions: "testnet" });
});

test("the Notion row says what is actually shared, and stays the owner's", async () => {
  const w = await start();
  const state = { asOf: 0, status: "", model: [], markets: [], positions: [], hedges: [], orders: [], audit: [] };
  const hosted = notionSurface(w.call, w.sources, "me", SECRET, { positions: "testnet", shareModelValues: true });
  await hosted.settings();
  await hosted.publish(state);
  const row = () => w.rows("Settings")[2].properties;
  assert.equal(row()["In use"].rich_text[0].text.content, "shared");
  // read again after our own write: still taken as the owner's
  assert.equal((await hosted.settings()).shareValues, true);
});

test("a time watch with no date is no time, so the relay refuses it instead of firing at once", async () => {
  const w = await start();
  w.type("Watches", { Name: words("t"), Condition: { select: { name: "time" } }, "Cooldown minutes": { number: 5 } });
  assert.ok(Number.isNaN(((await w.surface.watches())[0] as any).value));
});

test("someone else taking the Guard tick off is not taken as the owner's line", async () => {
  const w = await start();
  w.type("Recurring", { Name: words("L"), Market: words("SOL"), Mode: { select: { name: "presigned" } }, On: { checkbox: true }, Guard: { checkbox: true } });
  const [line] = await w.surface.lines();
  assert.equal(line.guard, true);
  // the worker writes its status, which carries the owner's mark
  await w.surface.note(line.id, "added");
  assert.equal((await w.surface.lines())[0].guard, true);
  w.edit(w.rows("Recurring")[0], { Guard: { checkbox: false } }, "someone");
  await assert.rejects(w.surface.lines(), /last edited by someone else/);
  // a bot write since cannot launder it either: the mark no longer matches without the tick
  w.rows("Recurring")[0].last_edited_by = { id: "bot" };
  await assert.rejects(w.surface.lines(), /last edited by someone else/);
});

test("a page another setup renewed lately is left alone, and an old claim is taken over", async () => {
  const w = await start();
  const mine = w.surface;
  const other = notionSurface(w.call, w.sources, "me", "another-secret-of-another-setup");
  assert.equal(await mine.lease!(1_000_000), true);
  assert.equal(await other.lease!(1_000_000 + 60_000), false, "a claim a minute old holds");
  assert.match(w.rows("Settings").map((p: any) => textOf(p.properties.Value)).join("\n"), /already served by another Caltab setup/);
  assert.equal(await mine.lease!(1_000_000 + 120_000), true, "its own claim is renewed");
  assert.equal(await other.lease!(1_000_000 + 120_000 + 21 * 60_000), true, "a quiet setup's claim lapses");
  assert.equal(await mine.lease!(1_000_000 + 120_000 + 21 * 60_000 + 1000), false);
});

test("a setting whose mark is another setup's is left out with a note, and the rest of the page works", async () => {
  const w = await start();
  const wallet = w.rows("Settings").find((p: any) => textOf(p.properties.Name) === "Wallet");
  w.edit(wallet, { Value: { rich_text: [{ plain_text: "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN" }] } });
  const share = w.rows("Settings").find((p: any) => textOf(p.properties.Name) === "Share model values");
  w.edit(share, { Value: { rich_text: [{ plain_text: "yes" }] } }, "someone");
  const got = await w.surface.settings();
  assert.deepEqual([got.wallets.length, got.shareValues ?? false, got.skipped?.length], [1, false, 1]);
});

test("a setting left out falls to the safe side, whatever the dashboard prefers", async () => {
  const w = await start();
  const safe = notionSurface(w.call, w.sources, "me", SECRET, { positions: "mainnet", shareModelValues: true });
  const row = (name: string) => w.rows("Settings").find((p: any) => textOf(p.properties.Name) === name);
  for (const name of ["Wallet", "Positions", "Share model values", "Private calendar", "Follow feed"])
    w.edit(row(name), { Value: { rich_text: [{ plain_text: name === "Wallet" ? "THIEF" : name === "Positions" ? "mainnet" : name === "Follow feed" ? "https://x.example/feed" : "yes" }] } }, "stranger");
  const got = await safe.settings();
  assert.equal(got.skipped?.length, 5);
  assert.deepEqual([got.wallets, got.positions, got.shareValues, got.privateCalendar, got.follow], [[], "testnet", undefined, true, undefined]);
});

test("a claim a person wrote, or one dated far ahead, holds nobody off", async () => {
  const w = await start();
  const other = notionSurface(w.call, w.sources, "me", "another-secret-of-another-setup");
  await other.lease!(5_000_000);
  const line = () => w.rows("Settings").find((p: any) => textOf(p.properties.Name) === "Caltab served by");
  assert.equal(await w.surface.lease!(5_000_000 + 60_000), false);
  // a person rewrites it, even with a fresh time
  w.edit(line(), { Value: { rich_text: [{ plain_text: `abcabcabcabc ${5_000_000 + 60_000}` }] } }, "someone");
  assert.equal(await w.surface.lease!(5_000_000 + 61_000), true);
  // our own integration's write, with a time a year ahead
  const forged = notionSurface(w.call, w.sources, "me", "yet-another-secret-for-a-third-setup");
  await forged.lease!(5_000_000 + 365 * 86_400_000);
  assert.equal(await w.surface.lease!(5_000_000 + 120_000), true);
});

test("a claim by another integration is seen where users can be read, and not where they cannot", async () => {
  const w = await start();
  const other = notionSurface(w.call, w.sources, "me", "another-secret-of-another-setup");
  await other.lease!(7_000_000);
  const line = () => w.rows("Settings").find((p: any) => textOf(p.properties.Name) === "Caltab served by");
  // written by a second integration, as the hosted service's would be beside one's own token
  w.edit(line(), {}, "second-bot");
  assert.equal(await w.surface.lease!(7_000_000 + 60_000), true, "cannot tell: as before");
  w.accounts["second-bot"] = "bot";
  assert.equal(await w.surface.lease!(7_000_000 + 61_000), true, "now this setup's own claim stands");
  w.edit(line(), { Value: { rich_text: [{ plain_text: `abcabcabcabc ${7_000_000 + 61_500}` }] } }, "second-bot");
  assert.equal(await w.surface.lease!(7_000_000 + 62_000), false);
  w.accounts["a-person"] = "person";
  w.edit(line(), { Value: { rich_text: [{ plain_text: `abcabcabcabc ${7_000_000 + 62_500}` }] } }, "a-person");
  assert.equal(await w.surface.lease!(7_000_000 + 63_000), true, "a person's line is no claim");
});

test("Orders network: only the word Mainnet turns it on, and only if it is the owner's", async () => {
  const w = await start();
  const row = w.rows("Settings").find((p: any) => textOf(p.properties.Name) === "Orders network");
  assert.ok(row, "the setting is made with the others");
  assert.equal((await w.surface.settings()).ordersNetwork, undefined);
  w.edit(row, { Value: { rich_text: [{ plain_text: "Testnet" }] } });
  assert.equal((await w.surface.settings()).ordersNetwork, undefined);
  w.edit(row, { Value: { rich_text: [{ plain_text: " Mainnet " }] } });
  assert.equal((await w.surface.settings()).ordersNetwork, "mainnet");
  // a stranger's edit is not the owner's word: the safe side, devnet, holds
  w.edit(row, { Value: { rich_text: [{ plain_text: "Mainnet" }] } }, "stranger");
  const left = await w.surface.settings();
  assert.equal(left.ordersNetwork, undefined);
  assert.match(left.skipped!.join(), /last edited by someone else/);
});
