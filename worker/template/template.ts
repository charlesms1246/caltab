// Tabs the worker owns, and the Named functions that read them.

export const LAYOUT = {
  walletCell: "Settings!B1",
  /** where holdings are read: devnet (the default) or mainnet */
  positionsFrom: "Settings!B3",
  /** where orders are made: Testnet (the default) or Mainnet */
  ordersNetwork: "Settings!B4",
  privateCalendar: "Settings!B7",
  calendarNote: "Settings!C4",
  follow: "Settings!B8",
  followNote: "Settings!C8",
  orders: "Orders!A2:J101",
  orderIds: "Orders!A2:A101",
  orderStatus: "Orders!A2:U101",
  orderLines: "Orders!T2:T101",
  recurring: "Recurring!A2:O51",
  recurringIds: "Recurring!A2:A51",
  orderStates: "Orders!K2:R101",
  estimates: "Orders!S2:S101",
  known: "_caltab!AH1",
  held: "Settings!C2",
  intents: "Intents!A2:E51",
  repeats: "_caltab!AJ1",
  watches: "Watches!A2:H51",
  watchStatus: "Watches!I2:M51",
  watchState: "_caltab!AL1",
  notionSeen: "_caltab!AN1",
  version: "_caltab!AP1",
  alerts: "Alerts!A2:E201",
  reverify: "Audit!B1",
  audit: "Audit!A3:H1000",
  meta: "_caltab!B1",
  /** the network this tick read holdings from, wherever that was chosen */
  network: "_caltab!D1",
  markets: "_caltab!A5:H304",
  /** coins each wallet holds, valued in the Settings currency */
  holdings: "_caltab!AA5:AH104",
  fiat: "Settings!B9",
};

/** Size of each tab the worker owns: every range it reads or writes must fit. */
export const GRID = { rowCount: 1000, columnCount: 50 };

/** Raise this to have sheets set up again: new tabs and styling are applied, typed cells stay. */
export const VERSION = 19;

export const TABS = ["Settings", "Orders", "Audit", "_caltab", "Recurring", "Intents", "Watches", "Alerts"];

const MARKET = "_caltab!$A$5:$A$304";
const STALE = 'NOW()-_caltab!$B$1>10/1440, "#N/A: data older than 10 minutes"';
const col = (c: string, last = 304) => `_caltab!$${c}$5:$${c}$${last}`;

/** The Sheets API cannot create Named functions; these are entered once into the template sheet. */
// LET names avoid r and c, which read as R1C1 notation. ARRAYFORMULA keeps multi-cell results whole.
export const NAMED_FUNCTIONS = [
  {
    name: "PRICE",
    args: ["coin"],
    description: "Price of a coin in US dollars",
    formula: `=IFS(${STALE}, ISNA(XMATCH(coin, ${MARKET})), "#N/A: unknown coin "&coin, TRUE, LET(val, INDEX(${col("B")}, XMATCH(coin, ${MARKET})), IF(val="", "#N/A: no price for "&coin, val)))`,
  },
  {
    name: "HOLDINGS",
    args: ["wallet"],
    description: "What a wallet holds, with headers: wallet, coin, amount, price, worth, this week %, priced by, mint (money in the Settings currency)",
    formula: `=ARRAYFORMULA(IF(${STALE}, IF(ISNA(XMATCH(wallet, ${col("AA", 104)})), "#N/A: nothing held by this wallet (set it in Settings)", VSTACK(_caltab!$AA$4:$AH$4, FILTER(_caltab!$AA$5:$AH$104, ${col("AA", 104)}=wallet)))))`,
  },
];

/** What to type into Data > Named functions, one block per function. */
export const paste = () =>
  NAMED_FUNCTIONS.map((f) => `Function name: ${f.name}\nDescription: ${f.description}\nArgument placeholders: ${f.args.join(", ")}\nFormula definition:\n${f.formula}\n`).join("\n");

/** Cells written once by setup. */
export const CONTENT: [string, (string | number | boolean)[][]][] = [
  ["Settings!A9:B9", [["Show money in (USD, EUR, GBP, INR, NGN, PHP, …; blank: USD)", ""]]],
  ["Settings!A11:B11", [["Prices: Data by CoinGecko (coingecko.com)", ""]]],
  ["_caltab!AA4:AH4", [["wallet", "coin", "amount", "price", "worth", "this week %", "priced by", "mint"]]],
  ["Settings!A1:B8", [["Wallets (public keys, comma separated; orders use the first)", ""], ["", ""], ["Holdings network: devnet or mainnet (blank: devnet)", ""], ["Orders network", "Testnet"], ["", ""], ["", ""], ["Private calendar: yes hides size and price in Caltab's events from now on (titles you write stay yours; finished orders are not rewritten)", ""], ["Follow a leader: their fill feed address (their trades appear in your calendar; nothing is ordered)", ""]]],
  ["Orders!A1:U1", [["id", "market", "side (buy/sell)", "units", "limit", "not before (UTC)", "not after (UTC)", "mode (sign)", "reduce only", "cap units", "status", "message", "review and sign", "fill price", "fill units", "fee", "transaction", "filled at (UTC)", "past fill rate % for this limit", "recurring line", ""]]],
  ["Recurring!A1:O1", [["line id", "market", "action (reduce/buy/sell/target)", "amount (reduce %, units, $ to buy or sell, or target position)", "every (daily, mon..sun)", "time (UTC)", "window minutes", "create minutes before", "limit % past the mark (max 2)", "mode (sign/presigned)", "cap units", "on", "last period (UTC)", "last order id", "status"]]],
  ["Intents!A1:E1", [["say it, e.g. buy 100000 PULSE at market", "what was understood", "status", "create", "order id"]]],
  ["Watches!A1:M1", [["id", "market", "condition (price_above/below, time)", "value", "wallet", "cooldown minutes", "paused", "note", "action", "made by", "last fired (UTC)", "reading", "status"]]],
  ["Alerts!A1:E1", [["fired (UTC)", "watch id", "what", "drafted order id", "draft problem"]]],
  ["Audit!A1:B1", [["re-verify all", false]]],
  ["Audit!A2:H2", [["row id", "verdict", "market", "side", "units", "limit", "transaction", "receipt"]]],
  ["_caltab!A1", [["as of (UTC)"]]],
  ["_caltab!A4:H4", [["market", "mark", "index", "price time", "funding %", "interval h", "next funding", "status"]]],
];
