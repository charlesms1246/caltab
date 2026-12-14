import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { getTransferSolInstruction } from "@solana-program/system";
import { address, appendTransactionMessageInstruction, compileTransaction, createNoopSigner, decompileTransactionMessage, getCompiledTransactionMessageDecoder } from "@solana/kit";
import { buildTransaction, matchesRow, wire, type Row, type Venue } from "../src/order.ts";
import { describe, differences, page } from "../src/review.ts";
import { relay } from "../src/server.ts";
import { onceAddress } from "../src/once.ts";

const venue: Venue = JSON.parse(readFileSync(new URL("fixtures/venue.json", import.meta.url), "utf8"));
const wallet = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";
const now = Math.floor(Date.now() / 1000);
const row: Row = { id: "0123456789ab", wallet, market: "SOL", side: "sell", units: "2.5", limit: "58.755", notBefore: now - 60, notAfter: now + 600, reduceOnly: true };
const life = { blockhash: "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4", lastValidBlockHeight: 1n };
const tick = 0.01;

test("the decoder reads back every row, on every market", async () => {
  for (const m of venue.markets) {
    const r = { ...row, market: m.symbol, units: String(100 / 10 ** m.baseLotsDecimals) };
    for (const lifetime of [life, { nonceAccount: address("SysvarC1ock11111111111111111111111111111111"), nonce: life.blockhash }])
      assert.deepEqual(differences(await describe(await buildTransaction(r, venue, lifetime), venue), r, (m.tickSize * 10 ** m.baseLotsDecimals) / 1e6), [], m.symbol);
  }
});

test("a different order is named, and gets no wallet link", async () => {
  const view = await describe(await buildTransaction({ ...row, units: "25", side: "buy" }, venue, life), venue);
  const problems = differences(view, row, tick);
  assert.deepEqual(problems, ["side", "units", "limit"]);
  const html = await page(row, view, problems, "solana:x", "");
  assert.match(html, /Do not sign/);
  assert.doesNotMatch(html, /Open in wallet|<svg/);
});

test("an added transfer is not read as an order", async () => {
  const compiled = getCompiledTransactionMessageDecoder().decode((await buildTransaction(row, venue, life)).messageBytes);
  const drain = appendTransactionMessageInstruction(
    getTransferSolInstruction({ source: createNoopSigner(address(wallet)), destination: address(venue.exchange.perpAssetMap), amount: 1n }),
    decompileTransactionMessage(compiled, { lastValidBlockHeight: 1n }),
  );
  await assert.rejects(describe(compileTransaction(drain), venue), /unexpected instructions/);
});

test("link, page and Solana Pay request", async () => {
  const server = relay("t".repeat(32), async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, blockhash: async () => life, publicUrl: "https://relay.example" }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const put = await fetch(`${base}/v1/rows/${row.id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${"t".repeat(32)}` },
    body: JSON.stringify({ wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.755, notBefore: row.notBefore * 1000, notAfter: row.notAfter * 1000, mode: "sign", reduceOnly: true }),
  });
  const k = new URL(((await put.json()) as { link: string }).link).searchParams.get("k");

  const res = await fetch(`${base}/r/${row.id}?k=${k}`);
  assert.match(res.headers.get("content-security-policy")!, /^default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src data:/);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  const html = await res.text();
  assert.match(html, /Open in wallet/);
  assert.match(html, /<svg/);
  assert.equal((await fetch(`${base}/r/${row.id}?k=${"A".repeat(43)}`)).status, 404);

  const pay = `${base}/pay/${row.id}?k=${k}`;
  assert.deepEqual(await (await fetch(pay)).json(), { label: "Caltab testnet", icon: "https://relay.example/icon.svg" });
  const post = async (account: string) => {
    const res = await fetch(pay, { method: "POST", body: JSON.stringify({ account }) });
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: (await res.json()) as any };
  };
  const good = await post(wallet);
  assert.equal(good.cors, "*");
  assert.ok(await matchesRow(good.body.transaction, row, venue, life));
  assert.equal((await post(venue.exchange.perpAssetMap)).status, 400);
  server.close();
});

