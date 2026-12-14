// Writes the pump.fun venue file from devnet: the program's fee recipient and first buyback recipient,
// and for each listed coin its token program and creator. Read-only. Mainnet is read with
// MAINNET_RPC_URL, or the public endpoint; nothing is signed or sent.
//   node scripts/pump-venue.ts <venue file> [--mainnet] [SYMBOL=mint]...
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { address, getAddressDecoder } from "@solana/kit";
import { bondingCurve, CURVE, GLOBAL } from "../src/pump.ts";
import { patientRpc } from "../src/rpc.ts";

const [file, ...rest] = process.argv.slice(2);
const mainnet = rest.includes("--mainnet");
const coins = rest.filter((a) => a !== "--mainnet");
if (!file) throw new Error("usage: pump-venue.ts <venue file> [--mainnet] [SYMBOL=mint]...");
const rpc = patientRpc(mainnet ? process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
const dec = getAddressDecoder();
const read = async (a: string) => {
  const { value } = await rpc.getAccountInfo(address(a), { encoding: "base64" }).send();
  if (!value) throw new Error(`no account ${a}`);
  return { owner: value.owner as string, data: Buffer.from(value.data[0], "base64") };
};

const g = await read(GLOBAL);
if (g.owner !== CURVE) throw new Error("global account is not the curve program's");
const known: any[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).markets : [];
const markets = [...known];
for (const c of coins) {
  const [symbol, mint] = c.split("=");
  const [curve, token] = await Promise.all([read(await bondingCurve(mint)), read(mint)]);
  if (curve.data[48] === 1) throw new Error(`${symbol} has graduated; its curve no longer trades`);
  const m = { symbol, mint, program: CURVE, pool: await bondingCurve(mint), tokenProgram: token.owner, creator: dec.decode(curve.data.subarray(49, 81)) };
  markets.splice(0, markets.length, ...markets.filter((x) => x.symbol !== symbol), m);
}
// fee recipient at 41; the first buyback recipient follows the fixed-size fields before it
const out = { feeRecipient: dec.decode(g.data.subarray(41, 73)), buyback: dec.decode(g.data.subarray(741, 773)), markets };
writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log("wrote", file, out.markets.map((m) => m.symbol).join(","), "buyback", out.buyback);
