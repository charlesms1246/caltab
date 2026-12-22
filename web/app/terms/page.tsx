import type { Metadata } from "next";
import Link from "next/link";
import { Around, Sections } from "@/components/legal";
import { link, Page } from "@/components/site";
import { REPO, WARNING } from "@/lib/site";

export const metadata: Metadata = { title: "Caltab terms" };

export default function Terms() {
  return (
    <Page title="Terms" line="Caltab's hosted service is an unaudited demo on Solana." around={<Around other="/privacy" label="Read Privacy" />}>
      <Sections
        items={[
          ["An unaudited demo", <p key="a">Coin orders work on Solana devnet and mainnet. Mainnet uses real money and Caltab isn&apos;t audited, so we suggest devnet. Stops are on devnet only. Sign-up is capped at 200 users. The service is offered as is, and may change or stop.</p>],
          ["Your keys and your orders", <p key="b">Caltab never holds a private key or seed phrase. Nothing is signed unless your wallet signs it, and you decide what to sign. A stop you arm holds those coins in an unaudited devnet program until it sells or you cancel.</p>],
          ["Risk", <p key="c">{WARNING}</p>],
          ["Open source", <p key="d">Caltab is licensed under AGPL-3.0. <a href={REPO} className={link}>Read the code or run it yourself</a>.</p>],
          ["Leaving", <p key="e">You can disconnect and delete your data from the dashboard at any time. See <Link href="/privacy" className={link}>Privacy</Link>.</p>],
        ]}
      />
    </Page>
  );
}
