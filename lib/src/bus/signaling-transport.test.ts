// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest"
import { createSignalingServer } from "@swarm-id/signaling"
import type { SignalingServer } from "@swarm-id/signaling"

import { SignalingTransport } from "./signaling-transport"
import { deriveBusContext } from "./bus-context"
import type { BusContext } from "./bus-context"
import type { BusMessageInput } from "./messages"

const DERIVATION_KEY = "11".repeat(32)
const OTHER_DERIVATION_KEY = "99".repeat(32)

const LANE_CLAIM_MESSAGE: BusMessageInput = {
  type: "lane-claim",
  device: "device-9",
  accountId: "a".repeat(40),
  batchId: "b".repeat(64),
  partition: 1,
  from: "peer-1",
  round: "0123456789abcdef",
}

const UTILIZATION_MESSAGE: BusMessageInput = {
  type: "utilization-updated",
  batchId: "ab".repeat(32),
  partition: 0,
  partitionCount: 2,
  buckets: [{ index: 1, value: 2 }],
}

let server: SignalingServer
let context: BusContext

beforeAll(async () => {
  server = await createSignalingServer({ port: 0 })
  context = await deriveBusContext(DERIVATION_KEY)
})

afterAll(async () => {
  await server.close()
})

function serverUrl(): string {
  return `ws://127.0.0.1:${server.port}`
}

function makeTransport(
  overrides: Partial<ConstructorParameters<typeof SignalingTransport>[0]> = {},
): SignalingTransport {
  return new SignalingTransport({
    url: serverUrl(),
    topic: context.topic,
    encryptionKey: context.encryptionKey,
    ...overrides,
  })
}

function collect(transport: SignalingTransport): unknown[] {
  const received: unknown[] = []
  transport.subscribe((raw) => received.push(raw))
  return received
}

async function waitForPeers(
  transport: SignalingTransport,
  count: number,
): Promise<void> {
  await vi.waitFor(() => expect(transport.peerCount).toBe(count))
}

describe("deriveBusContext", () => {
  it("derives a stable 64-hex topic per derivation key", async () => {
    const again = await deriveBusContext(DERIVATION_KEY)
    const other = await deriveBusContext(OTHER_DERIVATION_KEY)
    expect(again.topic).toBe(context.topic)
    expect(again.topic).toMatch(/^[0-9a-f]{64}$/)
    expect(other.topic).not.toBe(context.topic)
  })
})

