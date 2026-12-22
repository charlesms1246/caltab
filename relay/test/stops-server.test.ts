import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { address, generateKeyPairSigner, getAddressEncoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, signBytes, type KeyPairSigner, type Transaction } from "@solana/kit";
import { bondingCurve, CURVE, GLOBAL } from "../src/pump.ts";
import { events } from "../src/db.ts";
import { relay } from "../src/server.ts";
import { stopSettings } from "../src/stop-store.ts";
import { idOf, stopAccounts, writeOrder, type StopOrder } from "../src/stops.ts";

const SOL = "So11111111111111111111111111111111111111112";
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100" } } } })) : real(url, init)) as typeof fetch;

const pump = JSON.parse(readFileSync(new URL("../venue/pump.devnet.json", import.meta.url), "utf8"));
const { mint, tokenProgram, creator } = pump.markets[0];
const file = { programId: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", er: "https://er.example", validator: "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57", delegationProgram: "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh" };
const owner = await generateKeyPairSigner();
const other = await generateKeyPairSigner();
const curveKey = await bondingCurve(mint);
const token = "t".repeat(32);
const worker = "w".repeat(32);
const id = "0123456789ab";
const HASH = "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4";
const SIG = "5".repeat(87);

type Account = { owner: string; data: Buffer };
const curve = (sol: bigint, complete = 0): Account => {
  const data = Buffer.alloc(151);
  data.writeBigUInt64LE(1_000_000_000_000_000n, 8);
  data.writeBigUInt64LE(sol, 16);
  data.writeBigUInt64LE(800_000_000_000_000n, 24); // coins still to be bought: the price can go up 25 times
  data[48] = complete;
  data.set(getAddressEncoder().encode(address(creator)), 49);
  return { owner: CURVE, data };
};
const tokens = (amount: bigint): Account => {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(amount, 64);
  return { owner: tokenProgram, data };
};

// one network: its accounts, what was sent to it, and whether it answers
function chain() {
  const accounts = new Map<string, Account>();
  const sent: string[] = [];
  const net = { accounts, sent, reads: 0, down: false, refuses: false as unknown, silent: false, gate: null as Promise<void> | null, landed: null as string | null, history: [] as [signature: string, log: string][] };
  const value = (a: string) => {
    const x = accounts.get(a);
    return x ? { owner: x.owner, data: [x.data.toString("base64"), "base64"] } : null;
  };
  const answer = (make: () => unknown) => ({ send: async () => {
    if (net.silent) return new Promise(() => {}); // takes the question and never answers
    await net.gate;
    if (net.down) throw new Error("no answer");
    return make();
  } });
  const rpc = {
    getAccountInfo: (a: string) => answer(() => (net.reads++, { value: value(a) })),
    getMultipleAccounts: (list: string[]) => answer(() => (net.reads++, { value: list.map(value) })),
    getLatestBlockhash: () => answer(() => ({ value: { blockhash: HASH, lastValidBlockHeight: 1n } })),
    getSignaturesForAddress: () => answer(() => net.history.map(([signature]) => ({ signature, err: null }))),
    simulateTransaction: () => answer(() => ({ value: { err: net.refuses || null } })),
    sendTransaction: (wire: string) => answer(() => (sent.push(wire), SIG)),
    getTransaction: (sig: string) => answer(() => net.history.some(([x]) => x === sig) ? { meta: { logMessages: [net.history.find(([x]) => x === sig)![1]] } } : net.landed && { transaction: [net.landed, "base64"], meta: { err: null } }),
  } as never;
  return { ...{ net }, rpc };
}

async function start(more: { feeKey?: KeyPairSigner; off?: boolean; db?: string; home?: string } = {}) {
  const base = chain();
  const er = chain();
  const at = await stopAccounts(file, owner.address, id, { mint, tokenProgram });
  const global = Buffer.alloc(1088);
  base.net.accounts.set(GLOBAL, { owner: CURVE, data: global }).set(curveKey, curve(4_000_000_000n)).set(at.ownerTokens, tokens(500_000_000_000n));
  er.net.accounts.set(curveKey, curve(4_000_000_000n));
  const server = relay(token, async () => ({ markets: [] }), { pump, rpc: base.rpc, spotOnly: true, workerToken: worker, publicUrl: "https://relay.example", linkSecret: "l".repeat(32), ...(more.db && { db: more.db }), home: more.home ?? "", ...(!more.off && { stops: file, stopsEr: er.rpc, stopFeeKey: more.feeKey ?? null }) }).listen(0);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, method = "GET", body?: unknown, who = owner.address as string) => {
    const res = await fetch(url + path, { method, headers: { authorization: `Bearer ${worker}`, "x-tenant": who }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const put = (body: object = {}, who = owner.address as string, name = id) => call(`/v1/stops/${name}`, "PUT", { wallet: who, coin: "PULSE", units: 100_000, stopPct: 5, ...body }, who);
  const order = (change: Partial<StopOrder> = {}) => writeOrder({
    owner: owner.address, id: idOf(id), mint, amount: 100_000_000_000n, stop: 3_800_000n, take: 0n, trailBps: 0, floorBps: 2000, confirm: 2, hits: 0, high: 4_000_000n, armedPrice: 4_000_000n, firedPrice: 0n, minOut: 0n,
    expiry: BigInt(Math.floor(Date.now() / 1000) + 3600), interval: 5, crank: mint, ticks: 7n, status: 0, reason: 0, proceeds: 0n, bump: 255, lastSlot: 0n, ...change,
  });
  // the order as the chain has it: on the rollup (Solana then shows it as the delegation program's), or back on Solana
  const onRollup = (change: Partial<StopOrder> = {}) => {
    base.net.accounts.set(at.order, { owner: file.delegationProgram, data: order() }).set(at.vaultTokens, tokens(100_000_000_000n));
    er.net.accounts.set(at.order, { owner: file.programId, data: order(change) });
  };
  const onBase = (change: Partial<StopOrder> = {}) => base.net.accounts.set(at.order, { owner: file.programId, data: order(change) });
  const page = async (body: object = {}) => {
    const made = await put(body);
    assert.equal(made.status, 200, made.text);
    const k = new URL(made.body.link).searchParams.get("k")!;
    const go = (part: string, posted?: object) => call(`/stop/${id}${part}?k=${k}`, posted ? "POST" : "GET", posted);
    return { k, go };
  };
  return { base: base.net, er: er.net, server, call, put, onRollup, onBase, page, at };
}
const signed = async (wire: string, who: KeyPairSigner) => {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire)) as Transaction;
  // a wallet puts its signature in the first place whoever it is
  const bytes = Buffer.from(wire, "base64");
  bytes.set(await signBytes(who.keyPair.privateKey, tx.messageBytes as never), 1);
  return bytes.toString("base64");
};
const later = async (work: () => Promise<void>, ms: number) => {
  const now = Date.now;
  Date.now = () => now() + ms;
  try {
    await work();
  } finally {
    Date.now = now;
  }
};

test("without its settings every stop answer is a plain no", async () => {
  const w = await start({ off: true });
  for (const r of [await w.put(), await w.call("/v1/stops"), await w.call(`/stop/${id}?k=x`)]) assert.deepEqual([r.status, r.body.error], [409, "stops are not turned on here"]);
  w.server.close();
});

test("a draft fixes its prices once, says them back, and is the same however often it is sent", async () => {
  const w = await start();
  const first = await w.put({ takePct: 20 });
  const { link, words, ...view } = first.body;
  assert.deepEqual(view, {
    id, coin: "PULSE", mint, wallet: owner.address, units: 100_000, status: "draft", reason: null, stop: 3.8e-9, take: 4.8e-9, trailPct: null, floorPct: 20, priceSol: 4e-9, priceUsd: 4e-9 * 100,
    armedPriceSol: null, highPriceSol: null, firedPriceSol: null, proceedsSol: null, ticks: 0, expiry: null, tx: { arm: null, fire: null, sell: null, refund: null }, surface: null,
  });
  assert.equal(words, "Sell 100,000 PULSE if its price falls 5% to 0.0000000038 SOL, or rises 20% to 0.0000000048 SOL; accept no less than 20% under that price.");
  assert.match(link, new RegExp(`^https://relay\\.example/stop/${id}\\?k=`));
  w.base.accounts.set(curveKey, curve(5_000_000_000n));
  assert.equal((await w.put({ takePct: 20 })).body.stop, 3.8e-9);
  assert.equal((await w.put({ coin: mint, units: undefined, all: true })).body.units, 500_000); // changed, so priced again
  assert.equal((await w.call("/v1/stops")).body.stops[0].units, 500_000);
  assert.deepEqual((await w.call(`/v1/stops/${id}`, "DELETE")).body, { deleted: true });
  assert.deepEqual((await w.call("/v1/stops")).body, { stops: [] });
  w.server.close();
});

test("a draft that makes no sense is refused in plain words", async () => {
  const w = await start();
  for (const [body, why] of [
    [{ stopPct: undefined }, /say when to sell/], [{ stopPct: -5 }, /fall in percent/], [{ stopPct: 100 }, /fall in percent/], [{ trailPct: 100 }, /trailing drop/], [{ floorPct: 51 }, /least you accept.*0 to 50/],
    [{ stopPct: undefined, stopUsd: 1 }, /below the price now/], [{ takeUsd: 1e-9 }, /above the price now/], [{ stopUsd: 1e-7 }, /not both/], [{ units: 600_000 }, /holds 500,000 PULSE/], [{ units: 0 }, /at least 0.000001/],
    [{ units: "5" }, /at least 0.000001/], [{ all: true }, /how many coins, or all/], [{ units: 0.000001 }, /too small to sell/], [{ coin: "DOGE" }, /don't list/], [{ coin: "OQA" }, /launch curve/], [{ coin: "FROGCAT" }, /newer kind of token/], [{ network: "mainnet" }, /devnet only/],
    [{ hours: 0 }, /hours/], [{ hours: 1000 }, /hours/], [{ surface: "moon" }, /surface is one of/], [{ x: 1 }, /unknown field x/],
  ] as const) {
    const r = await w.put(body as object);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.error, why);
  }
  w.base.accounts.set(curveKey, curve(4_000_000_000n, 1));
  assert.match((await w.put()).body.error, /launch curve/);
  assert.deepEqual((await w.call("/v1/stops")).body, { stops: [] });
  w.server.close();
});

test("a stop belongs to its own wallet: others can neither see, change nor open it", async () => {
  const w = await start();
  assert.equal((await w.call(`/v1/stops/${id}`, "PUT", { wallet: owner.address, coin: "PULSE", units: 1, stopPct: 5 }, other.address)).status, 400);
  const { k } = await w.page();
  assert.deepEqual((await w.call("/v1/stops", "GET", undefined, other.address)).body, { stops: [] });
  assert.equal((await w.call(`/v1/stops/${id}`, "DELETE", undefined, other.address)).status, 404);
  for (const bad of ["", "x", k.slice(0, -1), `${k}a`]) for (const part of ["", "/state"]) assert.equal((await w.call(`/stop/${id}${part}?k=${bad}`)).status, 404);
  assert.equal((await w.call(`/stop/${id}/tx?k=x`, "POST", { action: "arm" })).status, 404);
  // a key opens its own stop only, and never a row
  assert.equal((await w.call(`/stop/0123456789ac?k=${k}`)).status, 404);
  assert.equal((await w.call(`/r/${id}?k=${k}`)).status, 404);
  w.server.close();
});

test("the page warns that the coins leave the wallet, names the least SOL, and loads only its own script", async () => {
  const w = await start();
  const { go } = await w.page();
  const { text, headers } = await go("");
  assert.match(text, /The coins leave your wallet\.<\/strong> While this is armed they sit in an account held by our devnet program, which has not been audited/);
  // 100,000 x 3.8e-9 x 0.8
  assert.match(text, /at least 0\.000304 SOL \(about \$0\.03\) for all of them/);
  assert.match(text, /two transactions[\s\S]*One large trade[\s\S]*stay unsold/);
  assert.doesNotMatch(text, /guaranteed|zero cost|free of charge/i);
  assert.match(headers.get("content-security-policy")!, /script-src 'self'.*frame-ancestors 'none'/);
  assert.match(text, /If this line stays, reload the page/); // the script replaces it; without the script there is no button
  const script = await w.call("/stop.js");
  assert.equal(script.status, 200);
  assert.doesNotMatch(script.text, /\bBuffer\b/);
  w.server.close();
});

test("arming: the owner's signature on our own transaction is sent, a stranger's or a changed one is not", async () => {
  const w = await start();
  const { go } = await w.page();
  const { body } = await go("/tx", { action: "arm" });
  assert.equal(body.send, "base");
  const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(body.transaction)).messageBytes) as any;
  assert.deepEqual([message.staticAccounts[0], message.header.numSignerAccounts, message.instructions.length], [owner.address, 1, 3]);
  const wrong = [await signed(body.transaction, other), body.transaction];
  const changed = Buffer.from(await signed(body.transaction, owner), "base64");
  changed[changed.length - 3] ^= 1;
  for (const transaction of [...wrong, changed.toString("base64"), "AA=="]) assert.equal((await go("/send", { action: "arm", transaction })).status, 400);
  assert.equal((await go("/send", { action: "cancel", transaction: await signed(body.transaction, owner) })).status, 409);
  assert.deepEqual(w.base.sent, []);
  const good = await signed(body.transaction, owner);
  assert.deepEqual((await go("/send", { action: "arm", transaction: good })).body, { signature: SIG, confirmed: false });
  assert.deepEqual(w.base.sent, [good]);
  // offered to a wallet, so it may be armed any moment
  assert.match((await w.call(`/v1/stops/${id}`, "DELETE")).body.error, /just offered/);
  // a wallet that sent it itself reports the signature: believed only for this transaction
  w.base.landed = good;
  assert.deepEqual((await go("/send", { action: "arm", signature: SIG })).body, { signature: SIG, confirmed: true });
  w.base.landed = changed.toString("base64");
  assert.equal((await go("/send", { action: "arm", signature: SIG })).status, 400);
  // past its trigger already: nothing to sign
  w.base.accounts.set(curveKey, curve(3_000_000_000n));
  assert.match((await go("/tx", { action: "arm" })).body.error, /already passed/);
  w.server.close();
});

