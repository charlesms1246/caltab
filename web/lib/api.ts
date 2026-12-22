// The dashboard's calls. The site's own /api/* answers them, with the session cookie set at sign-in.
// Until hosted sign-up opens (NEXT_PUBLIC_HOSTED=1) a stand-in with sample data answers instead.

export type Row = {
  id: string;
  status: string;
  market: string;
  side: "buy" | "sell";
  units: number;
  limitPrice: number;
  notBefore: number;
  notAfter: number;
  mode: "sign" | "presigned" | "tap" | "bonded";
  /** runs only while Pyth's price is near the limit */
  pyth?: boolean;
  /** the order's own page; private to its owner */
  link: string;
  /** where it came from: sheet, calendar, notion, excel, dashboard, ai, quick or watch */
  surface?: string | null;
  fill?: { price: number; units: number; fee: number; signature: string; time: number; url?: string; currency?: "SOL" } | null;
};
export type Market = { status: string; mark: number | null; index: number | null; fundingRatePct: number | null; fundingIntervalSeconds: number | null; nextFundingTime: number | null; venue?: "pump"; mint?: string; takerFee?: number; tickSizeUsd?: number; lotSize?: number };
/** A new order as the relay takes it; times are Unix milliseconds, the limit is US dollars per coin, fee included. */
export type NewOrder = { wallet: string; market: string; side: "buy" | "sell"; units: number; limitPrice: number; notBefore: number; notAfter: number; mode: "sign"; reduceOnly: false; surface: "dashboard" };
export type Position = { market: string; size: number | null; entry: number | null; mark: number | null; unrealizedPnl: number | null; liquidationPrice: number | null };
export type State = { asOf: number; markets: Record<string, Market>; account: { positions: Position[] } | null };
export type Network = "devnet" | "mainnet";
/** A stop: coins put aside on devnet and sold when a price is crossed. Prices are SOL per coin. */
export type Stop = {
  id: string;
  coin: string;
  mint: string;
  wallet: string;
  units: number;
  status: "draft" | "armed" | "fired" | "sold" | "cancelled" | "expired" | "refunded";
  reason: string | null;
  stop: number | null;
  take: number | null;
  trailPct: number | null;
  floorPct: number;
  priceSol: number | null;
  priceUsd: number | null;
  armedPriceSol: number | null;
  highPriceSol: number | null;
  firedPriceSol: number | null;
  proceedsSol: number | null;
  /** how many times the price has been checked */
  ticks: number;
  expiry: number | null;
  /** the stop's own page, where it is armed; private to its owner */
  link: string;
  tx: { arm: string | null; fire: string | null; sell: string | null };
  words: string;
  surface: string | null;
};
export type NewStop = { wallet: string; coin: string; all: true; stopPct?: number; takePct?: number; trailPct?: number; floorPct: number; hours: number; surface: "dashboard" };
/** One holding in the user's currency; `priced` false means no price we trust, so it is not totalled. */
export type Holding = { symbol: string; mint: string; amount: number; source: string; weekPct: number | null } & ({ priced: true; price: number; value: number } | { priced: false });
export type Holdings = { wallet: string; network: Network; fiat: string; rows: Holding[]; total: number; attribution: string };
export type Event = { at: number; kind: string; ref: string; text: string };
export type Kind = "sheet" | "calendar" | "notion";
export type Connection = { id: string; kind: Kind; ref: string; code: string; status: "pending" | "active" | "error"; note: string; error: string; lastTickAt: number | null; checkedAt: number | null };
export type Limits = { perDayUsd?: number; markets?: Record<string, { perOrderUsd?: number; perDayUsd?: number }> };
export type Today = { day: string; totalUsd: number; markets: Record<string, number> };
export type Watch = { id: string; market: string; condition: string; value: number; paused: boolean; lastFired: number | null };
export type AgentLimits = { maxNotionalUsd?: number; draftsPerDay?: number; markets?: string[] };
export type Settings = { positions: "testnet" | "mainnet"; shareModelValues: boolean };
export type Token = { id: string; label: string; created: number };
export type Private = { url: string; note: string };
export type Overview = {
  asOf: number;
  rows: { total: number; byStatus: Record<string, number>; bySurface: Record<string, number> };
  limits: { policy: Limits; today: Today };
  next: Row[];
  fills: Row[];
  connections: Pick<Connection, "id" | "kind" | "status" | "note" | "lastTickAt" | "error">[];
  watches: { total: number; paused: number };
};
/** What happened to an order that traded or was bonded. */
export type Receipt = Pick<Row, "id" | "market" | "side" | "units" | "status" | "surface" | "notAfter" | "fill" | "link"> & {
  memo: string;
  tx: string | null;
  duty: { state: string; payout: number | string; claimable: boolean } | null;
  /** the page that claims the bond, only while it still pays */
  claimLink: string | null;
};
/** The public list of recent fills, off unless its owner turns it on. */
export type Feed = { on: boolean; url: string | null };
export type Telegram = { available: boolean; linked: boolean; bot: string | null };
export type Deleted = { removed: number; kept: { id: string; why: string }[] };

