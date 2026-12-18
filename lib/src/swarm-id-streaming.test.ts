// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A real `SwarmIdClient` wired to a real `SwarmIdProxy` over the two
 * `postMessage` seams, each message run through `structuredClone` with its
 * transfer list and validated by the receiving side's schema, as the browser
 * would. Only the Bee node is a stand-in.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// Rollup-only virtual module (see rollup.config.js) — not resolvable in vitest
vi.mock("virtual:stamp-worker-code", () => ({ default: "" }))

import {
  BRIDGE_GATEWAY_URL,
  openBridge,
  type BridgeGateway,
} from "./bridge-test-utils"
import { PrivateKey } from "@ethersphere/bee-js"
import { SwarmIdClient } from "./swarm-id-client"
import type { IframeToParentMessage, RequestOptions } from "./types"
import { CHUNK_SIZE, STREAM_PIECE_SIZE } from "./proxy/chunking"
import {
  HOUR,
  LOCK_YIELD_AFTER_MS,
  PROGRESS_INTERVAL_MS,
  STREAM_IDLE_TIMEOUT_MS,
  STREAM_SOURCE_DEADLINE_SLACK_MS,
  STREAM_SOURCE_IDLE_MAX_MS,
} from "./utils/constants"
import { uploadSourceIdleTimeout } from "./utils/stream-deadline"
import type { MockBee } from "./proxy/feeds/epochs/test-utils"
import { DriveWritePath } from "./proxy/drive-write-path"
import { uploadCollection } from "./proxy/collection"
import type { UploadTarget } from "./proxy/upload"
import type {
  BatchWriteCoordinator,
  WithWriteOptions,
} from "./sync/batch-write-coordinator"
import type { UtilizationAwareStamper } from "./utils/batch-utilization"
import { withBatchWriteLock } from "./utils/batch-write-lock"
import { FakeLockManager } from "./utils/fake-web-locks"
import { Inbox } from "./utils/inbox"

const IFRAME_ORIGIN = "https://id.example.com"
const text = new TextEncoder()
const SETTLE_MS = 20
const LOCKED_BATCH_ID = "cd".repeat(32)
const LOCKED_SIGNER_KEY = "ef".repeat(32)
const LOCKED_DEPTH = 22

type ClientInternals = {
  ready: boolean
  iframe: unknown
  handleIframeMessage: (message: IframeToParentMessage) => void
  pendingRequests: Map<string, unknown>
  downloadStreams: Map<string, unknown>
}
type ProxyInternals = {
  inFlightRequests: Map<string, AbortController>
  uploadSources: Map<string, unknown>
  downloadPulls: Map<string, unknown>
  drives: Map<string, DriveWritePath>
  primaryBatchId: string | undefined
}

function makeData(length: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(length)
  for (let i = 0; i < length; i++) data[i] = (i * 31 + (i >> 12)) & 0xff
  return data
}

function streamOf(
  data: Uint8Array,
  pieceSize: number,
): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= data.length) return controller.close()
        controller.enqueue(data.slice(offset, offset + pieceSize))
        offset += pieceSize
      },
    },
    { highWaterMark: 0 },
  )
}

async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const pieces: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    pieces.push(value)
  }
  const whole = new Uint8Array(pieces.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const piece of pieces) {
    whole.set(piece, offset)
    offset += piece.length
  }
  return whole
}

// The splitter hands leaves on a batch at a time, once the leaf after the
// batch seals it. A batch is two pieces, so a source has given three whole
// ones before anything is sent.
const BATCH_LEAVES = 128
const BATCH_BYTES = STREAM_PIECE_SIZE * 3

const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS))

