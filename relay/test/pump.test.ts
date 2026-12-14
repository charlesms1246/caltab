import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { address, decompileTransactionMessage, getCompiledTransactionMessageDecoder } from "@solana/kit";
import { buildTransaction, matchesRow, type Row } from "../src/order.ts";
import { bondingCurve, curveInstruction, pumpInvalid, pumpOrder, solBound, type PumpVenue } from "../src/pump.ts";

// a buy and a sell captured from devnet, against the same coin
const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
const mint = fx.buy.accounts[2].key;
const user = fx.buy.accounts[6].key;
const venue: PumpVenue = {
  feeRecipient: fx.buy.accounts[1].key,
  buyback: fx.buy.accounts[17].key,
  markets: [{ symbol: "DEMO", mint, program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", pool: fx.buy.accounts[3].key, tokenProgram: fx.buy.accounts[8].key, creator: "11111111111111111111111111111111" }],
};
const row: Row = { id: "p1", wallet: user, market: "DEMO", side: "buy", units: "1", limit: "0.01", limitSol: "0.00000005", notBefore: 1_800_000_000, notAfter: 1_800_000_600, reduceOnly: false };
const lifetime = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };

// the creator is read from the capture: its creator vault is the account the program was given
test("the curve PDA is the one devnet used", async () => {
  assert.equal(await bondingCurve(mint), fx.buy.accounts[3].key);
});

for (const side of ["buy", "sell"] as const) {
  test(`${side}: same accounts, order and flags as the captured devnet transaction`, async () => {
    const f = fx[side];
    // the creator vault depends on the creator, which only the chain knows; the stand-in creator gives another one
    const vaultAt = side === "buy" ? 9 : 8;
    const ix = await curveInstruction({ ...row, side }, venue);
    const got = ix.accounts!.map((a: any) => [a.address, a.role]);
    assert.equal(got.length, f.accounts.length);
    got.forEach(([addr, role]: [string, number], i: number) => {
      if (i !== vaultAt) assert.equal(addr, f.accounts[i].key, `account ${i}`);
      assert.equal(role === 1 || role === 3, f.accounts[i].writable, `writable ${i}`);
      assert.equal(role === 2 || role === 3, f.accounts[i].signer, `signer ${i}`);
    });
    assert.equal(Buffer.from(ix.data!).subarray(0, 8).toString("hex"), side === "buy" ? "66063d1201daebea" : "33e685a4017f83ad");
  });
}

test("the bound rounds the safe way: buys up, sells down", () => {
  assert.equal(solBound({ ...row, units: "1", limitSol: "0.00000005" }), 50n);
  assert.equal(solBound({ ...row, units: "1.000001", limitSol: "0.00000005" }), 51n); // 50.00005 lamports, rounded up
  assert.equal(solBound({ ...row, side: "sell", units: "1.000001", limitSol: "0.00000005" }), 50n);
});

test("rows without a frozen SOL price are refused in plain words", () => {
  const { limitSol, ...bare } = row;
  assert.match(pumpInvalid(bare, venue, 1_799_999_000)!, /couldn't price SOL/);
  assert.equal(pumpInvalid(row, venue, 1_799_999_000), null);
  assert.match(pumpInvalid({ ...row, market: "NOPE" }, venue, 1_799_999_000)!, /don't list/);
});

test("a pump row is the guarded message and the byte-exact check holds", async () => {
  const tx = await buildTransaction(row, venue, lifetime);
  const programs = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes)).instructions.map((i) => i.programAddress as string);
  assert.equal(programs.filter((p) => p === venue.markets[0].program).length, 1);
  assert.deepEqual(Object.keys(tx.signatures), [user]);
  const wire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from(tx.messageBytes)]).toString("base64");
  assert.equal(await matchesRow(wire, row, venue, lifetime), true);
  assert.equal(await matchesRow(wire, { ...row, units: "2" }, venue, lifetime), false);
  assert.equal((await pumpOrder({ ...row, side: "sell" }, venue)).length, 1);
});

