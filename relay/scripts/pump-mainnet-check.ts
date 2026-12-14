// Checks the mainnet venue file against the real program by simulation only: nothing is signed or sent.
// It takes a wallet that just bought a coin on its curve (so it holds SOL), builds this relay's own buy and
// sell for that coin, and simulates them with no signature check and a replaced blockhash.
//   node scripts/pump-mainnet-check.ts <mainnet venue file>
import { readFileSync } from "node:fs";
import { address, compileTransaction, getBase64EncodedWireTransaction } from "@solana/kit";
import { buildTransaction, type Row } from "../src/order.ts";
import { CURVE } from "../src/pump.ts";
import { resolveCoin } from "../src/pump-read.ts";
import { patientRpc } from "../src/rpc.ts";

const file = process.argv[2];
if (!file) throw new Error("usage: pump-mainnet-check.ts <mainnet venue file>");
const url = process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
const rpc = patientRpc(url);
if ((await rpc.getGenesisHash().send()) !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("not mainnet");
const venue = JSON.parse(readFileSync(file, "utf8"));
const BUY = "66063d1201daebea";
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const bs58 = (s: string) => { let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const h = n.toString(16); return Buffer.from(h.length % 2 ? "0" + h : h, "hex"); };

// a recent successful buy on a coin still on its curve
let found: { mint: string; wallet: string } | null = null;
const tried = new Set<string>();
const sigs = (await rpc.getSignaturesForAddress(address(CURVE), { limit: 300 }).send()).filter((s) => !s.err);
for (const s of sigs) {
  const tx: any = await rpc.getTransaction(s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }).send().catch(() => null);
  if (!tx) continue;
  const keys: string[] = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const ix = tx.transaction.message.instructions.find((i: any) => keys[i.programIdIndex] === CURVE && bs58(i.data).subarray(0, 8).toString("hex") === BUY);
  if (!ix) continue;
  const mint = keys[ix.accounts[2]];
  if (tried.has(mint)) continue;
  tried.add(mint);
  if (await resolveCoin(rpc, mint).catch(() => null)) { found = { mint, wallet: keys[ix.accounts[6]] }; break; }
}
if (!found) throw new Error("no recent buy on a coin still on its curve in the last 300 transactions");
const coin = (await resolveCoin(rpc, found.mint, "COIN"))!;
const balance = (await rpc.getBalance(address(found.wallet)).send()).value;
console.log("coin", found.mint, "token program", coin.tokenProgram, "wallet holds (lamports)", balance.toString());

const now = Math.floor(Date.now() / 1000);
let failed = 0;
for (const side of ["buy", "sell"] as const) {
  // a tiny order with a loose bound: a buy may cost up to 0.001 SOL, a sell of tokens the wallet may not hold is expected to fail on balance
  const row: Row = { id: "mainnetcheck", wallet: found.wallet, market: "COIN", side, units: "1000", limit: "0", limitSol: side === "buy" ? "0.000001" : "0.000000000001", notBefore: now - 30, notAfter: now + 600, reduceOnly: false };
  const { value } = await rpc.getLatestBlockhash().send();
  const tx = await buildTransaction(row, { ...venue, markets: [coin] }, value);
  const sim = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx as never), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
  const err = sim.value.err ? JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? String(v) : v)) : null;
  console.log(side, err ? `FAILED ${err}` : `ok, ${sim.value.unitsConsumed} compute units`);
  if (err) { failed++; console.log((sim.value.logs ?? []).slice(-6).join("\n")); }
}
process.exit(failed ? 1 : 0);
