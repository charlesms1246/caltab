// Hosted mode: one worker serving many owners. The relay lists their connections; each is served only
// while it carries its one-time code, and nothing is written to it before the code matches.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, constants, privateDecrypt } from "node:crypto";
import { calendar, TAKEN, type Calendar } from "./calendar.ts";
import { api, oneTick, sheets, type Sheets } from "./google.ts";
import { idScope } from "./intents.ts";
import { client, type Call } from "./notion.ts";
import { notionSurface, setupNotion } from "./notion-surface.ts";
import type { Relay } from "./orders-core.ts";
import { holding } from "./stops.ts";
import { relayClient } from "./relay.ts";
import { runSurface } from "./runner.ts";
import { ensure } from "./setup.ts";
import { snapshot } from "./snapshot.ts";
import type { Prefs } from "./surface.ts";
import { tick } from "./sync.ts";

export type Connection = {
  id: string;
  tenant: string;
  kind: "sheet" | "calendar" | "notion";
  ref: string;
  code: string;
  nextAt?: number | null;
  lastTickAt?: number | null;
  tokenBox?: string;
};

const ACTIVE_MS = 60_000;
const IDLE_MS = 5 * 60_000;
const LONGEST_WAIT_MS = 30 * 60_000;
const OPEN = ["pending", "signed", "sent"];

class NotProven extends Error {}
class Taken extends Error {}

const serving = new AsyncLocalStorage<string>();
idScope.get = () => serving.getStore() ?? "";

export type Deps = {
  /** lists every owner's connections: asked with no tenant */
  registry: Relay;
  relayFor(tenant: string): Relay;
  sheets(ref: string): Sheets;
  /** `owner` is who proved the calendar, the only person whose event titles are read as orders */
  calendar(ref: string, key: string, owner: string, provedAfter: number): Calendar;
  events(calendarId: string, query: string): Promise<any[]>;
  notion(connection: Connection): Call;
  /** runs one proven sheet, or one proven Notion page */
  runSheet(s: Sheets, relay: Relay, cal: Calendar | null, ref: string): Promise<void>;
  runNotion(c: Connection, call: Call, owner: string, relay: Relay, cal: Calendar | null): Promise<void>;
  now(): number;
};

const line = (code: string) => `Caltab code ${code}`;

/** When each calendar's proof event was made: markers of other setups from before it are history. */
const provedAt = new Map<string, number>();

/** Who proved it ("" for a sheet, where editing it is the proof). Throws NotProven. */
async function prove(d: Deps, c: Connection): Promise<string> {
  if (c.kind === "sheet") {
    // a missing tab is a 400 from Google, which is also "not there yet"
    const [cell] = await d.sheets(c.ref).get(["'Caltab code'!A1"]).catch((e) => (e.status === 400 ? [[]] : Promise.reject(e)));
    if (String(cell[0]?.[0] ?? "").trim() !== c.code) throw new NotProven(`add a tab named "Caltab code" and put ${c.code} in A1`);
    return "";
  }
  if (c.kind === "calendar") {
    const found = (await d.events(c.ref, line(c.code))).find(
      // an invitation from outside also lands in a calendar: only one made on this calendar counts
      (e) => e.summary?.trim() === line(c.code) && e.status !== "cancelled" && e.organizer?.self === true && !e.attendees?.length && e.creator?.email,
    );
    if (!found) throw new NotProven(`create an event titled "${line(c.code)}" in this calendar`);
    provedAt.set(c.id, Date.parse(found.created ?? "") || 0);
    return found.creator.email;
  }
  const call = d.notion(c);
  const { results } = await call("GET", `/blocks/${encodeURIComponent(c.ref)}/children?page_size=100`);
  const found = results.find((b: any) => {
    const text = (b[b.type]?.rich_text ?? []).map((t: any) => t.plain_text).join("").trim();
    return text === line(c.code) && b.created_by?.id && b.created_by.id === b.last_edited_by?.id;
  });
  if (!found) throw new NotProven(`add the line "${line(c.code)}" near the top of the page`);
  return found.created_by.id;
}

/** What the dashboard may show: never an upstream body, which can quote cells. */
export function shown(e: any): string {
  if (e instanceof NotProven) return e.message;
  if (e instanceof Taken) return "another account already serves this document: remove it there first";
  const message = String(e?.message ?? "");
  if (message.startsWith("the sheet already has its own tab")) return message.slice(0, 300);
  if (e?.status === 403 || e?.status === 404 || /^notion 40[134]$/.test(message)) return "cannot open it: check that it is shared with Caltab, with edit rights";
  if (e?.status === 429 || message === "notion 429") return "the service's quota is used up for now; it is retried";
  return `refresh failed${e?.status ? ` (${e.status})` : ""}; it is retried`;
}

