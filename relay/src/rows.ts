// Row store. A row link carries its own key, so a phone can open it without the relay token.
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { logEvent, openDb } from "./db.ts";
import { FEEDS } from "./pyth.ts";
import { address, type Base64EncodedWireTransaction, type Signature } from "@solana/kit";
import { invalid, type Row, type Venue } from "./order.ts";
import { pumpInvalid, type PumpMarket, type PumpVenue } from "./pump.ts";
import { MAX_TAP_SECONDS } from "./quick.ts";
import { badPolicy, breach, sentence, usage, utcDay, type Counted, type Policy } from "./policy.ts";

export type Duty = { account: string; payout: string; state?: string; openUntil?: string };
export type Signed = { wire: Base64EncodedWireTransaction; nonceAccount: string; nonce: string; signature: Signature };
// coin: a mainnet row keeps the coin as it was read when the row was accepted, so its fill can be read later
export type Stored = Row & { network?: "mainnet"; coin?: PumpMarket; mode: "sign" | "presigned" | "tap" | "bonded"; status: string; duty?: Duty; tappedAt?: number; fill: Fill | null; signed?: Signed; offeredUntil?: number; movedAt?: number; v?: number; ran?: boolean; account?: string; source?: "agent"; own?: boolean; surface?: string; connection?: string; tenant?: string; savedAt?: number; hedge?: { key: string; swing: number }; mandate?: string };

// own: the agent made this row and it still has the agent's terms
const TERMS = ["wallet", "market", "side", "units", "limit", "notBefore", "notAfter", "mode", "reduceOnly", "pyth", "limitSol", "network"] as const;

// how long an offered transaction can still land: a little over a blockhash's life
const OFFER_MS = 150_000;
// price and fee are in USD unless currency says SOL (pump.fun coins are priced in SOL)
export type Fill = { price: number; units: number; fee: number; signature: string; time: number; url?: string; currency?: "SOL" };

// where an order came from, for the dashboard to group by
const surfaceOf = (r: Stored) => (r.mode === "tap" ? "quick" : (r.surface ?? (r.source === "agent" ? "ai" : null)));
export type From = { surface?: string; connection?: string };

export class RowError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const FIELDS = ["wallet", "market", "side", "units", "limitPrice", "notBefore", "notAfter", "mode", "reduceOnly", "maxUnits", "pyth", "network"];

