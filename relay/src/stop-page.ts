// The page of one stop order: what is protected, when it sells and what the owner accepts. Its script keeps the live
// part current and asks the wallet; everything a person must read before arming is here without it.
import { STYLE } from "./review.ts";

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const stopPage = (s: { id: string; coin: string; words: string; say: string; facts: [string, string][] }) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Caltab stop ${esc(s.id)}</title>
<style>${STYLE}
#chart{width:100%;height:9rem}#live{font-variant-numeric:tabular-nums}#floor{font:inherit;width:6rem;padding:.4rem;border:1px solid #737373;border-radius:.5rem}</style>
<h1>Protect ${esc(s.coin)}</h1><p>Devnet: test coins, no real money</p>
<p>${esc(s.words)}</p>
<p id="say" role="status"><strong>${esc(s.say)}</strong></p>
<svg id="chart" viewBox="0 0 300 100" preserveAspectRatio="none" role="img" aria-label="Price since this page opened, with the prices that sell" hidden></svg>
<p id="live">Reading the price… If this line stays, reload the page.</p>
<table><tbody id="facts">
${s.facts.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`).join("\n")}
</tbody></table>
<div id="act"></div>
<p id="note" role="alert"></p>
<p id="links"></p>
<h2>What to know about stops</h2>
<ul>
<li><strong>The coins leave your wallet.</strong> While this is armed they sit in an account held by our devnet program, which has not been audited. You can take them back from this page.</li>
<li>Reaching the price and selling are two transactions, so the sale can be at a different price from the one that set it off.</li>
<li>One large trade can move the price enough to set this off.</li>
<li>If the pool would pay less than the least you accept, the coins stay unsold until you accept less or take them back.</li>
<li>MagicBlock's rollup watches the price. Whoever runs it can affect when a sale happens and at what minimum, but not who is paid: the SOL and the coins go only to your wallet.</li>
<li>Your wallet pays the network fees and small account deposits in devnet SOL.</li>
</ul>
<p>Dollar prices: <a href="https://www.coingecko.com">Data by CoinGecko</a></p>
<script type="module" src="/stop.js"></script></html>`;
