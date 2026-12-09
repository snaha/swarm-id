// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { Mock, MockInstance } from "vitest"
import { ZodError } from "zod"
import { SwarmIdClient } from "./swarm-id-client"
import { SwarmIdError } from "./errors"
import {
  IframeToParentMessageSchema,
  type ConnectionInfo,
  type IframeToParentMessage,
  type RequestOptions,
  type UploadOptions,
} from "./types"
import { generatedAvatar } from "./utils/avatar"
import { TimeoutError } from "./utils/promise"
import {
  HOUR,
  MINUTE,
  SECOND,
  QUEUED_SILENCE_TIMEOUT_MS,
  REQUEST_QUEUED_INTERVAL_MS,
} from "./utils/constants"

/**
 * A view of the client that admits to the private members these tests drive.
 * `vi.spyOn(client, "ensureReady")` does not compile — the method is private —
 * and a spy on `client as never` is itself typed `never`, so nothing can be
 * chained on it. Naming the shape once keeps the casts honest and the spies
 * chainable.
 */
type ClientInternals = {
  ensureReady: () => void
  sendRequest: (message: unknown) => Promise<unknown>
  handleIframeMessage: (message: IframeToParentMessage) => void
  ready: boolean
  iframe: unknown
  storageShared?: boolean
  lastConnectionInfo?: unknown
  /** The in-flight requests `sendRequest` is holding open. */
  pendingRequests: Map<string, unknown>
}

const internals = (c: SwarmIdClient): ClientInternals =>
  c as unknown as ClientInternals

/** What `work` rejected with; fails the test if it resolved instead. */
function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("expected a rejection, but it resolved")
    },
    (error: unknown) => error,
  )
}

/** What `work` threw; fails the test if it returned instead. */
function thrownBy(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error("expected a throw, but it returned")
}

/** The listener the constructor registered on `window`. */
function registeredMessageListener(): (event: unknown) => void {
  const registration = vi
    .mocked(window.addEventListener)
    .mock.calls.find(([type]) => type === "message")
  if (!registration) {
    throw new Error("no message listener was registered")
  }
  return registration[1] as unknown as (event: unknown) => void
}

const IFRAME_ORIGIN = "https://swarm-id.example.com"
const APP_METADATA = { name: "Test App", description: "A test application" }

/**
 * Browser stand-ins that keep the two seams these tests drive: the `message`
 * listener the constructor registers — so a message can be delivered the way
 * the browser delivers it, THROUGH the origin/source/schema gate rather than
 * around it — and the iframe element `initialize()` creates, so its `onload`
 * can be fired on cue.
 */
function stubBrowserGlobals() {
  const messageListeners: Array<(event: MessageEvent) => void> = []
  const iframeContentWindow = { postMessage: vi.fn() }
  const iframeElement = {
    style: {} as Record<string, string>,
    onload: undefined as (() => void) | undefined,
    onerror: undefined as (() => void) | undefined,
    src: "",
    contentWindow: iframeContentWindow,
    parentNode: { removeChild: vi.fn() },
  }
  const removeEventListener = vi.fn()

  vi.stubGlobal("window", {
    addEventListener: vi.fn(
      (type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") messageListeners.push(listener)
      },
    ),
    removeEventListener,
    parent: { postMessage: vi.fn() },
    location: { origin: "https://localhost" },
    open: vi.fn(),
  })
  vi.stubGlobal("document", {
    createElement: vi.fn().mockReturnValue(iframeElement),
    body: { appendChild: vi.fn(), removeChild: vi.fn() },
  })

  return {
    iframeElement,
    iframeContentWindow,
    removeEventListener,
    /** The handler the client registered — what `destroy()` must hand back. */
    get messageListener() {
      return messageListeners[0]
    },
    /** What the iframe was last told, as `sendMessage` posted it. */
    lastPostedMessage() {
      const calls = iframeContentWindow.postMessage.mock.calls
      return calls[calls.length - 1]?.[0]
    },
    /**
     * Deliver an event the way the browser would. The defaults are the trusted
     * case; pass `origin` or `source` to make it arrive from somewhere else.
     */
    dispatch(event: { origin?: string; source?: unknown; data: unknown }) {
      const messageEvent = {
        origin: event.origin ?? IFRAME_ORIGIN,
        source: "source" in event ? event.source : iframeContentWindow,
        data: event.data,
      } as unknown as MessageEvent
      // Iterate a copy: an upload's progress listener removes itself as the
      // request settles, and that must not shift the iteration underneath us.
      ;[...messageListeners].forEach((listener) => listener(messageEvent))
    },
  }
}