test("the watcher follows an order from armed to sold, and never backwards", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup({ reason: 1, hits: 1, ticks: 41n });
  await later(() => w.server.stops!.watch(), 3_000);
  const armed = (await w.call("/v1/stops")).body.stops[0];
  assert.deepEqual([armed.status, armed.reason, armed.ticks, armed.highPriceSol], ["armed", null, 41, 4e-9]);
  assert.match((await w.put({ stopPct: 9 })).body.error, /is armed/);
  assert.match((await w.call(`/v1/stops/${id}`, "DELETE")).body.error, /is armed/);
  // cancelling goes to the rollup, through the relay
  const cancel = await go("/tx", { action: "cancel" });
  assert.equal(cancel.body.send, "rollup");
  assert.equal((await go("/send", { action: "cancel", transaction: await signed(cancel.body.transaction, other) })).status, 400);
  assert.equal((await go("/send", { action: "cancel", transaction: await signed(cancel.body.transaction, owner) })).status, 200);
  assert.deepEqual([w.er.sent.length, w.base.sent.length], [1, 0]);

  w.onRollup({ status: 1, reason: 1, firedPrice: 3_790_000n, minOut: 303_200n });
  await later(() => w.server.stops!.watch(), 6_000);
  assert.deepEqual([(await go("/state")).body.status, (await go("/state")).body.firedPriceSol], ["fired", 3.79e-9]);
  // newest first; on the rollup its own bookkeeping comes after the check that fired
  w.base.history = [["sold1", "Program log: Instruction: Sell"], ["armed1", "Program log: Instruction: Arm"]];
  w.er.history = [["patch1", "MagicRoot: patch"], ["fired1", "Program log: Instruction: Tick"], ["tick1", "Program log: Instruction: Tick"]];
  w.onBase({ status: 2, reason: 1, firedPrice: 3_790_000n, minOut: 303_200n, proceeds: 370_000n });
  await later(() => w.server.stops!.watch(), 12_000);
  w.onBase({ status: 1, reason: 1 });
  await later(() => w.server.stops!.watch(), 20_000);
  const { body } = await go("/state");
  assert.deepEqual([body.status, body.reason, body.proceedsSol, body.actions], ["sold", "stop", 0.00037, []]);
  assert.deepEqual(Object.values(body.tx).map((x) => (x as string | null)?.split(/[/?]/)[4] ?? null), ["armed1", "fired1", "sold1", null]);
  assert.match(body.tx.fire, /customUrl=https%3A%2F%2Fer\.example$/);
  assert.deepEqual((events(w.server.rows.db, owner.address) as { kind: string }[]).map((e) => e.kind), ["stop-sold", "stop-fired", "stop-armed", "stop-saved"]);
  w.server.close();
});

