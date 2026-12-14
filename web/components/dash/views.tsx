"use client";

// The console's pages besides the home page: every order, and what traded.
import Link from "next/link";
import { useState } from "react";
import { clock, fillLink, fillPrice, Grid, orderLink, Panel, Problem, SOURCES, sourceOf, status } from "@/components/dash/parts";
import { link } from "@/components/site";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Row } from "@/lib/api";
import { useEvents, useReceipts, useRows, useSource } from "@/lib/live";

function Fills({ rows, side }: { rows?: Row[]; side?: React.ReactNode }) {
  return (
    <Panel title="Recent fills" flush side={side}>
      <Grid
        head={["Time (UTC)", "Order", "Price", "Fee", "Transaction"]}
        empty="No fills yet."
        rows={rows?.filter((r) => r.fill).sort((a, b) => b.fill!.time - a.fill!.time).map((r) => [clock(r.fill!.time), orderLink(r), fillPrice(r), fillPrice(r, "fee"), fillLink(r)])}
      />
    </Panel>
  );
}

/** Downloads from the signed-in account; a demo has nothing to download. */
function Export({ what }: { what: ("orders" | "fills" | "positions")[] }) {
  const { source } = useSource();
  const style = buttonVariants({ variant: "outline", size: "sm" });
  return (
    <div className="flex flex-wrap gap-2">
      {what.map((name) =>
        source.sample ? (
          <Button key={name} variant="outline" size="sm" disabled title="Sign in to export">Export {name} (CSV)</Button>
        ) : (
          <a key={name} href={`/api/export?what=${name === "orders" ? "rows" : name}&format=csv`} download={`caltab-${name}.csv`} className={style}>Export {name} (CSV)</a>
        ),
      )}
    </div>
  );
}

/** Orders and their receipts are two pages of one section. */
function OrderPages({ on }: { on: "orders" | "receipts" }) {
  return (
    <Tabs value={on}>
      <TabsList>
        <TabsTrigger value="orders" nativeButton={false} render={<Link href="/app/orders" />}>Orders</TabsTrigger>
        <TabsTrigger value="receipts" nativeButton={false} render={<Link href="/app/orders/receipts" />}>Receipts</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

export function Receipts() {
  const { data, error } = useReceipts();
  return (
    <>
      <OrderPages on="receipts" />
      <Problem of={[error]} />
      <Panel title="Receipts" flush>
        <Grid
          head={["Order", "From", "Status", "Fill", "Memo", "On chain"]}
          empty="Nothing has traded yet."
          rows={data?.map((r) => {
            const name = `${r.side === "buy" ? "Buy" : "Sell"} ${r.units} ${r.market}`;
            return [
              r.link ? <a key="o" href={r.link} className={link}>{name}</a> : name,
              SOURCES[r.surface ?? ""] ?? "Other",
              status(r.status),
              r.fill ? fillPrice(r) : "–",
              r.memo,
              r.tx ? <a key="t" href={r.tx} className={link}>explorer</a> : "–",
            ];
          })}
        />
      </Panel>
    </>
  );
}

export function Orders() {
  const { data: rows, error } = useRows();
  const events = useEvents();
  const [only, setOnly] = useState("All");
  const sources = ["All", ...new Set((rows ?? []).map(sourceOf))];
  const shown = rows?.filter((r) => only === "All" || sourceOf(r) === only).sort((a, b) => b.notBefore - a.notBefore);
  return (
    <>
      <Problem of={[error, events.error]} />
      <div className="flex flex-wrap items-center justify-between gap-4">
        <OrderPages on="orders" />
        <Export what={["orders", "fills"]} />
      </div>
      <Tabs value={only} onValueChange={setOnly}>
        <TabsList className="max-w-full justify-start overflow-x-auto">
          {sources.map((s) => <TabsTrigger key={s} value={s}>{s}</TabsTrigger>)}
        </TabsList>
      </Tabs>
      <Panel title="Orders" flush data-tour="orders" side={shown && `${shown.length}`}>
        <Grid
          head={["Order", "From", "Opens (UTC)", "Closes (UTC)", "Status", "Fill", "Transaction"]}
          empty="No orders yet."
          rows={shown?.map((r) => [orderLink(r), sourceOf(r), clock(r.notBefore), clock(r.notAfter), status(r.status), r.fill ? fillPrice(r) : "–", fillLink(r)])}
        />
      </Panel>
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <Fills rows={shown} />
        <Panel title="Log" flush>
          <Grid head={["Time (UTC)", "What happened"]} empty="Nothing yet." rows={events.data?.map((e) => [clock(e.at), <span key="t" className="whitespace-normal">{e.text}</span>])} />
        </Panel>
      </div>
    </>
  );
}
