import assert from "node:assert/strict";
import { test } from "node:test";
import { route } from "../src/sign-route.ts";

const ME = "7vKCPeQsW515wsJ5hpAirJkSwuZmXi7n1u4jCmhcvtw6";
const other = "FJ8kac6JtZHot1CVCj2JqqRy4DtJE1Usj16J5tqmoQdN";

test("a computer with one wallet signs with it at once; with several, each gets a button", () => {
  assert.deepEqual(route("desktop", [{ name: "Phantom", accounts: [] }], ME), { action: "sign", wallets: ["Phantom"], auto: true });
  assert.deepEqual(route("desktop", [{ name: "Phantom", accounts: [] }, { name: "Solflare", accounts: [] }], ME), { action: "sign", wallets: ["Phantom", "Solflare"], auto: false });
});

test("the wallet that holds the row's wallet is preferred, and with none it says to switch", () => {
  const wallets = [{ name: "Phantom", accounts: [other] }, { name: "Solflare", accounts: [ME, other] }];
  assert.deepEqual(route("desktop", wallets, ME), { action: "sign", wallets: ["Solflare"], auto: true });
  // one that has not shared its accounts yet may hold it, so it is not ruled out
  assert.deepEqual(route("desktop", [{ name: "Phantom", accounts: [other] }, { name: "Backpack", accounts: [] }], ME), { action: "sign", wallets: ["Backpack"], auto: true });
  assert.deepEqual(route("desktop", [{ name: "Phantom", accounts: [other] }], ME), { action: "switch" });
  assert.deepEqual(route("desktop", [{ name: "A", accounts: [ME] }, { name: "B", accounts: [ME] }], ME), { action: "sign", wallets: ["A", "B"], auto: false });
});

test("inside a phone wallet's own browser it routes like a computer", () => {
  assert.deepEqual(route("phone", [{ name: "Phantom", accounts: [ME] }], ME), { action: "sign", wallets: ["Phantom"], auto: true });
  assert.deepEqual(route("phone", [{ name: "Solflare", accounts: [other] }], ME), { action: "switch" });
});

test("with no wallet in the page, a phone opens the wallet app and a computer shows the code", () => {
  assert.deepEqual(route("phone", [], ME), { action: "pay" });
  assert.deepEqual(route("desktop", [], ME), { action: "qr" });
});