describe("SwarmIdClient connect()", () => {
  let client: SwarmIdClient

  beforeEach(() => {
    vi.restoreAllMocks()

    // Mock window object and its properties. `open` returns a stand-in window
    // explicitly: the callers read its result to tell an opened popup from a
    // blocked one, so a mock returning `undefined` would mean "blocked" and
    // every happy path would take the failure branch.
    const mockWindow = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn().mockReturnValue({ closed: false }),
    }

    vi.stubGlobal("window", mockWindow)
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue({
        style: {},
        onload: null,
        onerror: null,
        src: "",
        contentWindow: { postMessage: vi.fn() },
      }),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    })

    client = new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com",
      metadata: {
        name: "Test App",
        description: "A test application",
      },
    })
  })

  /** What the proxy reported about its own storage on `proxyReady`. */
  function setStorageShared(shared: boolean | undefined) {
    internals(client).storageShared = shared
  }

  // The transport is a property of the iframe's STORAGE, not of the browser
  // (#613). A partitioned iframe can only be reached by the popup it opened
  // itself, and no user agent tells you which mode you are in.
  describe("shared storage", () => {
    // The connect screen renders a row per requested drive, so the request
    // has to reach it on this path too — the proxy is not opening this one.
    it("puts the permissions request on the popup URL (#862)", async () => {
      client.destroy()
      client = new SwarmIdClient({
        iframeOrigin: "https://swarm-id.example.com",
        metadata: { name: "Test App" },
        permissions: { drives: "all" },
      })
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(true)

      await client.connect()

      expect(window.open).toHaveBeenCalledWith(
        expect.stringContaining(
          `permissions=${encodeURIComponent(JSON.stringify({ drives: "all" }))}`,
        ),
        "_blank",
      )
    })

    /** Past the popup watch's Safari start delay and one poll. */
    const POPUP_WATCH_MS = 3000

    // #711: the permissions popup opens the way connect's does, and the call
    // resolves with the drives the app holds once it closes — granted or not.
    it("opens the permissions page for the session's account and resolves with its drives", async () => {
      vi.useFakeTimers()
      try {
        vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
        setStorageShared(true)
        internals(client).lastConnectionInfo = {
          identity: { id: "aa".repeat(20) },
        }
        const drives = [{ batchID: "ab".repeat(32) }]
        const getDrives = vi
          .spyOn(client, "getDrives")
          .mockResolvedValue(drives as never)
        const popup = { closed: false }
        vi.mocked(window.open).mockReturnValueOnce(popup as Window)

        const request = client.requestDrives([{ kind: "scratch" }])
        await vi.advanceTimersByTimeAsync(POPUP_WATCH_MS)
        expect(getDrives).not.toHaveBeenCalled()
        popup.closed = true
        await vi.advanceTimersByTimeAsync(POPUP_WATCH_MS)

        await expect(request).resolves.toBe(drives)
        const url = vi.mocked(window.open).mock.calls[0][0] as string
        expect(url).toContain("/permissions#")
        const params = new URLSearchParams(url.split("#")[1])
        expect(params.get("account")).toBe("aa".repeat(20))
        // Shared storage: the storage event carries the grant back.
        expect(params.get("handover")).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })

    // Partitioned or unproven storage: the iframe opens the popup, so the
    // partitioned session can be handed the grant, and answers once it closes.
    it("asks the proxy to open the permissions popup when the store is not shared", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(false)
      internals(client).lastConnectionInfo = {
        identity: { id: "aa".repeat(20) },
      }
      const sendRequestSpy = vi
        .spyOn(internals(client), "sendRequest")
        .mockResolvedValue({
          type: "requestPermissionsResponse",
          opened: true,
        })
      const drives = [{ batchID: "ab".repeat(32) }]
      vi.spyOn(client, "getDrives").mockResolvedValue(drives as never)

      await expect(client.requestDrives([{ kind: "scratch" }])).resolves.toBe(
        drives,
      )

      expect(sendRequestSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "requestPermissions",
          permissions: { drives: [{ kind: "scratch" }] },
        }),
      )
      expect(window.open).not.toHaveBeenCalled()
    })

    // Safari's case: the iframe's own popup was blocked, so the page opens it
    // and nothing can hand the iframe the grant but the account bus.
    it("opens the fallback popup from the parent when the proxy's was blocked, marked for the bus", async () => {
      vi.useFakeTimers()
      try {
        vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
        setStorageShared(false)
        internals(client).lastConnectionInfo = {
          identity: { id: "aa".repeat(20) },
        }
        vi.spyOn(internals(client), "sendRequest").mockResolvedValue({
          type: "requestPermissionsResponse",
          opened: false,
        })
        vi.spyOn(client, "getDrives").mockResolvedValue([])
        vi.mocked(window.open).mockReturnValueOnce({ closed: true } as Window)

        const request = client.requestDrives([{ kind: "scratch" }])
        await vi.advanceTimersByTimeAsync(POPUP_WATCH_MS)
        await request

        const url = vi.mocked(window.open).mock.calls[0][0] as string
        expect(url).toContain("/permissions#")
        expect(new URLSearchParams(url.split("#")[1]).get("handover")).toBe(
          "bus",
        )
      } finally {
        vi.useRealTimers()
      }
    })

    // #885: a switch already on is not asked for again; a drive always is.
    it("skips the popup when every switch asked for is already on", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(true)
      internals(client).lastConnectionInfo = {
        identity: { id: "aa".repeat(20) },
        permissions: { dataSharing: true, writeAccess: false },
      }
      const held = { dataSharing: true, writeAccess: false }
      vi.spyOn(client, "getPermissions").mockResolvedValue(held)

      await expect(
        client.requestPermissions({ dataSharing: true }),
      ).resolves.toBe(held)
      expect(window.open).not.toHaveBeenCalled()
    })

    it("opens the popup for a switch that is off", async () => {
      vi.useFakeTimers()
      try {
        vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
        setStorageShared(true)
        internals(client).lastConnectionInfo = {
          identity: { id: "aa".repeat(20) },
          permissions: { dataSharing: true, writeAccess: false },
        }
        const held = { dataSharing: true, writeAccess: true }
        vi.spyOn(client, "getPermissions").mockResolvedValue(held)
        vi.mocked(window.open).mockReturnValueOnce({ closed: true } as Window)

        const request = client.requestPermissions({ writeAccess: true })
        await vi.advanceTimersByTimeAsync(POPUP_WATCH_MS)
        await expect(request).resolves.toBe(held)

        const url = vi.mocked(window.open).mock.calls[0][0] as string
        const params = new URLSearchParams(url.split("#")[1])
        expect(JSON.parse(params.get("permissions")!)).toEqual({
          writeAccess: true,
        })
      } finally {
        vi.useRealTimers()
      }
    })

    it("refuses a permissions request without a session", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(true)

      await expect(
        client.requestDrives([{ kind: "scratch" }]),
      ).rejects.toMatchObject({ code: "not-authenticated" })
      expect(window.open).not.toHaveBeenCalled()
    })

    it("opens the popup from the parent, keeping the user gesture", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(true)
      const sendRequestSpy = vi.spyOn(internals(client), "sendRequest")

      await client.connect()

      expect(window.open).toHaveBeenCalledWith(
        expect.stringContaining("https://swarm-id.example.com/connect#origin="),
        "_blank",
      )
      // Even on WebKit: the user agent does not decide this.
      expect(sendRequestSpy).not.toHaveBeenCalled()
    })

    // Nothing opened, so there is no connect in progress to report. This
    // branch used to discard `window.open`'s result and resolve regardless.
    it("throws when that popup is blocked", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(true)
      vi.mocked(window.open).mockReturnValue(null)

      const error = await rejectionOf(client.connect())
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({
        code: "popup-blocked",
        message: "Failed to open authentication popup",
      })
    })
  })

  describe("partitioned or unproven storage", () => {
    it.each([false, undefined])(
      "delegates to the proxy when storageShared is %s",
      async (storageShared) => {
        vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
        setStorageShared(storageShared)
        const sendRequestSpy = vi
          .spyOn(internals(client), "sendRequest")
          .mockResolvedValue({
            type: "connectResponse",
            requestId: "test",
            success: true,
          })

        await client.connect()

        expect(sendRequestSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "connect" }),
        )
        // The proxy opened it; opening a second one from here would be two
        // popups for one click.
        expect(window.open).not.toHaveBeenCalled()
      },
    )

    // A delegated popup can be blocked — the click was in the parent, and no
    // activation crosses the postMessage. Falling back to the parent is what
    // this branch had before the storage mode decided it, so it can never be
    // worse than not asking at all.
    it("falls back to opening from the parent when the proxy's popup is blocked", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(false)
      vi.spyOn(internals(client), "sendRequest").mockResolvedValue({
        type: "connectResponse",
        requestId: "test",
        success: false,
      })

      await client.connect()

      expect(window.open).toHaveBeenCalledWith(
        expect.stringContaining("https://swarm-id.example.com/connect#origin="),
        "_blank",
      )
    })

    // Firefox blocks the delegated popup every time (#751). The fallback then
    // carries the proxy's challenge, so the popup can hand the session to the
    // iframe among this page's frames instead of writing to a store the
    // partitioned iframe never reads.
    it("puts the proxy's challenge on the fallback popup", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(false)
      vi.spyOn(internals(client), "sendRequest").mockResolvedValue({
        type: "connectResponse",
        requestId: "test",
        success: false,
        challenge: "attempt-7",
      })

      await client.connect()

      expect(window.open).toHaveBeenCalledWith(
        expect.stringContaining("challenge=attempt-7"),
        "_blank",
      )
    })

    it("throws when the fallback popup is blocked too", async () => {
      vi.spyOn(internals(client), "ensureReady").mockImplementation(() => {})
      setStorageShared(false)
      vi.spyOn(internals(client), "sendRequest").mockResolvedValue({
        type: "connectResponse",
        requestId: "test",
        success: false,
      })
      vi.mocked(window.open).mockReturnValue(null)

      const error = await rejectionOf(client.connect())
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({
        code: "popup-blocked",
        message: "Failed to open authentication popup",
      })
    })
  })

  it("should throw error if client is not initialized", async () => {
    const error = await rejectionOf(client.connect())
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "SwarmIdClient not initialized. Call initialize() first.",
    })
  })
})

describe("SwarmIdClient connectionInfo", () => {
  let client: SwarmIdClient
  let env: ReturnType<typeof stubBrowserGlobals>
  let onConnectionChange: Mock<(info: ConnectionInfo) => void>
  let onDrivesChange: Mock<() => void>

  // Delivered through the listener, not into `handleIframeMessage`: a snapshot
  // shaped like something the proxy cannot actually put on the wire would
  // otherwise pass here and fail only in a browser. Hex is bare — `0x`-prefixed
  // addresses and 68-char public keys are what `IframeToParentMessageSchema`
  // rejects (#427).
  const deliver = (message: unknown) => env.dispatch({ data: message })

  beforeEach(() => {
    vi.restoreAllMocks()
    env = stubBrowserGlobals()

    onConnectionChange = vi.fn()
    onDrivesChange = vi.fn()
    client = new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: APP_METADATA,
      onConnectionChange,
      onDrivesChange,
    })
    internals(client).iframe = env.iframeElement
  })

  // The drives' own event (#933): a dApp that cares about its drives alone
  // need not sift them out of every connection change.
  it("invokes onDrivesChange after onConnectionChange when the info carries the flag, else not", () => {
    const order: string[] = []
    onConnectionChange.mockImplementation(() => order.push("connection"))
    onDrivesChange.mockImplementation(() => order.push("drives"))
    deliver({ type: "connectionInfoChanged", canUpload: false })
    expect(onDrivesChange).not.toHaveBeenCalled()
    deliver({
      type: "connectionInfoChanged",
      canUpload: false,
      drivesChanged: true,
    })
    expect(order).toEqual(["connection", "connection", "drives"])
  })

  it("invokes onConnectionChange with the pushed snapshot and caches it", () => {
    const snapshot = {
      type: "connectionInfoChanged" as const,
      canUpload: true,
      storagePartitioned: undefined,
      uploadMode: "user-stamp" as const,
      identity: {
        id: "11".repeat(20),
        name: "alice",
        address: "11".repeat(20),
        publicKey: "02" + "ab".repeat(32),
        postageSignerAddress: "44".repeat(20),
        avatar: generatedAvatar("11".repeat(20)),
      },
      appKey: {
        address: "22".repeat(20),
        publicKey: "03" + "cd".repeat(32),
      },
    }

    deliver(snapshot)

    expect(onConnectionChange).toHaveBeenCalledTimes(1)
    expect(onConnectionChange).toHaveBeenCalledWith({
      canUpload: snapshot.canUpload,
      storagePartitioned: snapshot.storagePartitioned,
      uploadMode: snapshot.uploadMode,
      identity: snapshot.identity,
      appKey: snapshot.appKey,
    })

    // `connectionInfo` getter calls ensureReady — mark client as ready for the read
    internals(client).ready = true
    expect(client.connectionInfo).toEqual({
      canUpload: snapshot.canUpload,
      storagePartitioned: snapshot.storagePartitioned,
      uploadMode: snapshot.uploadMode,
      identity: snapshot.identity,
      appKey: snapshot.appKey,
    })
  })

  it("replaces the cached snapshot on subsequent pushes", () => {
    const first = {
      type: "connectionInfoChanged" as const,
      canUpload: false,
      uploadMode: "unavailable" as const,
      identity: undefined,
      appKey: undefined,
    }
    const second = {
      type: "connectionInfoChanged" as const,
      canUpload: true,
      uploadMode: "subsidised" as const,
      identity: {
        id: "33".repeat(20),
        name: "bob",
        address: "33".repeat(20),
        avatar: generatedAvatar("33".repeat(20)),
      },
      appKey: undefined,
    }

    deliver(first)
    deliver(second)
    internals(client).ready = true

    expect(onConnectionChange).toHaveBeenCalledTimes(2)
    expect(client.connectionInfo.identity?.name).toBe("bob")
    expect(client.connectionInfo.canUpload).toBe(true)
  })

  // `uploadUnavailableReason` is `.catch(undefined)` on purpose: the client
  // DROPS a `connectionInfoChanged` it cannot parse, and dropping the first one
  // after `proxyReady` leaves `initialize()` to time out. An older proxy (#616–#642)
  // can emit an enum value this lib does not know, and
  // deploy-cache skew alone is enough to pair it with a current client — so one
  // unrecognised member must degrade the field, not stop the dApp starting.
  it("keeps a snapshot whose uploadUnavailableReason this lib no longer knows", () => {
    deliver({
      type: "connectionInfoChanged",
      canUpload: false,
      uploadMode: "unavailable",
      uploadUnavailableReason: "download-only",
    })

    expect(onConnectionChange).toHaveBeenCalledTimes(1)
    expect(onConnectionChange).toHaveBeenCalledWith(
      expect.objectContaining({
        canUpload: false,
        uploadMode: "unavailable",
        uploadUnavailableReason: undefined,
      }),
    )
  })

  it("keeps a reason it does know", () => {
    deliver({
      type: "connectionInfoChanged",
      canUpload: false,
      uploadMode: "unavailable",
      uploadUnavailableReason: "stamper-failed",
    })

    expect(onConnectionChange).toHaveBeenCalledWith(
      expect.objectContaining({ uploadUnavailableReason: "stamper-failed" }),
    )
  })

  it("throws from connectionInfo getter before initialize()", () => {
    const error = thrownBy(() => client.connectionInfo)
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "SwarmIdClient not initialized. Call initialize() first.",
    })
  })

  // `ready` flips on `proxyReady`, which the proxy sends before its first
  // snapshot, so a read before `initialize()` resolves can land in between.
  it("throws from connectionInfo getter between proxyReady and the first snapshot", () => {
    internals(client).ready = true

    const error = thrownBy(() => client.connectionInfo)
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "SwarmIdClient connectionInfo not yet available.",
    })
  })
})