describe("SignalingTransport — relay path", () => {
  it("delivers an encrypted envelope between two contexts of the same account", async () => {
    const sender = makeTransport()
    const receiver = makeTransport()
    try {
      const received = collect(receiver)
      await waitForPeers(sender, 1)
      await waitForPeers(receiver, 1)
      sender.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(received[0]).toEqual(UTILIZATION_MESSAGE)
    } finally {
      sender.close()
      receiver.close()
    }
  })

  it("delivers a message for one peer to that peer alone", async () => {
    const sender = makeTransport()
    const receiver = makeTransport()
    const bystander = makeTransport()
    try {
      const received = collect(receiver)
      const overheard = collect(bystander)
      await waitForPeers(sender, 2)
      await vi.waitFor(() => expect(receiver.selfId()).toBeDefined())
      sender.publish(UTILIZATION_MESSAGE, receiver.selfId())
      await vi.waitFor(() => expect(received.length).toBe(1))
      // Give a stray copy time to arrive before saying there is none.
      sender.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(overheard.length).toBe(1))
      expect(received.length).toBe(1 + 1)
    } finally {
      sender.close()
      receiver.close()
      bystander.close()
    }
  })

  it("never delivers plaintext to a peer without the account key", async () => {
    const otherContext = await deriveBusContext(OTHER_DERIVATION_KEY)
    const sender = makeTransport()
    const receiver = makeTransport()
    // Same room, wrong key — decryption must fail silently.
    const eavesdropper = makeTransport({
      encryptionKey: otherContext.encryptionKey,
    })
    try {
      const received = collect(receiver)
      const overheard = collect(eavesdropper)
      await waitForPeers(sender, 2)
      sender.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(overheard).toEqual([])
    } finally {
      sender.close()
      receiver.close()
      eavesdropper.close()
    }
  })

  // A message can be published and the bus closed in the same synchronous
  // tick, while `deliver` is still awaiting its encryption. It still goes out.
  it("still delivers an envelope published in the same tick as close()", async () => {
    const sender = makeTransport()
    const receiver = makeTransport()
    try {
      const received = collect(receiver)
      await waitForPeers(sender, 1)
      await waitForPeers(receiver, 1)

      sender.publish(UTILIZATION_MESSAGE)
      sender.close()

      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(received[0]).toEqual(UTILIZATION_MESSAGE)
    } finally {
      sender.close()
      receiver.close()
    }
  })

  // The server closes with 1008 for a topic it refuses, and it will refuse the
  // same topic identically next time — reconnecting is a hot loop against an
  // answer that cannot change.
  it("stops reconnecting after a policy close", async () => {
    const rejected = new SignalingTransport({
      url: serverUrl(),
      topic: "not-a-valid-topic",
      encryptionKey: context.encryptionKey,
    })
    try {
      const closed = () =>
        (rejected as unknown as { closed: boolean }).closed === true
      await vi.waitFor(() => expect(closed()).toBe(true))
      // Well past the 1 s reconnect floor: no new socket was opened.
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect(closed()).toBe(true)
      expect(rejected.peerCount).toBe(0)
    } finally {
      rejected.close()
    }
  })

  it("publishes nothing when the room has no other peers", async () => {
    const lonely = makeTransport()
    try {
      // No peers — must not throw, must not queue.
      lonely.publish(UTILIZATION_MESSAGE)
      expect(lonely.peerCount).toBe(0)
    } finally {
      lonely.close()
    }
  })
})

// The two halves of #572's departure signal, and the only thing that makes it
// usable is that they name the peer the SAME way: attribution says which peer a
// beat came from, `peer-left` says that peer is gone. If the ids differed,
// `PresenceTracker.forgetPeer` would silently never match.
describe("SignalingTransport — who sent it, and who left", () => {
  it("attributes a delivery and the sender's departure to one peer id", async () => {
    const sender = makeTransport()
    const receiver = makeTransport()
    const senders: (string | undefined)[] = []
    const departed: string[] = []
    try {
      receiver.subscribe((_raw, from) => senders.push(from))
      receiver.onPeerLeft((peerId) => departed.push(peerId))
      await waitForPeers(sender, 1)
      await waitForPeers(receiver, 1)

      sender.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(senders.length).toBe(1))
      expect(senders[0]).toBeTypeOf("string")

      sender.close()
      await vi.waitFor(() => expect(departed.length).toBe(1))
      expect(departed[0]).toBe(senders[0])
    } finally {
      sender.close()
      receiver.close()
    }
  })
})

describe("SignalingTransport — reconnect backoff", () => {
  // Every client connected when the service restarts schedules its retry from
  // the same instant, so an undithered delay brings them all back together at
  // the moment the server can least take it.
  it("jitters the delay without changing the backoff sequence", () => {
    const transport = makeTransport()
    const internals = transport as unknown as {
      scheduleReconnect(): void
      reconnectDelayMs: number
    }
    // Spy only after construction, so the transport's own connect is unaffected.
    const delays: number[] = []
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: unknown,
      ms?: number,
    ) => {
      void handler
      delays.push(ms ?? 0)
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as unknown as typeof setTimeout)
    try {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        internals.reconnectDelayMs = 1000
        internals.scheduleReconnect()
      }
      expect(delays).toHaveLength(20)
      // Equal jitter: never longer than the nominal delay, never so short that
      // the backoff stops backing off.
      expect(Math.min(...delays)).toBeGreaterThanOrEqual(500)
      expect(Math.max(...delays)).toBeLessThanOrEqual(1000)
      // The point of the change: no two clients pile up on one instant.
      expect(new Set(delays).size).toBeGreaterThan(1)
    } finally {
      timers.mockRestore()
      transport.close()
    }
  })

  it("still doubles the underlying delay up to the cap", () => {
    const transport = makeTransport()
    const internals = transport as unknown as {
      scheduleReconnect(): void
      reconnectDelayMs: number
    }
    const timers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(
        (() =>
          0 as unknown as ReturnType<
            typeof setTimeout
          >) as unknown as typeof setTimeout,
      )
    try {
      expect(internals.reconnectDelayMs).toBe(1000)
      internals.scheduleReconnect()
      expect(internals.reconnectDelayMs).toBe(2000)
      internals.scheduleReconnect()
      expect(internals.reconnectDelayMs).toBe(4000)
    } finally {
      timers.mockRestore()
      transport.close()
    }
  })
})

