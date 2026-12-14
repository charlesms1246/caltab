import assert from "node:assert/strict";
import { test } from "node:test";
import type { Calendar } from "../src/calendar.ts";
import { ApiError, type Cell } from "../src/google.ts";
import { relayClient } from "../src/relay.ts";
import { fillEstimate, parse, safeLink, syncOrders, type Relay } from "../src/orders.ts";
import { fake } from "./fake.ts";

const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const order: Cell[] = ["", "SOL", "sell", 2, 58.5, 47_000, 47_000.05, "sign", false, ""];

// The rows endpoints as the contract describes them.
function relayFake() {
  const rows = new Map<string, any>();
  const calls: string[] = [];
  const relay: Relay = async (path, method = "GET", body: any) => {
    const id = path.split("/")[3];
    calls.push(method);
    if (method === "GET") return { rows: [...rows.values()] };
    if (rows.get(id)?.status === "signed") throw new ApiError(409, "signed");
    if (method === "DELETE") return rows.delete(id);
    if (body.units > 100) throw new ApiError(400, "units above cap");
    const state = { id, status: "pending", link: `https://relay.example/r/${id}`, fill: null };
    rows.set(id, state);
    return state;
  };
  return { relay, rows, calls };
}

const calFake = () => {
  const events = new Map<string, any>();
  const cal: Calendar = { list: async () => [...events.values()], put: async (e: any) => void events.set(e.id, e), remove: async (id) => events.delete(id) };
  return { cal, events };
};

const sheetWith = (...orders: Cell[][]) => {
  const m = fake({});
  orders.forEach((r, i) => void m.sheets.set([[`Orders!A${i + 2}`, [r]]]));
  return m;
};

test("a row is put once, mirrored, written back, and removed with its event", async () => {
  const m = sheetWith(order);
  const { relay, rows, calls } = relayFake();
  const { cal, events } = calFake();
  await syncOrders(m.sheets, relay, cal, wallet);
  const id = String(m.cells.get("Orders!A2"));
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(m.cells.get("Orders!K2"), "pending");
  assert.equal(events.size, 1);

  calls.length = 0;
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.deepEqual(calls, ["GET"]);

  rows.get(id).status = "filled";
  rows.get(id).fill = { price: 58.6, units: 2, fee: 0.04, signature: "sig", url: "https://explorer.example/tx/sig", time: 0 };
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.equal(m.cells.get("Orders!K2"), "filled");
  assert.equal(m.cells.get("Orders!Q2"), "https://explorer.example/tx/sig");
  assert.deepEqual([[...events.values()][0].summary, [...events.values()][0].location], ["Sell 2 SOL at 58.5 or better", "Caltab · filled"]);
  assert.equal([...events.values()][0].description, `https://relay.example/r/${id}\nhttps://explorer.example/tx/sig`);

  await m.sheets.set([["Orders!B2", [[""]]]]);
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.equal(rows.size, 0);
  assert.equal(events.size, 0);
});

test("bad rows are marked with a reason and pasted copies get their own id", async () => {
  const m = sheetWith(order, ["", "SOL", "short", 2], ["", "SOL", "buy", 500, 58, 47_000, 47_000.05, "sign"]);
  const { relay, rows } = relayFake();
  await syncOrders(m.sheets, relay, null, wallet);
  assert.equal(m.cells.get("Orders!K3"), "refused");
  assert.match(String(m.cells.get("Orders!L3")), /side/);
  assert.equal(m.cells.get("Orders!L4"), "units above cap");

  await m.sheets.set([["Orders!A5", [[m.cells.get("Orders!A2")!, ...order.slice(1)]]]]);
  await syncOrders(m.sheets, relay, null, wallet);
  assert.notEqual(m.cells.get("Orders!A5"), m.cells.get("Orders!A2"));
  assert.equal(rows.size, 2);
});

test("a signed row survives deletion from the sheet, and rows from elsewhere are left alone", async () => {
  const m = sheetWith(order);
  const { relay, rows } = relayFake();
  const { cal, events } = calFake();
  await syncOrders(m.sheets, relay, cal, wallet);
  rows.get(String(m.cells.get("Orders!A2"))).status = "signed";
  rows.set("ffffffffffff", { id: "ffffffffffff", status: "pending", link: "x", fill: null });
  await m.sheets.set([["Orders!B2", [[""]]]]);
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.equal(rows.size, 2);
  assert.equal(events.size, 1);
});

test("the fill estimate rounds against the row, never for it", () => {
  const day = (t: number) => t / 86_400_000 + 25_569;
  const row = (side: string, limit: number, hours: number): Cell[] => ["", "SOL", side, 1, limit, day(hours * 3_600_000)];
  const at = (side: string, limit: number, hours: number) => fillEstimate(row(side, limit, hours), 100, 0);
  assert.equal(at("buy", 102, 24), at("sell", 98, 20));
  assert.ok(Number(at("buy", 102, 24)) < Number(at("buy", 102, 1)));
  assert.equal(at("buy", 101.5, 24), at("buy", 101, 24));
  assert.equal(at("buy", 99, 24), "");
  assert.equal(at("buy", 102, 100), "");
});

