// What the signing pages share: finding wallets, building elements, asking a wallet to sign.
import { getBase58Decoder } from "@solana/kit";
import { sendPath } from "./sign-route.ts";

declare const window: any, document: any;

export const wallets: any[] = [];
const register = (...found: any[]) => {
  wallets.push(...found.filter((w) => w.features["solana:signTransaction"]));
  return () => {};
};
window.addEventListener("wallet-standard:register-wallet", (e: any) => e.detail({ register }));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));

export const el = (tag: string, text = "", attrs: Record<string, string> = {}) => {
  const node = document.createElement(tag);
  node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

export function table(lines: string[][]) {
  const node = el("table");
  for (const [i, cells] of [["", "Your row", "Transaction"], ...lines].entries()) {
    const tr = el("tr");
    tr.append(...cells.map((c, j) => el(i === 0 || j === 0 ? "th" : "td", c)));
    node.append(tr);
  }
  return node;
}

// an empty slot for each signature the message asks for, in front of it
const unsigned = (message: Uint8Array) => {
  const signers = message[message[0] & 0x80 ? 1 : 0];
  const tx = new Uint8Array(1 + 64 * signers + message.length);
  tx[0] = signers;
  tx.set(message, 1 + 64 * signers);
  return tx;
};

/** Signs each message with the account at `address`, in one wallet prompt where the wallet can. */
export async function signAll(wallet: any, address: string, messages: Uint8Array[]): Promise<string[]> {
  const { accounts } = await wallet.features["standard:connect"].connect();
  const account = accounts.find((a: any) => a.address === address);
  if (!account) throw new Error(`Switch the wallet to ${address}`);
  const signed = await wallet.features["solana:signTransaction"].signTransaction(
    ...messages.map((m) => ({ account, transaction: unsigned(m), chain: "solana:devnet" })),
  );
  return signed.map((s: any) => btoa(String.fromCharCode(...s.signedTransaction)));
}

/**
 * Asks the wallet to sign and send `transaction` (the unsigned wire bytes) itself, as wallets that add their own fee
 * instructions need. Returns the signature in base58, or null when the wallet has no such feature.
 */
export async function signAndSend(wallet: any, address: string, transaction: Uint8Array, chain: string): Promise<string | null> {
  if (sendPath(Object.keys(wallet.features)) !== "signAndSend") return null;
  const feature = wallet.features["solana:signAndSendTransaction"];
  const { accounts } = await wallet.features["standard:connect"].connect();
  const account = accounts.find((a: any) => a.address === address);
  if (!account) throw new Error(`Switch the wallet to ${address}`);
  const [out] = await feature.signAndSendTransaction({ account, transaction, chain });
  return getBase58Decoder().decode(out.signature);
}
