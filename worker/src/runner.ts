// One tick for a surface with no spreadsheet behind it. The relay is the order book: orders are
// put there from the owner's words, and everything shown is read back from it.
import { verdict } from "./audit.ts";
import { annotated, mirror, words, type Calendar, type Written } from "./calendar.ts";
import type { ApiError } from "./google.ts";
import { feePct, parseIntent, understand, type Order, type Parsed, type StopWords } from "./intent.ts";
import { intentId } from "./intents.ts";
import { withMints } from "./mints.ts";
import { actionsFor, FINISHED, isLost, offer, relayRows, withdraw, type Known, type OrderBody, type Relay, type States, GUARDED, NO_GUARD } from "./orders-core.ts";
import { limitPast, line, nextRun, occurrence, orderId, sizeOrder, testnetPositions } from "./recurring.ts";
import { TAKEN, UNCHECKED } from "./calendar.ts";
import { follow } from "./follow.ts";
import { MemoryRejected, type Answer, type AuditLine, type Intent, type OrderView, type Published, type RecurringLine, type Settings, type Surface, type WatchSpec } from "./surface.ts";
import { repeating, STOP_HERE } from "./titles.ts";
import { eventStatus, eventStop, holding, placeStop, readStop, readStops, shownStop, stopRef, type Stops } from "./stops.ts";
import { CONDITIONS, holds, reading } from "./watches.ts";
import { decimal } from "./decimal.ts";

const body = (wallet: string, o: Order, ordersOn: "devnet" | "mainnet" = "devnet"): OrderBody => ({
  wallet, market: o.market, side: o.side, units: o.units, limitPrice: o.limit, notBefore: o.from, notAfter: o.to, mode: "sign", reduceOnly: o.reduceOnly, maxUnits: o.units,
  ...(ordersOn === "mainnet" ? { network: "mainnet" as const } : {}),
});

/** The order fields a relay row carries, if this relay sends them. */
const fields = (state: any): OrderBody | null => (typeof state?.notBefore === "number" && state.market ? state : null);