export interface CaltabApi {
  /** true while nothing is stored or sent anywhere */
  readonly sample: boolean;
  /** the text the wallet is asked to sign, made by the service so that it works once */
  challenge(wallet: string): Promise<{ message: string; ticket: string }>;
  verify(ticket: string, signature: Uint8Array): Promise<void>;
  logout(everywhere?: boolean): Promise<void>;
  /** whom the session cookie signs in */
  me(): Promise<{ wallet: string; balanceLamports?: number | null }>;
  rows(): Promise<Row[]>;
  /** what the wallet holds, valued in `fiat` (devnet: coins priced from their pool; mainnet: by CoinGecko) */
  holdings(network: Network, fiat: string): Promise<Holdings>;
  /** makes a pending order; its link opens the page where the wallet reviews and signs it */
  order(id: string, order: NewOrder): Promise<Row>;
  stops(): Promise<Stop[]>;
  /** makes a stop that does nothing until it is armed from its link */
  stop(id: string, stop: NewStop): Promise<Stop>;
  /** only one that is not armed */
  removeStop(id: string): Promise<void>;
  /** counts, what is next, the latest fills, limits and connections, in one read */
  overview(): Promise<Overview>;
  /** prices and funding of every market, and the signed-in wallet's positions */
  state(network: Settings["positions"]): Promise<State>;
  /** the last two hours of each market's mark, oldest first */
  history(markets: string[]): Promise<Record<string, [time: number, price: number][]>>;
  receipts(): Promise<Receipt[]>;
  feed(): Promise<Feed>;
  saveFeed(on: boolean): Promise<void>;
  telegram(): Promise<Telegram>;
  /** the bot's address with a code that links the chat which presses Start there */
  telegramCode(): Promise<{ code: string; url: string }>;
  unlinkTelegram(): Promise<void>;
  events(): Promise<Event[]>;
  connections(): Promise<Connection[]>;
  connect(add: { kind: Kind; ref: string; tokenBox?: string }): Promise<void>;
  disconnect(id: string): Promise<void>;
  tokens(): Promise<Token[]>;
  /** the token is returned this once */
  makeToken(label: string): Promise<{ id: string; token: string }>;
  removeToken(id: string): Promise<void>;
  limits(): Promise<{ policy: Limits; today: Today }>;
  saveLimits(policy: Limits): Promise<void>;
  watches(): Promise<Watch[]>;
  settings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<void>;
  agent(): Promise<AgentLimits>;
  saveAgent(agent: AgentLimits): Promise<void>;
  quickPage(): Promise<Private>;
  calendarFeed(): Promise<Private>;
  rotate(which: "ics" | "quick" | "feed"): Promise<void>;
  deleteData(): Promise<Deleted>;
}

/** Called when the service no longer knows this session. */
export const session = { ended: () => {} };

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  const got = await res.json().catch(() => null);
  if (res.ok && got) return got as T;
  if (res.status === 401) session.ended();
  throw new Error(got?.error ?? `the service answered ${res.status}`);
}

