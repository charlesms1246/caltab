// Runs the stops program on devnet with the throwaway tester key: each scenario arms real orders for one coin, and
// checks both what must happen and what must be refused. The price drop in `stop` and `floor` is our own sale.
//   node --env-file=.env scripts/stops-devnet.ts <stop|floor|cancel|escape|bracket|trail|expiry|late> [coin, default PULSE]
//   node --env-file=.env scripts/stops-devnet.ts push <coin> [percent, default 8]   sells enough of our own coins to drop the price that far
//   node --env-file=.env scripts/stops-devnet.ts buy <coin> <coins>
//   node --env-file=.env scripts/stops-devnet.ts show <coin> <order address>
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createNoopSigner, createSolanaRpc, createTransactionMessage, generateKeyPairSigner, getAddressDecoder,
  getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress, getSignatureFromTransaction, lamports, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners, type Address, type Instruction, type KeyPairSigner,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { bondingCurve, createTokenAccountIdempotent, CURVE, curveInstruction, GLOBAL, tokenAccount } from "../src/pump.ts";
import { patientRpc } from "../src/rpc.ts";
import { devnetOnly } from "./devnet-only.ts";

const json = (file: string) => JSON.parse(readFileSync(new URL(`../venue/${file}`, import.meta.url), "utf8"));
const venue = json("stops.devnet.json");
const pump = json("pump.devnet.json");
const [scenario, symbol = "PULSE", arg] = process.argv.slice(2);
const coin = pump.markets.find((m: any) => m.symbol === symbol);
if (!coin) throw new Error(`no ${symbol} in the venue file`);
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const er = createSolanaRpc(venue.er);
// the rollup has no genesis hash of its own to check, so its identity stands in for it
const identity = await fetch(venue.er, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' }).then((r) => r.json());
if ((identity as any).result?.identity !== venue.validator) throw new Error("the rollup is not the devnet one in the venue file");

const key = async (name: string) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.cache/caltab-keys/${name}.json`, "utf8"))));
const owner = await key("tester");
const stranger = await key("deployer");

const PROGRAM = address(venue.programId);
const DLP = address(venue.delegationProgram);
const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM = address("11111111111111111111111111111111");
const MAGIC = address("Magic11111111111111111111111111111111111111");
const MAGIC_CONTEXT = address("MagicContext1111111111111111111111111111111");
const MAGIC_VAULT = address("MagicVau1t999999999999999999999999999999999");
const HYDRA = address("eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf");
const SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
const PUMP_EVENTS = address("Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1");
const PUMP_FEES = address("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const PUMP_FEE_CONFIG = address("8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt");
const mint = address(coin.mint);

const enc = (a: string) => getAddressEncoder().encode(address(a));
const pda = async (program: Address, ...seeds: (string | Uint8Array)[]) => (await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s)) as any }))[0];
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const w = (a: string) => ({ address: address(a), role: AccountRole.WRITABLE });
const r = (a: string) => ({ address: address(a), role: AccountRole.READONLY });
const signs = (s: KeyPairSigner, writable = false) => ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s });
const call = (name: string, accounts: any[], ...data: Uint8Array[]): Instruction => ({ programAddress: PROGRAM, accounts, data: Buffer.concat([createHash("sha256").update(`global:${name}`).digest().subarray(0, 8), ...data]) });

const curve = await bondingCurve(mint);
const curveAta = await tokenAccount(curve, mint, TOKEN);
const ownerAta = await tokenAccount(owner.address, mint, TOKEN);

type Keys = { id: bigint; order: Address; vault: Address; vaultAta: Address; crank: Address };
const keysOf = async (order: Address, id: bigint): Promise<Keys> => {
  const vault = await pda(PROGRAM, "vault", enc(order) as Uint8Array);
  return { id, order, vault, vaultAta: await tokenAccount(vault, mint, TOKEN), crank: await pda(HYDRA, "crank", enc(order) as Uint8Array, new Uint8Array(32).fill(1)) };
};
const newKeys = async (id: bigint) => keysOf(await pda(PROGRAM, "stop", enc(owner.address) as Uint8Array, u64(id)), id);

type Args = { amount: bigint; stop?: bigint; take?: bigint; trail?: number; floor?: number; confirm?: number; seconds?: number; interval?: number };
const armIx = (k: Keys, a: Args) =>
  call("arm", [signs(owner, true), w(k.order), r(mint), r(k.vault), w(k.vaultAta), w(ownerAta), r(curve), r(TOKEN), r(ATA), r(SYSTEM)],
    u64(k.id), u64(a.amount), u64(a.stop ?? 0n), u64(a.take ?? 0n), u16(a.trail ?? 0), u16(a.floor ?? 2000), Uint8Array.of(a.confirm ?? 2), u64(BigInt(Math.floor(Date.now() / 1000) + (a.seconds ?? 3600))), u16(a.interval ?? 40));
const delegateIx = async (k: Keys) =>
  call("delegate", [signs(owner, true), w(await pda(PROGRAM, "buffer", enc(k.order) as Uint8Array)), w(await pda(DLP, "delegation", enc(k.order) as Uint8Array)), w(await pda(DLP, "delegation-metadata", enc(k.order) as Uint8Array)), w(k.order), r(PROGRAM), r(DLP), r(SYSTEM)]);
const startIx = (k: Keys) => call("start", [w(k.order), w(k.crank), w(MAGIC_VAULT), r(MAGIC), r(HYDRA)]);
const tickIx = (k: Keys) => call("tick", [w(k.order), r(curve), r(SYSVAR), r(MAGIC), w(MAGIC_CONTEXT), w(venue.magicFeeVault)]);
const cancelIx = (k: Keys, by = owner) => call("cancel", [signs(by), w(k.order), w(k.crank), w(MAGIC_VAULT), r(HYDRA), r(MAGIC), w(MAGIC_CONTEXT), w(venue.magicFeeVault)]);
const sellIx = async (k: Keys, swap: { owner?: Address; vaultAta?: Address; curve?: Address } = {}) =>
  call("sell", [w(k.order), w(swap.owner ?? owner.address), w(k.vault), r(GLOBAL), w(pump.feeRecipient), r(mint), w(swap.curve ?? curve), w(curveAta), w(swap.vaultAta ?? k.vaultAta), r(SYSTEM),
    w(await pda(CURVE, "creator-vault", enc((await market()).creator) as Uint8Array)), r(TOKEN), r(PUMP_EVENTS), r(CURVE), r(PUMP_FEE_CONFIG), r(PUMP_FEES), w(await pda(CURVE, "bonding-curve-v2", enc(mint) as Uint8Array)), w(pump.buyback)]);
const refundIx = (k: Keys, ownerSigns: boolean, to = ownerAta) => call("refund", [w(k.order), ownerSigns ? signs(owner, true) : w(owner.address), r(k.vault), w(k.vaultAta), w(to), r(curve), r(TOKEN)]);
const floorIx = (k: Keys, bps: number, by = owner) => call("set_floor", [signs(by), w(k.order)], u16(bps));

const NAMES = ["ARMED", "FIRED", "SOLD", "CANCELLED", "EXPIRED", "REFUNDED"];
const REASONS = ["none", "stop", "take", "trail"];
function decode(data: Buffer) {
  let at = 8;
  const n8 = () => data.readBigUInt64LE((at += 8) - 8), n2 = () => data.readUInt16LE((at += 2) - 2), n1 = () => data[at++]!, key = () => getAddressDecoder().decode(data.subarray((at += 32) - 32, at));
  return { owner: key(), id: n8(), mint: key(), amount: n8(), stop: n8(), take: n8(), trail: n2(), floor: n2(), confirm: n1(), hits: n1(), high: n8(), armedPrice: n8(), firedPrice: n8(), minOut: n8(), expiry: n8(), interval: n2(), crank: key(), ticks: n8(), status: NAMES[n1()]!, reason: REASONS[n1()]!, proceeds: n8(), bump: n1(), lastSlot: n8() };
}
const account = async (from: any, a: string) => {
  const v = (await from.getAccountInfo(address(a), { encoding: "base64", commitment: "confirmed" }).send()).value;
  return v ? { owner: v.owner as string, lamports: v.lamports as bigint, data: Buffer.from(v.data[0], "base64") } : null;
};
const read = async (from: any, a: string) => {
  const v = await account(from, a).catch(() => null);
  return v && v.data.length >= 8 ? { ...decode(v.data), held: v.owner === DLP ? "rollup" : v.owner === PROGRAM ? "program" : v.owner } : null;
};
const market = async (from: any = rpc) => {
  const { data } = (await account(from, curve))!;
  return { price: (data.readBigUInt64LE(16) * 10n ** 12n) / data.readBigUInt64LE(8), creator: getAddressDecoder().decode(data.subarray(49, 81)) };
};
const coins = async (a: string) => ((v) => (v ? v.data.readBigUInt64LE(64) : null))(await account(rpc, a));
const balance = async (a: string) => (await rpc.getBalance(address(a), { commitment: "confirmed" }).send()).value;

const units = (n: number): Instruction => ({ programAddress: address("ComputeBudget111111111111111111111111111111"), data: Buffer.concat([Uint8Array.of(2), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; })()]) });
async function build(from: any, payer: KeyPairSigner, ixs: Instruction[]) {
  const { value } = await from.getLatestBlockhash({ commitment: "confirmed" }).send();
  const tx = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(payer, m), (m) => setTransactionMessageLifetimeUsingBlockhash(value, m), (m) => appendTransactionMessageInstructions(ixs, m)));
  return { wire: getBase64EncodedWireTransaction(tx as any), signature: getSignatureFromTransaction(tx as any) };
}
async function send(label: string, from: any, payer: KeyPairSigner, ixs: Instruction[]) {
  const t = Date.now();
  const { wire, signature } = await build(from, payer, from === rpc ? [units(400_000), ...ixs] : ixs);
  const sim = (await from.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed" }).send()).value;
  if (sim.err) throw new Error(`${label} fails: ${text(sim.err)}\n${(sim.logs ?? []).slice(-12).join("\n")}`);
  await from.sendTransaction(wire, { encoding: "base64", skipPreflight: true }).send();
  for (let i = 0; i < 240; i++) {
    const [s] = (await from.getSignatureStatuses([signature]).send()).value;
    if (s?.err) throw new Error(`${label} failed on chain: ${signature} ${text(s.err)}`);
    if (s && s.confirmationStatus !== "processed") {
      console.log(`  ${label}: ${signature} (${from === rpc ? "Solana" : "rollup"}, ${Date.now() - t} ms, ${sim.unitsConsumed ?? "?"} units)`);
      return signature;
    }
    await sleep(from === rpc ? 250 : 50);
  }
  throw new Error(`${label} not confirmed: ${signature}`);
}
const text = (e: unknown) => JSON.stringify(e, (_, v) => (typeof v === "bigint" ? v.toString() : v));
// The program must refuse this, and for the reason we expect: a refusal for another reason proves nothing.
async function refused(label: string, from: any, payer: KeyPairSigner, ixs: Instruction[], why: RegExp) {
  const { wire } = await build(from, payer, from === rpc ? [units(400_000), ...ixs] : ixs);
  const sim = (await from.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed" }).send()).value;
  const all = `${text(sim.err)} ${(sim.logs ?? []).join(" ")}`;
  const ok = sim.err && why.test(all);
  console.log(`  ${ok ? "refused" : "NOT REFUSED AS EXPECTED"}: ${label} | ${(sim.logs ?? []).find((l: string) => /Error (Code|Message)|AnchorError/.test(l))?.replace(/^Program log: /, "") ?? text(sim.err)}`);
  if (!ok) { console.log((sim.logs ?? []).join("\n")); process.exitCode = 1; }
}
const trade = async (side: "buy" | "sell", tokens: number, label: string) => {
  const now = Number((await market()).price) * 1e-15;
  const row: any = { id: "x", market: symbol, side, units: String(tokens), limitSol: (side === "buy" ? now * 2 : now / 2).toFixed(18), wallet: owner.address };
  return send(label, rpc, owner, [await createTokenAccountIdempotent(owner.address, mint, TOKEN), { ...(await curveInstruction(row, pump)), accounts: (await curveInstruction(row, pump)).accounts!.map((a) => (a.address === owner.address ? signs(owner, true) : a)) } as Instruction]);
};

async function arm(a: Args, delegate = true) {
  const k = await newKeys(BigInt(Date.now()));
  console.log(`order ${k.order}, id ${k.id.toString(16).padStart(12, "0")}, crank ${k.crank}`);
  const t = Date.now();
  await send(delegate ? "arm + delegate" : "arm only", rpc, owner, delegate ? [armIx(k, a), await delegateIx(k)] : [armIx(k, a)]);
  if (!delegate) return k;
  let o: any;
  for (let i = 0; i < 100; i++) {
    o = await read(er, k.order);
    if (o && o.crank !== SYSTEM && o.ticks > 0n) break;
    await sleep(200);
  }
  if (!o || o.crank === SYSTEM) {
    console.log("  start did NOT run by itself; sending start() from a stranger");
    await send("start", er, stranger, [startIx(k)]);
  } else console.log(`  start ran by itself; ${o.ticks} ticks ${Date.now() - t} ms after sending arm`);
  return k;
}
async function pace(k: Keys, ms = 5000) {
  const [a, t] = [await read(er, k.order), Date.now()];
  await sleep(ms);
  const [b, u] = [await read(er, k.order), Date.now()];
  const ticks = Number(b!.ticks - a!.ticks);
  console.log(`  ${ticks} ticks in ${u - t} ms: one every ${ticks ? Math.round((u - t) / ticks) : "?"} ms (${Number(b!.lastSlot - a!.lastSlot) / (ticks || 1)} rollup slots); price ${b!.high} high`);
}
// Follows the order from the moment our own trade confirmed: rollup first, then Solana.
async function follow(k: Keys, t0: number, until: string[], ms = 60_000) {
  const seen: Record<string, number> = {};
  let last: any;
  while (Date.now() - t0 < ms) {
    const [inEr, onBase] = await Promise.all([read(er, k.order), read(rpc, k.order)]);
    if (inEr && inEr.status !== "ARMED") seen[`rollup ${inEr.status}`] ??= Date.now() - t0;
    if (onBase && onBase.held === "program") seen[`Solana ${(last = onBase).status}`] ??= Date.now() - t0;
    if (last && until.includes(last.status)) break;
    await sleep(100);
  }
  console.log("  ms after our trade confirmed:", JSON.stringify(seen));
  if (last) console.log(`  order: ${last.status}, reason ${last.reason}, armed ${last.armedPrice}, high ${last.high}, fired ${last.firedPrice}, floor ${last.minOut} lamports, proceeds ${last.proceeds}, ticks ${last.ticks}`);
  if (last) console.log(`  set: stop ${last.stop}, take ${last.take}, trail ${last.trail} bps, floor ${last.floor} bps`);
  return last;
}
async function history(k: Keys) {
  for (const s of (await rpc.getSignaturesForAddress(k.order, { limit: 20, commitment: "confirmed" }).send()).reverse()) {
    const tx: any = await rpc.getTransaction(s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" } as any).send(); // the rollup sends version 1 transactions
    const names = (tx?.meta?.logMessages ?? []).filter((l: string) => /Instruction: |caltab:|Error/.test(l)).map((l: string) => l.replace("Program log: ", ""));
    console.log(`  Solana ${s.slot} ${s.err ? "FAILED " + text(s.err) : "ok"} ${s.signature}\n    ${names.join(" > ")}`);
  }
}
const check = (label: string, ok: boolean) => { console.log(`  ${ok ? "ok" : "FAILED"}: ${label}`); if (!ok) process.exitCode = 1; };

const spentFrom = [await balance(owner.address), await balance(stranger.address)];
// PULSE has only about 480,000 coins left before its curve closes for good, so our own trades there must stay small.
// They move its price about 0.25%, and its triggers are set tighter than that.
const sizes: Record<string, { protect: number; move: number; left: number; fall: number }> = {
  PULSE: { protect: 20_000, move: 350_000, left: 400_000, fall: 15 },
  FRZ: { protect: 5_000_000, move: 42_000_000, left: 300_000_000, fall: 500 },
};
const size = sizes[symbol];
if (!size) throw new Error(`no sizes for ${symbol}`);
const COINS = BigInt(size.protect) * 1_000_000n;
const MOVE = size.move;
const FALL = BigInt(size.fall);
if ((await account(rpc, curve))!.data.readBigUInt64LE(24) < BigInt(size.left) * 1_000_000n) throw new Error("too few coins left on the curve to buy safely");
const off = (price: bigint, bps: bigint) => (price * (10_000n + bps)) / 10_000n;
console.log(`${scenario} | ${new Date().toISOString()} | price ${(await market()).price}, the rollup reads ${(await market(er)).price}`);

if (!["show", "push", "buy"].includes(scenario!) && ((await coins(ownerAta)) ?? 0n) < COINS + 1n) await trade("buy", size.protect * 1.05, "buy the coins to protect");

if (scenario === "stop") {
  await trade("buy", MOVE, "buy the coins that will push the price down");
  const now = (await market()).price;
  const k = await arm({ amount: COINS, stop: off(now, -FALL) });
  await pace(k);
  await refused("tick sent directly", er, stranger, [tickIx(k)], /IncorrectAuthority/);
  await refused("start a second time", er, stranger, [startIx(k)], /WrongStatus/);
  await refused("sell while armed", rpc, stranger, [await sellIx(k)], /AccountOwnedByWrongProgram/);
  await refused("cancel by a stranger", er, stranger, [cancelIx(k, stranger)], /NotOwner/);
  await refused("refund by a stranger while armed", rpc, stranger, [refundIx(k, false)], /NotOwner/);
  const before = await balance(owner.address);
  await trade("sell", MOVE, "our own sale, to push the price down");
  const t = Date.now();
  const o = await follow(k, t, ["SOLD"]);
  if (o?.status === "FIRED") { console.log("  the automatic sale did not run; a stranger sends sell()"); await send("sell", rpc, stranger, [await sellIx(k)]); }
  const end = await read(rpc, k.order);
  check("sold, for at least the floor", end!.status === "SOLD" && end!.proceeds >= end!.minOut);
  check("the vault holds nothing", (await coins(k.vaultAta)) === null && (await balance(k.vault)) === 0n);
  console.log(`  owner balance change over the drop and the sale: ${(await balance(owner.address)) - before} lamports`);
  await refused("sell a second time", rpc, stranger, [await sellIx(k)], /WrongStatus/);
  await history(k);
} else if (scenario === "floor") {
  await trade("buy", MOVE, "buy the coins that will push the price down");
  const now = (await market()).price;
  const k = await arm({ amount: COINS, stop: off(now, -FALL), floor: 0 });
  await trade("sell", MOVE, "our own sale, to push the price down");
  let o = await follow(k, Date.now(), ["FIRED", "SOLD"]);
  await sleep(3000);
  o = await read(rpc, k.order);
  check("still fired and unsold", o!.status === "FIRED" && (await coins(k.vaultAta)) === COINS);
  await refused("sell under the floor", rpc, stranger, [await sellIx(k)], /TooLittleSolReceived|slippage|BelowFloor/i);
  await refused("floor changed by a stranger", rpc, stranger, [floorIx(k, 5000, stranger)], /NotOwner/);
  await refused("refund by a stranger", rpc, stranger, [refundIx(k, false)], /NotOwner/);
  await send("owner lowers the floor", rpc, owner, [floorIx(k, 3000)]);
  await refused("sell to another wallet", rpc, stranger, [await sellIx(k, { owner: stranger.address })], /NotOwner/);
  await refused("sell from another vault", rpc, stranger, [await sellIx(k, { vaultAta: ownerAta })], /WrongAccount/);
  await refused("sell on another curve", rpc, stranger, [await sellIx(k, { curve: await bondingCurve(pump.markets.find((m: any) => m !== coin && m.program === CURVE).mint) })], /WrongAccount/);
  await send("sell by a stranger", rpc, stranger, [await sellIx(k)]);
  o = await read(rpc, k.order);
  check(`sold for ${o!.proceeds}, floor ${o!.minOut}`, o!.status === "SOLD" && o!.proceeds >= o!.minOut);
  await history(k);
} else if (scenario === "cancel") {
  const before = await coins(ownerAta);
  const k = await arm({ amount: COINS, stop: ((await market()).price * 70n) / 100n });
  // one unit from outside must not be able to block the way out
  await send("a stray coin sent into the vault", rpc, owner, [{ programAddress: TOKEN, accounts: [w(ownerAta), w(k.vaultAta), signs(owner)], data: Buffer.concat([Uint8Array.of(3), u64(1n)]) } as Instruction]);
  await send("cancel", er, owner, [cancelIx(k)]);
  const o = await follow(k, Date.now(), ["REFUNDED"], 30_000);
  if (o?.status === "CANCELLED") {
    console.log("  the automatic refund did not run; a stranger sends refund()");
    await refused("refund to another account", rpc, stranger, [refundIx(k, false, k.vaultAta)], /WrongAccount/);
    await send("refund", rpc, stranger, [refundIx(k, false)]);
  }
  check("every coin is back", (await coins(ownerAta)) === before && (await coins(k.vaultAta)) === null);
  await history(k);
} else if (scenario === "escape") {
  const before = await coins(ownerAta);
  const stop = ((await market()).price * 70n) / 100n;
  const a = await arm({ amount: COINS, stop }, false);
  await send("owner refund of an order that never left Solana", rpc, owner, [refundIx(a, true)]);
  check("refunded", (await read(rpc, a.order))!.status === "REFUNDED");
  await refused("delegate after that", rpc, owner, [await delegateIx(a)], /WrongStatus/);
  const b = await arm({ amount: COINS, stop });
  await send("owner refund while the rollup holds the order", rpc, owner, [refundIx(b, true)]);
  check("every coin is back", (await coins(ownerAta)) === before);
  await send("cancel what is left in the rollup", er, owner, [cancelIx(b)]);
  await follow(b, Date.now(), ["CANCELLED", "REFUNDED"], 30_000);
} else if (scenario === "bracket" || scenario === "trail") {
  const now = (await market()).price;
  const k = await arm(scenario === "bracket" ? { amount: COINS, stop: off(now, -1000n), take: off(now, FALL) } : { amount: COINS, trail: size.fall });
  await trade("buy", MOVE, "our own buy, to push the price up");
  if (scenario === "trail") {
    await sleep(2500);
    const o = await read(er, k.order);
    check(`the high followed the price up (${o?.high}) without firing`, o!.high > now && o!.status === "ARMED");
    await trade("sell", MOVE, "our own sale, to push the price down");
  }
  const o = await follow(k, Date.now(), ["SOLD"]);
  check(`sold by its ${scenario === "bracket" ? "take" : "trail"}`, o?.status === "SOLD" && o.reason === (scenario === "bracket" ? "take" : "trail"));
  if (scenario === "bracket") await trade("sell", MOVE, "our own sale, to put the price back");
  await history(k);
} else if (scenario === "expiry") {
  const before = await coins(ownerAta);
  const k = await arm({ amount: COINS, stop: ((await market()).price * 70n) / 100n, seconds: 25 });
  await follow(k, Date.now(), ["REFUNDED"], 60_000);
  check("every coin is back", (await coins(ownerAta)) === before);
  await history(k);
} else if (scenario === "late") {
  // fires with a floor it cannot meet, then waits until ten minutes after the expiry
  const before = await coins(ownerAta);
  await trade("buy", MOVE, "buy the coins that will push the price down");
  const k = await arm({ amount: COINS, stop: off((await market()).price, -FALL), floor: 0, seconds: 60 });
  await trade("sell", MOVE, "our own sale, to push the price down");
  const fired = await follow(k, Date.now(), ["FIRED"]);
  check("fired and unsold", fired?.status === "FIRED");
  await send("owner lowers the floor", rpc, owner, [floorIx(k, 5000)]);
  await refused("refund by a stranger before the ten minutes are over", rpc, stranger, [refundIx(k, false)], /NotOwner/);
  const wait = (Number(fired.expiry) + 610) * 1000 - Date.now();
  console.log(`  waiting ${Math.round(wait / 1000)} s`);
  await sleep(wait);
  await refused("sell ten minutes after the expiry", rpc, stranger, [await sellIx(k)], /WrongStatus/);
  await send("refund by a stranger", rpc, stranger, [refundIx(k, false)]);
  check("every coin is back", (await coins(ownerAta)) === before && (await read(rpc, k.order))!.status === "REFUNDED");
} else if (scenario === "push") {
  // on this curve the price goes with 1 / (virtual coins squared)
  const percent = Number(arg ?? 8);
  if (!(percent > 0 && percent <= 20)) throw new Error("percent must be over 0 and at most 20");
  const [from, virtual] = [(await market()).price, Number((await account(rpc, curve))!.data.readBigUInt64LE(8)) / 1e6];
  await trade("sell", Math.ceil(virtual * (1 / Math.sqrt(1 - percent / 100) - 1)), `our own sale, to push ${symbol} down ${percent}%`);
  const to = (await market()).price;
  console.log(`  price ${from} -> ${to}: ${((Number(to) / Number(from) - 1) * 100).toFixed(2)}%`);
} else if (scenario === "buy" && Number(arg) > 0) {
  await trade("buy", Number(arg), `buy ${arg} ${symbol}`);
} else if (scenario === "show" && arg) {
  const o = await read(rpc, arg);
  console.log("Solana", o, "\nrollup", await read(er, arg));
  if (o) await history(await keysOf(address(arg), o.id));
} else throw new Error("see the usage at the top of this file");
console.log(`price now ${(await market()).price}; tester change ${(await balance(owner.address)) - spentFrom[0]!}, stranger change ${(await balance(stranger.address)) - spentFrom[1]!} lamports`);
console.log(`tester holds ${Number((await coins(ownerAta)) ?? 0n) / 1e6} ${symbol} and ${Number(await balance(owner.address)) / 1e9} SOL`);
