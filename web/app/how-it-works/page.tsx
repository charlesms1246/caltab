import type { Metadata } from "next";
import Link from "next/link";
import { Fragment } from "react";
import { SetupChooser } from "@/components/setup-chooser";
import { Bars, Chips, Feature, Stat, Tile } from "@/components/bento";
import { Page } from "@/components/site";
import { MORE, SOON } from "@/lib/more";
import { buttonVariants } from "@/components/ui/button";

export const metadata: Metadata = { title: "How Caltab works" };

const box = "rounded-2xl border bg-card p-4 text-sm tabular-nums";

const STEPS = [
  {
    title: "Say it where you already are",
    line: "Write it in plain words in a sheet cell, a calendar event or a Notion line. A repeating event is a repeating buy.",
    drawing: (
      <div className={box}>
        <p>buy $5 PULSE at market</p>
        <p className="mt-3 border-t pt-3">Calendar, every Sunday 09:00: Buy $10 PULSE</p>
      </div>
    ),
  },
  {
    title: "See it before you sign",
    line: "What you give, what you get, the worst case with the fee, and when it expires. Plus what CoinGecko knows about the coin.",
    drawing: (
      <dl className={`${box} grid grid-cols-2 gap-y-1`}>
        {[["You give", "about $5.00"], ["You get", "about 27,000,000 PULSE"], ["Worst case", "$5.10, fee included"], ["Expires", "in one hour"]].map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="text-right">{v}</dd>
          </div>
        ))}
      </dl>
    ),
  },
  {
    title: "Sign in your own wallet",
    line: "Tap the link, or scan it with your phone wallet. Nothing moves until you approve.",
    drawing: (
      <div className={box}>
        <p className="font-semibold">Buy PULSE, worst case $5.10</p>
        <p aria-hidden className="mt-3 rounded-4xl bg-foreground py-1.5 text-center font-semibold text-background">Approve</p>
      </div>
    ),
  },
  {
    title: "See what it is worth",
    line: "The fill comes back to your row and your event, and your holdings show in your own currency.",
    drawing: (
      <div className={box}>
        <p className="font-semibold">Your wallet is worth about €48.20</p>
        <p className="text-green">Caltab · filled</p>
      </div>
    ),
  },
];

const PATH = [
  ["Your tools", "Sheets, Calendar, Notion, the web page"],
  ["Worker", "keeps them in step"],
  ["Relay", "prices with CoinGecko, builds the order, holds no key"],
  ["Your wallet", "the only signature"],
  ["Solana", "pump.fun swap, time guard, memo"],
];

// the problem and the answer to it, in the README's words
const STORY: { heading: string; points: [string, string][] }[] = [
  {
    heading: "The problem",
    points: [
      ["Another app to learn", "Buying a coin means a new wallet app, a swap screen and words like slippage."],
      ["Prices in the wrong money", "Coins are quoted in dollars or SOL, but people think in euros, rupees or naira."],
      ["Small coins hide their risks", "Who can still mint or freeze it, and how much money is really behind it, is hard to see."],
      ["Regular buying needs a reminder", "A weekly buy waits on someone remembering to do it."],
      ["Automation means giving up the key", "Sheet and calendar bots keep keys, or derive a wallet key from an id."],
    ],
  },
  {
    heading: "How Caltab solves it",
    points: [
      ["No new app", "A sheet, a calendar event or a Notion row becomes the order."],
      ["Your own money", "Holdings and prices in your currency, from CoinGecko."],
      ["Checked before you buy", "Each buy shows what CoinGecko knows about the coin, in plain words."],
      ["A calendar invite that buys", "A repeating event is a repeating buy, with a link to sign each time."],
      ["One signature, in your own wallet", "The relay sends only what you signed. A stop is the one exception: you sign once to arm it, and it sells later."],
    ],
  },
];
// five tiles over six columns: three, then two
const FIVE = ["md:col-span-2", "md:col-span-2", "md:col-span-2", "md:col-span-3", "md:col-span-3"];

const TINTS = ["purple", "blue", "green", "red"] as const;
const SHAPES = ["corner", "arc", "mirror", "stripe"] as const;

// wide and narrow take turns, so no two rows break in the same place
const SPANS = ["md:col-span-4", "md:col-span-2", "md:col-span-2", "md:col-span-4"];

