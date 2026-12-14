// Tabs the worker owns, and the Named functions that read them.

export const LAYOUT = {
  walletCell: "Settings!B1",
  runCell: "Settings!B2",
  positionsFrom: "Settings!B3",
  /** where orders are made: Testnet (the default) or Mainnet */
  ordersNetwork: "Settings!B4",
  share: "Settings!B5",
  /** what is actually shared: an empty B5 follows the hosted dashboard */
  shareInUse: "Settings!C5",
  template: "Settings!B6",
  privateCalendar: "Settings!B7",
  calendarNote: "Settings!C4",
  follow: "Settings!B8",
  followNote: "Settings!C8",
  templateNote: "Settings!C6",
  drivers: "Drivers!A2:G51",
  stored: "Drivers!H2:J51",
  hedges: "Drivers!K2:O51",
  place: "Drivers!P2:P51",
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
  model: "ModelCells!A2:G201",
  modelResults: "ModelCells!H2:M201",
  history: "_caltab!A399:G519",
  historyRows: "_caltab!A400:G519",
  alerts: "Alerts!A2:E201",
  oddsIds: "Odds!A2:A51",
  odds: "Odds!B2:F51",
  reverify: "Audit!B1",
  audit: "Audit!A3:H1000",
  meta: "_caltab!B1",
  /** the network this tick read positions from, wherever that was chosen */
  network: "_caltab!D1",
  markets: "_caltab!A5:H304",
  positions: "_caltab!J5:S104",
  accounts: "_caltab!U5:Y104",
  /** coins each wallet holds, valued in the Settings currency */
  holdings: "_caltab!AA5:AH104",
  fiat: "Settings!B9",
};

/** Size of each tab the worker owns: every range it reads or writes must fit. */
export const GRID = { rowCount: 1000, columnCount: 50 };

/** Raise this to have sheets set up again: new tabs and styling are applied, typed cells stay. */
export const VERSION = 16;

export const TABS = ["Settings", "Drivers", "Orders", "Audit", "Risk", "_caltab", "Recurring", "Odds", "Intents", "Watches", "Alerts", "Dashboard", "ModelCells", "Policy"];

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

const live = (expr: string) => `=ARRAYFORMULA(IF(C7:C106="", "", ${expr}))`;
const lookup = (c: string) => `XLOOKUP(C7:C106, ${MARKET}, ${col(c)})`;
const TESTNET = '_caltab!$D$1<>"mainnet"';
const STALE_NA = 'NOW()-_caltab!$B$1>10/1440, "#N/A: stale"';
const pnl = ["L", "M", "N", "O", "P"];
const after = ["Q", "R", "S", "T", "U"];
const driverRows = (expr: string) => `=ARRAYFORMULA(IF(A110:A159="", "", ${expr}))`;
const driver = (c: string) => `XLOOKUP(A110:A159, Drivers!$A$2:$A$51, Drivers!$${c}$2:$${c}$51)`;
// change in the target per 1 USD of the driver, taken as linear
const perDollar = `${driver("H")}/${driver("I")}`;

