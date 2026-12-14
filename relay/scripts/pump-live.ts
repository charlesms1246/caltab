// The order flow against a deployed relay, signed by the throwaway tester key on devnet. The relay's owner token
// comes from RELAY_TOKEN in the environment and is never printed.
//   RELAY_TOKEN=... node --env-file=.env scripts/pump-live.ts buy <relay url> <symbol> <tokens>
//   RELAY_TOKEN=... node --env-file=.env scripts/pump-live.ts refund <relay url> <state file>
// `buy` puts a row with a 5-minute window, asks for the wallet's transaction, signs and sends it, then times how long the
// relay's own watcher takes to read the fill, and checks the receipt. `refund` waits out the window and gets the deposit
// back through the row's own signing page.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { address, createKeyPairSignerFromBytes, getBase64EncodedWireTransaction, getBase64Encoder, getTransactionDecoder, partiallySignTransaction, type Transaction } from "@solana/kit";
import { onceAddress } from "../src/once.ts";
import { patientRpc } from "../src/rpc.ts";
import { plan } from "../src/steps.ts";
import { devnetOnly } from "./devnet-only.ts";

const [cmd, base, arg1, arg2] = process.argv.slice(2);
if (!["buy", "refund"].includes(cmd) || !base || !arg1) throw new Error("usage: pump-live.ts buy <relay url> <symbol> <tokens> | refund <relay url> <state file>");
const token = process.env.RELAY_TOKEN;
if (!token) throw new Error("set RELAY_TOKEN");
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com"; // devnet only: checked against devnet's genesis hash
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const owner = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.cache/caltab-keys/tester.json`, "utf8"))));
const auth = { authorization: `Bearer ${token}` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(base.replace(/\/$/, "") + path, { ...init, headers: { ...(init.headers ?? {}), "content-type": "application/json" } });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path.split("?")[0]} -> ${res.status} ${body.error ?? ""}`);
  return body;
};
const balance = async (a: string) => (await rpc.getBalance(address(a)).send()).value;
const confirmed = async (signature: string) => {
  for (let i = 0; i < 60; i++) {
    const [s] = (await rpc.getSignatureStatuses([signature as never]).send()).value;
    if (s?.err) throw new Error(`failed on chain: ${signature}`);
    if (s && s.confirmationStatus !== "processed") return;
    await sleep(500);
  }
  throw new Error(`not confirmed: ${signature}`);
};
const sign = async (b64: string) => getBase64EncodedWireTransaction((await partiallySignTransaction([owner.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(b64)))) as Transaction);

