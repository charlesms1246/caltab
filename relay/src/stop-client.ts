// Runs on /stop/. Shows the order as the relay reads it, and has the wallet sign what the relay builds for it.
import { route } from "./sign-route.ts";
import { el, signAll, signAndSend, wallets } from "./wallet-page.ts";

declare const document: any, location: any, navigator: any;

type Action = "arm" | "cancel" | "sell" | "refund" | "floor";
type State = { wallet: string; status: string; say: string; priceSol: number | null; ticks: number; floorPct: number; actions: Action[]; facts: [string, string][]; sells: { priceSol: number }[]; tx: Record<string, string | null> };

const k = new URLSearchParams(location.search).get("k")!;
const at = (part: string) => `/stop/${location.pathname.split("/")[2]}${part}?k=${encodeURIComponent(k)}`;
const by = (id: string) => document.getElementById(id);
async function call(part: string, body?: object) {
  const res = await fetch(at(part), body && { method: "POST", body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const LABEL: Record<Action, string> = { arm: "Arm", cancel: "Cancel", sell: "Try the sale again", floor: "Accept less", refund: "Get my coins back" };
const LINK: Record<string, string> = { arm: "Arming", fire: "Trigger, on the MagicBlock rollup", sell: "Sale", refund: "Return" };
let busy = false;
let shown = "";
const seen: number[] = [];

async function run(wallet: any, s: State, action: Action) {
  const floorPct = action === "floor" ? Number(by("floor").value) : undefined;
  busy = true;
  shown = "";
  by("act").querySelectorAll("button").forEach((b: any) => (b.disabled = true));
  by("note").textContent = "Look at your wallet…";
  try {
    const built = await call("/tx", { action, floorPct });
    const wire = Uint8Array.from(atob(built.transaction), (c) => c.charCodeAt(0));
    // wallets send only to Solana: what goes to the rollup is signed here and passed on by the relay
    const signature = built.send === "base" ? await signAndSend(wallet, s.wallet, wire, "solana:devnet") : null;
    const body = signature ? { action, signature } : { action, transaction: (await signAll(wallet, s.wallet, [wire.slice(1 + 64 * wire[0])]))[0] };
    by("note").textContent = "Signed. Waiting for the network…";
    await call("/send", body);
    by("note").textContent = "Sent. The status above follows it.";
  } catch (e) {
    by("note").textContent = (e as Error).message;
  }
  busy = false;
}

function buttons(s: State) {
  const act = by("act");
  const names = wallets.map((w) => [w.name, (w.accounts ?? []).map((a: any) => a.address)]);
  const want = JSON.stringify([s.actions, names]);
  if (busy || want === shown) return;
  shown = want;
  act.replaceChildren();
  if (!s.actions.length) return;
  const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const go = route(phone ? "phone" : "desktop", names.map(([name, accounts]) => ({ name, accounts })), s.wallet);
  if (go.action === "switch") return void act.append(el("p", `Switch your wallet to ${s.wallet.slice(0, 4)}…${s.wallet.slice(-4)}`, { class: "bad" }));
  if (go.action !== "sign") {
    act.append(el("p", phone ? "Open this page in your wallet's own browser:" : "No wallet found here. Install Phantom or Solflare in this browser, then reload."));
    const here = encodeURIComponent(location.href);
    const ref = encodeURIComponent(location.origin);
    if (phone) act.append(el("a", "Phantom", { href: `https://phantom.com/ul/browse/${here}?ref=${ref}` }), el("span", " / "), el("a", "Solflare", { href: `https://solflare.com/ul/v1/browse/${here}?ref=${ref}` }));
    return;
  }
  const chosen = wallets.filter((w) => go.wallets.includes(w.name));
  for (const action of s.actions) {
    if (action === "floor") {
      const label = el("label", "The least you accept, in percent under the trigger price: ");
      label.append(el("input", "", { id: "floor", inputmode: "decimal", value: String(Math.min(50, s.floorPct + 10)) }));
      act.append(label);
    }
    for (const wallet of chosen) {
      const button = el("button", chosen.length > 1 ? `${LABEL[action]} with ${wallet.name}` : LABEL[action]);
      button.addEventListener("click", () => void run(wallet, s, action));
      act.append(button);
    }
  }
  act.append(el("p", "Set your wallet to Solana devnet (Phantom: Settings → Developer settings → Testnet mode)."));
}

function chart(s: State) {
  if (s.priceSol) seen.push(s.priceSol);
  if (seen.length > 300) seen.shift();
  if (seen.length < 2) return;
  const svg = by("chart");
  svg.removeAttribute("hidden");
  const all = [...seen, ...s.sells.map((x) => x.priceSol)];
  const [low, high] = [Math.min(...all), Math.max(...all)];
  const y = (p: number) => (high === low ? 50 : 95 - (90 * (p - low)) / (high - low)).toFixed(2);
  const line = (points: string, more: Record<string, string>) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    for (const [name, v] of Object.entries({ points, fill: "none", "vector-effect": "non-scaling-stroke", ...more })) node.setAttribute(name, v);
    return node;
  };
  svg.replaceChildren(
    ...s.sells.map((x) => line(`0,${y(x.priceSol)} 300,${y(x.priceSol)}`, { stroke: "#b91c1c", "stroke-dasharray": "4 4" })),
    line(seen.map((p, i) => `${((300 * i) / (seen.length - 1)).toFixed(1)},${y(p)}`).join(" "), { stroke: "#0a0a0a", "stroke-width": "2" }),
  );
}

// four figures of a very small number, without e-notation
const small = (n: number) => n.toFixed(Math.min(20, Math.max(0, 3 - Math.floor(Math.log10(n)))));

function show(s: State) {
  // a status region is read out when it changes, so it is only touched then
  if (by("say").textContent !== s.say) by("say").replaceChildren(el("strong", s.say));
  by("live").textContent = `${s.priceSol ? `Price now ${small(s.priceSol)} SOL a coin` : "The price can't be read right now"}${s.status === "draft" ? "" : ` · checked ${s.ticks.toLocaleString("en-US")} times`}`;
  by("facts").replaceChildren(...s.facts.map(([name, value]) => {
    const tr = el("tr");
    tr.append(el("th", name, { scope: "row" }), el("td", value));
    return tr;
  }));
  const found = Object.keys(LINK).filter((name) => s.tx[name]);
  by("links").replaceChildren(...found.flatMap((name, i) => [...(i ? [el("span", " · ")] : []), el("a", LINK[name], { href: s.tx[name]!, target: "_blank", rel: "noreferrer" })]));
  chart(s);
  buttons(s);
}

async function poll() {
  let wait = 1000;
  try {
    const s: State = await call("/state");
    show(s);
    if (["sold", "refunded"].includes(s.status)) wait = 15_000;
  } catch (e) {
    by("live").textContent = `${(e as Error).message}. Trying again…`;
    wait = 4000;
  }
  setTimeout(poll, wait);
}
// wallets may register just after the page loads
setTimeout(poll, 300);
