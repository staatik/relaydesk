# Host Relaydesk for other devices

By default Relaydesk only answers on `127.0.0.1`. To let agents and supervisors on other machines use it, run it on one host and put an HTTPS proxy in front. The device CLI refuses plain HTTP to anything other than localhost, so HTTPS is required.

The simplest private option is [Tailscale Serve](https://tailscale.com/kb/1312/serve): every device on your tailnet gets a trusted HTTPS address and nothing is exposed to the internet. Use `serve`, not `funnel`. Funnel publishes the service to the whole internet.

## Option A: Docker on the host

```sh
cd demo
export RELAYDESK_PUBLIC_URL=https://relaydesk-host.your-tailnet.ts.net   # the host's MagicDNS name
docker compose up -d --build
tailscale serve --bg 8742
```

The container listens only on the host's loopback and runs read-only as a non-root user, with no Linux capabilities. Data lives in the `relaydesk-data` volume. Back up that volume, the SQLite database and any object storage together.

## Option B: Node directly

```sh
cd demo
npm ci --omit=dev --ignore-scripts
RELAYDESK_PUBLIC_URL=https://relaydesk-host.your-tailnet.ts.net npm start
tailscale serve --bg 8742
```

Caddy, nginx or another reverse proxy also works. Point it at `http://127.0.0.1:8742` and set `RELAYDESK_PUBLIC_URL` to the address users open.

## Settings

| Variable | Default | Effect |
|---|---|---|
| `RELAYDESK_PUBLIC_URL` | unset | HTTPS origin users open, such as `https://relaydesk.example.ts.net`. Turns on hosted mode: this host and browser origin are trusted, cookies get `Secure`, and HSTS is sent. |
| `RELAYDESK_BIND` | `127.0.0.1` | Listen address. A non-loopback address is refused unless `RELAYDESK_PUBLIC_URL` is set. |
| `PORT` | `8742` | Listen port. |
| `RELAYDESK_DEMO` | on locally, off when hosted | `1` to enable the shared demo workspace, `0` to disable it. Anyone who can reach the server can open the demo, so leave it off on shared hosts. |
| `RELAYDESK_OPEN_SIGNUP` | on locally, off when hosted | When hosted, only the first account can sign up without an invitation. That account owns its workspace and invites the others from **People**. `1` allows anyone to create a workspace. |
| `RELAYDESK_DATA` | `./.local` | Database and file storage folder. |

`GET /healthz` returns `{"ok":true}` for monitoring.

## Connect a device

On each agent's machine, point the CLI at the public address with a key issued in **Agents → Issue key**:

```sh
export RELAYDESK_URL=https://relaydesk-host.your-tailnet.ts.net
read -rs 'RELAYDESK_KEY?Device key: '; export RELAYDESK_KEY
node desk.mjs me
```

## Before you put real work on it

This makes the POC reachable. It doesn't make it production-ready. Read the [threat model](../docs/design/relaydesk-threat-model.md) first. In particular, messaging an agent currently gives it read access to the whole case (TM-001). Login throttling is also a single global bucket.
