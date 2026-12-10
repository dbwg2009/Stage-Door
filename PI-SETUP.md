# MCS control Pi: full setup guide

How `mcs-ctrl-pi` was built (9–10 Dec 2026), so it can be rebuilt from a blank SD card.
This is a temporary home for the guide; the generic Stage Door install is in [README.md](README.md).

No passwords, keys or tokens are in this file. Where one is needed it says `<…>`: keep the real
values somewhere safe (not in git).

## Contents

1. [Overview, port map and names](#1-overview-port-map-and-names)
2. [Base OS and storage](#2-base-os-and-storage)
3. [Networking: addresses, DNS and DHCP (dnsmasq)](#3-networking-addresses-dns-and-dhcp-dnsmasq)
4. [Time: chrony and the RTC](#4-time-chrony-and-the-rtc)
5. [Docker](#5-docker)
6. [Caddy and the local CA](#6-caddy-and-the-local-ca)
7. [Snipe-IT](#7-snipe-it)
8. [Bitfocus Companion](#8-bitfocus-companion)
9. [Cockpit](#9-cockpit)
10. [Homepage](#10-homepage)
11. [Stage Door](#11-stage-door)
12. [Full Caddyfile](#12-full-caddyfile)
13. [Backups (planned)](#13-backups-planned)
14. [Troubleshooting](#14-troubleshooting)

---

## 1. Overview, port map and names

| | |
| --- | --- |
| Hardware | Raspberry Pi 5, official PSU, official RTC battery, active cooler. NVMe HAT fitted but **not used yet** (see 2.2) |
| OS | Raspberry Pi OS (64-bit), booting from SD card |
| Hostname / user | `mcs-ctrl-pi` / `mcsdrama` |
| Home test network | `192.168.1.111` |
| Show network | `10.102.10.30` / 16, no gateway (this Pi is the show network's DHCP, DNS and NTP server) |
| Domain | `mcs.home.arpa` (served by dnsmasq on the Pi; every name points at the Pi) |
| HTTPS | Caddy with `tls internal` for every site; devices trust Caddy's root CA |

Every web app listens on **localhost only** (except where noted) and is reached through Caddy.

| Port | Service | Bound to | Public name |
| --- | --- | --- | --- |
| 22 | SSH | all | – |
| 53 | dnsmasq (DNS) | all | – |
| 67/udp | dnsmasq (DHCP, show network only) | eth0 | – |
| 80 / 443 | Caddy | all | everything below |
| 123/udp | chrony (NTP) | all | – |
| 3000 | Homepage (dashboard) | 127.0.0.1 | https://mcs.home.arpa |
| 8000 | Companion | all (Companion's own default) | https://companion.mcs.home.arpa |
| 8080 | Snipe-IT | 127.0.0.1 | https://snipeit.mcs.home.arpa |
| 8787 | Stage Door | 127.0.0.1 | https://stagedoor.mcs.home.arpa |
| 9090 | Cockpit | all (Cockpit's socket) | https://cockpit.mcs.home.arpa |
| – | Caddy root CA download | – | http://certs.mcs.home.arpa (plain HTTP on purpose) |

Free for future use: anything not above. Avoid 8000/8080/3000/9090/8787.

---

## 2. Base OS and storage

### 2.1 Flash and first boot

1. Raspberry Pi Imager → Raspberry Pi 5 → Raspberry Pi OS (64-bit) → SD card.
   In the Imager settings: hostname `mcs-ctrl-pi`, user `mcsdrama` (own password), enable SSH,
   locale Europe/London, keyboard GB. Wi-Fi only if needed for the first setup.
2. Boot, then:

```bash
ssh mcsdrama@mcs-ctrl-pi.local
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git curl ca-certificates
sudo rpi-eeprom-update -a     # latest bootloader; reboot if it updated
sudo reboot
```

### 2.2 NVMe (parked)

The ib-tronic HAT + Lexar EQ790 drops off the PCIe bus, so the Pi stays on the SD card for now.

Already tried, **none fixed it**:

- `PCIE_PROBE=1` in the EEPROM config (`sudo rpi-eeprom-config --edit`)
- `dtparam=pciex1` and `dtparam=pciex1_gen=2` in `/boot/firmware/config.txt`
- `nvme_core.default_ps_max_latency_us=0 pcie_aspm=off pcie_port_pm=off` in `/boot/firmware/cmdline.txt`

Still to try:

1. The HAT's 5 V solder-pad jumpers (power the drive from 5 V rather than the FFC's 3.3 V feed).
2. A different drive (a Gen3 NVMe known to work on the Pi 5).

Once the drive stays up (`lsblk` shows `nvme0n1` after an hour under load, and `dmesg | grep -i nvme`
shows no resets), clone and switch:

```bash
git clone https://github.com/geerlingguy/rpi-clone.git && cd rpi-clone && sudo cp rpi-clone rpi-clone-setup /usr/local/sbin
sudo rpi-clone nvme0n1
sudo rpi-eeprom-config --edit     # BOOT_ORDER=0xf416 (NVMe, then SD, then USB)
sudo reboot
```

---

## 3. Networking: addresses, DNS and DHCP (dnsmasq)

### 3.1 Addresses

Raspberry Pi OS uses NetworkManager. The Pi has one Ethernet port; it is set to the address of
whichever network it is plugged into. Example profiles (check the connection names with
`nmcli con show`):

```bash
# Show network: static, no gateway, DNS is itself
sudo nmcli con add type ethernet ifname eth0 con-name show \
  ipv4.method manual ipv4.addresses 10.102.10.30/16 ipv4.gateway "" ipv4.dns 127.0.0.1 \
  ipv4.never-default yes ipv6.method disabled
# Home test network: static 192.168.1.111 (gateway = your router)
sudo nmcli con add type ethernet ifname eth0 con-name home \
  ipv4.method manual ipv4.addresses 192.168.1.111/24 ipv4.gateway 192.168.1.1 ipv4.dns "127.0.0.1 192.168.1.1"
sudo nmcli con up show     # or: sudo nmcli con up home
```

Show network address plan (from the tech-access wiki): `10.101.0.0/16` lighting (sACN),
`10.102.0.0/16` control. DHCP pool `10.102.200.x` is for Wi-Fi devices only. `10.102.10.30` was
the Pico DHCP server's address in the original plan; this Pi now does that job.

### 3.2 dnsmasq

```bash
sudo apt install -y dnsmasq
sudo nano /etc/dnsmasq.d/mcs.conf
```

`/etc/dnsmasq.d/mcs.conf`:

```ini
# Every *.mcs.home.arpa name (and mcs.home.arpa itself) points at this Pi
domain=mcs.home.arpa
local=/mcs.home.arpa/
address=/mcs.home.arpa/192.168.1.111      # at home; use 10.102.10.30 on the show network

# --- DHCP: show network only. Leave commented out at home (your router does DHCP there) ---
#interface=eth0
#dhcp-range=10.102.200.50,10.102.200.250,255.255.0.0,12h
#dhcp-option=option:router                 # empty = no gateway (air-gapped)
#dhcp-option=option:dns-server,10.102.10.30
#dhcp-option=option:ntp-server,10.102.10.30
```

```bash
sudo systemctl enable --now dnsmasq
sudo systemctl restart dnsmasq
dig +short snipeit.mcs.home.arpa @127.0.0.1     # should print the Pi's address
```

**At home:** point a device's DNS (or the router's DNS) at `192.168.1.111` to use the names.
**On the show network:** change the `address=` line to `10.102.10.30`, uncomment the DHCP block,
restart dnsmasq. Only one DHCP server may run on the show network.

---

## 4. Time: chrony and the RTC

The show network has no internet, so the Pi is the clock for everything (Nomad PC, lock boxes).

```bash
sudo apt install -y chrony
sudo nano /etc/chrony/conf.d/mcs.conf
```

`/etc/chrony/conf.d/mcs.conf`:

```ini
# Serve time even with no upstream (stratum 8 = "trust me, but anything real wins")
local stratum 8
allow 192.168.1.0/24
allow 10.102.0.0/16
# Keep the Pi 5's hardware RTC in step
rtcsync
```

```bash
sudo systemctl restart chrony
chronyc tracking
chronyc clients
```

**RTC battery:** official Raspberry Pi RTC battery on the J5 connector. A CR2032 in a holder works
too, but **never set `dtparam=rtc_bbat_vchg`** with a CR2032: that charges the battery, and a
CR2032 must not be charged.

**Nomad PC (Windows)**, in an admin PowerShell:

```powershell
w32tm /config /manualpeerlist:10.102.10.30 /syncfromflags:manual /update
w32tm /resync
w32tm /stripchart /computer:10.102.10.30 /samples:5    # test: offsets should be small
```

---

## 5. Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker mcsdrama
# log out and back in, then:
docker run --rm hello-world
```

Docker starts at boot, and every container below uses `restart: unless-stopped`.

---

## 6. Caddy and the local CA

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

Put the [full Caddyfile](#12-full-caddyfile) in `/etc/caddy/Caddyfile`, then:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

`tls internal` makes Caddy its own certificate authority. The root certificate is at:

```
/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt
```

The Caddyfile serves that folder at **http://certs.mcs.home.arpa** (plain HTTP, because a device
can't use HTTPS until it trusts the CA). Install `root.crt` once on every device:

| Device | How |
| --- | --- |
| Windows | Double-click `root.crt` → Install Certificate → Local Machine → *Trusted Root Certification Authorities* |
| macOS | Open it → Keychain Access (System) → double-click → Trust → *Always Trust* |
| iPad / iPhone | Open the link in Safari → Allow → Settings → *Profile Downloaded* → Install. **Then** Settings → General → About → **Certificate Trust Settings** → turn it on |
| Android | Settings → Security → Encryption & credentials → Install a certificate → CA certificate |
| Linux / Pi | `sudo cp root.crt /usr/local/share/ca-certificates/mcs-caddy.crt && sudo update-ca-certificates` |

The CA lasts 10 years; the site certificates renew themselves. **Back up `/var/lib/caddy`**: if
it's lost, Caddy makes a new CA and every device has to install the new one.

---

## 7. Snipe-IT

Asset tracking. Official Docker setup in `~/snipeit`.

```bash
mkdir -p ~/snipeit && cd ~/snipeit
curl -fsSLO https://raw.githubusercontent.com/grokability/snipe-it/master/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/grokability/snipe-it/master/.env.docker -o .env
nano .env
```

Settings changed in `.env` (everything else left as shipped):

```ini
APP_URL=https://snipeit.mcs.home.arpa
APP_TIMEZONE=Europe/London
APP_LOCALE=en-GB
APP_PORT=127.0.0.1:8080          # moved from 8000, which Companion uses
APP_TRUSTED_PROXIES=*
APP_FORCE_TLS=true
DB_PASSWORD=<choose one>
MYSQL_ROOT_PASSWORD=<choose another>
APP_KEY=<from the command below>
```

```bash
docker compose run --rm app php artisan key:generate --show   # paste the base64:… value into APP_KEY
docker compose up -d
```

Open https://snipeit.mcs.home.arpa and finish the setup wizard. The wizard warns that the URL
doesn't match: **ignore it**, it's a false alarm behind the proxy.

### 7.1 Restoring an old Snipe-IT backup

```bash
cd ~/snipeit
docker compose cp ~/snipeit-backup.zip app:/tmp/backup.zip

# Drop and recreate the database first (the restore expects an empty DB)
docker compose exec db mariadb -uroot -p   # enter MYSQL_ROOT_PASSWORD, then:
#   DROP DATABASE snipeit;
#   CREATE DATABASE snipeit CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
#   GRANT ALL PRIVILEGES ON snipeit.* TO 'snipeit'@'%';
#   FLUSH PRIVILEGES;
#   exit

docker compose exec app php artisan snipeit:restore /tmp/backup.zip --force
docker compose exec app php artisan migrate --force
docker compose exec app php artisan config:clear
docker compose exec app php artisan cache:clear
```

(`db` and the `snipeit` user are the names in the official compose file and `.env`.)

---

## 8. Bitfocus Companion

Installed with the official CompanionPi script (runs as a systemd service, web UI on port 8000):

```bash
curl https://raw.githubusercontent.com/bitfocus/companion-pi/main/install.sh | sudo bash
sudo systemctl status companion
```

The Caddy block for Companion **must** rewrite `Host` and `Origin` to Companion's own address, or
the web UI sits on "loading interfaces" forever because its websocket (`/trpc`) is refused. See
the [Caddyfile](#12-full-caddyfile).

---

## 9. Cockpit

Web admin for the Pi (updates, logs, services, terminal, files).

```bash
sudo apt install -y cockpit cockpit-files
sudo nano /etc/cockpit/cockpit.conf
```

`/etc/cockpit/cockpit.conf`:

```ini
[WebService]
Origins = https://cockpit.mcs.home.arpa
ProtocolHeader = X-Forwarded-Proto
AllowUnencrypted = true
```

```bash
sudo systemctl restart cockpit.socket
```

Log in with the Pi's own user (`mcsdrama`).

---

## 10. Homepage

Dashboard at https://mcs.home.arpa with a tile per service and their up/down status.

`~/homepage/compose.yaml`:

```yaml
services:
  homepage:
    image: ghcr.io/gethomepage/homepage:latest
    container_name: homepage
    restart: unless-stopped
    network_mode: host            # so status checks can reach 127.0.0.1-only services
    environment:
      HOMEPAGE_ALLOWED_HOSTS: mcs.home.arpa
    volumes:
      - ./config:/app/config
      - /var/run/docker.sock:/var/run/docker.sock:ro
```

> Earlier this ran on Docker's bridge network with `127.0.0.1:3000:3000` and
> `extra_hosts: host.docker.internal:host-gateway`. That can't check Snipe-IT or Stage Door,
> because they listen on 127.0.0.1 only, which a bridged container can't reach. Host networking
> fixes it. (Port 3000 is then open on the Pi's network as well as through Caddy; the dashboard
> shows nothing secret.)

`~/homepage/config/services.yaml`:

```yaml
- Show control:
    - Companion:
        href: https://companion.mcs.home.arpa
        description: Stream Deck / show control
        siteMonitor: http://127.0.0.1:8000
    - Stage Door:
        href: https://stagedoor.mcs.home.arpa
        description: Sign-in and fire register
        siteMonitor: http://127.0.0.1:8787/health

- Admin:
    - Snipe-IT:
        href: https://snipeit.mcs.home.arpa
        description: Asset tracking
        siteMonitor: http://127.0.0.1:8080
    - Cockpit:
        href: https://cockpit.mcs.home.arpa
        description: Pi admin
        siteMonitor: http://127.0.0.1:9090
    - Certificates:
        href: http://certs.mcs.home.arpa
        description: Install root.crt on new devices
```

`~/homepage/config/widgets.yaml`:

```yaml
- resources:
    cpu: true
    memory: true
    disk: /
    cputemp: true
    uptime: true
- datetime:
    text_size: xl
    format:
      timeStyle: short
      dateStyle: long
```

```bash
cd ~/homepage && docker compose up -d
```

---

## 11. Stage Door

The tablet sign-in app, moved off Cloudflare. Install as in [README.md](README.md), with:

- folder `~/stagedoor`, `STAGEDOOR_PORT=8787` in `.env`
- name `stagedoor.mcs.home.arpa`
- `AUTH_TOKEN` made from the production PIN (README step 2)

```bash
git clone https://github.com/dbwg2009/Stage-Door.git ~/stagedoor
cd ~/stagedoor && mkdir -p data && sudo chown -R 1000:1000 data
cp .env.example .env    # then set AUTH_TOKEN as in the README
docker compose up -d --build
curl -s http://127.0.0.1:8787/health
```

---

## 12. Full Caddyfile

`/etc/caddy/Caddyfile`:

```caddy
# MCS control Pi. Every HTTPS site uses Caddy's own CA (tls internal).

# Dashboard
mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:3000
}

# Snipe-IT (asset tracking)
snipeit.mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:8080
}

# Bitfocus Companion: Host and Origin must look local or the /trpc websocket is refused
companion.mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:8000 {
		header_up Host 127.0.0.1:8000
		header_up Origin http://127.0.0.1:8000
	}
}

# Cockpit (Pi admin); cockpit.conf allows unencrypted from the proxy
cockpit.mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:9090
}

# Stage Door (sign-in app + sync server)
stagedoor.mcs.home.arpa {
	tls internal
	reverse_proxy 127.0.0.1:8787
}

# Root CA download, plain HTTP so new devices can fetch it before they trust the CA
http://certs.mcs.home.arpa {
	root * /var/lib/caddy/.local/share/caddy/pki/authorities/local
	file_server browse
}
```

After any change: `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

---

## 13. Backups (planned)

Not built yet:

- **Nomad PC ↔ Pi:** restic, Eos show files from the Nomad PC to the Pi.
- **USB stick:** plug in a labelled stick, the Pi copies everything important to it.

What needs backing up when it is built:

| What | Where |
| --- | --- |
| Caddy CA + certs | `/var/lib/caddy` |
| Caddy, dnsmasq, chrony, Cockpit config | `/etc/caddy`, `/etc/dnsmasq.d`, `/etc/chrony/conf.d`, `/etc/cockpit` |
| Snipe-IT | its own backups (Admin → Backups) plus `~/snipeit/.env` |
| Companion | export from its web UI (Import/Export → Export), or `~/companion` / its config folder |
| Stage Door | `~/stagedoor/data` and `~/stagedoor/.env` |
| Homepage | `~/homepage/config` |

Until then, after any big change:

```bash
sudo tar -czf ~/mcs-ctrl-pi-config-$(date +%F).tar.gz \
  /etc/caddy /etc/dnsmasq.d /etc/chrony/conf.d /etc/cockpit /var/lib/caddy \
  ~/snipeit/.env ~/stagedoor/.env ~/stagedoor/data ~/homepage/config
```

Copy that file off the Pi. It contains passwords, so don't put it in git.

---

## 14. Troubleshooting

**Start here**

```bash
systemctl --failed                       # anything broken at system level
docker ps -a                             # containers and their status
sudo ss -tlnp                            # what is listening on which port
journalctl -u caddy -n 50 --no-pager     # Caddy errors
curl -sk https://<name>.mcs.home.arpa    # does Caddy answer?
curl -s http://127.0.0.1:<port>          # does the app answer behind Caddy?
```

If `127.0.0.1:<port>` works but the HTTPS name doesn't, it's Caddy, DNS or the certificate. If the
port doesn't answer, it's the app.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Name doesn't resolve | Device isn't using the Pi for DNS, or dnsmasq stopped | Set the device's DNS to the Pi; `systemctl status dnsmasq`; `dig name @<Pi IP>` |
| Names resolve to the wrong IP | `address=` line still has the other network's IP | Edit `/etc/dnsmasq.d/mcs.conf`, restart dnsmasq |
| "Not secure" / certificate warning | Root CA not installed (or, on iOS, not turned on in Certificate Trust Settings) | Install from http://certs.mcs.home.arpa |
| Every device suddenly distrusts the certs | `/var/lib/caddy` was lost, so Caddy made a new CA | Reinstall the new `root.crt` everywhere; back up `/var/lib/caddy` |
| Companion stuck on "loading interfaces" | Websocket refused because Host/Origin aren't local | `header_up Host` and `header_up Origin` lines in the Companion block |
| Snipe-IT redirect loop or http links | `APP_TRUSTED_PROXIES` / `APP_FORCE_TLS` not set | Set both in `~/snipeit/.env`, `docker compose up -d`, `php artisan config:clear` |
| Snipe-IT setup page "URL doesn't match" | Behind the proxy | Ignore |
| Snipe-IT won't start, port in use | Something else on 8080 | `sudo ss -tlnp | grep 8080` |
| Cockpit login page loops or "connection failed" | `Origins` doesn't match the URL, or the proxy header is missing | Check `/etc/cockpit/cockpit.conf`, `sudo systemctl restart cockpit.socket` |
| Homepage "Host validation failed" | Name not in `HOMEPAGE_ALLOWED_HOSTS` | Add it (comma-separated), recreate the container |
| Homepage tiles all red | Status checks can't reach 127.0.0.1 services | Use `network_mode: host` (section 10) |
| Stage Door tablets say "server rejected" | `AUTH_TOKEN` doesn't match the PIN, or the PIN was changed on another tablet | Compare with the token on the app's Log tab; after a PIN change, Reset the device and enter the new PIN |
| Stage Door returns 429 | 10 wrong tokens from that tablet in 10 min | Wait 15 minutes, fix the PIN |
| Stage Door container restarting | `data/` not writable by uid 1000 | `sudo chown -R 1000:1000 ~/stagedoor/data` |
| Nomad PC clock wrong | Not syncing to the Pi | `w32tm /query /status`; rerun the `w32tm /config` line (section 4); `chronyc clients` on the Pi |
| Clock wrong after a power cut | RTC battery flat or missing | `sudo hwclock -r`; replace the battery |
| NVMe disappears | Known HAT/drive problem | Stay on SD; see 2.2 |
| No internet at home after enabling DHCP | Two DHCP servers, or `option:router` empty | Keep the DHCP block commented out at home |