const describe = (b: OrderBody) =>
  `${b.side === "buy" ? "Buy" : "Sell"} ${b.units} ${b.market}, ${b.side === "buy" ? "at most" : "at least"} ${decimal(b.limitPrice)}, ${new Date(b.notBefore).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const TERMS = ["market", "side", "units", "limitPrice", "notBefore", "notAfter", "reduceOnly"] as const;

/**
 * Puts a new order and reports it. One already there is put again only while it waits to be signed and
 * its words now say something else; one lost to another relay is left alone.
 */
async function place(relay: Relay, states: States, id: string, wallet: string, order: Order, from: string, ordersOn: "devnet" | "mainnet" = "devnet"): Promise<Answer> {
  const there = states.get(id);
  const was = fields(there);
  const next = body(was?.wallet ?? wallet, order, ordersOn);
  const changed = was !== null && TERMS.some((k) => was[k] !== next[k]);
  let { status, problem, state } = there && !(changed && there.status === "pending")
    ? { status: String(there.status), problem: changed ? "not changed: only an order still waiting to be signed can be" : "", state: there }
    : await offer(relay, states, {}, id, next, from);
  return { readback: order.readback, status: problem ? `${status}: ${problem}` : status, ...(state ? { rowId: id, link: state.link, tx: state.receipt } : {}) };
}

/** Signed or on its way: it can still run, so nothing is offered in its place. */
const live = (state: any) => state?.status === "signed" || state?.status === "sent";

/** Whether an order this relay does not know may have run or may yet; one only ever offered cannot. */
const mayHaveRun = (states: States, id: string, shown = "signed") => !states.has(id) && (isLost(states, id, shown) || shown.startsWith("unknown"));

/** Removes an order still waiting to be signed; one the relay holds on to stays. */
async function drop(relay: Relay, states: States, id: string) {
  if (states.get(id)?.status !== "pending") return false;
  return (await withdraw(relay, states, { [id]: {} as OrderBody }, new Set())).length === 0;
}

/** Orders whose page or event existed last time, to withdraw the unsigned ones when it is gone. */
type Memory = {
  pages: string[];
  events: Record<string, string>;
  /** recurring line id -> UTC day last handled, and the order it made */
  periods: Record<string, [day: number, order: string]>;
  /** watches that held last time, and those put from this surface */
  held: string[];
  watches: string[];
};

export async function runSurface(surface: Surface, relay: Relay, cal: Calendar | null, now: number) {
  // a page another setup serves is left alone
  if (surface.lease && !(await surface.lease(now).catch(() => true))) return;
  const problems: string[] = [];
  const attempt = async <T>(what: () => Promise<T>, instead: T) => what().catch((e) => (problems.push((e as Error).message), instead));
  // without trusted settings there is no wallet to order for, so nothing is drafted
  const settings = await attempt<Settings | null>(() => surface.settings(), null);
  problems.push(...(settings?.skipped ?? []));
  // unreadable settings may have asked for privacy, so it is kept
  if (cal && (!settings || settings.privateCalendar)) cal = { ...cal, private: true };
  // a calendar another setup writes on is left alone
  if (cal) {
    const taken = await cal.taken?.().catch(() => undefined);
    if (taken) {
      problems.push(TAKEN);
      cal = null;
    } else if (taken === undefined && cal.taken) problems.push(UNCHECKED);
  }
  const { wallets, positions: network } = settings ?? { wallets: [], positions: "testnet" as const };
  const wallet = wallets[0] ?? "";
  const url = (w: string) => `/v1/state?network=${network}${w ? `&wallet=${encodeURIComponent(w)}` : ""}`;
  const accounts: { wallet: string; state: any }[] = [];
  for (const w of wallets.length ? wallets.slice(0, 5) : [""]) accounts.push({ wallet: w, state: await relay(url(w)) });
  const state = accounts[0].state;

  const world = { markets: state.markets };
  const position = testnetPositions(relay, wallet, network, state);
  const states = await relayRows(relay);
  const markets = Object.keys(state.markets);
  // where orders are made: devnet unless the owner says Mainnet. Orders on mainnet read their coins from mainnet,
  // whichever network the positions come from, and a coin named by its mint is asked of the relay.
  const ordersOn = settings?.ordersNetwork === "mainnet" ? ("mainnet" as const) : ("devnet" as const);
  const fromChain = ordersOn === "mainnet" && network !== "mainnet" ? await attempt<any>(() => relay("/v1/state?network=mainnet"), state) : state;
  const orderMarkets: Record<string, any> = { ...fromChain.markets };
  const orderWorld = { ...world, markets: orderMarkets };
  const orderNames = Object.keys(orderMarkets);
  const enrich = async (texts: string[]) => {
    const got = await withMints(relay, ordersOn, texts, { markets: orderMarkets });
    for (const [name, m] of Object.entries<any>(got.markets)) {
      if (name in orderMarkets) continue;
      orderMarkets[name] = m;
      orderNames.push(name);
    }
  };

  // memory that cannot be trusted is empty: nothing is withdrawn on its say-so
  // only a memory that is not ours counts as empty: one that could not be read fails the tick, or
  // writing the empty one back would forget what was handled and order a period twice
  const stored = await surface
    .memory()
    .then((v) => JSON.parse(v || "{}") as Partial<Memory>)
    .catch((e) => {
      if (!(e instanceof MemoryRejected || e instanceof SyntaxError)) throw e;
      problems.push(e.message);
      return {};
    });
  const memory: Memory = { pages: [], events: {}, periods: {}, held: [], watches: [], ...stored };
  // null: which orders have a page is not known, so none is withdrawn, drafted or placed from the surface
  const here = await attempt<string[] | null>(() => surface.orderPages(), null);
  const written = (await cal?.written?.(now - 86_400_000)) ?? null;
  if (written && settings) await enrich(written.map((e) => String(e.summary ?? "")));
  // an unsigned order whose page or event the owner removed is withdrawn
  const gone = here ? memory.pages.filter((id) => !here.includes(id)) : [];
  for (const [id, event] of written ? Object.entries(memory.events) : [])
    if (!written!.some((e) => e.id === event) && !(await cal!.exists(event))) gone.push(id);
  if (gone.length) {
    const held = Object.fromEntries(gone.flatMap((id) => (states.get(id)?.status === "pending" ? [[id, {} as OrderBody]] : [])));
    for (const h of await withdraw(relay, states, held, new Set())) problems.push(`order ${h.id} was removed but the relay still holds it: ${h.reason}`);
    for (const id of gone) if (!states.has(id)) delete memory.events[id];
  }

  const intentList = settings && here ? await surface.intents() : [];
  const stops = await readStops(relay, intentList.some((i) => stopRef(i.rowId)) || (written ?? []).some((e) => stopRef(e.extendedProperties?.private?.caltabRow)));

  // repeating events are lines too, read afresh each tick: deleting the event stops them
  const fromEvents: RecurringLine[] = [];
  if (written && cal && settings) {
    for (const e of written) {
      if (e.recurrence) {
        const got = repeating(e, now, orderNames);
        if (got && "line" in got) {
          const [market, action, amount, every, time, window, before, limitPct, mode] = got.line as any[];
          fromEvents.push({ id: intentId("calendar", e.id), market, action, amount, every, time, window, before, limitPct, mode, on: true });
        }
        const change = got && annotated(e, "line" in got ? "REPEATS" : "NEEDS FIX", ["line" in got ? got.says : got.fix], cal.private);
        if (change) await cal.change(e.id, change);
        continue;
      }
      const held = Object.keys(memory.events).find((id) => memory.events[id] === e.id && live(states.get(id))) ?? "";
      const made = await fromEvent(e, { relay, states, wallet, world: orderWorld, position, markets: orderNames, now, ordersOn, stops }, held, cal.private);
      if (!made) continue;
      if (made.rowId) {
        // a moved event makes a new order: the one it held is not left waiting beside it
        for (const [old, event] of Object.entries(memory.events))
          if (event === e.id && old !== made.rowId && (await drop(relay, states, old))) delete memory.events[old];
        memory.events[made.rowId] = e.id;
      }
      await cal.change(e.id, { ...made.change, extendedProperties: { private: { ...made.change.extendedProperties.private, caltabBy: cal.owner } } });
    }
  }

  // which event each order was written on: the event says so itself, and memory covers the ones not read
  const onEvent: Record<string, string> = {};
  for (const e of written ?? []) if (e.extendedProperties?.private?.caltabRow) onEvent[e.extendedProperties.private.caltabRow] = e.id;
  Object.assign(onEvent, memory.events);

  await enrich(intentList.map((i) => i.words));
  /** A page whose words ask for a stop. The order it held before goes first, and one that may still run stays. */
  const stopFor = async (intent: Intent, p: StopWords): Promise<Answer> => {
    const read = readStop(p, orderMarkets, ordersOn);
    if ("fix" in read) return { readback: `[NEEDS FIX] ${read.fix}`, status: "needs fix" };
    const readback = read.readback!;
    if (!intent.create) return { readback, status: "" };
    if (!wallet) return { readback, status: "set the wallet first" };
    const held = stopRef(intent.rowId);
    const order = held ? undefined : states.get(intent.rowId ?? "");
    if (live(order) || (order?.status === "pending" && !(await drop(relay, states, order.id)))) return { readback, status: `not changed: the order this page holds is ${order.status}; cancel it from its link first`, rowId: intent.rowId, link: order.link };
    // the tick is cleared and the stop named before it is offered, so a failure cannot make a second one
    const { ref, ...made } = await placeStop(relay, held, intentId(surface.name, "stop", intent.id, Math.floor(now / 60_000)), p, wallet, surface.name, (rowId) => surface.answer(intent.id, { readback, status: "placing", rowId }))
      // the name written stays, so the next look finds the stop if it was made after all
      .catch((e) => ({ ref: null, status: `not sure it was made: ${(e as Error).message}` }));
    return { readback, link: "", tx: "", ...made, ...(ref !== null && { rowId: ref && `stop-${ref}` }) };
  };
  for (const intent of intentList) {
    const stop = stopRef(intent.rowId);
    if (stop && (!intent.create || !stops)) {
      // unread, so what is shown stays
      if (!stops) continue;
      const there = stops.get(stop);
      const never = /^(placing|not )/.test(intent.status ?? "");
      await surface.answer(intent.id, there ? { ...shownStop(there), rowId: intent.rowId } : { readback: "", status: never ? "not made: tick Create again" : "unknown to this relay", rowId: never ? "" : intent.rowId });
      continue;
    }
    if (intent.rowId && !intent.create) {
      const made = states.get(intent.rowId);
      const b = fields(made);
      await surface.answer(intent.id, made
        ? { readback: b ? describe(b) : "", status: made.status, rowId: intent.rowId, link: made.link, tx: made.receipt }
        : mayHaveRun(states, intent.rowId, intent.status)
          ? { readback: "", status: "unknown to this relay", rowId: intent.rowId }
          // named before it was offered, and the offer never arrived
          : { readback: "", status: "not placed: tick Create again", rowId: "" });
      continue;
    }
    let answer: Answer;
    try {
      const parsed = parseIntent(intent.words, { now, markets: orderNames, window: intent.window, priceOptional: true });
      if ("ignore" in parsed) continue;
      if ("stop" in parsed) {
        await surface.answer(intent.id, await stopFor(intent, parsed.stop));
        continue;
      }
      const order = "fix" in parsed ? parsed : await understand(parsed as Parsed, orderWorld, position);
      if ("fix" in order) answer = { readback: `[NEEDS FIX] ${order.fix}`, status: "needs fix" };
      else if (intent.create && holding(stops?.get(stop))) answer = { readback: order.readback, status: `not changed: this page holds a stop that is ${stops!.get(stop).status}; use another page`, rowId: intent.rowId };
      else if (!intent.create) answer = { readback: order.readback, status: "" };
      else if (!wallet) answer = { readback: order.readback, status: "set the wallet first" };
      else {
        const id = intentId(surface.name, intent.id, order.from);
        // the order the page holds from before, when the new words make a different one
        const held = intent.rowId && intent.rowId !== id ? intent.rowId : "";
        const keep = (why: string) => ({ readback: order.readback, status: why, rowId: held, link: states.get(held)?.link });
        // the same words made this order before and the relay no longer knows it: never offer it twice
        if (intent.rowId === id && mayHaveRun(states, id, intent.status)) answer = { readback: order.readback, status: "unknown to this relay", rowId: id };
        else if (held && live(states.get(held))) answer = keep(`not changed: the order this page holds is ${states.get(held).status}; cancel it from its link first`);
        // the one waiting to be signed goes first, so the page never has two
        else if (held && states.get(held)?.status === "pending" && !(await drop(relay, states, held))) answer = keep("not changed: the relay still holds the order this page had");
        else {
          // the tick is cleared and the order named before it is offered, so a failure cannot offer a second one
          await surface.answer(intent.id, { readback: order.readback, status: "placing", rowId: id });
          answer = await place(relay, states, id, wallet, order, surface.name, ordersOn);
          // refused: the page names no order, and says why
          answer.rowId ??= "";
        }
      }
    } catch (e) {
      answer = { readback: `[NEEDS FIX] ${(e as Error).message}`, status: "needs fix" };
    }
    await surface.answer(intent.id, answer);
  }

  // recurring lines: one ordinary order per period, never one made twice or caught up on
  const typed = settings && here ? await attempt<RecurringLine[] | null>(() => surface.lines(), null) : null;
  await enrich([...(typed ?? [])].map((x) => x.market));
  let soonest: number | undefined;
  for (const spec of [...(typed ?? []), ...fromEvents]) {
    const say = async (text: string) => (typed?.some((x) => x.id === spec.id) ? surface.note(spec.id, text) : undefined);
    if (!spec.on) continue;
    const l = line([spec.id, spec.market, spec.action, spec.amount, spec.every, spec.time, spec.window, spec.before, spec.limitPct, spec.mode, spec.cap ?? ""]);
    if (typeof l === "string") {
      await say(`[NEEDS FIX] ${l}`);
      continue;
    }
    const at = occurrence(l.day, l.at, l.window, now);
    const day = Math.floor(at / 86_400_000);
    const [handled, last] = memory.periods[spec.id] ?? [0, ""];
    soonest = Math.min(soonest ?? Infinity, nextRun(l.day, l.at, l.window, l.before, handled, now));
    if (handled >= day || now < at - l.before * 60_000) continue;
    const open = states.get(last);
    if (open && ["pending", "signed", "sent"].includes(open.status) && !(fields(open)?.notAfter! <= now)) {
      await say(`waiting: order ${last} is still open`);
      continue;
    }
    try {
      const id = orderId(spec.id, at);
      const m = orderMarkets[l.market];
      if (!wallet) throw new Error("set the wallet first");
      if (spec.guard && (l.mode !== "presigned" || !GUARDED.includes(l.market))) throw new Error(NO_GUARD);
      if (!m?.mark) throw new Error(`no market or price for ${l.market}`);
      const held = l.action === "reduce" || l.action === "target" ? await position(l.market) : 0;
      const order = sizeOrder(l.action, l.usd ? l.amount / m.mark : l.amount, held, m.lotSize);
      if (order && !states.has(id)) {
        const limit = limitPast(order.side, m.mark, l.limitPct, m.tickSizeUsd, feePct(m));
        const side = order.side as "buy" | "sell";
        const made = await offer(relay, states, {}, id, {
          wallet, market: l.market, side, units: order.units, limitPrice: limit, notBefore: at, notAfter: at + l.window * 60_000, mode: l.mode, reduceOnly: l.action === "reduce",
          ...(typeof l.cap === "number" ? { maxUnits: l.cap } : {}),
          ...(spec.guard ? { pyth: true } : {}),
          ...(ordersOn === "mainnet" ? { network: "mainnet" as const } : {}),
        }, fromEvents.some((x) => x.id === spec.id) ? "calendar" : surface.name);
        if (made.problem) throw new Error(made.problem);
      }
      memory.periods[spec.id] = [day, order ? id : last];
      await say(order ? `added for ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "nothing to do this time");
    } catch (e) {
      await say((e as Error).message);
    }
  }

  await attempt(() => runWatches(surface, relay, cal, state, accounts, memory, now, problems), undefined);
  if (settings?.follow) await attempt(() => (cal ? follow(cal, settings.follow!, now) : Promise.reject(new Error("following needs a calendar"))), undefined);

  const orders: OrderView[] = [];
  const audit: AuditLine[] = [];
  for (const [id, row] of states) {
    const b = fields(row);
    if (!b) continue;
    orders.push({ id, market: b.market, side: b.side, units: b.units, limit: b.limitPrice, from: b.notBefore, to: b.notAfter, status: row.status, link: row.link, tx: row.receipt });
    // shortcut: every filled order is re-read each tick, remember verdicts once there are many
    if (row.status !== "filled") continue;
    try {
      const got = await relay(`/v1/rows/${id}/audit`);
      audit.push({ id, verdict: verdict(id, b, got, state.markets[b.market]?.tickSizeUsd ?? 0), tx: row.receipt, memo: got.memo ?? "" });
    } catch (e) {
      audit.push({ id, verdict: `not checked: ${(e as Error).message}`, tx: row.receipt, memo: "" });
    }
  }

  const published: Published = {
    asOf: state.asOf,
    status: problems.join("; "),
    markets: Object.entries<any>(state.markets).map(([symbol, m]) => ({ symbol, mark: m.mark, index: m.index, fundingRatePct: m.fundingRatePct, nextFundingTime: m.nextFundingTime })),
    positions: !settings ? null : accounts.flatMap(({ wallet: w, state: s }) =>
      (s.account?.positions ?? []).map((p: any) => ({
        wallet: w, subaccount: p.subaccount, market: p.market, size: p.size, entry: p.entry, mark: p.mark, unrealizedPnl: p.unrealizedPnl,
        liquidationPrice: p.liquidationPrice > 0 ? p.liquidationPrice : null,
      })),
    ),
    orders,
    audit,
  };
  await surface.publish(published);
  if (here) memory.pages = (await surface.orderPages()).filter((id) => states.get(id)?.status === "pending");
  // events are remembered only while it can still matter, so the memory does not grow for ever
  const old = (id: string) => FINISHED.includes(states.get(id)?.status) && !(fields(states.get(id))?.notAfter! >= now - 86_400_000);
  memory.events = Object.fromEntries(Object.entries(onEvent).filter(([id]) => states.has(id) && !old(id)));
  // only what still exists is remembered
  const lineIds = new Set([...(typed ?? []), ...fromEvents].map((x) => x.id));
  if (typed && (written || !cal)) memory.periods = Object.fromEntries(Object.entries(memory.periods).filter(([id]) => lineIds.has(id)));
  await surface.remember(JSON.stringify(memory));

  if (!cal) return soonest;
  const held = Object.fromEntries([...states].flatMap(([id, row]) => (fields(row) ? [[id, row]] : [])));
  const actions = actionsFor(states, held);
  // an order written as a calendar event lives on that event, not on a second one
  // events of orders whose times this relay does not send are left as they are
  // and a long-finished one gets no new event: the one it was written on may no longer be read
  await mirror(cal, actions.filter((a) => !onEvent[a.id] && !old(a.id)), [...states.keys()].filter((id) => !held[id] || old(id)));
  for (const a of actions) {
    const event = written?.find((e) => e.id === onEvent[a.id]);
    const change = event && annotated(event, a.status, [event.extendedProperties?.private?.caltabSays ?? "", a.link, a.receipt ?? ""], cal.private);
    if (change) await cal.change(event!.id, change);
  }
  return soonest;
}

