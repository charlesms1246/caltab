"use client";

// Which data the dashboard shows, the user's own or the demo's, and the reads its pages share.
import { createContext, useContext } from "react";
import { api, demo, type CaltabApi, type Network } from "@/lib/api";
import { moving } from "@/lib/stops";
import { reload, useData } from "@/lib/store";

const Context = createContext<{ source: CaltabApi; scope: string }>({ source: demo, scope: "demo" });

export function Source({ wallet, children }: { wallet: string; children: React.ReactNode }) {
  return <Context.Provider value={{ source: wallet ? api : demo, scope: wallet || "demo" }}>{children}</Context.Provider>;
}

/** The calls to make changes with, and to read again afterwards. */
export function useSource() {
  const { source, scope } = useContext(Context);
  return { source, reload: (name: string) => reload(`${scope}:${name}`) };
}

function useRead<T>(name: string | null, read: (source: CaltabApi) => Promise<T>, every?: number) {
  const { source, scope } = useContext(Context);
  return useData(name && `${scope}:${name}`, () => read(source), every);
}

export const useOverview = () => useRead("overview", (s) => s.overview(), 20_000);
export const useHoldings = (network: Network, fiat: string) => useRead(`holdings:${network}:${fiat}`, (s) => s.holdings(network, fiat), 60_000);
/** Read every 2 seconds, but only while a stop is armed or being sold. */
export function useStops() {
  const read = (s: CaltabApi) => s.stops();
  return useRead("stops", read, moving(useRead("stops", read).data) ? 2_000 : undefined);
}
export const useRows = () => useRead("rows", (s) => s.rows(), 20_000);
export const useEvents = () => useRead("events", (s) => s.events(), 30_000);
export const useConnections = (waiting = false) => useRead("connections", (s) => s.connections(), waiting ? 20_000 : undefined);
export const useLimits = () => useRead("limits", (s) => s.limits());
export const useWatches = () => useRead("watches", (s) => s.watches());
export const useSettings = () => useRead("settings", (s) => s.settings());
export const useAgent = () => useRead("agent", (s) => s.agent());
export const useTokens = () => useRead("tokens", (s) => s.tokens());
export const useFeed = () => useRead("ics", (s) => s.calendarFeed());
export const useQuickPage = () => useRead("quick", (s) => s.quickPage());
export const useHistory = (markets: string[]) => useRead(markets.length ? `history:${markets.join(",")}` : null, (s) => s.history(markets), 300_000);
export const useReceipts = () => useRead("receipts", (s) => s.receipts(), 30_000);
export const useTelegram = (waiting = false) => useRead("telegram", (s) => s.telegram(), waiting ? 5_000 : undefined);
export const useShare = () => useRead("feed", (s) => s.feed());

export const useMarkets = (network: "testnet" | "mainnet") => useRead(`state:${network}`, (s) => s.state(network), 30_000);

export function usePrices() {
  const network = useSettings().data?.positions;
  return useRead(network ? `state:${network}` : null, (s) => s.state(network!), 30_000);
}
