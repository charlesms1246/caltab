import Link from "next/link";
import { link } from "@/components/site";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Row } from "@/lib/api";
import { href, type Section } from "@/lib/sections";
import { tx } from "@/lib/site";
import { cn } from "@/lib/utils";

export const usd = (n: number | null | undefined, digits = 2) => (n === null || n === undefined ? "–" : `$${n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`);
export const signed = (n: number | null | undefined) => (n === null || n === undefined ? "–" : `${n < 0 ? "−" : "+"}${usd(Math.abs(n))}`);
export const tone = (n: number | null | undefined) => (!n ? "" : n > 0 ? "text-green" : "text-destructive");
export const clock = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
/** A price as people read it: never in e-notation, four significant figures below a cent. */
export const price = (n: number) => (n >= 0.01 ? `$${Number(n.toPrecision(6))}` : `$${n.toFixed(Math.min(20, 3 - Math.floor(Math.log10(n))))}`);
export const words = (r: Row) => `${r.side === "buy" ? "Buy" : "Sell"} ${r.units.toLocaleString("en-US")} ${r.market.length > 16 ? `${r.market.slice(0, 4)}…${r.market.slice(-4)}` : r.market}, ${r.side === "buy" ? "at most" : "at least"} ${price(r.limitPrice)} each`;
export const orderLink = (r: Row) => (r.link ? <a href={r.link} className={link}>{words(r)}</a> : words(r));
/** A SOL amount with four significant figures, never in e-notation. */
export const sol = (n: number) => (n === 0 ? "0" : n.toFixed(Math.min(20, Math.max(0, 3 - Math.floor(Math.log10(Math.abs(n)))))));
/** A pump.fun fill is in SOL; anything else in dollars. */
export const fillPrice = (r: Pick<Row, "fill">, what: "price" | "fee" = "price") =>
  r.fill ? (r.fill.currency === "SOL" ? `${sol(r.fill[what])} SOL` : usd(r.fill[what], what === "fee" ? 3 : 2)) : "–";
export const fillLink = (r: Row) =>
  r.fill && r.fill.signature !== "sample" ? <a href={r.fill.url ?? tx(r.fill.signature)} className={link}>{r.fill.signature.slice(0, 6)}…</a> : "–";

export const SOURCES: Record<string, string> = { sheet: "Sheets", excel: "Excel", calendar: "Calendar", notion: "Notion", dashboard: "Dashboard", ai: "AI", agent: "Agent", quick: "Quick trades", watch: "Watches" };
export const sourceOf = (r: Row) => SOURCES[r.surface ?? ""] ?? (r.mode === "tap" ? "Quick trades" : "Other");

const STATUS: Record<string, "default" | "destructive" | "secondary" | "outline"> = { filled: "secondary", missed: "destructive", pending: "default" };
export const status = (s: string) => <Badge variant={STATUS[s] ?? "outline"} className={cn(s === "filled" && "text-green")}>{s}</Badge>;

export const to = (section: Section, text: string) => <Link href={href(section)} className={link}>{text}</Link>;

/** A titled card of the console. */
export function Panel({ title, side, className, children, flush, ...rest }: { title: string; side?: React.ReactNode; flush?: boolean } & React.ComponentProps<typeof Card>) {
  return (
    <Card size="sm" className={cn("min-w-0", flush && "pb-0", className)} {...rest}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {side && <CardAction className="text-xs text-muted-foreground">{side}</CardAction>}
      </CardHeader>
      <CardContent className={cn(flush && "px-0")}>{children}</CardContent>
    </Card>
  );
}

/** A tight table; skeleton rows until the data is there. */
export function Grid({ head, rows, empty }: { head: string[]; rows?: React.ReactNode[][]; empty: string }) {
  if (!rows) return <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-4" />)}</div>;
  if (!rows.length) return <p className="px-4 pb-4 text-sm text-muted-foreground">{empty}</p>;
  return (
    <Table className="tabular-nums">
      <TableHeader>
        <TableRow>{head.map((h) => <TableHead key={h} className="h-8 px-4 text-xs font-normal text-muted-foreground">{h}</TableHead>)}</TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((cells, i) => (
          <TableRow key={i}>{cells.map((c, j) => <TableCell key={j} className="px-4 py-2">{c}</TableCell>)}</TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** One line for what could not be read. */
export function Problem({ of }: { of: (string | undefined)[] }) {
  const first = of.find(Boolean);
  return first ? <p role="alert" className="text-sm text-destructive">{first}</p> : null;
}

/** A button that asks once before it does something that cannot be taken back. */
export function Confirm({ ask, yes, onYes, children, ...button }: { ask: string; yes: string; onYes: () => void } & React.ComponentProps<typeof Button>) {
  return (
    <Dialog>
      <DialogTrigger render={<Button {...button} />}>{children}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{ask}</DialogTitle>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
          <DialogClose render={<Button onClick={onYes} />}>{yes}</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
