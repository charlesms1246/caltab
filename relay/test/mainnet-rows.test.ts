import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { address, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { CURVE, type PumpVenue } from "../src/pump.ts";
import { rowStore } from "../src/rows.ts";
import { relay } from "../src/server.ts";
import { mainnetVenue, tick } from "../src/watch.ts";

const SOL = "So11111111111111111111111111111111111111112";
const mint = (await generateKeyPairSigner()).address;
const creator = (await generateKeyPairSigner()).address;
const wallet = (await generateKeyPairSigner()).address;
process.env.COINGECKO_API_KEY = "test";
const real = globalThis.fetch;
// CoinGecko: SOL is 100 USD and the coin is 4e-7 USD; every other call, including to the relay under test, is real
globalThis.fetch = (async (url: any, init?: any) =>
  String(url).includes("/token_price/") ? new Response(JSON.stringify({ data: { attributes: { token_prices: { [SOL]: "100", [mint]: "4e-7" } } } })) : real(url, init)) as typeof fetch;

const phoenix = JSON.parse(readFileSync(new URL("fixtures/venue.json", import.meta.url), "utf8"));
const fx = JSON.parse(readFileSync(new URL("fixtures/pump-devnet.json", import.meta.url), "utf8"));
const main: PumpVenue = { feeRecipient: fx.buy.accounts[1].key, buyback: fx.buy.accounts[17].key, markets: [] };
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const token = "t".repeat(32);

// a mainnet connection that answers only what a read needs, and says what it was asked
function chain(calls: string[], onCurve = true) {
  const curve = Buffer.alloc(206);
  Buffer.from(getAddressEncoder().encode(address(creator))).copy(curve, 49);
  const account = (owner: string, data = Buffer.alloc(82)) => ({ value: { owner, data: [data.toString("base64"), "base64"] } });
  return new Proxy({}, {
    get: (_, method: string) => (...args: any[]) => ({
      send: async () => {
        calls.push(method);
        if (method === "getLatestBlockhash") return { value: life };
        if (method === "getAccountInfo") return String(args[0]) === mint ? account("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") : onCurve ? account(CURVE, curve) : { value: null };
        if (method === "getSignaturesForAddress") return [];
        if (method === "getBalance") return { value: 0n };
        throw new Error(`unexpected ${method}`);
      },
    }),
  }) as never;
}

async function put(base: string, id: string, body: object) {
  const start = Date.now();
  const res = await fetch(`${base}/v1/rows/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ wallet, market: mint, side: "buy", units: 1000, limitPrice: 4.1e-7, notBefore: start - 120_000, notAfter: start + 600_000, mode: "sign", reduceOnly: false, network: "mainnet", ...body }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

test("mainnet rows: the gate, the mode, the coin, the CoinGecko 10% check, and a row's network never changes", async () => {
  const calls: string[] = [];
  const shut = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, blockhash: async () => life, mainnetRpc: chain(calls) }).listen(0);
  const open = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, blockhash: async () => life, pumpMainnet: main, mainnetRpc: chain(calls), publicUrl: "https://relay.example" }).listen(0);
  const at = (s: any) => `http://127.0.0.1:${s.address().port}`;
  try {
    const closed = await put(at(shut), "0123456789ab", {});
    assert.deepEqual([closed.status, closed.body.error], [409, "mainnet isn't open yet"]);

    assert.match((await put(at(open), "0123456789ac", { mode: "presigned" })).body.error, /sign each order in your wallet/);
    assert.match((await put(at(open), "0123456789ac", { market: "SOL" })).body.error, /by its address/);
    // 4.1e-7 is within 10% of 4e-7
    const ok = await put(at(open), "0123456789ad", {});
    assert.equal(ok.status, 200, ok.body.error);
    // 5e-7 is 25% above, 3e-7 is 25% below
    for (const limitPrice of [5e-7, 3e-7]) assert.match((await put(at(open), "0123456789ae", { limitPrice })).body.error, /CoinGecko's price is far from your limit, so we won't send this/);
    // a coin with neither a curve nor a pool can't be ordered
    const gone = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, pumpMainnet: main, mainnetRpc: chain(calls, false) }).listen(0);
    assert.match((await put(at(gone), "0123456789af", {})).body.error, /can't find where this coin trades/);
    gone.close();
    // the same row on devnet is a different row: its network can't be changed after it was accepted
    assert.match((await put(at(open), "0123456789ad", { network: "devnet" })).body.error, /network can't change/);

    // the review page reads mainnet, says so, and warns the order is real
    const k = new URL(ok.body.link).searchParams.get("k");
    calls.length = 0;
    const html = await (await fetch(`${at(open)}/r/0123456789ad?k=${k}`)).text();
    assert.match(html, /Mainnet: real money/);
    assert.match(html, /Worst case you pay<\/th><td>0\.0000041 SOL/); // 1,000 tokens at 4.1e-9 SOL each
    assert.doesNotMatch(html, /Do not sign/);
    assert.ok(calls.includes("getLatestBlockhash") && calls.includes("getAccountInfo"), "prepared with the mainnet connection");
  } finally {
    shut.close();
    open.close();
  }
});

test("the devnet pass never looks up a mainnet row or marks it missed; the mainnet pass does, with its own connection", async () => {
  const rows = rowStore(":memory:", "k".repeat(32), "https://relay.example", 2);
  const coin = { symbol: mint, mint, program: CURVE as string, pool: "11111111111111111111111111111111", tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", creator };
  const start = Date.now();
  const body = { wallet, market: mint, side: "buy", units: 1000, limitPrice: 4.1e-7, notBefore: start - 120_000, notAfter: start + 600_000, mode: "sign", reduceOnly: false, network: "mainnet" };
  rows.put("0123456789ab", body, phoenix, () => 0, undefined, false, {}, { venue: { ...main, markets: [coin] }, solUsd: 100 });
  const later = Math.floor(start / 1000) + 10_000; // long after the window and its grace
  const devnetCalls: string[] = [];
  const mainnetCalls: string[] = [];

  await tick(rows, chain(devnetCalls), phoenix, later, true);
  assert.deepEqual(devnetCalls, [], "the devnet pass asked the chain about a mainnet row");
  assert.equal(rows.get("0123456789ab")!.status, "pending");

  await tick(rows, chain(mainnetCalls), mainnetVenue(main), later, true, null, "mainnet");
  assert.ok(mainnetCalls.includes("getSignaturesForAddress"), "the mainnet pass looked for the fill");
  assert.equal(rows.get("0123456789ab")!.status, "missed"); // nothing landed on mainnet, and only now is it called missed
});

test("the creator changes after accept: the fill is still read, whichever creator the order was built with", async () => {
  const { buildTransaction } = await import("../src/order.ts");
  const { bondingCurve } = await import("../src/pump.ts");
  const { compileTransaction: _c, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const other = (await generateKeyPairSigner()).address;
  const coinA = { symbol: mint, mint, program: CURVE as string, pool: await bondingCurve(mint), tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", creator };
  const coinB = { ...coinA, creator: other };

  for (const [builtWith, label, id] of [[coinB, "built after the change", "0123456789ab"], [coinA, "built before the change", "0123456789ac"]] as const) {
    const rows = rowStore(":memory:", "k".repeat(32), "https://relay.example", 2);
    const start = Date.now();
    const body = { wallet, market: mint, side: "buy", units: 1000, limitPrice: 4.1e-7, notBefore: start - 120_000, notAfter: start + 600_000, mode: "sign", reduceOnly: false, network: "mainnet" };
    rows.put(id, body, phoenix, () => 0, undefined, false, {}, { venue: { ...main, markets: [coinA] }, solUsd: 100 });
    const row = rows.get(id)!;
    assert.equal(row.coin!.creator, creator);

    // the order that landed, built with `builtWith`; the chain now says the creator is `other`
    const tx = await buildTransaction(row, { ...main, markets: [builtWith] }, life);
    const keys = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts.map(String);
    const pre = keys.map(() => 0);
    const post = keys.map((k) => (k === coinA.pool ? 5000 : 0));
    const sig = (id.endsWith("b") ? "5" : "6").repeat(87);
    const rpc = new Proxy({}, {
      get: (_, method: string) => (...args: any[]) => ({
        send: async () => {
          if (method === "getAccountInfo") {
            const data = Buffer.alloc(206);
            Buffer.from(getAddressEncoder().encode(address(other))).copy(data, 49);
            return { value: { owner: CURVE, data: [data.toString("base64"), "base64"] } };
          }
          if (method === "getSignaturesForAddress") return [{ signature: sig, blockTime: BigInt(Math.floor(start / 1000)), memo: `[22] caltab:${id}`, err: null }];
          if (method === "getTransaction") return { blockTime: BigInt(Math.floor(start / 1000)), meta: { err: null, preBalances: pre, postBalances: post, logMessages: [] }, transaction: [getBase64EncodedWireTransaction(tx), "base64"] };
          throw new Error(`unexpected ${method}`);
        },
      }),
    }) as never;

    await tick(rows, rpc, mainnetVenue(main), Math.floor(start / 1000) + 30, true, null, "mainnet");
    const after = rows.get(id)!;
    assert.equal(after.status, "filled", label);
    assert.equal(after.fill!.price, 5e-9, label); // 5000 lamports over 1000 tokens
    assert.equal(after.fill!.currency, "SOL");
    assert.ok(!after.fill!.url!.includes("cluster"), "a mainnet explorer link"); 
    // the row keeps the coin its fill was read against
    assert.equal(after.coin!.creator, builtWith.creator, label);
  }
});

test("opening a mainnet row's page keeps the coin as the page builds it, even when the creator changed", async () => {
  const other = (await generateKeyPairSigner()).address;
  const base = chain([]) as any;
  let creatorNow = creator;
  // the chain is the usual fake, except the curve names whoever is creator right now
  const rpc = new Proxy({}, { get: (_, m: string) => (...a: any[]) => ({ send: async () => {
    if (m === "getAccountInfo" && String(a[0]) !== mint) {
      const d = Buffer.alloc(206);
      Buffer.from(getAddressEncoder().encode(address(creatorNow))).copy(d, 49);
      return { value: { owner: CURVE, data: [d.toString("base64"), "base64"] } };
    }
    return base[m](...a).send();
  } }) }) as never;
  const live = relay(token, async () => ({ markets: [] }), { testVenue: phoenix, pumpMainnet: main, mainnetRpc: rpc, publicUrl: "https://relay.example" }).listen(0);
  const at = `http://127.0.0.1:${(live.address() as any).port}`;
  try {
    const ok = await put(at, "0123456789ad", {});
    assert.equal(ok.status, 200, ok.body.error);
    assert.equal(live.rows.get("0123456789ad")!.coin!.creator, creator);
    creatorNow = other; // the creator changes after the row was accepted
    const html = await (await fetch(`${at}/r/0123456789ad?k=${new URL(ok.body.link).searchParams.get("k")}`)).text();
    assert.doesNotMatch(html, /Do not sign/);
    assert.equal(live.rows.get("0123456789ad")!.coin!.creator, other, "the row now holds the coin the page built");
  } finally {
    live.close();
  }
});

test("a PumpSwap fill is read from the pool's SOL vault and the buyback share", async () => {
  const { buildTransaction } = await import("../src/order.ts");
  const { AMM, tokenAccount } = await import("../src/pump.ts");
  const { getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder } = await import("@solana/kit");
  const [pool, baseVault, quoteVault, owner] = await Promise.all([1, 2, 3, 4].map(async () => (await generateKeyPairSigner()).address));
  const coin = { symbol: mint, mint, program: AMM as string, pool, tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", creator: "", amm: { baseVault, quoteVault } };
  const venue = { ...main, ammBuyback: owner, markets: [coin] };
  const buybackAta = await tokenAccount(owner, SOL, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  for (const [side, id, vaultChange, shown] of [["buy", "0123456789ab", 175_310, 175_471], ["sell", "0123456789ac", -171_297, 171_136]] as const) {
    const rows = rowStore(":memory:", "k".repeat(32), "https://relay.example", 2);
    const start = Date.now();
    rows.put(id, { wallet, market: mint, side, units: 1000, limitPrice: 4.1e-7, notBefore: start - 120_000, notAfter: start + 600_000, mode: "sign", reduceOnly: false, network: "mainnet" }, phoenix, () => 0, undefined, false, {}, { venue, solUsd: 100 });
    const tx = await buildTransaction(rows.get(id)!, venue, life);
    const keys = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).staticAccounts.map(String);
    const post = keys.map((k) => (k === quoteVault ? vaultChange : k === buybackAta ? 161 : 0));
    const sig = (side === "buy" ? "7" : "8").repeat(87);
    const rpc = new Proxy({}, { get: (_, method: string) => () => ({ send: async () => {
      if (method === "getSignaturesForAddress") return [{ signature: sig, blockTime: BigInt(Math.floor(start / 1000)), memo: `[22] caltab:${id}`, err: null }];
      if (method === "getTransaction") return { blockTime: BigInt(Math.floor(start / 1000)), meta: { err: null, preBalances: keys.map(() => 0), postBalances: post, logMessages: [] }, transaction: [getBase64EncodedWireTransaction(tx), "base64"] };
      throw new Error(`unexpected ${method}`);
    } }) }) as never;
    await tick(rows, rpc, mainnetVenue(venue), Math.floor(start / 1000) + 30, true, null, "mainnet");
    const fill = rows.get(id)!.fill!;
    assert.ok(fill, side);
    // a buyer paid the vault plus the buyback share; a seller got the vault's outflow less it
    assert.equal(fill.price, shown / 1e9 / 1000, side);
    assert.equal(fill.fee, 161e-9);
    assert.equal(fill.currency, "SOL");
  }
});

test("/v1/state?network=mainnet&markets=<mint>: a coin named by its mint is resolved on mainnet and priced by CoinGecko, listed or not", async () => {
  const get = async (path: string) => (path.includes("exchange/markets") ? [] : { markets: [] });
  // mainnet's gate is shut (no PUMP_MAINNET_FILE): reading a coin does not need it
  const server = relay(token, get, { testVenue: phoenix, mainnetRpc: chain([]) }).listen(0);
  const gone = relay(token, get, { testVenue: phoenix, mainnetRpc: chain([], false) }).listen(0);
  const at = (s: any) => `http://127.0.0.1:${s.address().port}`;
  const read = async (s: any, ask: string) => ((await (await fetch(`${at(s)}/v1/state?network=mainnet&markets=${ask}`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).markets;
  try {
    const m = (await read(server, mint))[mint];
    assert.equal(m.venue, "pump");
    assert.equal(m.mint, mint);
    assert.equal(m.mark, 4e-7); // CoinGecko's price by mint
    assert.equal(m.lotSize, 1);
    assert.ok(Math.abs(m.tickSizeUsd - 1e-10) < 1e-20);
    assert.equal(m.fundingIntervalSeconds, null);
    // a mint with no curve and no pool is not served: the worker's plain refusal covers it
    assert.deepEqual(Object.keys(await read(gone, mint)), []);
    // a word that is not a mint is never looked up
    assert.deepEqual(Object.keys(await read(server, "SOL,notamint")), []);
  } finally {
    server.close();
    gone.close();
  }
});
