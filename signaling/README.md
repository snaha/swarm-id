# `@swarm-id/signaling` — account-bus signaling and relay server

The one server the account bus needs ([`docs/Account-Bus.md`](../docs/Account-Bus.md)). Peers
of one account meet here, upgrade to direct WebRTC DataChannels where they can, and fall back to
relaying through this socket where they cannot. On the bus it does two things and nothing else:

- **`signal`** — forward a WebRTC offer/answer/ICE blob to one named peer in the same room.
- **`relay`** — forward an opaque, end-to-end encrypted payload to one named peer.

Both go to exactly one peer; there is deliberately no room-wide broadcast. The server never
sees plaintext, stores nothing, and keeps no state beyond the map of rooms to open sockets.

## Wire

Every frame is a JSON object with a `type`:

| Direction       | Frame                                                               | Meaning                                                                              |
| --------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| client → server | `{ type: "join", topic }`                                           | Name the room. First frame on the socket; the topic never travels in the URL (#577). |
| server → client | `{ type: "welcome", peerId, peers }`                                | Your id and the ids already in the room. The newcomer initiates WebRTC toward each.  |
| server → room   | `{ type: "peer-joined", peerId }` / `{ type: "peer-left", peerId }` | Membership changes.                                                                  |
| client → server | `{ type: "signal", to, payload }`                                   | Forwarded as `{ type: "signal", from, payload }`.                                    |
| client → server | `{ type: "relay", to, payload }`                                    | Forwarded as `{ type: "relay", from, payload }`. `payload` is ciphertext.            |
| server → room   | `{ type: "tick" }`                                                  | "Ping me now", every 2 s. A hidden page's own timers are too slow to set the pace.   |
| client → server | `{ type: "ping", nonce }`                                           | Answered with `{ type: "pong", nonce }`, only to a socket that is in a room.         |

Topics are 16–128 lower-case hex characters, derived per account by the clients
(`deriveBusContext` in the lib); the server treats them as opaque room names.

## Limits and close codes

Global rather than per-IP, because the service sits behind the platform ingress and the
client address only exists in a spoofable header: 500 connections, 200 rooms, 24 peers per
room, a per-socket message budget sized from the WebRTC negotiation cost per peer, a 64 KiB
payload cap, and a join timeout for a socket that never names a room. A server-side ping every
30 s terminates a socket that has not answered by the next one, which is what turns a
half-open peer into `peer-left`. A room member that leaves four `tick`s in a row unanswered
is terminated too: its browser may still hold the socket open while the page is frozen, and
a member that answers nothing keeps every partition claim in its room waiting.

`1008` (policy violation) is permanent for that topic and the client stops reconnecting: the
server only sends it for a topic it would refuse identically next time. A socket that never sent
its join frame gets `4408` instead, precisely so it is not read that way.
`1013` (try again later) is transient and the client backs off with jitter; `4408` is the join
timeout. The close codes and the frame schemas live in
[`src/protocol.ts`](./src/protocol.ts), the one source of truth for both ends of the wire: the
server and the client transport in `lib` import the same module. The capacity limits and
timers above are the server's own, in [`src/server.ts`](./src/server.ts).

## Relay quotes

The same process answers one plain HTTP request that has nothing to do with the bus:
`POST /relay/quote/v3`, which the wallet app's bridged payment rail (`wallet/src/payment/relay.ts`) prices
a payment with. Relay requires an API key for it, and this is where the key lives so that no
browser has it. [`src/relay-quote.ts`](./src/relay-quote.ts) accepts only the request that rail
makes (an exact amount of native xDAI on Gnosis) from an allowed origin. Everything after the
quote goes from the browser to Relay directly.

This is a temporary home. The long-term goal is to extract the payment system from Swarm ID into a
separate service with its own hosting (fly.io, for example), and this endpoint and its key move there.

Create the key in the [Relay Dashboard](https://dashboard.relay.link) and store it as the
repository secret `RELAY_API_KEY`: `deploy-do.yml` hands it to production and `live-contracts.yml`
tests with it. The Render preview instance has its own copy, set in Render's dashboard. Relay
allows an App 50 quotes a minute by default, shared by everything that uses its keys.

## Running it

```bash
PORT=5520 pnpm --filter @swarm-id/signaling start   # what `pnpm dev` runs alongside the UI and demo
RELAY_API_KEY=… pnpm dev                            # the same, with payments from other networks priced
pnpm --filter @swarm-id/signaling test
```

Three environment variables:

| Variable          | Default | Effect                                                                                                                                                                                   |
| ----------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`            | `8080`  | Listen port. `pnpm dev` sets `5520`; the DigitalOcean app spec sets its `http_port` to the default.                                                                                      |
| `ALLOWED_ORIGINS` | unset   | Comma-separated origin allowlist. When set, a WebSocket upgrade or a quote request whose `Origin` is not listed is refused. Unset means no check, so set it wherever `RELAY_API_KEY` is. |
| `RELAY_API_KEY`   | unset   | Relay's API key, for the quotes below. Unset, they answer `503` and everything else works.                                                                                               |

Production sets `ALLOWED_ORIGINS` to `https://swarm-id.snaha.net`, `https://swarm.snaha.net` (the
GitHub Pages builds, per-PR previews included) and `https://wallet.swarm-id.snaha.net` (the wallet
app, for quotes) in `.do/swarm-id-app.yaml`.

The UI reaches it through `PUBLIC_BUS_SIGNALING_URL` (baked in at build time); in dev it falls
back to `ws://localhost:5520`. In production it is the `bus-signaling` service of
`.do/swarm-id-app.yaml`, reached at `wss://swarm-id.snaha.net/bus` with `/healthz` for the
platform's health check. The GitHub Pages builds use the same server, except the preview of a PR
that changes `signaling/`, which meets its own server on Render (`render.yaml`). A build with no
URL configured runs the bus over `BroadcastChannel` only.
