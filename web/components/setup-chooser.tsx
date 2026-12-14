"use client";

import Link from "next/link";
import { useState } from "react";
import { Copy } from "@/components/copy";
import { link } from "@/components/site";
import { Button, buttonVariants } from "@/components/ui/button";
import { WalletSignIn } from "@/components/wallet-sign-in";
import { TEMPLATE_URL } from "@/lib/site";
import { cn } from "@/lib/utils";

// set at build time once the hosted service can take new users
const SERVICE_ACCOUNT = process.env.NEXT_PUBLIC_SERVICE_ACCOUNT_EMAIL;

const TOOLS = { sheets: "Sheets", excel: "Excel", notion: "Notion", calendar: "Calendar", ai: "AI" } as const;
type Tool = keyof typeof TOOLS;

const PRESETS: [string, Tool[]][] = [
  ["Notion alone", ["notion"]],
  ["Sheets + your AI", ["sheets", "ai"]],
  ["Sheets + Notion + your AI", ["sheets", "notion", "ai"]],
];

function Share() {
  return SERVICE_ACCOUNT ? <Copy value={SERVICE_ACCOUNT} label="the service account address" /> : <p className="font-medium text-foreground">The address to share with appears here when hosted sign-up opens.</p>;
}

/** What is worth knowing about this combination. */
function note(has: (t: Tool) => boolean, count: number) {
  if (has("notion") && count === 1) return "Notion alone is a complete Caltab: prices, holdings and orders.";
  if (has("calendar") && !has("sheets") && !has("notion")) return "Calendar works beside a Google Sheet or a Notion page: add one of them.";
  if (has("ai") && has("sheets") && has("notion")) return "Keep your model in Sheets and talk to your AI where you already do: it drafts and watches orders through Caltab, and you sign.";
  if (has("ai") && !has("calendar")) return "Your AI can schedule orders itself, so Calendar is optional.";
  return "";
}

export function SetupChooser() {
  const [chosen, setChosen] = useState<Tool[]>(["sheets", "ai"]);
  const has = (t: Tool) => chosen.includes(t);

  const connect = [
    has("sheets") && (
      <div key="sheets" className="space-y-2">
        <p><b className="text-foreground">Sheets:</b> share your sheet, as an editor, with Caltab&apos;s service account, then put the code from your dashboard in cell A1 of a tab named &quot;Caltab code&quot;.</p>
        {TEMPLATE_URL && <a href={TEMPLATE_URL} className={cn(buttonVariants({ variant: "outline" }))}>Make a copy of the template</a>}
      </div>
    ),
    has("calendar") && <p key="calendar"><b className="text-foreground">Calendar:</b> share it with the same account and add an event titled &quot;Caltab code X&quot; to it, with your code.</p>,
    (has("sheets") || has("calendar")) && <Share key="share" />,
    has("notion") && <p key="notion"><b className="text-foreground">Notion:</b> share one page with Caltab and add the line &quot;Caltab code X&quot; to it. It builds the databases there.</p>,
    has("excel") && <p key="excel"><b className="text-foreground">Excel:</b> add Caltab to your workbook with <a href="/excel/manifest.xml" className={link}>its add-in manifest</a>.</p>,
  ].filter(Boolean);

  const steps: { title: string; body: React.ReactNode }[] = [
    { title: "Sign in with your wallet", body: <><p>You sign a short message. It is not a transaction and costs nothing.</p><WalletSignIn /></> },
    ...(connect.length
      ? [{
          title: "Connect your tools",
          body: (
            <>
              <p>In <Link href="/app/connections" className={link}>Connections</Link>, open each tool. Its dialog gives the steps: share it with the service account, paste its id, then add the code it shows.</p>
              {connect}
              {(!has("calendar") || !has("notion")) && <p>Add your calendar and Notion too: each is one more place to write an order from.</p>}
            </>
          ),
        }]
      : []),
    ...(has("ai") ? [{ title: "Add the connector to your AI", body: <p>Add the address from your dashboard to Claude or another assistant that takes MCP connectors. It reads, drafts and watches. It never signs.</p> }] : []),
    { title: "Order, then sign", body: <p>Write or ask for an order, check the numbers and sign it in your wallet. Everything else is set from <Link href="/app" className={link}>one dashboard</Link>.</p> },
  ];

  return (
    <div className="mx-auto max-w-xl space-y-6">
      <fieldset className="space-y-3 text-center">
        <legend className="mx-auto mb-3 font-semibold">Pick your setup</legend>
        <div className="flex flex-wrap justify-center gap-2">
          {(Object.keys(TOOLS) as Tool[]).map((t) => (
            <Button key={t} variant={has(t) ? "default" : "outline"} aria-pressed={has(t)} onClick={() => setChosen(has(t) ? chosen.filter((x) => x !== t) : [...chosen, t])}>
              {TOOLS[t]}
            </Button>
          ))}
        </div>
        <p className="flex flex-wrap justify-center gap-x-4 text-sm text-muted-foreground">
          {PRESETS.map(([name, tools]) => (
            <button key={name} type="button" onClick={() => setChosen(tools)} className={link}>{name}</button>
          ))}
        </p>
      </fieldset>
      <p role="status" className="text-center text-sm">{chosen.length ? note(has, chosen.length) : "Pick at least one tool."}</p>
      {chosen.length > 0 && (
        <ol>
          {steps.map(({ title, body }, i) => (
            <li key={title} className="relative flex gap-4 pb-8 last:pb-0">
              {i < steps.length - 1 && <span aria-hidden className="absolute top-8 bottom-0 left-4 w-px bg-border" />}
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-full border text-sm">{i + 1}</span>
              <div className="min-w-0 space-y-3 text-muted-foreground">
                <h3 className="pt-1 text-lg font-semibold text-foreground">{title}</h3>
                {body}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
