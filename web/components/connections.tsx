"use client";

// Every tool Caltab joins to, as cards. A card opens the way to connect it.
import { Bot, Check } from "lucide-react";
import { useRef, useState } from "react";
import { Copy, middle } from "@/components/copy";
import { clock, Confirm, Problem } from "@/components/dash/parts";
import { link } from "@/components/site";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { Connection, Kind } from "@/lib/api";
import { useConnections, useConnector, useSource, useTelegram } from "@/lib/live";
import { ASSISTANTS, MCP_URL, openIn } from "@/lib/agent-prompt";
import { MARKS } from "@/lib/marks";
import { canSeal, seal } from "@/lib/seal";
import { TEMPLATE_URL } from "@/lib/site";
import { cn } from "@/lib/utils";

const SERVICE_ACCOUNT = process.env.NEXT_PUBLIC_SERVICE_ACCOUNT_EMAIL;

// what each kind is shared with how, what is pasted, and the proof that it is yours, which is copied
const KINDS: Record<Kind, { share?: string; ref: string; where: string; next: string; text: (code: string) => string }> = {
  sheet: { share: "Share the sheet as editor with", ref: "Paste its link", where: "Put the code in cell A1 of a tab named \"Caltab code\"", next: "Then Caltab gives a code to put in cell A1 of a tab named \"Caltab code\".", text: (code) => code },
  calendar: { share: "Share the calendar, with edit rights, with", ref: "Paste the calendar ID", where: "Add an event with this title", next: "Then Caltab gives a code to use as the title of an event.", text: (code) => `Caltab code ${code}` },
  notion: { ref: "Paste the page link", where: "Add this line to the page", next: "Then Caltab gives a line to add to the page.", text: (code) => `Caltab code ${code}` },
};

type Tool = Kind | "excel" | "ai" | "telegram";
const TOOLS: [Tool, string][] = [["sheet", "Google Sheets"], ["calendar", "Google Calendar"], ["notion", "Notion"], ["excel", "Excel"], ["ai", "Your AI (MCP)"]];
const SOON: [keyof typeof MARKS, string][] = [["slack", "Slack"], ["jira", "Jira"], ["discord", "Discord"]];
const isKind = (tool: Tool): tool is Kind => tool in KINDS;

function Mark({ tool, small }: { tool: Tool | keyof typeof MARKS; small?: boolean }) {
  const size = small ? "size-6" : "size-8";
  if (tool === "ai") return <Bot aria-hidden className={size} />;
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn(size, "fill-current")}>
      <path d={MARKS[tool]} />
    </svg>
  );
}

/** Numbered steps; a step that is done shows a tick, one that is not yet due is dimmed. */
function Steps({ items }: { items: { done?: boolean; later?: boolean; body: React.ReactNode }[] }) {
  return (
    <ol className="flex flex-col gap-5 text-sm">
      {items.map(({ done, later, body }, i) => (
        <li key={i} className={cn("flex gap-3", later && "text-muted-foreground")}>
          <span aria-hidden className={cn("grid size-6 shrink-0 place-items-center rounded-full border text-xs font-medium", done && "border-transparent bg-foreground text-background")}>{done ? <Check className="size-3.5" /> : i + 1}</span>
          <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">{body}</div>
        </li>
      ))}
    </ol>
  );
}

const when = (c: Connection) => (c.status === "active" && c.lastTickAt ? `Refreshed ${clock(c.lastTickAt)} UTC` : c.checkedAt ? `Checked ${clock(c.checkedAt)} UTC` : "Not checked yet");