if (cmd === "buy") {
  const [symbol, tokens] = [arg1, Number(arg2)];
  const t0 = Date.now();
  const state = await call("/v1/state?network=testnet", { headers: auth });
  const mark = state.markets?.[symbol]?.mark;
  if (!(mark > 0)) throw new Error(`the relay prices no ${symbol}`);
  // a loose worst case: up to 3 times the pool's price, fee included
  const limitPrice = Number((mark * 3).toPrecision(6));
  const id = t0.toString(16).padStart(12, "0").slice(-12);
  const put = await call(`/v1/rows/${id}`, { method: "PUT", headers: auth, body: JSON.stringify({ wallet: owner.address, market: symbol, side: "buy", units: tokens, limitPrice, notBefore: t0 - 5_000, notAfter: t0 + 300_000, mode: "sign", reduceOnly: false }) });
  const k = new URL(put.link).searchParams.get("k")!;
  console.log(`1 PUT ${symbol} buy ${tokens}: row ${id}, ${put.status}, mark ${mark} USD, limit ${limitPrice} USD (${Date.now() - t0} ms)`);
  const page = await (await fetch(`${base.replace(/\/$/, "")}/r/${id}?k=${k}`)).text();
  console.log("2 review page on the relay: no 'Do not sign':", !/Do not sign/.test(page), "| worst-case line:", /Worst case you pay/.test(page), "| dollars beside SOL:", /\(about \$/.test(page), "| before-you-buy:", /Before you buy/.test(page));
  const tPay = Date.now();
  const pay = await call(`/pay/${id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: owner.address }) });
  console.log(`3 /pay answered in ${Date.now() - tPay} ms: ${pay.message}`);
  const wire = await sign(pay.transaction);
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  await confirmed(signature);
  const tConfirmed = Date.now();
  console.log(`4 sent and confirmed in ${tConfirmed - tPay} ms from /pay: ${signature}`);
  let row: any;
  for (let i = 0; i < 150; i++) {
    row = ((await call("/v1/rows", { headers: auth })).rows as any[]).find((r) => r.id === id);
    if (row && ["filled", "missed", "cancelled"].includes(row.status)) break;
    await sleep(2000);
  }
  console.log(`5 the relay's watcher: status ${row?.status} ${((Date.now() - tConfirmed) / 1000).toFixed(1)} s after confirmation; fill ${JSON.stringify(row?.fill)}`);
  const audit = await call(`/v1/rows/${id}/audit`, { headers: auth }).catch((e) => ({ error: e.message }));
  console.log("6 audit:", JSON.stringify({ matches: audit.matches, memo: audit.memo, order: audit.order, error: audit.error }));
  const receipts: any = await call("/v1/receipts", { headers: auth }).catch((e) => ({ error: e.message }));
  const mine = (receipts.receipts ?? []).find((r: any) => r.id === id || r.rowId === id);
  console.log("7 receipts:", receipts.error ?? JSON.stringify(mine ?? { count: (receipts.receipts ?? []).length, thisRow: "not listed" }));
  writeFileSync(`/tmp/pump-live-${id}.json`, JSON.stringify({ id, k, notAfter: Math.floor((t0 + 300_000) / 1000) }), { mode: 0o600 });
  console.log(`state saved for the refund: /tmp/pump-live-${id}.json`);
} else {
  const { id, k, notAfter } = JSON.parse(readFileSync(arg1, "utf8"));
  // the relay offers the deposit back a minute after the window
  const ready = (notAfter + 60) * 1000 + 15_000;
  if (Date.now() < ready) console.log(`waiting ${Math.ceil((ready - Date.now()) / 1000)} s for the window and the minute after it`);
  while (Date.now() < ready) await sleep(2000);
  const account = await onceAddress(owner.address, id);
  const [heldBefore, walletBefore] = [await balance(account), await balance(owner.address)];
  console.log(`row ${id}: the run-once account holds ${heldBefore} lamports`);
  const step = await call(`/sign/${id}/step?k=${k}`);
  console.log(`1 the signing page says the next step is: ${step.step}${step.lamports ? ` (returns ${step.lamports} lamports)` : ""}`);
  if (step.step !== "refund") throw new Error(`expected a refund step, got ${step.step}`);
  const { bytes, problems, lines } = await plan(step);
  if (!bytes) throw new Error(`the page's own checks refused it: ${problems.join("; ")}`);
  console.log("2 what the page shows the wallet:", lines.map(([a, , c]) => `${a}: ${c}`).join(" | "));
  const signed = getBase64EncodedWireTransaction((await partiallySignTransaction([owner.keyPair], { messageBytes: bytes as never, signatures: { [owner.address]: null } } as never)) as Transaction);
  const t = Date.now();
  const out = await call(`/sign/${id}?k=${k}`, { method: "POST", body: JSON.stringify({ transaction: signed, blockhash: step.blockhash, lastValidBlockHeight: step.lastValidBlockHeight }) });
  await confirmed(out.signature);
  console.log(`3 the relay sent it; confirmed ${Date.now() - t} ms later: ${out.signature}`);
  console.log(`4 the run-once account now holds ${await balance(account)}; wallet change ${((await balance(owner.address)) - walletBefore).toString()} lamports`);
  const again = await call(`/sign/${id}/step?k=${k}`);
  console.log(`5 the page afterwards says: ${again.step}`);
}