test("an account that is not this owner's order changes nothing", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  for (const change of [{ owner: other.address as string }, { id: 5n }, { mint: SOL }]) {
    w.onRollup(change);
    await later(() => w.server.stops!.watch(), 3_000);
    assert.equal((await w.call("/v1/stops")).body.stops[0].status, "draft");
  }
  w.server.close();
});

test("many viewers cost one read a second", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  await go("/state");
  await new Promise((r) => setTimeout(r, 1_100));
  await go("/state");
  const before = w.er.reads;
  await Promise.all(Array.from({ length: 30 }, () => go("/state")));
  assert.ok(w.er.reads - before <= 4, `${w.er.reads - before} reads`);
  w.server.close();
});

test("when the rollup goes quiet the owner is offered the coins from Solana, and a gone vault reads as refunded", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  await later(() => w.server.stops!.watch(), 3_000);
  assert.deepEqual((await go("/state")).body.actions, ["cancel"]);
  w.er.down = true;
  await later(() => w.server.stops!.watch(), 6_000);
  await later(async () => {
    const { body } = await go("/state");
    assert.deepEqual(body.actions, ["cancel", "refund"]);
    assert.match(body.say, /not being checked/);
    const tx = await go("/tx", { action: "refund" });
    assert.equal(tx.body.send, "base");
    assert.equal((await go("/send", { action: "refund", transaction: await signed(tx.body.transaction, owner) })).status, 200);
  }, 25_000);
  // the vault is empty and closed; what the rollup commits later does not matter
  w.er.down = false;
  w.onBase({ status: 1, reason: 1 });
  w.base.accounts.delete(w.at.vaultTokens);
  await later(() => w.server.stops!.watch(), 60_000);
  assert.equal((await go("/state")).body.status, "refunded");
  w.server.close();
});