/** Sheets, Calendar and Notion: share it, paste where it is, and prove it is yours. */
function KindSetup({ kind }: { kind: Kind }) {
  const { source, reload } = useSource();
  const { data: list } = useConnections();
  const mine = list?.filter((c) => c.kind === kind) ?? [];
  const [adding, setAdding] = useState(false);
  const [ref, setRef] = useState("");
  const [token, setToken] = useState("");
  const [said, setSaid] = useState("");
  const kinds = KINDS[kind];
  const blocked = kind === "notion" && !source.sample && !canSeal;
  const form = list !== undefined && (mine.length === 0 || adding);
  const share = kinds.share && SERVICE_ACCOUNT && !source.sample && <Copy value={SERVICE_ACCOUNT} label="the service account address" />;
  const remove = (c: Connection) => source.disconnect(c.id).then(() => reload("connections"), (e: Error) => setSaid(e.message));

  async function add(e: React.FormEvent) {
    e.preventDefault();
    try {
      const tokenBox = kind === "notion" && token && canSeal ? await seal(token.trim()) : undefined;
      await source.connect({ kind, ref: ref.trim(), ...(tokenBox && { tokenBox }) });
      setRef("");
      setToken("");
      setSaid("");
      setAdding(false);
      reload("connections");
    } catch (error) {
      setSaid((error as Error).message);
    }
  }

  return (
    <>
      <div className="flex flex-col gap-6">
        {form ? (
          <form id="connect" onSubmit={add}>
            <Steps
              items={[
                ...(kinds.share ? [{ body: <><p>{kinds.share}</p>{share}{kind === "sheet" && TEMPLATE_URL && <a href={TEMPLATE_URL} className={cn(buttonVariants({ variant: "outline", size: "sm" }), "self-start")}>Or copy the template</a>}</> }] : []),
                { body: <label className="flex flex-col gap-2">{kinds.ref}<Input required value={ref} onChange={(e) => setRef(e.target.value)} /></label> },
                ...(kind === "notion" ? [{ body: <label className="flex flex-col gap-2">Paste your integration token (encrypted here)<Input type="password" autoComplete="off" required={!source.sample} disabled={source.sample || blocked} value={token} onChange={(e) => setToken(e.target.value)} /></label> }] : []),
                { later: true, body: <p>{kinds.next}</p> },
              ]}
            />
            <p role="status" className="mt-4 text-sm text-destructive">{blocked ? "This site has no key for Notion yet." : said}</p>
          </form>
        ) : (
          mine.map((c) => (
            <div key={c.id} className="flex flex-col gap-3">
              <Steps
                items={[
                  ...(kinds.share ? [{ done: true, body: <><p>{kinds.share}</p>{share}</> }] : []),
                  { done: true, body: <p title={c.ref}>{kinds.ref.replace("Paste", "Added")}: <span className="font-medium">{middle(c.ref, 34)}</span></p> },
                  c.status === "pending"
                    ? { body: <><p>{kinds.where}</p><Copy value={kinds.text(c.code)} label="the code" /></> }
                    : { done: c.status === "active", body: <p>{c.status === "active" ? "It is yours and in step." : "Something is wrong."} <span className="text-muted-foreground">{when(c)}</span></p> },
                ]}
              />
              {c.status !== "active" && c.error && <p className="text-sm text-destructive">{c.error}</p>}
              {mine.length > 1 && <Confirm ask="Disconnect it?" yes="Disconnect" onYes={() => remove(c)} variant="ghost" size="sm" className="self-start">Disconnect</Confirm>}
            </div>
          ))
        )}
        {!form && list !== undefined && <Button variant="outline" size="sm" className="self-start" onClick={() => setAdding(true)}>Add another</Button>}
        {!form && said && <p role="status" className="text-sm text-destructive">{said}</p>}
      </div>
      <DialogFooter className="sm:justify-between">
        {mine.length === 1 && !form ? <Confirm ask="Disconnect it?" yes="Disconnect" onYes={() => remove(mine[0])} variant="ghost">Disconnect</Confirm> : <span />}
        {form ? <Button type="submit" form="connect" disabled={blocked}>Connect</Button> : <DialogClose render={<Button />}>Done</DialogClose>}
      </DialogFooter>
    </>
  );
}

