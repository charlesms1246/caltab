// Runs on /sign/. It only ever asks a wallet to sign bytes that plan() has passed; the wallet never sends.
import { plan, type Step } from "./steps.ts";

import { el, signAll, table, wallets } from "./wallet-page.ts";

declare const document: any, location: any;

const k = new URLSearchParams(location.search).get("k")!;
const id = location.pathname.split("/")[2];

async function call(path: string, body?: object) {
  const res = await fetch(`${path}?k=${encodeURIComponent(k)}`, body && { method: "POST", body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

async function sign(wallet: any, step: Step, bytes: Uint8Array) {
  const [transaction] = await signAll(wallet, step.row.wallet, [bytes]);
  if (step.step === "bond") throw new Error("internal: a bond signs two transactions");
  if (step.step === "order") await call(`/signed/${id}`, { transaction, nonceAccount: step.nonceAccount, nonce: step.nonce });
  else await call(`/sign/${id}`, { transaction, blockhash: step.blockhash, lastValidBlockHeight: step.lastValidBlockHeight });
}

// a sign-now order: the wallet signs the transaction the relay builds for the row (the one a phone wallet gets), and the relay sends it
async function showOrder(step: Step, message: string) {
  const out = document.getElementById("out");
  document.getElementById("title").textContent = "Sign the order";
  out.replaceChildren();
  if (message) out.append(el("p", message));
  const r = step.row;
  out.append(table([["Market", r.market, r.market], ["Side", r.side, r.side], ["Units", String(r.units), String(r.units)], ["Wallet", r.wallet, r.wallet]]));
  if (!wallets.length) out.append(el("p", "No wallet found here. Open this page in your wallet's browser, or on a computer with its extension."));
  for (const wallet of wallets) {
    const button = el("button", `Sign with ${wallet.name}`);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const built = await call(`/pay/${id}`, { account: r.wallet });
        const wire = Uint8Array.from(atob(built.transaction), (c) => c.charCodeAt(0));
        const [transaction] = await signAll(wallet, r.wallet, [wire.slice(1 + 64 * wire[0])]);
        const sent = await call(`/sign/${id}`, { transaction, blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight });
        out.replaceChildren(el("p", "Sent."), el("a", sent.signature, { href: `https://explorer.solana.com/tx/${sent.signature}?cluster=devnet` }));
      } catch (e) {
        await show((e as Error).message);
      }
    });
    out.append(button);
  }
}

async function show(message = "") {
  const step: Step = await call(`/sign/${id}/step`);
  if (step.step === "order" && step.row.mode === "sign") return showOrder(step, message);
  const planned = await plan(step);
  const { title, lines, problems, bytes } = planned;
  const out = document.getElementById("out");
  document.getElementById("title").textContent = title;
  out.replaceChildren();
  if (message) out.append(el("p", message));
  if (problems.length) out.append(el("p", `Do not sign. This differs from the row: ${problems.join(", ")}.`, { class: "bad", role: "alert" }));
  if (lines.length) out.append(table(lines));
  if (!bytes) return;
  if (!wallets.length) out.append(el("p", "No wallet found here. Open this page in your wallet's browser, or on a computer with its extension."));
  for (const wallet of wallets) {
    const button = el("button", `Sign with ${wallet.name}`);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        if (step.step === "bond") {
          const [open, landing] = await signAll(wallet, step.row.wallet, [(planned as { open: Uint8Array }).open, bytes]);
          await call(`/signed/${id}`, { open, landing, nonceAccount: step.nonceAccount, nonce: step.nonce, blockhash: step.blockhash, lastValidBlockHeight: step.lastValidBlockHeight });
        } else await sign(wallet, step, bytes);
        // give the network a moment before asking what comes next
        await new Promise((r) => setTimeout(r, 3000));
        await show("Signed.");
      } catch (e) {
        await show((e as Error).message);
      }
    });
    out.append(button);
  }
}

// wallets may register just after the page loads
setTimeout(() => show().catch((e) => (document.getElementById("title").textContent = e.message)), 300);
