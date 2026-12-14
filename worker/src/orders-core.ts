// The rules for keeping a surface's orders in step with the relay, on plain data. Every surface
// goes through these, so none of them can offer an order twice or drop one that is signed.
import type { Action } from "./calendar.ts";
import type { ApiError } from "./google.ts";

export type Relay = (path: string, method?: string, body?: unknown) => Promise<any>;

/** The order as the relay takes it. Times are Unix milliseconds. */
/** Markets the relay has a Pyth price feed for. */
export const GUARDED = ["SOL", "BTC", "ETH"];
export const NO_GUARD = `the price guard is for presigned or tap orders in ${GUARDED.join(", ")}`;

export type OrderBody = {
  /** only ever "mainnet": devnet is what the relay assumes */
  network?: "mainnet";
  /** run only while Pyth's price is near the limit */
  pyth?: boolean;
  wallet: string;
  market: string;
  side: "buy" | "sell";
  units: number;
  limitPrice: number;
  notBefore: number;
  notAfter: number;
  mode: string;
  reduceOnly: boolean;
  maxUnits?: number;
};
/** What the relay last accepted from this surface, by order id. Only these are ever deleted. */
export type Known = Record<string, OrderBody>;

export const RAN = "ran on chain, fill not read";
/** Statuses after which an order may already have run, or never will. */
export const FINISHED = ["sent", "filled", "missed", "cancelled", RAN];

/** A link from the relay, or nothing: only https (or this computer) goes into a surface or calendar. */
export function safeLink(link: unknown) {
  try {
    const url = new URL(String(link));
    return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost") ? url.href : "";
  } catch {
    return "";
  }
}

/** A relay row as surfaces show it: safe links, and a run without a read fill said as such. */
function checked(state: any) {
  const ran = state.ran === true && state.status !== "filled";
  // with no fill to link to, the account that only a run of this order creates
  const account = ran && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(state.account) ? `https://explorer.solana.com/address/${state.account}?cluster=devnet` : "";
  return { ...state, status: ran ? RAN : state.status, link: safeLink(state.link), receipt: account || safeLink(state.fill?.url) };
}

export type States = Map<string, any>;
export const relayRows = async (relay: Relay): Promise<States> => new Map((await relay("/v1/rows")).rows.map((x: any) => [x.id, checked(x)]));

/**
 * The surface saw this order signed or finished, and this relay does not know it (another relay,
 * or a lost database). Putting it again would offer the same order for signing twice.
 */
export const isLost = (states: States, id: string, shownStatus: unknown) => !states.has(id) && ["signed", ...FINISHED].includes(String(shownStatus));

/**
 * Puts the order if it is new or changed, and says what to show for it. `from` is where the order was
 * written, for the dashboard; the relay keeps what the first save said.
 */
export async function offer(relay: Relay, states: States, known: Known, id: string, body: OrderBody | string, from = "sheet") {
  let problem = "";
  let held = false;
  if (typeof body === "string") problem = body;
  else if (!states.has(id) || JSON.stringify(body) !== JSON.stringify(known[id])) {
    try {
      // the surface is not part of `known`: naming it must not make an order look changed
      states.set(id, checked(await relay(`/v1/rows/${id}`, "PUT", { ...body, surface: from })));
      known[id] = body;
    } catch (e) {
      const { status, message } = e as ApiError;
      if (status !== 400 && status !== 409) throw e;
      // the relay's own words: signed already, just offered for signing, or holding a deposit
      problem = message;
      held = status === 409;
    }
  }
  const state = states.get(id);
  // the relay may still hold an earlier version, which stays signable
  if (problem && known[id] && state) problem += " (the relay still holds the previous version)";
  // a row the relay holds on to keeps its status; "refused" would let another relay take it as new
  const status: string = problem && !(held && state) && (!state || state.status === "pending") ? "refused" : (state?.status ?? "");
  return { status, problem, state };
}

/**
 * Withdraws every order this surface no longer has. One the relay will not let go of (signed,
 * just offered, or holding a deposit) is kept, and asked again next time.
 */
export async function withdraw(relay: Relay, states: States, known: Known, keep: Set<string>) {
  const held: { id: string; reason: string; link: string }[] = [];
  for (const id of Object.keys(known)) {
    if (keep.has(id)) continue;
    try {
      if (states.has(id)) await relay(`/v1/rows/${id}`, "DELETE");
      states.delete(id);
      delete known[id];
    } catch (e) {
      if ((e as ApiError).status !== 409) throw e;
      held.push({ id, reason: (e as ApiError).message, link: states.get(id)?.link ?? "" });
    }
  }
  return held;
}

/** The calendar's view: one action per order the relay holds. */
export const actionsFor = (states: States, known: Known): Action[] =>
  Object.entries(known).flatMap(([id, body]) => {
    const state = states.get(id);
    return state
      ? [{ id, status: state.status, link: state.link, receipt: state.receipt || undefined, notBefore: body.notBefore, notAfter: body.notAfter, order: { side: body.side, units: body.units, market: body.market, limitPrice: body.limitPrice } }]
      : [];
  });
