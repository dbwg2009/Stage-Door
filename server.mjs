// Stage Door sync server: an offline port of the Stage Door v5 Cloudflare Worker "stagedoor-sync".
// Same API (/health, POST /sync, POST /rotate), same schema, D1 swapped for SQLite (node:sqlite).
// No npm dependencies and nothing fetched from the internet at runtime.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "0.0.0.0";
const DB_PATH = process.env.DB_PATH || "/data/stagedoor.db";
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), "public");
const AUTH_TOKEN = process.env.AUTH_TOKEN || "";
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS) || 365;
const MAX_BODY = 5 * 1024 * 1024;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid    TEXT NOT NULL UNIQUE,
  t       TEXT NOT NULL,
  kid_id  TEXT NOT NULL,
  name    TEXT NOT NULL,
  dir     TEXT NOT NULL CHECK (dir IN ('IN','OUT')),
  device  TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_t ON events(t);
CREATE TABLE IF NOT EXISTS roster (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  data    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_throttle (
  ip    TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  first INTEGER NOT NULL DEFAULT 0,
  until INTEGER NOT NULL DEFAULT 0
);
`;

export function openDb(file = DB_PATH) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...CORS, ...headers });
  res.end(body);
}
function json(res, obj, status = 200) {
  send(res, status, JSON.stringify(obj), { "Content-Type": "application/json" });
}

// Same logic as the Worker's POST /sync, in one transaction.
export function sync(db, body, retentionDays = RETENTION_DAYS) {
  const lastSeq = Number(body.lastSeq) || 0;
  const pushEvents = Array.isArray(body.pushEvents) ? body.pushEvents.slice(0, 2000) : [];
  const clientRosterVersion = Number(body.rosterVersion) || 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    const ins = db.prepare(
      "INSERT OR IGNORE INTO events (uuid, t, kid_id, name, dir, device) VALUES (?,?,?,?,?,?)"
    );
    for (const e of pushEvents) {
      if (!e || typeof e.uuid !== "string" || e.uuid.length > 40) continue;
      ins.run(
        e.uuid,
        String(e.t).slice(0, 40),
        String(e.id).slice(0, 10),
        String(e.name).slice(0, 120),
        e.dir === "OUT" ? "OUT" : "IN",
        String(e.device || "").slice(0, 20)
      );
    }
    if (body.pushRoster && Number(body.pushRoster.version) > 0) {
      const v = Number(body.pushRoster.version);
      const cur = db.prepare("SELECT version FROM roster WHERE id=1").get();
      if (!cur || v > cur.version) {
        db.prepare(
          "INSERT INTO roster (id, version, data) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET version=excluded.version, data=excluded.data"
        ).run(v, JSON.stringify(body.pushRoster.kids || []));
      }
    }
    const cutoff = new Date(Date.now() - retentionDays * 864e5).toISOString();
    db.prepare("DELETE FROM events WHERE t < ?").run(cutoff);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const newEvents = db
    .prepare("SELECT seq, uuid, t, kid_id AS id, name, dir, device FROM events WHERE seq > ? ORDER BY seq LIMIT 5000")
    .all(lastSeq);
  const maxSeqRow = db.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM events").get();
  let roster = null;
  const r = db.prepare("SELECT version, data FROM roster WHERE id=1").get();
  if (r && r.version > clientRosterVersion) roster = { version: r.version, kids: JSON.parse(r.data) };
  return { seq: maxSeqRow.m, newEvents, roster };
}


// Live token: set by the app's "Change PIN" (/rotate) in settings, else AUTH_TOKEN from .env.
export function currentAuthToken(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key='auth_token'").get();
  return (row && row.value) || AUTH_TOKEN;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Simple brute-force guard (the token is derived from a short PIN): 10 bad tokens from one
// address within 10 minutes (distinct wrong tokens; repeats of the same one are not counted) locks that address out for 15 minutes.
const lastBadToken = new Map();
const FAIL_LIMIT = 10, FAIL_WINDOW = 10 * 60e3, LOCK_MS = 15 * 60e3;
function clientIp(req) {
  const peer = req.socket.remoteAddress || "";
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  // Only trust X-Forwarded-For from a local proxy (Caddy on this Pi / the Docker host).
  const local = /^(127\.|::1$|::ffff:127\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:172\.)/.test(peer);
  return (local && fwd) || peer;
}
function isThrottled(db, ip) {
  const r = db.prepare("SELECT until FROM auth_throttle WHERE ip=?").get(ip);
  return !!r && r.until > Date.now();
}
function noteFailure(db, ip) {
  const now = Date.now();
  const r = db.prepare("SELECT fails, first FROM auth_throttle WHERE ip=?").get(ip);
  let fails = 1, first = now;
  if (r && now - r.first < FAIL_WINDOW) { fails = r.fails + 1; first = r.first; }
  const until = fails >= FAIL_LIMIT ? now + LOCK_MS : 0;
  db.prepare(
    "INSERT INTO auth_throttle (ip, fails, first, until) VALUES (?,?,?,?) ON CONFLICT(ip) DO UPDATE SET fails=excluded.fails, first=excluded.first, until=excluded.until"
  ).run(ip, fails, first, until);
}
function clearFailures(db, ip) {
  lastBadToken.delete(ip);
  db.prepare("DELETE FROM auth_throttle WHERE ip=?").run(ip);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
};

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Stage Door</title>
<body style="font-family:system-ui;max-width:36em;margin:3em auto;padding:0 1em">
<h1>Stage Door sync server is running</h1>
<p>No front end has been installed yet. Copy the Stage Door app files (index.html and friends)
into the <code>public/</code> folder next to <code>compose.yaml</code>, then reload this page.</p>
<p>Health check: <a href="/health">/health</a></p></body>`;

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(path.normalize(PUBLIC_DIR + path.sep))) return send(res, 403, "forbidden");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA fallback: unknown paths without a file extension get index.html
      const index = path.join(PUBLIC_DIR, "index.html");
      if (!path.extname(rel) && fs.existsSync(index)) return sendFile(res, index);
      if (pathname === "/") return send(res, 200, PLACEHOLDER, { "Content-Type": "text/html; charset=utf-8" });
      return send(res, 404, "not found");
    }
    sendFile(res, file);
  });
}
function sendFile(res, file) {
  const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  const cache = /\.html$|sw\.js$|\.webmanifest$/.test(file) ? "no-cache" : "public, max-age=3600";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": cache });
  fs.createReadStream(file).pipe(res);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createServer(db) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method === "OPTIONS") return send(res, 204, null);
      if (url.pathname === "/health") return json(res, { ok: true });

      if (url.pathname === "/sync" || url.pathname === "/rotate") {
        const ip = clientIp(req);
        if (isThrottled(db, ip)) return json(res, { error: "too many attempts, wait 15 minutes" }, 429);
        const auth = req.headers["authorization"] || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const expected = currentAuthToken(db);
        if (!expected || !safeEqual(token, expected)) {
          // A tablet still holding an old token retries every 25 s; count each distinct wrong token once.
          if (lastBadToken.get(ip) !== token) { lastBadToken.set(ip, token); noteFailure(db, ip); }
          return json(res, { error: "unauthorised" }, 401);
        }
        clearFailures(db, ip);
        if (req.method !== "POST") return json(res, { error: "not found" }, 404);
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return json(res, { error: "bad json" }, 400); }
        if (url.pathname === "/rotate") {
          // PIN change from the app: store the new token; it then overrides AUTH_TOKEN in .env.
          const nt = String((body && body.newToken) || "");
          if (!/^[0-9a-f]{64}$/.test(nt)) return json(res, { error: "bad token format" }, 400);
          db.prepare(
            "INSERT INTO settings (key, value) VALUES ('auth_token', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
          ).run(nt);
          return json(res, { ok: true });
        }
        return json(res, sync(db, body || {}));
      }

      if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res, url.pathname);
      return json(res, { error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) json(res, { error: "server error" }, 500);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  if (!AUTH_TOKEN) console.warn("WARNING: AUTH_TOKEN is not set; /sync refuses every request until it is set or a PIN change stores one.");
  const db = openDb();
  const server = createServer(db);
  server.listen(PORT, HOST, () => console.log(`Stage Door listening on ${HOST}:${PORT}, db ${DB_PATH}`));
  const stop = () => server.close(() => { db.close(); process.exit(0); });
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
