# Stage Door on mcs-ctrl-pi (offline)

An offline port of Stage Door v5: the tablet app (`public/`) and its sync server (the Cloudflare
Worker `stagedoor-sync` + D1 database `stagedoor`). Same API, same tables, same behaviour; D1 is
now a SQLite file on the Pi and the app is served from the Pi too. No npm packages, no CDN, and no
internet needed once the image is built.

| | Cloudflare | Pi |
| --- | --- | --- |
| Runtime | Workers | Node 24 in Docker (`stagedoor` container) |
| Database | D1 `stagedoor` | `~/stagedoor/data/stagedoor.db` (SQLite, WAL) |
| KV / R2 | none used | none |
| App | Cloudflare Pages | `~/stagedoor/public/` (served by the same container) |
| Secret | `AUTH_TOKEN` | `AUTH_TOKEN` in `~/stagedoor/.env` (derived from the production PIN) |
| URL | workers.dev | https://stagedoor.mcs.home.arpa (Caddy, `tls internal`) → `127.0.0.1:8787` |

Endpoints: `GET /health`, `POST /sync` and `POST /rotate` (Bearer token), and the app at `/`.
Added on the Pi: 10 wrong tokens from one device in 10 minutes locks that device out for 15 minutes.

## 1. Copy the folder to the Pi

From your laptop, in the folder where you unpacked `stagedoor-pi.tar.gz`:

```bash
scp stagedoor-pi.tar.gz mcsdrama@mcs-ctrl-pi:~
ssh mcsdrama@mcs-ctrl-pi
```

On the Pi:

```bash
mkdir -p ~/stagedoor && tar -xzf ~/stagedoor-pi.tar.gz -C ~/stagedoor --strip-components=1
cd ~/stagedoor
mkdir -p data && sudo chown -R 1000:1000 data
cp .env.example .env
read -s -p "Production PIN: " PIN; echo
sed -i "s/^AUTH_TOKEN=.*/AUTH_TOKEN=$(printf 'stagedoor-auth|%s' "$PIN" | sha256sum | cut -d' ' -f1)/" .env
unset PIN
```

The app never sends the PIN; it sends `sha256("stagedoor-auth|" + PIN)` as its token, so that is
what goes in `.env`. Use the same PIN as on Cloudflare if you want the tablets' PIN to stay the
same. You can check it: unlock the app and the Log tab shows the same token.
After a **Change PIN** in the app, the new token is stored in the database and `.env` is ignored.

## 2. Build the image (needs internet once)

If the Pi can get online (e.g. temporarily on another network):

```bash
cd ~/stagedoor && docker compose build
```

If the Pi never gets online, build on any machine with Docker and internet, then carry it over on USB:

```bash
docker buildx build --platform linux/arm64 -t stagedoor:local --load .
docker save stagedoor:local | gzip > stagedoor-image.tar.gz
# on the Pi:
gunzip -c stagedoor-image.tar.gz | docker load
```

## 3. Bring over the data from Cloudflare (optional)

On a machine with internet and Wrangler logged in to your Cloudflare account. This only reads
from Cloudflare; nothing there is changed.

```bash
npx wrangler d1 export stagedoor --remote --no-schema --output d1-export.sql
scp d1-export.sql mcsdrama@mcs-ctrl-pi:~/stagedoor/data/
```

On the Pi:

```bash
cd ~/stagedoor
docker compose run --rm stagedoor node import.mjs /data/d1-export.sql
```

It prints the event count (expect 608 events, 7–10 July 2026) and the roster version. Safe to re-run.
Sign-ins older than `RETENTION_DAYS` (365) are pruned on the next sync, as on Cloudflare.

## 4. Start it

```bash
cd ~/stagedoor
docker compose up -d
curl -s http://127.0.0.1:8787/health        # {"ok":true}
docker compose ps                            # STATUS should say (healthy)
```

`restart: unless-stopped` brings it back after a reboot (Docker is enabled at boot).

## 5. Caddy

Add this to `/etc/caddy/Caddyfile` beside the Snipe-IT / Companion / Homepage blocks:

```caddy
stagedoor.mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:8787
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
curl -s https://stagedoor.mcs.home.arpa/health
```

If Caddy itself runs in Docker rather than on the host, use `reverse_proxy host.docker.internal:8787`
(with `extra_hosts: ["host.docker.internal:host-gateway"]` on the Caddy service), or put both
containers on one Docker network and use `reverse_proxy stagedoor:8787`.

Name resolution: point `stagedoor.mcs.home.arpa` at the Pi wherever the other `*.mcs.home.arpa`
names are set up. Devices must already trust Caddy's local root CA (the same one Snipe-IT uses).

## 6. The tablets

`public/` is your Stage Door v5 app with three changes: the default server is the page's own
address (so `https://stagedoor.mcs.home.arpa`), a device that still has a `workers.dev` server
saved is moved over automatically, and the service worker cache is renamed so tablets fetch the
new copy. It already had no CDN, font or script links, so it runs fully offline.

On each tablet (the iPad must trust Caddy's local root CA first, or the PIN crypto and offline
mode will not work):

1. Open https://stagedoor.mcs.home.arpa and Add to Home Screen.
2. Enter the production PIN. It checks the PIN with the Pi and pulls the roster and log.
3. Log tab: Server URL should show `https://stagedoor.mcs.home.arpa`; press Sync now.

This is a new address, so tablets start fresh; anything queued on a tablet that never synced to
Cloudflare stays on the old `pages.dev` copy. Sync them all online before moving over.

No restart needed after changing files in `public/`: it is mounted read-only into the container.

## Everyday

```bash
cd ~/stagedoor
docker compose logs -f                 # live logs
docker compose restart                 # restart
docker compose stop && tar -czf ~/stagedoor-backup-$(date +%F).tar.gz data && docker compose start   # backup
```

Files: `server.mjs` (the server), `import.mjs` (D1 import), `Dockerfile`, `compose.yaml`, `.env.example`.