// ============================================================================
// WebRTC upgrade with an in-memory fake RTCPeerConnection pair
// ============================================================================

class FakeDataChannel {
  readyState: RTCDataChannelState = "connecting"
  sentCount = 0
  onmessage: ((event: { data: string }) => void) | undefined
  other: FakeDataChannel | undefined

  send(data: string): void {
    this.sentCount += 1
    const other = this.other
    queueMicrotask(() => other?.onmessage?.({ data }))
  }
}

/**
 * The pair "negotiates" through real signaling: the offer sdp carries the
 * initiator connection's registry id; the responder links a channel pair on
 * setRemoteDescription(offer) and fires ondatachannel, after which both ends
 * are open.
 *
 * ICE is modelled only as far as its ORDERING constraint, which is what #574
 * is about: `addIceCandidate` before a remote description exists rejects, the
 * way a real `RTCPeerConnection` throws `InvalidStateError`. `gate` holds
 * `setRemoteDescription` open so a test can land an `ice` signal in the window
 * the two handlers actually race in. Loopback still needs no real candidates.
 */
class FakePeerConnection {
  static registry = new Map<string, FakePeerConnection>()
  static channels: FakeDataChannel[] = []

  /** Holds every `setRemoteDescription` until resolved; set by a test. */
  static gate: { promise: Promise<void>; release: () => void } | undefined

  /** One release per held `setRemoteDescription`, in arrival order, so a test
   *  can let ONE negotiation finish while another stays in flight — which is
   *  the only shape in which a superseded handler can act on a live
   *  connection. `gate.release()` frees them all at once. */
  static holds: (() => void)[] = []

  static openGate(): void {
    let release = (): void => {}
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    FakePeerConnection.gate = { promise, release }
    FakePeerConnection.holds = []
  }

  private id = crypto.randomUUID()
  channel: FakeDataChannel | undefined
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | undefined
  onicecandidate: unknown
  /** Candidates that actually reached the connection. */
  iceCandidates: unknown[] = []
  remoteDescriptionSet = false
  closed = false

  createDataChannel(_label: string): FakeDataChannel {
    this.channel = new FakeDataChannel()
    FakePeerConnection.channels.push(this.channel)
    return this.channel
  }

  async createOffer(): Promise<{ type: "offer"; sdp: string }> {
    FakePeerConnection.registry.set(this.id, this)
    return { type: "offer", sdp: this.id }
  }

  async createAnswer(): Promise<{ type: "answer"; sdp: string }> {
    return { type: "answer", sdp: this.id }
  }

  async setLocalDescription(_description: unknown): Promise<void> {}

  async setRemoteDescription(description: {
    type: string
    sdp: string
  }): Promise<void> {
    if (FakePeerConnection.gate) {
      await new Promise<void>((resolve) => {
        FakePeerConnection.holds.push(resolve)
        void FakePeerConnection.gate?.promise.then(resolve)
      })
    }
    this.remoteDescriptionSet = true
    if (description.type !== "offer") return
    const initiator = FakePeerConnection.registry.get(description.sdp)
    const remoteChannel = initiator?.channel
    if (!remoteChannel) throw new Error("offer from unknown fake connection")
    const localChannel = new FakeDataChannel()
    FakePeerConnection.channels.push(localChannel)
    localChannel.other = remoteChannel
    remoteChannel.other = localChannel
    localChannel.readyState = "open"
    remoteChannel.readyState = "open"
    this.channel = localChannel
    this.ondatachannel?.({ channel: localChannel })
  }