describe("SwarmIdClient request seam", () => {
  let client: SwarmIdClient
  let postMessage: ReturnType<typeof vi.fn>

  // Deliver an iframe→parent message as if it passed the origin/source checks
  const deliver = (message: unknown) =>
    internals(client).handleIframeMessage(message as IframeToParentMessage)

  const lastPostedMessage = () =>
    postMessage.mock.calls[postMessage.mock.calls.length - 1][0]

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn(),
    })
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue({
        style: {},
        onload: null,
        onerror: null,
        src: "",
        contentWindow: { postMessage: vi.fn() },
      }),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    })

    client = new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com",
      metadata: { name: "Test App", description: "A test application" },
    })
    postMessage = vi.fn()
    internals(client).ready = true
    internals(client).iframe = {
      style: {},
      contentWindow: { postMessage },
    }
  })

  // #761: a failure used to arrive as `new Error(message.error)`, the status
  // and Bee's message flattened into the string or dropped.
  it("rejects with a SwarmIdError carrying the wire's code, status and Bee message", async () => {
    const promise = client.downloadData("a".repeat(64))
    const { requestId } = lastPostedMessage()
    deliver({
      type: "error",
      requestId,
      error: "Request failed with status code 404",
      code: "bee-rejected",
      status: 404,
      beeMessage: "chunk not found",
      url: "http://bee.example/chunks/aa",
    })
    const error = await promise.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      name: "SwarmIdError",
      message: "Request failed with status code 404",
      code: "bee-rejected",
      status: 404,
      beeMessage: "chunk not found",
      url: "http://bee.example/chunks/aa",
    })
  })

  describe("requestOptions.signal", () => {
    const REFERENCE = "a".repeat(64)
    const TIMEOUT_MS = 5000
    const SHORT_TIMEOUT_MS = 1

    it("keeps the signal off the wire and the other options on it", async () => {
      const controller = new AbortController()
      const promise = client.downloadData(REFERENCE, undefined, {
        signal: controller.signal,
        timeout: TIMEOUT_MS,
      })

      expect(lastPostedMessage().requestOptions).toEqual({
        timeout: TIMEOUT_MS,
      })
      expect(() => structuredClone(lastPostedMessage())).not.toThrow()

      controller.abort()
      await rejectionOf(promise)
    })

    it("rejects with aborted at once and names the request to the proxy", async () => {
      const controller = new AbortController()
      const promise = client.downloadData(REFERENCE, undefined, {
        signal: controller.signal,
      })
      const { requestId } = lastPostedMessage()
      const reason = new Error("left the folder")

      controller.abort(reason)

      const error = await rejectionOf(promise)
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({ code: "aborted", cause: reason })
      expect(lastPostedMessage()).toEqual({ type: "abortRequest", requestId })
      expect(internals(client).pendingRequests.size).toBe(0)
    })

    it("posts nothing for a signal that has already aborted", async () => {
      const error = await rejectionOf(
        client.downloadData(REFERENCE, undefined, {
          signal: AbortSignal.abort(),
        }),
      )

      expect(error).toMatchObject({ code: "aborted" })
      expect(postMessage).not.toHaveBeenCalled()
    })

    it("stays aborted when the answer arrives afterwards", async () => {
      const controller = new AbortController()
      const promise = client.downloadData(REFERENCE, undefined, {
        signal: controller.signal,
      })
      const { requestId } = lastPostedMessage()

      controller.abort()
      deliver({
        type: "downloadDataResponse",
        requestId,
        data: new Uint8Array(1),
      })

      expect(await rejectionOf(promise)).toMatchObject({ code: "aborted" })
    })

    it("says nothing to the proxy once the request was answered", async () => {
      const controller = new AbortController()
      const promise = client.downloadData(REFERENCE, undefined, {
        signal: controller.signal,
      })
      deliver({
        type: "downloadDataResponse",
        requestId: lastPostedMessage().requestId,
        data: new Uint8Array(1),
      })
      await promise

      controller.abort()

      expect(postMessage).toHaveBeenCalledTimes(1)
    })

    it("says nothing more to the proxy once the request timed out", async () => {
      const controller = new AbortController()
      const error = await rejectionOf(
        client.downloadData(REFERENCE, undefined, {
          signal: controller.signal,
          timeout: SHORT_TIMEOUT_MS,
        }),
      )
      expect(error).toMatchObject({ code: "timeout" })
      const postedBeforeAbort = postMessage.mock.calls.length

      controller.abort()

      expect(postMessage).toHaveBeenCalledTimes(postedBeforeAbort)
    })

    it.each([
      {
        name: "getDrives",
        call: (options: RequestOptions) => client.getDrives(options),
        answer: { type: "getDrivesResponse", drives: [] },
      },
      {
        name: "getPostageBatch",
        call: (options: RequestOptions) => client.getPostageBatch(options),
        answer: { type: "getPostageBatchResponse" },
      },
    ])("$name takes request options", async ({ call, answer }) => {
      const controller = new AbortController()
      const headers = { "x-test": "1" }
      const promise = call({ headers, signal: controller.signal })

      const posted = lastPostedMessage()
      expect(posted.requestOptions).toEqual({ headers })

      deliver({ ...answer, requestId: posted.requestId })
      await promise
    })
  })

  // #662: the client meets whatever the trusted domain runs. A newer proxy's
  // code or reason lands as internal / no reason, message intact — never as a
  // dropped message and a request that settles 30 s later as timeout.
  it.each([
    { skew: "no code", wire: {}, code: "internal", reason: undefined },
    {
      skew: "an unknown code",
      wire: { code: "quota-exceeded" },
      code: "internal",
      reason: undefined,
    },
    {
      skew: "an unknown reason",
      wire: { code: "upload-unavailable", reason: "stamp-frozen" },
      code: "upload-unavailable",
      reason: undefined,
    },
  ])(
    "degrades a wire error with $skew instead of dropping it",
    async ({ wire, code, reason }) => {
      const promise = client.downloadData("a".repeat(64))
      const { requestId } = lastPostedMessage()
      // Through the receive schema, as the message listener parses it.
      deliver(
        IframeToParentMessageSchema.parse({
          type: "error",
          requestId,
          error: "newer proxy",
          ...wire,
        }),
      )
      const error = await promise.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({ message: "newer proxy", code })
      expect((error as SwarmIdError).reason).toBe(reason)
    },
  )

  it("carries the upload-unavailable reason through", async () => {
    const promise = client.uploadData(new Uint8Array([1]))
    const { requestId } = lastPostedMessage()
    deliver({
      type: "error",
      requestId,
      error: "drive expired",
      code: "upload-unavailable",
      reason: "stamp-expired",
    })
    await expect(promise).rejects.toMatchObject({
      code: "upload-unavailable",
      reason: "stamp-expired",
    })
  })

  describe("requestQueued / requestStarted", () => {
    const TIMEOUT_MS = 1000
    const BEATS = 5
    /** A streaming upload of several GiB holds its drive for about this long */
    const LONG_UPLOAD_MS = 2 * HOUR
    const REPLY_REFERENCE = "ab".repeat(32)
    /** How often a browser may run a hidden page's repeating timers */
    const THROTTLED_BEAT_MS = MINUTE
    /** A throttled beat that also lands late, inside the allowance's slack */
    const LATE_THROTTLED_BEAT_MS = 70 * SECOND
    const QUEUED_ALLOWANCE_MS = 90 * SECOND

    afterEach(() => {
      vi.useRealTimers()
    })

    const queuedWrite = (timeout = TIMEOUT_MS) => {
      const promise = client.uploadChunk(new Uint8Array(1), undefined, {
        timeout,
      })
      const settled = vi.fn()
      promise.then(settled, settled)
      return { promise, settled, requestId: lastPostedMessage().requestId }
    }

    it("keeps a request alive for as long as the proxy says it is queued", async () => {
      vi.useFakeTimers()
      const { promise, settled, requestId } = queuedWrite()

      deliver({ type: "requestQueued", requestId })
      for (let i = 0; i < BEATS; i++) {
        await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
        deliver({ type: "requestQueued", requestId })
      }
      expect(settled).not.toHaveBeenCalled()

      deliver({
        type: "uploadChunkResponse",
        requestId,
        reference: REPLY_REFERENCE,
      })
      await expect(promise).resolves.toMatchObject({
        reference: REPLY_REFERENCE,
      })
    })

    it("keeps a short-timeout request alive between the proxy's beats", async () => {
      vi.useFakeTimers()
      const shortTimeout = REQUEST_QUEUED_INTERVAL_MS / 5
      const { settled, requestId } = queuedWrite(shortTimeout)

      deliver({ type: "requestQueued", requestId })
      for (let i = 0; i < BEATS; i++) {
        await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
        deliver({ type: "requestQueued", requestId })
      }

      expect(settled).not.toHaveBeenCalled()
    })

    it("gives the request its whole timeout from the moment it starts", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })
      await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
      deliver({ type: "requestStarted", requestId })

      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1)
      expect(settled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })

    it("counts the time a write was active before each wait against its timeout", async () => {
      vi.useFakeTimers()
      const FIRST_ACTIVE_MS = 600
      const SECOND_ACTIVE_MS = 300
      const remaining = TIMEOUT_MS - FIRST_ACTIVE_MS - SECOND_ACTIVE_MS
      const { settled, requestId } = queuedWrite()

      await vi.advanceTimersByTimeAsync(FIRST_ACTIVE_MS)
      deliver({ type: "requestQueued", requestId })
      await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
      deliver({ type: "requestStarted", requestId })
      await vi.advanceTimersByTimeAsync(SECOND_ACTIVE_MS)
      deliver({ type: "requestQueued", requestId })
      await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
      deliver({ type: "requestStarted", requestId })

      await vi.advanceTimersByTimeAsync(remaining - 1)
      expect(settled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      const error = settled.mock.calls[0][0]
      expect(error).toMatchObject({ code: "timeout" })
      expect(error.message).toContain(`${TIMEOUT_MS}ms`)
      expect(error.message).toContain(
        `${remaining}ms after the write left its queue`,
      )
    })

    it("does not extend the timeout on a requestStarted that follows no requestQueued", async () => {
      vi.useFakeTimers()
      const ACTIVE_MS = 600
      const { settled, requestId } = queuedWrite()

      await vi.advanceTimersByTimeAsync(ACTIVE_MS)
      deliver({ type: "requestStarted", requestId })
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS - ACTIVE_MS)

      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })

    it("times out a queued request whose proxy stops beating", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      await vi.advanceTimersByTimeAsync(QUEUED_SILENCE_TIMEOUT_MS - 1)
      expect(settled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })

    it("keeps a request queued behind a long upload for as long as the proxy beats", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      const beats = LONG_UPLOAD_MS / REQUEST_QUEUED_INTERVAL_MS
      for (let i = 0; i < beats; i++) {
        await vi.advanceTimersByTimeAsync(REQUEST_QUEUED_INTERVAL_MS)
        deliver({ type: "requestQueued", requestId })
      }

      expect(settled).not.toHaveBeenCalled()
    })

    it("stops a queued request in the proxy when its beats end", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      await vi.advanceTimersByTimeAsync(QUEUED_SILENCE_TIMEOUT_MS)

      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
      expect(lastPostedMessage()).toEqual({ type: "abortRequest", requestId })
    })

    // A browser may run a hidden page's repeating timers only once a minute.
    it("keeps a queued request alive when its beats arrive a minute apart", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      for (let i = 0; i < BEATS; i++) {
        await vi.advanceTimersByTimeAsync(THROTTLED_BEAT_MS)
        deliver({ type: "requestQueued", requestId })
      }

      expect(settled).not.toHaveBeenCalled()
    })

    it("keeps a queued request alive when a throttled beat arrives late, 70 seconds after the last", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      for (let i = 0; i < BEATS; i++) {
        await vi.advanceTimersByTimeAsync(LATE_THROTTLED_BEAT_MS)
        deliver({ type: "requestQueued", requestId })
      }
      expect(settled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(QUEUED_ALLOWANCE_MS)
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })

    it("times out a queued request after 90 seconds of silence", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      await vi.advanceTimersByTimeAsync(QUEUED_ALLOWANCE_MS - 1)
      expect(settled).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })

    it("says how long a queued request waited and that its proxy went silent", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })

      await vi.advanceTimersByTimeAsync(QUEUED_SILENCE_TIMEOUT_MS)

      const error = settled.mock.calls[0][0]
      expect(error).toMatchObject({ code: "timeout" })
      expect(error.message).toContain(`${QUEUED_SILENCE_TIMEOUT_MS}ms`)
      expect(error.message).not.toContain(`${TIMEOUT_MS}ms`)
      expect(error.message).toMatch(/silent while the write was queued/)
    })

    it("says a timeout after a wait counts from when the write started, and when it was sent", async () => {
      vi.useFakeTimers()
      const { settled, requestId } = queuedWrite()
      deliver({ type: "requestQueued", requestId })
      for (let i = 0; i < LONG_UPLOAD_MS / THROTTLED_BEAT_MS; i++) {
        await vi.advanceTimersByTimeAsync(THROTTLED_BEAT_MS)
        deliver({ type: "requestQueued", requestId })
      }
      deliver({ type: "requestStarted", requestId })

      await vi.advanceTimersByTimeAsync(TIMEOUT_MS)

      const error = settled.mock.calls[0][0]
      expect(error).toMatchObject({ code: "timeout" })
      expect(error.message).toContain(
        `${TIMEOUT_MS}ms after the write left its queue`,
      )
      expect(error.message).toContain(
        `${LONG_UPLOAD_MS + TIMEOUT_MS}ms after it was sent`,
      )
    })

    it("still times out a request the proxy says nothing about", async () => {
      vi.useFakeTimers()
      const { settled } = queuedWrite()

      await vi.advanceTimersByTimeAsync(TIMEOUT_MS)

      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ code: "timeout" }),
      )
    })
  })

  // A write queued in the proxy would otherwise still run, and spend stamps,
  // after the dApp was told it failed.
  it("stops the proxy when a request times out", async () => {
    const error = await client
      .uploadChunk(new Uint8Array(1), undefined, { timeout: 1 })
      .catch((e: unknown) => e)
    const { requestId } = postMessage.mock.calls[0][0]

    expect(error).toMatchObject({ code: "timeout" })
    expect(lastPostedMessage()).toEqual({ type: "abortRequest", requestId })
  })

  it("times the round trip out with a SwarmIdError of code timeout", async () => {
    vi.useFakeTimers()
    try {
      const promise = client.downloadData("a".repeat(64), undefined, {
        timeout: 1000,
      })
      const settled = promise.catch((e: unknown) => e)
      await vi.advanceTimersByTimeAsync(1001)
      const error = await settled
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({ code: "timeout" })
      expect((error as Error).message).toMatch(/timeout after 1000ms/)
    } finally {
      vi.useRealTimers()
    }
  })

  it("actUploadData sends the stream and worker settings beside its options", () => {
    const transfer = {
      useWebSocket: true,
      useWorkers: false,
      workerCount: 2,
      concurrency: 16,
    }

    void client
      .actUploadData(new Uint8Array([1]), [], { pin: false, ...transfer })
      .catch(() => {})

    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "actUploadData", ...transfer })
    expect(sent.options).toEqual({ pin: false })
  })

  describe("single-chunk writes post only the options the wire knows", () => {
    // Wider options assign to `ChunkUploadOptions` through a variable, so a
    // function such as `onProgress` can reach the call and must not reach
    // `postMessage`, which cannot clone it.
    const widerOptions: UploadOptions = {
      pin: true,
      tag: 7,
      deferred: true,
      onProgress: () => {},
      useWebSocket: true,
      concurrency: 4,
    }

    it("uploadChunk", () => {
      void client.uploadChunk(new Uint8Array([1]), widerOptions).catch(() => {})

      const sent = lastPostedMessage()
      expect(sent.type).toBe("uploadChunk")
      expect(sent.options).toEqual({ pin: true, tag: 7, deferred: true })
      expect(() => structuredClone(sent)).not.toThrow()
    })

    it("gsocSend", () => {
      void client
        .gsocSend(
          "a".repeat(64),
          "b".repeat(64),
          new Uint8Array([1]),
          widerOptions,
        )
        .catch(() => {})

      const sent = lastPostedMessage()
      expect(sent.type).toBe("gsocSend")
      expect(sent.options).toEqual({ pin: true, tag: 7, deferred: true })
      expect(() => structuredClone(sent)).not.toThrow()
    })
  })

  it("downloadData sends plain non-ACT options (#420)", async () => {
    const reference = "a".repeat(64)
    const data = new Uint8Array([1, 2, 3])

    const promise = client.downloadData(reference, { timeoutMs: 5000 })

    // The outgoing message passed the client's schema validation and was posted
    expect(postMessage).toHaveBeenCalledTimes(1)
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({
      type: "downloadData",
      reference,
      options: { timeoutMs: 5000 },
    })

    deliver({ type: "downloadDataResponse", requestId: sent.requestId, data })
    await expect(promise).resolves.toEqual(data)
  })

  // `requestOptions.timeout` bounds the client's round-trip timer as well as the
  // Bee request inside the iframe, or a per-call value above the constructor
  // default would still reject at that default (#775).
  it("a per-call requestOptions.timeout bounds the whole round trip", async () => {
    const DEFAULT_CLIENT_TIMEOUT_MS = 30_000
    const PER_CALL_TIMEOUT_MS = 60_000
    vi.useFakeTimers()
    try {
      let settled: unknown
      client
        .downloadData("a".repeat(64), undefined, {
          timeout: PER_CALL_TIMEOUT_MS,
        })
        .catch((error: unknown) => {
          settled = error
        })
      await vi.advanceTimersByTimeAsync(DEFAULT_CLIENT_TIMEOUT_MS)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(
        PER_CALL_TIMEOUT_MS - DEFAULT_CLIENT_TIMEOUT_MS,
      )
      expect(String(settled)).toContain(
        `Request timeout after ${PER_CALL_TIMEOUT_MS}ms`,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  // The other direction: "replaces", not "extends" — a per-call value BELOW
  // the client default has to fire at its own value, not wait for 30 s.
  it("a per-call timeout below the client default fires at its own value", async () => {
    const PER_CALL_TIMEOUT_MS = 5_000
    vi.useFakeTimers()
    try {
      let settled: unknown
      client
        .downloadData("a".repeat(64), undefined, {
          timeout: PER_CALL_TIMEOUT_MS,
        })
        .catch((error: unknown) => {
          settled = error
        })
      await vi.advanceTimersByTimeAsync(PER_CALL_TIMEOUT_MS)
      expect(String(settled)).toContain(
        `Request timeout after ${PER_CALL_TIMEOUT_MS}ms`,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  // A value `setTimeout` cannot honour must not become an instant rejection.
  // Zero means "no timeout" to Bee, which is where this option went before it
  // also bound the round trip; taken literally it would do the opposite.
  it.each([
    ["zero", 0],
    ["a negative", -1],
  ])(
    "keeps the client default for %s per-call timeout",
    async (_label, timeout) => {
      const DEFAULT_CLIENT_TIMEOUT_MS = 30_000
      vi.useFakeTimers()
      try {
        let settled: unknown
        client
          .downloadData("a".repeat(64), undefined, { timeout })
          .catch((error: unknown) => {
            settled = error
          })
        await vi.advanceTimersByTimeAsync(1)
        expect(settled).toBeUndefined()
        await vi.advanceTimersByTimeAsync(DEFAULT_CLIENT_TIMEOUT_MS)
        expect(String(settled)).toContain(
          `Request timeout after ${DEFAULT_CLIENT_TIMEOUT_MS}ms`,
        )
      } finally {
        vi.useRealTimers()
      }
    },
  )

  // Past the 32-bit timer ceiling `setTimeout` wraps and fires almost at
  // once, so "as long as it takes" would become "immediately".
  it("clamps a per-call timeout past the timer ceiling to the ceiling", async () => {
    const MAX_TIMER_DELAY_MS = 2 ** 31 - 1
    vi.useFakeTimers()
    try {
      let settled: unknown
      client
        .downloadData("a".repeat(64), undefined, { timeout: 2 ** 31 })
        .catch((error: unknown) => {
          settled = error
        })
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1)
      expect(settled).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(String(settled)).toContain(
        `Request timeout after ${MAX_TIMER_DELAY_MS}ms`,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  // #750: the folder API takes what bee-js takes — a FileList, File[], or
  // `{ path, file }` pairs — and ships `{ path, data, contentType }` so the
  // proxy builds the manifest, each file's bytes pulled as the proxy gets to
  // it. A File's own path comes from webkitdirectory.
  it("uploadFiles normalizes File[] and { path, file } pairs into one message", async () => {
    const picked = new File(["<h1>hi</h1>"], "index.html", {
      type: "text/html",
    })
    Object.defineProperty(picked, "webkitRelativePath", {
      value: "site/index.html",
    })
    const named = {
      path: "assets/a.bin",
      file: new Blob([new Uint8Array([1, 2])]),
    }

    const promise = client.uploadFiles([picked, named], {
      indexDocument: "index.html",
      onProgress: () => {},
    })
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1))
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({
      type: "uploadFiles",
      options: { indexDocument: "index.html" },
      enableProgress: true,
    })
    expect(sent.options).not.toHaveProperty("onProgress")
    expect(sent.files).toEqual([
      {
        path: "index.html",
        data: { pulled: true, size: "<h1>hi</h1>".length },
        contentType: "text/html",
      },
      {
        path: "assets/a.bin",
        data: { pulled: true, size: 2 },
        contentType: undefined,
      },
    ])

    const reference = "b".repeat(128)
    deliver({
      type: "uploadFilesResponse",
      requestId: sent.requestId,
      reference,
    })
    await expect(promise).resolves.toEqual({ reference, tagUid: undefined })
  })

  it("listFiles returns the proxy's entries", async () => {
    const reference = "c".repeat(64)
    const entries = [
      {
        path: "index.html",
        reference: "d".repeat(64),
        contentType: "text/html",
      },
    ]
    const promise = client.listFiles(reference)
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "listFiles", reference })
    deliver({ type: "listFilesResponse", requestId: sent.requestId, entries })
    await expect(promise).resolves.toEqual(entries)
  })

  it("getDrives returns the proxy's list as it is", async () => {
    const drives = [
      {
        batchID: "ab".repeat(32),
        utilization: 1,
        usable: true,
        label: "",
        depth: 20,
        amount: "1000",
        bucketDepth: 16,
        blockNumber: 1,
        immutableFlag: false,
        exists: true,
        batchTTL: 3600,
        kind: "regular",
        primary: true,
      },
    ]
    const promise = client.getDrives()
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "getDrives" })

    deliver({ type: "getDrivesResponse", requestId: sent.requestId, drives })
    await expect(promise).resolves.toEqual(drives)
  })

  it("fitProbability asks about the named drive and returns the proxy's answer", async () => {
    const batchID = "ab".repeat(32)
    const promise = client.fitProbability(4096, { batchID, encrypt: false })
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({
      type: "fitProbability",
      bytes: 4096,
      batchID,
      encrypt: false,
    })

    deliver({
      type: "fitProbabilityResponse",
      requestId: sent.requestId,
      probability: 0.75,
    })
    await expect(promise).resolves.toBe(0.75)
  })

  // A size a dApp computes (`blob.size * 1.1`) is rarely whole
  it("fitProbability rounds a fractional size up", () => {
    void client.fitProbability(10.5)
    expect(lastPostedMessage()).toMatchObject({
      type: "fitProbability",
      bytes: 11,
    })
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "fitProbability rejects a size of %s with invalid-request",
    async (bytes) => {
      const error = await rejectionOf(client.fitProbability(bytes))
      expect(error).toMatchObject({ code: "invalid-request" })
    },
  )

  it("getDriveCapacity asks about the named drive and returns the proxy's figures", async () => {
    const batchID = "ab".repeat(32)
    const partition = {
      partition: 0,
      sizeBytes: 100,
      usedBytes: 10,
      leftBytes: 90,
    }
    const capacity = { ...partition, partitions: [partition] }
    const promise = client.getDriveCapacity({ batchID })
    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "getDriveCapacity", batchID })

    deliver({
      type: "getDriveCapacityResponse",
      requestId: sent.requestId,
      capacity,
    })
    await expect(promise).resolves.toEqual(capacity)
  })

  // The identity site and a dApp's client deploy separately: a kind this
  // client does not know must not fail the whole list.
  it("reads a drive kind it does not know as scratch", () => {
    const parsed = IframeToParentMessageSchema.parse({
      type: "getDrivesResponse",
      requestId: "r",
      drives: [
        {
          batchID: "ab".repeat(32),
          utilization: 0,
          usable: true,
          label: "",
          depth: 20,
          amount: "1",
          bucketDepth: 16,
          blockNumber: 1,
          immutableFlag: false,
          exists: true,
          kind: "archival",
          primary: false,
        },
      ],
    })
    expect(parsed).toMatchObject({ drives: [{ kind: "scratch" }] })
  })

  it("carries the drive a write names (#862)", async () => {
    const batchID = "cd".repeat(32)
    void client.uploadData(new Uint8Array([1]), { batchID }).catch(() => {})
    expect(lastPostedMessage()).toMatchObject({
      type: "uploadData",
      options: { batchID },
    })

    void client.actAddGrantees("ef".repeat(32), [], { batchID }).catch(() => {})
    expect(lastPostedMessage()).toMatchObject({
      type: "actAddGrantees",
      batchID,
    })

    // An epoch update's payload and its SOC go to the one drive named.
    const writer = client.makeEpochFeedWriter({ topic: "12".repeat(32) })
    const upload = writer.uploadPayload(new Uint8Array([1]), { batchID })
    const payloadUpload = lastPostedMessage()
    expect(payloadUpload).toMatchObject({
      type: "uploadData",
      options: { batchID },
    })
    deliver({
      type: "uploadDataResponse",
      requestId: payloadUpload.requestId,
      reference: "ab".repeat(32),
    })
    await vi.waitFor(() =>
      expect(lastPostedMessage()).toMatchObject({
        type: "epochFeedUploadReference",
        batchID,
      }),
    )
    void upload.catch(() => {})
  })

  // What a write cost reaches the dApp with its result (#932).
  it("returns the chunks a write sent", async () => {
    const upload = client.uploadData(new Uint8Array([1]))
    deliver({
      type: "uploadDataResponse",
      requestId: lastPostedMessage().requestId,
      reference: "ab".repeat(32),
      stampedChunks: 3,
    })
    await expect(upload).resolves.toMatchObject({ stampedChunks: 3 })
  })

  it("sums an epoch update's two writes, and leaves a part it was not told unknown", async () => {
    const writer = client.makeEpochFeedWriter({ topic: "12".repeat(32) })
    const update = async (feedChunks: number | undefined) => {
      const result = writer.uploadPayload(new Uint8Array([1]))
      deliver({
        type: "uploadDataResponse",
        requestId: lastPostedMessage().requestId,
        reference: "ab".repeat(32),
        stampedChunks: 2,
      })
      await vi.waitFor(() =>
        expect(lastPostedMessage().type).toBe("epochFeedUploadReference"),
      )
      deliver({
        type: "epochFeedUploadReferenceResponse",
        requestId: lastPostedMessage().requestId,
        socAddress: "cd".repeat(32),
        epoch: { start: "0", level: 32 },
        timestamp: "1",
        stampedChunks: feedChunks,
      })
      return result
    }
    expect(await update(1)).toMatchObject({ stampedChunks: 3 })
    expect((await update(undefined)).stampedChunks).toBeUndefined()
  })

  // The raw updates name a drive the same way, and go to it, SOC and all.
  const RAW_DRIVE = "cd".repeat(32)
  const RAW_DRIVE_OPTIONS = [
    ["batchID", { batchID: RAW_DRIVE }],
    ["uploadOptions.batchID", { uploadOptions: { batchID: RAW_DRIVE } }],
  ] as const

  it.each(RAW_DRIVE_OPTIONS)(
    "sends a raw epoch reference to the drive named by %s",
    async (_, options) => {
      const writer = client.makeEpochFeedWriter({ topic: "12".repeat(32) })
      void writer.uploadRawReference("ab".repeat(32), options).catch(() => {})
      expect(lastPostedMessage()).toMatchObject({
        type: "epochFeedUploadReference",
        batchID: RAW_DRIVE,
      })
    },
  )

  it.each(RAW_DRIVE_OPTIONS)(
    "sends a raw epoch payload and its SOC to the drive named by %s",
    async (_, options) => {
      const writer = client.makeEpochFeedWriter({ topic: "12".repeat(32) })
      const upload = writer.uploadRawPayload(new Uint8Array([1]), options)
      const payloadUpload = lastPostedMessage()
      expect(payloadUpload).toMatchObject({
        type: "uploadData",
        options: { batchID: RAW_DRIVE, encrypt: false },
      })
      deliver({
        type: "uploadDataResponse",
        requestId: payloadUpload.requestId,
        reference: "ab".repeat(32),
      })
      await vi.waitFor(() =>
        expect(lastPostedMessage()).toMatchObject({
          type: "epochFeedUploadReference",
          batchID: RAW_DRIVE,
        }),
      )
      void upload.catch(() => {})
    },
  )

  // The writer's reads are the reader's: a lookup bound the caller set must
  // reach the proxy from either.
  it.each(["reader", "writer"] as const)(
    "the sequential %s's reads carry the caller's lookup timeout",
    (kind) => {
      const topic = "12".repeat(32)
      const feed =
        kind === "reader"
          ? client.makeSequentialFeedReader({ topic })
          : client.makeSequentialFeedWriter({ topic })
      const options = { lookupTimeoutMs: 1234 }
      const key = "ef".repeat(32)

      void feed.downloadPayload(key, options).catch(() => {})
      expect(lastPostedMessage()).toMatchObject(options)
      void feed.downloadRawPayload(options).catch(() => {})
      expect(lastPostedMessage()).toMatchObject(options)
      void feed.downloadReference(key, options).catch(() => {})
      expect(lastPostedMessage()).toMatchObject(options)
    },
  )

  it("getPostageBatch rejects on a proxy error message", async () => {
    const promise = client.getPostageBatch()

    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "getPostageBatch" })

    deliver({
      type: "error",
      requestId: sent.requestId,
      error: "Bee node unreachable",
    })
    await expect(promise).rejects.toThrow("Bee node unreachable")
  })

  it("deriveAppSecret round-trips the label and returns the secret (#520)", async () => {
    const secret = new Uint8Array([9, 8, 7, 6])

    const promise = client.deriveAppSecret("topic-seed")

    const sent = lastPostedMessage()
    expect(sent).toMatchObject({ type: "deriveAppSecret", label: "topic-seed" })

    deliver({
      type: "deriveAppSecretResponse",
      requestId: sent.requestId,
      secret,
    })
    await expect(promise).resolves.toEqual(secret)
  })

  it("deriveAppSecret rejects when the proxy is not authenticated (#520)", async () => {
    const promise = client.deriveAppSecret("topic-seed")

    const sent = lastPostedMessage()
    deliver({
      type: "error",
      requestId: sent.requestId,
      error: "Not authenticated. Please login first.",
    })
    await expect(promise).rejects.toThrow("Not authenticated")
  })

  it("rejects a request still pending at destroy() with invalid-state", async () => {
    const promise = client.downloadData("a".repeat(64))

    client.destroy()

    const error = await rejectionOf(promise)
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "Client destroyed",
    })
  })

  it("rejects a request with invalid-state when the iframe is gone", async () => {
    internals(client).iframe = undefined

    const error = await rejectionOf(client.downloadData("a".repeat(64)))
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "Iframe not initialized",
    })
  })

  it("getAuthIframe() throws invalid-state when the iframe is gone", () => {
    internals(client).iframe = undefined

    const error = thrownBy(() => client.getAuthIframe())
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "Iframe not initialized",
    })
  })

  // `Reference` is a plain string to TypeScript; only the message schema
  // knows it has to be hex of a reference's length.
  it("rejects an argument the message schema refuses with invalid-request", async () => {
    const error = await rejectionOf(client.downloadData("not-a-reference"))
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({ code: "invalid-request" })
    expect((error as SwarmIdError).message).toMatch(/^Invalid message format: /)
    expect((error as SwarmIdError).cause).toBeInstanceOf(ZodError)
  })

  it("rejects disconnect() with internal when the proxy answers it failed", async () => {
    const promise = client.disconnect()
    const { requestId } = lastPostedMessage()
    deliver({ type: "disconnectResponse", requestId, success: false })

    const error = await rejectionOf(promise)
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "internal",
      message: "Failed to disconnect",
    })
  })
})

