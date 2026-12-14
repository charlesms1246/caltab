// Moves rows forward from what the chain shows: sends signed bytes inside their window, records fills.
import { MEMO_PROGRAM_ADDRESS } from "@solana-program/memo";
import { fetchAllMaybeNonce } from "@solana-program/system";
import {
  address,
  createSolanaRpcSubscriptions,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
} from "@solana/kit";
import { setTimeout as sleep } from "node:timers/promises";
import type { Bond } from "./bonded.ts";
import { readDuty } from "./duty.ts";
import { ONCE_LAMPORTS, onceAddress } from "./once.ts";
import { orderInstruction, type Venue } from "./order.ts";
import { AMM, swapInstruction } from "./pump.ts";
import { liveCoin } from "./pump-read.ts";
import type { rowStore, Stored } from "./rows.ts";
import { TAP_SECONDS } from "./quick.ts";
import { sendIfSimulates } from "./send.ts";

const GRACE = 60; // seconds after the window before a row with nothing on chain is closed
const LAG = 600; // seconds past a window that the keeper is still asked, in case the chain clock trails
const SETTLE = 60; // seconds a nonce must look moved, with nothing on chain, before that is a cancel
const PAGE = 1000;
const PAGES = 5; // shortcut: 5,000 transactions since the window opened, then the row stays open

// The fill in a landed transaction, or null unless it is this row's order signed by this row's wallet.
export async function readFill(rpc: Rpc<SolanaRpcApi>, signature: Signature, row: Stored, venue: Venue) {
  const tx = await rpc.getTransaction(signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 }).send();
  if (!tx?.meta) return undefined; // not served yet, so nothing is known about it
  if (tx.meta.err) return null;
  const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(tx.transaction[0]));
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(messageBytes), { lastValidBlockHeight: 0n });
  if (message.feePayer.address !== row.wallet) return null;
  const coin = venue.pump?.markets.some((m) => m.symbol === row.market) ? venue.pump : null;
  const want = coin ? await swapInstruction(row, coin) : await orderInstruction(row, venue);
  const same = (a: ArrayLike<number> | undefined) => Buffer.from(a as Uint8Array).equals(Buffer.from(want.data as Uint8Array));
  const ordered = message.instructions.some(
    (i) => i.programAddress === want.programAddress && same(i.data) && i.accounts!.map((a) => a.address).join() === want.accounts!.map((a) => a.address).join(),
  );
  const memo = message.instructions.some((i) => i.programAddress === MEMO_PROGRAM_ADDRESS && new TextDecoder().decode(i.data as Uint8Array) === `caltab:${row.id}`);
  if (!ordered || !memo) return null;

  if (coin) {
    // SOL that moved, from the chain's own balances. On the curve it is the curve account; on PumpSwap it is the pool's
    // wrapped-SOL vault, where the buyback share goes to a separate account: a buyer paid the vault plus that share,
    // and a seller was paid the vault's outflow less that share.
    const keys = getCompiledTransactionMessageDecoder().decode(messageBytes).staticAccounts.map(String);
    const change = (a: string) => BigInt(tx.meta!.postBalances[keys.indexOf(a)] ?? 0n) - BigInt(tx.meta!.preBalances[keys.indexOf(a)] ?? 0n);
    const at = want.accounts!.map((a) => a.address as string);
    const swap = coin.markets.find((m) => m.symbol === row.market)!.program === AMM;
    let moved: bigint;
    let fees: bigint;
    if (swap) {
      fees = change(at[14]);
      moved = row.side === "buy" ? change(at[8]) + fees : -change(at[8]) - fees;
    } else {
      fees = [at[1], at[row.side === "buy" ? 9 : 8], at.at(-1)!].map(change).reduce((a, b) => a + b, 0n);
      moved = change(at[3]);
      moved = moved < 0n ? -moved : moved;
    }
    const units = Number(row.units);
    return { price: Number(moved) / 1e9 / units, units, fee: Number(fees) / 1e9, currency: "SOL" as const, signature: signature as string, url: `https://explorer.solana.com/tx/${signature}${row.network === "mainnet" ? "" : "?cluster=devnet"}`, time: Number(tx.blockTime) * 1000 };
  }

  // only a line the venue itself logged counts
  const logs = tx.meta.logMessages ?? [];
  const start = logs.indexOf(`Program ${venue.exchange.programId} invoke [1]`);
  const hit = start < 0 ? null : logs[start + 1]?.match(/^Program log: caltab-fill market=\w+ side=\d lots=(\d+) ticks=(\d+)$/);
  if (!hit) return null;
  const m = venue.markets.find((x) => x.symbol === row.market)!;
  return {
    price: (Number(hit[2]) * m.tickSize * 10 ** m.baseLotsDecimals) / 1e6,
    units: Number(hit[1]) / 10 ** m.baseLotsDecimals,
    fee: 0, // the test venue charges none
    signature: signature as string,
    url: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    time: Number(tx.blockTime) * 1000,
  };
}