  async addIceCandidate(candidate: unknown): Promise<void> {
    // What a real connection does before a remote description exists.
    if (!this.remoteDescriptionSet) {
      throw new Error("InvalidStateError: no remote description")
    }
    this.iceCandidates.push(candidate)
  }

  close(): void {
    this.closed = true
  }
}

function fakeRtcFactory(): RTCPeerConnection {
  return new FakePeerConnection() as unknown as RTCPeerConnection
}

// The topic is the room capability, and a query string is recorded by every
// ingress and proxy access log there is. It goes in the first frame instead
// (#577).
describe("SignalingTransport — joining a room", () => {
  it("keeps the room topic out of the URL", async () => {
    const urls: string[] = []
    const RealWebSocket = globalThis.WebSocket
    vi.stubGlobal(
      "WebSocket",
      class extends RealWebSocket {
        constructor(url: string | URL) {
          urls.push(String(url))
          super(url)
        }
      },
    )
    const first = makeTransport()
    const second = makeTransport()
    try {
      // The room still forms, so the join frame reached the server.
      await waitForPeers(first, 1)
      expect(urls).toHaveLength(2)
      for (const url of urls) {
        expect(url).not.toContain(context.topic)
      }
    } finally {
      vi.unstubAllGlobals()
      first.close()
      second.close()
    }
  })
})