function ExcelSetup() {
  const { source, reload } = useSource();
  const [made, setMade] = useState<{ token: string; url: string } | null>(null);
  const [problem, setProblem] = useState("");
  async function make() {
    try {
      const { token } = await source.makeToken("Excel");
      reload("tokens");
      // the service's own address, told only to its signed-in user
      const { url } = await source.quickPage();
      setMade({ token, url: url ? new URL(url).origin : "" });
    } catch (e) {
      setProblem((e as Error).message);
    }
  }
  return (
    <>
      <Steps
        items={[
          { body: <p>Add <a href="/excel/manifest.xml" className={link}>the add-in</a> to Excel.</p> },
          { done: !!made, body: <><p>Make a token for it.</p>{made && <p className="text-muted-foreground">Shown once.</p>}</> },
          {
            later: !made,
            body: made ? (
              <>
                <p>Paste in the address and the token.</p>
                {made.url && <Copy value={made.url} label="the relay address" />}
                <Copy value={made.token} label="the token" />
              </>
            ) : <p>Paste in the address and the token.</p>,
          },
        ]}
      />
      <Problem of={[problem]} />
      <DialogFooter>{made ? <DialogClose render={<Button />}>Done</DialogClose> : <Button onClick={make}>Make a token</Button>}</DialogFooter>
    </>
  );
}

function AiSetup() {
  const { source } = useSource();
  const { data, error } = useConnector();
  const [problem, setProblem] = useState("");
  return (
    <>
      <Steps
        items={[
          { body: <><p>Add the connector in your assistant&apos;s connector settings.</p><Copy value={data?.url ?? MCP_URL} label="the connector address" /></> },
          {
            body: (
              <>
                <p>Open it in your assistant.</p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {ASSISTANTS.map((assistant) => (
                    <a key={assistant.name} href={openIn(assistant)} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: "outline" }), "justify-start")}>
                      {assistant.mark && <svg aria-hidden viewBox="0 0 24 24" className="size-4 fill-current"><path d={MARKS[assistant.mark]} /></svg>}
                      {assistant.name}
                    </a>
                  ))}
                </div>
                <p className="text-muted-foreground">Opens your assistant with Caltab&apos;s instructions. It still needs the connector added to read or draft.</p>
              </>
            ),
          },
          { body: <p>Sign in with your wallet there. It drafts and watches; you sign.</p> },
        ]}
      />
      <Problem of={[error, problem]} />
      <DialogFooter className="sm:justify-between">
        <Confirm ask="Disconnect your AI everywhere?" yes="Disconnect" onYes={() => source.rotate("mcp").catch((e: Error) => setProblem(e.message))} variant="ghost">Disconnect</Confirm>
        <DialogClose render={<Button />}>Done</DialogClose>
      </DialogFooter>
    </>
  );
}

function TelegramSetup() {
  const { source, reload } = useSource();
  const [url, setUrl] = useState("");
  const [problem, setProblem] = useState("");
  // after the code is out, look until the chat has pressed Start
  const { data, error } = useTelegram(url !== "");
  const failed = (e: Error) => setProblem(e.message);
  const connect = () =>
    source.telegramCode().then((got) => {
      // only ever a Telegram address
      if (!got.url.startsWith("https://t.me/")) throw new Error("The service sent something that is not a Telegram link");
      setUrl(got.url);
    }).catch(failed);
  const linked = !!data?.linked;
  return (
    <>
      <Steps
        items={[
          { done: !!url || linked, body: <p>Get a link to the bot, for orders to sign, fills, misses and watches.</p> },
          { done: linked, later: !url && !linked, body: <p>Open Telegram and press Start.{linked && data?.bot ? ` Linked to @${data.bot}.` : ""}</p> },
        ]}
      />
      {linked && <p className="text-sm text-muted-foreground">Messages include size, price and the order link, and pass through Telegram.</p>}
      <Problem of={[error, problem]} />
      <DialogFooter className="sm:justify-between">
        {linked ? <Button variant="ghost" onClick={() => source.unlinkTelegram().then(() => (setUrl(""), reload("telegram")), failed)}>Unlink</Button> : <span />}
        {linked ? <DialogClose render={<Button />}>Done</DialogClose> : url ? <a href={url} target="_blank" rel="noreferrer" className={buttonVariants()}>Open Telegram</a> : <Button onClick={connect}>Connect</Button>}
      </DialogFooter>
    </>
  );
}