// Everything the signed rows need from the chain, in two requests however many rows there are.
async function look(rpc: Rpc<SolanaRpcApi>, signed: Stored[]) {
  const seen = new Map<Stored, any>();
  const nonces = new Map<Stored, string | null>();
  // the RPC takes 256 signatures and 100 accounts at a time
  for (let i = 0; i < signed.length; i += 100) {
    const part = signed.slice(i, i + 100);
    const [statuses, accounts] = await Promise.all([
      rpc.getSignatureStatuses(part.map((r) => r.signed!.signature), { searchTransactionHistory: true }).send(),
      fetchAllMaybeNonce(rpc, part.map((r) => address(r.signed!.nonceAccount)), { commitment: "confirmed" }),
    ]);
    part.forEach((r, j) => {
      seen.set(r, statuses.value[j]);
      const a = accounts[j];
      nonces.set(r, a.exists ? (a.data.blockhash as string) : null);
    });
  }
  return { seen, nonces };
}

const others = new Set<string>();

// A row the user's own wallet signs and sends: find it by its receipt. `complete` is false when the
// history was not searched far enough to say there is none.
export async function findFill(row: Stored, rpc: Rpc<SolanaRpcApi>, venue: Venue) {
  // page back to the window's start, so downtime or a busy wallet cannot hide the fill
  let before: Signature | undefined;
  for (let page = 0; page < PAGES; page++) {
    const found = await rpc.getSignaturesForAddress(address(row.wallet), { limit: PAGE, commitment: "confirmed", ...(before && { before }) }).send();
    for (const s of found) {
      // Some RPC providers leave the memo out of this list. Then every transaction from the order's
      // window is opened and checked; one that is not this order's is remembered and not opened again.
      const time = Number(s.blockTime ?? 0);
      const wanted = s.memo ? s.memo.endsWith(`caltab:${row.id}`) : time >= row.notBefore - GRACE && time <= row.notAfter + GRACE;
      // the coin's creator is part of the key: the same transaction may be this order's as built for another creator
      const seen = `${row.tenant}:${row.id}:${row.v}:${row.coin?.creator ?? ""}:${s.signature}`;
      if (s.err || !wanted || others.has(seen)) continue;
      const fill = await readFill(rpc, s.signature, row, venue);
      if (fill) return { fill, complete: true };
      if (fill === null) others.add(seen);
      if (others.size > 10_000) others.clear();
    }
    const last = found.at(-1);
    if (found.length < PAGE || (last?.blockTime != null && Number(last.blockTime) < row.notBefore - GRACE)) return { fill: null, complete: true };
    before = last!.signature;
  }
  return { fill: null, complete: false };
}

async function scan(row: Stored, rpc: Rpc<SolanaRpcApi>, venue: Venue, over: boolean): Promise<Partial<Stored> | null> {
  let { fill, complete } = await findFill(row, rpc, venue);
  // The coin's creator can change after a row was accepted. The order landed with whichever creator the page
  // built it with, so try the coin as stored first, then as it is now; keep the one that matches.
  let coin: Stored["coin"];
  if (!fill && row.coin) {
    const now = await liveCoin(rpc, row.coin.mint).catch(() => null);
    if (now && now.creator !== row.coin.creator) {
      const fresh = { ...row.coin, creator: now.creator };
      const asNow = { ...row, coin: fresh };
      const again = await findFill(asNow, rpc, withCoin(venue, asNow));
      if (again.fill) [fill, complete, coin] = [again.fill, true, fresh];
      else complete &&= again.complete;
    }
  }
  if (fill) return { status: "filled", fill, ...(coin && { coin }) };
  if (!complete || !over) return null;
  // the row's run-once account exists only if one of its transactions ran
  const account = await onceAddress(row.wallet, row.id);
  const { value } = await rpc.getBalance(account, { commitment: "confirmed" }).send();
  return value >= ONCE_LAMPORTS ? { status: "missed", ran: true, account } : { status: "missed" };
}

