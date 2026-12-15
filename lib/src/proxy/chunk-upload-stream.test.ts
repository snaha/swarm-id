// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { Reference } from "@ethersphere/bee-js"
import type { ChunkStream } from "@ethersphere/bee-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { openChunkUploadStream } from "./chunk-upload-stream"
import { uploadData, type UploadTarget } from "./upload"
import { MockBee, createMockStamper } from "./feeds/epochs/test-utils"

const TAG_UID = 7
/** Splits into three leaves under one parent, plain or encrypted */
const THREE_LEAVES_SIZE = 9_000
const THREE_LEAVES_AND_PARENT = 4
/** Twenty leaves: far more chunks than a failure should let through */
const MANY_LEAVES_SIZE = 4096 * 20
/** Every wait below ends at once or never: a hang fails here, not at 5 s. */
const HANG_MS = 500
const ADDRESS = new Uint8Array(32)
const CHUNK = new Uint8Array(9)

const never = () => new Promise<never>(() => {})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A bee whose chunk stream takes every chunk, unless a test says otherwise. */
function spiedTarget(signal?: AbortSignal) {
  const bee = new MockBee()
  const put = vi.fn<ChunkStream["put"]>(async () => {})
  // Like bee-js's, resolves only with the node's side of the close.
  const close = vi.fn<ChunkStream["close"]>(never)
  const stream = { put, close } as unknown as ChunkStream
  const openStream = vi.fn(async () => stream)
  bee.chunk.openStream = openStream
  const chunkUpload = vi.fn(bee.chunk.upload)
  bee.chunk.upload = chunkUpload
  const tagCreate = vi.fn(bee.tag.create)
  bee.tag.create = tagCreate
  const target: UploadTarget = {
    mode: "stamper",
    bee,
    stamper: createMockStamper(),
    signal,
  }
  return { bee, target, stream, put, close, openStream, chunkUpload, tagCreate }
}

