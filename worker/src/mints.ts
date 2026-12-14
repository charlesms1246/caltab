// A coin named by its mint, typed in words or a title, is asked of the relay on the orders network.
import type { Relay } from "./orders.ts";

// a whole word of 32 to 44 base58 characters
const MINT = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g;
export const looksLikeMint = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

/** The state with the mint-named coins found in `texts` added to its markets, keyed by mint. Mainnet only: devnet coins are listed. */
export async function withMints(relay: Relay, ordersOn: "devnet" | "mainnet", texts: string[], state: any) {
  if (ordersOn !== "mainnet") return state;
  const asked = [...new Set(texts.flatMap((t) => t.match(MINT) ?? []))].filter((m) => !(m in state.markets)).slice(0, 10);
  if (!asked.length) return state;
  // a relay that cannot answer leaves the words as they were: the sentence then says it does not know the coin
  const got = await relay(`/v1/state?network=mainnet&markets=${asked.join(",")}`).catch(() => null);
  return got?.markets ? { ...state, markets: { ...state.markets, ...got.markets } } : state;
}
