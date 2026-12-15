// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Account-bus signaling and relay server (docs/Account-Bus.md, phase 2).
 *
 * Peers connect over WebSocket and name their room in a `join` frame, forming
 * one room per topic (topics are account-derived and unguessable). The topic
 * never travels in the URL, which would put the room capability into every
 * ingress and proxy access log (#577). The server does two things and nothing else:
 *
 * - `signal`: forward WebRTC SDP/ICE blobs to one named peer, so browsers can
 *   upgrade to direct DataChannels — the preferred data path.
 * - `relay`: forward an opaque encrypted payload to one named peer, for peers
 *   WebRTC cannot connect. Payloads are end-to-end encrypted by the clients;
 *   the server never sees plaintext and stores nothing.
 *
 * Both forward to exactly one peer. There is deliberately no room-wide
 * broadcast: clients fan out per peer anyway (they pick relay vs DataChannel
 * per peer), so a broadcast would only hand anyone who guesses a topic a
 * one-to-many amplifier.
 *
 * The same process answers one plain HTTP request that has nothing to do with
 * the bus: the payment rail's keyed quote (`relay-quote.ts`).
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import {
  ClientMessageSchema,
  WS_CLOSE_POLICY_VIOLATION,
  WS_CLOSE_TRY_AGAIN_LATER,
  WS_CLOSE_JOIN_TIMEOUT,
} from './protocol'
import type { ServerMessage } from './protocol'
import { RELAY_QUOTE_PATH, handleRelayQuote } from './relay-quote'

// Topics are hex secrets derived per account (64 hex chars today); accept a
// generous range so the derivation can evolve without a server deploy.
const TOPIC_PATTERN = /^[0-9a-f]{16,128}$/
// Bus envelopes are small (< a few KB); cap generously to bound abuse.
const MAX_PAYLOAD_BYTES = 65536

const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const HTTP_SERVICE_UNAVAILABLE = 503

/**
 * `ws` keeps a closing socket in `wss.clients` for up to 30 s waiting for the
 * peer's close frame, and the heartbeat below only walks `rooms` — a refused
 * socket is in neither, so nothing reclaims its global-cap slot. A flood that
 * ignores the close would refuse every real user for one TCP handshake each.
 * Give the frame a moment to reach an honest client, then drop the socket.
 */
const REFUSAL_LINGER_MS = 1000

/**
 * Ping cadence. A socket that has not ponged by the following tick is
 * terminated, so the worst case for noticing a half-open connection is two
 * intervals.
 */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
/**
 * How often every room member is asked to ping (`tick` in the protocol). It
 * bounds how stale a client's view of its own connection can be, which is what
 * a partition holder checks before each write (models/bus-lease).
 */
const DEFAULT_TICK_INTERVAL_MS = 2000
/**
 * How many ticks in a row a room member may leave unanswered before its socket
 * is terminated. A member that answers nothing answers no lane claim either
 * (a frozen tab, whose browser still keeps the socket open), and everyone
 * claiming a lane waits for it for as long as it is in the room.
 */
const MAX_SILENT_TICKS = 4
/**
 * Bounds for a single 1 vCPU / 0.5 GB instance with no autoscale. Deliberately
 * not per-IP: this service sits behind the platform's ingress, so the socket's
 * remote address is the proxy and the client address only exists in a
 * spoofable `X-Forwarded-For`. A global cap protects the same resource with
 * nothing to misattribute.
 */
const DEFAULT_MAX_CONNECTIONS = 500
const DEFAULT_MAX_ROOMS = 200
/** An account with more than this many live contexts is pathological. */
const DEFAULT_MAX_PEERS_PER_ROOM = 24
/**
 * Outbound cost of negotiating with ONE peer: an offer/answer plus ~15 ICE
 * candidates, doubled for renegotiation and relay traffic. The budget is sized
 * from this times the room cap rather than fixed, because `welcome` makes a
 * newcomer initiate toward every peer already in the room at once — a flat
 * number that looks generous for a 4-peer room cuts off a full one mid-join.
 */
const MESSAGES_PER_PEER_NEGOTIATION = 40
const DEFAULT_MESSAGE_RATE_WINDOW_MS = 10_000
/**
 * How long a socket may sit unjoined. The topic now arrives in the first frame
 * rather than the URL, so there is a window where a socket has been accepted
 * and named nothing — and a socket that never names a room holds a connection
 * slot for free, which is a cheaper flood than any the caps above bound.
 * Generous next to a round trip, far below anything a real client takes.
 */
const DEFAULT_PRE_JOIN_TIMEOUT_MS = 10_000

interface Peer {
  id: string
  socket: WebSocket
  /**
   * Cleared before each ping and set by the pong. Still clear at the next tick
   * means the socket never answered — `ws` cannot see a half-open TCP on its
   * own, and backgrounded mobile Safari, NAT idle timeouts and sleeping
   * laptops all produce them.
   */
  alive: boolean
  /** Ticks sent since this peer's last `ping`. */
  silentTicks: number
  /** Start of the current message-rate window, and its running count. */
  windowStartedAt: number
  messagesInWindow: number
}

export interface SignalingServer {
  port: number
  close(): Promise<void>
}

export interface SignalingServerOptions {
  port: number
  /** Origins allowed to connect; empty/absent allows all (dev). */
  allowedOrigins?: string[]
  /** Relay's API key, held here so no browser has it. Absent refuses quotes. */
  relayApiKey?: string
  /** Relay's API, for the tests to stand in for. */
  relayApiUrl?: string
  /**
   * Overrides for the bounds above. Present so tests can drive them in
   * milliseconds and single digits; the deployed service uses the defaults —
   * env wiring would buy nothing, since changing a DO env var redeploys the
   * service anyway.
   */
  heartbeatIntervalMs?: number
  tickIntervalMs?: number
  maxConnections?: number
  maxRooms?: number
  maxPeersPerRoom?: number
  messageRateLimit?: number
  messageRateWindowMs?: number
  /** How long a socket may stay unjoined before it is turned away. */
  preJoinTimeoutMs?: number
}

/**
 * Turn a socket away and make sure it actually goes: `close` alone leaves it
 * counting against the connection cap until the peer answers or `ws` gives up
 * 30 s later, and a refused socket joined no room, so the heartbeat cannot
 * reach it either (see `REFUSAL_LINGER_MS`).
 *
 * Only the first call does anything. A socket closed for outrunning its message
 * budget keeps delivering whatever was already in flight, and arming a timer per
 * frame would hand the flood we are refusing an allocation per message.
 */
function refuse(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState !== WebSocket.OPEN) return
  socket.close(code, reason)
  setTimeout(() => socket.terminate(), REFUSAL_LINGER_MS).unref()
}