// Google allows one account 60 reads and 60 writes a minute, over all the sheets it serves.
const PER_MINUTE = 55;
const A_SHEET = 10; // what a sheet's refresh is taken to cost until it has run

export function fleet(d: Deps, { concurrency = 4, budgetMs = 50_000 } = {}) {
  const busy = new Set<string>(); // tenants still running: two ticks of one sheet would flip the same cell
  const failures = new Map<string, number>();
  const reads: number[] = []; // when each call was made
  const writes: number[] = [];
  let underWay = 0; // sheets started and not yet finished
  const spent = (log: number[]) => {
    while (log.length && log[0] <= d.now() - 60_000) log.shift();
    return log.length;
  };
  const counted = (s: Sheets): Sheets => {
    const read = () => reads.push(d.now());
    const write = () => writes.push(d.now());
    return {
      get: (ranges, render) => (read(), s.get(ranges, render)),
      meta: (fields) => (read(), s.meta(fields)),
      set: (data, input) => (write(), s.set(data, input)),
      clear: (ranges) => (write(), s.clear(ranges)),
      update: (requests) => (write(), s.update(requests)),
    };
  };
  const used = () => Math.max(spent(reads), spent(writes)) + underWay * A_SHEET + A_SHEET > PER_MINUTE;

  async function serveTenant(tenant: string, list: Connection[]) {
    const relay = d.relayFor(tenant);
    const proven = new Map<Connection, string>();
    const errors = new Map<Connection, string>();
    const attempt = async (c: Connection, work: () => Promise<void>) => {
      try {
        await work();
      } catch (e) {
        errors.set(c, shown(e));
        // the id only: messages can carry what the owner typed
        console.error(`connection ${c.id}: ${e instanceof NotProven ? "not proven" : ((e as any)?.status ?? "failed")}`);
      }
    };
    // the proof's read counts against the minute's allowance too
    const proving = { ...d, sheets: (ref: string) => counted(d.sheets(ref)) };
    for (const c of list) await attempt(c, async () => void proven.set(c, await prove(proving, c)));

    // the relay refuses a second owner of the same thing, who is then not served
    const claimed: [Connection, string][] = [];
    for (const [c, owner] of proven)
      await attempt(c, async () => {
        await relay(`/v1/connections/${c.id}`, "PUT", { status: "active", ...(owner && { owner }) }).catch((e) => Promise.reject(e.status === 409 ? new Taken() : e));
        claimed.push([c, owner]);
      });

    const of = (kind: Connection["kind"]) => claimed.filter(([c]) => c.kind === kind);
    const [cal] = of("calendar");
    const workspaces = [...of("sheet"), ...of("notion")];
    // one calendar serves one workspace, the first: two would remove each other's events
    for (const [i, [c, owner]] of workspaces.entries())
      await attempt(c, async () => {
        let events = i === 0 && cal ? d.calendar(cal[0].ref, c.ref, cal[1], provedAt.get(cal![0].id) ?? 0) : null;
        // another setup on this calendar: it is not used, and the dashboard says so
        if (events && (await events.taken?.().catch(() => false))) {
          errors.set(cal![0], TAKEN);
          events = null;
        }
        // each order says which connection it came through
        const through: Relay = (path, method, body) => relay(path, method, method === "PUT" && path.startsWith("/v1/rows/") ? { ...(body as object), connection: c.id } : body);
        if (c.kind === "sheet") await d.runSheet(snapshot(oneTick(counted(d.sheets(c.ref)))), through, events, c.ref);
        else await d.runNotion(c, d.notion(c), owner, through, events);
      });
    if (cal && !workspaces.length) errors.set(cal[0], "connected; it needs a sheet or a Notion page to work with");

    const active = await relay("/v1/rows").then((r) => r.rows.some((x: any) => OPEN.includes(x.status)), () => false) || await relay("/v1/stops").then((r) => r.stops.some(holding)).catch(() => false);
    const now = d.now();
    for (const c of list) {
      const error = errors.get(c) ?? "";
      const failed = error && !(cal?.[0] === c && !workspaces.length);
      const count = failed ? (failures.get(c.id) ?? 0) + 1 : 0;
      failures.set(c.id, count);
      // waiting for a code is retried every minute; other failures back off
      const unproven = !claimed.some(([x]) => x === c);
      const wait = count ? (unproven && count < 30 ? ACTIVE_MS : Math.min(ACTIVE_MS * 2 ** (count - 1), LONGEST_WAIT_MS)) : active ? ACTIVE_MS : IDLE_MS;
      await relay(`/v1/connections/${c.id}`, "PUT", {
        status: unproven ? "pending" : failed ? "error" : "active",
        lastTickAt: now,
        // a little early, so a tick that comes once a minute is not skipped by seconds
        nextAt: now + wait - 5_000,
        error,
      }).catch((e) => e.status === 404 || console.error(`connection ${c.id}: status not saved`));
    }
  }

  return async function run() {
    const { connections } = (await d.registry("/v1/connections")) as { connections: Connection[] };
    const tenants = new Map<string, Connection[]>();
    for (const c of connections) tenants.set(c.tenant, [...(tenants.get(c.tenant) ?? []), c]);
    const now = d.now();
    const oldest = (list: Connection[]) => Math.min(...list.map((c) => c.lastTickAt ?? 0));
    const due = [...tenants]
      .filter(([tenant, list]) => !busy.has(tenant) && list.some((c) => (c.nextAt ?? 0) <= now))
      .sort((a, b) => oldest(a[1]) - oldest(b[1]));

    const started = Date.now();
    // what does not start in time is served first next minute
    const lane = async () => {
      for (let next = due.shift(); next && Date.now() - started < budgetMs; next = due.shift()) {
        const [tenant, list] = next;
        const sheet = list.some((c) => c.kind === "sheet");
        // left due and unticked, so it is among the first next minute
        if (sheet && used()) continue;
        if (sheet) underWay++;
        busy.add(tenant);
        const work = serving.run(tenant, () => serveTenant(tenant, list))
          .catch(() => console.error("a tenant's refresh failed"))
          .finally(() => {
            busy.delete(tenant);
            if (sheet) underWay--;
          });
        // a stuck one gives up its lane, and stays busy until it ends
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([work, new Promise((done) => (timer = setTimeout(done, budgetMs)))]);
        clearTimeout(timer);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, lane));
  };
}

