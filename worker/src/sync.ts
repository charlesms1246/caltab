// One tick: write fresh prices and holdings into the sheet, then turn what the owner wrote into orders.
import { LAYOUT as L } from "../template/template.ts";
import { oneTick, type Cell, type Sheets, type Write, reason } from "./google.ts";
import { audit } from "./audit.ts";
import type { Calendar } from "./calendar.ts";
import { syncOrders, type Relay } from "./orders.ts";
import { intents } from "./intents.ts";
import { notionIntents, type Notion } from "./notion.ts";
import { titles } from "./titles.ts";
import { watches } from "./watches.ts";
import { recurring } from "./recurring.ts";
import { TAKEN, UNCHECKED } from "./calendar.ts";
import { follow } from "./follow.ts";
import type { Prefs } from "./surface.ts";

/** Fixed-size block, so rows that disappeared are blanked in the same write. */
function block(rows: unknown[][], height: number, width: number): Cell[][] {
  if (rows.length > height) throw new Error(`more than ${height} rows`);
  return Array.from({ length: height }, (_, i) => Array.from({ length: width }, (_, j) => (rows[i]?.[j] ?? "") as Cell));
}

/** Sheets date serial, in UTC (the setup sets the spreadsheet's time zone to match). */
const serial = (ms: number | null) => (ms === null ? "" : ms / 86_400_000 + 25_569);

export async function tick(s: Sheets, relay: Relay, cal: Calendar | null = null, hideLinks = false, sheetUrl = "", pages: Notion | null = null, surface = "sheet", prefs?: Prefs) {
  s = oneTick(s);
  const [walletCell, from, hidden, leader, fiatCell, ordersCell] = await s.get([L.walletCell, L.positionsFrom, L.privateCalendar, L.follow, L.fiat, L.ordersNetwork]);
  // a calendar another setup writes on is left alone, and the sheet says so
  let calendarNote = "";
  if (cal) {
    // a check that fails does not stop the calendar, and the sheet says it was not made
    const taken = await cal.taken?.().catch(() => undefined);
    if (taken) [cal, calendarNote] = [null, TAKEN];
    else if (taken === undefined && cal.taken) calendarNote = UNCHECKED;
  }
  if (cal && ["yes", "true"].includes(String(hidden?.[0]?.[0] ?? "").trim().toLowerCase())) cal = { ...cal, private: true };

  const wallets = String(walletCell[0]?.[0] ?? "").split(",").map((w) => w.trim()).filter(Boolean);
  if (wallets.length > 5) throw new Error("at most 5 wallets");
  // one network per refresh, so devnet and mainnet holdings are never shown together
  // the sheet's own choice wins; an empty cell leaves it to the hosted dashboard, if there is one
  const network = (from[0]?.[0] || prefs?.positions) === "mainnet" ? "mainnet" : "testnet";
  const url = (w: string) => `/v1/state?network=${network}${w ? `&wallet=${encodeURIComponent(w)}` : ""}`;
  const states = [];
  for (const w of wallets.length ? wallets : [""]) states.push({ wallet: w, ...(await relay(url(w))) });
  const state = states[0];
  // where orders are made: only the word Mainnet turns it on; the relay assumes devnet when told nothing
  const ordersOn = String(ordersCell?.[0]?.[0] ?? "").trim().toLowerCase() === "mainnet" ? ("mainnet" as const) : ("devnet" as const);
  // orders on mainnet read their coins from mainnet, whichever network the holdings come from
  const orderState = ordersOn === "mainnet" && network !== "mainnet" ? await relay("/v1/state?network=mainnet") : state;
  const orderNetwork = ordersOn === "mainnet" ? "mainnet" : network;

  const markets = Object.entries<any>(state.markets).map(([symbol, m]) => [
    // a coin has no funding and may have no price time: those cells stay empty rather than read 0 or 1970
    symbol, m.mark, m.index, m.priceTime == null ? "" : serial(m.priceTime), m.fundingRatePct, m.fundingIntervalSeconds == null ? "" : m.fundingIntervalSeconds / 3600, m.nextFundingTime == null ? "" : serial(m.nextFundingTime), m.status,
  ]);
  // what each wallet holds, in the user's own currency; a wallet that cannot be valued is said, not guessed
  const fiat = String(fiatCell?.[0]?.[0] ?? "").trim().toLowerCase() || "usd";
  const unvalued: string[] = [];
  const holdings: Cell[][] = [];
  for (const w of wallets) {
    const h = await relay(`/v1/holdings?network=${network === "mainnet" ? "mainnet" : "devnet"}&wallet=${encodeURIComponent(w)}&fiat=${encodeURIComponent(fiat)}`).catch((e) => (unvalued.push(`${w.slice(0, 4)}…: ${e.message}`), null));
    for (const r of h?.rows ?? []) holdings.push([w, r.symbol, r.amount, r.priced ? r.price : "", r.priced ? r.value : "no price", r.weekPct ?? "", r.source, r.mint]);
  }
  const writes: Write[] = [
    [L.meta, [[serial(state.asOf)]]],
    [L.network, [[network]]],
    [L.calendarNote, [[calendarNote]]],
    [L.markets, block(markets.slice(0, 300), 300, 8)],
    [L.holdings, block(holdings.slice(0, 100), 100, 8)],
    // what did not fit is said, not dropped quietly
    ["Settings!C1", [[[markets.length > 300 && "markets cut at 300", holdings.length > 100 && "holdings cut at 100", ...unvalued].filter(Boolean).join("; ")]]],
  ];
  await s.set(writes);

  const nextLine = await recurring(s, relay, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn);
  await intents(s, relay, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn, hideLinks);
  if (cal) await titles(s, relay, cal, wallets[0] ?? "", orderNetwork, orderState, Date.now(), ordersOn);
  // Notion being down must not hold up the orders already in the sheet
  if (pages) await notionIntents(s, relay, pages, wallets[0] ?? "", network, state, Date.now(), ordersOn).catch((e) => console.error(reason(e)));
  await syncOrders(s, relay, cal, wallets[0] ?? "", orderState.markets, hideLinks, surface, ordersOn);
  await audit(s, relay, state.markets);
  await watches(s, relay, cal, state, [], sheetUrl, Date.now());
  const followed = String(leader?.[0]?.[0] ?? "").trim();
  if (followed) {
    // a feed that is down or wrong says so beside its address, and holds nothing else up
    const said = cal ? await follow(cal, followed, Date.now()).then(() => "following", (e) => (e as Error).message) : "following needs a calendar";
    await s.set([[L.followNote, [[said]]]]);
  }
  return nextLine;
}
