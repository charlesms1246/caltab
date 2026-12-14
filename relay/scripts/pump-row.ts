// One pump.fun row on devnet, built the way the relay builds it, signed by the throwaway tester key and
// simulated; it is sent only with --send, and only if the simulation passes.
//   node scripts/pump-row.ts <venue file> <symbol> <buy|sell> <tokens> <limit SOL per token> [--send]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createKeyPairSignerFromBytes, getBase64EncodedWireTransaction, partiallySignTransaction, type Transaction } from "@solana/kit";
import { buildTransaction, matchesRow, type Row } from "../src/order.ts";
import { pumpInvalid, solBound } from "../src/pump.ts";
import { patientRpc } from "../src/rpc.ts";
import { devnetOnly } from "./devnet-only.ts";

const [file, symbol, side, units, limitSol, flag] = process.argv.slice(2);
if (!limitSol) throw new Error("usage: pump-row.ts <venue file> <symbol> <buy|sell> <tokens> <limit SOL per token> [--send]");
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com"; // devnet only: checked against devnet's genesis hash below
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const venue = JSON.parse(readFileSync(file, "utf8"));
const owner = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.cache/caltab-keys/tester.json`, "utf8"))));
const now = Math.floor(Date.now() / 1000);
const row: Row = { id: Date.now().toString(16).slice(-12), wallet: owner.address, market: symbol, side: side as "buy" | "sell", units, limit: "0", limitSol, notBefore: now - 30, notAfter: now + 600, reduceOnly: false };
const why = pumpInvalid(row, venue, now);
if (why) throw new Error(why);
const { value } = await rpc.getLatestBlockhash().send();
const tx = await buildTransaction(row, venue, value);
const signed = (await partiallySignTransaction([owner.keyPair], tx)) as Transaction;
const wire = getBase64EncodedWireTransaction(signed);
if (!(await matchesRow(wire, row, venue, value))) throw new Error("the signed bytes are not this row's");
const before = await rpc.getBalance(owner.address).send();
console.log("row", row.id, side, units, symbol, "bound (lamports)", solBound(row).toString());
const sim = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: true, commitment: "confirmed" }).send();
console.log("simulation", sim.value.err ? JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : "ok", "units", sim.value.unitsConsumed?.toString());
if (sim.value.err) console.log((sim.value.logs ?? []).slice(-8).join("\n"));
if (flag === "--send" && !sim.value.err) {
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  for (let i = 0; i < 60; i++) {
    const [s] = (await rpc.getSignatureStatuses([signature]).send()).value;
    if (s?.err) throw new Error(`failed: ${signature}`);
    if (s && s.confirmationStatus !== "processed") break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const after = await rpc.getBalance(owner.address).send();
  console.log("sent", signature, "wallet change (lamports)", (after.value - before.value).toString());
}