test("a signed or filled row the relay does not know is never put again, and keeps its event", async () => {
  for (const status of ["signed", "sent", "filled", "missed", "cancelled"]) {
    const m = sheetWith(order);
    const { cal, events } = calFake();
    const first = relayFake();
    await syncOrders(m.sheets, first.relay, cal, wallet);
    first.rows.get(String(m.cells.get("Orders!A2"))).status = status;
    await syncOrders(m.sheets, first.relay, cal, wallet);

    const other = relayFake();
    await syncOrders(m.sheets, other.relay, cal, wallet);
    await syncOrders(m.sheets, other.relay, cal, wallet);
    assert.equal(other.rows.size, 0);
    assert.equal(m.cells.get("Orders!K2"), status);
    assert.equal(m.cells.get("Orders!L2"), "unknown to this relay");
    assert.equal(events.size, 1);
  }
});

test("editing a signed row keeps its status, so no other relay takes it as new", async () => {
  const m = sheetWith(order);
  const first = relayFake();
  await syncOrders(m.sheets, first.relay, null, wallet);
  first.rows.get(String(m.cells.get("Orders!A2"))).status = "signed";
  await m.sheets.set([["Orders!D2", [[3]]]]);
  await syncOrders(m.sheets, first.relay, null, wallet);
  assert.equal(m.cells.get("Orders!K2"), "signed");
  assert.match(String(m.cells.get("Orders!L2")), /^signed/);

  const other = relayFake();
  await syncOrders(m.sheets, other.relay, null, wallet);
  assert.equal(other.rows.size, 0);
});

test("hidden links: the sheet says where to open, the event still carries the link", async () => {
  const m = sheetWith(order, ["", "SOL", "buy", 1, 58, 47_000, 47_000.005, "sign"]);
  const first = relayFake();
  const { cal, events } = calFake();
  const run = (relay: Relay) => syncOrders(m.sheets, relay, cal, wallet, {}, true);
  await run(first.relay);
  const id = String(m.cells.get("Orders!A2"));
  assert.equal(m.cells.get("Orders!M2"), "open from your calendar");
  assert.match(String(m.cells.get("Orders!M3")), /^hidden/);
  assert.equal([...events.values()][0].description, `https://relay.example/r/${id}`);
  assert.ok(![...m.cells.values()].some((v) => String(v).includes("relay.example/r/")));

  first.rows.get(id).status = "filled";
  await run(first.relay);
  await run(relayFake().relay);
  assert.equal(events.size, 1);
  assert.equal([...events.values()][0].description, `https://relay.example/r/${id}`);
});

test("only https links reach the sheet and calendar; rows sorted mid-tick are left for the next one", async () => {
  const m = sheetWith(order);
  const bad = relayFake();
  const { cal, events } = calFake();
  await syncOrders(m.sheets, async (...a) => {
    const got = await bad.relay(...a);
    return a[1] === "PUT" ? { ...got, link: "javascript:alert(1)" } : got;
  }, cal, wallet);
  assert.equal(m.cells.get("Orders!M2"), "");
  assert.equal(safeLink("http://evil.example/x"), "");
  assert.equal(safeLink("http://localhost:8787/r/x"), "http://localhost:8787/r/x");

  const two = sheetWith(order, ["", "BTC", "buy", 1, 90_000, 47_000, 47_000.05, "sign"]);
  const { relay } = relayFake();
  await syncOrders(two.sheets, async (...a) => {
    // the user sorts the rows while the relay is answering
    if (a[1] === "PUT") await two.sheets.set([["Orders!B2", [["BTC"]]], ["Orders!B3", [["SOL"]]]]);
    return relay(...a);
  }, null, wallet);
  assert.equal(two.cells.get("Orders!K2"), undefined);
});

test("a bad token or a plain-http relay is refused without quoting either", () => {
  assert.throws(() => relayClient("https://r.example", "abc\ndef"), (e: Error) => !e.message.includes("abc"));
  assert.throws(() => relayClient("http://r.example", "t".repeat(32)), /https/);
  relayClient("http://localhost:8787", " " + "t".repeat(32) + "\n");
});

