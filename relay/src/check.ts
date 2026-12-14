// Before you buy: a few plain facts about a token from CoinGecko, each said as good, a warning, or unknown.
// The limits are our own judgment, not CoinGecko's. A token CoinGecko does not know gets no verdict.
import { get } from "./coingecko.ts";

export type Point = { ok: boolean | null; say: string };
export type Check = { known: false; say: string } | { known: true; name: string; symbol: string; points: Point[]; attribution: string };

const DAY = 86_400_000;
const THIN_USD = 10_000;
const YOUNG_DAYS = 7;
const TOP10_PCT = 50;
const DEV_PCT = 10;

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}k` : `$${Math.round(n)}`);

export async function tokenCheck(mint: string, network: "devnet" | "mainnet", now = Date.now()): Promise<Check> {
  if (network === "devnet") return { known: false, say: "This is a devnet test coin. CoinGecko only knows real (mainnet) tokens, so we can't vouch for it." };
  const info = await get(`/onchain/networks/solana/tokens/${mint}/info`, 600_000).catch(() => null);
  const a = info?.data?.attributes;
  if (!a) return { known: false, say: "CoinGecko doesn't know this token, so we can't vouch for it. Be careful." };
  const pools = (await get(`/onchain/networks/solana/tokens/${mint}/pools?page=1`, 600_000).catch(() => null))?.data ?? [];

  const points: Point[] = [];
  const flag = (v: unknown, no: string, yes: string) => points.push(v === "no" ? { ok: true, say: no } : v === "yes" ? { ok: false, say: yes } : { ok: null, say: `${no.replace(/^Nobody/, "We don't know if anyone")}` });
  flag(a.mint_authority, "Nobody can create more of it", "Someone can still create more of it, which can lower its value");
  flag(a.freeze_authority, "Nobody can freeze your coins", "Its creator can freeze your coins so you can't sell");
  if (a.is_honeypot === "yes") points.push({ ok: false, say: "It looks like a trap: people may not be able to sell it" });

  const top10 = Number(a.holders?.distribution_percentage?.top_10);
  if (Number.isFinite(top10)) points.push({ ok: top10 <= TOP10_PCT, say: `The 10 biggest holders own ${Math.round(top10)}% of it${top10 > TOP10_PCT ? ", so a few people can move its price" : ""}` });
  const dev = Number(a.developer_holding_percentage);
  if (Number.isFinite(dev) && dev > DEV_PCT) points.push({ ok: false, say: `Its creator still holds ${Math.round(dev)}%` });

  const liquidity = pools.reduce((t: number, p: any) => t + (Number(p.attributes?.reserve_in_usd) || 0), 0);
  if (pools.length) points.push({ ok: liquidity >= THIN_USD, say: liquidity >= THIN_USD ? `About ${usd(liquidity)} sits in its trading pools` : `Only about ${usd(liquidity)} sits in its trading pools, so a sale can move the price a lot` });
  const first = Math.min(...pools.map((p: any) => Date.parse(p.attributes?.pool_created_at)).filter(Number.isFinite));
  if (Number.isFinite(first)) {
    const days = Math.floor((now - first) / DAY);
    points.push({ ok: days >= YOUNG_DAYS, say: days >= YOUNG_DAYS ? `It has traded for ${days} days` : `It started trading ${days === 0 ? "today" : `${days} day${days > 1 ? "s" : ""} ago`}` });
  }
  return { known: true, name: String(a.name ?? ""), symbol: String(a.symbol ?? ""), points, attribution: "Data by CoinGecko" };
}