test("the fee key pushes an unsold sale after 8 seconds, as payer only; without one the owner can", async () => {
  const feeKey = await generateKeyPairSigner();
  const w = await start({ feeKey });
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  w.onBase({ status: 1, reason: 1, firedPrice: 3_790_000n, minOut: 303_200n });
  await later(() => w.server.stops!.watch(), 3_000);
  assert.deepEqual(w.base.sent, []); // the program's own sale goes first
  await later(() => w.server.stops!.watch(), 12_000);
  assert.equal(w.base.sent.length, 1);
  const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(w.base.sent[0])).messageBytes) as any;
  assert.deepEqual([message.staticAccounts[0], message.header.numSignerAccounts], [feeKey.address, 1]);
  await later(() => w.server.stops!.watch(), 15_000);
  assert.equal(w.base.sent.length, 1); // not again so soon
  w.base.refuses = { InstructionError: [1, { Custom: 6012 }] };
  await later(async () => {
    await w.server.stops!.watch();
    const { body } = await go("/state");
    assert.deepEqual(body.actions, ["sell", "floor", "refund"]);
    assert.match(body.say, /is paying less than the least you accept/);
    assert.equal((await go("/tx", { action: "floor", floorPct: 60 })).status, 400);
    assert.equal((await go("/tx", { action: "floor", floorPct: 40 })).body.send, "base");
    assert.equal((await go("/tx", { action: "sell" })).status, 200);
  }, 60_000);
  assert.equal(w.base.sent.length, 1);
  w.server.close();
});

