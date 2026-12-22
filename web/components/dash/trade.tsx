"use client";

// Buy or sell a coin from the page: the order is made here, then the wallet reviews and signs it on its own page.
import { useState } from "react";
import { Problem } from "@/components/dash/parts";
import { money } from "@/components/dash/holdings";
import { link } from "@/components/site";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMarkets, useSource } from "@/lib/live";
import { worst } from "@/lib/trade";
import { useAddress } from "@/lib/wallet";

const WINDOW_MS = 3_600_000;
export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function Trade() {
  const wallet = useAddress();
  const { source } = useSource();
  const { data: state } = useMarkets("testnet");
  const coins = Object.entries(state?.markets ?? {}).filter(([, m]) => m.venue === "pump" && m.status === "active" && m.mark);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [coin, setCoin] = useState("PULSE");
  const [amount, setAmount] = useState("1");
  const [made, setMade] = useState<{ link: string; until: number } | null>(null);
  const [error, setError] = useState<string>();
  const m = state?.markets[coin];
  const n = Number(amount);
  // a buy is said in dollars, a sell in coins
  const units = m?.mark && n > 0 ? Math.floor(side === "buy" ? n / m.mark : n) : 0;
  const limit = m?.mark ? worst(side, m) : 0;

  async function place() {
    setError(undefined);
    const now = Date.now();
    try {
      const row = await source.order(newId(), { wallet, market: coin, side, units, limitPrice: limit, notBefore: now, notAfter: now + WINDOW_MS, mode: "sign", reduceOnly: false, surface: "dashboard" });
      setMade({ link: row.link, until: now + WINDOW_MS });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <section aria-label="Buy or sell" className="space-y-3 rounded-3xl border p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={side} onValueChange={(v) => (setSide(v as "buy" | "sell"), setMade(null))}>
          <TabsList aria-label="Buy or sell">
            <TabsTrigger value="buy">Buy</TabsTrigger>
            <TabsTrigger value="sell">Sell</TabsTrigger>
          </TabsList>
        </Tabs>
        <Select items={Object.fromEntries(coins.map(([s]) => [s, s]))} value={coin} onValueChange={(v) => (setCoin(String(v)), setMade(null))}>
          <SelectTrigger aria-label="Coin"><SelectValue /></SelectTrigger>
          <SelectContent>{coins.map(([s]) => <SelectItem key={s} value={s}>{s}</SelectItem>)}</SelectContent>
        </Select>
        <label className="flex items-center gap-2 text-sm">
          {side === "buy" ? "Spend $" : "Coins to sell"}
          <Input className="w-32" inputMode="decimal" value={amount} onChange={(e) => (setAmount(e.target.value), setMade(null))} />
        </label>
      </div>
      {m?.mark && units > 0 ? (
        <p className="text-sm">
          {side === "buy" ? `You get about ${units.toLocaleString("en-US")} ${coin} for about ${money(units * m.mark, "usd")}.` : `You get about ${money(units * m.mark, "usd")} for ${units.toLocaleString("en-US")} ${coin}.`}{" "}
          Worst case you {side === "buy" ? "pay" : "receive"} {money(units * limit, "usd")}, pump.fun&apos;s fee included. You have one hour to sign.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">{state ? "Say how much." : "Reading prices…"}</p>
      )}
      <Problem of={[error]} />
      {made ? (
        <p className="text-sm">
          Order ready. <a href={made.link} className={link}>Review it and sign in your wallet</a> before {time(made.until)}.
        </p>
      ) : (
        <Button onClick={place} disabled={!units || source.sample || !wallet}>{source.sample || !wallet ? "Sign in to trade" : "Prepare order"}</Button>
      )}
      <p className="text-xs text-muted-foreground">Test coins on devnet. Nothing moves until you sign in your own wallet.</p>
    </section>
  );
}
