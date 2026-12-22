// What an AI agent's token may do. The limits live here, in the relay, so no client can skip them.
import { randomBytes } from "node:crypto";
import { address } from "@solana/kit";
import type { Venue } from "./order.ts";
import { RowError, type rowStore } from "./rows.ts";

export type Agent = { token: string; wallet: string; maxNotionalUsd?: number; draftsPerDay?: number; markets?: string[] | null };

const MAX_WINDOW_MS = 7 * 86_400_000;
const FIELDS = ["market", "side", "units", "limitPrice", "notBefore", "notAfter", "reduceOnly"];

// Only reads, its own drafts and its own watches. Everything else, including the calendar feed, is refused.
export const agentMay = (method: string, path: string) =>
  method === "GET"
    ? /^\/v1\/(state|policy|hedges|rows|watches|watches\/fired|book\/[A-Za-z0-9]{1,16}|pm\/[A-Za-z0-9_-]{1,64}|rows\/[0-9a-f]{12}\/audit)$/.test(path)
    : (method === "PUT" || method === "DELETE") && /^\/v1\/(rows|watches)\/[0-9a-f]{12}$/.test(path);

// The hosted worker: one tenant's orders, watches and hedge results. No limits, feed or button links.
export const workerMay = (method: string, path: string) =>
  method === "GET" && (agentMay("GET", path) || path === "/v1/settings" || path === "/v1/export" || path === "/v1/bond" || path === "/v1/stops")
    ? true
    : (/^\/v1\/(rows|watches|stops)\/[0-9a-f]{12}$/.test(path) && (method === "PUT" || method === "DELETE")) ||
      (/^\/v1\/watches\/[0-9a-f]{12}\/fired$/.test(path) && method === "POST") ||
      (/^\/v1\/hedges\/[a-z]{1,16}$/.test(path) && method === "PUT");

export function drafts(rows: ReturnType<typeof rowStore>, agent: Agent | null) {
  const { db, tenant } = rows;
  // an empty setting means no list, not an empty one
  const listed = agent?.markets?.map((m) => m.trim()).filter(Boolean);
  const markets = listed?.length ? listed : null;
  const today = () => (db.prepare("SELECT count(*) AS n FROM drafts WHERE tenant = ? AND at > ?").get(tenant, Date.now() - 86_400_000) as { n: number }).n;

  return {
    // A new pending sign-at-time row for the one agent wallet. The user still reviews and signs it.
    put(id: string, body: any, venue: Venue, mark: (market: string) => number, surface = "ai") {
      if (!agent) throw new RowError(409, "agent drafts are not configured");
      if (rows.get(id)) throw new RowError(409, "an agent can only make new rows");
      if (typeof body !== "object" || body === null) throw new RowError(400, "body must be an object");
      const extra = Object.keys(body).find((k) => !FIELDS.includes(k));
      if (extra) throw new RowError(400, `an agent may not set ${extra}`);
      if (markets && !markets.includes(body.market)) throw new RowError(403, `agents may not trade ${body.market}`);
      const max = agent.maxNotionalUsd ?? 1000;
      if (!(body.units * body.limitPrice <= max)) throw new RowError(403, `over the agent limit of ${max} USD per order`);
      // a few seconds over, for a watch's window of exactly a week
      if (!(body.notAfter - body.notBefore <= MAX_WINDOW_MS + 5000)) throw new RowError(403, "an agent's order window is at most 7 days");
      const perDay = agent.draftsPerDay ?? 20;
      // counted when made, so removing a row does not give the allowance back
      if (today() >= perDay) throw new RowError(429, `the agent has used its ${perDay} drafts for the last 24 hours`);
      const made = rows.put(id, { ...body, wallet: agent.wallet, mode: "sign" }, venue, mark, "agent", true, { surface });
      db.prepare("INSERT INTO drafts (at, tenant) VALUES (?, ?)").run(Date.now(), tenant);
      return made;
    },
    newId: () => randomBytes(6).toString("hex"),
  };
}

export function checkAgent(agent: Agent, ownerToken: string) {
  if (agent.token.length < 32 || agent.token === ownerToken) throw new Error("RELAY_AGENT_TOKEN must be at least 32 characters and differ from RELAY_TOKEN");
  address(agent.wallet); // throws if AGENT_WALLET is not an address
}