// Each try is a simulation. At the start of its window a pre-signed order is tried every pass; one that
// has not gone by then is waiting for its price, and is tried every fifth second.
const EAGER = 10;
const SPACING = 5;
const tried = new Map<string, number>();
function worthTrying(row: Stored, now: number) {
  if (row.mode !== "presigned" || now <= row.notBefore + EAGER) return true;
  const one = `${row.tenant}:${row.id}:${row.v}`;
  if (now - (tried.get(one) ?? 0) < SPACING) return false;
  if (tried.size > 10_000) tried.clear();
  tried.set(one, now);
  return true;
}

async function advance(row: Stored, rpc: Rpc<SolanaRpcApi>, venue: Venue, now: number, seen: any, nonce: string | null) {
  const signed = row.signed!;
  const over = now > row.notAfter + GRACE;
  if (seen && seen.confirmationStatus !== "processed") {
    const fill = seen.err ? null : await readFill(rpc, signed.signature, row, venue);
    return fill ? { status: "filled", fill } : seen.err ? { status: "missed" } : null;
  }
  // The nonce moved, or its account is gone. Either our order landed or the user cancelled, and a lagging
  // node can show the nonce before the transaction: look for it again, and believe a cancel only once it
  // has looked that way for a while.
  if (nonce !== signed.nonce) {
    if (seen) return null;
    const fill = await readFill(rpc, signed.signature, row, venue);
    if (fill) return { status: "filled", fill };
    if (row.movedAt === undefined) return { movedAt: now };
    return now - row.movedAt >= SETTLE ? { status: "cancelled", signed: undefined } : null; // drop the dead bytes
  }
  if (row.movedAt !== undefined) return { movedAt: undefined };
  if (now > row.notAfter) return over ? { status: "missed" } : null;
  // a quick-trade order goes out only on a tap, and stops being resent soon after it
  if (row.mode === "tap") {
    if (row.status !== "sent") return null;
    if (now - row.tappedAt! >= TAP_SECONDS) return { status: "signed", tappedAt: undefined };
  }
  if (!worthTrying(row, now)) return null;
  const result = await sendIfSimulates(rpc, signed.wire);
  return result.sent && row.status !== "sent" ? { status: "sent" } : null;
}

// The relay's side of the keeper service: the address and terms it builds with, and the two requests.
export type Bonded = Bond & { fee?: string; ask: (path: "/accept" | "/land" | "/release", body: object) => Promise<{ signature: string }> };

export async function dutyState(rpc: Rpc<SolanaRpcApi>, account: string) {
  const { value } = await rpc.getAccountInfo(address(account), { encoding: "base64", commitment: "confirmed" }).send();
  return value ? readDuty(getBase64Encoder().encode(value.data[0]) as Uint8Array) : null;
}

// Calls to the keeper run beside the passes, so a slow one holds up no other row. One per row at a time.
const asking = new Set<string>();
function ask(row: Stored, bonded: Bonded, path: "/land" | "/release", body: object, done?: (signature: string) => void) {
  const one = `${row.tenant}:${row.id}`; // two tenants may use one id
  if (asking.has(one)) return;
  asking.add(one);
  bonded
    .ask(path, body)
    .then((answer) => done?.(answer.signature))
    .catch((e: Error) => console.error(`row ${row.id}: keeper ${path}: ${e.message}`))
    .finally(() => asking.delete(one));
}

// The transaction that ran a duty, found from the chain, so a lost keeper answer loses nothing. Only the
// duty program's own land of this duty counts, and only a fill line the venue logged under it.
async function landing(rpc: Rpc<SolanaRpcApi>, account: string, program: string, venue: string) {
  const list = await rpc.getSignaturesForAddress(address(account), { limit: 50, commitment: "confirmed" }).send();
  for (const s of list) {
    if (s.err) continue;
    const tx = await rpc.getTransaction(s.signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 }).send();
    if (!tx?.meta || tx.meta.err) continue;
    const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(tx.transaction[0]));
    const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(messageBytes), { lastValidBlockHeight: 0n });
    if (!message.instructions.some((i) => i.programAddress === program && i.data?.[0] === 3 && i.accounts?.[3]?.address === account)) continue;
    const logs = tx.meta.logMessages ?? [];
    const at = logs.indexOf(`Program ${venue} invoke [2]`);
    const hit = at < 0 ? null : logs[at + 1]?.match(/^Program log: caltab-fill market=\w+ side=\d lots=\d+ ticks=(\d+)$/);
    if (hit) return { signature: s.signature, ticks: Number(hit[1]), time: Number(tx.blockTime) * 1000 };
  }
  return null;
}

