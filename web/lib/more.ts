// What Caltab does beyond the first order, said once for every page that lists it.
export const MORE: [title: string, line: string][] = [
  ["Copy trading", "Follow a leader's opt-in feed of fills. Each fill becomes a suggestion in your calendar, and nothing is ordered until you sign your own."],
  ["Private calendar", "Events show only \"Caltab order\" and a code, the status and the signing link, and no trade."],
  ["Before you buy", "Each buy shows what CoinGecko knows about the coin: who can mint or freeze it, how much money sits in its pools, how old it is."],
  ["Receipts and export", "Each fill has a receipt with its memo and its link on chain, and orders and fills export as CSV."],
];

export const SOON: [title: string, line: string][] = [
  ["Telegram", "Hear of orders to sign, fills and misses in a chat."],
];


// how the service is kept safe beyond holding no key
export const PROTECTED: [title: string, line: string][] = [
  ["Strict headers", "Signing pages and answers go out with security headers that stop framing and stray scripts."],
  ["Rate limits", "One address can only ask so much of the relay."],
  ["Public feeds only", "A followed feed is fetched only from public addresses, with a size limit."],
  ["A restore drill", "The database has been brought back from a backup on a copy, without touching the live one."],
];
