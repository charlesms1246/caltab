// One tick: run requested sensitivities, then write fresh data into the sheet.
import { createHash } from "node:crypto";
import { HISTORY_MARKETS, HISTORY_ROWS } from "../template/style.ts";
import { LAYOUT as L } from "../template/template.ts";
import { oneTick, type Cell, type Sheets, type Write, reason } from "./google.ts";
import { sizeHedge } from "./engine.ts";
import { key } from "./formula.ts";
import { loadTemplate, modelTab } from "./model-tab.ts";
import { audit } from "./audit.ts";
import type { Calendar } from "./calendar.ts";
import { placeHedges, syncOrders, type Relay } from "./orders.ts";
import { intents } from "./intents.ts";
import { notionIntents, type Notion } from "./notion.ts";
import { odds } from "./odds.ts";
import { titles } from "./titles.ts";
import { watches } from "./watches.ts";
import { recurring } from "./recurring.ts";
import { JOURNAL, restore, sensitivity } from "./sensitivity.ts";
import { share } from "./share.ts";
import { TAKEN, UNCHECKED } from "./calendar.ts";
import { follow } from "./follow.ts";
import { policyTab } from "./policy.ts";
import type { HedgeResult, Prefs } from "./surface.ts";

const CELL = /^('[^']+'|[A-Za-z0-9_ ]+)!\$?[A-Z]{1,3}\$?[0-9]{1,7}$/;
const MANAGED = new Set(["_caltab", "Settings", "Risk", "Drivers", "Orders", "Audit", "Recurring", "Odds", "Intents", "Watches", "Alerts", "Dashboard", "ModelCells", "Policy"]);
// sheet names are not case sensitive
const managed = new Set([...MANAGED].map((t) => t.toLowerCase()));

/** Fixed-size block, so rows that disappeared are blanked in the same write. */
function block(rows: unknown[][], height: number, width: number): Cell[][] {
  if (rows.length > height) throw new Error(`more than ${height} rows`);
  return Array.from({ length: height }, (_, i) => Array.from({ length: width }, (_, j) => (rows[i]?.[j] ?? "") as Cell));
}

/** Sheets date serial, in UTC (the setup sets the spreadsheet's time zone to match). */
const serial = (ms: number | null) => (ms === null ? "" : ms / 86_400_000 + 25_569);

const driverOf = (r: Cell[]) => {
  const [name, cell, kind, bump, target, market, hedgeLine] = Array.from({ length: 7 }, (_, i) => String(r[i] ?? "").trim());
  return { name, cell, kind, bump: Number(bump), target, market, hedgeLine };
};

/** Changes when a formula or typed input of the user's model changes, not when live data does. */
async function modelHash(s: Sheets) {
  const tabs: string[] = (await s.meta()).sheets.map((x: any) => x.properties.title).filter((t: string) => !MANAGED.has(t));
  const model = tabs.length ? await s.get(tabs.map((t) => `'${t.replaceAll("'", "''")}'`), "FORMULA") : [];
  return createHash("sha256").update(JSON.stringify([tabs, model])).digest("hex").slice(0, 16);
}

const rowHash = (model: string, r: Cell[]) => `${model}:${createHash("sha256").update(JSON.stringify(driverOf(r))).digest("hex").slice(0, 8)}`;

async function runSensitivities(s: Sheets, rows: Cell[][]) {
  await s.set([[L.runCell, [[false]]]]);
  const model = await modelHash(s);
  for (const [i, r] of rows.entries()) {
    const d = driverOf(r);
    if (!d.name) continue;
    let out: Cell[];
    try {
      if (!d.hedgeLine) throw new Error('name the hedge line cell, or write "none" if the model has no hedge line');
      if (d.hedgeLine.toLowerCase() === "none") d.hedgeLine = "";
      for (const c of [d.cell, d.target, ...(d.hedgeLine ? [d.hedgeLine] : [])]) {
        if (!CELL.test(c) || managed.has(c.split("!")[0].replaceAll("'", "").toLowerCase())) throw new Error(`"${c}" is not a model cell like Model!B3`);
      }
      const { swing, move } = await sensitivity(s, d);
      out = [swing, move, rowHash(model, r)];
    } catch (e) {
      out = ["", "", `error: ${(e as Error).message}`];
    }
    await s.set([[`Drivers!H${i + 2}:J${i + 2}`, [out]]]);
    // a cell could not be put back: touch nothing else until it is
    if ((await s.get([JOURNAL]))[0][0]?.[0]) break;
  }
}

