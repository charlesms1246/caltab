"use client";

import { Info, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Copy } from "@/components/copy";
import { clock, Confirm, Panel, Problem } from "@/components/dash/parts";
import { startTour } from "@/components/tour";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { AgentLimits, Deleted, Private, Settings } from "@/lib/api";
import { useAgent, useFeed, useQuickPage, useSettings, useShare, useSource, useTokens } from "@/lib/live";
import { saveName, useName } from "@/lib/name";
import { forget, useAddress } from "@/lib/wallet";

const row = "flex flex-wrap items-center justify-between gap-4 text-sm";
const NETWORKS = { testnet: "testnet", mainnet: "mainnet (read only)" };

function Display({ value }: { value: Settings }) {
  const { source, reload } = useSource();
  const [problem, setProblem] = useState("");
  const save = (change: Partial<Settings>) => source.saveSettings({ ...value, ...change }).then(() => reload("settings"), (e: Error) => setProblem(e.message));
  return (
    <div className="flex flex-col gap-4">
      <div className={row}>
        <span>Positions from</span>
        <Select items={NETWORKS} value={value.positions} onValueChange={(positions) => save({ positions: positions as Settings["positions"] })}>
          <SelectTrigger aria-label="Positions from"><SelectValue /></SelectTrigger>
          <SelectContent>
            {Object.entries(NETWORKS).map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <label className={row}>
        Share model values with my AI
        <Switch checked={value.shareModelValues} onCheckedChange={(shareModelValues) => save({ shareModelValues })} />
      </label>
      <Problem of={[problem]} />
    </div>
  );
}

function Agent({ value = {}, loading }: { value?: AgentLimits; loading?: boolean }) {
  const { source } = useSource();
  const [max, setMax] = useState(value.maxNotionalUsd?.toString() ?? "");
  const [drafts, setDrafts] = useState(value.draftsPerDay?.toString() ?? "");
  const [markets, setMarkets] = useState(value.markets?.join(", ") ?? "");
  const [said, setSaid] = useState("");
  const amount = (v: string) => (v.trim() === "" ? undefined : Math.max(0, Number(v)));
  function save(e: React.FormEvent) {
    e.preventDefault();
    const list = markets.toUpperCase().split(/[\s,]+/).filter(Boolean);
    source.saveAgent({ maxNotionalUsd: amount(max), draftsPerDay: amount(drafts), markets: list.length ? list : undefined })
      .then(() => setSaid(source.sample ? "Saved in this demo only." : "Saved."), (error: Error) => setSaid(error.message));
  }
  const field = (label: string, v: string, set: (v: string) => void, props: React.ComponentProps<"input">) => (
    <label className="flex flex-col gap-1 text-sm text-muted-foreground">{label}<Input className="text-foreground" disabled={loading} value={v} onChange={(e) => set(e.target.value)} {...props} /></label>
  );
  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      {field("Largest order, USD", max, setMax, { type: "number", min: 0, step: "any", placeholder: "No cap of its own" })}
      {field("Drafts per day (max 100)", drafts, setDrafts, { type: "number", min: 0, max: 100, placeholder: "Up to 100" })}
      {field("Markets (empty: any)", markets, setMarkets, { type: "text", placeholder: "SOL, BTC" })}
      <div className="flex items-center gap-2">
        <Button type="submit" disabled={loading}>Save</Button>
        <p role="status" className="text-sm">{said}</p>
      </div>
    </form>
  );
}

/** A private address on one line, with what can be done to it beside it. */
function Line({ value, label, onReplace }: { value: string; label: string; onReplace: () => void }) {
  return (
    <Copy value={value} label={label}>
      <Tooltip>
        <TooltipTrigger render={<span />}>
          <Confirm ask="Replace it? The old address stops working." yes="Replace" onYes={onReplace} variant="outline" size="icon-sm" aria-label={`Replace ${label}`}><RefreshCw /></Confirm>
        </TooltipTrigger>
        <TooltipContent>Replace</TooltipContent>
      </Tooltip>
    </Copy>
  );
}

function Address({ title, link, which }: { title: string; link: { data?: Private; error?: string }; which: "ics" | "quick" }) {
  const { source, reload } = useSource();
  const [problem, setProblem] = useState("");
  const replace = () => source.rotate(which).then(() => (setProblem(""), reload(which)), (e: Error) => setProblem(`Not replaced, the old address still works: ${e.message}`));
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="font-medium">{title}</p>
      {link.data?.url ? (
        <Line value={link.data.url} label={title} onReplace={replace} />
      ) : (
        <p className="text-muted-foreground">{source.sample ? "Sign in to see yours." : (link.data?.note ?? "Loading…")}</p>
      )}
      <Problem of={[link.error, problem]} />
    </div>
  );
}

