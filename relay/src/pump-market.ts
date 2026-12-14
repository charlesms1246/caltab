// The listed pump.fun coins in the shape /v1/state serves markets, so the sheet and calendar read them
// like any other market. Nothing is invented: a coin with no pool or no SOL price has a null mark.
import { poolInfo } from "./pump-read.ts";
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