type World = { relay: Relay; states: States; wallet: string; world: Parameters<typeof understand>[1]; position: (market: string) => Promise<number>; markets: string[]; now: number; ordersOn: "devnet" | "mainnet"; stops: Stops | null };

/** The owner's event title as an order: what to write on the event, or null when there is nothing new. */
async function fromEvent(e: Written, { relay, states, wallet, world, position, markets, now, ordersOn, stops }: World, held = "", hide = false) {
  const hash = intentId(words(e.summary), e.start?.dateTime ?? "", e.end?.dateTime ?? "");
  const seen = e.extendedProperties?.private;
  const stop = stopRef(seen?.caltabRow);
  if (seen?.caltabWords === hash) {
    const change = stop ? eventStatus(e, stops, hide) : null;
    return change && { rowId: "", change: { ...change, extendedProperties: { private: { ...seen } } } };
  }
  const window = { from: Date.parse(e.start?.dateTime ?? ""), to: Date.parse(e.end?.dateTime ?? "") };
  const parsed = parseIntent(words(e.summary), { now, markets, window, priceOptional: true });
  if ("ignore" in parsed) return null;
  const answer = (tag: string, line: string, rowId = "") => ({
    rowId,
    change: { ...annotated(e, tag, [line], hide), extendedProperties: { private: { caltabWords: hash, caltabSays: hide ? "" : line, caltabRow: rowId } } },
  });
  if ("stop" in parsed) {
    if (held) return answer("NEEDS FIX", `not changed: this event's order is ${states.get(held).status}; cancel it from its link first`, held);
    return eventStop(relay, e, parsed.stop, world.markets, ordersOn, wallet, hash, hide);
  }
  if (stop && (!stops || holding(stops.get(stop)))) return answer("NEEDS FIX", STOP_HERE, `stop-${stop}`);
  if (Number.isNaN(window.from) || Number.isNaN(window.to)) return answer("NEEDS FIX", "give the event a start and end time, not a whole day");
  const order = "fix" in parsed ? parsed : await understand(parsed as Parsed, world, position);
  if ("fix" in order) return answer("NEEDS FIX", order.fix);
  if (!wallet) return answer("NEEDS FIX", "set the wallet first");
  const id = intentId("calendar", e.id, order.from);
  if (held && held !== id) return answer("NEEDS FIX", `not changed: this event's order is ${states.get(held).status}; cancel it from its link first`, held);
  const placed = await place(relay, states, id, wallet, order, "calendar", ordersOn);
  return placed.rowId ? answer("PENDING", order.readback, placed.rowId) : answer("NEEDS FIX", placed.status);
}