/** Units, notional, average fill, residual and status for one stored swing. */
async function hedgeRow(r: Cell[], stored: Cell[], model: string, markets: any, relay: Relay): Promise<Cell[]> {
  const d = driverOf(r);
  const [swing, move, hash] = stored;
  const fail = (why: string) => ["", "", "", "", why];
  if (!d.name) return fail("");
  if (String(hash ?? "").startsWith("error: ")) return fail(String(hash).slice(7));
  if (typeof swing !== "number" || typeof move !== "number") return fail("run sensitivities first");
  if (hash !== rowHash(model, r)) return fail("stale: model changed, run sensitivities");
  try {
    const got = await sizeHedge(d.kind, d.market, swing, move, markets, (m) => relay(`/v1/book/${m}`));
    return [got.units, got.notional, got.avgFill ?? "", got.residual, "ok"];
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** The Drivers tab's results; cell values are read only when the owner shares them. */
async function driverResults(s: Sheets, rows: Cell[][], stored: Cell[][], flipped: Cell[][], shareValues: boolean): Promise<HedgeResult[]> {
  const n = (v: unknown) => (typeof v === "number" ? v : null);
  const list = rows.flatMap((r, i) => {
    const d = driverOf(r);
    if (!d.name) return [];
    const [units, notional, avgFill, residual, status] = flipped[i] ?? [];
    return [{
      driver: d.name, market: d.market, kind: d.kind === "binary" ? ("binary" as const) : ("continuous" as const),
      swing: n(stored[i]?.[0]), units: n(units), notional: n(notional), avgFill: n(avgFill), residual: n(residual), status: String(status || "run sensitivities first"),
      cell: d.cell, to: d.target,
    }];
  });
  // each cell once: the target is usually the same for every driver
  const refs = shareValues ? [...new Set(list.flatMap((h) => [h.cell, h.to]).filter((c) => CELL.test(c) && !managed.has(c.split("!")[0].replaceAll("'", "").toLowerCase())))] : [];
  // one mistyped tab makes Google refuse the whole batch: then each is read alone, and only it is null
  const got = !refs.length ? [] : await s.get(refs).catch(() => Promise.all(refs.map((ref) => s.get([ref]).then(([g]) => g, () => []))));
  const values = new Map(refs.map((ref, i) => [ref, n(got[i][0]?.[0])]));
  return list.map(({ cell, to, ...h }) => ({ ...h, ...(shareValues ? { value: values.get(cell) ?? null, target: { name: to, value: values.get(to) ?? null } } : {}) }));
}

/** yes or no in the sheet (or the checkbox it once was) wins; empty follows the hosted dashboard. */
function shares(cell: Cell | undefined, prefs?: Prefs) {
  const own = String(cell ?? "").trim().toLowerCase();
  return own === "" ? prefs?.shareModelValues === true : own === "yes" || own === "true";
}

export async function tick(s: Sheets, relay: Relay, cal: Calendar | null = null, hideLinks = false, sheetUrl = "", pages: Notion | null = null, surface = "sheet", prefs?: Prefs) {
  s = oneTick(s);
  const restored = await restore(s);
  const [walletCell, runCell, rows, from, sharing, chosen, hidden, leader, fiatCell, ordersCell] = await s.get([L.walletCell, L.runCell, L.drivers, L.positionsFrom, L.share, L.template, L.privateCalendar, L.follow, L.fiat, L.ordersNetwork]);
  // a calendar another setup writes on is left alone, and the sheet says so
  let calendarNote = "";
  if (cal) {
    // a check that fails does not stop the calendar, and the sheet says it was not made
    const taken = await cal.taken?.().catch(() => undefined);
    if (taken) [cal, calendarNote] = [null, TAKEN];
    else if (taken === undefined && cal.taken) calendarNote = UNCHECKED;
  }
  if (cal && ["yes", "true"].includes(String(hidden?.[0]?.[0] ?? "").trim().toLowerCase())) cal = { ...cal, private: true };
  if (chosen[0]?.[0]) await loadTemplate(s, String(chosen[0][0]));
  // say which drivers an interrupted run had left changed
  const notes: Write[] = rows.flatMap((r, i) => {
    const d = driverOf(r);
    const hit = restored.find((c) => c === d.cell || c === d.hedgeLine);
    return hit ? [[`Drivers!H${i + 2}:J${i + 2}`, [["", "", `error: put ${hit} back after an interrupted run; run sensitivities`]]] as Write] : [];
  });
  if (notes.length) await s.set(notes);
  if (runCell[0]?.[0] === true) await runSensitivities(s, rows);

  const wallets = String(walletCell[0]?.[0] ?? "").split(",").map((w) => w.trim()).filter(Boolean);
  if (wallets.length > 5) throw new Error("at most 5 wallets");
  // one network per refresh, so real and testnet positions are never shown together
  // the sheet's own choice wins; an empty cell leaves it to the hosted dashboard, if there is one
  const network = (from[0]?.[0] || prefs?.positions) === "mainnet" ? "mainnet" : "testnet";
  const url = (w: string) => `/v1/state?network=${network}${w ? `&wallet=${encodeURIComponent(w)}` : ""}`;
  const states = [];
  for (const w of wallets.length ? wallets : [""]) states.push({ wallet: w, ...(await relay(url(w))) });
  const state = states[0];
  // where orders are made: only the word Mainnet turns it on; the relay assumes devnet when told nothing
  const ordersOn = String(ordersCell?.[0]?.[0] ?? "").trim().toLowerCase() === "mainnet" ? ("mainnet" as const) : ("devnet" as const);
  // orders on mainnet read their coins from mainnet, whichever network the positions come from
  const orderState = ordersOn === "mainnet" && network !== "mainnet" ? await relay("/v1/state?network=mainnet") : state;
  const orderNetwork = ordersOn === "mainnet" ? "mainnet" : network;

  const markets = Object.entries<any>(state.markets).map(([symbol, m]) => [
    // a coin has no funding and may have no price time: those cells stay empty rather than read 0 or 1970
    symbol, m.mark, m.index, m.priceTime == null ? "" : serial(m.priceTime), m.fundingRatePct, m.fundingIntervalSeconds == null ? "" : m.fundingIntervalSeconds / 3600, m.nextFundingTime == null ? "" : serial(m.nextFundingTime), m.status,
  ]);
  const positions = states.flatMap(({ wallet, account }) => (account?.positions ?? []).map((p: any) => {
    // Phoenix reports -1 when there is no liquidation price.
    const liq = p.liquidationPrice > 0 ? p.liquidationPrice : null;
    const distance = liq === null || !p.mark ? null : (liq / p.mark - 1) * 100;
    return [wallet, p.subaccount, p.market, p.size, p.entry, p.mark, p.unrealizedPnl, p.initialMargin, liq, distance];
  }));
  // what each wallet holds, in the user's own currency; a wallet that cannot be valued is said, not guessed
  const fiat = String(fiatCell?.[0]?.[0] ?? "").trim().toLowerCase() || "usd";
  const unvalued: string[] = [];
  const holdings: Cell[][] = [];
  for (const w of wallets) {
    const h = await relay(`/v1/holdings?network=${network === "mainnet" ? "mainnet" : "devnet"}&wallet=${encodeURIComponent(w)}&fiat=${encodeURIComponent(fiat)}`).catch((e) => (unvalued.push(`${w.slice(0, 4)}…: ${e.message}`), null));
    for (const r of h?.rows ?? []) holdings.push([w, r.symbol, r.amount, r.priced ? r.price : "", r.priced ? r.value : "no price", r.weekPct ?? "", r.source, r.mint]);
  }
  const accounts = states.flatMap(({ wallet, account }) => (account?.subaccounts ?? []).map((a: any) => [
    wallet, a.subaccount, a.effectiveCollateral, a.initialMargin,
    a.effectiveCollateral > 0 && a.initialMargin !== null ? (a.initialMargin / a.effectiveCollateral) * 100 : null,
  ]));

  const writes: Write[] = [
    [L.meta, [[serial(state.asOf)]]],
    [L.network, [[network]]],
    [L.calendarNote, [[calendarNote]]],
    [L.shareInUse, [[shares(sharing[0]?.[0], prefs) ? "in use: shared" : "in use: not shared"]]],
    [L.markets, block(markets.slice(0, 300), 300, 8)],
    [L.positions, block(positions.slice(0, 100), 100, 10)],
    [L.accounts, block(accounts.slice(0, 100), 100, 5)],
    [L.holdings, block(holdings.slice(0, 100), 100, 8)],
    // what did not fit is said, not dropped quietly
    ["Settings!C1", [[[markets.length > 300 && "markets cut at 300", positions.length > 100 && "positions cut at 100", accounts.length > 100 && "accounts cut at 100", holdings.length > 100 && "holdings cut at 100", ...unvalued].filter(Boolean).join("; ")]]],
  ];
  const [stored, history] = await s.get([L.stored, L.history]);
  // the last two hours of marks, oldest first, for the charts
  if (history[0]?.[0] === "time") {
    const marks = [serial(state.asOf), ...HISTORY_MARKETS.map((m) => state.markets[m]?.mark ?? "")];
    const seen = [...history.slice(1).filter((r) => r[0]), marks].slice(-HISTORY_ROWS);
    writes.push([L.historyRows, block(seen, HISTORY_ROWS, 1 + HISTORY_MARKETS.length)]);
  }
  if (rows.some((r) => r[0])) {
    const model = await modelHash(s);
    const hedges: Cell[][] = [];
    for (const [i, r] of rows.entries()) hedges.push(await hedgeRow(r, stored[i] ?? [], model, state.markets, relay));
    writes.push([L.hedges, block(hedges, 50, 5)]);
  }
  await s.set(writes);

  // what "hedge <driver>" can refer to; a name in both places means the Drivers tab, as in Excel
  const offsets = new Map<string, { market: string; units: number | null; status: string }>();
  const flipped = writes.find(([range]) => range === L.hedges)?.[1] ?? [];
  rows.forEach((r, i) => {
    const d = driverOf(r);
    if (d.name) offsets.set(key(d.name), { market: d.market, units: flipped[i]?.[0] as number, status: String(flipped[i]?.[4] ?? "") });
  });
  const computed = await modelTab(s, state.markets, relay);
  for (const h of computed) if (!offsets.has(key(h.driver))) offsets.set(key(h.driver), h);
  state.hedges = offsets;

  const shareValues = shares(sharing[0]?.[0], prefs);
  const typed = await driverResults(s, rows, stored, flipped, shareValues);
  const named = new Set(typed.map((h) => key(h.driver)));
  const results = [...typed, ...computed.filter((h) => !named.has(key(h.driver)))];
  // sent even when empty: it is what removes results, and values, shared before
  await share(relay, surface, state.asOf, shareValues, results);

  await placeHedges(s, state.markets, Date.now());
  const nextLine = await recurring(s, relay, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn);
  await intents(s, relay, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn);
  if (cal) await titles(s, relay, cal, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn);
  // Notion being down must not hold up the orders already in the sheet
  if (pages) await notionIntents(s, relay, pages, wallets[0] ?? "", network, state, Date.now()).catch((e) => console.error(reason(e)));
  await syncOrders(s, relay, cal, wallets[0] ?? "", orderState.markets, hideLinks, surface, ordersOn);
  // after the orders, so what they take is counted
  await policyTab(s, relay).catch((e) => console.error(reason(e)));
  await audit(s, relay, state.markets);
  await odds(s, relay);
  await watches(s, relay, cal, state, positions, sheetUrl, Date.now());
  const followed = String(leader?.[0]?.[0] ?? "").trim();
  if (followed) {
    // a feed that is down or wrong says so beside its address, and holds nothing else up
    const said = cal ? await follow(cal, followed, Date.now()).then(() => "following", (e) => (e as Error).message) : "following needs a calendar";
    await s.set([[L.followNote, [[said]]]]);
  }
  return nextLine;
}
