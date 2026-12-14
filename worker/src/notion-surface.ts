// Notion as the whole workspace: databases under one page the owner shares. The core computes; this
// reads the owner's input and shows results. Anyone else's words are never read as the owner's: an
// item counts only if the owner wrote it last, or the worker did and its signed mark still matches.
import { createHash } from "node:crypto";
import { querier, type Call } from "./notion.ts";
import { MemoryRejected, ownerMark, type Answer, type Intent, type ModelCell, type Prefs, type Published, type RecurringLine, type Surface, type WatchSpec } from "./surface.ts";

const text = (content: string) => (content ? [{ text: { content: content.slice(0, 2000) } }] : []);
const title = (v: string) => ({ title: text(v) });
const rich = (v: string) => ({ rich_text: text(v) });
// as many 2000-character parts as it takes; reading joins them again
const long = (v: string) => ({ rich_text: (v.match(/[\s\S]{1,2000}/g) ?? []).flatMap(text) });
const number = (v: number | null | undefined) => ({ number: v ?? null });
const checkbox = (v: boolean) => ({ checkbox: v });
const url = (v: string) => ({ url: /^https:\/\/|^http:\/\/localhost[:/]/.test(v) ? v : null });
const date = (from: number | null, to?: number) => ({ date: from === null ? null : { start: new Date(from).toISOString(), ...(to && { end: new Date(to).toISOString() }) } });

// one comparable value for what was read and for what would be written
function plain(p: any): unknown {
  if (!p) return null;
  const words = p.title ?? p.rich_text;
  if (words) return words.map((t: any) => t.plain_text ?? t.text.content).join("");
  if ("number" in p) return p.number;
  if ("checkbox" in p) return p.checkbox;
  if ("url" in p) return p.url;
  if ("select" in p) return p.select?.name ?? null;
  if ("date" in p) return p.date ? `${Date.parse(p.date.start)}/${p.date.end ? Date.parse(p.date.end) : ""}` : null;
  return null;
}
const str = (p: any) => String(plain(p) ?? "");

const NAME = { Name: { title: {} } };
const num = { number: {} };
const words = { rich_text: {} };
const options = (...names: string[]) => ({ select: { options: names.map((name) => ({ name })) } });
const ORDERS = "Caltab orders";
/** How long a setup's claim on a page holds without being renewed (it renews at every full refresh). */
const LEASE_MS = 20 * 60_000;
export const PAGE_TAKEN = "this page is already served by another Caltab setup: it is left alone until that one has been quiet for 20 minutes. Two setups under different Notion integrations are told apart only if the integration may read users. If someone else's integration holds this page, remove their access to it and delete the 'Caltab served by' line";
const SCHEMA: Record<string, Record<string, object>> = {
  Settings: { ...NAME, Value: words, "In use": words, Mark: words },
  Model: { ...NAME, Value: num, Formula: words, Role: options("driver", "line", "target", "hedge"), Market: words, Kind: options("binary", "continuous"), Bump: num, Computed: num, Problem: words, Mark: words },
  Markets: { ...NAME, Mark: num, Index: num, "Funding %": num, "Next funding": { date: {} } },
  Positions: { ...NAME, Wallet: words, Subaccount: num, Size: num, Entry: num, Mark: num, "Unrealized PnL": num, Liquidation: num },
  Hedges: { ...NAME, Market: words, Swing: num, Units: num, Notional: num, "Average fill": num, Residual: num, Status: words, Place: { checkbox: {} }, "Row id": words },
  Policy: { ...NAME, "Per order USD": num, "Per day USD": num, "Used today USD": num, "Left today USD": num },
  Audit: { ...NAME, Verdict: words, Tx: { url: {} }, Memo: words },
  Recurring: {
    ...NAME, Market: words, Action: options("reduce", "buy", "sell", "target"), Amount: words, Every: options("daily", "mon", "tue", "wed", "thu", "fri", "sat", "sun"), "Time UTC": words,
    "Window minutes": num, "Create minutes before": num, "Limit %": num, Mode: options("sign", "presigned"), "Cap units": num, On: { checkbox: {} }, Guard: { checkbox: {} }, Status: words, Mark: words,
  },
  Watches: {
    ...NAME, Market: words, Condition: options("price_above", "price_below", "funding_above", "funding_below", "liq_below", "pm_yes_above", "pm_yes_below", "time"),
    Value: num, At: { date: {} }, Wallet: words, "Cooldown minutes": num, Paused: { checkbox: {} }, Note: words, Status: words, Mark: words,
  },
  [ORDERS]: { Intent: { title: {} }, When: { date: {} }, Create: { checkbox: {} }, Readback: words, Status: words, "Row id": words, "Sign link": { url: {} }, "Tx URL": { url: {} }, Mark: words },
};
export type Databases = Record<string, string>; // title -> data source id

