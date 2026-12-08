// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The client's namespaces, shaped like bee-js 13 (#946): each namespace
 * method hands its arguments, every optional one included, to the flat method
 * it stands in for, and returns what that returns.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SwarmIdClient } from "../swarm-id-client"

/** The client's namespace properties. */
type Namespace =
  | "data"
  | "file"
  | "collection"
  | "chunk"
  | "soc"
  | "messaging"
  | "feed"
  | "grantee"
  | "stamp"
  | "drive"
  | "connectivity"
  | "status"

/** Every flat method a namespace method stands in for. */
type DeprecatedFlatMethod =
  | "uploadData"
  | "downloadData"
  | "downloadDataStream"
  | "uploadFile"
  | "downloadFile"
  | "downloadFileStream"
  | "uploadFiles"
  | "listFiles"
  | "uploadChunk"
  | "downloadChunk"
  | "makeSOCReader"
  | "makeSOCWriter"
  | "gsocMine"
  | "gsocSend"
  | "makeEpochFeedReader"
  | "makeEpochFeedWriter"
  | "makeSequentialFeedReader"
  | "makeSequentialFeedWriter"
  | "createFeedManifest"
  | "actUploadData"
  | "actDownloadData"
  | "actDownloadDataStream"
  | "actAddGrantees"
  | "actRevokeGrantees"
  | "actGetGrantees"
  | "getPostageBatch"
  | "getDrives"
  | "getDriveCapacity"
  | "fitProbability"
  | "isBeeConnected"
  | "getNodeInfo"

/** Compiles only when `A` and `B` are the same type. */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false
function assertType<T extends true>(): T | undefined {
  return undefined
}

interface Row<N extends Namespace, F extends DeprecatedFlatMethod> {
  namespace: N
  method: keyof SwarmIdClient[N] & string
  flat: F
  /** The flat method returns a promise */
  async: boolean
  /** The flat method has parameters */
  takesArguments: boolean
}

function row<N extends Namespace, F extends DeprecatedFlatMethod>(
  namespace: N,
  method: keyof SwarmIdClient[N] & string,
  flat: F,
  async = true,
  takesArguments = true,
): Row<N, F> {
  return { namespace, method, flat, async, takesArguments }
}

const ROWS = [
  row("data", "upload", "uploadData"),
  row("data", "download", "downloadData"),
  row("data", "downloadReadable", "downloadDataStream"),
  row("file", "upload", "uploadFile"),
  row("file", "download", "downloadFile"),
  row("file", "downloadReadable", "downloadFileStream"),
  row("collection", "upload", "uploadFiles"),
  row("collection", "list", "listFiles"),
  row("chunk", "upload", "uploadChunk"),
  row("chunk", "download", "downloadChunk"),
  row("soc", "makeReader", "makeSOCReader", false),
  row("soc", "makeWriter", "makeSOCWriter", false),
  row("messaging", "gsocMine", "gsocMine"),
  row("messaging", "gsocSend", "gsocSend"),
  row("feed", "makeEpochReader", "makeEpochFeedReader", false),
  row("feed", "makeEpochWriter", "makeEpochFeedWriter", false),
  row("feed", "makeSequentialReader", "makeSequentialFeedReader", false),
  row("feed", "makeSequentialWriter", "makeSequentialFeedWriter", false),
  row("feed", "createManifest", "createFeedManifest"),
  row("grantee", "upload", "actUploadData"),
  row("grantee", "download", "actDownloadData"),
  row("grantee", "downloadReadable", "actDownloadDataStream"),
  row("grantee", "add", "actAddGrantees"),
  row("grantee", "revoke", "actRevokeGrantees"),
  row("grantee", "get", "actGetGrantees"),
  row("stamp", "get", "getPostageBatch"),
  row("drive", "list", "getDrives"),
  row("drive", "getCapacity", "getDriveCapacity"),
  row("drive", "fitProbability", "fitProbability"),
  row("connectivity", "isConnected", "isBeeConnected", true, false),
  row("status", "getNodeInfo", "getNodeInfo", true, false),
] as const

// The table names every deprecated flat method and every namespace.
assertType<Equal<(typeof ROWS)[number]["flat"], DeprecatedFlatMethod>>()
assertType<Equal<(typeof ROWS)[number]["namespace"], Namespace>>()

// Each namespace method has its flat method's parameters and return type.
type Same<
  N extends Namespace,
  M extends keyof SwarmIdClient[N],
  F extends DeprecatedFlatMethod,