function send(peer: Peer, message: ServerMessage): void {
  if (peer.socket.readyState === WebSocket.OPEN) {
    peer.socket.send(JSON.stringify(message))
  }
}

export function createSignalingServer(options: SignalingServerOptions): Promise<SignalingServer> {
  const rooms = new Map<string, Map<string, Peer>>()
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS
  const maxRooms = options.maxRooms ?? DEFAULT_MAX_ROOMS
  const maxPeersPerRoom = options.maxPeersPerRoom ?? DEFAULT_MAX_PEERS_PER_ROOM
  const messageRateLimit =
    options.messageRateLimit ?? maxPeersPerRoom * MESSAGES_PER_PEER_NEGOTIATION
  const messageRateWindowMs = options.messageRateWindowMs ?? DEFAULT_MESSAGE_RATE_WINDOW_MS
  const preJoinTimeoutMs = options.preJoinTimeoutMs ?? DEFAULT_PRE_JOIN_TIMEOUT_MS

  const httpServer: Server = createServer((request, response) => {
    if (request.url === '/healthz') {
      response.writeHead(HTTP_OK, { 'content-type': 'text/plain' })
      response.end('ok')
      return
    }
    if (request.url === RELAY_QUOTE_PATH) {
      void handleRelayQuote(request, response, {
        apiKey: options.relayApiKey,
        allowedOrigins: options.allowedOrigins,
        apiUrl: options.relayApiUrl,
      })
      return
    }
    response.writeHead(HTTP_NOT_FOUND)
    response.end()
  })

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_PAYLOAD_BYTES,
    verifyClient: (
      { origin }: { origin?: string },
      callback: (accept: boolean, code?: number, message?: string) => void,
    ) => {
      const allowed = options.allowedOrigins
      if (allowed && allowed.length > 0 && (origin === undefined || !allowed.includes(origin))) {
        callback(false)
        return
      }
      // Refused here rather than after the upgrade so a flood never pays for a
      // WebSocket allocation.
      if (wss.clients.size >= maxConnections) {
        callback(false, HTTP_SERVICE_UNAVAILABLE, 'at capacity')
        return
      }
      callback(true)
    },
  })

  // `ws` forwards the HTTP server's errors here, and once `listen` has resolved
  // nothing else is listening for them — an unhandled 'error' is an uncaught
  // exception. What arrives after the bind is an accept failure (EMFILE, when a
  // flood of bare TCP connections exhausts the file descriptors), so the very
  // load these bounds exist to survive would otherwise end the process through
  // a door none of them cover. It is per-accept and transient: log it and keep
  // serving. Note this must be on `wss`, not on the HTTP server — a listener
  // there does not stop the forwarded copy from going unhandled.
  wss.on('error', (error) => {
    // Only once the bind has taken. A failure before that is already the
    // caller's rejection, and logging it here would double-report it.
    if (httpServer.listening) {
      console.error('[signaling] server error:', error)
    }
  })

  wss.on('connection', (socket: WebSocket) => {
    // First, before any early return: `ws` reports every protocol-level fault
    // by emitting 'error' on the socket — a frame past `maxPayload`, a reserved
    // opcode, invalid UTF-8 in a text frame — and an unhandled 'error' on an
    // EventEmitter is an uncaught exception. Without this, one oversized frame
    // from any client that gets past `verifyClient` takes the whole service
    // down. `ws` answers the bad frame with a close of its own, which would sit
    // in `wss.clients` for 30 s; terminate instead, as with a refusal.
    socket.on('error', () => socket.terminate())

    // The topic arrives in the first frame, never the URL: query strings are
    // recorded by every ingress and proxy access log as a matter of course, and
    // the topic IS the room capability — anything that reads those logs can
    // join (#577, #662).

    const peer: Peer = {
      id: randomUUID(),
      socket,
      alive: true,
      silentTicks: 0,
      windowStartedAt: Date.now(),
      messagesInWindow: 0,
    }
    let joined: { topic: string; room: Map<string, Peer> } | undefined
    socket.on('pong', () => {
      peer.alive = true
    })

    /** Admit this socket to a room, or refuse it. */
    const join = (topic: string): void => {
      // Refusing a socket closes it, but cannot stop the client talking — a
      // frame may already be in flight, and a rude client ignores the close
      // outright (`REFUSAL_LINGER_MS`). Admitting one anyway would put a
      // CLOSING socket in the room and announce a peer that is about to be
      // terminated. The `joined` half is the same guard read the other way: a
      // peer already in a room does not get moved to another.
      if (joined || socket.readyState !== WebSocket.OPEN) return
      if (!TOPIC_PATTERN.test(topic)) {
        refuse(socket, WS_CLOSE_POLICY_VIOLATION, 'invalid topic')
        return
      }

      // Both caps are load, so both refuse with 1013 (see the close codes above).
      const existing = rooms.get(topic)
      if (!existing && rooms.size >= maxRooms) {
        refuse(socket, WS_CLOSE_TRY_AGAIN_LATER, 'too many rooms')
        return
      }
      const room = existing ?? new Map<string, Peer>()
      if (room.size >= maxPeersPerRoom) {
        refuse(socket, WS_CLOSE_TRY_AGAIN_LATER, 'room full')
        return
      }

      rooms.set(topic, room)
      joined = { topic, room }

      send(peer, {
        type: 'welcome',
        peerId: peer.id,
        peers: [...room.keys()],
      })
      for (const other of room.values()) {
        send(other, { type: 'peer-joined', peerId: peer.id })
      }
      room.set(peer.id, peer)
    }

    // Unjoined sockets are turned away rather than left to sit: one that never
    // names a room costs a connection slot for nothing. Unref'd so it cannot be
    // what keeps the process alive.
    const preJoinTimer = setTimeout(() => {
      if (!joined) refuse(socket, WS_CLOSE_JOIN_TIMEOUT, 'no join')
    }, preJoinTimeoutMs)
    preJoinTimer.unref()

    socket.on('message', (data) => {
      // Counted before the parse, so a flood of garbage is bounded too. A
      // fixed window that resets whole, not a sliding one or a token bucket:
      // the burst that matters (WebRTC negotiation) is exactly what a window
      // sized for it already allows, and the seam it leaves — up to two
      // budgets across a window boundary — is still bounded.
      const now = Date.now()
      if (now - peer.windowStartedAt >= messageRateWindowMs) {
        peer.windowStartedAt = now
        peer.messagesInWindow = 0
      }
      peer.messagesInWindow += 1
      if (peer.messagesInWindow > messageRateLimit) {
        // 1013, not 1008: the client hard-codes a policy close as permanent and
        // stops reconnecting for the rest of the page's life, which would trade
        // one overrun for a context that never syncs again. The window will
        // pass, so this genuinely is try-again-later.
        //
        // Note that a client which keeps overrunning comes back at roughly the
        // reconnect floor rather than backing off — the backoff resets on any
        // message received, and `welcome` arrives on every accepted socket. It
        // is the connection cap, not the backoff, that bounds that; the cost
        // per cycle is one handshake, the same as any reconnect flood.
        refuse(socket, WS_CLOSE_TRY_AGAIN_LATER, 'message rate exceeded')
        return
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(String(data))
      } catch {
        return
      }
      const result = ClientMessageSchema.safeParse(parsed)
      if (!result.success) return
      const message = result.data

      // Until a room is named, the join frame is the only thing this socket can
      // say. Relaying or signalling before it would let an unjoined socket
      // address a room it never named.
      if (!joined) {
        if (message.type !== 'join') return
        if (preJoinTimer) clearTimeout(preJoinTimer)
        join(message.topic)
        return
      }
      // A second join is not a room change: the peer is already in one, and
      // moving it would leave the first room announcing a peer that left it.
      if (message.type === 'join') return
      const room = joined.room

      // Reached only by a socket that is in its room, which is what the answer
      // asserts: a peer told this socket has left gets no more of them.
      if (message.type === 'ping') {
        peer.silentTicks = 0
        send(peer, { type: 'pong', nonce: message.nonce })
        return
      }

      if (message.type === 'signal') {
        const target = room.get(message.to)
        if (target) {
          send(target, {
            type: 'signal',
            from: peer.id,
            payload: message.payload,
          })
        }
        return
      }

      const target = room.get(message.to)
      if (target) {
        send(target, { type: 'relay', from: peer.id, payload: message.payload })
      }
    })

    socket.on('close', () => {
      if (preJoinTimer) clearTimeout(preJoinTimer)
      if (!joined) return
      const { topic, room } = joined
      room.delete(peer.id)
      if (room.size === 0) {
        rooms.delete(topic)
        return
      }
      for (const other of room.values()) {
        send(other, { type: 'peer-left', peerId: peer.id })
      }
    })
  })

  return new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port, () => {
      const address = httpServer.address()
      const port = typeof address === 'object' && address !== null ? address.port : options.port
      // Armed here rather than above: `clearInterval` only ever runs from the
      // `close` handed out below, so a timer started before `listen` outlives a
      // failed bind (EADDRINUSE rejects with no handle) and holds the event
      // loop open forever.
      //
      // Reaping a ghost is not just tidiness: rooms are only reclaimed at size
      // 0, so one ghost pins its room forever, every publisher keeps relaying
      // to it, and its `peer-left` never fires — leaving every live peer
      // holding a half-open RTCPeerConnection. `terminate()` fires 'close', so
      // the teardown above does all of that for us.
      const heartbeat = setInterval(() => {
        for (const room of rooms.values()) {
          for (const peer of room.values()) {
            if (!peer.alive) {
              peer.socket.terminate()
              continue
            }
            peer.alive = false
            peer.socket.ping()
          }
        }
      }, heartbeatIntervalMs)
      const tick = setInterval(() => {
        for (const room of rooms.values()) {
          for (const peer of room.values()) {
            if (peer.silentTicks >= MAX_SILENT_TICKS) {
              peer.socket.terminate()
              continue
            }
            peer.silentTicks += 1
            send(peer, { type: 'tick' })
          }
        }
      }, tickIntervalMs)
      resolve({
        port,
        close: () =>
          new Promise<void>((resolveClose) => {
            clearInterval(heartbeat)
            clearInterval(tick)
            for (const client of wss.clients) {
              client.terminate()
            }
            wss.close(() => {
              httpServer.close(() => resolveClose())
            })
          }),
      })
    })
  })
}