test("a 409 keeps the row and its event, says why, and is asked again", async () => {
  for (const reason of ["just offered for signing, try again shortly", "get this row's deposit back first"]) {
    const m = sheetWith(order);
    const { relay, rows } = relayFake();
    const { cal, events } = calFake();
    let busy = false;
    const gate: Relay = async (path, method, body) => {
      if (busy && method) if (method !== "GET") throw new ApiError(409, reason);
      return relay(path, method, body);
    };
    await syncOrders(m.sheets, gate, cal, wallet);
    const id = String(m.cells.get("Orders!A2"));

    busy = true;
    await m.sheets.set([["Orders!D2", [[3]]]]);
    await syncOrders(m.sheets, gate, cal, wallet);
    assert.equal(m.cells.get("Orders!K2"), "pending");
    assert.match(String(m.cells.get("Orders!L2")), new RegExp(`^${reason}.*previous version`));

    await m.sheets.set([["Orders!B2", [[""]]]]);
    await syncOrders(m.sheets, gate, cal, wallet);
    assert.equal(rows.size, 1);
    assert.equal(events.size, 1);
    assert.ok(String(m.cells.get("Settings!C2")).includes(`${id} was removed here but the relay still holds it: ${reason}`));

    busy = false;
    await syncOrders(m.sheets, gate, cal, wallet);
    assert.equal(rows.size, 0);
    assert.equal(events.size, 0);
    assert.equal(m.cells.get("Settings!C2"), "");
  }
});

test("a row that ran without a read fill says so, links its account and is never put again", async () => {
  const m = sheetWith(order);
  const first = relayFake();
  const { cal, events } = calFake();
  await syncOrders(m.sheets, first.relay, cal, wallet);
  Object.assign(first.rows.get(String(m.cells.get("Orders!A2"))), { status: "missed", ran: true, account: wallet });
  const explorer = `https://explorer.solana.com/address/${wallet}?cluster=devnet`;
  await syncOrders(m.sheets, first.relay, cal, wallet, {}, true);
  assert.equal(m.cells.get("Orders!K2"), "ran on chain, fill not read");
  assert.equal(m.cells.get("Orders!M2"), "open from your calendar");
  assert.equal(m.cells.get("Orders!Q2"), explorer);
  assert.equal(m.cells.get("Orders!S2"), "");
  assert.equal([...events.values()][0].location, "Caltab · done");
  assert.ok([...events.values()][0].description.endsWith(explorer));

  const other = relayFake();
  await syncOrders(m.sheets, other.relay, cal, wallet);
  assert.equal(other.rows.size, 0);
  assert.equal(events.size, 1);
});

test("an order drafted by the owner's AI is written in once, labelled, and not put again", async () => {
  const m = sheetWith(order);
  const { relay, rows, calls } = relayFake();
  const { cal, events } = calFake();
  const draft = { id: "a1a1a1a1a1a1", status: "pending", link: "https://relay.example/r/a1", fill: null, source: "agent", wallet, market: "BTC", side: "sell", units: 0.01, limitPrice: 90_000, notBefore: 1_800_000_000_000, notAfter: 1_800_003_600_000, reduceOnly: false };
  rows.set(draft.id, draft);
  rows.set("b2b2b2b2b2b2", { ...draft, id: "b2b2b2b2b2b2", wallet: "11111111111111111111111111111111" });
  await syncOrders(m.sheets, relay, cal, wallet);
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.deepEqual(["A3", "B3", "C3", "H3", "K3", "T3"].map((c) => m.cells.get(`Orders!${c}`)), [draft.id, "BTC", "sell", "sign", "pending", "drafted by your AI"]);
  assert.equal(m.cells.get("Orders!A4"), "");
  assert.equal(calls.filter((c) => c === "PUT").length, 1, "only the typed row");
  assert.equal(events.size, 2);

  await m.sheets.set([["Orders!B3", [[""]]]]);
  await syncOrders(m.sheets, relay, cal, wallet);
  await syncOrders(m.sheets, relay, cal, wallet);
  assert.equal(rows.has(draft.id), false);
  assert.equal(m.cells.get("Orders!B3"), "");
});

test("a quick-button row is sent as tap, under either spelling", () => {
  const row = (mode: string): Cell[] => ["", "SOL", "buy", 1, 58, 47_000, 47_000.05, mode];
  for (const mode of ["tap", "tap (quick button)"]) assert.equal((parse(row(mode), wallet) as { mode: string }).mode, "tap");
  assert.match(String(parse(row("quick"), wallet)), /tap/);
});

test("changing the first wallet moves no existing order; new rows are for the new one", async () => {
  const phone = "9pFTTaZG2fUyrpobm8DwMn2TrK8a6vcXqP5GivGeavTX";
  const m = sheetWith(order);
  const { relay, rows, calls } = relayFake();
  await syncOrders(m.sheets, relay, null, wallet);
  const sent: string[] = [];
  const spy: Relay = (path, method, body: any) => (body && sent.push(body.wallet), relay(path, method, body));
  await syncOrders(m.sheets, spy, null, phone);
  assert.deepEqual(sent, []);
  assert.equal(m.cells.get("Orders!L2"), "");

  await m.sheets.set([["Orders!D2", [[3]]], ["Orders!A3", [order]]]);
  await syncOrders(m.sheets, spy, null, phone);
  assert.deepEqual(sent, [wallet, phone]);
});