/** Cells written once by setup. */
export const CONTENT: [string, (string | number | boolean)[][]][] = [
  ["Settings!A9:B9", [["Show money in (USD, EUR, GBP, INR, NGN, PHP, …; blank: USD)", ""]]],
  ["Settings!A11:B11", [["Prices: Data by CoinGecko (coingecko.com)", ""]]],
  ["_caltab!AA4:AH4", [["wallet", "coin", "amount", "price", "worth", "this week %", "priced by", "mint"]]],
  ["Settings!A1:B8", [["Wallets (public keys, comma separated; orders use the first)", ""], ["Run sensitivities", false], ["Positions: testnet or mainnet, read only (blank: testnet)", ""], ["Orders network", "Testnet"], ["Share model values with my AI: yes or no (blank: the dashboard's choice, else no)", ""], ["Load a ready model into ModelCells", ""], ["Private calendar: yes hides size and price in Caltab's events from now on (titles you write stay yours; finished orders are not rewritten)", ""], ["Follow a leader: their fill feed address (their trades appear in your calendar; nothing is ordered)", ""]]],
  ["Drivers!A1:P1", [["name", "driver cell", "kind (binary/continuous)", "bump", "target cell", "market (YES price if binary)", "hedge line cell (or none)", "swing", "driver move", "model hash", "units (+ buy, - sell)", "notional USD", "average fill", "residual swing", "status", "place hedge"]]],
  ["Orders!A1:U1", [["id", "market", "side (buy/sell)", "units", "limit", "not before (UTC)", "not after (UTC)", "mode (sign/presigned/tap)", "reduce only", "cap units", "status", "message", "review and sign", "fill price", "fill units", "fee", "transaction", "filled at (UTC)", "past fill rate % for this limit", "recurring line", "price guard (yes: presigned or tap; SOL, BTC, ETH)"]]],
  ["Recurring!A1:O1", [["line id", "market", "action (reduce/buy/sell/target)", "amount (reduce %, units, $ to buy or sell, or target position)", "every (daily, mon..sun)", "time (UTC)", "window minutes", "create minutes before", "limit % past the mark (max 2)", "mode (sign/presigned)", "cap units", "on", "last period (UTC)", "last order id", "status"]]],
  ["Odds!A1:F1", [["market id (PREDICT address or Jupiter marketId)", "status", "yes", "no", "question", "read at (UTC)"]]],
  ["Intents!A1:E1", [["say it, e.g. buy 0.5 SOL at 59 between 14:00 and 14:30 UTC", "what was understood", "status", "create", "order id"]]],
  ["Watches!A1:M1", [["id", "market (PM id for pm_yes)", "condition (price_above/below, funding_above/below, liq_below, pm_yes_above/below, time)", "value", "wallet (liq_below)", "cooldown minutes", "paused", "note", "action", "made by", "last fired (UTC)", "reading", "status"]]],
  ["Alerts!A1:E1", [["fired (UTC)", "watch id", "what", "drafted order id", "draft problem"]]],
  ["ModelCells!A1:M1", [["name", "role (driver/line/target/hedge)", "value", "formula (text, without =)", "market (YES price if binary)", "kind (binary/continuous)", "bump", "computed", "units (+ buy, - sell)", "notional USD", "average fill", "residual swing", "status"]]],
  ["Policy!A1:E1", [["market", "per order limit USD", "per day limit USD", "used today USD", "left today USD"]]],
  ["Audit!A1:B1", [["re-verify all", false]]],
  ["Audit!A2:H2", [["row id", "verdict", "market", "side", "units", "limit", "transaction", "receipt"]]],
  ["_caltab!A1", [["as of (UTC)"]]],
  ["_caltab!A4:Y4", [["market", "mark", "index", "price time", "funding %", "interval h", "next funding", "status", "", "wallet", "subaccount", "market", "size", "entry", "mark", "uPnL", "initial margin", "liq price", "liq distance %", "", "wallet", "subaccount", "effective collateral", "initial margin", "margin use %"]]],
  ["Risk!A4:B4", [["Positions from", "=_caltab!D1"]]],
  ["Risk!C1", [['=IF(NOW()-$B$1>10/1440, "STALE: these numbers are older than 10 minutes, do not rely on them", "")']]],
  ["Risk!A1:B3", [
    ["Data as of (UTC)", "=_caltab!B1"],
    ["Margin use % (highest subaccount)", `=IF(${STALE_NA}, IF(${TESTNET}, "n/a on testnet", IF(COUNT(${col("Y", 104)}), MAX(${col("Y", 104)}), "#N/A: no account")))`],
    ["Funding per day USD (+ received)", `=IF(${STALE_NA}, IF(COUNT(K7:K106), SUM(K7:K106), "#N/A: no positions"))`],
  ]],
  ["Risk!L5:Q5", [["P&L at shock %", "", "", "", "weekend gap", "liq distance % after shock"]]],
  // shock sizes are inputs; P6 is the weekend gap
  ["Risk!A6:U6", [["wallet", "subaccount", "market", "size", "entry", "mark", "uPnL", "initial margin", "liq price", "liq distance %", "funding/day", -10, -5, 5, 10, -8, "=L6", "=M6", "=N6", "=O6", "=P6"]]],
  ["Risk!A7", [[`=ARRAYFORMULA(IFNA(LET(t, FILTER(_caltab!$J$5:$S$104, ${col("L", 104)}<>""), IF(t="", IF(${TESTNET}, "n/a on testnet", "none"), t)), ""))`]]],
  ["Risk!K7", [[live(`-D7:D106*F7:F106*${lookup("E")}/100*24/${lookup("F")}`)]]],
  ...pnl.map((c): [string, string[][]] => [`Risk!${c}7`, [[live(`D7:D106*F7:F106*${c}$6/100`)]]]),
  ...after.map((c): [string, string[][]] => [`Risk!${c}7`, [[live(`IF(ISNUMBER(I7:I106), (I7:I106/(F7:F106*(1+${c}$6/100))-1)*100, I7:I106)`)]]]),
  ["Risk!A108:Q108", [["Your drivers (continuous, sized): each shock moves the driver by that % of the market's mark", "", "", "", "", "", "", "", "", "", "", "change in your target", "", "", "", "", "net with the sized hedge"]]],
  ["Risk!A109:E109", [["driver", "market", "hedge units", "mark", "target per $1"]]],
  ["Risk!A110", [[`=ARRAYFORMULA(IFNA(FILTER({Drivers!$A$2:$A$51, Drivers!$F$2:$F$51, Drivers!$K$2:$K$51}, Drivers!$C$2:$C$51="continuous", Drivers!$O$2:$O$51="ok"), ""))`]]],
  ["Risk!D110", [[driverRows(`XLOOKUP(B110:B159, ${MARKET}, ${col("B")})`)]]],
  ["Risk!E110", [[driverRows(perDollar)]]],
  ...pnl.map((c): [string, string[][]] => [`Risk!${c}110`, [[driverRows(`E110:E159*D110:D159*${c}$6/100`)]]]),
  ...after.map((c): [string, string[][]] => [`Risk!${c}110`, [[driverRows(`(E110:E159+C110:C159)*D110:D159*${c}$6/100`)]]]),
];