test("accepting a pump row freezes the SOL limit once; no SOL price means refusal", async () => {
  const { rowStore } = await import("../src/rows.ts");
  const phoenix = JSON.parse(readFileSync(new URL("fixtures/venue.json", import.meta.url), "utf8"));
  const store = rowStore(":memory:", "k".repeat(32), "https://relay.example", 2);
  const start = Date.now() + 60_000;
  const body = { wallet: user, market: "DEMO", side: "buy", units: 1, limitPrice: 0.01, notBefore: start, notAfter: start + 600_000, mode: "sign", reduceOnly: false };
  const put = (b: object, solUsd: number | null) => store.put("0123456789ab", b, phoenix, () => 0, undefined, false, {}, { venue, solUsd });
  assert.throws(() => put(body, null), /couldn't price SOL/);
  put(body, 100);
  assert.equal(store.get("0123456789ab")!.limitSol, (0.01 / 100).toFixed(18));
  put(body, 200); // same terms: the frozen value stays
  assert.equal(store.get("0123456789ab")!.limitSol, (0.01 / 100).toFixed(18));
  put({ ...body, limitPrice: 0.02 }, 200); // changed limit: frozen again
  assert.equal(store.get("0123456789ab")!.limitSol, (0.02 / 200).toFixed(18));
});

test("the review reads the transaction back and says it in plain words", async () => {
  const { describePump, pumpDifferences, pumpLines } = await import("../src/pump-review.ts");
  const { page } = await import("../src/review.ts");
  const durable = { nonceAccount: address("SysvarC1ock11111111111111111111111111111111"), nonce: lifetime.blockhash };
  for (const [side, life] of [["buy", lifetime], ["sell", lifetime], ["buy", durable]] as const) {
    const r = { ...row, side };
    const view = await describePump(await buildTransaction(r, venue, life), venue);
    assert.deepEqual(pumpDifferences(view, r), []);
    assert.equal(view.deposit, "nonce" in life ? 0 : 1_000_000);
    // a changed amount, bound or side in the row shows up
    assert.deepEqual(pumpDifferences(view, { ...r, units: "2" }), ["amount", "worst case"]);
    assert.deepEqual(pumpDifferences(view, { ...r, limitSol: "0.0000001" }), ["worst case"]);
    assert.deepEqual(pumpDifferences(view, { ...r, side: side === "buy" ? "sell" : "buy" }), ["side"]);
  }
  const buy = await describePump(await buildTransaction(row, venue, lifetime), venue);
  const lines = Object.fromEntries(pumpLines(buy, { sol: 62_000n, fee: 700n, feeBps: 125 }));
  assert.equal(lines["You give"], "about 0.000062 SOL, never more than 0.00000005 SOL");
  assert.equal(lines["You get"], "1 DEMO");
  assert.equal(lines["Worst case you pay"], "0.00000005 SOL");
  assert.match(lines["pump.fun fee"], /0\.0000007 SOL \(1\.25%\)/);
  assert.equal(lines["This order expires"], "2027-01-15 08:10:00 UTC");
  const sell = Object.fromEntries(pumpLines(await describePump(await buildTransaction({ ...row, side: "sell" }, venue, lifetime), venue), null));
  assert.equal(sell["You give"], "1 DEMO");
  assert.match(sell["You get"], /couldn't read it just now.*never less than 0\.00000005 SOL/);
  const html = await page(row, buy as never, [], null, "", null, pumpLines(buy, null));
  assert.match(html, /Worst case you pay/);
  assert.doesNotMatch(html, /Reduce only|Limit \(USD\)/);
});

test("a transaction with an extra instruction is refused", async () => {
  const { describePump } = await import("../src/pump-review.ts");
  const { getTransferSolInstruction } = await import("@solana-program/system");
  const { appendTransactionMessageInstruction, compileTransaction, createNoopSigner } = await import("@solana/kit");
  const { guardedMessage } = await import("../src/tx.ts");
  const message = guardedMessage({ owner: createNoopSigner(address(user)), lifetime, notBefore: 1n, notAfter: 2n, order: [getTransferSolInstruction({ source: createNoopSigner(address(user)), destination: address(venue.feeRecipient), amount: 1n }), ...(await pumpOrder(row, venue))], memo: "caltab:p1" });
  await assert.rejects(describePump(compileTransaction(message), venue), /./);
});

test("the market list: a coin in the markets shape, ticks at about 4 figures, nothing invented", async () => {
  const { pumpMarkets, tickFor } = await import("../src/pump-market.ts");
  const { bondingCurve, CURVE, GLOBAL } = await import("../src/pump.ts");
  // a curve of 1 SOL against 1,000,000 tokens (virtual), and a global with 95 + 5 fee bps
  const curve = Buffer.alloc(206);
  curve.writeBigUInt64LE(1_000_000_000_000n, 8);
  curve.writeBigUInt64LE(1_000_000_000n, 16);
  const global = Buffer.alloc(1088);
  global.writeBigUInt64LE(95n, 105);
  global.writeBigUInt64LE(5n, 154);
  const curveKey = await bondingCurve(mint);
  const fake = { getAccountInfo: (a: string) => ({ send: async () => ({ value: a === curveKey ? { owner: CURVE, data: [curve.toString("base64"), "base64"] } : a === GLOBAL ? { owner: CURVE, data: [global.toString("base64"), "base64"] } : null }) }) } as never;
  const list = (await pumpMarkets(fake, venue, 100, 1_800_000_000_000)) as Record<string, any>;
  const m = list.DEMO;
  assert.equal(m.venue, "pump");
  assert.equal(m.priceSol, 1e-6); // 1 SOL / 1,000,000 tokens
  assert.ok(Math.abs(m.mark - 1e-4) < 1e-16); // at 100 USD per SOL
  assert.equal(m.takerFee, 0.01);
  assert.equal(m.lotSize, 1);
  assert.ok(Math.abs(m.tickSizeUsd - 1e-7) < 1e-19); // 4 figures of 1e-4
  assert.equal(m.fundingIntervalSeconds, null);
  assert.equal(m.nextFundingTime, null);
  // SOL unpriced: no mark and no tick, not a guess
  const blind = ((await pumpMarkets(fake, venue, null, 1)) as Record<string, any>).DEMO;
  assert.deepEqual([blind.mark, blind.tickSizeUsd, blind.priceSol], [null, 0, 1e-6]);
  // a coin with no pool says so
  const none = ((await pumpMarkets({ getAccountInfo: () => ({ send: async () => ({ value: null }) }) } as never, venue, 100, 1)) as Record<string, any>).DEMO;
  assert.deepEqual([none.status, none.mark, none.priceSol], ["no pool", null, null]);
  assert.equal(tickFor(3.8e-7), 1e-10);
  assert.equal(tickFor(150), 0.1);
});

test("buy advice sits above the order table, in words as well as colour, and never blocks", async () => {
  const { page } = await import("../src/review.ts");
  const { describePump, pumpLines } = await import("../src/pump-review.ts");
  const view = await describePump(await buildTransaction(row, venue, lifetime), venue);
  const show = (advice: any) => page(row, view as never, [], "solana:x", "", null, pumpLines(view, null), advice);
  const known = await show({ known: true, name: "N", symbol: "S", attribution: "Data by CoinGecko", points: [{ ok: true, say: "Nobody can freeze your coins" }, { ok: false, say: "Its creator still holds 40%" }, { ok: null, say: "We don't know who can create more" }] });
  assert.ok(known.indexOf("Before you buy") < known.indexOf("<table"));
  assert.match(known, /<li class="fine"><strong>Fine:<\/strong> Nobody can freeze/);
  assert.match(known, /<li class="warn"><strong>Warning:<\/strong> Its creator still holds 40%/);
  assert.match(known, /<li class="unknown"><strong>Not known:<\/strong>/);
  assert.match(known, /<a href="https:\/\/www.coingecko.com">Data by CoinGecko<\/a>/);
  assert.match(await show({ known: false, say: "CoinGecko doesn't know this token, so we can't vouch for it." }), /<p>CoinGecko doesn&#39;t know this token[^<]*<\/p>/);
  const failed = await show("failed");
  assert.match(failed, /couldn't check this token right now. You can still sign./);
  assert.match(failed, /href="solana:x"/); // the wallet link is still there
  assert.doesNotMatch(await show(null), /Before you buy/);
});

test("the live coin read: creator and graduation, from the curve account", async () => {
  const { liveCoin } = await import("../src/pump-read.ts");
  const { CURVE } = await import("../src/pump.ts");
  const { getAddressEncoder } = await import("@solana/kit");
  const curve = Buffer.alloc(206);
  Buffer.from(getAddressEncoder().encode(address(user))).copy(curve, 49);
  const fake = (data: Buffer | null, owner = CURVE) => ({ getAccountInfo: () => ({ send: async () => ({ value: data && { owner, data: [data.toString("base64"), "base64"] } }) }) }) as never;
  assert.deepEqual(await liveCoin(fake(curve), mint), { creator: user, complete: false });
  curve[48] = 1;
  assert.deepEqual(await liveCoin(fake(curve), mint), { creator: user, complete: true });
  assert.equal(await liveCoin(fake(null), mint), null);
  assert.equal(await liveCoin(fake(curve, SYSTEM_OWNER), mint), null); // not the curve program's
});
const SYSTEM_OWNER = address("11111111111111111111111111111111");