// Bound to one tenant, a store can neither read nor change another's rows. `tenant` null reaches all of
// them: for the watcher and for pages opened by a row's own link.
export function rowStore(file: string | DatabaseSync, linkSecret: string, publicUrl: string, bandPct: number, bonded = false, tenant: string | null = null, home = "", quota = false) {
  const db = typeof file === "string" ? openDb(file) : file;
  const mine = tenant ?? "";
  // each row as read carries the tenant it is kept under, which is never written into it
  const READ = "SELECT json_set(body, '$.tenant', tenant) AS body FROM rows WHERE (?1 IS NULL OR tenant = ?1)";
  // `of` names the tenant when this store reaches all; an id two of them use is then not a row
  const load = (id: string, of?: string): Stored | null => {
    const hits = db.prepare(`${READ} AND id = ?2`).all(tenant ?? of ?? null, id) as { body: string }[];
    return hits.length === 1 ? JSON.parse(hits[0].body) : null;
  };
  const bodies = () => db.prepare(`${READ} ORDER BY id`).all(tenant) as { body: string }[];
  const write = (row: Stored) => db.prepare("UPDATE rows SET body = ? WHERE id = ? AND tenant = ?").run(JSON.stringify({ ...row, tenant: undefined }), row.id, row.tenant!);
  const log = (row: Stored, kind: string, text = "") => logEvent(db, row.tenant!, kind, row.id, text);
  // An unsigned row whose window has passed is missed.
  const status = (r: Stored) => (r.status === "pending" && r.notAfter * 1000 <= Date.now() ? "missed" : r.status);
  const policy = (): Policy => {
    const hit = db.prepare("SELECT body FROM policy WHERE tenant = ?").get(mine) as { body: string } | undefined;
    return hit ? JSON.parse(hit.body) : {};
  };
  const value = (r: Stored) => Number(r.units) * Number(r.limit);
  // a window that opened in the past can be signed today, so it never counts before the day it was saved
  const dayOf = (r: Stored) => utcDay(Math.max(r.notBefore * 1000, r.savedAt ?? 0));
  // what the rows already saved take from the daily limits
  const counted = (except?: string): Counted[] =>
    bodies()
      .map((x) => JSON.parse(x.body) as Stored)
      // an untapped button has traded nothing
      .filter((r) => r.id !== except && !r.reduceOnly && (r.ran || (r.mode === "tap" ? ["sent", "filled"] : ["pending", "signed", "sent", "filled"]).includes(status(r))))
      .map((r) => ({ market: r.market, usd: value(r), day: r.mode === "tap" && r.tappedAt ? utcDay(r.tappedAt * 1000) : dayOf(r) }));
  const overPolicy = (r: Stored, day: string | null) =>
    r.reduceOnly ? null : breach(policy(), counted(r.id), { market: r.market, usd: value(r), day });
  // Two tenants may use one id, so the link's key says which: the home tenant's links stay as they were.
  const key = (id: string, of = mine) => createHmac("sha256", linkSecret).update(of && of !== home ? `${of}:${id}` : id).digest("base64url");
  const terms = (r: Stored) => ({
    wallet: r.wallet, market: r.market, side: r.side, units: Number(r.units), limitPrice: Number(r.limit),
    notBefore: r.notBefore * 1000, notAfter: r.notAfter * 1000, reduceOnly: r.reduceOnly, ...(r.pyth && { pyth: true }),
  });
  const view = (r: Stored) => ({
    id: r.id,
    status: status(r),
    link: `${publicUrl}/r/${r.id}?k=${key(r.id, r.tenant)}`,
    fill: r.fill,
    // the keeper's bond: its account, what it pays on a miss, and what the chain last showed
    ...(r.duty && { duty: r.duty }),
    // an agent's draft is in no sheet yet, so its terms travel with it
    ...(r.source && { source: r.source, ...terms(r) }),
    // it ran on chain but its fill was not read: not the same as never sent
    ...(r.ran && r.status !== "filled" && { ran: true, account: r.account }),
  });

  return {
    db,
    tenant: mine,

    // For the pages a phone opens: the key in the link stands in for the relay token.
    open(id: string, k: string) {
      const got = Buffer.from(k);
      const row = (db.prepare(`${READ} AND id = ?2`).all(tenant, id) as { body: string }[])
        .map((x) => JSON.parse(x.body) as Stored)
        .find((r) => {
          const want = Buffer.from(key(id, r.tenant));
          return got.length === want.length && timingSafeEqual(got, want);
        });
      if (!row) throw new RowError(404, "no such row");
      return { ...row, status: status(row) };
    },

    // A row's link is a capability, so the agent gets it only for what it drafted itself.
    list: (forAgent = false) =>
      bodies().map((x) => {
        const r = JSON.parse(x.body) as Stored;
        const { link, ...rest } = view(r);
        // the owner's token reads every order's terms, for surfaces that hold no copy of their own
        if (!forAgent) return { ...rest, ...terms(r), mode: r.mode, surface: surfaceOf(r), connection: r.connection ?? null, link };
        return r.own ? { ...rest, link } : rest;
      }),

    // every row with its window, for the calendar feed
    schedule: () =>
      bodies().map((x) => {
        const r = JSON.parse(x.body) as Stored;
        return { ...view(r), ...terms(r) };
      }),

    put(id: string, body: any, venue: Venue, mark: (market: string) => number, source?: "agent", own = false, from: From = {}, pump?: { venue: PumpVenue; solUsd: number | null }) {
      const old = load(id);
      if (old && !["pending", "missed"].includes(old.status)) throw new RowError(409, `row is ${old.status}`);
      if (old?.ran) throw new RowError(409, "this order has already run on chain; make a new row");
      // saving it again would forget the bond, and with it what the user may still claim
      if (old?.duty && !["landed", "cancelled", "released", "claimed", "closed"].includes(old.duty.state ?? "open"))
        throw new RowError(409, "this order has a bond on chain; make a new row");
      if (typeof body !== "object" || body === null) throw new RowError(400, "body must be an object");
      const extra = Object.keys(body).find((k) => !FIELDS.includes(k));
      if (extra) throw new RowError(400, `unknown field ${extra}`);
      const { wallet, market, side, units, limitPrice, notBefore, notAfter, mode, reduceOnly, maxUnits, pyth, network } = body;
      try {
        address(wallet);
      } catch {
        throw new RowError(400, "bad wallet");
      }
      // otherwise anyone could make a signing link here for somebody else's wallet
      if (tenant && wallet !== tenant) throw new RowError(400, `this account takes orders for its own wallet ${tenant} only, not ${wallet}: change the wallet, or sign in as that one`);
      for (const [name, v] of Object.entries({ units, limitPrice, notBefore, notAfter }))
        if (typeof v !== "number") throw new RowError(400, `${name} must be a number`);
      if (maxUnits !== undefined && !(typeof maxUnits === "number" && maxUnits > 0)) throw new RowError(400, "maxUnits must be positive");
      if (!["sign", "presigned", "tap", ...(bonded ? ["bonded"] : [])].includes(mode)) throw new RowError(400, `mode must be sign, presigned${bonded ? ", bonded" : ""} or tap`);
      if (network !== undefined && network !== "devnet" && network !== "mainnet") throw new RowError(400, "network is devnet or mainnet");
      // a row's network never changes once it is accepted: its coin, its chain and its link all depend on it
      if (old && (old.network ?? "devnet") !== (network ?? "devnet")) throw new RowError(409, "a row's network can't change; make a new row");
      if (network === "mainnet" && mode !== "sign") throw new RowError(400, "on mainnet you sign each order in your wallet");
      if (typeof reduceOnly !== "boolean") throw new RowError(400, "reduceOnly must be true or false");
      if (pyth !== undefined && typeof pyth !== "boolean") throw new RowError(400, "pyth must be true or false");
      if (pyth && mode !== "presigned" && mode !== "tap") throw new RowError(400, "the price guard is for pre-signed and quick-trade orders");
      if (pyth && !Object.hasOwn(FEEDS, market)) throw new RowError(400, `no price feed for ${market}: the guard covers ${Object.keys(FEEDS).join(", ")}`);
      const row: Stored = {
        id, wallet, market, side, reduceOnly, mode,
        pyth: pyth || undefined,
        // devnet is the default and is stored as no value, so older rows keep their terms
        network: network === "mainnet" ? "mainnet" : undefined,
        coin: network === "mainnet" ? pump?.venue.markets.find((m) => m.symbol === market) : undefined,
        units: String(units),
        limit: String(limitPrice),
        // the on-chain window never reaches outside the asked one
        notBefore: Math.ceil(notBefore / 1000),
        notAfter: Math.floor(notAfter / 1000),
        status: "pending",
        fill: null,
        v: (old?.v ?? 0) + 1,
        source: old?.source ?? source,
        own: old ? old.own : own,
        // whoever made it first: a later save from elsewhere does not move it
        surface: old?.surface ?? from.surface,
        connection: old?.connection ?? from.connection,
        hedge: old?.hedge,
      };
      // a pump.fun coin: the USD limit becomes SOL per token once, so every rebuild signs the same bytes
      const coin = pump?.venue.markets.some((m) => m.symbol === market);
      if (network === "mainnet" && !coin) throw new RowError(400, "mainnet orders are for pump.fun coins, named by their address");
      // a coin's order is signed in the owner's wallet at the time: nonce accounts, quick taps and keeper bonds are for another venue
      if (coin && mode !== "sign") throw new RowError(400, "on a coin you sign each order in your wallet");
      if (coin) {
        if (old?.limit === row.limit && old.limitSol) row.limitSol = old.limitSol;
        else if (pump!.solUsd && pump!.solUsd > 0) row.limitSol = (Number(row.limit) / pump!.solUsd).toFixed(18);
        else throw new RowError(400, "we couldn't price SOL, so we won't guess");
      }
      if (old && !TERMS.every((k) => old[k] === row[k])) row.own = false; // the owner changed it
      // an offered transaction carries the old terms, so they stay until it can no longer land
      if (old && (old.offeredUntil ?? 0) > Date.now()) {
        if (!TERMS.every((k) => old[k] === row[k])) throw new RowError(409, "this order was just offered to a wallet; change it in a few minutes");
        return view(old);
      }
      const why = (coin ? pumpInvalid(row, pump!.venue, Math.floor(Date.now() / 1000)) : invalid(row, venue, { mark: mark(market), now: Math.floor(Date.now() / 1000), cap: maxUnits, bandPct }))
        ?? (mode === "bonded" && row.notBefore * 1000 <= Date.now() ? "a bonded order's window must still be ahead" : null)
        ?? (mode === "tap" && row.notAfter - row.notBefore > MAX_TAP_SECONDS ? "a quick-trade order lasts at most 24 hours" : null);
      if (why) throw new RowError(400, why);
      if (quota && !old) {
        const lately = (db.prepare("SELECT count(*) AS n FROM made WHERE tenant = ? AND at > ?").get(mine, Date.now() - 86_400_000) as { n: number }).n;
        if (lately >= 100) throw new RowError(429, "100 new orders in a day is the limit");
        if (bodies().filter((x) => ["pending", "signed", "sent"].includes(status(JSON.parse(x.body)))).length >= 50) throw new RowError(429, "50 open orders is the limit; remove one first");
      }
      // saving a row again unchanged must not fail because the policy was lowered since
      const unchanged = old?.status === "pending" && TERMS.every((k) => old[k] === row[k]);
      row.savedAt = unchanged ? old.savedAt : Date.now();
      if (!unchanged) {
        const over = overPolicy(row, mode === "tap" ? null : dayOf(row));
        if (over) throw new RowError(400, over);
      }
      row.tenant = old?.tenant ?? mine;
      db.prepare("INSERT OR REPLACE INTO rows (id, body, tenant) VALUES (?, ?, ?)").run(id, JSON.stringify({ ...row, tenant: undefined }), row.tenant);
      if (quota && !old) db.prepare("INSERT INTO made (tenant, at) VALUES (?, ?)").run(mine, Date.now());
      if (!old || !TERMS.every((k) => old[k] === row[k])) log(row, "saved", `${row.side} ${row.units} ${row.market} at ${row.limit}`);
      return view(row);
    },

    get: (id: string, of?: string) => load(id, of),

    // for a quick-trade tap, which counts against the policy now rather than when it was set up
    overPolicy: (r: Stored, now: number) => overPolicy(r, utcDay(now * 1000)),
    policy: () => ({ policy: policy(), today: usage(counted(), utcDay(Date.now())) }),
    setPolicy(body: unknown) {
      const why = badPolicy(body);
      if (why) throw new RowError(400, why);
      db.prepare("INSERT OR REPLACE INTO policy (tenant, body) VALUES (?, ?)").run(mine, JSON.stringify(body));
      logEvent(db, mine, "policy", "policy", sentence(body as Policy));
      return { policy: body };
    },

    // which hedge a drafted row came from, and the rows that came from the same one
    tag(id: string, hedge: { key: string; swing: number }) {
      const row = load(id);
      if (row) write({ ...row, hedge });
    },
    hedged: (key: string) =>
      bodies()
        .map((x) => JSON.parse(x.body) as Stored)
        .filter((r) => r.hedge?.key === key)
        .map((r) => ({ swing: r.hedge!.swing, open: ["pending", "signed", "sent"].includes(status(r)), done: r.status === "filled" || r.ran === true })),

    // False if the row changed, or stopped waiting, while its transaction was being built.
    offered(id: string, version: number | undefined, of?: string) {
      const row = load(id, of);
      if (!row || row.ran || row.v !== version || row.status !== "pending") return false;
      write({ ...row, offeredUntil: Date.now() + OFFER_MS });
      return true;
    },

    // A transaction for this row has run: record its fill if found, and never let the row be armed again.
    ran(id: string, fill: Fill | null, account: string, of?: string) {
      const row = load(id, of);
      if (!row) return;
      const change = fill && ["pending", "missed"].includes(row.status) ? { status: "filled", fill } : {};
      write({ ...row, ...change, ran: true, account });
      if (!row.ran) log(row, fill ? "filled" : "ran");
    },

    // A fill seen on chain that no row of ours made, such as an agent's order under a mandate. Once only, by its id.
    record(row: Omit<Stored, "tenant">) {
      if (load(row.id)) return false;
      db.prepare("INSERT INTO rows (id, body, tenant) VALUES (?, ?, ?)").run(row.id, JSON.stringify(row), mine);
      log({ ...row, tenant: mine }, "filled", `${row.side} ${row.units} ${row.market}`);
      return true;
    },

    // Testnet positions: the net of a wallet's fills, at average entry.
    positions(wallet: string) {
      const filled = bodies()
        .map((x) => JSON.parse(x.body) as Stored)
        .filter((r) => r.wallet === wallet && r.status === "filled")
        .sort((a, b) => a.fill!.time - b.fill!.time);
      const net = new Map<string, { size: number; entry: number }>();
      for (const { market, side, fill } of filled) {
        const p = net.get(market) ?? { size: 0, entry: 0 };
        const add = side === "buy" ? fill!.units : -fill!.units;
        const size = Number((p.size + add).toFixed(9));
        // adding averages the entry, reducing keeps it, flipping starts again at this price
        if (p.size === 0 || Math.sign(add) === Math.sign(p.size)) p.entry = (p.entry * Math.abs(p.size) + fill!.price * Math.abs(add)) / Math.abs(size);
        else if (Math.sign(size) !== Math.sign(p.size)) p.entry = fill!.price;
        p.size = size;
        net.set(market, p);
      }
      return [...net].filter(([, p]) => p.size !== 0).map(([market, p]) => ({ market, ...p }));
    },

    // the quick-trade buttons, each with the key of its own signing pages
    taps: () =>
      bodies()
        .map((x) => JSON.parse(x.body) as Stored)
        .filter((r) => r.mode === "tap")
        .map((r) => ({ ...r, status: status(r), key: key(r.id, r.tenant) })),

    // Rows the watcher still has to follow. Asked every second, so the choosing is done in the database
    // and finished rows are never read. A bonded row is followed until its duty is finished on chain.
    active: () =>
      (db.prepare(`${READ} AND (json_extract(body, '$.status') IN ('signed', 'sent')
        OR (json_extract(body, '$.status') = 'pending' AND json_extract(body, '$.mode') = 'sign')
        OR (json_extract(body, '$.status') = 'missed' AND json_extract(body, '$.duty.state') IN ('open', 'spent')))`).all(tenant) as { body: string }[])
        .map((x) => JSON.parse(x.body) as Stored),

    // Applies a change only if the row has not moved on, or been rewritten, since it was read.
    save(id: string, from: string, change: Partial<Stored>, version?: number, of?: string) {
      const row = load(id, of);
      if (!row || row.status !== from || (version !== undefined && row.v !== version)) return false;
      write({ ...row, ...change });
      if (change.status && change.status !== row.status) log(row, change.status);
      return true;
    },

    delete(id: string) {
      const row = load(id);
      if (!row) throw new RowError(404, "no such row");
      if (!["pending", "missed", "cancelled"].includes(row.status)) throw new RowError(409, `row is ${row.status}`);
      // the record that this hedge was already taken
      if (row.ran && row.hedge) throw new RowError(409, "this hedge order ran on chain and stays on record");
      if ((row.offeredUntil ?? 0) > Date.now()) throw new RowError(409, "this order was just offered to a wallet; remove it in a few minutes");
      db.prepare("DELETE FROM rows WHERE id = ? AND tenant = ?").run(id, row.tenant!);
      log(row, "removed");
      return { deleted: true };
    },
  };
}
