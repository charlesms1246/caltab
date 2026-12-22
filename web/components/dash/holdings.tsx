"use client";

// The home page: one answer, what your coins are worth in your own money.
import { useState } from "react";
import { Grid, Panel, Problem, tone } from "@/components/dash/parts";
import { Protect } from "@/components/dash/protect";
import { Trade } from "@/components/dash/trade";
import { link } from "@/components/site";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Network } from "@/lib/api";
import { useHoldings, useSource } from "@/lib/live";

const CURRENCIES = ["usd", "eur", "gbp", "inr", "ngn", "php", "cad", "aud", "myr"];
const CURRENCY_NAMES = Object.fromEntries(CURRENCIES.map((c) => [c, c.toUpperCase()]));

/** Money as people read it: cents for normal amounts, four significant figures for tiny coin prices. */
export const money = (n: number, fiat: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: fiat.toUpperCase(), ...(Math.abs(n) < 1 && n !== 0 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 2 }) }).format(n);
const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 2 });
const week = (pct: number | null) => (pct === null ? "–" : <span className={tone(pct)}>{`${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(1)}%`}</span>);

export function Holdings() {
  // shortcut: the choice is not remembered between visits; store it if people ask
  const [network, setNetwork] = useState<Network>("devnet");
  const [fiat, setFiat] = useState("usd");
  const { source } = useSource();
  const { data: h, error } = useHoldings(network, fiat);
  const unpriced = h?.rows.filter((r) => !r.priced).length ?? 0;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={network} onValueChange={(v) => setNetwork(v as Network)}>
          <TabsList aria-label="Network">
            <TabsTrigger value="devnet">Test (devnet)</TabsTrigger>
            <TabsTrigger value="mainnet">Real (mainnet)</TabsTrigger>
          </TabsList>
        </Tabs>
        <Select items={CURRENCY_NAMES} value={fiat} onValueChange={(v) => setFiat(String(v))}>
          <SelectTrigger aria-label="Show in"><SelectValue /></SelectTrigger>
          <SelectContent>{CURRENCIES.map((c) => <SelectItem key={c} value={c}>{c.toUpperCase()}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <Problem of={[error]} />
      <section aria-live="polite" data-tour="holdings">
        <p className="text-sm text-muted-foreground">{source.sample ? "Sample wallet: sign in to see yours" : "Your wallet is worth about"}</p>
        <p className="text-4xl font-semibold tracking-tight tabular-nums">{h ? money(h.total, fiat) : <Skeleton className="h-10 w-48" />}</p>
        {unpriced > 0 && <p className="mt-1 text-sm text-muted-foreground">{unpriced} {unpriced === 1 ? "coin has" : "coins have"} no price we trust, so {unpriced === 1 ? "it isn't" : "they aren't"} counted.</p>}
      </section>
      {network === "devnet" ? <><Trade /><Protect rows={h?.rows} fiat={fiat} /></> : <p className="text-sm text-muted-foreground">Real money: set Orders network to Mainnet in your sheet, calendar or Notion and name the coin by its address. Caltab isn&apos;t audited yet, so we suggest trying it on devnet first.</p>}
      <Panel title="What you hold" flush>
        <Grid
          head={["Coin", "Amount", "Price", "Worth", "This week"]}
          empty="Nothing here yet."
          rows={h?.rows.map((r) => [
            r.symbol,
            amount(r.amount),
            r.priced ? money(r.price, fiat) : "no price",
            r.priced ? money(r.value, fiat) : "not counted",
            week(r.weekPct),
          ])}
        />
      </Panel>
      <p className="text-xs text-muted-foreground">
        {network === "devnet" ? "Test coins are priced from their own pump.fun pool, and SOL from CoinGecko. " : ""}
        <a href="https://www.coingecko.com/en/api" className={link} target="_blank" rel="noreferrer">Data by CoinGecko</a>
      </p>
    </>
  );
}
