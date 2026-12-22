// The stop program's instructions and its order account, built and read by hand from the program's layout.
// A price here is a whole number, lamports per raw token times 1e12, as the program keeps it: SOL per token = p x 1e-15.
import { createHash } from "node:crypto";
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress,
  setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Address, type Blockhash, type Instruction,
} from "@solana/kit";
import { bondingCurve, CURVE, curveInstruction, scale, tokenAccount, type PumpVenue } from "./pump.ts";

export type StopsFile = { programId: string; er: string; validator: string; delegationProgram: string };

export const STATUS = ["armed", "fired", "sold", "cancelled", "expired", "refunded"] as const;
export const REASON = [null, "stop", "take", "trail"] as const;

const enc = getAddressEncoder();
const dec = getAddressDecoder();
const sha8 = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const pda = async (programAddress: string, seeds: (string | Uint8Array)[]) =>
  (await getProgramDerivedAddress({ programAddress: address(programAddress), seeds: seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s)) }))[0];
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
const i64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(n);
  return b;
};
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};

/** The 12-hex row id as the program's number. */
export const idOf = (hex: string) => BigInt(`0x${hex}`);
export const orderAddress = (program: string, owner: string, hex: string) => pda(program, ["stop", enc.encode(address(owner)) as Uint8Array, u64(idOf(hex))]);
export const vaultAddress = (program: string, order: string) => pda(program, ["vault", enc.encode(address(order)) as Uint8Array]);

// ---- prices and amounts

export const curvePrice = (virtualSol: bigint, virtualToken: bigint) => (virtualSol * 10n ** 12n) / virtualToken;
/** SOL per token as the program's whole number. */
export const fromSol = (sol: number) => scale(sol.toFixed(15), 15)!;
export const toSol = (p: bigint) => Number(p) / 1e15;
/** A price moved by basis points, rounded down. */
export const moved = (p: bigint, bps: number) => (p * BigInt(10_000 + bps)) / 10_000n;
/** The least lamports a sale at trigger price `p` accepts. */
export const leastOut = (amount: bigint, p: bigint, floorBps: number) => moved((amount * p) / 10n ** 12n, -floorBps);

type Terms = { stop: bigint; take: bigint; trailBps: number };
/** Every price that would sell now: a trailing one follows the highest price so far. */
export const triggers = (t: Terms, high: bigint) =>
  [
    ...(t.stop ? [{ reason: "stop" as const, price: t.stop }] : []),
    ...(t.take ? [{ reason: "take" as const, price: t.take }] : []),
    ...(t.trailBps ? [{ reason: "trail" as const, price: moved(high, -t.trailBps) }] : []),
  ];
export const crossed = (t: Terms, high: bigint, now: bigint) => triggers(t, high).find((x) => (x.reason === "take" ? now >= x.price : now <= x.price))?.reason ?? null;

// ---- the order account

const ORDER = sha8("account:StopOrder");
export type StopOrder = {
  owner: string; id: bigint; mint: string; amount: bigint; stop: bigint; take: bigint; trailBps: number; floorBps: number; confirm: number; hits: number;
  high: bigint; armedPrice: bigint; firedPrice: bigint; minOut: bigint; expiry: bigint; interval: number; crank: string; ticks: bigint; status: number; reason: number; proceeds: bigint; bump: number; lastSlot: bigint;
};

/** Null for anything that is not a whole stop order. */
export function readOrder(data: Uint8Array): StopOrder | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 211 || !b.subarray(0, 8).equals(ORDER)) return null;
  let at = 8;
  const take = (n: number) => b.subarray(at, (at += n));
  const key = () => dec.decode(take(32)) as string;
  const n8 = () => take(8).readBigUInt64LE();
  const n2 = () => take(2).readUInt16LE();
  const n1 = () => take(1)[0];
  const order = {
    owner: key(), id: n8(), mint: key(), amount: n8(), stop: n8(), take: n8(), trailBps: n2(), floorBps: n2(), confirm: n1(), hits: n1(),
    high: n8(), armedPrice: n8(), firedPrice: n8(), minOut: n8(), expiry: take(8).readBigInt64LE(), interval: n2(), crank: key(), ticks: n8(), status: n1(), reason: n1(), proceeds: n8(), bump: n1(), lastSlot: n8(),
  };
  return order.status < STATUS.length && order.reason < REASON.length ? order : null;
}