test("the fee key starts a price check that never began, and sends cancelled coins home", async () => {
  const feeKey = await generateKeyPairSigner();
  const w = await start({ feeKey });
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup({ crank: "11111111111111111111111111111111" });
  await later(() => w.server.stops!.watch(), 3_000);
  await later(() => w.server.stops!.watch(), 13_000);
  assert.deepEqual([w.er.sent.length, w.base.sent.length], [1, 0]);
  w.onRollup({ ticks: 9n });
  w.onBase({ status: 3 });
  await later(() => w.server.stops!.watch(), 50_000);
  await later(() => w.server.stops!.watch(), 60_000);
  assert.deepEqual([w.er.sent.length, w.base.sent.length], [1, 1]);
  const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(w.base.sent[0])).messageBytes) as any;
  assert.deepEqual([message.staticAccounts[0], message.header.numSignerAccounts], [feeKey.address, 1]);
  w.server.close();
});

test("a chain that does not answer breaks neither the watcher nor the page", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  await later(() => w.server.stops!.watch(), 3_000);
  w.base.down = w.er.down = true;
  await later(async () => {
    await w.server.stops!.watch();
    assert.deepEqual([(await go("/state")).status, (await go("")).status, (await w.call("/v1/stops")).status], [200, 200, 200]);
  }, 40_000);
  w.server.close();
});