test("the review page has one signing button, to the signing page, and no wallet-specific links", async () => {
  const view = await describe(await buildTransaction(row, venue, life), venue);
  const html = await page(row, view, [], null, "", "https://relay.example/sign/0123456789ab?k=abc");
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ["https://relay.example/sign/0123456789ab?k=abc"]);
  assert.doesNotMatch(await page(row, view, ["units"], null, "", "https://relay.example/sign/x"), /Use a wallet|Sign in your wallet/);
});

test("signing opens by the chain's clock, which trails", async () => {
  const start = Math.floor(Date.now() / 1000) - 2;
  let chain = start - 1;
  const server = relay("t".repeat(32), async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, blockhash: async () => life, chainTime: async () => chain }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const put = await fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: { authorization: `Bearer ${"t".repeat(32)}` }, body: JSON.stringify({ wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.755, notBefore: start * 1000, notAfter: (start + 600) * 1000, mode: "sign", reduceOnly: true }) });
  const k = new URL(((await put.json()) as { link: string }).link).searchParams.get("k");
  const post = () => fetch(`${base}/pay/${row.id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) });
  assert.equal((await post()).status, 409);
  assert.doesNotMatch(await (await fetch(`${base}/r/${row.id}?k=${k}`)).text(), /Open in wallet/);
  chain = start;
  assert.equal((await post()).status, 200);
  server.close();
});

test("after a transaction is offered, the row cannot be changed or removed under it", async () => {
  const token = "t".repeat(32);
  const server = relay(token, async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, blockhash: async () => life }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${token}` };
  const body = { wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.75, notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000, mode: "sign", reduceOnly: true };
  const put = (change = {}) => fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: auth, body: JSON.stringify({ ...body, ...change }) });
  const k = new URL(((await (await put()).json()) as { link: string }).link).searchParams.get("k");
  assert.equal((await put({ units: 1 })).status, 200);
  assert.equal((await fetch(`${base}/pay/${row.id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) })).status, 200);
  assert.equal((await put({ units: 5 })).status, 409);
  assert.equal((await put({ units: 1 })).status, 200); // the same row again is fine
  assert.equal((await fetch(`${base}/v1/rows/${row.id}`, { method: "DELETE", headers: auth })).status, 409);
  server.close();
});

test("a row's pages are rate limited, and only its key counts", async () => {
  const token = "t".repeat(32);
  const server = relay(token, async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, rowLimit: 3 }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const put = await fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.75, notBefore: Date.now() + 60_000, notAfter: Date.now() + 600_000, mode: "sign", reduceOnly: true }) });
  const k = new URL(((await put.json()) as { link: string }).link).searchParams.get("k");
  const get = async (key: string) => (await fetch(`${base}/r/${row.id}?k=${key}`)).status;
  for (let i = 0; i < 10; i++) assert.equal(await get("x".repeat(43)), 404);
  // counted by clock minute: with seven, one side of a minute change is still over the limit
  const answers: number[] = [];
  for (let i = 0; i < 7; i++) answers.push(await get(k!));
  assert.deepEqual([answers.slice(0, 3), answers.includes(429)], [[200, 200, 200], true]);
  server.close();
});

test("an edit that arrives while a transaction is being built wins, and no bytes are offered", async () => {
  const token = "t".repeat(32);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let building!: () => void;
  const started = new Promise<void>((r) => (building = r));
  const server = relay(token, async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, blockhash: async () => (building(), await held, life) }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const body = { wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.75, notBefore: Date.now() - 60_000, notAfter: Date.now() + 600_000, mode: "sign", reduceOnly: true };
  const put = (change = {}) => fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...body, ...change }) });
  const k = new URL(((await (await put()).json()) as { link: string }).link).searchParams.get("k");
  const paying = fetch(`${base}/pay/${row.id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: wallet }) });
  await started;
  assert.equal((await put({ wallet: "11111111111111111111111111111112" })).status, 200);
  release();
  const answer = await paying;
  assert.equal(answer.status, 409);
  assert.equal(((await answer.json()) as { transaction?: string }).transaction, undefined);
  server.close();
});