const SPEC = ["market", "condition", "value", "wallet", "cooldownMinutes", "paused", "note"] as const;

/** The surface's watches kept on the relay (shared with the AI's), each checked with plain arithmetic. */
async function runWatches(surface: Surface, relay: Relay, cal: Calendar | null, state: any, accounts: { wallet: string; state: any }[], memory: Memory, now: number, problems: string[]) {
  const list = await relay("/v1/watches").catch((e: ApiError) => (e.status === 404 ? null : Promise.reject(e)));
  if (!list) return;
  const there = new Map<string, any>(list.watches.map((w: any) => [w.id, w]));
  const typed = await surface.watches();
  const mine = new Map<string, string>(); // relay id -> the surface's item
  const skipped = new Set<string>();
  for (const entry of typed) {
    const { id: item } = entry;
    const id = intentId("watch", surface.name, item);
    if ("skipped" in entry) {
      // still the owner's watch on the relay: not removed, and not changed to what someone else typed
      problems.push(entry.skipped);
      skipped.add(id);
      continue;
    }
    mine.set(id, item);
    const { id: _, ...spec } = entry;
    if (!CONDITIONS.includes(spec.condition)) {
      await surface.note(item, `condition must be one of ${CONDITIONS.join(", ")}`);
      continue;
    }
    const old = there.get(id);
    // every field, so that clearing a note or wallet reaches the relay too
    if (old && SPEC.every((k) => (old[k] ?? "") === (spec[k] ?? ""))) continue;
    try {
      there.set(id, await relay(`/v1/watches/${id}`, "PUT", { ...spec, ...(old?.action ? { action: old.action } : {}) }));
      memory.held = memory.held.filter((x) => x !== id);
    } catch (e) {
      await surface.note(item, (e as Error).message);
    }
  }
  for (const id of memory.watches) {
    if (mine.has(id) || skipped.has(id) || !there.has(id)) continue;
    await relay(`/v1/watches/${id}`, "DELETE");
    there.delete(id);
  }
  memory.watches = [...mine.keys(), ...memory.watches.filter((id) => skipped.has(id))];

  const positions = accounts.flatMap(({ wallet, state: s }) =>
    (s.account?.positions ?? []).map((p: any) => [wallet, p.subaccount, p.market, 0, 0, 0, 0, 0, 0, p.liquidationPrice > 0 && p.mark ? (p.liquidationPrice / p.mark - 1) * 100 : null]),
  );
  const held: string[] = [];
  for (const w of there.values()) {
    const value = w.paused ? null : await reading(w, state, positions, relay, now).catch(() => null);
    if (value === null) {
      if (memory.held.includes(w.id)) held.push(w.id);
      continue;
    }
    if (!holds(w, value)) continue;
    held.push(w.id);
    if (memory.held.includes(w.id)) continue;
    try {
      await relay(`/v1/watches/${w.id}/fired`, "POST", { at: now, value });
    } catch (e) {
      // inside its cooldown, or paused meanwhile
      if ((e as ApiError).status === 409) continue;
      throw e;
    }
    await cal?.alert?.(`${w.id}${Math.floor(now / 60_000)}`, now, "");
    const item = mine.get(w.id);
    if (item) await surface.note(item, `fired ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC at ${w.condition === "time" ? "its time" : value}`);
  }
  memory.held = held;
}