const GONE = 200_000; // past the time an offered arm can still land

test("an edit that was being saved while the old terms went to a wallet does not replace them", async () => {
  const w = await start();
  const { go } = await w.page();
  let open = () => {};
  w.base.gate = new Promise((r) => (open = r));
  const edit = w.put({ stopPct: 10 }); // waits on its reads
  await new Promise((r) => setTimeout(r, 100));
  w.base.gate = null; // the page's own reads go through
  assert.equal((await go("/tx", { action: "arm" })).status, 200);
  open();
  const refused = await edit;
  assert.deepEqual([refused.status, refused.body.error], [409, "this stop changed while it was being saved; try again"]);
  w.onRollup();
  await later(() => w.server.stops!.watch(), 3_000);
  const { body } = await go("/state");
  assert.deepEqual([body.status, body.stop], ["armed", 3.8e-9]);
  w.server.close();
});

test("an open page finds an order the relay never knew was offered", async () => {
  const w = await start();
  const { go } = await w.page();
  w.onRollup();
  assert.equal((await go("/state")).body.status, "armed");
  w.server.close();
});

test("a draft that was offered is never dropped on a failed check", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup(); // it landed, and then the network stopped answering
  const tried = async () => {
    assert.equal((await w.call(`/v1/stops/${id}`, "DELETE")).status, 503);
    assert.equal((await w.put({ stopPct: 10 })).status, 503);
    const { removed, kept } = await w.server.stops!.clear(owner.address);
    assert.deepEqual([removed, kept.map((k) => k.id)], [0, [id]]);
  };
  w.base.down = w.er.down = true;
  await later(tried, GONE);
  w.base.down = false; // Solana says the rollup has it, and the rollup is silent: still not a draft we may drop
  await later(tried, GONE);
  w.er.down = false;
  await later(async () => {
    assert.match((await w.call(`/v1/stops/${id}`, "DELETE")).body.error, /armed: cancel it/);
    assert.match((await w.server.stops!.clear(owner.address)).kept[0].why, /may hold your coins/);
  }, GONE);
  w.server.close();
});

test("an offered draft that never landed can go once the network says so", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  await later(async () => assert.deepEqual(await w.server.stops!.clear(owner.address), { removed: 1, kept: [] }), GONE);
  w.server.close();
});

test("the fee key never pays to open a token account: that is left to the owner's button", async () => {
  const w = await start({ feeKey: await generateKeyPairSigner() });
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  w.onBase({ status: 3 });
  const mine = w.base.accounts.get(w.at.ownerTokens)!;
  w.base.accounts.delete(w.at.ownerTokens);
  await later(() => w.server.stops!.watch(), 3_000);
  await later(async () => {
    await w.server.stops!.watch();
    const { body } = await go("/state");
    assert.match(body.say, /account for this coin is closed/);
    assert.deepEqual(body.actions, ["refund"]);
    assert.equal((await go("/tx", { action: "refund" })).status, 200);
  }, 13_000);
  assert.deepEqual(w.base.sent, []);
  w.base.accounts.set(w.at.ownerTokens, mine);
  await later(() => w.server.stops!.watch(), 60_000);
  assert.equal(w.base.sent.length, 1);
  const m = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(w.base.sent[0])).messageBytes) as any;
  assert.deepEqual(m.instructions.map((i: any) => m.staticAccounts[i.programAddressIndex]), [file.programId]);
  w.server.close();
});

test("a network that takes a call and never answers holds up neither the watcher nor the page", async () => {
  const w = await start({ feeKey: await generateKeyPairSigner() });
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  w.onBase({ status: 1, reason: 1 });
  await later(() => w.server.stops!.watch(), 3_000);
  w.base.silent = w.er.silent = true;
  const from = performance.now();
  await later(async () => {
    const [, state] = await Promise.all([w.server.stops!.watch(), go("/state")]);
    assert.equal(state.status, 200);
  }, 15_000);
  assert.ok(performance.now() - from < 25_000);
  w.server.close();
});