/** The account as the program writes it, for tests. */
export const writeOrder = (o: StopOrder) =>
  Buffer.concat([
    ORDER, enc.encode(address(o.owner)) as Uint8Array, u64(o.id), enc.encode(address(o.mint)) as Uint8Array, u64(o.amount), u64(o.stop), u64(o.take), u16(o.trailBps), u16(o.floorBps), Buffer.of(o.confirm, o.hits),
    u64(o.high), u64(o.armedPrice), u64(o.firedPrice), u64(o.minOut), i64(o.expiry), u16(o.interval), enc.encode(address(o.crank)) as Uint8Array, u64(o.ticks), Buffer.of(o.status, o.reason), u64(o.proceeds), Buffer.of(o.bump), u64(o.lastSlot),
  ]);

// ---- instructions

const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM = "11111111111111111111111111111111";
const MAGIC_PROGRAM = "Magic11111111111111111111111111111111111111";
const MAGIC_CONTEXT = "MagicContext1111111111111111111111111111111";
const MAGIC_FEES = "5SRuhQybZ3FqmymaxoipqnieGZ5bNnrQqYwUZSRoCCZQ";
const EPHEMERAL_VAULT = "MagicVau1t999999999999999999999999999999999";
const HYDRA = "eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf";
// the account of the scheduled price check, one for each order
const crank = (order: Address) => pda(HYDRA, ["crank", enc.encode(order) as Uint8Array, new Uint8Array(32).fill(1)]);

const w = (a: string) => ({ address: address(a), role: AccountRole.WRITABLE });
const r = (a: string) => ({ address: address(a), role: AccountRole.READONLY });
const signer = (a: string) => ({ address: address(a), role: AccountRole.WRITABLE_SIGNER });
const build = (program: string, name: string, accounts: ReturnType<typeof w>[], ...args: Uint8Array[]): Instruction =>
  ({ programAddress: address(program), accounts: accounts as Instruction["accounts"], data: new Uint8Array(Buffer.concat([sha8(`global:${name}`), ...args])) });

/** The coin of one order, with the pump.fun accounts its sale names. */
export type StopCoin = { mint: string; tokenProgram: string; creator: string; feeRecipient: string; buyback: string };
export type ArmTerms = Terms & { amount: bigint; floorBps: number; confirm: number; expiry: bigint; interval: number };

export async function stopAccounts(f: StopsFile, owner: string, hex: string, coin: Pick<StopCoin, "mint" | "tokenProgram">) {
  const order = await orderAddress(f.programId, owner, hex);
  const vault = await vaultAddress(f.programId, order);
  return { order, vault, vaultTokens: await tokenAccount(vault, coin.mint, coin.tokenProgram), ownerTokens: await tokenAccount(owner, coin.mint, coin.tokenProgram), curve: await bondingCurve(coin.mint) };
}

export async function armInstruction(f: StopsFile, owner: string, hex: string, coin: StopCoin, t: ArmTerms) {
  const a = await stopAccounts(f, owner, hex, coin);
  return build(f.programId, "arm", [signer(owner), w(a.order), r(coin.mint), r(a.vault), w(a.vaultTokens), w(a.ownerTokens), r(a.curve), r(coin.tokenProgram), r(ATA), r(SYSTEM)],
    u64(idOf(hex)), u64(t.amount), u64(t.stop), u64(t.take), u16(t.trailBps), u16(t.floorBps), Buffer.of(t.confirm), i64(t.expiry), u16(t.interval));
}

