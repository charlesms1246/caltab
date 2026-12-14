// The script-free review page: the row beside what its transaction really does.
// Any difference means no wallet link.
import QRCode from "qrcode";
import type { View } from "./decode.ts";
import type { Check } from "./check.ts";
import { money } from "./pump-review.ts";
import type { Row } from "./order.ts";

export { describe, differences } from "./decode.ts";

export const STYLE = `@font-face{font-family:Inter;src:url(/inter.woff2) format("woff2");font-weight:100 900;font-display:swap}
body{font:16px/1.5 Inter,ui-sans-serif,system-ui,sans-serif;background:#fff;color:#0a0a0a;max-width:36rem;margin:0 auto;padding:1.5rem}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid #e5e5e5;overflow-wrap:anywhere;vertical-align:top}th{overflow-wrap:normal}table{table-layout:fixed}tr>:first-child{width:6rem}
a.go{display:block;text-align:center;background:#0a0a0a;color:#fff;padding:.8rem;border-radius:.5rem;text-decoration:none;margin:1rem 0}
.bad{border:2px solid #b91c1c;color:#b91c1c;padding:1rem;border-radius:.5rem}svg{display:block;width:14rem;margin:auto}
button{display:block;width:100%;font:inherit;background:#0a0a0a;color:#fff;padding:.8rem;border:0;border-radius:.5rem;margin:1rem 0}button:disabled{opacity:.35}.fine{color:#15803d}.warn{color:#b91c1c}.unknown{color:#525252}`;

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const utc = (s: number) => new Date(s * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");

// Wallet "browse" links open the signing page inside the wallet's own browser. No session or
// encryption key is involved: the wallet is simply there when the page loads.
const signLinks = (signUrl: string, open: boolean) => {
  const url = encodeURIComponent(signUrl);
  const ref = encodeURIComponent(new URL(signUrl).origin);
  return `<h2>${open ? "Browser wallet" : "Sign ahead, cancel, or get your deposit back"}</h2>
<a class="go" href="${esc(`https://solflare.com/ul/v1/browse/${url}?ref=${ref}`)}">Open in Solflare</a>
<a class="go" href="${esc(`https://phantom.com/ul/browse/${url}?ref=${ref}`)}">Open in Phantom</a>
<a class="go" href="${esc(signUrl)}">${open ? "Sign with a browser wallet" : "Use a wallet in this browser"}</a>`;
};

export async function page(row: Row & { mode?: string; network?: string }, view: View | null, problems: string[], walletUrl: string | null, note: string, signUrl: string | null = null, plain: [string, string][] | null = null, advice: Check | "failed" | null = null, solUsd: number | null = null) {
  const lines: [string, unknown, unknown][] = [
    ["Market", row.market, view?.market],
    ["Side", row.side, view?.side],
    ["Units", row.units, view?.units],
    ["Limit (USD)", row.limit, view?.limit],
    ["Reduce only", row.reduceOnly, view?.reduceOnly],
    ["Not before", utc(row.notBefore), view && utc(view.notBefore)],
    ["Not after", utc(row.notAfter), view && utc(view.notAfter)],
    ["Wallet", row.wallet, view?.wallet],
  ];
  if (row.pyth || view?.pyth)
    lines.push(["Price guard (Pyth)", row.pyth ? "runs only while the price is within 2% of the limit" : "none", view?.pyth ? `${view.pyth.low.toFixed(4)} to ${view.pyth.high.toFixed(4)} USD` : "none"]);
  if (view?.builder) lines.push(["Builder fee goes to", "Caltab builder code", view.builder]);
  const wallet = walletUrl && !problems.length ? walletUrl : null;
  // dollars come from CoinGecko's SOL price; the "Before you buy" block carries its own credit, so only a page without it adds one
  const credit = plain && solUsd && !advice ? `<p>Prices: <a href="https://www.coingecko.com">Data by CoinGecko</a></p>` : "";
  // advice only: it never stops an order. Each point says its verdict in words as well as colour.
  const verdict = (ok: boolean | null) => (ok === true ? ["fine", "Fine"] : ok === false ? ["warn", "Warning"] : ["unknown", "Not known"]);
  const before = advice
    ? `<h2>Before you buy</h2>
${advice === "failed" ? "<p>We couldn't check this token right now. You can still sign.</p>" : advice.known ? `<ul>${advice.points.map((p) => `<li class="${verdict(p.ok)[0]}"><strong>${verdict(p.ok)[1]}:</strong> ${esc(p.say)}</li>`).join("")}</ul>` : `<p>${esc(advice.say)}</p>`}
<p><a href="https://www.coingecko.com">Data by CoinGecko</a></p>`
    : "";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Caltab order ${esc(row.id)}</title>
<style>
${STYLE}
</style>
<h1>Order ${esc(row.id)}</h1><p>${row.network === "mainnet" ? "Mainnet: real money" : "Devnet: test coins, no real money"}</p>
${before}
${problems.length ? `<p class="bad" role="alert">Do not sign. This transaction differs from the row: ${esc(problems.join(", "))}.</p>` : ""}
<table>${plain ? `<tbody>
${plain.map(([k, a]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(a)}</td></tr>`).join("\n")}` : `<thead><tr><th scope="col"></th><th scope="col">Your row</th><th scope="col">Transaction</th></tr></thead><tbody>
${lines.map(([k, a, b]) => `<tr><th scope="row">${k}</th><td>${esc(a)}</td><td>${esc(b ?? "–")}</td></tr>`).join("\n")}`}
</tbody></table>
${wallet ? `<h2>Phone wallet</h2><a class="go" href="${esc(wallet)}">Open in wallet</a><p>On a computer, scan with your phone wallet:</p>${await QRCode.toString(wallet, { type: "svg", margin: 1 })}` : ""}
<p>${esc(note)}</p>
${credit}
${view?.deposit && row.mode === "sign" ? `<p>Signing also sets aside a ${view.deposit / 1e9} SOL${plain && solUsd ? ` (about $${money((view.deposit / 1e9) * solUsd)})` : ""} deposit, so this order can run only once. It is yours: get it back from this same link after ${utc(row.notAfter + 60)}. Keep the link.</p>` : ""}
${signUrl && !problems.length ? signLinks(signUrl, Boolean(wallet && row.mode === "sign")) : ""}</html>`;
}