test("a missing or bad setting is one line in the log and leaves its part off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stops-"));
  const at = (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name));
  const good = at("good.json", JSON.stringify(file));
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const secret = Buffer.from((await crypto.subtle.exportKey("jwk", pair.privateKey)).d!, "base64url");
  const key = JSON.stringify([...secret, ...new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))]);
  const run = async (env: Record<string, string>) => {
    const lines: string[] = [];
    const { stops, stopFeeKey } = await stopSettings(env, (l) => lines.push(l));
    for (const l of lines) assert.ok(!l.includes("\n") && !l.includes("12345"), l);
    return [Boolean(stops), Boolean(stopFeeKey), lines.length];
  };
  assert.deepEqual(await run({}), [false, false, 0]);
  assert.deepEqual(await run({ STOPS_FILE: "" }), [false, false, 0]);
  for (const bad of [join(dir, "none.json"), at("a.json", "12345 oops"), at("b.json", "{}"), at("c.json", JSON.stringify({ ...file, er: "x" }))]) assert.deepEqual(await run({ STOPS_FILE: bad }), [false, false, 1]);
  assert.deepEqual(await run({ STOPS_FILE: good, STOP_FEE_KEY: key }), [true, true, 0]);
  assert.deepEqual(await run({ STOPS_FILE: good, STOP_FEE_KEY_FILE: at("key.json", key) }), [true, true, 0]);
  for (const bad of ["12345 oops", "[12345]", "[1,2,3]", "{}"]) assert.deepEqual(await run({ STOPS_FILE: good, STOP_FEE_KEY: bad }), [true, false, 1]);
  assert.deepEqual(await run({ STOPS_FILE: good, STOP_FEE_KEY_FILE: dir }), [true, false, 1]);
  rmSync(dir, { recursive: true });
});

test("a stop that could be armed but never sold is refused, with what would work", async () => {
  const w = await start();
  const fees = w.base.accounts.get(GLOBAL)!.data;
  fees.writeBigUInt64LE(95n, 105);
  fees.writeBigUInt64LE(5n, 154);
  // almost sold out: buying the last coins lifts the price by 0.41%
  const nearly = curve(1_147_691_571n);
  nearly.data.writeBigUInt64LE(280_477_317_853_082n, 8);
  nearly.data.writeBigUInt64LE(577_317_853_082n, 24);
  w.base.accounts.set(curveKey, nearly).set(w.at.ownerTokens, tokens(200_000_000_000_000n));
  const no = async (body: object, why: RegExp) => {
    const r = await w.put(body);
    assert.equal(r.status, 400, r.text);
    assert.match(r.body.error, why);
  };
  await no({ takePct: 20 }, /leaves its launch curve before.*A rise of 0\.41% or less would work/);
  assert.equal((await w.put({ takePct: 0.41 })).status, 200);
  await no({ units: 84_000_000 }, /would not go through\. To make it work, accept 24% less, or sell [\d,]+ PULSE or fewer/);
  assert.equal((await w.put({ units: 84_000_000, floorPct: 24 })).status, 200);
  const most = Number((await w.put({ units: 84_000_000 })).body.error.match(/sell ([\d,]+)/)[1].replaceAll(",", ""));
  assert.equal((await w.put({ units: most })).status, 200);
  await no({ units: Math.round(most * 1.01) }, /or fewer/);
  await no({ floorPct: 0 }, /accept 2% less/); // the fee alone is 1%
  // and once more before arming, since the curve moves
  const { go } = await w.page({ takePct: 0.41 });
  nearly.data.writeBigUInt64LE(100_000_000_000n, 24);
  assert.match((await go("/tx", { action: "arm" })).body.error, /leaves its launch curve before/);
  // coins whose sale needs what the program does not pass
  for (const byte of [81, 82, 83, 114]) {
    nearly.data[byte] = 1;
    await no({ stopPct: 6 }, /special kind of launch curve/);
    nearly.data[byte] = 0;
  }
  w.server.close();
});

