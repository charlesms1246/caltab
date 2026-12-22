// The one SQLite file. Everything kept belongs to a tenant, a wallet address; "" is a self-hosted
// relay's single owner.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// A table whose key must include the tenant is remade; ids are chosen by clients and may repeat across tenants.
const KEYED = ["rows", "watches", "hedges"];
const TABLES: Record<string, string> = {
  rows: "id TEXT NOT NULL, body TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT '', PRIMARY KEY (tenant, id)",
  watches: "id TEXT NOT NULL, body TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT '', PRIMARY KEY (tenant, id)",
  fired: "watch TEXT NOT NULL, at INTEGER NOT NULL, value REAL, row TEXT, tenant TEXT NOT NULL DEFAULT ''",
  drafts: "at INTEGER NOT NULL, tenant TEXT NOT NULL DEFAULT ''",
  hedges: "tenant TEXT NOT NULL DEFAULT '', surface TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (tenant, surface)",
  policy: "tenant TEXT PRIMARY KEY, body TEXT NOT NULL",
  tenants: "tenant TEXT PRIMARY KEY, body TEXT NOT NULL",
  telegram: "tenant TEXT PRIMARY KEY, body TEXT NOT NULL",
  connections: "id TEXT PRIMARY KEY, tenant TEXT NOT NULL, body TEXT NOT NULL",
  events: "tenant TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, text TEXT NOT NULL",
  stops: "id TEXT NOT NULL, body TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT '', PRIMARY KEY (tenant, id)",
  made: "tenant TEXT NOT NULL, at INTEGER NOT NULL",
  sessions: "hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, expires INTEGER NOT NULL",
  tokens: "id TEXT PRIMARY KEY, tenant TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, created INTEGER NOT NULL",
};

/** `home`: the tenant that data from before tenants goes to, once. */
export function openDb(file: string, home = "") {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000"); // a replicator may hold the file for a moment
  const info = (table: string) => db.prepare(`SELECT name, pk FROM pragma_table_info('${table}')`).all() as { name: string; pk: number }[];
  const there = Object.keys(TABLES).filter((t) => info(t).length);
  // from before tenants, or from before the tenant was part of the key
  const old = there.filter((t) => !info(t).some((c) => c.name === "tenant" && (c.pk || !KEYED.includes(t))));
  const moving = home && there.some((t) => old.includes(t) || db.prepare(`SELECT 1 FROM ${t} WHERE tenant = '' LIMIT 1`).get());
  // a copy as it was, before anything is moved
  if ((old.length || moving) && file !== ":memory:" && !existsSync(`${file}.before-tenants`)) db.prepare("VACUUM INTO ?").run(`${file}.before-tenants`);
  db.exec("BEGIN");
  for (const table of old) {
    const had = info(table).map((c) => c.name);
    if (KEYED.includes(table) || table === "policy") {
      db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old; CREATE TABLE ${table} (${TABLES[table]})`);
      const keep = ["id", "surface", "body", "tenant"].filter((c) => had.includes(c) && (table !== "policy" || c !== "id")).join(", ");
      db.exec(`INSERT INTO ${table} (${keep}${had.includes("tenant") ? "" : ", tenant"}) SELECT ${keep}${had.includes("tenant") ? "" : ", ''"} FROM ${table}_old`);
      db.exec(`DROP TABLE ${table}_old`);
    } else db.exec(`ALTER TABLE ${table} ADD COLUMN tenant TEXT NOT NULL DEFAULT ''`);
  }
  for (const [table, shape] of Object.entries(TABLES)) db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${shape})`);
  db.exec("CREATE INDEX IF NOT EXISTS rows_status ON rows (json_extract(body, '$.status'))");
  db.exec("CREATE INDEX IF NOT EXISTS fired_by_tenant ON fired (tenant, at)");
  db.exec("CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS joins (ip TEXT NOT NULL, at INTEGER NOT NULL)");
  if (home) for (const table of Object.keys(TABLES)) db.prepare(`UPDATE OR IGNORE ${table} SET tenant = ? WHERE tenant = ''`).run(home);
  db.exec("COMMIT");
  return db;
}

const KEPT_EVENTS = 500;

/** The tenant's log. A repeat of the last thing said about `ref` is not written again: surfaces retry. */
export function logEvent(db: DatabaseSync, tenant: string, kind: string, ref: string, text = "") {
  const last = db.prepare("SELECT kind, text FROM events WHERE tenant = ? AND ref = ? ORDER BY rowid DESC LIMIT 1").get(tenant, ref) as { kind: string; text: string } | undefined;
  if (last?.kind === kind && last.text === text) return;
  db.prepare("INSERT INTO events (tenant, at, kind, ref, text) VALUES (?, ?, ?, ?, ?)").run(tenant, Date.now(), kind, ref, text.slice(0, 300));
  db.prepare("DELETE FROM events WHERE tenant = ?1 AND rowid <= (SELECT rowid FROM events WHERE tenant = ?1 ORDER BY rowid DESC LIMIT 1 OFFSET ?2)").run(tenant, KEPT_EVENTS);
}

export const events = (db: DatabaseSync, tenant: string) => db.prepare("SELECT at, kind, ref, text FROM events WHERE tenant = ? ORDER BY rowid DESC LIMIT 200").all(tenant);
