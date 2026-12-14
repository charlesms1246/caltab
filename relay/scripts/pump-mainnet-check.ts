// Checks the mainnet venue file against the real programs by simulation only: nothing is signed or sent.
// For the bonding curve and for PumpSwap it takes a wallet that just bought a coin there (so it holds SOL),
// builds this relay's own buy and sell for that coin, and simulates them with no signature check and a
// replaced blockhash.
//   node scripts/pump-mainnet-check.ts <mainnet venue file>
import { readFileSync } from "node:fs";
import { address, getBase64EncodedWireTransaction } from "@solana/kit";
import { buildTransaction, type Row } from "../src/order.ts";
import { AMM, CURVE } from "../src/pump.ts";
import { expected, resolveCoin } from "../src/pump-read.ts";
import { patientRpc } from "../src/rpc.ts";

const file = process.argv[2];
if (!file) throw new Error("usage: pump-mainnet-check.ts <mainnet venue file>");
const url = process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
const rpc = patientRpc(url);
if ((await rpc.getGenesisHash().send()) !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("not mainnet");
const venue = JSON.parse(readFileSync(file, "utf8"));
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const bs58 = (s: string) => { let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const h = n.toString(16); return Buffer.from(h.length % 2 ? "0" + h : h, "hex"); };

// where a buy puts the coin's mint and the buyer, by program
const WHERE = {
  curve: { program: CURVE as string, buys: ["66063d1201daebea"], mint: 2, user: 6 },
  // PumpSwap's buy, buy-exact-quote and their v2 forms all start pool, user, config, base mint
  amm: { program: AMM as string, buys: ["66063d1201daebea", "c62e1552b4d9e870", "b817ee6167c5d33d", "c2ab1c46684d5b2f"], mint: 3, user: 1 },
} as const;

async function recentBuyer(where: (typeof WHERE)[keyof typeof WHERE], want: "curve" | "amm") {
  const tried = new Set<string>();
  const sigs = (await rpc.getSignaturesForAddress(address(where.program), { limit: 300 }).send()).filter((s) => !s.err);
  for (const s of sigs) {
    const tx: any = await rpc.getTransaction(s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }).send().catch(() => null);
    if (!tx) continue;
    const keys: string[] = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
    const ix = tx.transaction.message.instructions.find((i: any) => keys[i.programIdIndex] === where.program && (where.buys as readonly string[]).includes(bs58(i.data).subarray(0, 8).toString("hex")));
    if (!ix) continue;
    const mint = keys[ix.accounts[where.mint]];
    if (tried.has(mint)) continue;
    tried.add(mint);
    const coin = await resolveCoin(rpc, mint, "COIN").catch(() => null);
    if (coin && coin.program === where.program) return { mint, wallet: keys[ix.accounts[where.user]], coin };
  }
  throw new Error(`no recent ${want} buy on a coin still there in the last 300 transactions`);
}

const now = Math.floor(Date.now() / 1000);
let failed = 0;
for (const [name, where] of Object.entries(WHERE) as ["curve" | "amm", (typeof WHERE)["curve"]][]) {
  // no active coin right now is not a failure of the builders: say so and move on
  const found = await recentBuyer(where, name).catch((e: Error) => { console.log(name, `skipped: ${e.message}`); return null; });
  if (!found) continue;
  const balance = (await rpc.getBalance(address(found.wallet)).send()).value;
  console.log(name, "coin", found.mint, "token program", found.coin.tokenProgram, "wallet holds (lamports)", balance.toString());
  // a buy's ceiling is twice what the pool says 1,000 tokens cost now, so the program's own price check is what is tested
  const cost = await expected(rpc, found.mint, "buy", 1_000_000_000n).catch(() => null);
  const perToken = cost ? (cost.sol * 2n * 10n ** 9n) / 1000n : 1_000_000_000_000n;
  const ceiling = `${perToken / 10n ** 18n}.${(perToken % 10n ** 18n).toString().padStart(18, "0")}`;
  for (const side of ["buy", "sell"] as const) {
    // a tiny order with a loose bound; a sell needs tokens the buyer holds, so it is the smallest whole amount
    const row: Row = { id: "mainnetcheck", wallet: found.wallet, market: "COIN", side, units: side === "buy" ? "1000" : "1", limit: "0", limitSol: side === "buy" ? ceiling : "0.000000000001", notBefore: now - 30, notAfter: now + 600, reduceOnly: false };
    const { value } = await rpc.getLatestBlockhash().send();
    const tx = await buildTransaction(row, { ...venue, markets: [found.coin] }, value);
    const sim = await rpc.simulateTransaction(getBase64EncodedWireTransaction(tx as never), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
    const err = sim.value.err ? JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? String(v) : v)) : null;
    console.log(" ", side, err ? `FAILED ${err}` : `ok, ${sim.value.unitsConsumed} compute units`);
    if (err) { failed++; console.log((sim.value.logs ?? []).slice(-6).join("\n")); }
  }
}
process.exit(failed ? 1 : 0);
