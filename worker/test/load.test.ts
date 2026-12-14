// Ten owners, the most expected, against stand-in sheets: what Google would count, minute by minute.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fleet, type Connection, type Deps } from "../src/fleet.ts";
import type { Sheets } from "../src/google.ts";
import { ensure } from "../src/setup.ts";
import { share } from "../src/share.ts";
import { tick } from "../src/sync.ts";
import { TABS } from "../template/template.ts";
import { fake } from "./fake.ts";

const CODE = "ABCD2345";

test("ten sheets stay inside one account's allowance and none is left behind", async () => {
  let now = 1_796_000_000_000;
  const calls: { at: number; write: boolean }[] = [];
  const sheets = new Map<string, Sheets>();
  const connections: Connection[] = [];
  for (let i = 0; i < 10; i++) {
    const m = fake({ "Caltab code!A1": CODE });
    const plain = {
      ...m.sheets,
      meta: async () => ({ sheets: [...TABS, "Sheet1"].map((title, n) => ({ properties: { title, sheetId: n, gridProperties: { rowCount: 1000, columnCount: 50 } } })) }),
      update: async () => ({}),
    } as unknown as Sheets;
    await ensure(plain);
    const count = (write: boolean) => void calls.push({ at: now, write });
    sheets.set(`ref${i}`, {
      get: (r, o) => (count(false), plain.get(r, o)),
      meta: (f) => (count(false), plain.meta(f)),
      set: (d, o) => (count(true), plain.set(d, o)),
      clear: (r) => (count(true), plain.clear(r)),
      update: (r) => (count(true), plain.update(r)),
    });
    connections.push({ id: `c${i}`, tenant: `t${i}`, kind: "sheet", ref: `ref${i}`, code: CODE });
  }
  const ticks = new Map<string, number[]>();
  const relay = async (path: string) =>
    path === "/v1/rows" ? { rows: [] } : path === "/v1/watches" ? { watches: [] } : path === "/v1/policy" ? { policy: {}, today: { day: "d", totalUsd: 0, markets: {} } }
      : path.startsWith("/v1/state") ? { asOf: now, markets: { SOL: { mark: 59, fundingIntervalSeconds: 3600 } }, account: null } : {};
  const deps = {
    registry: async () => ({ connections }),
    relayFor: () => async (path: string, method = "GET", body: any) => {
      const id = path.startsWith("/v1/connections/") && method === "PUT" ? path.split("/").pop()! : "";
      if (!id) return relay(path);
      Object.assign(connections.find((c) => c.id === id)!, body);
      return {};
    },
    sheets: (ref: string) => sheets.get(ref)!,
    runSheet: async (s: Sheets, r: any, _cal: any, ref: string) => {
      await ensure(s);
      await tick(s, r);
      ticks.set(ref, [...(ticks.get(ref) ?? []), now]);
    },
    now: () => now,
  } as unknown as Deps;
  const run = fleet(deps);
  for (let minute = 0; minute < 30; minute++, now += 60_000) await run();

  const perMinute = (write: boolean) => Math.max(...Array.from({ length: 30 }, (_, i) => {
    const from = 1_796_000_000_000 + i * 60_000;
    return calls.filter((c) => c.write === write && c.at === from).length;
  }));
  const gaps = [...ticks.values()].flatMap((at) => at.slice(1).map((t, i) => (t - at[i]) / 60_000));
  console.log(`10 idle sheets over 30 minutes: most in a minute ${perMinute(false)} reads, ${perMinute(true)} writes; longest wait ${Math.max(...gaps)} min`);
  assert.equal(ticks.size, 10);
  assert.ok(perMinute(false) <= 60 && perMinute(true) <= 60);
  assert.ok(Math.max(...gaps) <= 7, `a sheet waited ${Math.max(...gaps)} minutes`);
});