describe("SignalingTransport — WebRTC upgrade", () => {
  // A `send` that throws for one peer must not starve every peer after it.
  // The peer falls back to the relay and the others are unaffected.
  it("relays past a peer whose data channel send throws", async () => {
    const sender = makeTransport({ createPeerConnection: fakeRtcFactory })
    const receiver = makeTransport({ createPeerConnection: fakeRtcFactory })
    try {
      const received = collect(receiver)
      await waitForPeers(sender, 1)
      await waitForPeers(receiver, 1)
      await vi.waitFor(() =>
        expect(
          FakePeerConnection.channels.filter((c) => c.readyState === "open")
            .length,
        ).toBe(2),
      )
      for (const channel of FakePeerConnection.channels) {
        channel.send = () => {
          throw new Error("channel torn down")
        }
      }

      sender.publish(UTILIZATION_MESSAGE)

      // Delivered anyway — via the server relay this peer fell back to.
      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(received[0]).toEqual(UTILIZATION_MESSAGE)
    } finally {
      sender.close()
      receiver.close()
      FakePeerConnection.registry.clear()
      FakePeerConnection.channels = []
    }
  })

  // `handleServerMessage` fires `void this.handleSignal(...)` per message, so an
  // `ice` message reaches the handler while the sibling `offer` is still
  // awaiting `setRemoteDescription`. A real connection rejects that, and the
  // candidate was gone — there was no queue to replay it from. The pair still
  // "works" (it falls back to the server relay), which is what made this a
  // silent downgrade rather than a visible failure (#574).
  describe("ICE candidates racing the remote description", () => {
    type Internals = {
      peers: Map<string, { connection?: FakePeerConnection }>
      handleSignal(from: string, payload: unknown): Promise<void>
    }

    /** An offer sdp the fake responder will accept (it carries the initiator's
     *  registry id). */
    async function offerFromFakeInitiator(): Promise<string> {
      const initiator = new FakePeerConnection()
      initiator.createDataChannel("data")
      const offer = await initiator.createOffer()
      return offer.sdp
    }

    it("applies a candidate that arrived mid-negotiation", async () => {
      const transport = makeTransport({ createPeerConnection: fakeRtcFactory })
      const internals = transport as unknown as Internals
      try {
        internals.peers.set("peer-1", {})
        const sdp = await offerFromFakeInitiator()

        FakePeerConnection.openGate()
        const negotiating = internals.handleSignal("peer-1", {
          kind: "offer",
          sdp,
        })
        // The window the two handlers actually race in.
        await internals.handleSignal("peer-1", {
          kind: "ice",
          candidate: { candidate: "candidate:1" },
        })
        FakePeerConnection.gate!.release()
        await negotiating

        // No `waitFor`: the flush completes inside `await negotiating`, so a
        // regression should fail here and now rather than after a poll window.
        expect(
          internals.peers.get("peer-1")?.connection?.iceCandidates,
        ).toHaveLength(1)
      } finally {
        FakePeerConnection.gate = undefined
        transport.close()
        FakePeerConnection.registry.clear()
        FakePeerConnection.channels = []
      }
    })

    it("still applies a candidate that arrives after negotiation", async () => {
      const transport = makeTransport({ createPeerConnection: fakeRtcFactory })
      const internals = transport as unknown as Internals
      try {
        internals.peers.set("peer-1", {})
        await internals.handleSignal("peer-1", {
          kind: "offer",
          sdp: await offerFromFakeInitiator(),
        })

        await internals.handleSignal("peer-1", {
          kind: "ice",
          candidate: { candidate: "candidate:late" },
        })

        expect(
          internals.peers.get("peer-1")?.connection?.iceCandidates,
        ).toHaveLength(1)
      } finally {
        transport.close()
        FakePeerConnection.registry.clear()
        FakePeerConnection.channels = []
      }
    })

    // A duplicate or renegotiated offer overwrote `peer.connection` without
    // closing what was there, leaking an RTCPeerConnection per offer.
    it("closes the previous connection when a second offer arrives", async () => {
      const transport = makeTransport({ createPeerConnection: fakeRtcFactory })
      const internals = transport as unknown as Internals
      try {
        internals.peers.set("peer-1", {})
        await internals.handleSignal("peer-1", {
          kind: "offer",
          sdp: await offerFromFakeInitiator(),
        })
        const first = internals.peers.get("peer-1")?.connection
        expect(first?.closed).toBe(false)

        await internals.handleSignal("peer-1", {
          kind: "offer",
          sdp: await offerFromFakeInitiator(),
        })

        expect(first?.closed).toBe(true)
        expect(internals.peers.get("peer-1")?.connection).not.toBe(first)
      } finally {
        transport.close()
        FakePeerConnection.registry.clear()
        FakePeerConnection.channels = []
      }
    })

    // The queue's invariant is "the flag describes THIS peer's current
    // connection". A second offer landing while the first is still awaiting
    // `setRemoteDescription` breaks it: the superseded handler resumes and
    // marks the flag for a connection whose description is not set, which
    // re-opens the very window the queue exists to close — the next candidate
    // is applied straight to the new connection and rejected.
    it("does not mark a superseded connection as described", async () => {
      const transport = makeTransport({ createPeerConnection: fakeRtcFactory })
      const internals = transport as unknown as Internals
      try {
        internals.peers.set("peer-1", {})

        FakePeerConnection.openGate()
        const first = internals.handleSignal("peer-1", {
          kind: "offer",
          sdp: await offerFromFakeInitiator(),
        })
        const second = internals.handleSignal("peer-1", {
          kind: "offer",
          sdp: await offerFromFakeInitiator(),
        })
        // Only the superseded negotiation finishes. The second connection is
        // the peer's now, and its own remote description is still in flight.
        FakePeerConnection.holds[0]()
        await first

        await internals.handleSignal("peer-1", {
          kind: "ice",
          candidate: { candidate: "candidate:after-supersede" },
        })

        FakePeerConnection.gate!.release()
        await second

        // Applied to the live connection, not lost to a rejection.
        expect(
          internals.peers.get("peer-1")?.connection?.iceCandidates,
        ).toEqual([{ candidate: "candidate:after-supersede" }])
      } finally {
        FakePeerConnection.gate = undefined
        transport.close()
        FakePeerConnection.registry.clear()
        FakePeerConnection.channels = []
      }
    })
  })

  it("moves delivery onto the data channel once the pair connects", async () => {
    const first = makeTransport({ createPeerConnection: fakeRtcFactory })
    const second = makeTransport({ createPeerConnection: fakeRtcFactory })
    try {
      const received = collect(first)
      await waitForPeers(first, 1)
      await waitForPeers(second, 1)
      // Wait for the newcomer-initiated negotiation to link both ends.
      await vi.waitFor(() =>
        expect(
          FakePeerConnection.channels.filter((c) => c.readyState === "open")
            .length,
        ).toBe(2),
      )

      second.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(received[0]).toEqual(UTILIZATION_MESSAGE)
      const totalSent = FakePeerConnection.channels.reduce(
        (sum, channel) => sum + channel.sentCount,
        0,
      )
      expect(totalSent).toBeGreaterThanOrEqual(1)
    } finally {
      first.close()
      second.close()
      FakePeerConnection.registry.clear()
      FakePeerConnection.channels = []
    }
  })

  // A channel can read "open" for a while after its path died, and what is
  // sent on it then is lost without an error. A lane message goes through
  // the server, whose connection is the one the lane's liveness is about.
  it("keeps a lane message on the relay when the data channel is open", async () => {
    const first = makeTransport({ createPeerConnection: fakeRtcFactory })
    const second = makeTransport({ createPeerConnection: fakeRtcFactory })
    try {
      const received = collect(first)
      await waitForPeers(first, 1)
      await waitForPeers(second, 1)
      await vi.waitFor(() =>
        expect(
          FakePeerConnection.channels.filter((c) => c.readyState === "open")
            .length,
        ).toBe(2),
      )

      second.publish(LANE_CLAIM_MESSAGE)
      await vi.waitFor(() => expect(received.length).toBe(1))
      expect(received[0]).toEqual(LANE_CLAIM_MESSAGE)
      expect(
        FakePeerConnection.channels.every((channel) => channel.sentCount === 0),
      ).toBe(true)
    } finally {
      first.close()
      second.close()
      FakePeerConnection.registry.clear()
      FakePeerConnection.channels = []
    }
  })
})

