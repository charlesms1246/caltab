// A Notion data source as one more place to write orders. Only the owner's words count: the
// owner must have created the page and written what is in it. Ticking "Create" drafts a pending
// Orders row; status and links are written back.
import { LAYOUT as L } from "../template/template.ts";
import type { Cell, Sheets, Write } from "./google.ts";
import { parseIntent, understand, type Order, type StopWords } from "./intent.ts";
import { intentId, orderRow } from "./intents.ts";
import { safeLink, type Relay } from "./orders.ts";
import { holding, placeStop, readStop, readStops, shownStop, stopRef } from "./stops.ts";
import { testnetPositions } from "./recurring.ts";

export type Notion = ReturnType<typeof notion>;

export type Call = (method: string, path: string, body?: unknown) => Promise<any>;

// not node:timers: this file is also bundled for the Excel add-in
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The API, at most `pace` ms apart (the limit is about 3 a second), waiting as told when it says to. */
export function client(token: string, send: typeof fetch = fetch, pace = 350, wait: (ms: number) => Promise<unknown> = sleep): Call {
  const secret = token.trim();
  // checked here without quoting it: fetch would put a bad header value into its error
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new Error("NOTION_TOKEN has characters a header cannot carry");
  let next = 0;
  return async (method, path, body) => {
    for (let tries = 0; ; tries++) {
      const now = Date.now();
      const at = Math.max(next, now);
      next = at + pace;
      if (at > now) await wait(at - now);
      const res = await send(`https://api.notion.com/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${secret}`, "notion-version": "2026-12-01", "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return res.json();
      // refused for pace or load, so nothing was written and it is safe to send again
      if ((res.status !== 429 && res.status !== 529) || tries >= 3) throw new Error(`notion ${res.status}`);
      await wait(Math.min(Number(res.headers.get("retry-after")) || 1, 60) * 1000);
    }
  };
}

/**
 * Queries a data source asking for every column it has: unnamed ones do not come back. The names are
 * read from its schema, again after a few minutes, or at once when a renamed one is refused.
 */
export function querier(call: Call, keep = 5 * 60_000) {
  const read = new Map<string, { names: string; at: number }>();
  return async (source: string, body: object) => {
    for (let again = false; ; again = true) {
      let known = read.get(source);
      if (!known || Date.now() - known.at >= keep) {
        const { properties } = await call("GET", `/data_sources/${source}`);
        known = { names: Object.keys(properties).map((name) => `filter_properties=${encodeURIComponent(name)}`).join("&"), at: Date.now() };
        read.set(source, known);
      }
      try {
        return await call("POST", `/data_sources/${source}/query?${known.names}`, body);
      } catch (e) {
        if (again || (e as Error).message !== "notion 400") throw e;
        read.delete(source);
      }
    }
  };
}

export function notion(token: string, dataSource: string, owner: string, send: typeof fetch = fetch) {
  const call = client(token, send);
  const query = querier(call);
  let bot = "";
  return {
    owner,
    me: async () => (bot ||= (await call("GET", "/users/me")).id),
    // shortcut: the 100 most recently edited pages, page through when someone keeps more open
    pages: async (): Promise<any[]> =>
      (await query(encodeURIComponent(dataSource), { page_size: 100, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] })).results,
    update: (page: string, properties: object) => call("PATCH", `/pages/${page}`, { properties }),
  };
}

const text = (p: any) => (p?.title ?? p?.rich_text ?? []).map((t: any) => t.plain_text).join("");
const rich = (value: string) => ({ rich_text: value ? [{ text: { content: value.slice(0, 2000) } }] : [] });

