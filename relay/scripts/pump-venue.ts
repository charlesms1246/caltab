// Writes the pump.fun venue file from the chain: the program's fee recipient and first buyback recipient, PumpSwap's
// first buyback recipient, and for each listed coin its token program, creator and (on a pool) its vaults. Read-only. Mainnet is read with
// MAINNET_RPC_URL, or the public endpoint; nothing is signed or sent.
//   node scripts/pump-venue.ts <venue file> [--mainnet] [SYMBOL=mint]...
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { address, createSolanaRpc, getAddressDecoder, getProgramDerivedAddress } from "@solana/kit";
import { AMM, CURVE, GLOBAL, tokenAccount } from "../src/pump.ts";
import { resolveCoin } from "../src/pump-read.ts";
import { patientRpc } from "../src/rpc.ts";

const [file, ...rest] = process.argv.slice(2);
const mainnet = rest.includes("--mainnet");
const coins = rest.filter((a) => a !== "--mainnet");
if (!file) throw new Error("usage: pump-venue.ts <venue file> [--mainnet] [SYMBOL=mint]...");
const url = mainnet ? process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com" : process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
// the endpoint must be the network asked for, whatever the environment says
const genesis = await createSolanaRpc(url).getGenesisHash().send().catch(() => null);
if (genesis !== (mainnet ? "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" : "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")) throw new Error(`the ${mainnet ? "mainnet" : "devnet"} endpoint is not ${mainnet ? "mainnet" : "devnet"}, or did not answer`);
const rpc = patientRpc(url);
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
  const m = await resolveCoin(rpc, mint, symbol);
  if (!m) throw new Error(`${symbol} is on neither a curve nor a PumpSwap pool`);
  markets.splice(0, markets.length, ...markets.filter((x) => x.symbol !== symbol), m);
}
// PumpSwap's own config: its first buyback recipient follows the fixed-size fields before it
const [ammConfig] = await getProgramDerivedAddress({ programAddress: AMM, seeds: [Buffer.from("global_config")] });
const ammGlobal = await read(ammConfig);
if (ammGlobal.owner !== AMM) throw new Error("PumpSwap's global config is not the program's");
// The order names a buyback owner's wrapped-SOL account, which must exist: take the first owner that has one.
let ammBuyback = "";
for (let i = 0; i < 8 && !ammBuyback; i++) {
  const owner = dec.decode(ammGlobal.data.subarray(643 + 32 * i, 675 + 32 * i));
  if ((await rpc.getAccountInfo(address(await tokenAccount(owner, "So11111111111111111111111111111111111111112", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")), { encoding: "base64" }).send()).value) ammBuyback = owner;
}
if (!ammBuyback) throw new Error("none of PumpSwap's buyback recipients has a wrapped-SOL account");
// fee recipient at 41; the first buyback recipient follows the fixed-size fields before it
const out = { feeRecipient: dec.decode(g.data.subarray(41, 73)), buyback: dec.decode(g.data.subarray(741, 773)), ammBuyback, markets };
writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log("wrote", file, out.markets.map((m) => m.symbol).join(","), "buyback", out.buyback);
