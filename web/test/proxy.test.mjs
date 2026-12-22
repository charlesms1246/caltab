import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { NextRequest } from "next/server.js";

// Next resolves this name for itself; Node wants the file
registerHooks({ resolve: (name, context, next) => next(name === "next/server" ? "next/server.js" : name, context) });

process.env.RELAY_URL = "https://relay.test";
process.env.PROXY_SECRET = "s".repeat(32);
const { config, proxy } = await import("../proxy.ts");

/** What the relay would receive. */
function forwarded(path, headers = {}) {
  const res = proxy(new NextRequest(`https://site.test${path}`, { headers }));
  const names = res.headers.get("x-middleware-override-headers").split(",");
  return { url: res.headers.get("x-middleware-rewrite"), headers: Object.fromEntries(names.map((n) => [n, res.headers.get(`x-middleware-request-${n}`)])) };
}

const spoofed = { "x-tenant": "someone", "x-mcp-version": "1", "x-caltab-proxy": "guess", "x-client-ip": "1.2.3.4", "x-real-ip": "10.0.0.1" };

test("a visitor cannot name a tenant, pose as the proxy or bring a service token", () => {
  const got = forwarded("/api/rows?x=1", { ...spoofed, authorization: "Bearer evil", cookie: "__Host-caltab=abc" });
  assert.equal(got.url, "https://relay.test/v1/rows?x=1");
  for (const name of ["x-tenant", "x-mcp-version", "authorization"]) assert.ok(!(name in got.headers), name);
  assert.equal(got.headers["x-caltab-proxy"], "s".repeat(32));
  assert.equal(got.headers["x-client-ip"], "10.0.0.1");
  assert.equal(got.headers.cookie, "__Host-caltab=abc");
});

test("/v1 takes a user's own token and never a browser's session", () => {
  const got = forwarded("/v1/rows", { authorization: "Bearer ct_abc", cookie: "__Host-caltab=abc" });
  assert.equal(got.headers.authorization, "Bearer ct_abc");
  assert.ok(!("cookie" in got.headers));
});

test("with a relay but no secret, nothing is forwarded", () => {
  const secret = process.env.PROXY_SECRET;
  delete process.env.PROXY_SECRET;
  const res = proxy(new NextRequest("https://site.test/api/rows"));
  process.env.PROXY_SECRET = secret;
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("x-middleware-rewrite"), null);
});

test("the AI connector goes through as it is, with its token, and without the visitor's session", () => {
  const token = "ct_" + "a".repeat(43);
  const header = forwarded("/mcp", { authorization: `Bearer ${token}`, cookie: "__Host-caltab=abc", "x-tenant": "someone" });
  assert.equal(header.url, "https://relay.test/mcp");
  assert.equal(header.headers.authorization, `Bearer ${token}`);
  for (const name of ["cookie", "x-tenant"]) assert.ok(!(name in header.headers), name);
  assert.equal(header.headers["x-caltab-proxy"], "s".repeat(32));
  assert.equal(forwarded(`/mcp/${token}`).url, `https://relay.test/mcp/${token}`);
});

test("a stop's page, its script and its calls reach the relay as they are", () => {
  for (const path of ["/stop/0a1b2c3d4e5f?k=secret", "/stop/0a1b2c3d4e5f/state", "/stop/0a1b2c3d4e5f/tx", "/stop.js"]) assert.equal(forwarded(path).url, `https://relay.test${path}`);
  for (const path of ["/stop/:path*", "/stop.js"]) assert.ok(config.matcher.includes(path), path);
  assert.equal(forwarded("/api/stops/0a1b2c3d4e5f").url, "https://relay.test/v1/stops/0a1b2c3d4e5f");
});
