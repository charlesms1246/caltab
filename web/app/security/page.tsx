import type { Metadata } from "next";
import { Stat, Tile } from "@/components/bento";
import { link, Page } from "@/components/site";
import { PROTECTED } from "@/lib/more";
import { PROOF } from "@/lib/proof";
import { short, tx } from "@/lib/site";

export const metadata: Metadata = { title: "Caltab security" };

const HOLDS = [
  { wedge: "purple" as const, cut: "arc" as const, title: "No key outside your wallet", line: "Sheets, calendar, worker and relay hold no private key or seed phrase of yours." },
  { wedge: "blue" as const, cut: "stripe" as const, title: "The relay can't sign", line: "It builds your order and sends what you signed. The signature is only ever yours. A stop you armed can be sold later without a new one, but only on the terms you signed, and only to your wallet." },
  { wedge: "green" as const, cut: "mirror" as const, title: "A worst case you can see", line: "Every order shows the most you can pay, fee included, and when it expires. The signed transaction refuses anything worse." },
];

export default function Security() {
  return (
    <Page
      title="Your key stays in your wallet"
      line="Sheet bots keep or derive keys. Caltab holds none."
      around={
        <>
          <Tile wedge="purple" join="right" className="md:col-start-1"><Stat value="0" label="of your keys held by Caltab" /></Tile>
          <Tile wedge="green" cut="arc" join="left" className="md:col-start-5"><Stat value="3" label="kinds of real devnet trades: launch-curve buy and sell, pool buy and sell, a full order from page to receipt" /></Tile>
          <Tile join="right" className="md:col-start-1"><Stat value="0" label="guessed prices: a coin CoinGecko or its pool can't price is left unpriced" /></Tile>
          <Tile wedge="blue" className="md:col-start-5"><Stat value="100+" label="tests on the relay alone" /></Tile>
        </>
      }
    >
      {HOLDS.map(({ title, line, wedge, cut }) => (
        <Tile key={title} wedge={wedge} cut={cut} className="md:col-span-2 md:pt-20">
          <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
          <p className="text-muted-foreground">{line}</p>
        </Tile>
      ))}
      {PROTECTED.map(([title, line], i) => (
        <Tile key={title} wedge={(["blue", "green", "purple", "red"] as const)[i]} cut={(["stripe", "corner", "arc", "mirror"] as const)[i]} className="md:col-span-3">
          <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
          <p className="text-muted-foreground">{line}</p>
        </Tile>
      ))}
      <Tile aria-labelledby="stops" wedge="red" cut="arc" className="md:col-span-6">
        <h2 id="stops" className="text-xl font-semibold tracking-tight">Stops are different: your coins leave your wallet</h2>
        <p className="text-muted-foreground">A stop you arm holds those coins in an unaudited devnet program until it sells or you cancel.</p>
      </Tile>
      <Tile aria-labelledby="proof" className="md:col-span-4 md:row-span-2">
        <h2 id="proof" className="text-2xl font-semibold tracking-tight">Measured on devnet</h2>
        <ul className="divide-y">
          {PROOF.map(({ what, ids }) => (
            <li key={what} className="space-y-1 py-4">
              <p>{what}</p>
              <p className="flex flex-wrap gap-x-3 text-sm tabular-nums text-muted-foreground">
                {ids.map((id) => (
                  <a key={id} href={tx(id)} className={link}>{short(id)}</a>
                ))}
              </p>
            </li>
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">Devnet trades go through pump.fun&apos;s own programs and pools on devnet.</p>
      </Tile>
      {[["5.8–8.3 s", "for one full sheet refresh"]].map(([value, label]) => (
        <Tile key={label} wedge="red" cut="stripe" className="justify-center md:col-span-2">
          <p className="text-4xl font-semibold tracking-tight tabular-nums">{value}</p>
          <p className="text-muted-foreground">{label}</p>
        </Tile>
      ))}
    </Page>
  );
}
