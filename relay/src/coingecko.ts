// CoinGecko is the only price source for the long tail: token prices by Solana mint, the user's own
// currency, and the week's change. A token CoinGecko cannot price stays unpriced; nothing is guessed.
const DAY = 86_400;
const cache = new Map<string, { until: number; value: Promise<any> }>();

async function get(path: string, ttlMs: number) {
  const hit = cache.get(path);
  if (hit && hit.until > Date.now()) return hit.value;
  const base = process.env.COINGECKO_BASE ?? "https://pro-api.coingecko.com/api/v3";
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error("COINGECKO_API_KEY is not set");
  const header = base.includes("pro-api") ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
  const value = fetch(base + path, { headers: { [header]: key, accept: "application/json" }, signal: AbortSignal.timeout(10_000) }).then(async (res) => {
    if (!res.ok) throw new Error(`CoinGecko answered ${res.status} for ${path.split("?")[0]}`);
    return res.json();
  });
  cache.set(path, { until: Date.now() + ttlMs, value });
  value.catch(() => cache.delete(path));
  return value;
}

const positive = (x: unknown) => {
  const n = Number(x);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** USD per whole token for each mainnet mint; null where CoinGecko has no price. */
export async function prices(mints: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const asked = [...new Set(mints)];
  for (const m of asked) if (!MINT.test(m)) throw new Error(`not a Solana mint: ${m}`);
  for (let i = 0; i < asked.length; i += 30) {
    const batch = asked.slice(i, i + 30);
    const body = await get(`/onchain/simple/networks/solana/token_price/${batch.join(",")}`, 30_000);
    const found = body?.data?.attributes?.token_prices ?? {};
    for (const m of batch) out.set(m, positive(found[m]));
  }
  return out;
}

export const price = async (mint: string) => (await prices([mint])).get(mint) ?? null;

/** Units of `fiat` per US dollar, or null if CoinGecko does not list that currency. */
export async function perUsd(fiat: string): Promise<number | null> {
  if (fiat === "usd") return 1;
  if (!/^[a-z]{3}$/.test(fiat)) return null;
  const rates = (await get("/exchange_rates", 600_000))?.rates ?? {};
  const [usd, to] = [rates.usd, rates[fiat]];
  if (to?.type !== "fiat" || !positive(usd?.value) || !positive(to.value)) return null;
  return to.value / usd.value;
}

/** Percent change of the token's USD price over the last seven days, from its deepest pool; null if unknown. */
export async function weekChange(mint: string): Promise<number | null> {
  if (!MINT.test(mint)) return null;
  const pools = await get(`/onchain/networks/solana/tokens/${mint}/pools?page=1`, 6 * 3600_000);
  const pool = String(pools?.data?.[0]?.id ?? "").replace(/^solana_/, "");
  if (!MINT.test(pool)) return null;
  const body = await get(`/onchain/networks/solana/pools/${pool}/ohlcv/day?limit=8&currency=usd&token=${mint}`, 600_000);
  const list: number[][] = body?.data?.attributes?.ohlcv_list ?? [];
  const [now, before] = [list[0], list.find((c) => c[0] <= (list[0]?.[0] ?? 0) - 7 * DAY)];
  const [a, b] = [positive(now?.[4]), positive(before?.[4])];
  return a && b ? (a / b - 1) * 100 : null;
}

export type Holding = { symbol: string; mirror: string; amount: number };
export type Valued = Holding & ({ priced: true; price: number; value: number; weekPct: number | null } | { priced: false });

/** Each holding valued in the user's currency. Unpriced holdings are listed but left out of the total. */
export async function value(holdings: Holding[], fiat: string) {
  const rate = await perUsd(fiat);
  if (rate === null) throw new Error(`we don't have a rate for ${fiat.toUpperCase()}`);
  const usd = await prices(holdings.map((h) => h.mirror));
  const weeks = await Promise.all(holdings.map((h) => weekChange(h.mirror).catch(() => null)));
  const rows: Valued[] = holdings.map((h, i) => {
    const p = usd.get(h.mirror);
    return p ? { ...h, priced: true, price: p * rate, value: h.amount * p * rate, weekPct: weeks[i] } : { ...h, priced: false };
  });
  return { fiat, rows, total: rows.reduce((t, r) => t + (r.priced ? r.value : 0), 0), source: "Data by CoinGecko" };
}
