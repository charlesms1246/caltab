// Returns the run-once deposits the tester holds for finished devnet rows, to the tester. Only the account that
// made them can: the refund is signed by the throwaway tester key. Rows are named by id; one with no deposit left is skipped.
//   node --env-file=.env scripts/pump-refund.ts <row id>...
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { address, appendTransactionMessageInstructions, compileTransaction, createKeyPairSignerFromBytes, createTransactionMessage, getBase64EncodedWireTransaction, partiallySignTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Transaction } from "@solana/kit";
import { onceAddress, refundInstruction } from "../src/once.ts";
import { patientRpc } from "../src/rpc.ts";
import { devnetOnly } from "./devnet-only.ts";

const ids = process.argv.slice(2);
if (!ids.length) throw new Error("usage: pump-refund.ts <row id>...");
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com"; // devnet only: checked against devnet's genesis hash below
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const owner = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.cache/caltab-keys/tester.json`, "utf8"))));
const balance = async (a: string) => (await rpc.getBalance(address(a)).send()).value;

const before = await balance(owner.address);
const instructions = [];
for (const id of ids) {
  const account = await onceAddress(owner.address, id);
  const held = await balance(account);
  console.log(id, account, "holds", held.toString(), "lamports");
  if (held > 0n) instructions.push(await refundInstruction(owner.address, id, held));
}
if (!instructions.length) {
  console.log("nothing to refund");
  process.exit(0);
}
const { value } = await rpc.getLatestBlockhash().send();
const message = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(owner.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(value, m), (m) => appendTransactionMessageInstructions(instructions, m));
const wire = getBase64EncodedWireTransaction((await partiallySignTransaction([owner.keyPair], compileTransaction(message))) as Transaction);
const sim = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: true }).send();
if (sim.value.err) throw new Error(`the refund would fail: ${JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
const signature = await rpc.sendTransaction(wire, { encoding: "base64" }).send();
for (let i = 0; i < 40; i++) {
  const [s] = (await rpc.getSignatureStatuses([signature]).send()).value;
  if (s?.err) throw new Error(`failed: ${signature}`);
  if (s && s.confirmationStatus !== "processed") break;
  await new Promise((r) => setTimeout(r, 1000));
}
console.log("refunded", signature, "wallet change (lamports)", ((await balance(owner.address)) - before).toString());
for (const id of ids) console.log(id, "now holds", (await balance(await onceAddress(owner.address, id))).toString());
