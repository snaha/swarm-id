// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A folder is one manifest with a fork per file (#750). The Swarm-specific
 * part — leaf references, fork metadata, the index document, the encryption
 * defaults — lives here so a dApp only has to produce `{ path, data }` pairs.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { MantarayNode as BeeMantarayNode } from "@ethersphere/bee-js"
import {
  uploadCollection,
  listCollection,
  manifestEncryption,
  type WriteSession,
} from "./collection"
import { loadMantarayTreeWithChunkAPI } from "./mantaray"
import { downloadDataWithChunkAPI } from "./download-data"
import type { UploadTarget } from "./upload"
import { LOCK_YIELD_AFTER_MS } from "../utils/constants"
import {
  MockBee,
  MockChunkStore,
  createMockStamper,
} from "./feeds/epochs/test-utils"

const PLAIN_REF_HEX = 64
const ENCRYPTED_REF_HEX = 128
const MULTI_CHUNK_SIZE = 5000
const PIECE_SIZE = 1000

const text = new TextEncoder()
const FILES = [
  {
    path: "index.html",
    data: text.encode("<h1>hi</h1>"),
    contentType: "text/html",
  },
  {
    path: "assets/app.js",
    data: text.encode("console.log(1)"),
    contentType: "text/javascript",
  },
  { path: "data.bin", data: new Uint8Array(MULTI_CHUNK_SIZE).fill(7) },
]

/** One write session on `target`, for every step of the upload. */
function sessionOn(target: UploadTarget): WriteSession {
  return (work) => work(target)
}

function setup(): { bee: MockBee; target: WriteSession } {
  const bee = new MockBee(new MockChunkStore())
  return {
    bee,
    target: sessionOn({ mode: "stamper", bee, stamper: createMockStamper() }),
  }
}