const FAST_TICK_MS = 20
/** The transport looks four times per limit: two ticks between looks. */
const TICKS_PER_SILENCE_LIMIT = 8
/** Long enough for a test to see the connection before it is given up on. */
const SILENCE_LIMIT_MS = 400
/** Past the transport's first reconnect delay. */
const RECONNECT_WAIT_MS = 4000
/** A server that, for the length of a test, never asks. */
const SILENT_TICK_MS = 60_000
/** Longer than a few pings, short enough to keep the suite quick. */
const SETTLE_MS = 120
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
const NOBODY: ReadonlySet<string> = new Set()

// What a lane asks of a transport (`LaneLiveness`, models/bus-lease): whether
// this context's own connection is confirmed, and how long the service has
// shown a device absent.
describe("SignalingTransport — liveness", () => {
  it("confirms its own connection by a round trip with the server", async () => {
    const transport = makeTransport()
    try {
      expect(transport.confirmedAgoMs()).toBe(Infinity)
      await vi.waitFor(() =>
        expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS),
      )
    } finally {
      transport.close()
    }
  })

  it("stays confirmed for as long as the server keeps asking", async () => {
    const ticking = await createSignalingServer({
      port: 0,
      tickIntervalMs: FAST_TICK_MS,
    })
    const transport = makeTransport({ url: `ws://127.0.0.1:${ticking.port}` })
    try {
      await settle()
      await settle()
      expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS)
    } finally {
      transport.close()
      await ticking.close()
    }
  })

  it("confirms again when asked, without waiting for the server's beat", async () => {
    const silent = await createSignalingServer({
      port: 0,
      tickIntervalMs: SILENT_TICK_MS,
    })
    const transport = makeTransport({ url: `ws://127.0.0.1:${silent.port}` })
    try {
      await vi.waitFor(() =>
        expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS),
      )
      await settle()
      await settle()
      expect(transport.confirmedAgoMs()).toBeGreaterThan(SETTLE_MS)

      const answered = transport.requestConfirmation()
      // The round trip asked for, not one the clocks would have to tell apart.
      expect(answered?.()).toBe(false)
      await vi.waitFor(() => expect(answered?.()).toBe(true))
      expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS)
    } finally {
      transport.close()
      await silent.close()
    }
  })

  // A socket the server dropped while the network was away: the server's
  // close never arrived, and a context alone in its room has nothing to send
  // that would show the socket is dead.
  it("reconnects when the server has gone silent", async () => {
    const silent = await createSignalingServer({
      port: 0,
      tickIntervalMs: SILENT_TICK_MS,
    })
    const transport = makeTransport({
      url: `ws://127.0.0.1:${silent.port}`,
      serverSilenceLimitMs: SILENCE_LIMIT_MS,
    })
    try {
      await vi.waitFor(() => expect(transport.selfId()).toBeDefined())
      const first = transport.selfId()
      // The reconnect waits out its first backoff.
      await vi.waitFor(
        () => {
          expect(transport.selfId()).toBeDefined()
          expect(transport.selfId()).not.toBe(first)
        },
        { timeout: RECONNECT_WAIT_MS },
      )
    } finally {
      transport.close()
      await silent.close()
    }
  })

  // A step of the system clock (a time sync, a VM resumed) reads as silence
  // until the next message from the server, which is on its way.
  it("keeps a socket the server is still talking on when the wall clock jumps forward", async () => {
    // Several ticks between two looks of the transport, as in production.
    const ticking = await createSignalingServer({
      port: 0,
      tickIntervalMs: SILENCE_LIMIT_MS / TICKS_PER_SILENCE_LIMIT,
    })
    const transport = makeTransport({
      url: `ws://127.0.0.1:${ticking.port}`,
      serverSilenceLimitMs: SILENCE_LIMIT_MS,
    })
    try {
      await vi.waitFor(() => expect(transport.selfId()).toBeDefined())
      const first = transport.selfId()
      const wall = Date.now
      const jumpMs = 60_000
      const dateSpy = vi
        .spyOn(Date, "now")
        .mockImplementation(() => wall() + jumpMs)
      try {
        await new Promise((resolve) => setTimeout(resolve, SILENCE_LIMIT_MS))
        expect(transport.selfId()).toBe(first)
      } finally {
        dateSpy.mockRestore()
      }
    } finally {
      transport.close()
      await ticking.close()
    }
  })

  // The monotonic clock stops while a laptop sleeps on some systems; the
  // server has dropped this context long before it wakes.
  it("counts time the monotonic clock did not see", async () => {
    const ticking = await createSignalingServer({
      port: 0,
      tickIntervalMs: SILENT_TICK_MS,
    })
    const transport = makeTransport({ url: `ws://127.0.0.1:${ticking.port}` })
    try {
      await vi.waitFor(() =>
        expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS),
      )
      const asleepMs = 60_000
      const wall = Date.now()
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(wall + asleepMs)
      try {
        expect(transport.confirmedAgoMs()).toBeGreaterThanOrEqual(asleepMs)
      } finally {
        dateSpy.mockRestore()
      }
    } finally {
      transport.close()
      await ticking.close()
    }
  })

  it("is unconfirmed again once the socket is gone", async () => {
    const ownServer = await createSignalingServer({ port: 0 })
    const transport = makeTransport({
      url: `ws://127.0.0.1:${ownServer.port}`,
    })
    try {
      await vi.waitFor(() =>
        expect(transport.confirmedAgoMs()).toBeLessThan(SETTLE_MS),
      )
      await ownServer.close()
      await vi.waitFor(() => expect(transport.confirmedAgoMs()).toBe(Infinity))
      expect(transport.absentExceptMs(NOBODY)).toBe(0)
    } finally {
      transport.close()
      await ownServer.close()
    }
  })

  it("reports each confirmation with the gap before it", async () => {
    const ticking = await createSignalingServer({
      port: 0,
      tickIntervalMs: FAST_TICK_MS,
    })
    const transport = makeTransport({ url: `ws://127.0.0.1:${ticking.port}` })
    const gaps: number[] = []
    try {
      transport.onConfirmed((unconfirmedForMs) => gaps.push(unconfirmedForMs))
      await vi.waitFor(() => expect(gaps.length).toBeGreaterThanOrEqual(3))
      expect(gaps[0]).toBe(Infinity)
      expect(gaps[1]).toBeLessThan(SETTLE_MS)
    } finally {
      transport.close()
      await ticking.close()
    }
  })

  it("counts everyone absent from the moment this context joined", async () => {
    const transport = makeTransport()
    try {
      expect(transport.absentExceptMs(NOBODY)).toBe(0)
      await settle()
      await vi.waitFor(() =>
        expect(transport.absentExceptMs(NOBODY)).toBeGreaterThan(0),
      )
    } finally {
      transport.close()
    }
  })

  it("names itself as the server named it, anew after every connection", async () => {
    const transport = makeTransport()
    const other = makeTransport()
    const senders: string[] = []
    try {
      expect(transport.selfId()).toBeUndefined()
      other.subscribe((_raw, from) => {
        if (from !== undefined) senders.push(from)
      })
      await waitForPeers(transport, 1)
      await waitForPeers(other, 1)
      transport.publish(UTILIZATION_MESSAGE)
      await vi.waitFor(() => expect(senders.length).toBe(1))
      expect(transport.selfId()).toBe(senders[0])
    } finally {
      transport.close()
      other.close()
    }
  })

  it("counts a peer present while it is in the room, and absent from when it left", async () => {
    const transport = makeTransport()
    const other = makeTransport()
    try {
      await waitForPeers(transport, 1)
      await vi.waitFor(() => expect(other.selfId()).toBeDefined())
      const otherId = other.selfId() ?? ""
      const onlyOther = new Set([otherId])

      await settle()
      // The other is in the room: nobody is absent unless it is set aside.
      expect(transport.absentExceptMs(NOBODY)).toBe(0)
      expect(transport.absentForMs(otherId)).toBe(0)
      expect(transport.absentForMs("stranger")).toBeGreaterThanOrEqual(
        SETTLE_MS,
      )
      const exceptOther = transport.absentExceptMs(onlyOther)
      expect(exceptOther).toBeGreaterThanOrEqual(SETTLE_MS)

      other.close()
      await waitForPeers(transport, 0)
      expect(transport.absentExceptMs(NOBODY)).toBeLessThan(SETTLE_MS)
      expect(transport.absentForMs(otherId)).toBeLessThan(SETTLE_MS)
      await vi.waitFor(() =>
        expect(transport.absentForMs(otherId)).toBeGreaterThan(0),
      )
      // With the other set aside, its departure restarts nothing.
      expect(transport.absentExceptMs(onlyOther)).toBeGreaterThanOrEqual(
        exceptOther,
      )
    } finally {
      transport.close()
      other.close()
    }
  })

  // The room view can be behind: a message from a peer it does not contain
  // says the peer was here a moment ago.
  it("restarts a peer's absence when it is heard from outside the room", async () => {
    const transport = makeTransport()
    try {
      await settle()
      await vi.waitFor(() =>
        expect(transport.absentExceptMs(NOBODY)).toBeGreaterThanOrEqual(
          SETTLE_MS,
        ),
      )
      transport.notePeer("not-in-the-room")
      expect(transport.absentExceptMs(NOBODY)).toBeLessThan(SETTLE_MS)
      expect(
        transport.absentExceptMs(new Set(["not-in-the-room"])),
      ).toBeGreaterThanOrEqual(SETTLE_MS)
    } finally {
      transport.close()
    }
  })
})