export function Connections() {
  const [open, setOpen] = useState<Tool | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const telegram = useTelegram().data;
  // a card of its own only where this deployment has a bot
  const tools: [Tool, string][] = telegram?.available ? [...TOOLS, ["telegram", "Telegram"]] : TOOLS;
  const soon: [keyof typeof MARKS, string][] = telegram?.available ? SOON : [...SOON, ["telegram", "Telegram"]];
  const [waiting, setWaiting] = useState(false);
  // while one waits for its code, look again now and then so that it turns to Connected by itself
  const { data: list, error } = useConnections(waiting);
  const pending = !!list?.some((c) => c.status === "pending");
  if (pending !== waiting) setWaiting(pending);

  const of = (tool: Tool) => (isKind(tool) ? (list?.filter((c) => c.kind === tool) ?? []) : []);
  const badge = (tool: Tool) => {
    const mine = of(tool);
    // nothing is called unconnected before the list has said so
    if (isKind(tool) && !list) return <Skeleton className="h-5 w-20" />;
    if (tool === "telegram" && telegram?.linked) return <Badge variant="secondary" className="text-green">Linked</Badge>;
    if (mine.some((c) => c.status === "error")) return <Badge variant="destructive">Problem</Badge>;
    if (mine.some((c) => c.status === "pending")) return <Badge variant="outline">Waiting for code</Badge>;
    if (mine.length) {
      const last = Math.max(0, ...mine.map((c) => c.lastTickAt ?? 0));
      return (
        <span className="flex flex-col items-start gap-1">
          <Badge variant="secondary" className="text-green">Connected</Badge>
          <span className="text-xs text-muted-foreground">{last ? `Refreshed ${clock(last)} UTC` : "Not refreshed yet"}</span>
        </span>
      );
    }
    return <Badge variant="outline">{open ? "Not connected" : "Connect"}</Badge>;
  };
  const card = "flex flex-col items-start gap-3";
  return (
    <>
      <Problem of={[error]} />
      <ul data-tour="connections" className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        {tools.map(([tool, name]) => (
          <li key={tool}>
            <button onClick={() => setOpen(tool)} className="h-full w-full rounded-3xl text-left outline-none focus-visible:ring-3 focus-visible:ring-blue">
              <Card className="h-full transition-colors hover:bg-muted/50">
                <CardContent className={card}>
                  <Mark tool={tool} />
                  <span className="font-medium">{name}</span>
                  {badge(tool)}
                  {(of(tool).length > 0 || (tool === "telegram" && telegram?.linked)) && <span className="text-sm underline underline-offset-4">Manage</span>}
                </CardContent>
              </Card>
            </button>
          </li>
        ))}
        {soon.map(([tool, name]) => (
          <li key={tool}>
            <Card className="text-muted-foreground opacity-60">
              <CardContent className={card}>
                <Mark tool={tool} />
                <span className="font-medium">{name}</span>
                <Badge variant="outline">Coming soon</Badge>
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
      <Dialog open={open !== null} onOpenChange={(now) => !now && setOpen(null)}>
        {/* focus starts on the dialog itself, so that no button's tooltip is open at the start and Esc closes it at once */}
        <DialogContent ref={popup} initialFocus={popup} className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
          {open && (
            <>
              <DialogHeader>
                <DialogTitle className="flex flex-wrap items-center gap-3 text-lg">
                  <Mark tool={open} small />
                  {tools.find(([tool]) => tool === open)?.[1]}
                  {(isKind(open) || open === "telegram") && badge(open)}
                </DialogTitle>
              </DialogHeader>
              {isKind(open) ? <KindSetup key={open} kind={open} /> : open === "excel" ? <ExcelSetup /> : open === "ai" ? <AiSetup /> : <TelegramSetup />}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
