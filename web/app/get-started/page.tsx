import type { Metadata } from "next";
import Link from "next/link";
import { SetupChooser } from "@/components/setup-chooser";
import { Chips, Feature, Stat, Tile } from "@/components/bento";
import { link, Page } from "@/components/site";
import { buttonVariants } from "@/components/ui/button";
import { REPO } from "@/lib/site";

export const metadata: Metadata = { title: "Get started with Caltab" };

export default function GetStarted() {
  return (
    <Page
      title="Get started"
      line="Nothing new to learn: start from the tool you already use."
      around={
        <>
          <Tile join={["right", "down"]} className="md:col-start-1"><Chips items={["Sheets", "Calendar", "Notion"]} /></Tile>
          <Tile wedge="green" join={["left", "down"]} className="md:col-start-5"><Stat value="200" label="places in the hosted devnet demo" /></Tile>
          <Tile join={["right", "down"]} className="items-center justify-center md:col-start-1"><Link href="/app" className={buttonVariants({ size: "lg" })}>Open dashboard</Link></Tile>
          <Tile wedge="purple" cut="arc" join={["left", "down"]} className="md:col-start-5"><Feature tone="green" title="Your key stays yours" line={<>Signing in is a message your wallet signs. It moves nothing. <Link href="/security" className={link}>How it is kept safe</Link>.</>} /></Tile>
        </>
      }
    >
      {!process.env.NEXT_PUBLIC_SERVICE_ACCOUNT_EMAIL && <p role="status" className="rounded-3xl border bg-white/80 p-4 text-center text-sm md:col-span-6 md:mt-16">Hosted sign-up is not open yet. You can look around, or run Caltab yourself today.</p>}
      <Tile join="down" className={`md:col-span-6 ${process.env.NEXT_PUBLIC_SERVICE_ACCOUNT_EMAIL ? "md:pt-20" : ""}`}>
        <SetupChooser />
      </Tile>
      <Tile className="md:col-span-6">
        <h2 className="text-xl font-semibold tracking-tight">Prefer your own servers?</h2>
        <p className="text-muted-foreground"><a href={REPO} className={link}>Run the same containers yourself</a>.</p>
      </Tile>
    </Page>
  );
}
