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

test("PumpSwap sell: same accounts, order and flags as the captured devnet sell_v2, wrapped around a WSOL account", async () => {
  const { ammOrder } = await import("../src/pump.ts");
  const f = JSON.parse(readFileSync(new URL("fixtures/pumpswap-devnet.json", import.meta.url), "utf8")).sell_v2;
  const a = f.accounts;
  const amm: PumpVenue = {
    feeRecipient: "", buyback: "", ammBuyback: "3BpXnfJaUTiwXnJNe7Ej1rcbzqTTQUvLShZaWazebsVR", // the owner whose wrapped-SOL account the capture names
    markets: [{ symbol: "POOL", mint: a[3].key, program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", pool: a[0].key, tokenProgram: a[9].key, creator: "", amm: { baseVault: a[7].key, quoteVault: a[8].key } }],
  };
  const r: Row = { id: "q1", wallet: a[1].key, market: "POOL", side: "sell", units: "1", limit: "0", limitSol: "0.000000001", notBefore: 1_800_000_000, notAfter: 1_800_000_600, reduceOnly: false };
  const ixs = await ammOrder(r, amm);
  // wsol account, sell, close
  assert.deepEqual(ixs.map((i) => i.programAddress as string), ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"]);
  const swap = ixs[1];
  assert.equal(swap.accounts!.length, a.length);
  swap.accounts!.forEach((acc: any, i: number) => {
    assert.equal(acc.address, a[i].key, `account ${i}`);
    assert.equal(acc.role === 1 || acc.role === 3, a[i].writable, `writable ${i}`);
    assert.equal(acc.role === 2 || acc.role === 3, a[i].signer, `signer ${i}`);
  });
  assert.equal(Buffer.from(swap.data!).subarray(0, 8).toString("hex"), f.data.slice(0, 16));
  assert.equal(swap.data!.length, f.data.length / 2);
  // a buy wraps its worst case, then closes the account; the buyer's own token account is made first
  const buy = await ammOrder({ ...r, side: "buy" }, amm);
  assert.deepEqual(buy.map((i) => i.programAddress as string), ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"]);
  assert.equal(Buffer.from(buy[4].data!).subarray(0, 8).toString("hex"), "b817ee6167c5d33d");
});

test("the review reads a PumpSwap order back, and refuses one with anything extra", async () => {
  const { describePump, pumpDifferences, pumpLines } = await import("../src/pump-review.ts");
  const { getTransferSolInstruction } = await import("@solana-program/system");
  const { compileTransaction, createNoopSigner } = await import("@solana/kit");
  const { guardedMessage } = await import("../src/tx.ts");
  const { ammOrder } = await import("../src/pump.ts");
  const f = JSON.parse(readFileSync(new URL("fixtures/pumpswap-devnet.json", import.meta.url), "utf8")).sell_v2.accounts;
  const amm: PumpVenue = {
    feeRecipient: "", buyback: "", ammBuyback: "3BpXnfJaUTiwXnJNe7Ej1rcbzqTTQUvLShZaWazebsVR",
    markets: [{ symbol: "POOL", mint: f[3].key, program: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", pool: f[0].key, tokenProgram: f[9].key, creator: "", amm: { baseVault: f[7].key, quoteVault: f[8].key } }],
  };
  const r: Row = { id: "q1", wallet: f[1].key, market: "POOL", side: "buy", units: "1000", limit: "0", limitSol: "0.000000001", notBefore: 1_800_000_000, notAfter: 1_800_000_600, reduceOnly: false };
  for (const side of ["buy", "sell"] as const) {
    const row = { ...r, side };
    const view = await describePump(await buildTransaction(row, amm, lifetime), amm);
    assert.deepEqual(pumpDifferences(view, row), [], side);
    assert.equal(view.market, "POOL");
    assert.equal(view.bound, solBound(row));
    assert.deepEqual(pumpDifferences(view, { ...row, units: "2000" }), ["amount", "worst case"], side);
    assert.equal(Object.fromEntries(pumpLines(view, null))[side === "buy" ? "Worst case you pay" : "Worst case you receive"], "0.000001 SOL");
  }
  // a wrap larger than the bound, or an added transfer, is not this order
  const base = await ammOrder(r, amm);
  const owner = createNoopSigner(address(r.wallet));
  const wsolAccount = base[0].accounts![1].address;
  const build = (order: any[]) => compileTransaction(guardedMessage({ owner, lifetime, notBefore: 1n, notAfter: 2n, order, memo: "caltab:q1" }));
  const bigger = [base[0], getTransferSolInstruction({ source: owner, destination: wsolAccount, amount: 2_000_000n }), ...base.slice(2)];
  await assert.rejects(describePump(build([await (await import("../src/once.ts")).onceInstruction(r.wallet, r.id), ...bigger]), amm), /unexpected instructions/);
  const drain = [...base.slice(0, 1), getTransferSolInstruction({ source: owner, destination: address(f[2].key), amount: 1n }), ...base.slice(1)];
  await assert.rejects(describePump(build([await (await import("../src/once.ts")).onceInstruction(r.wallet, r.id), ...drain]), amm), /unexpected instructions/);
});

test("a migrated coin's pool is read at its canonical address, never by listing the program's accounts", async () => {
  const { ammPool } = await import("../src/pump-read.ts");
  const { AMM } = await import("../src/pump.ts");
  const { getAddressEncoder, getProgramDerivedAddress, generateKeyPairSigner } = await import("@solana/kit");
  const enc = getAddressEncoder();
  const [baseVault, quoteVault] = await Promise.all([1, 2].map(async () => (await generateKeyPairSigner()).address));
  const [authority] = await getProgramDerivedAddress({ programAddress: address("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), seeds: [Buffer.from("pool-authority"), enc.encode(address(mint))] });
  const [canonical] = await getProgramDerivedAddress({ programAddress: AMM, seeds: [Buffer.from("pool"), Buffer.alloc(2), enc.encode(authority), enc.encode(address(mint)), enc.encode(address("So11111111111111111111111111111111111111112"))] });
  const pool = Buffer.alloc(301);
  Buffer.from(enc.encode(baseVault)).copy(pool, 139);
  Buffer.from(enc.encode(quoteVault)).copy(pool, 171);
  const asked: string[] = [];
  const rpc = (listing: "refused" | "empty") => ({
    getAccountInfo: (a: string) => ({ send: async () => { asked.push("getAccountInfo"); return { value: a === canonical ? { owner: AMM, data: [pool.toString("base64"), "base64"] } : null }; } }),
    getTokenAccountBalance: (a: string) => ({ send: async () => ({ value: { amount: a === quoteVault ? "85000000000" : "0" } }) }),
    getProgramAccounts: () => ({ send: async () => { asked.push("getProgramAccounts"); if (listing === "refused") throw new Error("Too many accounts requested"); return []; } }),
  }) as never;
  const found = await ammPool(rpc("refused"), mint);
  assert.deepEqual([found!.pool, found!.baseVault, found!.quoteVault, found!.sol], [canonical, baseVault, quoteVault, 85_000_000_000n]);
  assert.ok(!asked.includes("getProgramAccounts"), "listed the program's accounts when the pool address was known");
  // a coin with no canonical pool falls back to the listing; a provider that refuses it means no pool, not a crash
  const none = { getAccountInfo: () => ({ send: async () => ({ value: null }) }), getProgramAccounts: () => ({ send: async () => { throw new Error("Too many accounts requested"); } }) } as never;
  assert.equal(await ammPool(none, mint), null);
});

test("every SOL amount on the page has its dollars beside it, and with no SOL price the SOL stands alone", async () => {
  const { describePump, pumpLines, money } = await import("../src/pump-review.ts");
  const { page } = await import("../src/review.ts");
  const view = await describePump(await buildTransaction(row, venue, lifetime), venue);
  const est = { sol: 62_000n, fee: 700n, feeBps: 125 };
  // SOL at 60 dollars
  const priced = Object.fromEntries(pumpLines(view, est, view.market, 60));
  assert.equal(priced["You give"], "about 0.000062 SOL (about $0.0037), never more than 0.00000005 SOL (about $0.000003)");
  assert.equal(priced["Worst case you pay"], "0.00000005 SOL (about $0.000003)");
  assert.equal(priced["pump.fun fee"], "about 0.0000007 SOL (about $0.000042) (1.25%), already counted above");
  // no price: the SOL alone, as before, with no dollar sign anywhere
  const blind = pumpLines(view, est, view.market, null).map(([, v]) => v).join("\n");
  assert.doesNotMatch(blind, /\$|about \$/);
  assert.match(blind, /about 0\.000062 SOL, never more than 0\.00000005 SOL/);
  // small and large amounts read as people read them
  assert.deepEqual([money(0.0017), money(0.0000017), money(0.1), money(12.3456), money(0)], ["0.0017", "0.0000017", "0.10", "12.35", "0"]);
  // the deposit sentence too: it is a SOL amount on the same page
  const deposited = { ...view, deposit: 1_000_000 };
  const signing = { ...row, mode: "sign" };
  assert.match(await page(signing, deposited as never, [], null, "", null, pumpLines(view, null), null, 60), /0\.001 SOL \(about \$0\.06\) deposit/);
  assert.match(await page(signing, deposited as never, [], null, "", null, pumpLines(view, null), null, null), /0\.001 SOL deposit/);
});

test("every page variant that shows dollars carries 'Data by CoinGecko', linked, once", async () => {
  const { describePump, pumpLines } = await import("../src/pump-review.ts");
  const { page } = await import("../src/review.ts");
  const buy = await describePump(await buildTransaction(row, venue, lifetime), venue);
  const sell = await describePump(await buildTransaction({ ...row, side: "sell" }, venue, lifetime), venue);
  const link = /<a href="https:\/\/www\.coingecko\.com">Data by CoinGecko<\/a>/g;
  const count = (html: string) => (html.match(link) ?? []).length;
  const show = (view: any, advice: any, solUsd: number | null) => page(row, view, [], "solana:x", "", null, pumpLines(view, null, view.market, solUsd), advice, solUsd);
  // a sell has no "Before you buy": the credit stands by itself under the amounts
  assert.equal(count(await show(sell, null, 60)), 1);
  // a buy with the block (known, unknown to CoinGecko, or the check failed) already has its link: no second one
  for (const advice of [{ known: false, say: "x" }, "failed", { known: true, name: "N", symbol: "S", points: [], attribution: "Data by CoinGecko" }]) assert.equal(count(await show(buy, advice, 60)), 1, JSON.stringify(advice));
  // a buy page with dollars but no block still gets it
  assert.equal(count(await show(buy, null, 60)), 1);
  // no dollars on the page, no attribution needed
  assert.equal(count(await show(sell, null, null)), 0);
});
