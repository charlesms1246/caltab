import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AccountRole, getAddressEncoder, type Instruction } from "@solana/kit";
import { bondingCurve, tokenAccount } from "../src/pump.ts";
import {
  armInstruction, cancelInstruction, compile, computeLimit, crossed, curvePrice, delegateInstruction, floorInstruction, fromSol, idOf, leastOut, moved, orderAddress, readOrder,
  refundInstruction, sellInstruction, startInstruction, stopAccounts, toSol, triggers, vaultAddress, writeOrder, type StopOrder,
} from "../src/stops.ts";

const file = { programId: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", er: "https://er.example", validator: "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57", delegationProgram: "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh" };
const owner = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const mint = "AX8THq4kE2utvd22KPJTau1ZKx92VzFw8SRUoyWYZXBg";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const coin = { mint, tokenProgram: TOKEN, creator: "3ZsaeXgyAfR2PqW5giksAd8QyHsoRude9Mqx8sjaKNhw", feeRecipient: "68yFSZxzLWJXkxxRGydZ63C6mHx1NLEDWmwN9Lb5yySg", buyback: "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD" };
const id = "0123456789ab";
const hex = (i: Instruction) => Buffer.from(i.data!).toString("hex");
const tag = (name: string) => createHash("sha256").update(`global:${name}`).digest("hex").slice(0, 16);
const signers = (i: Instruction) => i.accounts!.filter((a) => a.role === AccountRole.WRITABLE_SIGNER || a.role === AccountRole.READONLY_SIGNER).map((a) => a.address as string);

test("every instruction carries the program's own bytes", async () => {
  const arm = await armInstruction(file, owner, id, coin, { amount: 100_000_000_000n, stop: 1n, take: 256n, trailBps: 1500, floorBps: 2000, confirm: 2, expiry: 1_800_000_000n, interval: 5 });
  assert.equal(hex(arm), `${tag("arm")}ab89674523010000` + "00e8764817000000" + "0100000000000000" + "0001000000000000" + "dc05" + "d007" + "02" + "00d2496b00000000" + "0500");
  assert.equal(hex(await floorInstruction(file, owner, id, 5000)), `${tag("set_floor")}8813`);
  for (const [name, i] of [["delegate", await delegateInstruction(file, owner, id)], ["start", await startInstruction(file, owner, id)], ["cancel", await cancelInstruction(file, owner, id)], ["sell", await sellInstruction(file, owner, id, coin)], ["refund", await refundInstruction(file, owner, id, coin, true)]] as const) assert.equal(hex(i), tag(name), name);
  assert.equal(Buffer.from(computeLimit(400_000).data!).toString("hex"), "02801a0600");
});

test("the order, its vault and the vault's coins are the program's addresses", async () => {
  const order = await orderAddress(file.programId, owner, id);
  const { getProgramDerivedAddress } = await import("@solana/kit");
  const enc = getAddressEncoder();
  const [want] = await getProgramDerivedAddress({ programAddress: file.programId as never, seeds: ["stop", enc.encode(owner as never), Uint8Array.from([0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0, 0])] });
  assert.equal(order, want);
  assert.notEqual(order, await orderAddress(file.programId, mint, id)); // another owner's order is another account
  const vault = await vaultAddress(file.programId, order);
  const sell = await sellInstruction(file, owner, id, coin);
  const named = sell.accounts!.map((a) => a.address as string);
  for (const a of [order, owner, vault, await tokenAccount(vault, mint, TOKEN), await bondingCurve(mint), coin.feeRecipient, coin.buyback]) assert.ok(named.includes(a), a);
  assert.deepEqual(signers(sell), [], "a sale asks nobody but the fee payer to sign");
});

// The program's own account structs, in order, with who signs (s) and what is written (w).
test("accounts are in the program's order", async () => {
  const { getProgramDerivedAddress } = await import("@solana/kit");
  const enc = getAddressEncoder();
  const find = async (program: string, ...seeds: (string | Uint8Array)[]) => (await getProgramDerivedAddress({ programAddress: program as never, seeds }))[0] as string;
  const key = (a: string) => enc.encode(a as never) as Uint8Array;
  const at = await stopAccounts(file, owner, id, coin);
  const show = (i: Instruction) => i.accounts!.map((a) => `${{ [AccountRole.READONLY]: "", [AccountRole.WRITABLE]: "w ", [AccountRole.WRITABLE_SIGNER]: "sw ", [AccountRole.READONLY_SIGNER]: "s " }[a.role]}${a.address}`);
  const [SYSTEM, ATA, MAGIC, CONTEXT, FEES, POOL, HYDRA, PUMP] = ["11111111111111111111111111111111", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "Magic11111111111111111111111111111111111111", "MagicContext1111111111111111111111111111111", "5SRuhQybZ3FqmymaxoipqnieGZ5bNnrQqYwUZSRoCCZQ", "MagicVau1t999999999999999999999999999999999", "eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf", "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"];
  const crank = await find(HYDRA, "crank", key(at.order), new Uint8Array(32).fill(1));
  const terms = { amount: 1n, stop: 1n, take: 0n, trailBps: 0, floorBps: 1, confirm: 2, expiry: 1n, interval: 5 };
  assert.deepEqual(show(await armInstruction(file, owner, id, coin, terms)), [`sw ${owner}`, `w ${at.order}`, mint, at.vault, `w ${at.vaultTokens}`, `w ${at.ownerTokens}`, at.curve, TOKEN, ATA, SYSTEM]);
  assert.deepEqual(show(await delegateInstruction(file, owner, id)), [`sw ${owner}`, `w ${await find(file.programId, "buffer", key(at.order))}`, `w ${await find(file.delegationProgram, "delegation", key(at.order))}`, `w ${await find(file.delegationProgram, "delegation-metadata", key(at.order))}`, `w ${at.order}`, file.programId, file.delegationProgram, SYSTEM]);
  assert.deepEqual(show(await startInstruction(file, owner, id)), [`w ${at.order}`, `w ${crank}`, `w ${POOL}`, MAGIC, HYDRA]);
  assert.deepEqual(show(await cancelInstruction(file, owner, id)), [`sw ${owner}`, `w ${at.order}`, `w ${crank}`, `w ${POOL}`, HYDRA, MAGIC, `w ${CONTEXT}`, `w ${FEES}`]);
  // the fixed addresses are the ones written into the program
  assert.deepEqual(show(await sellInstruction(file, owner, id, coin)), [
    `w ${at.order}`, `w ${owner}`, `w ${at.vault}`, "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf", `w ${coin.feeRecipient}`, mint, `w ${at.curve}`, `w ${await tokenAccount(at.curve, mint, TOKEN)}`, `w ${at.vaultTokens}`, SYSTEM,
    `w ${await find(PUMP, "creator-vault", key(coin.creator))}`, TOKEN, "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1", PUMP, "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt", "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ",
    `w ${await find(PUMP, "bonding-curve-v2", key(mint))}`, `w ${coin.buyback}`,
  ]);
  for (const signs of [true, false]) assert.deepEqual(show(await refundInstruction(file, owner, id, coin, signs)), [`w ${at.order}`, `${signs ? "sw" : "w"} ${owner}`, at.vault, `w ${at.vaultTokens}`, `w ${at.ownerTokens}`, at.curve, TOKEN]);
  assert.deepEqual(show(await floorInstruction(file, owner, id, 1)), [`sw ${owner}`, `w ${at.order}`]);
});

const sample: StopOrder = {
  owner, id: idOf(id), mint, amount: 100_000_000_000n, stop: 3_889_000n, take: 0n, trailBps: 1500, floorBps: 2000, confirm: 2, hits: 1, high: 4_094_751n, armedPrice: 4_094_000n, firedPrice: 0n, minOut: 0n,
  expiry: 1_800_000_000n, interval: 5, crank: mint, ticks: 77n, status: 0, reason: 3, proceeds: 0n, bump: 254, lastSlot: 99n,
};

test("an order account reads back as it was written, and nothing else is taken for one", () => {
  const bytes = writeOrder(sample);
  assert.equal(bytes.length, 211);
  assert.deepEqual(readOrder(bytes), sample);
  // fixed places: amount after two keys and the id, status after the ticks, last_slot at the end
  assert.deepEqual([bytes.readBigUInt64LE(80), bytes[192], bytes[202], bytes.readBigUInt64LE(203)], [sample.amount, 0, 254, 99n]);
  assert.equal(readOrder(bytes.subarray(0, 210)), null);
  assert.equal(readOrder(Buffer.concat([Buffer.alloc(8), bytes.subarray(8)])), null);
  const odd = Buffer.from(bytes);
  odd[192] = 9;
  assert.equal(readOrder(odd), null);
});

test("prices keep every digit and floors match the program's sum", () => {
  // PULSE on devnet, 2026-12-22
  const p = curvePrice(1_148_088_616n, 280_380_317_853_082n);
  assert.equal(p, 4_094_754n);
  assert.equal(fromSol(toSol(p)), p);
  assert.equal(moved(p, -500), 3_890_016n);
  // 100,000 coins at p with a 20% floor: 100000 x 4.094754e-9 x 0.8 SOL
  assert.equal(leastOut(100_000_000_000n, p, 2000), 327_580n);
  // far past 64 bits on the way, still exact
  assert.equal(leastOut(10n ** 15n, 10n ** 12n, 0), 10n ** 15n);
});

test("which trigger a price crosses", () => {
  const t = { stop: 90n, take: 120n, trailBps: 1000 };
  assert.deepEqual([crossed(t, 100n, 100n), crossed(t, 100n, 90n), crossed(t, 100n, 120n), crossed(t, 110n, 99n)], [null, "stop", "take", "trail"]);
  assert.deepEqual(triggers({ stop: 0n, take: 0n, trailBps: 1000 }, 200n), [{ reason: "trail", price: 180n }]);
});

test("arming fits in one transaction", async () => {
  const terms = { amount: 1n, stop: 1n, take: 2n, trailBps: 1, floorBps: 1, confirm: 2, expiry: 1n, interval: 5 };
  const tx = compile(owner, [computeLimit(400_000), await armInstruction(file, owner, id, coin, terms), await delegateInstruction(file, owner, id)], { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n });
  // a wallet may still add a price instruction
  assert.ok(tx.messageBytes.length + 65 + 12 <= 1232, String(tx.messageBytes.length));
});