/** Finds the databases under the shared page, making the missing ones; adds missing columns. */
export async function setupNotion(call: Call, page: string, secret: string): Promise<Databases> {
  const found: Record<string, string> = {};
  let cursor = "";
  do {
    const list = await call("GET", `/blocks/${encodeURIComponent(page)}/children?page_size=100${cursor && `&start_cursor=${encodeURIComponent(cursor)}`}`);
    for (const b of list.results) if (b.type === "child_database") found[b.child_database.title] ??= b.id;
    cursor = list.has_more ? list.next_cursor : "";
  } while (cursor);

  const sources: Databases = {};
  for (const [name, properties] of Object.entries(SCHEMA)) {
    if (!found[name]) {
      const made = await call("POST", "/databases", { parent: { type: "page_id", page_id: page }, title: text(name), initial_data_source: { properties } });
      sources[name] = made.data_sources[0].id;
    } else {
      sources[name] = (await call("GET", `/databases/${found[name]}`)).data_sources[0].id;
      const have = (await call("GET", `/data_sources/${sources[name]}`)).properties;
      const missing = Object.entries(properties).filter(([key, v]) => !have[key] && !("title" in v) && !(key === "Tx URL" && have.Tx)
        // in a database already marked by us, a missing "Row id" was renamed: an empty new one would hide that
        && !(name === ORDERS && key === "Row id" && have.Mark));
      if (missing.length) await call("PATCH", `/data_sources/${sources[name]}`, { properties: Object.fromEntries(missing) });
    }
  }
  // the two settings, marked so the empty values count until the owner types over them
  const query = querier(call);
  const have: string[] = [];
  let next = "";
  do {
    const list = await query(sources.Settings, { page_size: 100, ...(next && { start_cursor: next }) });
    have.push(...list.results.map((p: any) => str(p.properties.Name)));
    next = list.has_more ? list.next_cursor : "";
  } while (next);
  for (const [name, value] of [["Wallet", ""], ["Positions", ""], ["Share model values", ""], ["Private calendar", ""], ["Follow feed", ""], ["Orders network", ""]]) {
    if (have.includes(name)) continue;
    const made = await call("POST", "/pages", { parent: { type: "data_source_id", data_source_id: sources.Settings }, properties: { Name: title(name), Value: rich(value) } });
    await call("PATCH", `/pages/${made.id}`, { properties: { Mark: rich(ownerMark(secret, made.id, JSON.stringify([name, value]))) } });
  }
  return sources;
}