describe("openChunkUploadStream", () => {
  const envelope = () => createMockStamper().stamp(ADDRESS)

  it(
    "rejects what awaits a reply at the abort and closes the stream",
    async () => {
      const controller = new AbortController()
      const { bee, put, close } = spiedTarget()
      put.mockImplementation(never)
      const stream = await openChunkUploadStream(bee, {
        signal: controller.signal,
      })
      const sent = stream.send(CHUNK, ADDRESS, envelope())

      controller.abort()

      await expect(sent).rejects.toMatchObject({ code: "aborted" })
      expect(close).toHaveBeenCalledOnce()
    },
    HANG_MS,
  )

  it(
    "rejects at an abort during the connect, and closes the stream that opens after it",
    async () => {
      const controller = new AbortController()
      const { bee, openStream, stream, close } = spiedTarget()
      let connected: (stream: ChunkStream) => void = () => {}
      openStream.mockReturnValue(
        new Promise((resolve) => {
          connected = resolve
        }),
      )
      const opening = openChunkUploadStream(bee, { signal: controller.signal })

      controller.abort()
      await expect(opening).rejects.toMatchObject({ code: "aborted" })
      connected(stream)

      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    },
    HANG_MS,
  )

  it(
    "opens nothing once the signal has aborted",
    async () => {
      const { bee, openStream } = spiedTarget()

      await expect(
        openChunkUploadStream(bee, { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ code: "aborted" })

      expect(openStream).not.toHaveBeenCalled()
    },
    HANG_MS,
  )

  it(
    "gives up on a chunk the node never replies to",
    async () => {
      const { bee, put } = spiedTarget()
      put.mockImplementation(never)
      const stream = await openChunkUploadStream(bee)
      vi.useFakeTimers()
      const timedOut = expect(
        stream.send(CHUNK, ADDRESS, envelope()),
      ).rejects.toThrow("did not reply")

      await vi.runOnlyPendingTimersAsync()

      await timedOut
    },
    HANG_MS,
  )
})

describe.each([
  { kind: "plain", encryption: {} },
  { kind: "encrypted", encryption: { encryptionKey: true as const } },
])("a $kind WebSocket upload", ({ encryption }) => {
  it(
    "sends every chunk over the stream, stamped, and none over HTTP",
    async () => {
      const { target, put, close, chunkUpload } = spiedTarget()

      const { reference } = await uploadData(
        target,
        new Uint8Array(THREE_LEAVES_SIZE).fill(1),
        { ...encryption, webSocket: {} },
      )

      expect(put).toHaveBeenCalledTimes(THREE_LEAVES_AND_PARENT)
      for (const [, stamp] of put.mock.calls) {
        expect(stamp).toHaveProperty("signature")
      }
      const root = put.mock.calls.at(-1)?.[0].address
      expect(reference.startsWith(new Reference(root!).toHex())).toBe(true)
      expect(close).toHaveBeenCalledOnce()
      expect(chunkUpload).not.toHaveBeenCalled()
    },
    HANG_MS,
  )

  it(
    "keeps no more chunks in flight than asked",
    async () => {
      const { target, put, openStream } = spiedTarget()
      let inFlight = 0
      let most = 0
      put.mockImplementation(async () => {
        most = Math.max(most, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 0))
        inFlight--
      })

      await uploadData(target, new Uint8Array(THREE_LEAVES_SIZE).fill(1), {
        ...encryption,
        webSocket: { concurrency: 2 },
      })

      expect(most).toBe(2)
      expect(openStream).toHaveBeenCalledWith({ maxInFlight: 2 })
    },
    HANG_MS,
  )

  it(
    "rejects at the abort without waiting for the replies",
    async () => {
      const controller = new AbortController()
      const { target, put, close } = spiedTarget(controller.signal)
      put.mockImplementation(never)
      const upload = uploadData(target, new Uint8Array(1), {
        ...encryption,
        webSocket: {},
      })
      await vi.waitFor(() => expect(put).toHaveBeenCalledOnce())

      controller.abort()

      await expect(upload).rejects.toMatchObject({ code: "aborted" })
      expect(close).toHaveBeenCalledOnce()
    },
    HANG_MS,
  )

  it.each([
    { title: "a pin", conflict: { pin: true } },
    { title: "a deferred upload", conflict: { deferred: true } },
    { title: "a tag", conflict: { tag: TAG_UID } },
  ])(
    "refuses $title, which the stream cannot honour",
    async ({ conflict }) => {
      const { target, openStream, chunkUpload, tagCreate } = spiedTarget()

      await expect(
        uploadData(target, new Uint8Array(1), {
          ...encryption,
          ...conflict,
          webSocket: {},
        }),
      ).rejects.toMatchObject({ code: "invalid-request" })

      expect(openStream).not.toHaveBeenCalled()
      expect(chunkUpload).not.toHaveBeenCalled()
      expect(tagCreate).not.toHaveBeenCalled()
    },
    HANG_MS,
  )

  // Bee reads tag 0 as no tag.
  it.each([{ tag: undefined }, { tag: 0 }])(
    "goes untagged given tag $tag",
    async ({ tag }) => {
      const { target, tagCreate } = spiedTarget()

      const { tagUid } = await uploadData(target, new Uint8Array(1), {
        ...encryption,
        tag,
        webSocket: {},
      })

      expect(tagUid).toBeUndefined()
      expect(tagCreate).not.toHaveBeenCalled()
    },
    HANG_MS,
  )

  it(
    "stops sending once a chunk fails, and rejects with that chunk's failure",
    async () => {
      const { target, put, close } = spiedTarget()
      put.mockResolvedValueOnce().mockRejectedValueOnce(new Error("put failed"))
      put.mockImplementation(never)

      await expect(
        uploadData(target, new Uint8Array(MANY_LEAVES_SIZE), {
          ...encryption,
          webSocket: { concurrency: 2 },
        }),
      ).rejects.toThrow("put failed")

      // The failed chunk and the one other slot's last.
      expect(put.mock.calls.length).toBeLessThanOrEqual(4)
      expect(close).toHaveBeenCalledOnce()
    },
    HANG_MS,
  )

  it(
    "fails when the stream cannot open instead of falling back to HTTP",
    async () => {
      const { target, openStream, chunkUpload } = spiedTarget()
      openStream.mockRejectedValue(new Error("could not connect"))

      await expect(
        uploadData(target, new Uint8Array(1), {
          ...encryption,
          webSocket: {},
        }),
      ).rejects.toThrow("could not connect")

      expect(chunkUpload).not.toHaveBeenCalled()
    },
    HANG_MS,
  )
})

describe("a plain WebSocket upload", () => {
  it(
    "reaches the reference the HTTP path reaches",
    async () => {
      const data = new Uint8Array(THREE_LEAVES_SIZE).fill(1)

      const overHttp = await uploadData(spiedTarget().target, data)
      const overStream = await uploadData(spiedTarget().target, data, {
        webSocket: {},
      })

      expect(overStream.reference).toBe(overHttp.reference)
    },
    HANG_MS,
  )

  it(
    "reports progress for every chunk",
    async () => {
      const seen: Array<{ total: number; processed: number }> = []

      await uploadData(
        spiedTarget().target,
        new Uint8Array(THREE_LEAVES_SIZE),
        { webSocket: {}, onProgress: (progress) => seen.push(progress) },
      )

      expect(seen.at(-1)).toEqual({
        total: THREE_LEAVES_AND_PARENT,
        processed: THREE_LEAVES_AND_PARENT,
      })
    },
    HANG_MS,
  )
})

describe("a subsidised upload", () => {
  it(
    "stays on the gateway's HTTP and takes no stream",
    async () => {
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ reference: "ab".repeat(32) })),
      )
      vi.stubGlobal("fetch", fetchMock)

      await uploadData(
        { mode: "subsidised", gatewayUrl: "http://gateway.example" },
        new Uint8Array(1),
        { webSocket: {} },
      )

      expect(fetchMock).toHaveBeenCalledOnce()
    },
    HANG_MS,
  )
})