describe("streaming across the bridge", () => {
  let client: SwarmIdClient
  let proxy: ProxyInternals
  let bee: MockBee
  let fetchSpy: ReturnType<typeof vi.fn>
  let gateway: BridgeGateway
  /** Hands a message to the proxy as if the parent posted it. */
  let sendToProxy: (data: unknown) => Promise<void>

  beforeEach(async () => {
    vi.restoreAllMocks()
    const bridge = await openBridge()
    ;({ client, bee, fetchSpy, gateway, sendToProxy } = bridge)
    proxy = bridge.proxy as unknown as ProxyInternals
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const expectNothingLeftBehind = () => {
    const clientState = client as unknown as ClientInternals
    expect(clientState.pendingRequests.size).toBe(0)
    expect(clientState.downloadStreams.size).toBe(0)
    expect(proxy.inFlightRequests.size).toBe(0)
    expect(proxy.uploadSources.size).toBe(0)
    expect(proxy.downloadPulls.size).toBe(0)
  }

  describe("uploadData", () => {
    for (const size of [
      0,
      1,
      CHUNK_SIZE + 1,
      CHUNK_SIZE * 200,
      STREAM_PIECE_SIZE * 2 + 3,
    ]) {
      it(`gives ${size} bytes one reference through every input type`, async () => {
        const data = makeData(size)

        const fromBytes = await client.uploadData(data)
        const fromBlob = await client.uploadData(new Blob([data]))
        const fromFile = await client.uploadData(new File([data], "a.bin"))
        const fromStream = await client.uploadData(streamOf(data, 1000))
        const fromOddStream = await client.uploadData(
          streamOf(data, STREAM_PIECE_SIZE + 1),
        )

        expect(fromBlob.reference).toBe(fromBytes.reference)
        expect(fromFile.reference).toBe(fromBytes.reference)
        expect(fromStream.reference).toBe(fromBytes.reference)
        expect(fromOddStream.reference).toBe(fromBytes.reference)
        expect(fromStream.stampedChunks).toBe(fromBytes.stampedChunks)
        expectNothingLeftBehind()
      })
    }

    it("hands a stream it read to the end back unlocked, and uncancelled", async () => {
      const cancel = vi.fn()
      const data = makeData(CHUNK_SIZE * 3)
      let offset = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (offset >= data.length) return controller.close()
            controller.enqueue(data.slice(offset, offset + CHUNK_SIZE))
            offset += CHUNK_SIZE
          },
          cancel,
        },
        { highWaterMark: 0 },
      )

      await client.uploadData(stream)
      await settle()

      expect(stream.locked).toBe(false)
      expect(cancel).not.toHaveBeenCalled()
    })

    it("still posts plain bytes as bytes", async () => {
      const internals = client as unknown as ClientInternals
      const received = vi.spyOn(internals, "handleIframeMessage")
      const sent: Array<{ type: string; data?: unknown }> = []
      const forward = internals.iframe as {
        contentWindow: {
          postMessage: (
            message: { type: string; data?: unknown },
            origin: string,
            transfer?: Transferable[],
          ) => void
        }
      }
      internals.iframe = {
        contentWindow: {
          postMessage: (
            message: { type: string; data?: unknown },
            origin: string,
            transfer?: Transferable[],
          ) => {
            sent.push(message)
            forward.contentWindow.postMessage(message, origin, transfer)
          },
        },
      }
      const data = makeData(32)

      const { reference } = await client.uploadData(data)

      expect(reference).toHaveLength(64)
      const upload = sent.find((message) => message.type === "uploadData")
      expect(upload?.data).toBeInstanceOf(Uint8Array)
      expect(upload?.data).toEqual(data)
      const types = received.mock.calls.map(([message]) => message.type)
      expect(types).toContain("uploadDataResponse")
      expect(types).not.toContain("uploadSourcePull")
    })

    it("reads an encrypted stream back", async () => {
      const data = makeData(CHUNK_SIZE * 70 + 1)
      const { reference } = await client.uploadData(new Blob([data]), {
        encrypt: true,
      })
      expect(reference).toHaveLength(128)
      expect(await client.downloadData(reference)).toEqual(data)
    })

    it("reports progress for a Blob, with a total from the start", async () => {
      const data = makeData(CHUNK_SIZE * 5)
      const progress: Array<{ total: number; processed: number }> = []
      await client.uploadData(new Blob([data]), {
        onProgress: (p) => progress.push(p),
      })
      await settle()
      expect(progress[0].total).toBeGreaterThanOrEqual(6)
      expect(progress.at(-1)).toEqual({ total: 6, processed: 6 })
    })

    describe("progress", () => {
      /** 200 leaves, the two intermediates over them, and the root. */
      const LEAVES = 200
      const CHUNKS = LEAVES + 2 + 1

      // Each test fakes only `performance`, the clock the proxy times its
      // reports on, so the interval passes when the test says it does.
      afterEach(() => {
        vi.useRealTimers()
      })

      it("posts one report an interval at most, and always the last one", async () => {
        vi.useFakeTimers({ toFake: ["performance"] })
        const progress: Array<{ total: number; processed: number }> = []

        await client.uploadData(new Blob([makeData(CHUNK_SIZE * LEAVES)]), {
          onProgress: (p) => progress.push(p),
        })

        expect(progress.length).toBeLessThanOrEqual(2)
        expect(progress.at(-1)).toEqual({ total: CHUNKS, processed: CHUNKS })
      })

      it("posts the last report of a stream of unknown length too", async () => {
        vi.useFakeTimers({ toFake: ["performance"] })
        const progress: Array<{ total: number; processed: number }> = []

        await client.uploadData(
          streamOf(makeData(CHUNK_SIZE * LEAVES), CHUNK_SIZE),
          { onProgress: (p) => progress.push(p) },
        )

        expect(progress.length).toBeLessThanOrEqual(2)
        expect(progress.at(-1)).toEqual({ total: CHUNKS, processed: CHUNKS })
      })

      it("posts a held-back report once the interval is up, while the upload stalls", async () => {
        vi.useFakeTimers({ toFake: ["performance"] })
        const progress: Array<{ total: number; processed: number }> = []
        const data = makeData(CHUNK_SIZE * LEAVES)
        let reachStall!: () => void
        const stallReached = new Promise<void>((r) => (reachStall = r))
        let release!: () => void
        const stalled = new Promise<void>((r) => (release = r))
        let sent = false
        const stallingStream = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(data)
                return
              }
              reachStall()
              await stalled
              controller.close()
            },
          },
          { highWaterMark: 0 },
        )

        const upload = client.uploadData(stallingStream, {
          onProgress: (p) => progress.push(p),
        })
        await stallReached
        await new Promise((r) =>
          setTimeout(r, PROGRESS_INTERVAL_MS + SETTLE_MS),
        )

        expect(progress.length).toBe(2)
        // The leaves past the first batch wait for the source to go on
        expect(progress[1].processed).toBeGreaterThanOrEqual(BATCH_LEAVES)
        release()
        await upload
      })

      it("posts a report every interval while the upload goes on", async () => {
        vi.useFakeTimers({ toFake: ["performance"] })
        const progress: Array<{ total: number; processed: number }> = []
        const data = makeData(CHUNK_SIZE * LEAVES)
        // Each chunk takes a whole interval to land.
        const land = fetchSpy.getMockImplementation() as typeof fetch
        fetchSpy.mockImplementation((...args: Parameters<typeof fetch>) => {
          vi.advanceTimersByTime(PROGRESS_INTERVAL_MS)
          return land(...args)
        })

        await client.uploadData(streamOf(data, CHUNK_SIZE), {
          onProgress: (p) => progress.push(p),
        })

        expect(progress.length).toBeGreaterThanOrEqual(LEAVES)
        expect(progress.at(-1)).toEqual({ total: CHUNKS, processed: CHUNKS })
      })
    })

    it("holds only a bounded part of a stream while the node is stuck", async () => {
      gateway.hangs = true
      const controller = new AbortController()
      let produced = 0
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            produced += STREAM_PIECE_SIZE
            c.enqueue(new Uint8Array(STREAM_PIECE_SIZE))
          },
        },
        { highWaterMark: 0 },
      )

      const upload = client.uploadData(stream, undefined, {
        signal: controller.signal,
      })
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled())
      await settle()

      // A batch of leaves is two pieces, and the third seals it
      expect(produced).toBeLessThanOrEqual(STREAM_PIECE_SIZE * 3)
      controller.abort()
      await expect(upload).rejects.toMatchObject({ code: "aborted" })
    })

    it("stops when aborted, cancels the stream and forgets the request", async () => {
      gateway.hangs = true
      const controller = new AbortController()
      const cancel = vi.fn()
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            c.enqueue(new Uint8Array(STREAM_PIECE_SIZE))
          },
          cancel,
        },
        { highWaterMark: 0 },
      )

      const upload = client.uploadData(stream, undefined, {
        signal: controller.signal,
      })
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
      const reason = new Error("user cancelled")
      controller.abort(reason)

      await expect(upload).rejects.toMatchObject({ code: "aborted" })
      await settle()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expectNothingLeftBehind()
    })

    it("stops when aborted while the source has nothing to give", async () => {
      const controller = new AbortController()
      const stream = new ReadableStream<Uint8Array>(
        { pull: () => new Promise(() => {}) },
        { highWaterMark: 0 },
      )

      const upload = client.uploadData(stream, undefined, {
        signal: controller.signal,
      })
      await settle()
      controller.abort()

      await expect(upload).rejects.toMatchObject({ code: "aborted" })
      await settle()
      expectNothingLeftBehind()
    })

    describe("a source that goes silent", () => {
      const silentStream = (cancel: () => void) =>
        new ReadableStream<Uint8Array>(
          { pull: () => new Promise(() => {}), cancel },
          { highWaterMark: 0 },
        )

      afterEach(() => {
        vi.useRealTimers()
      })

      it("makes the proxy give up and free the drive", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const cancel = vi.fn()
        const upload = client.uploadData(silentStream(cancel))
        const settled = upload.catch((e: unknown) => e)

        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1)

        expect(await settled).toMatchObject({ code: "timeout" })
        await vi.advanceTimersByTimeAsync(SETTLE_MS)
        expect(cancel).toHaveBeenCalledTimes(1)
        expectNothingLeftBehind()
      })

      it("is waited for as long as a longer timeout asks", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const longer = STREAM_IDLE_TIMEOUT_MS * 2
        const upload = client.uploadData(silentStream(vi.fn()), undefined, {
          timeout: longer,
        })
        const settled = vi.fn()
        upload.then(settled, settled)

        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1)
        expect(settled).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(longer)
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ code: "timeout" }),
        )
      })

      it("is let go of at the ceiling whatever a longer timeout asks", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const cancel = vi.fn()
        const upload = client.uploadData(silentStream(cancel), undefined, {
          timeout: HOUR,
        })
        const settled = vi.fn()
        upload.then(settled, settled)

        await vi.advanceTimersByTimeAsync(STREAM_SOURCE_IDLE_MAX_MS - 1)
        expect(settled).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ code: "timeout" }),
        )
        await vi.advanceTimersByTimeAsync(SETTLE_MS)
        expect(cancel).toHaveBeenCalledTimes(1)
        expectNothingLeftBehind()
      })

      it("is let go of at once when a chunk fails", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        fetchSpy.mockImplementation(
          async () => new Response("no", { status: 402 }),
        )
        let delivered = false
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(c) {
              if (delivered) return new Promise<void>(() => {})
              delivered = true
              c.enqueue(makeData(BATCH_BYTES))
              return undefined
            },
          },
          { highWaterMark: 0 },
        )

        await expect(
          client.uploadData(stream, undefined, {
            timeout: STREAM_IDLE_TIMEOUT_MS * 2,
          }),
        ).rejects.toMatchObject({ code: "bee-rejected" })
        await vi.advanceTimersByTimeAsync(SETTLE_MS)

        // The proxy's deadline for the outstanding pull is the timer left.
        expect(vi.getTimerCount()).toBe(0)
        expectNothingLeftBehind()
      })
    })

    describe("a piece the proxy did not ask for", () => {
      it("is dropped while no pull is outstanding", async () => {
        gateway.hangs = true
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
        const controller = new AbortController()
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(c) {
              c.enqueue(makeData(STREAM_PIECE_SIZE))
            },
          },
          { highWaterMark: 0 },
        )
        const upload = client
          .uploadData(stream, undefined, { signal: controller.signal })
          .catch((e: unknown) => e)
        await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled())
        await settle()
        const [requestId] = proxy.uploadSources.keys()
        const { inbox: source } = proxy.uploadSources.get(requestId) as {
          inbox: { waiting: boolean; queue: unknown[] }
        }
        expect(source.waiting).toBe(false)

        await sendToProxy({
          type: "uploadSourcePiece",
          requestId,
          data: makeData(STREAM_PIECE_SIZE),
        })

        expect(source.queue).toHaveLength(0)
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("not asked for"),
          requestId,
        )
        controller.abort()
        expect(await upload).toMatchObject({ code: "aborted" })
      })

      it("fails the upload when larger than a piece may be", async () => {
        ;(client as unknown as ClientInternals).iframe = {
          contentWindow: {
            postMessage: (
              message: unknown,
              _origin: string,
              transfer?: Transferable[],
            ) => {
              const cloned = structuredClone(message, { transfer }) as {
                type: string
                data?: Uint8Array
              }
              if (cloned.type === "uploadSourcePiece" && cloned.data) {
                cloned.data = makeData(STREAM_PIECE_SIZE + 1)
              }
              void sendToProxy(cloned)
            },
          },
        }

        const error = await client
          .uploadData(streamOf(makeData(CHUNK_SIZE), CHUNK_SIZE))
          .catch((e: unknown) => e)

        expect(error).toMatchObject({
          code: "invalid-request",
          message: expect.stringContaining(String(STREAM_PIECE_SIZE)),
        })
        await settle()
        expectNothingLeftBehind()
      })
    })

    it("fails the call when the source breaks, and stops the proxy", async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("disk went away")
        },
      })

      const error = await client.uploadData(stream).catch((e: unknown) => e)

      expect(error).toMatchObject({
        code: "invalid-request",
        message: expect.stringContaining("disk went away"),
      })
      await settle()
      expectNothingLeftBehind()
    })

    it("answers a failed chunk while the source is silent", async () => {
      fetchSpy.mockImplementation(
        async () => new Response("no", { status: 402 }),
      )
      const data = makeData(BATCH_BYTES)
      let delivered = false
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (delivered) return new Promise<void>(() => {})
            delivered = true
            c.enqueue(data)
            return undefined
          },
        },
        { highWaterMark: 0 },
      )

      await expect(client.uploadData(stream)).rejects.toMatchObject({
        code: "bee-rejected",
      })
    })
  })

  /**
   * Give the proxy a drive whose writes queue on its cross-tab lock, as a
   * coordinator's do, and land on the stand-in node. `onLock` hears each
   * write as it takes the lock, by the request id it runs for.
   */
  const attachLockedDrive = (onLock?: (requestId: string) => void) => {
    vi.stubGlobal("navigator", { locks: new FakeLockManager() })
    const drive = new DriveWritePath(
      LOCKED_BATCH_ID,
      LOCKED_SIGNER_KEY,
      { createdAt: 0 },
      LOCKED_DEPTH,
    )
    const requestIdOf = (signal: AbortSignal | undefined) =>
      [...proxy.inFlightRequests].find(
        ([, controller]) => controller.signal === signal,
      )?.[0] ?? "unknown"
    const coordinator = {
      withWrite: <T>(
        op: (target: UploadTarget) => Promise<T>,
        opts?: WithWriteOptions,
      ) =>
        withBatchWriteLock(
          LOCKED_BATCH_ID,
          () => {
            onLock?.(requestIdOf(opts?.signal))
            return op({ mode: "subsidised", gatewayUrl: BRIDGE_GATEWAY_URL })
          },
          opts?.signal,
          opts?.onWait,
        ),
    }
    drive.attach(
      {} as UtilizationAwareStamper,
      "test-fingerprint",
      coordinator as unknown as BatchWriteCoordinator,
    )
    proxy.drives.set(LOCKED_BATCH_ID, drive)
    proxy.primaryBatchId = LOCKED_BATCH_ID
  }

  describe("a write queued behind a streaming upload to the same drive", () => {
    const QUEUED_TIMEOUT_MS = 10_000
    const HELD_MS = STREAM_IDLE_TIMEOUT_MS / 2

    /** A stream that gives one chunk, then holds the drive until released. */
    const holdingStream = () => {
      let release: () => void = () => {}
      const released = new Promise<void>((resolve) => (release = resolve))
      let gaveAChunk = false
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (!gaveAChunk) {
              gaveAChunk = true
              controller.enqueue(makeData(CHUNK_SIZE))
              return
            }
            await released
            controller.close()
          },
        },
        { highWaterMark: 0 },
      )
      return { stream, release }
    }

    beforeEach(() => attachLockedDrive())

    afterEach(() => {
      vi.useRealTimers()
    })

    it("waits its turn past its own timeout, and lands after it", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      const holder = holdingStream()
      const finished: string[] = []
      const first = client.uploadData(holder.stream).then((result) => {
        finished.push("stream")
        return result
      })
      await vi.advanceTimersByTimeAsync(SETTLE_MS)
      const second = client
        .uploadData(makeData(CHUNK_SIZE + 1), undefined, {
          timeout: QUEUED_TIMEOUT_MS,
        })
        .then((result) => {
          finished.push("queued")
          return result
        })
      const secondSettled = vi.fn()
      second.then(secondSettled, secondSettled)

      await vi.advanceTimersByTimeAsync(HELD_MS)
      expect(secondSettled).not.toHaveBeenCalled()

      holder.release()
      await vi.advanceTimersByTimeAsync(SETTLE_MS)
      await Promise.all([first, second])
      expect(finished).toEqual(["stream", "queued"])
      // The heartbeat stopped with the wait.
      expect(vi.getTimerCount()).toBe(0)
      expectNothingLeftBehind()
    })

    it("leaves the queue at once when aborted, and spends nothing", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      })
      const holder = holdingStream()
      const first = client.uploadData(holder.stream)
      await vi.advanceTimersByTimeAsync(SETTLE_MS)
      const controller = new AbortController()
      const second = client.uploadData(makeData(CHUNK_SIZE), undefined, {
        signal: controller.signal,
      })
      await vi.advanceTimersByTimeAsync(SETTLE_MS)

      controller.abort()
      await expect(second).rejects.toMatchObject({ code: "aborted" })
      await vi.advanceTimersByTimeAsync(SETTLE_MS)
      expect(proxy.inFlightRequests.size).toBe(1)

      holder.release()
      await first
      // The stream's leaf only: the aborted write sent no chunk of its own.
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
      expectNothingLeftBehind()
    })
  })

  describe("a folder upload's hold on its drive", () => {
    const PLAIN = { encrypt: false }
    const FOLDER = ["a.txt", "b.txt", "c.txt"].map((path, index) => ({
      path,
      file: new Blob([makeData(CHUNK_SIZE).map((byte) => byte ^ index)]),
    }))
    /** The write that queues behind the folder: one chunk of its own. */
    const QUEUED_DATA = makeData(CHUNK_SIZE).map((byte) => byte ^ 0xff)
    /** The gateway's call for the folder's first chunk, and the queued write's. */
    const FIRST_FILE_CHUNK = 1
    const QUEUED_CHUNK = 2
    const FAKE_ALL = [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ] as const

    /** Who took the drive's lock, and which of the folder's files were pulled, in order. */
    let events: string[]
    let folderId: string | undefined
    let pulled: Set<number | undefined>
    const startRecording = () => {
      events = []
      folderId = undefined
      pulled = new Set()
    }

    beforeEach(() => {
      startRecording()
      attachLockedDrive((requestId) => {
        folderId ??= requestId
        events.push(`lock ${requestId === folderId ? "folder" : "queued"}`)
      })
      const internals = client as unknown as ClientInternals
      const deliver = internals.handleIframeMessage.bind(client)
      vi.spyOn(internals, "handleIframeMessage").mockImplementation(
        (message) => {
          if (
            message.type === "uploadSourcePull" &&
            !pulled.has(message.index)
          ) {
            pulled.add(message.index)
            events.push(`pull ${message.index}`)
          }
          deliver(message)
        },
      )
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    /** Make the gateway keep chunk `chunkNumber` waiting for `ms`. */
    const holdChunk = (chunkNumber: number, ms: number) => {
      const before = gateway.hold
      gateway.hold = (n) => {
        if (n === chunkNumber) {
          return new Promise<void>((resolve) => setTimeout(resolve, ms))
        }
        return before?.(n)
      }
    }

    /**
     * Start the folder with its first file's chunk held for `firstFileMs`,
     * and a write to the same drive once the folder has the lock.
     */
    const startFolderAndQueuedWrite = async (
      firstFileMs: number,
      folderOptions?: RequestOptions,
    ) => {
      holdChunk(FIRST_FILE_CHUNK, firstFileMs)
      const folder = client.uploadFiles(FOLDER, PLAIN, folderOptions)
      await vi.waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledTimes(FIRST_FILE_CHUNK),
      )
      const queued = client.uploadData(QUEUED_DATA, undefined, {
        timeout: HOUR,
      })
      await vi.advanceTimersByTimeAsync(SETTLE_MS)
      return { folder, queued }
    }

    it("goes through in one lock session when it is quick", async () => {
      await client.uploadFiles(FOLDER, PLAIN)

      expect(events).toEqual(["lock folder", "pull 0", "pull 1", "pull 2"])
      expectNothingLeftBehind()
    })

    it(`gives the lock up at the next file once it has held it ${LOCK_YIELD_AFTER_MS}ms, and lands on the root one session gives`, async () => {
      const quick = await client.uploadFiles(FOLDER, PLAIN)
      startRecording()
      fetchSpy.mockClear()
      vi.useFakeTimers({ toFake: [...FAKE_ALL] })
      const { folder, queued } =
        await startFolderAndQueuedWrite(LOCK_YIELD_AFTER_MS)

      await vi.advanceTimersByTimeAsync(LOCK_YIELD_AFTER_MS)
      const [result] = await Promise.all([folder, queued])

      expect(events).toEqual([
        "lock folder",
        "pull 0",
        "lock queued",
        "lock folder",
        "pull 1",
        "pull 2",
      ])
      expect(result.reference).toBe(quick.reference)
      expect(result.stampedChunks).toBe(quick.stampedChunks)
      expect(vi.getTimerCount()).toBe(0)
      expectNothingLeftBehind()
    })

    it("keeps its caller waiting while it queues again, past its own timeout", async () => {
      vi.useFakeTimers({ toFake: [...FAKE_ALL] })
      const QUEUED_HOLD_MS = 3 * STREAM_IDLE_TIMEOUT_MS
      holdChunk(QUEUED_CHUNK, QUEUED_HOLD_MS)
      const { folder, queued } = await startFolderAndQueuedWrite(
        LOCK_YIELD_AFTER_MS,
        { timeout: STREAM_IDLE_TIMEOUT_MS },
      )
      const folderSettled = vi.fn()
      folder.then(folderSettled, folderSettled)

      await vi.advanceTimersByTimeAsync(LOCK_YIELD_AFTER_MS + QUEUED_HOLD_MS)

      expect(folderSettled).not.toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
      await Promise.all([folder, queued])
      expect(events.filter((event) => event === "lock folder")).toHaveLength(2)
      expectNothingLeftBehind()
    })

    it("stops without taking the lock again when aborted between sessions", async () => {
      vi.useFakeTimers({ toFake: [...FAKE_ALL] })
      holdChunk(QUEUED_CHUNK, STREAM_IDLE_TIMEOUT_MS)
      const controller = new AbortController()
      const { folder, queued } = await startFolderAndQueuedWrite(
        LOCK_YIELD_AFTER_MS,
        { signal: controller.signal },
      )
      const rejected = expect(folder).rejects.toMatchObject({ code: "aborted" })
      await vi.advanceTimersByTimeAsync(LOCK_YIELD_AFTER_MS + SETTLE_MS)
      expect(events.at(-1)).toBe("lock queued")

      controller.abort()
      await rejected
      await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS)
      await queued

      expect(events).toEqual(["lock folder", "pull 0", "lock queued"])
      expectNothingLeftBehind()
    })
  })

  /**
   * Record what the client posts to the proxy, still delivering it: each
   * message's type, and how many bytes of content it carries.
   */
  const recordPosted = () => {
    const posted: Array<{ type: string; index?: number; bytes: number }> = []
    ;(client as unknown as ClientInternals).iframe = {
      contentWindow: {
        postMessage: (
          message: {
            type: string
            index?: number
            data?: unknown
            files?: Array<{ data: unknown }>
          },
          _origin: string,
          transfer?: Transferable[],
        ) => {
          const contents = [
            message.data,
            ...(message.files ?? []).map((file) => file.data),
          ]
          const bytes = contents.reduce<number>(
            (sum, data) => sum + (data instanceof Uint8Array ? data.length : 0),
            0,
          )
          posted.push({ type: message.type, index: message.index, bytes })
          void sendToProxy(structuredClone(message, { transfer }))
        },
      },
    }
    return posted
  }

  describe("uploadFile", () => {
    const NAME = "report.pdf"
    const PLAIN = { encrypt: false }

    for (const size of [0, CHUNK_SIZE + 1, STREAM_PIECE_SIZE * 2 + 3]) {
      it(`gives ${size} bytes one reference through every input type`, async () => {
        const data = makeData(size)

        const fromBytes = await client.uploadFile(data, NAME, PLAIN)
        const fromBlob = await client.uploadFile(new Blob([data]), NAME, PLAIN)
        const fromFile = await client.uploadFile(
          new File([data], NAME),
          undefined,
          PLAIN,
        )
        const fromStream = await client.uploadFile(
          streamOf(data, 1000),
          NAME,
          PLAIN,
        )

        expect(fromBlob.reference).toBe(fromBytes.reference)
        expect(fromFile.reference).toBe(fromBytes.reference)
        expect(fromStream.reference).toBe(fromBytes.reference)
        expect(fromStream.stampedChunks).toBe(fromBytes.stampedChunks)
        expectNothingLeftBehind()
      })
    }

    it("pulls a large file in bounded pieces, never posting it whole", async () => {
      const data = makeData(STREAM_PIECE_SIZE * 3 + 1)
      const posted = recordPosted()

      await client.uploadFile(new File([data], NAME))

      const pieces = posted.filter(({ type }) => type === "uploadSourcePiece")
      expect(posted[0]).toMatchObject({ type: "uploadFile", bytes: 0 })
      expect(pieces.length).toBeGreaterThan(1)
      for (const { bytes } of posted) {
        expect(bytes).toBeLessThanOrEqual(STREAM_PIECE_SIZE)
      }
      expect(pieces.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(
        data.length,
      )
    })

    it("hands a stream back unlocked once read, and cancels it on failure", async () => {
      const read = streamOf(makeData(CHUNK_SIZE), 1000)
      await client.uploadFile(read, NAME)
      expect(read.locked).toBe(false)

      fetchSpy.mockImplementation(
        async () => new Response("no", { status: 402 }),
      )
      const cancel = vi.fn()
      const failing = new ReadableStream<Uint8Array>(
        {
          pull: (controller) => controller.enqueue(makeData(CHUNK_SIZE)),
          cancel,
        },
        { highWaterMark: 0 },
      )
      await expect(client.uploadFile(failing, NAME)).rejects.toMatchObject({
        code: "bee-rejected",
      })
      await settle()
      expect(cancel).toHaveBeenCalledTimes(1)
      expectNothingLeftBehind()
    })
  })

  describe("uploadFiles", () => {
    const PLAIN = { encrypt: false }
    const FOLDER = [
      { path: "index.html", size: 11, contentType: "text/html" },
      { path: "assets/big.bin", size: STREAM_PIECE_SIZE * 2 + 3 },
      { path: "empty.txt", size: 0, contentType: "text/plain" },
      { path: "assets/small.bin", size: CHUNK_SIZE + 1 },
    ].map(({ path, size, contentType }, index) => ({
      path,
      contentType,
      data: makeData(size).map((byte) => byte ^ index),
    }))
    const asBlobs = () =>
      FOLDER.map(({ path, data, contentType }) => ({
        path,
        file: new Blob([data], { type: contentType }),
      }))

    it("gives the root an in-memory upload of the same files gives", async () => {
      const { reference: inMemory } = await uploadCollection(
        (work) => work({ mode: "subsidised", gatewayUrl: BRIDGE_GATEWAY_URL }),
        FOLDER,
        PLAIN,
      )

      const { reference } = await client.uploadFiles(asBlobs(), PLAIN)

      expect(reference).toBe(inMemory)
      for (const { path, data } of FOLDER) {
        expect((await client.downloadFile(reference, path)).data).toEqual(data)
      }
      expectNothingLeftBehind()
    })

    it("pulls one file at a time, in bounded pieces, each to its end before the next", async () => {
      const posted = recordPosted()

      await client.uploadFiles(asBlobs())

      expect(posted[0]).toMatchObject({ type: "uploadFiles", bytes: 0 })
      const pieces = posted.filter(({ type }) => type === "uploadSourcePiece")
      // No piece of a file comes after one of the next: a piece only ever
      // answers a pull, so no file was pulled before the one ahead ended.
      pieces.forEach(({ index }, at) => {
        expect(index).toBeGreaterThanOrEqual(pieces[at - 1]?.index ?? 0)
      })
      FOLDER.forEach(({ data }, index) => {
        const ofFile = pieces.filter((piece) => piece.index === index)
        expect(ofFile.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(
          data.length,
        )
        expect(ofFile.at(-1)?.bytes).toBe(0)
        for (const { bytes } of ofFile) {
          expect(bytes).toBeLessThanOrEqual(STREAM_PIECE_SIZE)
        }
      })
      expectNothingLeftBehind()
    })

    it("lets go of each file's inbox as the upload moves past it", async () => {
      const opened: Inbox<unknown>[] = []
      const closedBeforeNextPull: boolean[] = []
      const next = Inbox.prototype.next
      vi.spyOn(Inbox.prototype, "next").mockImplementation(function (
        this: Inbox<unknown>,
      ) {
        if (!opened.includes(this)) {
          if (opened.length > 0) {
            closedBeforeNextPull.push(
              (opened.at(-1) as unknown as { closed: boolean }).closed,
            )
          }
          opened.push(this)
        }
        return next.call(this)
      })

      await client.uploadFiles(asBlobs())

      expect(opened).toHaveLength(FOLDER.length)
      expect(closedBeforeNextPull).toEqual(Array(FOLDER.length - 1).fill(true))
    })

    describe("a file that cannot be read", () => {
      const UNREADABLE = new Error("The file changed on disk")
      /** The folder with the file at `index` failing on its first read. */
      const withUnreadable = (index: number) =>
        asBlobs().map((entry, at) => {
          if (at !== index) return entry
          const file = new Blob([FOLDER[at].data])
          file.slice = () =>
            ({ arrayBuffer: () => Promise.reject(UNREADABLE) }) as Blob
          return { ...entry, file }
        })

      it("says the files before it are up but unreachable, and to retry", async () => {
        // The last: the empty file before it is never read at all.
        const failing = FOLDER.length - 1

        const error = await client
          .uploadFiles(withUnreadable(failing))
          .catch((e: unknown) => e)

        expect(error).toMatchObject({ code: "invalid-request" })
        expect((error as Error).cause).toBe(UNREADABLE)
        expect((error as Error).message).toBe(
          `Reading "${FOLDER[failing].path}" failed: ${UNREADABLE.message}. ` +
            `The ${failing} files before it were uploaded, but no reference reaches them: retry the upload.`,
        )
        await settle()
        expectNothingLeftBehind()
      })

      it("says the one file before it is up but unreachable", async () => {
        const error = await client
          .uploadFiles(withUnreadable(1))
          .catch((e: unknown) => e)

        expect((error as Error).message).toBe(
          `Reading "${FOLDER[1].path}" failed: ${UNREADABLE.message}. ` +
            "The file before it was uploaded, but no reference reaches it: retry the upload.",
        )
      })

      it("leaves nothing behind to mention when it is the first", async () => {
        const error = await client
          .uploadFiles(withUnreadable(0))
          .catch((e: unknown) => e)

        expect(error).toMatchObject({ code: "invalid-request" })
        expect((error as Error).cause).toBe(UNREADABLE)
        expect((error as Error).message).toBe(
          `Reading "${FOLDER[0].path}" failed: ${UNREADABLE.message}.`,
        )
      })
    })

    // Nothing is pulled once the last file's source is read: what is left of
    // its tree, and the manifest, go up with no pull to restart the wait.
    it("keeps its caller waiting through the tail after the last pull, with no onProgress", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const TIMEOUT_MS = 10_000
        /** Each step of the tail takes most of the timeout, the two more than all of it. */
        const TAIL_STEP_MS = (TIMEOUT_MS * 3) / 4
        const LAST_FILE_CHUNK = 2
        const MANIFEST_CHUNK = 3
        gateway.hold = (n) =>
          n === LAST_FILE_CHUNK || n === MANIFEST_CHUNK
            ? new Promise<void>((resolve) => setTimeout(resolve, TAIL_STEP_MS))
            : undefined
        const upload = client.uploadFiles(
          ["a.txt", "b.txt"].map((path) => ({
            path,
            file: new Blob([text.encode(path)]),
          })),
          PLAIN,
          { timeout: TIMEOUT_MS },
        )
        const settled = vi.fn()
        upload.then(settled, settled)

        for (const chunk of [LAST_FILE_CHUNK, MANIFEST_CHUNK]) {
          await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(chunk))
          await vi.advanceTimersByTimeAsync(TAIL_STEP_MS)
        }

        await expect(upload).resolves.toMatchObject({
          reference: expect.any(String),
        })
        expectNothingLeftBehind()
      } finally {
        vi.useRealTimers()
      }
    })

    it("counts files in its progress", async () => {
      const progress: Array<{ total: number; processed: number }> = []

      await client.uploadFiles(asBlobs(), {
        onProgress: (p) => progress.push(p),
      })

      expect(progress.at(-1)).toEqual({
        total: FOLDER.length,
        processed: FOLDER.length,
      })
    })
  })

  describe("actUploadData", () => {
    /** Bee's version-1 ACT reference: 81 bytes */
    const ACT_REFERENCE_HEX = 162

    it("takes a Blob and a stream, and they read back", async () => {
      const data = makeData(CHUNK_SIZE * 3 + 1)

      for (const input of [new Blob([data]), streamOf(data, 1000)]) {
        const result = await client.actUploadData(input, [])
        expect(result.encryptedReference).toHaveLength(ACT_REFERENCE_HEX)
        expect(
          await client.actDownloadData(
            result.encryptedReference,
            result.historyReference,
            result.publisherPubKey,
            result.timestamp,
          ),
        ).toEqual(data)
      }
      expectNothingLeftBehind()
    })

    it("revokes, and the reference it returns reads at its timestamp", async () => {
      const data = makeData(CHUNK_SIZE + 1)
      const grantee = new PrivateKey("cd".repeat(32)).publicKey()
      const uploaded = await client.actUploadData(data, [
        grantee.toCompressedHex(),
      ])

      const revoked = await client.actRevokeGrantees(
        uploaded.historyReference,
        uploaded.encryptedReference,
        [grantee.toCompressedHex()],
      )

      expect(revoked.encryptedReference).not.toBe(uploaded.encryptedReference)
      expect(revoked.timestamp).toBeGreaterThan(uploaded.timestamp)
      expect(
        await client.actDownloadData(
          revoked.encryptedReference,
          revoked.historyReference,
          uploaded.publisherPubKey,
          revoked.timestamp,
        ),
      ).toEqual(data)
      expect(await client.actGetGrantees(revoked.historyReference)).toEqual([])
      expectNothingLeftBehind()
    })
  })

  describe("downloadDataStream", () => {
    const upload = async (data: Uint8Array) =>
      (await client.uploadData(data)).reference

    for (const size of [
      0,
      1,
      CHUNK_SIZE,
      CHUNK_SIZE * 150 + 7,
      STREAM_PIECE_SIZE * 3 + 1,
    ]) {
      it(`reads ${size} bytes back`, async () => {
        const data = makeData(size)
        const reference = await upload(data)

        const { stream, size: reported } =
          await client.downloadDataStream(reference)

        expect(reported).toBe(size)
        expect(await readAll(stream)).toEqual(data)
        await settle()
        expectNothingLeftBehind()
      })
    }

    it("asks for one piece ahead of its reader, and no further", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 4))
      const posted = recordPosted()
      const pulls = () =>
        posted.filter(({ type }) => type === "downloadStreamPull").length

      const { stream } = await client.downloadDataStream(reference)
      await settle()
      expect(pulls()).toBe(1)

      const reader = stream.getReader()
      for (let read = 1; read <= 2; read++) {
        await reader.read()
        await settle()
        expect(pulls()).toBe(read + 1)
      }
      await reader.cancel()
    })

    it("delivers pieces within the limit, and fetches nothing more while the reader holds off", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 3))
      const { stream } = await client.downloadDataStream(reference)
      const download = vi.spyOn(bee.chunk, "download")
      const reader = stream.getReader()

      const first = await reader.read()
      await settle()
      const fetchedWithReadAhead = download.mock.calls.length
      await settle()

      expect(first.value?.length).toBe(STREAM_PIECE_SIZE)
      expect(download.mock.calls.length).toBe(fetchedWithReadAhead)
      await reader.cancel()
    })

    it("rejects before any stream for a reference that is not there", async () => {
      await expect(
        client.downloadDataStream("cd".repeat(32)),
      ).rejects.toBeInstanceOf(Error)
      await settle()
      expectNothingLeftBehind()
    })

    it("stops the proxy when the reader cancels", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 3))
      const { stream } = await client.downloadDataStream(reference)
      const reader = stream.getReader()
      await reader.read()

      await reader.cancel()
      await settle()

      expectNothingLeftBehind()
    })

    it("disarms the outstanding pull's deadline when the reader cancels", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 3))
      const { stream } = await client.downloadDataStream(reference)
      const reader = stream.getReader()
      await reader.read()
      vi.spyOn(bee.chunk, "download").mockReturnValue(new Promise(() => {}))
      // Served by the batch fetched ahead; the third piece waits on the node.
      await reader.read()
      const sendAbort = vi.spyOn(
        client as unknown as { sendAbort: (id: string) => void },
        "sendAbort",
      )
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      try {
        const pending = reader.read()
        await vi.advanceTimersByTimeAsync(SETTLE_MS)

        await reader.cancel()
        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1)

        expect(await pending).toEqual({ done: true, value: undefined })
        expect(sendAbort).toHaveBeenCalledTimes(1)
        expect(
          (client as unknown as ClientInternals).downloadStreams.size,
        ).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it("errors the stream when the signal aborts", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 3))
      const controller = new AbortController()
      const { stream } = await client.downloadDataStream(reference, {
        signal: controller.signal,
      })
      const reader = stream.getReader()
      await reader.read()

      controller.abort()

      await expect(reader.read()).rejects.toMatchObject({ code: "aborted" })
      await settle()
      expectNothingLeftBehind()
    })

    describe("a stream nobody reads", () => {
      afterEach(() => {
        vi.useRealTimers()
      })

      it("is ended by the proxy once no pull comes for the idle deadline", async () => {
        const reference = await upload(makeData(STREAM_PIECE_SIZE * 2))
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const { stream } = await client.downloadDataStream(reference)

        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1)

        expect(proxy.downloadPulls.size).toBe(0)
        expect(proxy.inFlightRequests.size).toBe(0)
        await expect(stream.getReader().read()).rejects.toMatchObject({
          code: "timeout",
        })
        expectNothingLeftBehind()
      })

      it("is waited for as long as a longer timeout asks", async () => {
        const reference = await upload(makeData(STREAM_PIECE_SIZE * 2))
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const longer = STREAM_IDLE_TIMEOUT_MS * 2
        const { stream } = await client.downloadDataStream(reference, {
          timeout: longer,
        })

        await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS + 1)
        expect(proxy.downloadPulls.size).toBe(1)

        await vi.advanceTimersByTimeAsync(longer)
        expect(proxy.downloadPulls.size).toBe(0)
        await expect(stream.getReader().read()).rejects.toMatchObject({
          code: "timeout",
        })
      })

      // An unread download holds no write lock: the upload's ceiling is not its.
      it("is waited for past the upload source's ceiling when a timeout asks", async () => {
        const reference = await upload(makeData(STREAM_PIECE_SIZE * 2))
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        await client.downloadDataStream(reference, { timeout: HOUR })

        await vi.advanceTimersByTimeAsync(STREAM_SOURCE_IDLE_MAX_MS + 1)

        expect(proxy.downloadPulls.size).toBe(1)
      })
    })

    it("errors the stream on a chunk that cannot be fetched", async () => {
      const reference = await upload(makeData(STREAM_PIECE_SIZE * 2))
      const { stream } = await client.downloadDataStream(reference)
      vi.spyOn(bee.chunk, "download").mockRejectedValue(new Error("gone"))

      await expect(readAll(stream)).rejects.toThrow("gone")
      await settle()
      expectNothingLeftBehind()
    })
  })

  describe("downloadFileStream", () => {
    const NAME = "report.pdf"

    for (const encrypt of [false, true]) {
      it(`reads back the bytes and name of ${encrypt ? "an encrypted" : "a plain"} uploadFile`, async () => {
        const data = makeData(STREAM_PIECE_SIZE * 2 + CHUNK_SIZE + 5)
        const { reference } = await client.uploadFile(data, NAME, { encrypt })

        const file = await client.downloadFileStream(reference)

        expect(file.name).toBe(NAME)
        expect(file.size).toBe(data.length)
        expect(await readAll(file.stream)).toEqual(data)
        await settle()
        expectNothingLeftBehind()
      })
    }

    it("reads the file at the path it is given", async () => {
      const wanted = makeData(CHUNK_SIZE * 3 + 1)
      const { reference } = await client.uploadFiles([
        { path: "index.html", file: new Blob([makeData(11)]) },
        { path: "assets/wanted.bin", file: new Blob([wanted]) },
      ])

      const file = await client.downloadFileStream(
        reference,
        "assets/wanted.bin",
      )

      expect(file.name).toBe("wanted.bin")
      expect(file.size).toBe(wanted.length)
      expect(await readAll(file.stream)).toEqual(wanted)
      await settle()
      expectNothingLeftBehind()
    })

    it("rejects before any stream for a path that is not there", async () => {
      const { reference } = await client.uploadFile(makeData(8), NAME)

      await expect(
        client.downloadFileStream(reference, "missing.bin"),
      ).rejects.toThrow("missing.bin")
      await settle()
      expectNothingLeftBehind()
    })
  })

  describe("actDownloadDataStream", () => {
    it("reads ACT content back as a stream", async () => {
      const data = makeData(CHUNK_SIZE * 3 + 1)
      const result = await client.actUploadData(data, [])

      const { stream, size } = await client.actDownloadDataStream(
        result.encryptedReference,
        result.historyReference,
        result.publisherPubKey,
      )

      expect(size).toBe(data.length)
      expect(await readAll(stream)).toEqual(data)
      await settle()
      expectNothingLeftBehind()
    })
  })
})