export function notionSurface(call: Call, sources: Databases, owner: string, secret: string, prefs?: Prefs): Surface {
  let me = "";
  const bot = async () => (me ||= (await call("GET", "/users/me")).id);

  const query = querier(call);
  async function pages(name: string): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | undefined;
    do {
      const list = await query(sources[name], { page_size: 100, ...(cursor && { start_cursor: cursor }) });
      all.push(...list.results);
      cursor = list.has_more ? list.next_cursor : undefined;
    } while (cursor);
    return all;
  }
  const make = (name: string, properties: object) => call("POST", "/pages", { parent: { type: "data_source_id", data_source_id: sources[name] }, properties });
  /**
   * Writes only the properties that differ. With `theirs`, the page is read again first and left alone
   * if it was edited meanwhile: our write would cover who did it.
   */
  async function change(page: any, properties: Record<string, object>, theirs?: string[]) {
    const differ = Object.entries(properties).filter(([key, v]) => plain(page.properties[key]) !== plain(v));
    if (!differ.length) return;
    if (theirs) {
      const now = await call("GET", `/pages/${page.id}`);
      if (now.last_edited_by?.id !== page.last_edited_by?.id || theirs.some((key) => plain(now.properties[key]) !== plain(page.properties[key]))) return;
    }
    const written = Object.fromEntries(differ);
    await call("PATCH", `/pages/${page.id}`, { properties: written });
    Object.assign(page.properties, written);
    page.last_edited_by = { id: await bot() };
  }
  const owners = async (page: any, mark: string) => page.last_edited_by?.id === owner || (page.last_edited_by?.id === (await bot()) && str(page.properties.Mark) === mark);

  /** A settings or model page, or an error naming it: a skipped line would give wrong numbers. */
  async function typed(kind: string, page: any, fields: (string | number | null)[]) {
    const mark = ownerMark(secret, page.id, JSON.stringify(fields));
    if (![owner, await bot()].includes(page.created_by?.id) || !(await owners(page, mark)))
      throw new Error(`Notion ${kind} "${fields[0]}" was last edited by someone else; edit it again yourself`);
    return mark;
  }

  // what an Orders page says, and the mark that would prove it
  const said = (page: any) => {
    const p = page.properties;
    const when = p.When?.date;
    const from = when ? Date.parse(when.start) : null;
    const window = from === null ? undefined : { from, to: when.end ? Date.parse(when.end) : from + 3_600_000 };
    const sentence = str(p.Intent).trim();
    return { sentence, window, dayOnly: Boolean(when) && !String(when.start).includes("T"), mark: ownerMark(secret, page.id, sentence, window) };
  };
  const mine = async (page: any) => page.created_by?.id === owner && (await owners(page, said(page).mark));
  // every write to the owner's page carries the mark, or our own edit would make their words a stranger's
  const answerPage = async (page: any, set: Record<string, object>) => {
    const p = page.properties;
    if ("Tx URL" in set && !p["Tx URL"] && p.Tx) (set.Tx = set["Tx URL"]), delete set["Tx URL"];
    if (Object.entries(set).every(([key, v]) => plain(p[key]) === plain(v))) return;
    await change(page, { ...set, ...(page.created_by?.id === owner && { Mark: rich(said(page).mark) }) }, ["Intent", "When", "Create", "Row id"]);
  };

  // without this column no page says which order it is, which must not look like the order was removed
  const unnamed = (list: any[]) => list.some((page) => !page.properties["Row id"]);

  const read = new Map<string, any>(); // intent pages returned by the last intents()
  const cells = new Map<string, { page: any; mark: string }>(); // model pages trusted by the last model()
  /** A line of the worker's own in Settings, which settings() ignores by name. */
  async function note(name: string, value?: string) {
    const page = (await pages("Settings")).find((p) => str(p.properties.Name) === name);
    if (value === undefined) return page ? str(page.properties.Value) : "";
    if (page) await change(page, { Value: long(value) });
    else if (value) await make("Settings", { Name: title(name), Value: long(value) });
    return value;
  }
  /**
   * Whether an editor is an integration: this one, or, where the integration may read users, any. A
   * setup under another integration (the hosted service beside one's own token) is then still seen.
   */
  const kinds = new Map<string, boolean>();
  async function byIntegration(id?: string) {
    if (!id) return false;
    if (id === (await bot())) return true;
    // an answer is kept, a failure is not: it may be only that users cannot be read yet
    if (!kinds.has(id)) {
      const user: any = await call("GET", `/users/${id}`).catch(() => null);
      if (!user) return false;
      kinds.set(id, user.type === "bot");
    }
    return kinds.get(id)!;
  }
  // who serves this page: a line each setup renews, which the other reads before it does anything
  const who = createHash("sha256").update(secret).digest("hex").slice(0, 12);
  const ticked = new Map<string, any>(); // hedge pages seen ticked by the last placements()
  const items = new Map<string, { page: any; mark: string; theirs: string[] }>(); // lines and watches last read

  /** The owner's pages of one database, each checked like a model cell. */
  async function owned(database: string, properties: string[], skipped?: { id: string; skipped: string }[], whenSet: string[] = []) {
    const out: { id: string; get: (name: string) => unknown }[] = [];
    for (const page of await pages(database)) {
      const values = properties.map((k) => plain(page.properties[k]) as string | number | null);
      if (values.every((v) => v === null || v === "" || (v as unknown) === false)) continue;
      // a later column is part of the mark only when set, so marks made before it existed still match,
      // and taking it off again is as much a change as putting it on
      values.push(...whenSet.map((k) => plain(page.properties[k]) as string | number | null).filter((v) => (v as unknown) === true));
      let mark: string;
      try {
        mark = await typed(database.toLowerCase(), page, values);
      } catch (e) {
        if (!skipped) throw e;
        skipped.push({ id: page.id, skipped: (e as Error).message });
        continue;
      }
      items.set(page.id, { page, mark, theirs: [...properties, ...whenSet] });
      out.push({ id: page.id, get: (name) => plain(page.properties[name]) });
    }
    return out;
  }

  /** Makes the database show exactly `rows`, keyed by `key`; only pages the worker made are removed. */
  async function mirror(name: string, rows: Record<string, object>[], key: (p: any) => string, remove = true) {
    const old = new Map<string, any>();
    for (const page of await pages(name)) old.set(key(page.properties), page);
    for (const row of rows) {
      const page = old.get(key(row));
      old.delete(key(row));
      if (!page) await make(name, row);
      // a hedge the owner has just ticked is left alone until it is read: our write would hide who ticked it
      else if (page.properties.Place?.checkbox !== true) await change(page, row);
    }
    for (const page of remove ? old.values() : [])
      if (page.created_by?.id === (await bot()) && page.properties.Place?.checkbox !== true) await call("PATCH", `/pages/${page.id}`, { in_trash: true });
  }

  let sharing: { page: any; mark: string; on: boolean } | undefined;
  return {
    name: "notion",

    async lease(now: number) {
      const line = (await pages("Settings")).find((p) => str(p.properties.Name) === "Caltab served by");
      // only this integration's own write is a claim: a person editing the line, or a time far ahead, is not
      const [other, at] = line && (await byIntegration(line.last_edited_by?.id)) ? str(line.properties.Value).split(" ") : [];
      if (other && other !== who && Number(at) <= now + 60_000 && now - Number(at) < LEASE_MS) {
        await note("Status", PAGE_TAKEN);
        return false;
      }
      await note("Caltab served by", `${who} ${now}`);
      return true;
    },

    async settings() {
      const values: Record<string, string> = {};
      const skipped: string[] = [];
      const left = new Set<string>();
      for (const page of await pages("Settings")) {
        const name = str(page.properties.Name);
        const value = str(page.properties.Value).trim();
        if (!["Wallet", "Positions", "Orders network", "Share model values", "Private calendar", "Follow feed"].includes(name)) continue;
        // one that is not proved the owner's is left out, so its default holds: that is the safe side
        // for every one of them, and the rest of the page still works
        try {
          const mark = await typed("setting", page, [name, value]);
          if (name === "Share model values") sharing = { page, mark, on: false };
          values[name] = value;
        } catch (e) {
          skipped.push((e as Error).message);
          left.add(name);
        }
      }
      // a setting left out falls to the safe side, not to the dashboard's preference
      const share = left.has("Share model values") ? false : values["Share model values"] ? values["Share model values"].toLowerCase() === "yes" : prefs?.shareModelValues === true;
      if (sharing) sharing.on = share;
      return {
        ...(skipped.length && { skipped }),
        wallets: (values.Wallet ?? "").split(",").map((w) => w.trim()).filter(Boolean),
        positions: (left.has("Positions") ? "" : values.Positions || prefs?.positions)?.toLowerCase() === "mainnet" ? "mainnet" : "testnet",
        // only the word Mainnet turns it on; a setting left out (not proved the owner's) stays devnet
        ...(!left.has("Orders network") && values["Orders network"]?.trim().toLowerCase() === "mainnet" && { ordersNetwork: "mainnet" as const }),
        ...(share && { shareValues: true }),
        ...((left.has("Private calendar") || values["Private calendar"]?.toLowerCase() === "yes") && { privateCalendar: true }),
        ...(values["Follow feed"] && { follow: values["Follow feed"] }),
      };
    },

    async model() {
      const list: ModelCell[] = [];
      cells.clear();
      for (const page of await pages("Model")) {
        const p = page.properties;
        const [name, formula, role, market, kind] = [str(p.Name), str(p.Formula), str(p.Role), str(p.Market), str(p.Kind)].map((v) => v.trim());
        if (!name) continue;
        const value = plain(p.Value) as number | null;
        const bump = plain(p.Bump) as number | null;
        const mark = await typed("model cell", page, [name, formula ? null : value, formula, role, market, kind, bump]);
        cells.set(name, { page, mark });
        list.push({
          name,
          role: (["driver", "target", "hedge"].includes(role) ? role : "line") as ModelCell["role"],
          ...(formula ? { formula } : value !== null && { value }),
          ...(market && { market }),
          ...((kind === "binary" || kind === "continuous") && { kind }),
          ...(bump !== null && { bump }),
        });
      }
      return list;
    },

    async lines() {
      const fields = ["Market", "Action", "Amount", "Every", "Time UTC", "Window minutes", "Create minutes before", "Limit %", "Mode", "Cap units", "On"];
      return (await owned("Recurring", fields, undefined, ["Guard"])).map(({ id, get }): RecurringLine => {
        const amount = String(get("Amount") ?? "").trim();
        const cap = get("Cap units");
        return {
          id, market: String(get("Market") ?? ""), action: String(get("Action") ?? ""), amount: amount.startsWith("$") || !amount ? amount : Number(amount), every: String(get("Every") ?? ""),
          time: String(get("Time UTC") ?? ""), window: get("Window minutes") as number, before: get("Create minutes before") as number, limitPct: get("Limit %") as number,
          mode: String(get("Mode") ?? ""), ...(typeof cap === "number" && { cap }), on: get("On") === true,
          ...(get("Guard") === true && { guard: true }),
        };
      });
    },

    async watches() {
      const fields = ["Market", "Condition", "Value", "At", "Wallet", "Cooldown minutes", "Paused", "Note"];
      const skipped: { id: string; skipped: string }[] = [];
      const read = (await owned("Watches", fields, skipped)).map(({ id, get }): WatchSpec => {
        const condition = String(get("Condition") ?? "");
        const [wallet, note] = [String(get("Wallet") ?? "").trim(), String(get("Note") ?? "")];
        return {
          id, market: String(get("Market") ?? "").trim(), condition, // no date is no time at all, not the start of 1970, which has always come
          value: condition === "time" ? (get("At") ? Number(String(get("At")).split("/")[0]) : NaN) : (get("Value") as number),
          cooldownMinutes: get("Cooldown minutes") as number, paused: get("Paused") === true, ...(wallet && { wallet }), ...(note && { note }),
        };
      });
      return [...read, ...skipped];
    },

    async note(itemId: string, value: string) {
      const item = items.get(itemId);
      if (item) await change(item.page, { Status: rich(value), Mark: rich(item.mark) }, item.theirs);
    },

    async orderPages() {
      const list = await pages(ORDERS);
      if (unnamed(list)) throw new Error('the "Row id" column of Caltab orders is missing or renamed: put it back; until then nothing is drafted or withdrawn here');
      return list.map((page) => str(page.properties["Row id"])).filter(Boolean);
    },
    // signed like the owner marks: what it lists is withdrawn from the relay once gone
    async memory() {
      const stored = await note("Caltab memory");
      const [mark, ...rest] = stored.split(".");
      const value = rest.join(".");
      if (stored && mark !== ownerMark(secret, "caltab-memory", value)) throw new MemoryRejected("the Caltab memory line was changed or cut, so it was ignored");
      return value;
    },
    remember: async (value) => void (await note("Caltab memory", `${ownerMark(secret, "caltab-memory", value)}.${value}`)),

    async intents() {
      read.clear();
      const found: Intent[] = [];
      for (const page of await pages(ORDERS)) {
        const { sentence, window, dayOnly } = said(page);
        if (!sentence || !(await mine(page))) continue;
        if (dayOnly) {
          await answerPage(page, { Readback: rich("[NEEDS FIX] give the date a time of day") });
          continue;
        }
        read.set(page.id, page);
        const rowId = str(page.properties["Row id"]);
        found.push({ id: page.id, words: sentence, ...(window && { window }), create: page.properties.Create?.checkbox === true, ...(rowId && { rowId, status: str(page.properties.Status) }) });
      }
      return found;
    },

    async answer(id: string, a: Answer) {
      const page = read.get(id);
      if (!page) return;
      await answerPage(page, {
        Readback: rich(a.readback),
        ...(a.link !== undefined && { "Sign link": url(a.link) }),
        ...(a.tx !== undefined && { "Tx URL": url(a.tx) }),
        // an empty id: the attempt was refused, so the page names no order and stays unticked
        ...(a.rowId !== undefined && { "Row id": rich(a.rowId), Create: checkbox(false) }),
        Status: rich(a.status),
      });
    },

    async placements() {
      ticked.clear();
      const drivers: string[] = [];
      for (const page of await pages("Hedges")) {
        if (page.properties.Place?.checkbox !== true) continue;
        const driver = str(page.properties.Name);
        ticked.set(driver, page);
        if (page.last_edited_by?.id === owner) drivers.push(driver);
      }
      return drivers;
    },

    async clearPlacement(driver: string, note: string, rowId?: string) {
      const page = ticked.get(driver);
      if (page) await change(page, { Place: checkbox(false), Status: rich(note), "Row id": rich(rowId ?? "") });
    },

    async publish(state: Published) {
      // marks move all the time, so only the markets in use are shown
      const used = new Set([...(state.hedges ?? []), ...(state.positions ?? []), ...state.orders].map((x) => x.market));
      // with an input unread, which markets are in use is not known either
      const complete = state.hedges !== null && state.positions !== null;
      if (!used.size) for (const symbol of ["SOL", "BTC", "ETH"]) used.add(symbol);
      await mirror(
        "Markets",
        state.markets.filter((m) => used.has(m.symbol)).map((m) => ({ Name: title(m.symbol), Mark: number(m.mark), Index: number(m.index), "Funding %": number(m.fundingRatePct), "Next funding": date(m.nextFundingTime) })),
        (p) => str(p.Name),
        complete,
      );
      if (state.positions) await mirror(
        "Positions",
        state.positions.map((x) => ({
          Name: title(x.market), Wallet: rich(x.wallet), Subaccount: number(x.subaccount), Size: number(x.size), Entry: number(x.entry),
          Mark: number(x.mark), "Unrealized PnL": number(x.unrealizedPnl), Liquidation: number(x.liquidationPrice),
        })),
        (p) => `${str(p.Wallet)} ${plain(p.Subaccount)} ${str(p.Name)}`,
      );
      if (state.hedges) await mirror(
        "Hedges",
        state.hedges.map((h) => ({ Name: title(h.driver), Market: rich(h.market), Swing: number(h.swing), Units: number(h.units), Notional: number(h.notional), "Average fill": number(h.avgFill), Residual: number(h.residual), Status: rich(h.status) })),
        (p) => str(p.Name),
      );
      await note("Status", state.status);
      // what is actually shared: an empty row follows the hosted dashboard
      if (sharing) await change(sharing.page, { "In use": rich(sharing.on ? "shared" : "not shared"), Mark: rich(sharing.mark) }, ["Name", "Value"]);
      // computed values beside the owner's cells, carrying the mark so their words stay theirs
      for (const v of state.model) {
        const cell = cells.get(v.name);
        if (cell) await change(cell.page, { Computed: number(v.value), Problem: rich(v.error ?? ""), Mark: rich(cell.mark) }, ["Name", "Value", "Formula", "Role", "Market", "Kind", "Bump"]);
      }
      if (state.policy) await mirror(
        "Policy",
        state.policy.map((l) => ({ Name: title(l.market), "Per order USD": number(l.perOrderUsd), "Per day USD": number(l.perDayUsd), "Used today USD": number(l.usedUsd), "Left today USD": number(l.leftUsd) })),
        (p) => str(p.Name),
      );
      // limits that could not be read leave no old numbers standing
      else if (state.policy === null) for (const page of await pages("Policy"))
        if (page.created_by?.id === (await bot())) await change(page, { "Per order USD": number(null), "Per day USD": number(null), "Used today USD": number(null), "Left today USD": number(null) });
      await mirror("Audit", state.audit.map((a) => ({ Name: title(a.id), Verdict: rich(a.verdict), Tx: url(a.tx), Memo: rich(a.memo) })), (p) => str(p.Name));

      // order statuses last, so they never run ahead of what is shown beside them
      const shown = await pages(ORDERS);
      if (unnamed(shown)) return; // or every order would get a second page
      for (const o of state.orders) {
        const at = shown.filter((page) => str(page.properties["Row id"]) === o.id);
        const result = { "Sign link": url(o.link), "Tx URL": url(o.tx), Status: rich(o.status) };
        if (!at.length) {
          const sentence = `${o.side === "buy" ? "Buy" : "Sell"} ${o.units} ${o.market} at ${o.limit}`;
          await make(ORDERS, { Intent: title(sentence), When: date(o.from, o.to), "Row id": rich(o.id), ...result });
        }
        for (const page of at) if (page.created_by?.id === (await bot()) || (await mine(page))) await answerPage(page, { ...result });
      }
    },
  };
}
