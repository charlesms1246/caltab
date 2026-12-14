import assert from "node:assert/strict";
import { test } from "node:test";
import { devnetOnly } from "../scripts/devnet-only.ts";

test("nothing is sent unless every endpoint proves it is devnet, and no address reaches the error", async () => {
  const urls: [string, string][] = [["public", "https://a.example"], ["helius", "https://b.example/?api-key=secret"]];
  const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  await devnetOnly(urls, async () => devnet);
  for (const second of [async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", async () => Promise.reject(new Error("https://b.example/?api-key=secret is down"))]) {
    await assert.rejects(devnetOnly(urls, (url) => (url.includes("b.example") ? second() : Promise.resolve(devnet))), (e: Error) => /the helius endpoint$/.test(e.message) && !e.message.includes("secret"));
  }
});
