import assert from "node:assert/strict";
import { generateKeyPairSync, publicEncrypt, constants } from "node:crypto";
import { test } from "node:test";
import { share } from "../src/share.ts";
import { intentId } from "../src/intents.ts";
import { fleet, kept, openBox, shown, type Connection, type Deps } from "../src/fleet.ts";
import { ApiError, type Sheets } from "../src/google.ts";

const CODE = "ABCD2345";
const conn = (id: string, tenant: string, kind: Connection["kind"] = "sheet", more: Partial<Connection> = {}): Connection =>
  ({ id, tenant, kind, ref: `ref-${id}`, code: CODE, ...more });

function world(connections: Connection[], over: Partial<Deps> = {}, cells: Record<string, string> = {}) {
  const status = new Map<string, any>();
  const ran: string[] = [];
  const asked: string[] = [];
  const deps: Deps = {
    registry: async () => ({ connections }),
    relayFor: (tenant) => async (path, method = "GET", body: any) => {
      asked.push(`${tenant} ${path}`);
      if (method !== "PUT") return { rows: tenant === "busy" ? [{ status: "pending" }] : [] };
      const id = path.split("/").pop()!;
      status.set(id, { ...status.get(id), ...body });
      return {};
    },
    sheets: (ref) => ({ get: async () => [[[cells[ref] ?? CODE]]], set: async () => assert.fail("written while proving") }) as unknown as Sheets,
    calendar: (ref, key, owner) => ({ ref, key, owner }) as any,
    events: async () => [],
    notion: () => async () => ({ results: [] }),
    runSheet: async (_s, _relay, cal: any, ref) => void ran.push(`${ref}${cal ? ` with ${cal.ref} of ${cal.owner}` : ""}`),
    runNotion: async (c, _call, owner) => void ran.push(`${c.ref} for ${owner}`),
    now: () => 1_000_000,
    ...over,
  };
  return { run: fleet(deps, { concurrency: 2, budgetMs: 50 }), status, ran, asked };
}

test("only a sheet that carries its code is run; the others are told what to add", async () => {
  const w = world([conn("a", "t1"), conn("b", "t2")], {}, { "ref-b": "someone else's" });
  await w.run();
  assert.deepEqual(w.ran, ["ref-a"]);
  assert.equal(w.status.get("a").status, "active");
  assert.deepEqual([w.status.get("b").status, w.status.get("b").error], ["pending", 'add a tab named "Caltab code" and put ABCD2345 in A1']);
});

test("a calendar is proven only by an event made on it, not by an invitation", async () => {
  const invite = { summary: `Caltab code ${CODE}`, organizer: { email: "x@evil.example" }, creator: { email: "x@evil.example" }, attendees: [{ self: true }] };
  const own = { summary: `Caltab code ${CODE}`, organizer: { self: true }, creator: { email: "me@example.com" } };
  for (const [events, runs] of [[[invite], "ref-s"], [[invite, own], "ref-s with ref-c of me@example.com"]] as const) {
    const w = world([conn("s", "t"), conn("c", "t", "calendar")], { events: async () => [...events] });
    await w.run();
    assert.deepEqual(w.ran, [runs]);
  }
});

test("a Notion page is proven by the owner's own line, and runs for its writer", async () => {
  const block = (by: string, edited = by) => ({ type: "paragraph", paragraph: { rich_text: [{ plain_text: `Caltab code ${CODE}` }] }, created_by: { id: by }, last_edited_by: { id: edited } });
  for (const [results, runs] of [[[block("me", "bot")], []], [[block("me")], ["ref-n for me"]]] as const) {
    const w = world([conn("n", "t", "notion")], { notion: () => async () => ({ results }) });
    await w.run();
    assert.deepEqual(w.ran, runs);
  }
});

test("a second owner of the same thing is refused by the registry and not served", async () => {
  const said: string[] = [];
  const w = world([conn("a", "t")], {
    relayFor: () => async (_p, method = "GET", body: any) => {
      if (method === "GET") return { rows: [] };
      if (body.status === "active" && !body.lastTickAt) throw new ApiError(409, "taken");
      said.push(body.error);
      return {};
    },
  });
  await w.run();
  assert.deepEqual(w.ran, []);
  assert.match(said[0], /^another account already serves/);
});

