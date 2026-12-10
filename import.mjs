// Import a Cloudflare D1 export into the local SQLite database.
// Usage (inside the container): node import.mjs /data/d1-export.sql
// Make the export with: npx wrangler d1 export stagedoor --remote --no-schema --output d1-export.sql
// Safe to run more than once: rows are upserted by primary key.
import fs from "node:fs";
import { openDb } from "./server.mjs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error("Usage: node import.mjs /data/d1-export.sql");
  process.exit(1);
}
const sql = fs
  .readFileSync(file, "utf8")
  .split("\n")
  .filter((l) => !/sqlite_sequence|_cf_|^\s*PRAGMA|^\s*(BEGIN|COMMIT)\b|^\s*CREATE\s/i.test(l))
  .join("\n")
  .replace(/^\s*INSERT\s+INTO/gim, "INSERT OR REPLACE INTO");

const db = openDb();
db.exec("BEGIN");
try {
  db.exec(sql);
  db.exec("COMMIT");
} catch (err) {
  db.exec("ROLLBACK");
  console.error("Import failed, nothing was changed:", err.message);
  process.exit(1);
}
const ev = db.prepare("SELECT COUNT(*) AS n, MIN(t) AS first, MAX(t) AS last FROM events").get();
const ro = db.prepare("SELECT version, length(data) AS bytes FROM roster WHERE id=1").get();
console.log(`Imported. events: ${ev.n} (${ev.first} to ${ev.last}); roster: ${ro ? `version ${ro.version}, ${ro.bytes} bytes` : "none"}`);
db.close();