/** The Notion token as the dashboard sealed it to this worker's public key. */
export const openBox = (box: string, privateKey: string) =>
  privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(box, "base64")).toString("utf8");

/** The dashboard's settings; unreadable means the defaults: testnet, nothing shared. */
export const prefsOf = (relay: Relay): Promise<Prefs | undefined> => relay("/v1/settings").catch(() => undefined);

/** Uses what was made for `key` before, and forgets it when the use fails: it may no longer be true. */
export async function kept<T>(store: Map<string, T>, key: string, make: () => Promise<T>, use: (value: T) => Promise<void>) {
  let value = store.get(key);
  if (value === undefined) store.set(key, (value = await make()));
  try {
    await use(value);
  } catch (e) {
    store.delete(key);
    throw e;
  }
}

export function realDeps(relayUrl: string, token: string, boxKey: string): Deps {
  const calls = new Map<string, Call>(); // one pacer per token
  // finding and checking the databases takes a dozen calls, so it is done once per connection
  const databases = new Map<string, Awaited<ReturnType<typeof setupNotion>>>();
  const notionCall = (c: Connection) => {
    if (!boxKey || !c.tokenBox) throw new Error("no Notion token for this connection");
    let call = calls.get(c.tokenBox);
    if (!call) calls.set(c.tokenBox, (call = client(openBox(c.tokenBox, boxKey))));
    return call;
  };
  return {
    registry: relayClient(relayUrl, token),
    relayFor: (tenant) => relayClient(relayUrl, token, { "x-tenant": tenant }),
    sheets,
    calendar: (ref, key, owner, after) => calendar(ref, key, undefined, owner, after),
    events: async (id, q) =>
      (await api("GET", `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(id)}/events?q=${encodeURIComponent(q)}&singleEvents=true&maxResults=20`)).items,
    notion: notionCall,
    async runSheet(s, relay, cal, ref) {
      await ensure(s);
      await tick(s, relay, cal, false, `https://docs.google.com/spreadsheets/d/${ref}`, null, "sheet", await prefsOf(relay));
    },
    async runNotion(c, call, owner, relay, cal) {
      // stable across restarts, and different for every owner's page
      const secret = createHmac("sha256", boxKey).update(`caltab-notion-mark:${c.tenant}:${c.ref}`).digest("base64url");
      await kept(databases, c.id, () => setupNotion(call, c.ref, secret), async (sources) =>
        void (await runSurface(notionSurface(call, sources, owner, secret, await prefsOf(relay)), relay, cal, Date.now())));
    },
    now: Date.now,
  };
}