const done = async (path: string, method: string, body?: unknown) => void (await call(path, method, body));

const live: CaltabApi = {
  sample: false,
  challenge: (wallet) => call("/auth/challenge", "POST", { wallet }),
  verify: (ticket, signature) => done("/auth/verify", "POST", { ticket, signature: btoa(String.fromCharCode(...signature)) }),
  logout: (everywhere = false) => done("/auth/logout", "POST", { everywhere }),
  me: () => call("/me"),
  rows: async () => (await call<{ rows: Row[] }>("/rows")).rows,
  holdings: (network, fiat) => call(`/holdings?network=${network}&fiat=${encodeURIComponent(fiat)}`),
  order: (id, order) => call(`/rows/${id}`, "PUT", order),
  stops: async () => (await call<{ stops: Stop[] }>("/stops")).stops,
  stop: (id, stop) => call(`/stops/${id}`, "PUT", stop),
  removeStop: (id) => done(`/stops/${id}`, "DELETE"),
  history: async (markets) => (await call<{ series: Record<string, [number, number][]> }>(`/markets/history?markets=${encodeURIComponent(markets.join(","))}&span=2h`)).series,
  receipts: async () => (await call<{ receipts: Receipt[] }>("/receipts")).receipts,
  feed: () => call("/feed"),
  saveFeed: (on) => done("/feed", "PUT", { on }),
  telegram: () => call("/telegram"),
  telegramCode: () => call("/telegram/code", "POST"),
  unlinkTelegram: () => done("/telegram", "DELETE"),
  overview: () => call("/overview"),
  state: (network) => call(`/state?network=${network}`),
  events: async () => (await call<{ events: Event[] }>("/events")).events,
  connections: async () => (await call<{ connections: Connection[] }>("/connections")).connections,
  connect: (add) => done("/connections", "POST", add),
  disconnect: (id) => done(`/connections/${id}`, "DELETE"),
  tokens: async () => (await call<{ tokens: Token[] }>("/tokens")).tokens,
  makeToken: (label) => call("/tokens", "POST", { label }),
  removeToken: (id) => done(`/tokens/${id}`, "DELETE"),
  limits: () => call("/policy"),
  saveLimits: (policy) => done("/policy", "PUT", policy),
  watches: async () => (await call<{ watches: Watch[] }>("/watches")).watches,
  settings: () => call("/settings"),
  saveSettings: (settings) => done("/settings", "PUT", settings),
  agent: async () => (await call<{ agent: AgentLimits }>("/agent")).agent,
  saveAgent: (agent) => done("/agent", "PUT", agent),
  quickPage: () => call("/quick"),
  calendarFeed: () => call("/ics"),
  rotate: (which) => done("/links/rotate", "POST", { which }),
  deleteData: () => call("/me", "DELETE"),
};

const HOUR = 3_600_000;
const at = (hours: number) => Date.UTC(2026, 11, 8, 22) + hours * HOUR;