describe("uploadCollection", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("replicates every manifest node and file root at a redundancy level", async () => {
    const { bee, target } = setup()
    const MEDIUM = 1
    const MEDIUM_REPLICAS = 2
    let stored = 0
    const upload = bee.chunk.upload
    bee.chunk.upload = (...args) => {
      stored++
      return upload(...args)
    }
    const socPosts: string[] = []
    const deferredHeaders: string[] = []
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      socPosts.push(url)
      const headers = init.headers as Record<string, string>
      deferredHeaders.push(headers["swarm-deferred-upload"])
      return new Response(undefined, { status: 201 })
    })

    // Single-chunk files: every chunk stored is a file's root or a manifest node
    await uploadCollection(target, FILES.slice(0, 2), {
      redundancyLevel: MEDIUM,
    })

    expect(stored).toBeGreaterThan(2)
    expect(socPosts).toHaveLength(stored * MEDIUM_REPLICAS)
    // Direct, as the nodes and file roots they replicate went
    expect(new Set(deferredHeaders)).toEqual(new Set(["false"]))
  })

  it("lists back every file with its content type, and each reference downloads to its bytes", async () => {
    const { bee, target } = setup()
    const { reference } = await uploadCollection(target, FILES)

    const entries = await listCollection(bee, reference)
    expect(entries.map((e) => e.path).sort()).toEqual([
      "assets/app.js",
      "data.bin",
      "index.html",
    ])
    for (const file of FILES) {
      const entry = entries.find((e) => e.path === file.path)!
      expect(entry.contentType).toBe(
        file.contentType ?? "application/octet-stream",
      )
      expect(await downloadDataWithChunkAPI(bee, entry.reference)).toEqual(
        file.data,
      )
    }
  })

  it("encrypts content and manifest by default: every reference carries a key", async () => {
    const { bee, target } = setup()
    const { reference } = await uploadCollection(target, FILES)
    expect(reference).toHaveLength(ENCRYPTED_REF_HEX)
    for (const entry of await listCollection(bee, reference)) {
      expect(entry.reference).toHaveLength(ENCRYPTED_REF_HEX)
    }
  })

  it("encrypt: false leaves everything plain", async () => {
    const { bee, target } = setup()
    const { reference } = await uploadCollection(target, FILES, {
      encrypt: false,
    })
    expect(reference).toHaveLength(PLAIN_REF_HEX)
    for (const entry of await listCollection(bee, reference)) {
      expect(entry.reference).toHaveLength(PLAIN_REF_HEX)
    }
  })

  it("encryptManifest: false keeps the content encrypted behind a plain root", async () => {
    const { bee, target } = setup()
    const { reference } = await uploadCollection(target, FILES, {
      encryptManifest: false,
    })
    expect(reference).toHaveLength(PLAIN_REF_HEX)
    for (const entry of await listCollection(bee, reference)) {
      expect(entry.reference).toHaveLength(ENCRYPTED_REF_HEX)
    }
  })

  it("records the index and error documents the caller names, and keeps them out of the listing", async () => {
    const { bee, target } = setup()
    const { reference } = await uploadCollection(target, FILES, {
      indexDocument: "index.html",
      errorDocument: "404.html",
    })
    const manifest = await loadMantarayTreeWithChunkAPI(bee, reference)
    expect(new BeeMantarayNode(manifest).getDocsMetadata()).toEqual({
      indexDocument: "index.html",
      errorDocument: "404.html",
    })
    expect(
      (await listCollection(bee, reference)).map((e) => e.path),
    ).not.toContain("/")
  })

  it("rejects a repeated path before uploading anything", async () => {
    const store = new MockChunkStore()
    const bee = new MockBee(store)
    const target: UploadTarget = {
      mode: "stamper",
      bee,
      stamper: createMockStamper(),
    }
    const twice = [FILES[0], FILES[1], { ...FILES[2], path: FILES[0].path }]
    await expect(uploadCollection(sessionOn(target), twice)).rejects.toThrow(
      "index.html",
    )
    expect(store.size()).toBe(0)
  })

  it("lands streamed files on the root their bytes give, read one after another", async () => {
    const { bee, target } = setup()
    const { reference: fromBytes } = await uploadCollection(target, FILES, {
      encrypt: false,
    })
    const reads: string[] = []
    async function* piecesOf(
      path: string,
      data: Uint8Array,
    ): AsyncGenerator<Uint8Array> {
      reads.push(`start ${path}`)
      for (let i = 0; i < data.length; i += PIECE_SIZE) {
        yield data.slice(i, i + PIECE_SIZE)
      }
      reads.push(`end ${path}`)
    }

    const { reference } = await uploadCollection(
      target,
      FILES.map((file) => ({ ...file, data: piecesOf(file.path, file.data) })),
      { encrypt: false },
    )

    expect(reference).toBe(fromBytes)
    expect(reads).toEqual(
      FILES.flatMap(({ path }) => [`start ${path}`, `end ${path}`]),
    )
    for (const entry of await listCollection(bee, reference)) {
      const file = FILES.find(({ path }) => path === entry.path)!
      expect(await downloadDataWithChunkAPI(bee, entry.reference)).toEqual(
        file.data,
      )
    }
  })

  it(`ends a write session at the next file once it has run ${LOCK_YIELD_AFTER_MS}ms, and lands on the root one session gives`, async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const { target } = setup()
      const { reference: inOne } = await uploadCollection(target, FILES, {
        encrypt: false,
      })
      /** How many files were up as each session began */
      const sessions: number[] = []
      let processed = 0
      const counting: WriteSession = (work) => {
        sessions.push(processed)
        return target(work)
      }

      const { reference } = await uploadCollection(counting, FILES, {
        encrypt: false,
        onProgress: (progress) => {
          processed = progress.processed
          if (processed === 1)
            vi.setSystemTime(Date.now() + LOCK_YIELD_AFTER_MS)
        },
      })

      expect(sessions).toEqual([0, 1])
      expect(reference).toBe(inOne)
    } finally {
      vi.useRealTimers()
    }
  })

  it("fails, rather than asking for sessions forever, when one does not run its work", async () => {
    const MANY = 3
    let asked = 0
    const idle: WriteSession = async <T>() => {
      if (++asked > MANY) throw new Error("asked once too often")
      return undefined as T
    }

    await expect(uploadCollection(idle, FILES)).rejects.toThrow(
      "without running",
    )
    expect(asked).toBe(1)
  })

  it("reports progress once per file", async () => {
    const { target } = setup()
    const seen: Array<{ total: number; processed: number }> = []
    await uploadCollection(target, FILES, {
      onProgress: (progress) => seen.push({ ...progress }),
    })
    expect(seen).toEqual([
      { total: 3, processed: 1 },
      { total: 3, processed: 2 },
      { total: 3, processed: 3 },
    ])
  })
})

// The one rule `uploadFile` and `uploadFiles` share: encrypted all the way by
// default, `encryptManifest: false` bares the root, `encrypt: false` bares
// everything.
describe("manifestEncryption", () => {
  it.each([
    [undefined, { content: true, manifest: true }],
    [{}, { content: true, manifest: true }],
    [{ encryptManifest: false }, { content: true, manifest: false }],
    [{ encrypt: false }, { content: false, manifest: false }],
    [
      { encrypt: false, encryptManifest: true },
      { content: false, manifest: false },
    ],
  ])("%o → %o", (options, expected) => {
    expect(manifestEncryption(options)).toEqual(expected)
  })
})
