# 📡 Nuclr Remote relay

The relay behind [Nuclr Remote](https://nuclr.dev/remote): follow and drive the AI chats in
your own copy of [Nuclr Commander](https://nuclr.dev) from your phone.

Commander and the phone both connect *out* to the relay, so nothing has to be opened on the
desktop's network. The relay also serves the phone page (a PWA, `src/main/resources/static`).
Everything between Commander and a paired phone is end-to-end encrypted; the relay only
passes ciphertext on.

Nuclr runs one at `https://relay.nuclr.dev`, and Commander uses it unless told otherwise.
This repository is that relay's code, so you can read what it does or run your own.

## 🔐 Why run your own

The phone page comes from the relay. Whoever controls the relay could serve a page that
leaks the phone's key, so the encryption protects you from everyone on the path *except* the
relay's operator. Run your own and that operator is you.

## 🚀 Run your own

### 1. 🧰 What you need

- A server that is always on, with Docker and Docker Compose. 1 CPU and 1 GB of memory is
  plenty for a few desktops and phones.
- A domain name, say `relay.example.com`, with a DNS `A` (or `AAAA`) record pointing at the
  server. If the domain is on Cloudflare, set the record to **DNS only** (grey cloud) so
  Caddy can get its certificate.
- Ports **80** and **443** open to the internet.

### 2. ▶️ Start it

```bash
git clone https://github.com/nuclrdev/remote-relay.git
cd remote-relay
echo "RELAY_HOST=relay.example.com" > .env
docker compose up -d
```

`compose.yaml` starts the relay and [Caddy](https://caddyserver.com) in front of it, which
gets an HTTPS certificate from Let's Encrypt and renews it. HTTPS is not optional: phones
only run the page's encryption and its service worker on a secure origin. `.env` keeps the
domain, so later `docker compose` commands need nothing more.

Check it is up: open `https://relay.example.com/actuator/health`; it answers
`{"status":"UP"}`. `docker compose logs -f` shows what it is doing.

### 3. 🖥️ Point Commander at it

1. In Commander, open an AI project and click **Remote** in its toolbar.
2. In **Relay**, replace `https://relay.nuclr.dev` with `https://relay.example.com`.
3. Tick **Let paired phones and browsers reach this Commander**. The line under the relay
   should say **Connected**.
4. Press **OK** to keep the address.

Phones paired through another relay must be paired again: a phone keeps its key with the
relay's page, so a new address is a new page to it.

### 4. 📱 Pair your phone

1. Scan the QR code in the Remote dialog with the phone's camera. It opens the page in the
   phone's browser.
2. Commander asks whether to let the phone in and shows six digits. Check the phone shows
   the same six, then choose what it may do.
3. Install the page as an app:
   - **Android (Chrome):** menu ⋮ → **Install app** (or **Add to Home screen**).
   - **iPhone (Safari):** Share → **Add to Home Screen**.
4. Open the installed app and tap 🔔 to get a notification when an agent needs you or
   finishes.

The Nuclr Remote app on Google Play only opens `relay.nuclr.dev`, so for your own relay
install the page from the browser as above. It is the same page either way.

### 🔄 Update

```bash
git pull
docker compose pull
docker compose up -d
```

Desktops and phones reconnect by themselves, and stay paired.

### 🩺 When something is wrong

- 🔒 **The browser warns about the certificate, or nothing loads:** the DNS record does not
  point at the server yet, or ports 80/443 are closed. `docker compose logs caddy` says which.
- 🖥️ **Commander does not say Connected:** check the address in the Relay field, and that the
  health page above opens from the desktop.
- 📴 **The phone says the desktop is offline:** remote view is off in Commander, or Commander
  is not running.
- 🚫 **The page loads but never connects:** the address you opened is not the one in
  `RELAY_HOST` (the relay refuses pages from any other origin); they must match exactly.

### 🔀 Already have a reverse proxy

Run just the image and put it behind your proxy:

```bash
docker run -d --name relay --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -e RELAY_ALLOWED_ORIGINS=https://relay.example.com \
  -e JAVA_OPTS="-Xmx512m -XX:+UseZGC" \
  ghcr.io/nuclrdev/remote-relay:latest
```

The proxy must pass WebSocket upgrades on `/ws/` and send `X-Forwarded-For`,
`X-Forwarded-Proto` and `X-Forwarded-Host` (or set `RELAY_ALLOWED_ORIGINS`, as above).
The relay believes these only from a proxy on a private address (10/8, 172.16/12,
192.168/16, loopback and their IPv6 kin); a proxy elsewhere goes in
`SERVER_TOMCAT_REMOTEIP_INTERNALPROXIES`, a regular expression. Keep port 8081 private:
it is the actuator, with metrics.

### ⚙️ Settings

| Variable                  | Default            | What it does |
|---------------------------|--------------------|--------------|
| `RELAY_ALLOWED_ORIGINS`   | the request's own  | The page's origin(s), comma separated. Pages from elsewhere get 403. |
| `JAVA_OPTS`               | `-Xmx2g -XX:+UseZGC` | JVM options. 512 MB is plenty for a few people. |
| `RELAY_TRUST_CLOUDFLARE`  | `false`            | Take the client's IP and country from Cloudflare's `CF-Connecting-IP` and `CF-IPCountry`. Believed only on connections from Cloudflare's published addresses; anyone else is known by the address they connected from. |
| `SERVER_TOMCAT_REMOTEIP_INTERNALPROXIES` | private addresses | Which proxies' `X-Forwarded-*` headers are believed (a regular expression of IPs). |
| `MANAGEMENT_SERVER_ADDRESS` | all interfaces   | Where the actuator (`:8081`: health, info, Prometheus) listens. |

### 🛠️ Build it yourself

```bash
./mvnw spring-boot:run          # http://localhost:8080, Java 25
docker build -t remote-relay .
```

For a quick try on your own network, `http://<your-ip>:8080` works in Commander, but phones
will refuse to run the page over plain HTTP from anything but `localhost`.

## 🔍 How it works

### 🔌 Endpoints

| Path          | Who       | Auth                                                     |
|---------------|-----------|----------------------------------------------------------|
| `/ws/desktop` | Commander | `?room=<id>` plus `Authorization: Bearer <token>`; the first desktop to connect claims the room |
| `/ws/viewer`  | the page  | `?room=<id>`, same origin only                           |

### ✉️ Envelope

The relay reads only the envelope and passes the bodies on.

- desktop → relay: `{"to": ["<viewer>"], "body": {...}}` (leave out `to` to reach every viewer)
- relay → desktop: `{"op":"joined"|"left","viewer":id}`, `{"op":"from","viewer":id,"body":{...}}`
- relay → viewer: `{"op":"desktop","online":bool}`, then the desktop's bodies
- viewer `{"op":"ping"}` keeps proxies from closing the socket and goes no further

Rooms live in memory. After a restart, the first desktop to connect claims each room again.
That doesn't let an impostor in: it can't open a session with a paired phone. An empty room
is forgotten after 7 days. Making a room takes no secret, so one address (an IPv4 address,
or an IPv6 /48) may hold at most 50 rooms at once, and the relay at most 100,000; a desktop
turned away tries again later. Because rooms are in memory, run **one** relay per domain; two
behind a load balancer would split desktops from their phones.

When a phone joins, the relay tells the desktop the phone's IP: the address that connected,
or the one a trusted proxy put in `X-Forwarded-For`, or Cloudflare's `CF-Connecting-IP` with
`RELAY_TRUST_CLOUDFLARE`, which also brings the country (`CF-IPCountry`). Commander shows
these as the relay's word, since the relay is outside the encryption's trust.

### 🔑 End-to-end encryption

The relay forwards three kinds of body unread. Everything else is refused by both ends.

- **Pairing:** the QR code's link carries `#r=<room>&p=<code>`. The code is one-time and expires
  after 10 minutes. The phone makes a device id and a 32-byte key, then sends
  `{"op":"pair","d":id,"n":nonce,"c":AES-GCM(HKDF(code, salt=id, "nuclr-remote pair v1"), {key,name,model})}`.
  Commander spends the code and asks the user in a popup. The popup shows six digits that both
  sides compute (SHA-256 of code ‖ id ‖ key, first 4 bytes mod 10⁶), so the user can compare them
  with the phone. Only on Allow does Commander store the device and answer `paired`.
- **Handshake:** each connection, the phone sends `{"op":"handshake","d":id,"cn":16 random bytes}`.
  Commander answers `{"op":"session","sn":16 random bytes,"s":0,"c":sealed {"op":"ready"}}`.
  The session key is `HKDF(device key, salt=cn||sn, "nuclr-remote session v1")`. The proof that
  opens shows the phone it is talking to its Commander.
- **Messages:** `{"op":"e2e","s":n,"c":AES-256-GCM}`. The nonce is direction (1 = desktop,
  2 = phone), 3 zero bytes, then `n` as 8 bytes. The associated data is the device id. `n` must
  rise, so replays are refused, and a message that does not open ends the session.

The browser side is `static/crypto.js` (WebCrypto). The `#` part of the link never reaches
the relay.

### 🔔 Notifications

Commander sends Web Push itself, straight to the phone's push service (FCM for Chrome, WNS for
Edge), encrypted (RFC 8291) and signed with its own key (RFC 8292). The relay plays no part and
never learns a notification was sent.

### 📈 Capacity

Each desktop and each phone holds one socket. An idle socket costs about **75 KB** of heap, so a
2 GB heap holds about 25,000 sockets. Tomcat hands text over in 8 KB pieces (`RelayConfig.PIECE`)
and WebSocket compression is off (`NoCompression`), so memory per socket stays small. The relay
logs `Stats: rooms=… desktops=… viewers=… heapUsedMb=…` every 5 minutes.

## 📄 Licence

[Apache License 2.0](LICENSE). Nuclr Commander itself is not open source.
