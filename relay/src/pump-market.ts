// The listed pump.fun coins in the shape /v1/state serves markets, so the sheet and calendar read them
// like any other market. Nothing is invented: a coin with no pool or no SOL price has a null mark.
import { prices } from "./coingecko.ts";
import { poolInfo, resolveCoin } from "./pump-read.ts";
import type { PumpVenue } from "./pump.ts";

// about 4 significant figures of the price, so a tick is never coarser than 0.1% of it
export const tickFor = (usd: number) => 10 ** (Math.floor(Math.log10(usd)) - 3);

export async function pumpMarkets(rpc: Parameters<typeof poolInfo>[0], venue: PumpVenue, solUsd: number | null, now: number, symbols: string[] | null = null) {
  const out: Record<string, unknown> = {};
  await Promise.all(
    venue.markets
      .filter((m) => !symbols || symbols.includes(m.symbol))
      .map(async (m) => {
        const info = await poolInfo(rpc, m.mint).catch(() => null);
        const mark = info && solUsd ? info.priceSol * solUsd : null;
        out[m.symbol] = {
          status: info ? "active" : "no pool",
          mark,
          index: null,
          priceTime: info ? now : null,
          fundingRatePct: null,
          fundingIntervalSeconds: null,
          nextFundingTime: null,
          takerFee: info ? info.feeBps / 10_000 : 0,
          tickSizeUsd: mark ? tickFor(mark) : 0,
          lotSize: 1,
          // what makes it a coin rather than a perp
          venue: "pump",
          mint: m.mint,
          priceSol: info?.priceSol ?? null,
        };
      }),
  );
  // the list's own order, not the order the reads finished in
  return Object.fromEntries(venue.markets.filter((m) => m.symbol in out).map((m) => [m.symbol, out[m.symbol]]));
}

// Coins the caller names by mint, resolved on the chain: only a coin with a curve or a pool is served. The mark is
// CoinGecko's price by mint, the same price a mainnet order is checked against; null when it has none.
export async function mintMarkets(rpc: Parameters<typeof poolInfo>[0], mints: string[], now: number) {
  const usd = await prices(mints).catch(() => new Map<string, number | null>());
  const out: Record<string, unknown> = {};
  await Promise.all(
    mints.map(async (mint) => {
      const [coin, info] = await Promise.all([resolveCoin(rpc, mint).catch(() => null), poolInfo(rpc, mint).catch(() => null)]);
      if (!coin) return;
      const mark = usd.get(mint) ?? null;
      out[mint] = {
        status: "active", mark, index: null, priceTime: mark ? now : null,
        fundingRatePct: null, fundingIntervalSeconds: null, nextFundingTime: null,
        takerFee: info ? info.feeBps / 10_000 : 0, tickSizeUsd: mark ? tickFor(mark) : 0, lotSize: 1,
        venue: "pump", mint, priceSol: info?.priceSol ?? null,
      };
    }),
  );
  return out;
}