describe("SwarmIdClient window message filtering", () => {
  let client: SwarmIdClient
  let listener: (event: unknown) => void
  let contentWindow: { postMessage: Mock }
  let warn: MockInstance<typeof console.warn>
  /** Every "message" listener currently registered on the stubbed `window`. */
  let messageListeners: Set<(event: unknown) => void>

  /** Deliver an event to every registered listener, as a real `window` does. */
  function dispatch(event: unknown): void {
    for (const registered of [...messageListeners]) {
      registered(event)
    }
  }

  /** Well-formed: whatever drops it, it is not the receive schema. */
  const proxyReady = {
    type: "proxyReady",
    authenticated: false,
    parentOrigin: "https://localhost",
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    messageListeners = new Set()
    vi.stubGlobal("window", {
      addEventListener: vi.fn(
        (type: string, registered: (event: unknown) => void) => {
          if (type === "message") messageListeners.add(registered)
        },
      ),
      removeEventListener: vi.fn(
        (type: string, registered: (event: unknown) => void) => {
          if (type === "message") messageListeners.delete(registered)
        },
      ),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn(),
    })
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue({
        style: {},
        onload: null,
        onerror: null,
        src: "",
        contentWindow: { postMessage: vi.fn() },
      }),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    })

    client = new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com",
      metadata: { name: "Test App", description: "A test application" },
    })
    listener = registeredMessageListener()
    contentWindow = { postMessage: vi.fn() }
    internals(client).iframe = { style: {}, contentWindow }
  })

  // Every page carries message traffic of its own — devtools, HMR, wallet
  // extensions — and none of it was ever addressed to this client.
  it("drops a message from another window silently", () => {
    listener({
      origin: "http://localhost:5173",
      source: { postMessage: vi.fn() },
      data: { type: "webpackHotUpdate" },
    })

    expect(warn).not.toHaveBeenCalled()
  })

  // The origin check alone does not settle this: any window served from the
  // trusted domain clears it — a sibling iframe the page also embeds, an
  // opener. Only the source check ties a push like `connectionInfoChanged` or
  // `authSuccess` to OUR proxy rather than to a co-origin impostor, and it
  // drops the impostor as silently as any other window's traffic.
  it("drops a message from a co-origin window that is not our iframe", () => {
    listener({
      origin: "https://swarm-id.example.com",
      source: { postMessage: vi.fn() },
      data: proxyReady,
    })

    expect(internals(client).ready).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it("drops a message silently before the iframe exists", () => {
    internals(client).iframe = undefined

    listener({
      origin: "http://localhost:5173",
      source: { postMessage: vi.fn() },
      data: { type: "proxyInitialized" },
    })

    expect(warn).not.toHaveBeenCalled()
  })

  // The other direction: a filter that dropped everything would pass every
  // rejection test above, so one message has to be shown getting through.
  it("handles a valid message from our iframe at the expected origin", () => {
    expect(internals(client).ready).toBe(false)

    listener({
      origin: "https://swarm-id.example.com",
      source: contentWindow,
      data: {
        type: "proxyReady",
        authenticated: false,
        parentOrigin: "https://localhost",
        storageShared: true,
      },
    })

    expect(warn).not.toHaveBeenCalled()
    expect(internals(client).ready).toBe(true)
    expect(internals(client).storageShared).toBe(true)
  })

  it("compares origins, so an iframeOrigin carrying a path still matches", () => {
    const withPath = new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com/id",
      metadata: { name: "Test App" },
    })
    internals(withPath).iframe = { style: {}, contentWindow }

    dispatch({
      origin: "https://swarm-id.example.com",
      source: contentWindow,
      data: proxyReady,
    })

    expect(warn).not.toHaveBeenCalled()
    expect(internals(withPath).ready).toBe(true)
  })

  // From our own iframe, so the mismatch is ours to report: the frame is
  // serving something other than the configured identity origin.
  it("warns about a wrong origin from our iframe's window", () => {
    listener({
      origin: "https://evil.example.com",
      source: contentWindow,
      data: { type: "proxyReady" },
    })

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("unauthorized origin"),
      "https://evil.example.com",
    )
  })

  it("warns about a message from our iframe that fails validation", () => {
    listener({
      origin: "https://swarm-id.example.com",
      source: contentWindow,
      data: { type: "notAMessageWeKnow" },
    })

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Invalid message format"),
      expect.anything(),
      expect.anything(),
    )
  })

  describe("upload progress", () => {
    /** Start an upload reporting to `onProgress`, once its request is posted. */
    async function startUpload(onProgress: Mock) {
      internals(client).ready = true
      const upload = client.uploadData(new Uint8Array([1, 2, 3]), {
        onProgress,
      })
      await vi.waitFor(() =>
        expect(contentWindow.postMessage).toHaveBeenCalled(),
      )
      const [{ requestId }] = contentWindow.postMessage.mock.calls[0]
      return { upload, requestId }
    }

    /** An `uploadProgress` for `requestId` from `source`, at the identity origin. */
    const progressFrom = (source: object, requestId: string) => ({
      origin: "https://swarm-id.example.com",
      source,
      data: { type: "uploadProgress", requestId, total: 10, processed: 5 },
    })

    /** Our iframe answers the upload, which settles it. */
    const settle = (requestId: string) =>
      dispatch({
        origin: "https://swarm-id.example.com",
        source: contentWindow,
        data: {
          type: "uploadDataResponse",
          requestId,
          reference: "a".repeat(64),
        },
      })

    // Any window on the identity origin passes the origin check — a sibling
    // frame, an opener — and a request id is a counter and a timestamp, easy
    // to guess. Only our own iframe may report progress on our upload.
    it("ignores progress from another window on the identity origin", async () => {
      const onProgress = vi.fn()
      const { upload, requestId } = await startUpload(onProgress)

      dispatch(progressFrom({ postMessage: vi.fn() }, requestId))
      settle(requestId)
      await upload

      expect(onProgress).not.toHaveBeenCalled()
    })

    it("forwards progress from our iframe to the callback", async () => {
      const onProgress = vi.fn()
      const { upload, requestId } = await startUpload(onProgress)

      dispatch(progressFrom(contentWindow, requestId))
      settle(requestId)
      await upload

      expect(onProgress.mock.calls).toEqual([[{ total: 10, processed: 5 }]])
    })

    it("stops forwarding progress once the upload settles", async () => {
      const onProgress = vi.fn()
      const { upload, requestId } = await startUpload(onProgress)
      settle(requestId)
      await upload

      dispatch(progressFrom(contentWindow, requestId))

      expect(onProgress).not.toHaveBeenCalled()
    })
  })
})

