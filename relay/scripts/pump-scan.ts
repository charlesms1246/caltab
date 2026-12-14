// Which pump.fun coins on devnet are trading right now, and how the coins in a venue file are doing. Read-only.
//   node --env-file=.env scripts/pump-scan.ts [venue file] [transactions to read, default 400]
import { existsSync, readFileSync } from "node:fs";
import { address, getAddressDecoder } from "@solana/kit";
import { bondingCurve, CURVE } from "../src/pump.ts";
import { patientRpc } from "../src/rpc.ts";
import { devnetOnly } from "./devnet-only.ts";

const [file, count = "400"] = process.argv.slice(2);
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com"; // devnet only: checked against devnet's genesis hash
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const dec = getAddressDecoder();
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const bs58 = (s: string) => { let n = 0n; for (const c of s) n = n * 58n + BigInt(A.indexOf(c)); const h = n.toString(16); return Buffer.from(h.length % 2 ? "0" + h : h, "hex"); };
// a trade's discriminator, and where the coin's mint sits in its accounts
const TRADES: Record<string, number> = {
  "66063d1201daebea": 2, "33e685a4017f83ad": 2, "38fc74089edfcd5f": 2, // buy, sell, buy with exact SOL
  "07051dc4f5176550": 1, "1c92de7726c469d5": 1, "e1f7501ed5b38488": 1, // the v3 forms
};

const listed: { symbol: string; mint: string }[] = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).markets : [];
const sigs = (await rpc.getSignaturesForAddress(address(CURVE), { limit: 1000 }).send()).filter((s) => !s.err).slice(0, Number(count));
const seen = new Map<string, { trades: number; last: number }>();
let next = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (next < sigs.length) {
    const s = sigs[next++];
    const tx: any = await rpc.getTransaction(s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }).send().catch(() => null);
    if (!tx) continue;
    const keys: string[] = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
    for (const ix of tx.transaction.message.instructions) {
      if (keys[ix.programIdIndex] !== CURVE) continue;
      const at = TRADES[bs58(ix.data).subarray(0, 8).toString("hex")];
      if (at === undefined) continue;
      const mint = keys[ix.accounts[at]];
      const t = seen.get(mint) ?? { trades: 0, last: 0 };
      t.trades++;
      t.last = Math.max(t.last, Number(s.blockTime ?? 0));
      seen.set(mint, t);
    }
  }
}));
for (const l of listed) if (!seen.has(l.mint)) seen.set(l.mint, { trades: 0, last: 0 });

const now = Math.floor(Date.now() / 1000);
const rows = [];
for (const [mint, t] of seen) {
  const curve = (await rpc.getAccountInfo(await bondingCurve(mint) as never, { encoding: "base64" }).send().catch(() => null))?.value;
  const d = curve && Buffer.from(curve.data[0], "base64");
  if (!d || d.length < 81) continue;
  const last = (await rpc.getSignaturesForAddress(await bondingCurve(mint) as never, { limit: 1 }).send().catch(() => []))[0];
  const info: any = (await rpc.getAccountInfo(address(mint), { encoding: "jsonParsed" }).send().catch(() => null))?.value?.data;
  const meta = info?.parsed?.info?.extensions?.find((e: any) => e.extension === "tokenMetadata")?.state;
  rows.push({
    name: meta ? `${meta.name} / ${meta.symbol}` : "(no on-mint name)",
    mint,
    listed: listed.find((l) => l.mint === mint)?.symbol ?? "",
    complete: d[48] === 1,
    realSol: Number(d.readBigUInt64LE(32)) / 1e9,
    sinceLastTradeMin: last?.blockTime ? Math.round((now - Number(last.blockTime)) / 60) : null,
    tradesInSample: t.trades,
  });
}
rows.sort((a, b) => (a.sinceLastTradeMin ?? 1e9) - (b.sinceLastTradeMin ?? 1e9));
console.log(`read ${sigs.length} transactions; ${rows.length} coins on a curve`);
for (const r of rows.slice(0, 25)) console.log(JSON.stringify(r));
