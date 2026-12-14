// What the signing page does first, from the device and the wallets it can see. Pure: no page, no wallet calls.
export type Seen = { name: string; accounts: string[] };
export type Route =
  | { action: "sign"; wallets: string[]; auto: boolean } // sign with these; with one, start at once
  | { action: "switch" } // wallets are here, but none holds the row's wallet
  | { action: "pay" } // a phone with no wallet in the page: open the wallet app by the Solana Pay link
  | { action: "qr" }; // a computer with no wallet: show the code for the phone

export function route(device: "phone" | "desktop", wallets: Seen[], rowWallet: string): Route {
  if (!wallets.length) return { action: device === "phone" ? "pay" : "qr" };
  const holds = wallets.filter((w) => w.accounts.includes(rowWallet));
  // a wallet that has not shared its accounts yet may still hold it: it is asked when it signs
  const unknown = wallets.filter((w) => !w.accounts.length);
  const pick = holds.length ? holds : unknown;
  if (!pick.length) return { action: "switch" };
  return { action: "sign", wallets: pick.map((w) => w.name), auto: pick.length === 1 };
}