function Tokens() {
  const { source, reload } = useSource();
  const { data, error } = useTokens();
  const [problem, setProblem] = useState("");
  return (
    <div className="flex flex-col gap-2 text-sm">
      {!data && !error && <Skeleton className="h-4" />}
      {data?.length === 0 && <p className="text-muted-foreground">No tokens.</p>}
      {data?.map((t) => (
        <div key={t.id} className={row}>
          <span>{t.label} <span className="text-muted-foreground">{clock(t.created)} UTC</span></span>
          <Button variant="ghost" size="sm" onClick={() => source.removeToken(t.id).then(() => (setProblem(""), reload("tokens")), (e: Error) => setProblem(`Not removed, it still works: ${e.message}`))}>Remove</Button>
        </div>
      ))}
      <Problem of={[error, problem]} />
    </div>
  );
}

function Share() {
  const { source, reload } = useSource();
  const { data, error } = useShare();
  const [problem, setProblem] = useState("");
  const after = (change: Promise<void>) => change.then(() => (setProblem(""), reload("feed")), (e: Error) => setProblem(e.message));
  if (!data) return error ? <Problem of={[error]} /> : <Skeleton className="h-10" />;
  return (
    <div className="flex flex-col gap-4">
      <label className={row}>
        Public list of my fills
        <Switch checked={data.on} onCheckedChange={(on) => after(source.saveFeed(on))} />
      </label>
      <p className="text-sm text-muted-foreground">While on, anyone with the address sees your last 7 days of fills. <strong className="font-medium text-foreground">Followers can find your wallet on chain.</strong></p>
      {data.url && <Line value={data.url} label="the fills address" onReplace={() => after(source.rotate("feed"))} />}
      <Problem of={[problem]} />
    </div>
  );
}

function Name({ wallet }: { wallet: string }) {
  const saved = useName(wallet);
  const [typed, setTyped] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  function save(e: React.FormEvent) {
    e.preventDefault();
    saveName(wallet, typed ?? saved);
    setTyped(null);
    setSaid("Saved on this device.");
  }
  return (
    <form onSubmit={save} className="flex flex-col gap-2 text-sm">
      <label className="flex flex-col gap-1 text-muted-foreground">
        Profile name
        <Input className="text-foreground" maxLength={32} disabled={!wallet} placeholder={wallet ? "What to call you" : "Sign in to set one"} value={typed ?? saved} onChange={(e) => (setTyped(e.target.value), setSaid(""))} />
      </label>
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={!wallet}>Save</Button>
        <p role="status">{said}</p>
      </div>
    </form>
  );
}

function Account() {
  const { source } = useSource();
  const address = useAddress();
  const [done, setDone] = useState<Deleted | null>(null);
  const [problem, setProblem] = useState("");
  const failed = (e: Error) => setProblem(e.message);
  if (done)
    return (
      <div role="status" className="flex flex-col gap-2 text-sm">
        <p>{source.sample ? "A demo stores nothing." : `Deleted, with ${done.removed} order${done.removed === 1 ? "" : "s"}. You are signed out.`}</p>
        {done.kept.length > 0 && <ul className="list-disc pl-5">{done.kept.map((k) => <li key={k.id}>{k.id}: {k.why}</li>)}</ul>}
        {!source.sample && <Button variant="outline" className="self-start" onClick={forget}>Done</Button>}
      </div>
    );
  return (
    <div className="flex flex-col gap-4">
      <Name key={address} wallet={address} />
      <Separator />
      <div className={row}>
        <span>Dashboard tour</span>
        <Button variant="outline" size="sm" onClick={startTour}>Replay</Button>
      </div>
      <Separator />
      <div className={row}>
        <span>Your data</span>
        <Confirm ask="Disconnect everything and delete your data?" yes="Delete" onYes={() => source.deleteData().then((gone) => (saveName(address, ""), setDone(gone)), failed)} variant="destructive" size="sm">Delete</Confirm>
      </div>
      <Problem of={[problem]} />
    </div>
  );
}

export function SettingsView() {
  const settings = useSettings();
  const agent = useAgent();
  const feed = useFeed();
  const quick = useQuickPage();
  return (
    <>
      <Problem of={[settings.error, agent.error]} />
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <Panel
            title="Sheet and Notion"
            side={
              <Tooltip>
                <TooltipTrigger aria-label="About these settings"><Info className="size-4" /></TooltipTrigger>
                <TooltipContent className="max-w-64">A value typed in your sheet&apos;s or Notion&apos;s Settings wins. Existing sheets: clear Settings B5 to let the switch apply.</TooltipContent>
              </Tooltip>
            }
          >
            {settings.data ? <Display value={settings.data} /> : <Skeleton className="h-20" />}
          </Panel>
          <Panel title="Private addresses">
            <div className="flex flex-col gap-4">
              <Address title="Calendar feed" link={feed} which="ics" />
              <Separator />
              <Address title="Quick-trade page" link={quick} which="quick" />
            </div>
          </Panel>
          <Panel title="Share my fills">
            <Share />
          </Panel>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <Panel title="What your AI may draft">
            <Agent key={JSON.stringify(agent.data)} value={agent.data} loading={!agent.data} />
          </Panel>
          <Panel title="Account">
            <Account />
          </Panel>
          <Panel title="Tokens">
            <Tokens />
          </Panel>
        </div>
      </div>
    </>
  );
}