test("a home wallet's stops stay its own after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stops-"));
  const more = { db: join(dir, "rows.db"), home: owner.address };
  const first = await start(more);
  const { go } = await first.page();
  await go("/tx", { action: "arm" });
  first.server.close();
  const w = await start(more);
  assert.deepEqual((await w.call("/v1/stops")).body.stops.map((s: any) => [s.id, s.status]), [[id, "draft"]]);
  w.onRollup();
  await later(() => w.server.stops!.watch(), 3_000);
  assert.equal((await w.call("/v1/stops")).body.stops[0].status, "armed");
  assert.deepEqual((await w.server.stops!.clear(owner.address)).kept.map((k) => k.id), [id]);
  w.server.close();
  rmSync(dir, { recursive: true });
});

test("a stop stored for the home wallet before it had a name is followed after the move", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stops-"));
  const db = join(dir, "rows.db");
  const first = await start({ db });
  const made = await first.server.stops!.put("", id, { wallet: owner.address, coin: "PULSE", units: 100_000, stopPct: 5 }, null);
  const k = new URL(made.link).searchParams.get("k")!;
  first.server.close();
  const w = await start({ db, home: owner.address });
  w.onRollup();
  const page = await w.call(`/stop/${id}/state?k=${k}`);
  assert.deepEqual([page.status, page.body.status], [200, "armed"]); // its old link still opens it
  assert.equal((await w.call("/v1/stops")).body.stops[0].status, "armed");
  w.server.close();
  rmSync(dir, { recursive: true });
});

test("a landed transaction counts when a wallet put its own checks around our part", async () => {
  const w = await start();
  const { go } = await w.page();
  const { body } = await go("/tx", { action: "arm" });
  const wire = Buffer.from(body.transaction, "base64");
  const m = getCompiledTransactionMessageDecoder().decode(wire.subarray(65)) as any;
  const extra = (change: (i: any[]) => any[]) => Buffer.concat([wire.subarray(0, 65), Buffer.from(getCompiledTransactionMessageEncoder().encode({ ...m, instructions: change(m.instructions) }))]).toString("base64");
  w.base.landed = extra((i) => [...i, { programAddressIndex: i[0].programAddressIndex, accountIndices: [0], data: new Uint8Array([9]) }]);
  assert.deepEqual((await go("/send", { action: "arm", signature: SIG })).body, { signature: SIG, confirmed: true });
  assert.equal((await go("/send", { action: "arm", transaction: await signed(w.base.landed!, owner) })).status, 400); // never sent by us
  w.base.landed = extra((i) => i.slice(0, 1)); // nothing of ours in it
  assert.equal((await go("/send", { action: "arm", signature: SIG })).status, 400);
  w.server.close();
});

test("a sale refused in its test run is blamed on the price only when the price was the reason", async () => {
  const w = await start();
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  w.onBase({ status: 1, reason: 1 });
  await later(() => w.server.stops!.watch(), 3_000);
  await later(async () => {
    const { body } = await go("/tx", { action: "sell" });
    const transaction = await signed(body.transaction, owner);
    for (const [err, why] of [["AccountNotFound", /test run/], [{ InstructionError: [1, { Custom: 6002 }] }, /test run/], [{ InstructionError: [1n, { Custom: 6012n }] }, /pay less than the least/]] as const) {
      w.base.refuses = err;
      assert.match((await go("/send", { action: "sell", transaction })).body.error, why);
    }
  }, 13_000);
  w.server.close();
});

test("ten minutes after its end a fired order is no longer sold: the coins go home", async () => {
  const w = await start({ feeKey: await generateKeyPairSigner() });
  const { go } = await w.page();
  await go("/tx", { action: "arm" });
  w.onRollup();
  w.onBase({ status: 1, reason: 1, expiry: BigInt(Math.floor(Date.now() / 1000) - 590) });
  await later(() => w.server.stops!.watch(), 3_000);
  await later(async () => assert.deepEqual((await go("/state")).body.actions, []), 4_000);
  await later(async () => {
    await w.server.stops!.watch();
    const { body } = await go("/state");
    assert.deepEqual(body.actions, ["refund"]);
    assert.match(body.say, /not sold before the time ran out/);
  }, 20_000);
  const m = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(w.base.sent[0])).messageBytes) as any;
  assert.deepEqual([w.base.sent.length, m.instructions.length], [1, 1]); // a sale has a compute limit in front
  w.server.close();
});
