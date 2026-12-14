// What a place the user works in (Notion, a spreadsheet) gives the core and gets back.
// The core computes everything; a surface only reads the owner's input and shows results.
// Plain data only: no ranges, no spreadsheet types. Times are Unix milliseconds; null means
// "no value", never zero. Every item has a stable id so a surface can update it in place:
// market symbol; wallet + subaccount + market; model cell name; driver name; order id.
//
// State between ticks lives with the item it describes, not in the worker. For the owner check a
// surface stores `ownerMark(...)` on the item: only the worker can make it, so nobody else who can
// edit the item can pass their words off as the owner's.
import { createHmac } from "node:crypto";

/** Proof that these words were the owner's when the worker last saw them. */
export const ownerMark = (secret: string, itemId: string, words: string, window?: { from: number; to: number }) =>
  createHmac("sha256", secret).update(JSON.stringify(["caltab-owner", itemId, words, window?.from ?? null, window?.to ?? null])).digest("base64url");

/** One named cell of the user's model. */
export type ModelCell = {
  /** letters, digits, _ and spaces; unique, compared without case */
  name: string;
  /** driver: bumped or flipped. line: computed. target: what the hedge protects. hedge: the hedge's own line. */
  role: "driver" | "line" | "target" | "hedge";
  /** a typed number; a cell has either this or a formula */
  value?: number;
  /** e.g. "revenue - 5000 * [SOL price]"; names with spaces go in [brackets] */
  formula?: string;
  /** drivers only: the Phoenix market to hedge with, or for a binary driver the YES price as text */
  market?: string;
  kind?: "binary" | "continuous";
  /** continuous drivers: how far to move it each way */
  bump?: number;
};

/** The hosted dashboard's settings, used where the document leaves its own empty. */
export type Prefs = { positions: "testnet" | "mainnet"; shareModelValues: boolean };

export type Settings = {
  /** settings left out because someone else last edited them, as the owner's words were not proved */
  skipped?: string[];
  /** public addresses; orders are for the first */
  wallets: string[];
  /** which network positions are shown from */
  positions: "testnet" | "mainnet";
  /** where orders are made: devnet unless the owner says Mainnet */
  ordersNetwork?: "devnet" | "mainnet";
  /** a leader's fill feed to follow */
  follow?: string;
  /** calendar events then carry no size or price */
  privateCalendar?: boolean;
  /** "Share model values with my AI": off unless the owner turns it on */
  shareValues?: boolean;
};

/** Words the owner wrote. A surface returns only the owner's own, never anyone else's. */
export type Intent = {
  /** stable id of the object that holds the words (a page id) */
  id: string;
  words: string;
  /** when the surface itself says when */
  window?: { from: number; to: number };
  /** the owner asked for it to become an order */
  create: boolean;
  /** the order already made from it */
  rowId?: string;
  /** what the surface last showed for that order */
  status?: string;
};

export type MarketView = { symbol: string; mark: number | null; index: number | null; fundingRatePct: number | null; nextFundingTime: number | null };

export type PositionView = {
  wallet: string;
  subaccount: number;
  market: string;
  size: number | null;
  entry: number | null;
  mark: number | null;
  unrealizedPnl: number | null;
  liquidationPrice: number | null;
};

/** One driver's hedge. Numbers are null unless status is "ok". units: + buy, - sell. */
export type HedgeResult = {
  driver: string;
  market: string;
  swing: number | null;
  units: number | null;
  notional: number | null;
  avgFill: number | null;
  residual: number | null;
  status: string;
  kind?: "binary" | "continuous";
  /** the driver's and target's values, sent on only if the owner shares them */
  value?: number | null;
  target?: { name: string; value: number | null };
};

export type OrderView = {
  id: string;
  market: string;
  side: "buy" | "sell";
  units: number;
  limit: number;
  from: number;
  to: number;
  status: string;
  /** review-and-sign page */
  link: string;
  /** explorer page of the run, once there is one */
  tx: string;
};

export type AuditLine = { id: string; verdict: string; tx: string; memo: string };

/** What was understood from one intent, and the order made from it. */
export type Answer = { readback: string; status: string; rowId?: string; link?: string; tx?: string };

/** A model cell as computed: value null with the reason when it cannot be. */
export type ModelValue = { name: string; value: number | null; error?: string };

/** The stored memory is not ours to trust (changed, cut, or from before it was signed). */
export class MemoryRejected extends Error {}

/** A standing order as the owner typed it; the same fields as a Recurring tab line. */
export type RecurringLine = {
  id: string;
  market: string;
  action: string;
  /** units, a percent for "reduce", or dollars like "$10" */
  amount: number | string;
  every: string;
  /** HH:MM, UTC */
  time: string;
  window: number;
  before: number;
  limitPct: number;
  mode: string;
  cap?: number;
  on: boolean;
  /** pre-signed orders run only while Pyth's price is near the limit */
  guard?: boolean;
};

/** A condition to be told about. For "time", value is Unix milliseconds. */
export type WatchSpec = { id: string; market: string; condition: string; value: number; wallet?: string; cooldownMinutes: number; paused: boolean; note?: string };

export type Published = {
  asOf: number;
  /** empty when all is well; otherwise why this tick drafted nothing or computed no hedge */
  status: string;
  model: ModelValue[];
  markets: MarketView[];
  /** positions and hedges are null when their input could not be read: leave what is shown */
  positions: PositionView[] | null;
  hedges: HedgeResult[] | null;
  orders: OrderView[];
  audit: AuditLine[];
  /** null when the limits could not be read: blank the numbers shown */
  policy?: import("./policy.ts").PolicyLine[] | null;
};

export interface Surface {
  /** shown in order rows as where they came from */
  name: string;
  settings(): Promise<Settings>;
  /**
   * Whether this setup may serve the surface now. Two setups on one page would each answer every line, so
   * one that finds another's recent claim steps aside, after saying so on the surface. Without it: always.
   */
  lease?(now: number): Promise<boolean>;
  model(): Promise<ModelCell[]>;
  /** Only the owner's words: the item was made by the owner, and written by the owner or unchanged since its mark. */
  intents(): Promise<Intent[]>;
  /**
   * Writes one intent's readback, called after any order it made exists on the relay. With a rowId
   * the "create" tick is cleared in the same write. Order ids are derived from the intent, so a
   * repeat after a failure orders nothing twice. Never write to an item that failed the owner check.
   */
  answer(id: string, answer: Answer): Promise<void>;
  /** drivers whose "place the hedge" the owner ticked */
  placements(): Promise<string[]>;
  /** clears that tick, saying what came of it; called after the order exists */
  clearPlacement(driver: string, note: string, rowId?: string): Promise<void>;
  /** shows the results, writing only what changed */
  publish(state: Published): Promise<void>;
  /** ids of the orders that have an item here now, whoever made the item */
  orderPages(): Promise<string[]>;
  /** a text the core keeps between ticks, so it can tell that something was removed; throws MemoryRejected if it was changed by anyone else, and any other error if it could not be read */
  memory(): Promise<string>;
  remember(value: string): Promise<void>;
  /** the owner's recurring lines and watches; lines() throws rather than leave one out */
  lines(): Promise<RecurringLine[]>;
  /** a watch the surface cannot trust comes back as `skipped` with the reason, and is left as the relay has it */
  watches(): Promise<(WatchSpec | { id: string; skipped: string })[]>;
  /** what happened to one line or watch, shown beside it */
  note(itemId: string, text: string): Promise<void>;
}
