// The worst price an order from the page allows.
import type { Market } from "./api.ts";

const ROOM_PCT = 5; // price room beyond the fee: a coin order may wait for a signature while the price moves

/** The worst price per coin, fee included, rounded toward the market on its tick. */
export function worst(side: "buy" | "sell", m: Pick<Market, "mark" | "takerFee" | "tickSizeUsd">) {
  const pct = ROOM_PCT + (m.takerFee ?? 0) * 100;
  const raw = m.mark! * (1 + ((side === "buy" ? 1 : -1) * pct) / 100);
  const tick = m.tickSizeUsd || raw / 1e4;
  return Number(((side === "buy" ? Math.floor : Math.ceil)(raw / tick) * tick).toPrecision(12));
}