describe("the wait for a streaming upload", () => {
  const REPLY = {
    type: "uploadDataResponse",
    reference: "ab".repeat(32),
  }
  const SHORT_MS = 30

  let client: SwarmIdClient
  let postMessage: ReturnType<typeof vi.fn>

  const deliver = (message: unknown) =>
    (client as unknown as ClientInternals).handleIframeMessage(
      message as IframeToParentMessage,
    )
  const posted = () => postMessage.mock.calls.map(([message]) => message)
  const requestIdOf = () => posted()[0].requestId as string

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
    })
    postMessage = vi.fn()
    client = new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: { name: "Test App" },
    })
    const internals = client as unknown as ClientInternals
    internals.ready = true
    internals.iframe = { contentWindow: { postMessage } }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("restarts with every chunk the proxy reports", async () => {
    const upload = client.uploadData(new Blob([makeData(8)]), undefined, {
      timeout: SHORT_MS,
    })
    const requestId = requestIdOf()

    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, SHORT_MS * 0.6))
      deliver({ type: "uploadProgress", requestId, total: 5, processed: i })
    }
    deliver({ ...REPLY, requestId })

    await expect(upload).resolves.toMatchObject({
      reference: REPLY.reference,
    })
  })

  // A long folder gives its drive up between files and queues for it again.
  it("waits out a second queue for the drive after the write has started", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const QUEUED_FOR_MS = SHORT_MS * 3
    const upload = client.uploadFiles(
      [{ path: "a.bin", file: new Blob([makeData(8)]) }],
      undefined,
      { timeout: SHORT_MS },
    )
    const settled = vi.fn()
    upload.then(settled, settled)
    const requestId = requestIdOf()

    for (let queue = 0; queue < 2; queue++) {
      deliver({ type: "requestQueued", requestId })
      await vi.advanceTimersByTimeAsync(QUEUED_FOR_MS)
      deliver({ type: "requestStarted", requestId })
      await vi.advanceTimersByTimeAsync(SHORT_MS / 2)
    }
    expect(settled).not.toHaveBeenCalled()
    deliver({
      type: "uploadFilesResponse",
      requestId,
      reference: REPLY.reference,
    })

    await expect(upload).resolves.toMatchObject({
      reference: REPLY.reference,
    })
  })

  it("does not charge the proxy for a source that takes its time", async () => {
    let release: () => void = () => {}
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          await new Promise<void>((resolve) => (release = resolve))
          controller.enqueue(makeData(8))
        },
      },
      { highWaterMark: 0 },
    )
    const upload = client.uploadData(stream, undefined, { timeout: SHORT_MS })
    const requestId = requestIdOf()

    deliver({ type: "uploadSourcePull", requestId })
    await new Promise((resolve) => setTimeout(resolve, SHORT_MS * 3))
    release()
    await vi.waitFor(
      () =>
        expect(posted().at(-1)).toMatchObject({ type: "uploadSourcePiece" }),
      { interval: 1 },
    )
    deliver({ ...REPLY, requestId })

    await expect(upload).resolves.toMatchObject({
      reference: REPLY.reference,
    })
  })

  it("rejects with the error a piece's send throws, not as an unreadable source, and stops the proxy", async () => {
    const UNCLONEABLE = new DOMException(
      "The piece could not be cloned",
      "DataCloneError",
    )
    postMessage.mockImplementation((message: { type: string }) => {
      if (message.type === "uploadSourcePiece") throw UNCLONEABLE
    })
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => controller.enqueue(makeData(8)),
        cancel,
      },
      { highWaterMark: 0 },
    )
    const upload = client.uploadData(stream, undefined, { timeout: SHORT_MS })
    const requestId = requestIdOf()

    deliver({ type: "uploadSourcePull", requestId })

    await expect(upload).rejects.toBe(UNCLONEABLE)
    expect(posted().at(-1)).toEqual({ type: "abortRequest", requestId })
    expect(cancel).toHaveBeenCalledWith(UNCLONEABLE)
    expect((client as unknown as ClientInternals).pendingRequests.size).toBe(0)
  })

  it("rejects with timeout after the proxy goes silent, stops it, and cancels the source", async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => controller.enqueue(makeData(8)),
        cancel,
      },
      { highWaterMark: 0 },
    )
    const upload = client.uploadData(stream, undefined, { timeout: SHORT_MS })
    const requestId = requestIdOf()

    await expect(upload).rejects.toMatchObject({ code: "timeout" })
    expect(posted().at(-1)).toEqual({ type: "abortRequest", requestId })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("rejects with timeout once a silent source outlasts the proxy's deadline, and cancels it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>(
      { pull: () => new Promise<void>(() => {}), cancel },
      { highWaterMark: 0 },
    )
    const upload = client.uploadData(stream, undefined, { timeout: SHORT_MS })
    const settled = vi.fn()
    upload.then(settled, settled)
    const requestId = requestIdOf()
    // The proxy asks for a piece, then is never heard from again.
    deliver({ type: "uploadSourcePull", requestId })
    const deadline =
      uploadSourceIdleTimeout(SHORT_MS) + STREAM_SOURCE_DEADLINE_SLACK_MS

    await vi.advanceTimersByTimeAsync(deadline - 1)
    expect(settled).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    const error = settled.mock.calls[0][0]
    expect(error).toMatchObject({ code: "timeout" })
    expect(error.message).toMatch(/source/)
    expect(posted().at(-1)).toEqual({ type: "abortRequest", requestId })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("outlasts the client's default wait, which is for one round trip", async () => {
    vi.useFakeTimers()
    const CLIENT_DEFAULT_MS = 30_000
    const upload = client.uploadData(new Blob([makeData(8)]))
    const settled = vi.fn()
    upload.then(settled, settled)

    await vi.advanceTimersByTimeAsync(CLIENT_DEFAULT_MS + 1)
    expect(settled).not.toHaveBeenCalled()

    deliver({ ...REPLY, requestId: requestIdOf() })
    await expect(upload).resolves.toBeDefined()
  })

  it("rejects a download's read the proxy leaves unanswered, and stops it", async () => {
    const download = client.downloadDataStream("ab".repeat(32), {
      timeout: SHORT_MS,
    })
    const requestId = requestIdOf()
    deliver({ type: "downloadDataStreamResponse", requestId, size: 8 })
    const { stream } = await download

    await expect(stream.getReader().read()).rejects.toMatchObject({
      code: "timeout",
    })
    expect(posted().map(({ type }) => type)).toEqual([
      "downloadDataStream",
      "downloadStreamPull",
      "abortRequest",
    ])
  })

  it("keeps the round-trip bound for plain bytes, and stops the proxy at it", async () => {
    await expect(
      client.uploadData(makeData(8), undefined, { timeout: SHORT_MS }),
    ).rejects.toMatchObject({ code: "timeout" })
    expect(posted().map(({ type }) => type)).toEqual([
      "uploadData",
      "abortRequest",
    ])
  })
})