describe("SwarmIdClient init-timeout timers (#421)", () => {
  // A distinctive value so the init timers are identifiable by delay.
  const INIT_TIMEOUT = 12345

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn(),
    })
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue({
        style: {},
        onload: null,
        onerror: null,
        src: "",
        contentWindow: { postMessage: vi.fn() },
      }),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    })
  })

  function makeClient(): SwarmIdClient {
    return new SwarmIdClient({
      iframeOrigin: "https://swarm-id.example.com",
      metadata: { name: "Test App", description: "A test application" },
      initializationTimeout: INIT_TIMEOUT,
    })
  }

  it("arms no init-timeout timer at construction", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    makeClient()
    const initTimers = setTimeoutSpy.mock.calls.filter(
      ([, ms]) => ms === INIT_TIMEOUT,
    )
    expect(initTimers).toHaveLength(0)
  })

  it("does not reject an init timeout when never initialized", async () => {
    vi.useFakeTimers()
    try {
      const rejections: unknown[] = []
      const onUnhandled = (reason: unknown) => rejections.push(reason)
      process.on("unhandledRejection", onUnhandled)

      makeClient()
      await vi.advanceTimersByTimeAsync(INIT_TIMEOUT + 100)
      // Let any microtask-queued rejection surface.
      await Promise.resolve()

      process.off("unhandledRejection", onUnhandled)
      expect(rejections).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("SwarmIdClient lifecycle errors", () => {
  // A distinctive value so a deadline is identifiable in its message.
  const INIT_TIMEOUT_MS = 12345

  /** What `initialize()` awaits, in the order it awaits them. */
  const INIT_PHASES = [
    "the iframe load",
    "proxyInitialized",
    "proxyReady",
    "the first connectionInfoChanged",
  ] as const
  type InitPhase = (typeof INIT_PHASES)[number]

  let iframe: {
    style: Record<string, string>
    src: string
    onload?: () => void
    onerror?: () => void
    contentWindow: { postMessage: Mock }
    parentNode: { removeChild: Mock }
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    // Timers only: `setImmediate` stays real so `drain()` can wait out every
    // queued microtask.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    iframe = {
      style: {},
      src: "",
      contentWindow: { postMessage: vi.fn() },
      parentNode: { removeChild: vi.fn() },
    }
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://localhost" },
      open: vi.fn(),
    })
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue(iframe),
      getElementById: vi.fn(),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function makeClient(containerId?: string): SwarmIdClient {
    return new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: { name: "Test App", description: "A test application" },
      initializationTimeout: INIT_TIMEOUT_MS,
      containerId,
    })
  }

  /** Lets every queued microtask run, so a chain that can settle has. */
  function drain(): Promise<void> {
    return new Promise((resolve) => setImmediate(() => resolve()))
  }

  /** What `promise` rejected with once it can have settled, else its state. */
  async function outcomeOf(promise: Promise<unknown>): Promise<unknown> {
    let outcome: unknown = "still pending"
    promise.then(
      () => {
        outcome = "resolved"
      },
      (error: unknown) => {
        outcome = error
      },
    )
    await drain()
    return outcome
  }

  function fromProxy(data: unknown): void {
    registeredMessageListener()({
      source: iframe.contentWindow,
      origin: IFRAME_ORIGIN,
      data,
    })
  }

  /** What ends each phase, in order: phase N is reached after the first N. */
  const ARRIVALS: (() => void)[] = [
    () => iframe.onload?.(),
    () => fromProxy({ type: "proxyInitialized" }),
    () =>
      fromProxy({
        type: "proxyReady",
        authenticated: false,
        parentOrigin: "https://localhost",
      }),
  ]

  /** Walk a started `initialize()` to where it awaits `phase`. */
  async function advanceTo(phase: InitPhase): Promise<void> {
    for (const arrive of ARRIVALS.slice(0, INIT_PHASES.indexOf(phase))) {
      arrive()
      await drain()
    }
  }

  it.each(INIT_PHASES)(
    "rejects initialize() with invalid-state when destroy() runs while it awaits %s",
    async (phase) => {
      const client = makeClient()
      const initializing = client.initialize()
      await advanceTo(phase)

      client.destroy()

      const error = await outcomeOf(initializing)
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({
        code: "invalid-state",
        message: "Client destroyed",
      })
    },
  )

  it.each(INIT_PHASES)(
    "leaves no init deadline armed when destroy() runs while it awaits %s",
    async (phase) => {
      const client = makeClient()
      client.initialize().catch(() => {})
      await advanceTo(phase)

      client.destroy()
      await drain()

      expect(vi.getTimerCount()).toBe(0)
    },
  )

  // The iframe load carries no deadline of its own, so it is not listed.
  it.each([
    { phase: "proxyInitialized", waitingFor: "did not signal readiness" },
    { phase: "proxyReady", waitingFor: "did not respond" },
    {
      phase: "the first connectionInfoChanged",
      waitingFor: "did not send initial connectionInfoChanged",
    },
  ] as const)(
    "rejects initialize() with init-failed when $phase misses the deadline",
    async ({ phase, waitingFor }) => {
      const client = makeClient()
      const failure = rejectionOf(client.initialize())
      await advanceTo(phase)

      await vi.advanceTimersByTimeAsync(INIT_TIMEOUT_MS)

      const error = await failure
      expect(error).toBeInstanceOf(SwarmIdError)
      expect(error).toMatchObject({
        code: "init-failed",
        message: `Proxy initialization timeout - proxy ${waitingFor} within ${INIT_TIMEOUT_MS}ms`,
      })
      expect((error as SwarmIdError).cause).toBeInstanceOf(TimeoutError)
    },
  )

  it("rejects a second initialize() with invalid-state", async () => {
    const client = makeClient()
    client.initialize().catch(() => {})

    const error = await rejectionOf(client.initialize())
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "SwarmIdClient already initialized",
    })
  })

  it("rejects initialize() with invalid-request when containerId names no element", async () => {
    const error = await rejectionOf(makeClient("missing").initialize())
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-request",
      message: 'Container element with ID "missing" not found',
    })
  })

  it("getAuthIframe() throws invalid-state before initialize()", () => {
    const client = makeClient()

    const error = thrownBy(() => client.getAuthIframe())
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({
      code: "invalid-state",
      message: "SwarmIdClient not initialized. Call initialize() first.",
    })
  })

  it("throws invalid-request for invalid app metadata, the validation error as cause", () => {
    const error = thrownBy(
      () =>
        new SwarmIdClient({
          iframeOrigin: IFRAME_ORIGIN,
          metadata: { name: "" },
        }),
    )
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({ code: "invalid-request" })
    expect((error as SwarmIdError).message).toMatch(/^Invalid app metadata: /)
    expect((error as SwarmIdError).cause).toBeInstanceOf(ZodError)
  })

  it("names permissions, not metadata, when the drive request is invalid", () => {
    const error = thrownBy(
      () =>
        new SwarmIdClient({
          iframeOrigin: IFRAME_ORIGIN,
          metadata: { name: "App" },
          permissions: {
            drives: [{ kind: "regular", description: "x".repeat(121) }],
          },
        }),
    )
    expect(error).toBeInstanceOf(SwarmIdError)
    expect(error).toMatchObject({ code: "invalid-request" })
    expect((error as SwarmIdError).message).toMatch(/^Invalid permissions: /)
    expect((error as SwarmIdError).cause).toBeInstanceOf(ZodError)
  })
})