export default function HowItWorks() {
  return (
    <Page
      title="From a calendar event to a coin in your wallet"
      line="Four steps, and you only do the first and the third."
      around={
        <>
          <Tile wedge="green" join={["right", "down"]} className="md:col-start-1"><Stat value="4" label="places to buy from" /></Tile>
          <Tile join={["left", "down"]} className="md:col-start-5"><Chips items={["Sheets", "Calendar", "Notion", "The web page"]} /></Tile>
          <Tile wedge="blue" cut="arc" join="right" className="md:col-start-1"><Bars label="Your holdings, in your own currency" /></Tile>
          <Tile wedge="red" cut="mirror" join="left" className="md:col-start-5"><Feature tone="yellow" title="Your wallet signs" line="Every order waits for you. A stop you armed sells by itself." /></Tile>
        </>
      }
    >
      {STORY.map(({ heading, points }, s) => (
        <Fragment key={heading}>
          <h2 className={`text-center text-3xl font-semibold tracking-tight md:col-span-6 ${s ? "pt-8" : "pt-6 md:pt-20"}`}>{heading}</h2>
          {points.map(([title, line], i) => (
            <Tile key={title} join={i < 3 ? "down" : undefined} wedge={TINTS[(i + s) % 4]} cut={SHAPES[(i + s * 2) % 4]} className={FIVE[i]}>
              <h3 className="text-xl font-semibold tracking-tight">{title}</h3>
              <p className="text-muted-foreground">{line}</p>
            </Tile>
          ))}
        </Fragment>
      ))}
      <h2 className="pt-8 text-center text-3xl font-semibold tracking-tight md:col-span-6">And more</h2>
      {MORE.map(([title, line], i) => (
        <Tile key={title} join={i < 2 ? "down" : undefined} wedge={TINTS[(i + 1) % 4]} cut={SHAPES[(i + 2) % 4]} className="md:col-span-3">
          <h3 className="text-xl font-semibold tracking-tight">{title}</h3>
          <p className="text-muted-foreground">{line}</p>
        </Tile>
      ))}
      {SOON.map(([title, line]) => (
        <Tile key={title} className="items-start opacity-70 md:col-span-3">
          <p className="rounded-full border px-3 py-1 text-xs font-medium">Coming soon</p>
          <h3 className="text-xl font-semibold tracking-tight">{title}</h3>
          <p className="text-muted-foreground">{line}</p>
        </Tile>
      ))}
      <h2 className="pt-8 text-center text-3xl font-semibold tracking-tight md:col-span-6">Four steps</h2>
      {STEPS.map(({ title, line, drawing }, i) => (
        <Tile key={title} join={i % 2 ? "down" : ["right", "down"]} className={`justify-between ${SPANS[i]}`}>
          <div>
            <p aria-hidden className="text-sm text-muted-foreground">Step {i + 1}</p>
            <h3 className="text-2xl font-semibold tracking-tight">{title}</h3>
            <p className="mt-2 text-muted-foreground">{line}</p>
          </div>
          {drawing}
        </Tile>
      ))}
      <Tile aria-labelledby="path" join="down" className="md:col-span-6">
        <h2 id="path" className="text-2xl font-semibold tracking-tight">The path of one order</h2>
        <ol className="grid gap-2 md:grid-cols-5">
          {PATH.map(([name, does], i) => (
            <li key={name} className={`${box} flex flex-col`}>
              <p aria-hidden className="text-muted-foreground">{i + 1}</p>
              <p className="font-semibold">{name}</p>
              <p className="text-muted-foreground">{does}</p>
            </li>
          ))}
        </ol>
      </Tile>
      <Tile aria-labelledby="stops" join="down" wedge="red" cut="arc" className="md:col-span-6">
        <h2 id="stops" className="text-2xl font-semibold tracking-tight">Sell by itself, if the price moves</h2>
        <p className="text-muted-foreground">Pick a pump.fun test coin you hold and say when to sell: if it falls 5%, if it rises 20%, or if it drops 15% from its highest price. You sign once to arm it. Those coins then move out of your wallet into an account of a devnet program, which checks the coin&apos;s own price again and again.</p>
        <p className="text-muted-foreground">When the price crosses your line, one transaction marks the stop as set off and a second one sells the coins. The SOL goes to your wallet. You can cancel while it is armed and get the coins back.</p>
        <p className="text-muted-foreground">Know the limits. This is devnet only and unaudited. A single large trade can set a stop off. If the pool can&apos;t pay the least you accept, the coins stay unsold until you accept less or take them back.</p>
      </Tile>
      <Tile aria-labelledby="setup" className="md:col-span-6">
        <h2 id="setup" className="text-2xl font-semibold tracking-tight">Use only what you need</h2>
        <SetupChooser />
      </Tile>
      <p className="py-4 text-center md:col-span-6">
        <Link href="/get-started" className={buttonVariants({ size: "lg" })}>Get started</Link>
      </p>
    </Page>
  );
}