> = Equal<SwarmIdClient[N][M], SwarmIdClient[F]>
assertType<Same<"data", "upload", "uploadData">>()
assertType<Same<"data", "download", "downloadData">>()
assertType<Same<"data", "downloadReadable", "downloadDataStream">>()
assertType<Same<"file", "upload", "uploadFile">>()
assertType<Same<"file", "download", "downloadFile">>()
assertType<Same<"file", "downloadReadable", "downloadFileStream">>()
assertType<Same<"collection", "upload", "uploadFiles">>()
assertType<Same<"collection", "list", "listFiles">>()
assertType<Same<"chunk", "upload", "uploadChunk">>()
assertType<Same<"chunk", "download", "downloadChunk">>()
assertType<Same<"soc", "makeReader", "makeSOCReader">>()
assertType<Same<"soc", "makeWriter", "makeSOCWriter">>()
assertType<Same<"messaging", "gsocMine", "gsocMine">>()
assertType<Same<"messaging", "gsocSend", "gsocSend">>()
assertType<Same<"feed", "makeEpochReader", "makeEpochFeedReader">>()
assertType<Same<"feed", "makeEpochWriter", "makeEpochFeedWriter">>()
assertType<Same<"feed", "makeSequentialReader", "makeSequentialFeedReader">>()
assertType<Same<"feed", "makeSequentialWriter", "makeSequentialFeedWriter">>()
assertType<Same<"feed", "createManifest", "createFeedManifest">>()
assertType<Same<"grantee", "upload", "actUploadData">>()
assertType<Same<"grantee", "download", "actDownloadData">>()
assertType<Same<"grantee", "downloadReadable", "actDownloadDataStream">>()
assertType<Same<"grantee", "add", "actAddGrantees">>()
assertType<Same<"grantee", "revoke", "actRevokeGrantees">>()
assertType<Same<"grantee", "get", "actGetGrantees">>()
assertType<Same<"stamp", "get", "getPostageBatch">>()
assertType<Same<"drive", "list", "getDrives">>()
assertType<Same<"drive", "getCapacity", "getDriveCapacity">>()
assertType<Same<"drive", "fitProbability", "fitProbability">>()
assertType<Same<"connectivity", "isConnected", "isBeeConnected">>()
assertType<Same<"status", "getNodeInfo", "getNodeInfo">>()

const NAMESPACES: readonly Namespace[] = [
  "data",
  "file",
  "collection",
  "chunk",
  "soc",
  "messaging",
  "feed",
  "grantee",
  "stamp",
  "drive",
  "connectivity",
  "status",
]

type AnyMethod = (...args: unknown[]) => unknown

function methodOf(target: object, name: string): AnyMethod {
  const method: unknown = Reflect.get(target, name)
  if (typeof method !== "function") {
    throw new Error(`${name} is not a method`)
  }
  return method as AnyMethod
}

describe("SwarmIdClient namespaces", () => {
  let client: SwarmIdClient

  beforeEach(() => {
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn(),
    })
    client = new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com",
      metadata: { name: "Test App", description: "A test application" },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("covers each flat method once", () => {
    const flats = ROWS.map(({ flat }) => flat)
    expect(new Set(flats).size).toBe(flats.length)
  })

  it.each(NAMESPACES)("keeps one %s namespace object", (namespace) => {
    expect(client[namespace]).toBeDefined()
    expect(client[namespace]).toBe(client[namespace])
  })

  it.each(ROWS)(
    "$namespace.$method passes every argument to $flat",
    async ({ namespace, method, flat, async, takesArguments }) => {
      // Read before the spy replaces it: optional parameters count too
      const arity = methodOf(client, flat).length
      const args = Array.from({ length: arity }, (_, index) =>
        Symbol(`${flat} argument ${index}`),
      )
      const result = Symbol(`${flat} result`)
      const spy = vi.spyOn(client as unknown as Record<string, AnyMethod>, flat)
      if (async) spy.mockResolvedValue(result)
      else spy.mockReturnValue(result)

      const target = client[namespace]
      const returned = methodOf(target, method).apply(target, args)

      expect(arity > 0).toBe(takesArguments)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]).toEqual(args)
      if (async) {
        expect(returned).toBeInstanceOf(Promise)
        expect(await returned).toBe(result)
      } else {
        expect(returned).toBe(result)
      }
    },
  )
})