// Follows a bonded row until its duty is finished on chain, whatever the row already says: while a duty
// is open, a nonce taken from the user or spent for nothing has to be released.
async function settle(row: Stored, rows: ReturnType<typeof rowStore>, rpc: Rpc<SolanaRpcApi>, venue: Venue, now: number, bonded: Bonded) {
  const signed = row.signed!;
  const save = (change: Partial<Stored>) => rows.save(row.id, row.status, change, row.v, row.tenant);
  const seen = (state: string) => ({ ...row.duty!, state });
  let duty = await dutyState(rpc, row.duty!.account);

  if (!duty) {
    // While the opening can still land, its absence says nothing.
    if ((await rpc.getBlockHeight({ commitment: "confirmed" }).send()) <= BigInt(row.duty!.openUntil ?? 0)) return;
    // Read again, after the height: now it is there, was opened and since closed, or never will be.
    duty = await dutyState(rpc, row.duty!.account);
    if (!duty) {
      const history = await rpc.getSignaturesForAddress(address(row.duty!.account), { limit: 20, commitment: "confirmed" }).send();
      if (history.some((s) => !s.err)) return save({ duty: seen("closed"), ...(row.status === "filled" ? {} : { status: "missed" }) });
      return save({ status: "pending", duty: undefined, signed: undefined }); // no bond exists: sign again
    }
  }
  const deadline = Number(duty.instant + duty.sla);

  if (duty.state === "landed") {
    const m = venue.markets.find((x) => x.symbol === row.market)!;
    if (duty.baseLots === 0n) return save({ duty: seen("landed"), status: "missed" }); // tried in time; the price was past the limit
    const ran = await landing(rpc, row.duty!.account, bonded.program, venue.exchange.programId);
    if (!ran) return; // not served yet
    return save({
      duty: seen("landed"),
      status: "filled",
      signed: { ...signed, signature: ran.signature },
      fill: {
        price: (ran.ticks * m.tickSize * 10 ** m.baseLotsDecimals) / 1e6,
        units: Number(duty.baseLots) / 10 ** m.baseLotsDecimals,
        fee: 0,
        signature: ran.signature,
        url: `https://explorer.solana.com/tx/${ran.signature}?cluster=devnet`,
        time: ran.time,
      },
    });
  }
  if (duty.state === "cancelled") return save({ duty: seen("cancelled"), status: "cancelled" });
  if (duty.state !== "open") return save({ duty: seen(duty.state), status: "missed" });

  const nonce = (await fetchAllMaybeNonce(rpc, [address(signed.nonceAccount)], { commitment: "confirmed" }))[0];
  const theirs = nonce.exists && nonce.data.authority === row.wallet;
  const held = theirs && nonce.data.blockhash === signed.nonce;
  const release = { row, nonceAccount: signed.nonceAccount, nonce: signed.nonce };
  // Taken from the user: release at any time, before it can be handed back and claimed against.
  // Spent for nothing (the venue refused): release once the window is over; the program checks the clock.
  if (!theirs || (!held && now > deadline)) ask(row, bonded, "/release", release);
  // Asked well past the deadline, because the keeper goes by the chain's clock, which trails.
  else if (held && now >= row.notBefore && now <= deadline + LAG)
    ask(row, bonded, "/land", { row, nonceAccount: signed.nonceAccount, landing: signed.wire }, (signature) => {
      rows.save(row.id, row.status, { status: "sent", signed: { ...signed, signature: signature as Signature } }, row.v, row.tenant);
    });
  if (now > deadline + GRACE && row.status !== "missed") save({ duty: seen(held ? "open" : "spent"), status: "missed" });
}

