# Stage Door (self-hosted)

Rehearsal sign-in and fire register for youth theatre: a tablet web app (PIN-locked, works
offline, syncs between devices) and a small sync server. This is a self-hosted build of
Stage Door v5 that runs anywhere Docker does, including a Raspberry Pi on a network with no
internet.

- **Server:** Node 24 with its built-in SQLite. No npm packages, nothing fetched at runtime.
- **App:** a single `public/index.html` plus service worker; no CDN, fonts or external scripts.
- **One container** serves both, on `127.0.0.1:8787` by default. Put a TLS reverse proxy in front:
  the app's PIN encryption needs HTTPS (a browser "secure context").

Throughout, replace:

| Placeholder | Meaning | Example |
| --- | --- | --- |
| `stagedoor.example.lan` | the name tablets will open | `stagedoor.theatre.home.arpa` |
| `user@host` | SSH login on the server | `pi@showpi` |
| `8787` | local port (`STAGEDOOR_PORT` in `.env`) | any free port |

## 1. Get the code

On the server, while it has internet (this repo is private, so log in to GitHub first, e.g.
with `gh auth login` or a personal access token):

```bash
git clone https://github.com/dbwg2009/stage-door.git ~/stagedoor
cd ~/stagedoor
```

**No internet on the server?** Clone on a laptop, then copy it over:

```bash
git clone https://github.com/dbwg2009/stage-door.git stagedoor
scp -r stagedoor user@host:~/
```

Updating later: `cd ~/stagedoor && git pull && docker compose up -d --build`.

## 2. Configure

```bash
cd ~/stagedoor
mkdir -p data && sudo chown -R 1000:1000 data   # the container runs as uid 1000
cp .env.example .env
read -s -p "Production PIN: " PIN; echo
sed -i "s/^AUTH_TOKEN=.*/AUTH_TOKEN=$(printf 'stagedoor-auth|%s' "$PIN" | sha256sum | cut -d' ' -f1)/" .env
unset PIN
nano .env   # optional: change STAGEDOOR_PORT or RETENTION_DAYS
```

The app never sends the PIN; it sends `sha256("stagedoor-auth|" + PIN)` as a bearer token, so
that is what goes in `.env`. Unlock the app and its Log tab shows the same token, if you want
to check. After a **Change PIN** in the app, the new token is kept in the database and `.env` is
no longer used.

## 3. Build and start

Building needs internet once (to pull `node:24-bookworm-slim`):

```bash
docker compose up -d --build
curl -s http://127.0.0.1:8787/health   # {"ok":true}
docker compose ps                       # STATUS should become (healthy)
```

**Server never online?** Build the image on another machine and carry it over:

```bash
docker buildx build --platform linux/arm64 -t stagedoor:local --load .   # arm64 for a Pi
docker save stagedoor:local | gzip > stagedoor-image.tar.gz
# on the server:
gunzip -c stagedoor-image.tar.gz | docker load
docker compose up -d
```

`restart: unless-stopped` brings it back after a reboot, as long as Docker starts at boot.

## 4. Reverse proxy (Caddy example)

```caddy
stagedoor.example.lan {
	tls internal
	reverse_proxy 127.0.0.1:8787
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
curl -s https://stagedoor.example.lan/health
```

- `tls internal` uses Caddy's own CA. Every tablet must trust that root certificate
  (on iPad: install the profile, then turn it on in Settings → General → About →
  Certificate Trust Settings). Use a normal certificate instead if the name is public.
- If Caddy runs in Docker, proxy to `host.docker.internal:8787` (with
  `extra_hosts: ["host.docker.internal:host-gateway"]`) or put both containers on one network
  and use `stagedoor:8787`.
- The name must resolve to the server on the tablets' network (local DNS or router).

## 5. Tablets

1. Open `https://stagedoor.example.lan` and Add to Home Screen.
2. Enter the production PIN. It checks it with the server and pulls the roster and log.
3. Log tab: the Server URL is the page's own address; press **Sync now**.

The app uses the address it was loaded from as its server. A device that still has an old
`*.workers.dev` server saved is moved over automatically. Each address keeps its own local
data, so sync tablets to the old server before switching.

## Moving from Cloudflare (optional)

The original ran on a Cloudflare Worker + D1. To bring the data across (read-only on Cloudflare):

```bash
# on a machine with Wrangler logged in
npx wrangler d1 export <your-d1-name> --remote --no-schema --output d1-export.sql
scp d1-export.sql user@host:~/stagedoor/data/
# on the server
cd ~/stagedoor && docker compose run --rm stagedoor node import.mjs /data/d1-export.sql
```

It prints the number of events imported and the roster version. Safe to re-run.

## API

| Endpoint | Auth | |
| --- | --- | --- |
| `GET /health` | none | `{"ok":true}` |
| `POST /sync` | Bearer token | push events / roster, pull everything after `lastSeq` |
| `POST /rotate` | Bearer token | `{"newToken": "<64 hex>"}`, used by Change PIN |
| `GET /*` | none | the app from `public/` |

Ten wrong tokens from one device within 10 minutes lock that device out for 15 minutes
(repeats of the same stale token count once). Events older than `RETENTION_DAYS` are deleted
on each sync.

## Running it

```bash
cd ~/stagedoor
docker compose logs -f      # live logs
docker compose restart
docker compose stop && tar -czf ~/stagedoor-backup-$(date +%F).tar.gz data && docker compose start   # backup
```

`data/`, `.env` and `*.sql` are git-ignored: they hold names, sign-in times and the token.

## Files

`server.mjs` server · `import.mjs` D1 import · `Dockerfile` · `compose.yaml` · `.env.example` ·
`public/` the app.

## Data protection

Sign-in data is about children. Encryption on the tablets and the retention purge are security
measures, not full compliance: the school or production company is the data controller, so
confirm lawful basis and retention with whoever handles data protection.
