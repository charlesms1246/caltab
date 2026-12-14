import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Account } from "@/components/account";
import { Hero } from "@/components/bento";
import { REPO, WARNING } from "@/lib/site";
import { cn } from "@/lib/utils";

export const focus = "rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-blue";
export const link = cn(focus, "underline underline-offset-4 hover:text-foreground");

const NAV = [["/how-it-works", "How it works"], ["/security", "Security"], ["/get-started", "Get started"]];

export function Header() {
  return (
    <header className="relative mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3">
      <Link href="/" className={cn(focus, "text-[2rem] leading-none font-semibold tracking-tight")}>caltab</Link>
      <nav aria-label="Main" className="order-3 flex w-full flex-wrap justify-between gap-x-2 text-sm whitespace-nowrap text-muted-foreground md:order-2 md:w-auto md:gap-8">
        {NAV.map(([href, label]) => (
          <Link key={href} href={href} className={cn(focus, "py-1 hover:text-foreground")}>{label}</Link>
        ))}
        <a href={REPO} className={cn(focus, "inline-flex items-center gap-0.5 py-1 hover:text-foreground")}>GitHub<ArrowUpRight aria-hidden className="size-3.5" /></a>
      </nav>
      <Account className="order-2 md:order-3" />
    </header>
  );
}

export function Legal() {
  return (
    <span className="whitespace-nowrap">
      <Link href="/terms" className={link}>Terms</Link> · <Link href="/privacy" className={link}>Privacy</Link>
    </span>
  );
}

export function Footer() {
  return (
    <footer>
      <p className="mx-auto max-w-6xl px-5 py-6 text-sm text-muted-foreground">{WARNING} <Legal /></p>
    </footer>
  );
}

/**
 * A text page: header, then one mosaic. The title stands in the middle with up to four tiles around
 * it (`around`, each two wide), and the rest of the page follows.
 */
export function Page({ title, line, around, children }: { title: string; line: string; around: React.ReactNode; children: React.ReactNode }) {
  return (
    <>
      <Header />
      <main data-page className="mx-auto grid w-full max-w-6xl flex-1 content-start gap-5 px-5 py-6 md:grid-cols-6">
        <Hero title={title} line={line} />
        <div className="contents md:*:col-span-2">{around}</div>
        {children}
      </main>
      <Footer />
    </>
  );
}