test("the review page says what deposit a sign-at-time order takes and when it returns", async () => {
  const view = await describe(await buildTransaction(row, venue, life), venue);
  const html = await page({ ...row, mode: "sign" }, view, [], "solana:x", "");
  assert.match(html, /0\.001 SOL deposit/);
  assert.ok(html.includes(new Date((row.notAfter + 60) * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC")));
  const durable = await describe(await buildTransaction(row, venue, { nonceAccount: address("SysvarC1ock11111111111111111111111111111111"), nonce: life.blockhash }), venue);
  assert.doesNotMatch(await page(row, durable, [], null, ""), /SOL deposit/);
  // a pre-signed row is previewed with the same blockhash transaction, but never takes that deposit
  assert.doesNotMatch(await page({ ...row, mode: "presigned" }, view, [], null, ""), /SOL deposit/);
  const server = relay("t".repeat(32), async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, blockhash: async () => life }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const put = await fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: { authorization: `Bearer ${"t".repeat(32)}` }, body: JSON.stringify({ wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.755, notBefore: Date.now() + 60_000, notAfter: Date.now() + 600_000, mode: "presigned", reduceOnly: true }) });
  const link = new URL(((await put.json()) as { link: string }).link);
  assert.doesNotMatch(await (await fetch(`${base}${link.pathname}${link.search}`)).text(), /SOL deposit/);
  server.close();
});

test("a deposit is offered back only after the row is closed to re-arming", async () => {
  const token = "t".repeat(32);
  const rpc: any = {
    getBalance: () => ({ send: async () => ({ value: 1_000_000n }) }),
    getSignaturesForAddress: () => ({ send: async () => [] }), // the fill cannot be found
    getLatestBlockhash: () => ({ send: async () => ({ value: life }) }),
  };
  const server = relay(token, async () => ({ markets: [{ symbol: "SOL", mark_price: 58.75 }] }), { testVenue: venue, rpc }).listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${token}` };
  const now = Math.floor(Date.now() / 1000);
  const body = { wallet, market: "SOL", side: "sell", units: 2.5, limitPrice: 58.75, notBefore: (now - 1000) * 1000, notAfter: (now + 600) * 1000, mode: "sign", reduceOnly: true };
  const put = (change = {}) => fetch(`${base}/v1/rows/${row.id}`, { method: "PUT", headers: auth, body: JSON.stringify({ ...body, ...change }) });
  const k = new URL(((await (await put()).json()) as { link: string }).link).searchParams.get("k");
  server.rows.save(row.id, "pending", { notBefore: now - 1000, notAfter: now - 120 }); // its window has passed
  const ask = async () => (await (await fetch(`${base}/sign/${row.id}/step?k=${k}`)).json()) as { step: string };
  // a transaction handed to a wallet moments ago may still land
  server.rows.offered(row.id, server.rows.get(row.id)!.v);
  assert.equal((await ask()).step, "done");
  server.rows.save(row.id, "pending", { offeredUntil: Date.now() - 1 });
  const step = await ask();
  assert.equal(step.step, "refund");
  assert.equal(server.rows.get(row.id)!.ran, true);
  const [listed] = server.rows.list() as any[];
  assert.equal(listed.ran, true);
  assert.equal(listed.account, await onceAddress(wallet, row.id));
  assert.equal((await put()).status, 409);
  server.close();
});

test("pages are set in Inter, served by the relay itself", async () => {
  const server = relay("t".repeat(32), async () => ({ markets: [] }), {}).listen(0);
  const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/inter.woff2`);
  assert.deepEqual([res.status, res.headers.get("content-type"), Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString()], [200, "font/woff2", "wOF2"]);
  server.close();
});