test("one owner's failure or hang does not hold up the others, and a hung one is not started twice", async () => {
  let release!: () => void;
  const starts: string[] = [];
  const w = world([conn("hang", "h"), conn("bad", "b"), conn("ok", "o"), conn("ok2", "p")], {
    runSheet: async (_s, _r, _c, ref) => {
      starts.push(ref);
      if (ref === "ref-hang") await new Promise<void>((done) => (release = done));
      if (ref === "ref-bad") throw new ApiError(403, "google 403: the cell B2 says SECRET");
    },
  });
  await w.run();
  await w.run();
  assert.equal(starts.filter((r) => r === "ref-hang").length, 1);
  assert.equal(starts.filter((r) => r === "ref-ok").length, 2);
  assert.equal(w.status.get("ok").status, "active");
  assert.equal(w.status.get("bad").status, "error");
  assert.doesNotMatch(w.status.get("bad").error, /SECRET/);
  release();
});

test("idle owners are looked at every five minutes, busy ones every minute, and none before it is due", async () => {
  const w = world([conn("a", "idle"), conn("b", "busy"), conn("c", "later", "sheet", { nextAt: 2_000_000 })]);
  await w.run();
  assert.deepEqual([w.status.get("a").nextAt, w.status.get("b").nextAt], [1_000_000 + 295_000, 1_000_000 + 55_000]);
  assert.equal(w.status.has("c"), false);
  assert.ok(!w.asked.some((a) => a.startsWith("later")));
});

test("only the worker's key opens a Notion token box", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const box = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("ntn_example")).toString("base64");
  assert.equal(openBox(box, privateKey), "ntn_example");
  assert.equal(shown(new Error("anything with a token ntn_x")), "refresh failed; it is retried");
});

test("two owners saying the same thing get different row ids, and self-hosted ids are unchanged", async () => {
  const before = intentId("sheet", "buy 1 SOL", 5);
  const seen: string[] = [];
  const w = world([conn("a", "t1"), conn("b", "t2")], { runSheet: async () => void (await null, seen.push(intentId("sheet", "buy 1 SOL", 5))) });
  await w.run();
  assert.equal(new Set([...seen, before]).size, 3);
  assert.equal(intentId("sheet", "buy 1 SOL", 5), before);
});

test("once a minute's Google calls are spent, further sheets wait for the next minute", async () => {
  let now = 1_000_000;
  const ran: string[] = [];
  const list = Array.from({ length: 12 }, (_, i) => conn(`c${i}`, `t${i}`));
  const w = world(list, {
    now: () => now,
    runSheet: async (s, _r, _c, ref) => {
      for (let i = 0; i < 12; i++) await s.get(["Watches!A2:A51"], "FORMULA");
      ran.push(ref);
    },
  });
  await w.run();
  assert.ok(ran.length >= 3 && ran.length <= 6, `${ran.length} ran`);
  const first = ran.length;
  await w.run();
  assert.equal(ran.length, first);
  now += 61_000;
  await w.run();
  assert.ok(ran.length > first);
});

test("a connection's Notion databases are looked up once, and again after a failure", async () => {
  const store = new Map<string, number>();
  let made = 0;
  const run = (fail: boolean) => kept(store, "c", async () => ++made, async () => (fail ? Promise.reject(new Error("gone")) : undefined));
  await run(false);
  await run(false);
  assert.equal(made, 1);
  await assert.rejects(run(true));
  await run(false);
  assert.equal(made, 2);
});

test("an order says which connection it came through; nothing else is added to other calls", async () => {
  const sent: [string, any][] = [];
  const w = world([conn("a", "t")], {
    relayFor: () => async (path, method = "GET", body: any) => (sent.push([path, body]), { rows: [] }),
    runSheet: async (_s, relay) => {
      await relay("/v1/rows/000000000001", "PUT", { surface: "sheet" });
      await relay("/v1/watches/000000000002", "PUT", { market: "SOL" });
    },
  });
  await w.run();
  assert.deepEqual(sent.find(([p]) => p.startsWith("/v1/rows/"))![1], { surface: "sheet", connection: "a" });
  assert.deepEqual(sent.find(([p]) => p.startsWith("/v1/watches/"))![1], { market: "SOL" });
});

test("nothing a hosted refresh logs or reports carries what a cell said", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => void logged.push(a.join(" ")));
  process.env.WORKER_SERVICE_TOKEN = "x".repeat(32);
  t.after(() => delete process.env.WORKER_SERVICE_TOKEN);
  const leak = new ApiError(400, "google 400: Invalid value at 'data': \"my salary is 9000\"");
  const w = world([conn("a", "t")], { runSheet: async () => Promise.reject(leak) });
  await w.run();
  await share(async () => Promise.reject(leak), "sheet", 0, false, []);
  assert.doesNotMatch(logged.join("\n") + JSON.stringify([...w.status.values()]), /salary/);
  assert.ok(logged.length >= 2);
});