// A mainnet row's coin was read when it was accepted; its fill is read against that coin.
export const withCoin = (venue: Venue, row: Stored): Venue => (row.coin && venue.pump ? { ...venue, pump: { ...venue.pump, markets: [row.coin] } } : venue);

// The venue the mainnet pass reads with: pump.fun fills only, so the Phoenix part is empty.
export const mainnetVenue = (pump: Venue["pump"] | null): Venue => ({ exchange: { programId: "", globalConfig: "", perpAssetMap: "", globalTraderIndex: [], activeTraderBuffer: [] }, markets: [], pump: pump ?? undefined });

// One pass. `scanWallets` also looks through wallet histories, which costs a request per waiting row.
// A pass reads one network: a row on the other is never looked up here, so it can never be marked missed here.
export async function tick(
  rows: ReturnType<typeof rowStore>,
  rpc: Rpc<SolanaRpcApi>,
  venue: Venue,
  now = Math.floor(Date.now() / 1000),
  scanWallets = true,
  bonded: Bonded | null = null,
  network: "devnet" | "mainnet" = "devnet",
) {
  const all = rows.active().filter((r) => (r.network ?? "devnet") === network);
  const due = all.filter((r) => r.mode !== "bonded" && now >= r.notBefore);
  // a bonded order goes out through its keeper, and its duty account says what happened
  if (bonded) await Promise.all(all.filter((r) => r.mode === "bonded").map((row) => settle(row, rows, rpc, venue, now, bonded).catch((e) => console.error(`row ${row.id}: ${e.message}`))));
  const signed = due.filter((r) => r.status !== "pending");
  const chain = signed.length ? await look(rpc, signed) : null;
  const work = scanWallets ? due : signed;
  // together, so one slow row does not hold up another's send
  await Promise.all(
    work.map(async (row) => {
      try {
        const change =
          row.status === "pending"
            ? await scan(row, rpc, withCoin(venue, row), now > row.notAfter + GRACE)
            : await advance(row, rpc, withCoin(venue, row), now, chain!.seen.get(row), chain!.nonces.get(row)!);
        if (change) rows.save(row.id, row.status, change as Partial<Stored>, row.v, row.tenant);
      } catch (e) {
        console.error(`row ${row.id}: ${(e as Error).message}`);
      }
    }),
  );
}

// Runs the passes. A websocket notice of any venue transaction triggers one at once, so a fill is seen
// when it is confirmed; the one-second timer sends due orders and covers a dropped socket.
export function run(rows: ReturnType<typeof rowStore>, rpc: Rpc<SolanaRpcApi>, venue: Venue, wsUrl: string, bonded: Bonded | null = null, mainnet: { rpc: Rpc<SolanaRpcApi>; venue: Venue } | null = null) {
  const stop = new AbortController();
  let pass = 0;
  let busy = false;
  let again = false;
  let timer: NodeJS.Timeout | undefined;

  async function go(woken: boolean) {
    if (busy) {
      again ||= woken;
      return;
    }
    busy = true;
    clearTimeout(timer);
    try {
      // wallet histories cost a request per waiting row: on a notice, else every fifth pass
      const wallets = woken || pass++ % 5 === 0;
      await tick(rows, rpc, venue, undefined, wallets, bonded);
      // mainnet rows are read on mainnet, on the same timer
      if (mainnet) await tick(rows, mainnet.rpc, mainnet.venue, undefined, wallets, null, "mainnet");
    } catch (e) {
      console.error(`watch: ${(e as Error).message}`);
    }
    busy = false;
    if (stop.signal.aborted) return;
    if (again) {
      again = false;
      void go(true);
    } else timer = setTimeout(go, 1000, false);
  }

  async function listen() {
    const subscriptions = createSolanaRpcSubscriptions(wsUrl);
    while (!stop.signal.aborted) {
      try {
        const notices = await subscriptions
          .logsNotifications({ mentions: [address(venue.exchange.programId)] }, { commitment: "confirmed" })
          .subscribe({ abortSignal: stop.signal });
        for await (const _ of notices) void go(true);
      } catch {
        if (!stop.signal.aborted) console.error("watch: websocket dropped, retrying");
      }
      await sleep(5000, undefined, { signal: stop.signal }).catch(() => {});
    }
  }

  if (wsUrl) void listen();
  void go(false);
  return () => {
    stop.abort();
    clearTimeout(timer);
  };
}