export async function delegateInstruction(f: StopsFile, owner: string, hex: string) {
  const order = await orderAddress(f.programId, owner, hex);
  const key = enc.encode(order) as Uint8Array;
  return build(f.programId, "delegate", [
    signer(owner), w(await pda(f.programId, ["buffer", key])), w(await pda(f.delegationProgram, ["delegation", key])), w(await pda(f.delegationProgram, ["delegation-metadata", key])),
    w(order), r(f.programId), r(f.delegationProgram), r(SYSTEM),
  ]);
}

/** Sent to the rollup only if handing the order over did not already do it; anyone may, once. */
export async function startInstruction(f: StopsFile, owner: string, hex: string) {
  const order = await orderAddress(f.programId, owner, hex);
  return build(f.programId, "start", [w(order), w(await crank(order)), w(EPHEMERAL_VAULT), r(MAGIC_PROGRAM), r(HYDRA)]);
}

export async function cancelInstruction(f: StopsFile, owner: string, hex: string) {
  const order = await orderAddress(f.programId, owner, hex);
  return build(f.programId, "cancel", [signer(owner), w(order), w(await crank(order)), w(EPHEMERAL_VAULT), r(HYDRA), r(MAGIC_PROGRAM), w(MAGIC_CONTEXT), w(MAGIC_FEES)]);
}

/** Names no signer: whoever pays the network fee may send it, and the program takes the rest from the order. */
export async function sellInstruction(f: StopsFile, owner: string, hex: string, coin: StopCoin) {
  const a = await stopAccounts(f, owner, hex, coin);
  const venue: PumpVenue = { feeRecipient: coin.feeRecipient, buyback: coin.buyback, markets: [{ symbol: "x", mint: coin.mint, program: CURVE, pool: a.curve, tokenProgram: coin.tokenProgram, creator: coin.creator }] };
  // the accounts of an ordinary sale by the vault, which the program lists itself first
  const sale = (await curveInstruction({ id: hex, wallet: a.vault, market: "x", side: "sell", units: "1", limit: "1", limitSol: "1", notBefore: 0, notAfter: 0, reduceOnly: false }, venue)).accounts!;
  return build(f.programId, "sell", [w(a.order), w(owner), w(a.vault), ...(sale.filter((x) => x.address !== a.vault) as ReturnType<typeof w>[])]);
}

export async function floorInstruction(f: StopsFile, owner: string, hex: string, floorBps: number) {
  return build(f.programId, "set_floor", [signer(owner), w(await orderAddress(f.programId, owner, hex))], u16(floorBps));
}

/** With the owner's signature it works at any point; without it, once the order is cancelled or expired. */
export async function refundInstruction(f: StopsFile, owner: string, hex: string, coin: Pick<StopCoin, "mint" | "tokenProgram">, signs: boolean) {
  const a = await stopAccounts(f, owner, hex, coin);
  return build(f.programId, "refund", [w(a.order), signs ? signer(owner) : w(owner), r(a.vault), w(a.vaultTokens), w(a.ownerTokens), r(a.curve), r(coin.tokenProgram)]);
}

/** Makes the owner's account for the coin if it is not there; `payer` pays its deposit. */
export const ownerTokensIfMissing = async (payer: string, owner: string, coin: Pick<StopCoin, "mint" | "tokenProgram">): Promise<Instruction> => ({
  programAddress: address(ATA),
  accounts: [signer(payer), w(await tokenAccount(owner, coin.mint, coin.tokenProgram)), r(owner), r(coin.mint), r(SYSTEM), r(coin.tokenProgram)] as Instruction["accounts"],
  data: Uint8Array.of(1),
});

const BUDGET = address("ComputeBudget111111111111111111111111111111");
/** A compute limit for instructions that call pump.fun, or set up accounts through several programs. */
export const computeLimit = (units: number): Instruction => {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: BUDGET, data };
};

export const compile = (payer: string, instructions: Instruction[], life: { blockhash: string; lastValidBlockHeight: bigint }) =>
  compileTransaction(
    appendTransactionMessageInstructions(instructions, setTransactionMessageLifetimeUsingBlockhash({ ...life, blockhash: life.blockhash as Blockhash }, setTransactionMessageFeePayer(address(payer), createTransactionMessage({ version: 0 })))),
  );
