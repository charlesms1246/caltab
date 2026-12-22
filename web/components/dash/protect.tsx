"use client";

// Sell by itself when the price moves: the stop is made here, and armed with the wallet on its own page.
import { useState } from "react";
import { money } from "@/components/dash/holdings";
import { Grid, Panel, Problem, sol, status } from "@/components/dash/parts";
import { newId } from "@/components/dash/trade";
import { link } from "@/components/site";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Holding, Stop } from "@/lib/api";
import { useSource, useStops } from "@/lib/live";
import { tx } from "@/lib/site";
import { FLOOR_PCT, promise, sellsAt, triggers } from "@/lib/stops";
import { useAddress } from "@/lib/wallet";

const HOURS = 24;
const SOL_MINT = "So11111111111111111111111111111111111111112";

export function Protect({ rows, fiat }: { rows?: Holding[]; fiat: string }) {
  const wallet = useAddress();
  const { source, reload } = useSource();
  const coins = (rows ?? []).filter((r) => r.priced && r.mint !== SOL_MINT && r.amount > 0);
  const [mint, setMint] = useState("");
  const [fall, setFall] = useState("5");
  const [rise, setRise] = useState("");
  const [trail, setTrail] = useState("");
  const [made, setMade] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const coin = coins.find((c) => c.mint === mint) ?? coins[0];
  const when = triggers(fall, rise, trail);
  const said = coin?.priced && when ? promise(coin.symbol, coin.amount, coin.value, when, (n) => money(n, fiat)) : null;
  const boxes: [string, string, (v: string) => void][] = [["Sell if it falls %", fall, setFall], ["Sell if it rises %", rise, setRise], ["Sell if it drops from its high %", trail, setTrail]];

  async function prepare() {
    if (!coin || !when) return;
    setError(undefined);
    setBusy(true);
    try {
      setMade((await source.stop(newId(), { wallet, coin: coin.mint, all: true, ...when, floorPct: FLOOR_PCT, hours: HOURS, surface: "dashboard" })).link);
      reload("stops");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section aria-label="Protect a coin" className="space-y-3 rounded-3xl border p-4">
        <h2 className="font-medium">Protect a coin you hold</h2>
        <div className="flex flex-wrap items-center gap-3">
          {coin && (
            <Select items={Object.fromEntries(coins.map((c) => [c.mint, c.symbol]))} value={coin.mint} onValueChange={(v) => (setMint(String(v)), setMade(undefined))}>
              <SelectTrigger aria-label="Coin to protect"><SelectValue /></SelectTrigger>
              <SelectContent>{coins.map((c) => <SelectItem key={c.mint} value={c.mint}>{c.symbol}</SelectItem>)}</SelectContent>
            </Select>
          )}
          {boxes.map(([name, value, set]) => (
            <label key={name} className="flex items-center gap-2 text-sm">
              {name}
              <Input className="w-20" inputMode="decimal" placeholder="off" value={value} onChange={(e) => (set(e.target.value), setMade(undefined))} />
            </label>
          ))}
        </div>
        {said ? (
          <p className="text-sm">{said.what} {said.least} It stops watching after {HOURS} hours.</p>
        ) : (
          <p className="text-sm text-muted-foreground">{!rows ? "Reading your coins…" : !coin ? "You hold no test coin with a price yet. Buy one above first." : "Fill in at least one percent, 0.1 or more. A fall or a drop can be at most 99."}</p>
        )}
        <Problem of={[error]} />
        {made ? (
          <p className="text-sm">Ready, and nothing has moved yet. <a href={made} className={link}>Review it and arm it in your wallet</a>.</p>
        ) : (
          <Button onClick={prepare} disabled={!said || busy || source.sample || !wallet}>{source.sample || !wallet ? "Sign in to protect" : "Prepare"}</Button>
        )}
        <p className="text-xs text-muted-foreground">
          Devnet only, and for coins still on their pump.fun launch curve. A stop you arm holds those coins in an unaudited devnet program until it sells or you cancel, so they leave the total above. One large trade can set it off. If the pool can&apos;t pay the least you accept, they stay unsold until you accept less.
        </p>
      </section>
      <Stops />
    </>
  );
}

const PAGE: Partial<Record<Stop["status"], string>> = { draft: "arm it", armed: "open or cancel", fired: "open", cancelled: "get the coins back", expired: "get the coins back" };
const explorer = (name: string, id: string | null) => id && <a key={name} href={/^https?:/.test(id) ? id : tx(id)} className={link} target="_blank" rel="noreferrer">{name}</a>;

function Stops() {
  const { source, reload } = useSource();
  const { data, error } = useStops();
  const [problem, setProblem] = useState<string>();
  const remove = (id: string) =>
    source.removeStop(id).then(() => (setProblem(undefined), reload("stops")), (e: Error) => setProblem(e.message));
  return (
    <>
      <Problem of={[problem, error]} />
      <Panel title={source.sample ? "Stops (sample data)" : "Stops"} flush>
        <Grid
          head={["Coins", "Status", "Price now", "Sells", "Price checks", "Links"]}
          empty={error ? "Could not be read." : "No stops yet."}
          rows={data?.map((s) => [
            `${s.units.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${s.coin}`,
            <span key="s" className="flex items-center gap-2">{status(s.status)}{s.proceedsSol ? `for ${sol(s.proceedsSol)} SOL` : ""}</span>,
            s.priceSol ? `${sol(s.priceSol)} SOL` : "no price",
            <span key="w">{sellsAt(s).map(([word, at]) => <span key={word} className="block">{word} {sol(at)} SOL</span>)}</span>,
            s.ticks.toLocaleString("en-US"),
            <span key="l" className="flex flex-wrap gap-x-3">
              {s.link && <a href={s.link} className={link}>{PAGE[s.status] ?? "details"}</a>}
              {s.status === "draft" && <button type="button" onClick={() => remove(s.id)} aria-label={`Remove the unarmed stop for ${s.coin}`} className={link}>remove</button>}
              {explorer("arm tx", s.tx.arm)}
              {explorer("sell tx", s.tx.sell)}
            </span>,
          ])}
        />
      </Panel>
    </>
  );
}