/** Let the microtask queue drain so an `await` chain can move on. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("SwarmIdClient request timeout", () => {
  const TIMEOUT_MS = 5000
  let client: SwarmIdClient
  let env: ReturnType<typeof stubBrowserGlobals>

  beforeEach(() => {
    vi.restoreAllMocks()
    env = stubBrowserGlobals()
    client = new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: APP_METADATA,
      timeout: TIMEOUT_MS,
    })
    internals(client).ready = true
    internals(client).iframe = env.iframeElement
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // The rejection itself is pinned in the request seam above; this is the
  // constructor's `timeout`, and the bookkeeping it leaves behind.
  it("times out at the constructor's timeout, and forgets the request", async () => {
    vi.useFakeTimers()
    const request = client.getPostageBatch()
    const rejected = expect(request).rejects.toMatchObject({
      code: "timeout",
      message: `Request timeout after ${TIMEOUT_MS}ms`,
    })

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)

    await rejected
    expect(internals(client).pendingRequests.size).toBe(0)
  })

  // The pending is gone by then, so the late answer has nothing to settle —
  // what matters is that it does not throw or resurrect an entry.
  it("ignores an answer that arrives after the timeout", async () => {
    vi.useFakeTimers()
    const request = client.getPostageBatch()
    const rejected = expect(request).rejects.toMatchObject({ code: "timeout" })
    const { requestId } = env.lastPostedMessage()

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    await rejected

    env.dispatch({ data: { type: "getPostageBatchResponse", requestId } })

    expect(internals(client).pendingRequests.size).toBe(0)
  })

  it("clears the timer when an answer settles the request", async () => {
    vi.useFakeTimers()
    const request = client.getPostageBatch()
    const { requestId } = env.lastPostedMessage()
    expect(vi.getTimerCount()).toBe(1)

    env.dispatch({ data: { type: "getPostageBatchResponse", requestId } })

    await expect(request).resolves.toBeUndefined()
    expect(internals(client).pendingRequests.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  // Posting fails before anything is in flight, so nothing may stay armed:
  // no timer to fire later, no pending request for a late answer to find.
  it.each([
    [
      "without an iframe",
      () => {
        internals(client).iframe = undefined
        return client.getPostageBatch()
      },
      "invalid-state",
    ],
    [
      "when the message schema refuses it",
      () => client.downloadData("not-a-reference"),
      "invalid-request",
    ],
  ])(
    "leaves no timer or pending request behind when it cannot post %s",
    async (_, request, code) => {
      vi.useFakeTimers()

      await expect(request()).rejects.toMatchObject({ code })

      expect(internals(client).pendingRequests.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  // The id says which request an answer is for; the type says it is an answer
  // to that kind of request. One of another kind must not reach the caller as
  // the shape it asked for.
  it("rejects an answer of another type with internal", async () => {
    vi.useFakeTimers()
    const request = client.getPostageBatch()
    const { requestId } = env.lastPostedMessage()

    env.dispatch({
      data: {
        type: "getNodeInfoResponse",
        requestId,
        beeMode: "full",
        chequebookEnabled: false,
        swapEnabled: false,
      },
    })

    await expect(request).rejects.toMatchObject({
      code: "internal",
      message:
        "Expected getPostageBatchResponse for getPostageBatch, got getNodeInfoResponse",
    })
    expect(internals(client).pendingRequests.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("accepts authStatusResponse as the answer to checkAuth", async () => {
    const request = client.checkAuthStatus()
    const { requestId } = env.lastPostedMessage()

    env.dispatch({
      data: { type: "authStatusResponse", requestId, authenticated: false },
    })

    await expect(request).resolves.toMatchObject({ authenticated: false })
  })

  // Progress is reported on its own listener and deliberately does not settle
  // the pending. It does not move the deadline either: `timeout` is a flat cap
  // on the whole request, so an upload still transferring when it expires is
  // rejected mid-flight.
  it("reports progress without settling the request or extending its deadline", async () => {
    vi.useFakeTimers()
    const progress: Array<{ total: number; processed: number }> = []
    const upload = client.uploadData(new Uint8Array([1, 2, 3]), {
      onProgress: (update) => progress.push(update),
    })
    const rejected = expect(upload).rejects.toMatchObject({
      code: "timeout",
      message: `Request timeout after ${TIMEOUT_MS}ms`,
    })
    const { requestId } = env.lastPostedMessage()

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1)
    env.dispatch({
      data: { type: "uploadProgress", requestId, total: 10, processed: 9 },
    })

    expect(progress).toEqual([{ total: 10, processed: 9 }])
    expect(internals(client).pendingRequests.size).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    await rejected
  })
})

describe("SwarmIdClient destroy()", () => {
  let client: SwarmIdClient
  let env: ReturnType<typeof stubBrowserGlobals>

  beforeEach(() => {
    vi.restoreAllMocks()
    env = stubBrowserGlobals()
    client = new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: APP_METADATA,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** A client past `initialize()`, without running it. */
  function markReady() {
    internals(client).ready = true
    internals(client).iframe = env.iframeElement
  }

  it("clears the timers and pendings those requests armed", () => {
    vi.useFakeTimers()
    markReady()
    client.getPostageBatch().catch(() => {})
    client.getNodeInfo().catch(() => {})
    expect(vi.getTimerCount()).toBe(2)

    client.destroy()

    expect(vi.getTimerCount()).toBe(0)
    expect(internals(client).pendingRequests.size).toBe(0)
  })

  it("stops listening for messages", () => {
    markReady()
    const listener = env.messageListener

    client.destroy()

    expect(env.removeEventListener).toHaveBeenCalledWith("message", listener)
  })

  it("removes the iframe from the document", () => {
    markReady()

    client.destroy()

    expect(env.iframeElement.parentNode.removeChild).toHaveBeenCalledWith(
      env.iframeElement,
    )
    expect(internals(client).iframe).toBeUndefined()
  })
})