function sample(): CaltabApi {
  let policy: Limits = { perDayUsd: 5000, markets: { SOL: { perOrderUsd: 500, perDayUsd: 2000 } } };
  let agent: AgentLimits = { maxNotionalUsd: 200, draftsPerDay: 10, markets: ["SOL"] };
  const connection = (id: string, kind: Kind, ref: string, status: Connection["status"]): Connection => ({ id, kind, ref, code: "SAMPLE22", status, note: "", error: "", lastTickAt: status === "active" ? Date.now() : null, checkedAt: Date.now() });
  let connections = [connection("000000000007", "sheet", "sample-risk-sheet", "active"), connection("000000000008", "calendar", "sample@calendar", "pending")];
  let tokens: Token[] = [];
  let sharing = false;
  let settings: Settings = { positions: "testnet", shareModelValues: false };
  const row = (id: string, side: Row["side"], units: number, limitPrice: number, from: number, status: string, mode: Row["mode"] = "sign"): Row => ({
    id, market: "PULSE", side, units, limitPrice, notBefore: at(from), notAfter: at(from + 0.5), mode, status, link: "",
  });
  const nothing: Private = { url: "", note: "A private address appears here once you sign in to the hosted service." };
  const made: CaltabApi = {
    sample: true,
    challenge: async (wallet) => ({
      ticket: "sample",
      message: `${location.host} wants you to sign in with your Solana account:\n${wallet}\n\nSign in to Caltab. This signs no transaction and moves no funds.\n\nURI: ${location.origin}\nVersion: 1\nChain ID: devnet\nNonce: ${crypto.randomUUID().replaceAll("-", "")}\nIssued At: ${new Date().toISOString()}`,
    }),
    verify: async () => {},
    logout: async () => {},
    me: async () => ({ wallet: "" }),
    order: async () => {
      throw new Error("Sign in with your wallet to place an order");
    },
    stop: async () => {
      throw new Error("Sign in with your wallet to protect a coin");
    },
    removeStop: async () => {},
    // two made-up stops, labelled as such on the page
    stops: async () => {
      const stop = (id: string, over: Partial<Stop>): Stop => ({
        id, coin: "PULSE", mint: "AX8THq4kE2utvd22KPJTau1ZKx92VzFw8SRUoyWYZXBg", wallet: "", units: 500_000, status: "armed", reason: null, stop: 2.375e-9, take: 3e-9, trailPct: null, floorPct: 20,
        priceSol: 2.5e-9, priceUsd: 3.3e-7, armedPriceSol: 2.5e-9, highPriceSol: 2.52e-9, firedPriceSol: null, proceedsSol: null, ticks: 128, expiry: Date.now() + 12 * HOUR, link: "", tx: { arm: null, fire: null, sell: null }, words: "", surface: "dashboard", ...over,
      });
      return [stop("00000000000a", {}), stop("00000000000b", { status: "sold", reason: "trail", stop: null, take: null, trailPct: 15, highPriceSol: 2.9e-9, firedPriceSol: 2.45e-9, proceedsSol: 0.0012, ticks: 903, surface: "sheet" })];
    },
    // sample numbers, labelled as such on the page
    holdings: async (network, fiat) => {
      const rate = fiat === "usd" ? 1 : 0.93;
      const rows: Holding[] = [
        { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", amount: 2.5, source: "CoinGecko", weekPct: -3.1, priced: true, price: 130 * rate, value: 325 * rate },
        { symbol: "PULSE", mint: "AX8THq4kE2utvd22KPJTau1ZKx92VzFw8SRUoyWYZXBg", amount: 1_200_000, source: network === "mainnet" ? "CoinGecko" : "devnet pool", weekPct: null, priced: true, price: 3.3e-7 * rate, value: 0.396 * rate },
        { symbol: "ODD", mint: "NoPoodMint111111111111111111111111111111111", amount: 5000, source: "devnet pool", weekPct: null, priced: false },
      ];
      return { wallet: "", network, fiat, rows, total: (325 + 0.396) * rate, attribution: "Data by CoinGecko" };
    },
    rows: async () => [
      { ...row("000000000001", "sell", 500_000, 3.2e-7, 1, "pending"), surface: "notion" },
      { ...row("000000000002", "buy", 1_200_000, 3.4e-7, -2, "filled"), surface: "sheet", fill: { price: 2.4e-9, units: 1_200_000, fee: 0.000029, signature: "sample", time: at(-1.9), currency: "SOL" } },
      { ...row("000000000003", "buy", 3_000_000, 3.3e-7, -5, "missed"), surface: "calendar" },
      { ...row("000000000009", "buy", 3_000_000, 3.4e-7, -3, "filled"), surface: "dashboard", fill: { price: 2.5e-9, units: 3_000_000, fee: 0.000075, signature: "sample", time: at(-2.9), currency: "SOL" } },
    ],
    history: async (markets) =>
      Object.fromEntries(
        markets.map((symbol) => {
          const base = symbol === "BTC" ? 97_250 : symbol === "ETH" ? 3410 : 60.4;
          return [symbol, Array.from({ length: 120 }, (_, i) => [Date.now() - (120 - i) * 60_000, base * (1 + (Math.sin(i / 11) + Math.sin(i / 4) / 3) / 150)] as [number, number])];
        }),
      ),
    receipts: async () =>
      (await made.rows())
        .filter((r) => r.fill || r.status === "missed")
        .map((r) => ({ ...r, memo: `caltab:${r.id}`, tx: null, duty: r.status === "missed" ? { state: "open", payout: 20_000_000, claimable: false } : null, claimLink: null })),
    feed: async () => ({ on: sharing, url: null }),
    saveFeed: async (on) => void (sharing = on),
    telegram: async () => ({ available: false, linked: false, bot: null }),
    telegramCode: async () => ({ code: "", url: "" }),
    unlinkTelegram: async () => {},
    state: async () => {
      // sample coins, priced as the live ones are: in dollars, with pump.fun's fee
      const coin = (mark: number): Market => ({ status: "active", mark, index: null, fundingRatePct: null, fundingIntervalSeconds: null, nextFundingTime: null, venue: "pump", takerFee: 0.01, tickSizeUsd: 10 ** (Math.floor(Math.log10(mark)) - 3), lotSize: 1 });
      return { asOf: Date.now(), markets: { PULSE: coin(3.3e-7), FROGCAT: coin(1.8e-8) }, account: null };
    },
    events: async () => [
      { at: at(0), kind: "draft", ref: "000000000001", text: "Drafted from a Notion row: sell 500,000 PULSE" },
      { at: at(-1.9), kind: "fill", ref: "000000000002", text: "Filled: buy 1,200,000 PULSE" },
      { at: at(-4.5), kind: "miss", ref: "000000000003", text: "Missed: the window closed before it was signed" },
    ],
    connections: async () => connections,
    connect: async ({ kind, ref }) => void (connections = [...connections, connection(crypto.randomUUID().slice(-12), kind, ref, "pending")]),
    disconnect: async (id) => void (connections = connections.filter((c) => c.id !== id)),
    tokens: async () => tokens,
    makeToken: async (label) => {
      const id = crypto.randomUUID().slice(-12);
      tokens = [...tokens, { id, label, created: Date.now() }];
      return { id, token: "sample-token-that-opens-nothing" };
    },
    removeToken: async (id) => void (tokens = tokens.filter((t) => t.id !== id)),
    limits: async () => ({ policy, today: { day: "2026-12-08", totalUsd: 119, markets: { SOL: 119 } } }),
    saveLimits: async (next) => void (policy = next),
    watches: async () => [
      { id: "000000000005", market: "PULSE", condition: "price_below", value: 3e-7, paused: false, lastFired: null },
      { id: "000000000006", market: "BTC", condition: "funding_above", value: 0.01, paused: true, lastFired: at(-30) },
    ],
    settings: async () => settings,
    saveSettings: async (next) => void (settings = next),
    agent: async () => agent,
    saveAgent: async (next) => void (agent = next),
    quickPage: async () => nothing,
    calendarFeed: async () => nothing,
    rotate: async () => {},
    deleteData: async () => ({ removed: 0, kept: [] }),
    overview: async () => {
      const rows = await made.rows();
      const count = (key: (r: Row) => string) => rows.reduce((n: Record<string, number>, r) => ((n[key(r)] = (n[key(r)] ?? 0) + 1), n), {});
      return {
        asOf: Date.now(),
        rows: { total: rows.length, byStatus: count((r) => r.status), bySurface: count((r) => r.surface ?? "unknown") },
        limits: await made.limits(),
        next: rows.filter((r) => r.status === "pending" || r.status === "signed"),
        fills: rows.filter((r) => r.fill),
        connections,
        watches: { total: 2, paused: 1 },
      };
    },
  };
  return made;
}

/** Stand-in data, which is also what a visitor who has not signed in is shown. */
export const demo: CaltabApi = sample();
export const api: CaltabApi = process.env.NEXT_PUBLIC_HOSTED === "1" ? live : demo;