export async function notionIntents(s: Sheets, relay: Relay, n: Notion, wallet: string, network: string, state: any, now: number, ordersOn: "devnet" | "mainnet" = "devnet") {
  const [orders, stored] = await s.get([L.orderStatus, L.notionSeen]);
  // per page: the words and date last written by the owner
  const seen: Record<string, string> = JSON.parse(String(stored[0]?.[0] || "{}"));
  const before = JSON.stringify(seen);
  const rows = Array.from({ length: 100 }, (_, i) => orders[i] ?? []);
  const bot = await n.me();
  const position = testnetPositions(relay, wallet, network, state);
  const writes: Write[] = [];
  const updates: [string, object][] = [];

  const pages = await n.pages();
  const stops = await readStops(relay, pages.some((page) => stopRef(text(page.properties["Row id"]))));
  for (const page of pages) {
    const p = page.properties;
    const words = text(p.Intent).trim();
    if (!words || page.created_by?.id !== n.owner) continue;
    const date = p.When?.date;
    const hash = intentId(words, date?.start ?? "", date?.end ?? "");
    // our own write-backs make us the last editor; then only unchanged words are still the owner's
    if (page.last_edited_by?.id === n.owner) seen[page.id] = hash;
    else if (page.last_edited_by?.id !== bot || seen[page.id] !== hash) continue;

    const id = text(p["Row id"]);
    const set: Record<string, any> = {};
    const say = (name: "Readback" | "Status" | "Row id", value: string) => {
      if (text(p[name]) !== value) set[name] = rich(value);
    };
    const link = (name: "Sign link" | "Tx", cell: Cell | undefined) => {
      const url = safeLink(cell) || null;
      if ((p[name]?.url ?? null) !== url) set[name] = { url };
    };

    const held = stopRef(id);
    if (held && (p.Create?.checkbox !== true || !stops)) {
      const there = stops?.get(held);
      if (there) {
        const shown = shownStop(there);
        say("Readback", shown.readback);
        say("Status", shown.status);
        link("Sign link", shown.link);
        link("Tx", shown.tx);
      } else if (stops && /^(placing|not )/.test(text(p.Status))) {
        say("Status", "not made: tick Create again");
        say("Row id", "");
      } else if (stops) say("Status", "unknown to this relay");
    } else if (id && p.Create?.checkbox !== true) {
      const row = rows.find((r) => r[0] === id && r[1]);
      say("Status", row ? String(row[10] || "drafted") : "removed");
      if (row) {
        link("Sign link", row[12]);
        link("Tx", row[16]);
      }
    } else {
      let order: Order | undefined;
      let stop: StopWords | undefined;
      let readback = "";
      try {
        const from = date?.start?.includes("T") ? Date.parse(date.start) : undefined;
        if (date && from === undefined) readback = "[NEEDS FIX] give the date a time of day";
        else {
          const window = from === undefined ? undefined : { from, to: date.end ? Date.parse(date.end) : from + 3_600_000 };
          const parsed = parseIntent(words, { now, markets: Object.keys(state.markets), window, priceOptional: true });
          if ("ignore" in parsed) continue;
          const got = "stop" in parsed ? readStop(parsed.stop, state.markets, ordersOn) :  "fix" in parsed ? parsed : await understand(parsed, state, position);
          if ("fix" in got) readback = `[NEEDS FIX] ${got.fix}`;
          else if ("stop" in parsed) [readback, stop] = [got.readback!, parsed.stop];
          else readback = (order = got as Order).readback;
        }
      } catch (e) {
        readback = `[NEEDS FIX] ${(e as Error).message}`;
      }
      say("Readback", readback);
      if (p.Create?.checkbox === true && holding(stops?.get(held)) && !stop) {
        say("Status", `not changed: this page holds a stop that is ${stops!.get(held).status}; use another page`);
        set.Create = { checkbox: false };
      } else if (p.Create?.checkbox === true && stop && wallet) {
        // the tick is cleared and the stop named before it is offered, so a failure cannot make a second one
        const name = async (ref: string) => {
          await n.update(page.id, { "Row id": rich(ref), Status: rich("placing"), Create: { checkbox: false } });
          p["Row id"] = { rich_text: [{ plain_text: ref }] };
          p.Status = { rich_text: [{ plain_text: "placing" }] };
        };
        const made = await placeStop(relay, held, intentId("notion", "stop", page.id, Math.floor(now / 60_000)), stop, wallet, "notion", name)
          .catch((e) => ({ ref: stopRef(text(p["Row id"])), status: `not sure it was made: ${(e as Error).message}`, readback: undefined, link: "", tx: "" }));
        say("Readback", made.readback ?? readback);
        say("Status", made.status);
        say("Row id", made.ref && `stop-${made.ref}`);
        link("Sign link", made.link);
        link("Tx", made.tx);
        set.Create = { checkbox: false };
      } else if (p.Create?.checkbox === true) {
        const slot = rows.findIndex((r) => !r[1]);
        if (order && wallet && slot >= 0) {
          const row = intentId("notion", page.id, order.from);
          if (!rows.some((r) => r[0] === row)) {
            rows[slot] = orderRow(row, order, "notion");
            writes.push([`Orders!A${slot + 2}:T${slot + 2}`, [rows[slot]]]);
          }
          say("Row id", row);
          say("Status", "drafted");
        } else say("Status", !order && !stop ? "needs fix" : wallet ? "Orders tab is full" : "set the wallet in Settings");
        set.Create = { checkbox: false };
      }
    }
    if (Object.keys(set).length) updates.push([page.id, set]);
  }

  if (JSON.stringify(seen) !== before) writes.push([L.notionSeen, [[JSON.stringify(seen)]]]);
  // pages first: a page still ticked after its row was written would make a second order next time
  // (a time left open is read afresh). A row that then fails to be written shows as "removed".
  for (const [page, properties] of updates) await n.update(page, properties);
  if (writes.length) await s.set(writes);
}
