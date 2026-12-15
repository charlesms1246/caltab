// Runs on /sign/. It only ever asks a wallet to sign bytes that plan() has passed; the wallet never sends.
import { plan, type Step } from "./steps.ts";

import { route } from "./sign-route.ts";
import { el, signAll, signAndSend, table, wallets } from "./wallet-page.ts";

declare const document: any, location: any, navigator: any;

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

// a sign-now order: the page picks the way to sign from the device and the wallets it sees; the wallet signs the
// transaction the relay builds for the row (the one a phone wallet gets), and the relay sends it
async function showOrder(step: Step, message: string) {
  const out = document.getElementById("out");
  document.getElementById("title").textContent = "Sign the order";
  out.replaceChildren();
  if (message) out.append(el("p", message));
  const r = step.row;
  const short = `${r.wallet.slice(0, 4)}…${r.wallet.slice(-4)}`;
  out.append(table([["Market", r.market, r.market], ["Side", r.side, r.side], ["Units", String(r.units), String(r.units)], ["Wallet", r.wallet, r.wallet]]));
  if (step.moved) {
    out.append(el("p", step.moved, { class: "bad", role: "alert" }));
    return;
  }
  const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const go = route(phone ? "phone" : "desktop", wallets.map((w) => ({ name: w.name, accounts: (w.accounts ?? []).map((a: any) => a.address) })), r.wallet);

  const signWith = async (wallet: any) => {
    const built = await call(`/pay/${id}`, { account: r.wallet });
    const wire = Uint8Array.from(atob(built.transaction), (c) => c.charCodeAt(0));
    // the wallet sends it itself where it can (it may add its own fee instructions); the relay checks the chain
    const signature = await signAndSend(wallet, r.wallet, wire, (r as any).network === "mainnet" ? "solana:mainnet" : "solana:devnet");
    const sent = signature
      ? await call(`/sign/${id}`, { signature })
      : await call(`/sign/${id}`, { transaction: (await signAll(wallet, r.wallet, [wire.slice(1 + 64 * wire[0])]))[0], blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight });
    out.replaceChildren(el("p", "Sent."), el("a", sent.signature, { href: `https://explorer.solana.com/tx/${sent.signature}?cluster=devnet` }));
  };

  if (go.action === "sign") {
    const chosen = wallets.filter((w) => go.wallets.includes(w.name));
    for (const wallet of chosen) {
      const button = el("button", `Sign with ${wallet.name}`);
      const run = async () => {
        button.disabled = true;
        try {
          await signWith(wallet);
        } catch (e) {
          await show((e as Error).message);
        }
      };
      button.addEventListener("click", run);
      out.append(button);
      // one wallet fits: ask it now; a browser that wants a click gets the button above after the message
      if (go.auto && !message) void run();
    }
  } else if (go.action === "switch") out.append(el("p", `Switch your wallet to ${short}`, { class: "bad", role: "alert" }));
  else if (go.action === "pay") {
    out.append(el("p", "Opening your wallet…"));
    const here = encodeURIComponent(location.href);
    const ref = encodeURIComponent(location.origin);
    out.append(el("p", "Nothing opened? Open in "), el("a", "Phantom", { href: `https://phantom.com/ul/browse/${here}?ref=${ref}` }), el("span", " / "), el("a", "Solflare", { href: `https://solflare.com/ul/v1/browse/${here}?ref=${ref}` }));
    location.href = step.payLink;
  } else {
    out.append(el("img", "", { src: `data:image/svg+xml;utf8,${encodeURIComponent(step.qr!)}`, alt: "Solana Pay code", width: "224" }));
    out.append(el("p", "Scan with your phone wallet. A browser wallet such as Phantom or Solflare works too."));
  }
  out.append(el("p", "Set your wallet to Solana devnet (Phantom: Settings → Developer settings → Testnet mode)."));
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