describe("SwarmIdClient initialize() sequencing", () => {
  let client: SwarmIdClient
  let env: ReturnType<typeof stubBrowserGlobals>

  beforeEach(() => {
    vi.restoreAllMocks()
    env = stubBrowserGlobals()
    client = new SwarmIdClient({
      iframeOrigin: IFRAME_ORIGIN,
      metadata: APP_METADATA,
    })
  })

  it("identifies the parent only once the proxy says it is initialized", async () => {
    const initializing = client.initialize()
    initializing.catch(() => {})

    await flush()
    env.iframeElement.onload?.()
    await flush()
    expect(env.iframeContentWindow.postMessage).not.toHaveBeenCalled()

    // `proxyInitialized` is handled BEFORE the origin check — it rides a
    // wildcard origin — so the source check is the only thing standing between
    // any window on the page and the handshake.
    env.dispatch({ data: { type: "proxyInitialized" }, source: {} })
    await flush()
    expect(env.iframeContentWindow.postMessage).not.toHaveBeenCalled()

    env.dispatch({ data: { type: "proxyInitialized" } })
    await flush()
    expect(env.iframeContentWindow.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "parentIdentify" }),
      IFRAME_ORIGIN,
    )

    client.destroy()
  })
})

// A server render (Next.js App Router, SvelteKit with SSR) reaches the
// constructor with no `window`. A bare `ReferenceError` from inside
// `setupMessageListener` would be, in the published build, a stack into
// minified code that names neither the package nor the fix (#778).
describe("SwarmIdClient on a server", () => {
  it("says the package is browser-only and where to construct instead", () => {
    vi.unstubAllGlobals()
    expect(typeof window).toBe("undefined")
    expect(
      () =>
        new SwarmIdClient({
          iframeOrigin: "https://swarm-id.snaha.net",
          metadata: { name: "ssr" },
        }),
    ).toThrow(/@snaha\/swarm-id .*browser/)
  })
})
