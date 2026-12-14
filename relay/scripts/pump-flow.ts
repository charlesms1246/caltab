// The demo flow on devnet through the relay's own code: PUT a row, open its review page, ask for the wallet's
// transaction, sign it with the throwaway tester key as a wallet would, send it, let the watcher read the fill,
// and read the receipt. Needs COINGECKO_API_KEY (and COINGECKO_BASE) in the environment.
//   node --env-file=<file with the CoinGecko key> scripts/pump-flow.ts <pump venue file> <symbol> <buy|sell> <tokens>
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createKeyPairSignerFromBytes, getBase64EncodedWireTransaction, getTransactionDecoder, getBase64Encoder, partiallySignTransaction, type Transaction } from "@solana/kit";
import { price } from "../src/coingecko.ts";
import { poolInfo } from "../src/pump-read.ts";
import { patientRpc } from "../src/rpc.ts";
import { relay } from "../src/server.ts";
import { tick } from "../src/watch.ts";
import { devnetOnly } from "./devnet-only.ts";

const [pumpFile, symbol, side, units] = process.argv.slice(2);
if (!units) throw new Error("usage: pump-flow.ts <pump venue file> <symbol> <buy|sell> <tokens>");
const url = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com"; // devnet only: checked against devnet's genesis hash below
await devnetOnly([["devnet", url]]);
const rpc = patientRpc(url);
const pump = JSON.parse(readFileSync(pumpFile, "utf8"));
const phoenixVenue = JSON.parse(readFileSync(new URL("../venue/testnet.json", import.meta.url), "utf8"));
const owner = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(`${homedir()}/.cache/caltab-keys/tester.json`, "utf8"))));
const token = "pump-flow-token-".padEnd(32, "0");
const server = relay(token, undefined, { testVenue: phoenixVenue, pump, rpc, blockhash: async () => (await rpc.getLatestBlockhash().send()).value, linkSecret: "pump-flow-link-".padEnd(32, "1"), publicUrl: "http://127.0.0.1" }).listen(0);
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const auth = { authorization: `Bearer ${token}` };
const ok = async (res: Response) => {
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`${res.status} ${body.error}`);
  return body;
};

const coin = pump.markets.find((m: any) => m.symbol === symbol);
const [info, solUsd] = await Promise.all([poolInfo(rpc, coin.mint), price("So11111111111111111111111111111111111111112")]);
if (!info || !solUsd) throw new Error("no pool price or no SOL price");
const mark = info.priceSol * solUsd;
// a loose worst case: a buy may cost up to 3x the pool's price, a sell may return as little as a third of it
const limitPrice = Number((mark * (side === "buy" ? 3 : 1 / 3)).toPrecision(6));
console.log(`${symbol} pool price ${info.priceSol} SOL, mark ${mark} USD, limit ${limitPrice} USD`);

const id = Date.now().toString(16).padStart(12, "0").slice(-12);
const start = Date.now();
const put = await ok(await fetch(`${base}/v1/rows/${id}`, { method: "PUT", headers: auth, body: JSON.stringify({ wallet: owner.address, market: symbol, side, units: Number(units), limitPrice, notBefore: start - 30_000, notAfter: start + 600_000, mode: "sign", reduceOnly: false }) }));
const k = new URL(put.link).searchParams.get("k");
console.log("1 PUT row", id, put.status);

const html = await (await fetch(`${base}/r/${id}?k=${k}`)).text();
const has = (re: RegExp) => re.test(html);
console.log("2 review page: no 'Do not sign':", !has(/Do not sign/), "| has wallet link:", has(/Open in wallet/), "| worst case line:", has(/Worst case you (pay|receive)/), "| before-you-buy section:", has(/Before you buy/));

const pay = await ok(await fetch(`${base}/pay/${id}?k=${k}`, { method: "POST", body: JSON.stringify({ account: owner.address }) }));
const signed = (await partiallySignTransaction([owner.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(pay.transaction)))) as Transaction;
const wire = getBase64EncodedWireTransaction(signed);
console.log("3 wallet request ok:", pay.message);
const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
console.log("4 sent", signature);

let row: any;
for (let i = 0; i < 45; i++) {
  await tick(server.rows, rpc, { ...phoenixVenue, pump });
  row = server.rows.get(id);
  if (row.status === "filled" || row.status === "missed") break;
  await new Promise((r) => setTimeout(r, 2000));
}
console.log("5 status", row.status, JSON.stringify(row.fill));
const audit = await ok(await fetch(`${base}/v1/rows/${id}/audit`, { headers: auth }));
console.log("6 receipt matches:", audit.matches, "| memo:", audit.memo, "| order:", JSON.stringify(audit.order));
server.close();
process.exit(row.status === "filled" && audit.matches ? 0 : 1);
