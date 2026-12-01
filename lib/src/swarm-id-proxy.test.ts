// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// Rollup-only virtual module (see rollup.config.js) — not resolvable in vitest
vi.mock("virtual:stamp-worker-code", () => ({ default: "" }))

import { DEFAULT_BEE_NODE_URL } from "./schemas"
import { SwarmIdProxy, PUBLISH_DEBOUNCE_MS } from "./swarm-id-proxy"
import { deriveSecret, deriveSecretSync } from "./utils/key-derivation"
import { hexToUint8Array, uint8ArrayToHex } from "./utils/hex"
import { STORAGE_KEY_NETWORK_SETTINGS } from "./types"
import type { AppPermissions, ButtonConfig } from "./types"
import { PrivateKey } from "@ethersphere/bee-js"
import { Binary } from "cafe-utility"
import type { StampLifetimeFields } from "./utils/stamp-lifespan"
import { DriveWritePath } from "./proxy/drive-write-path"
import type { UploadTarget } from "./proxy/upload"
import { MockBee, createMockStamper } from "./proxy/feeds/epochs/test-utils"

/**
 * A view of the proxy that admits to the private members these tests drive.
 * A spy on `proxy as never` is itself typed `never`, so nothing can be
 * chained on it.
 */
type ProxyInternals = {
  loadAuthData: () => Promise<unknown>
  handleDeriveAppSecret: (
    message: { type: string; requestId: string; label: string },
    event: MessageEvent,
  ) => Promise<void>
  handleGetPermissions: (
    message: { type: string; requestId: string },
    event: MessageEvent,
  ) => void
  authenticated: boolean
  appSecret: string
  sessionPermissions: () => AppPermissions
  resolveTopic: (topic: unknown) => Promise<string>
  resolveSigner: (signer: unknown) => Promise<string | undefined>
  handleSocGetOwner: (
    message: { type: string; requestId: string; signer?: unknown },
    event: MessageEvent,
  ) => Promise<void>
  /** The primary drive's write path (read-only: a getter over `drives`). */
  readonly drive?: DriveWritePath
  drives: Map<string, DriveWritePath>
  primaryBatchId?: string
  appStorage?: boolean
  inFlightRequests: Map<string, AbortController>
  buildConnectionInfo: () => {
    canUpload: boolean
    uploadMode: string
    uploadUnavailableReason?: string
  }
  ensureCanUpload: () => void
  withModeAwareWriteLock: <T>(
    targetOptions: undefined,
    operation: (target: unknown) => Promise<T>,
  ) => Promise<T>
  initializeStamper: (
    drive: DriveWritePath,
    stampDepth: number,
  ) => Promise<void>
  lookupAccountForApp: () => Promise<unknown>
  /** The Bee client the proxy reads (and subsidised-uploads) through now. */
  bee: { url: string }
}

const internals = (p: SwarmIdProxy): ProxyInternals =>
  p as unknown as ProxyInternals

/** bee-js keeps a client's URL without its trailing slash. */
const clientUrl = (url: string): string => url.replace(/\/$/, "")

const PARENT_ORIGIN = "https://dapp.example.com"
const ATTACKER_ORIGIN = "https://evil.example.com"

type MessageListener = (event: MessageEvent) => Promise<void>

describe("SwarmIdProxy parentIdentify security (#410)", () => {
  let parentWindow: { postMessage: ReturnType<typeof vi.fn> }
  let attackerWindow: { postMessage: ReturnType<typeof vi.fn> }
  let messageListener: MessageListener

  beforeEach(() => {
    vi.restoreAllMocks()

    parentWindow = { postMessage: vi.fn() }
    attackerWindow = { postMessage: vi.fn() }

    const listeners: Record<string, unknown> = {}
    const mockWindow = {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        listeners[type] = listener
      }),
      removeEventListener: vi.fn(),
      parent: parentWindow,
      location: { origin: "https://id.example.com" },
    }
    vi.stubGlobal("window", mockWindow)

    new SwarmIdProxy()
    messageListener = listeners["message"] as MessageListener
  })

  const identifyMessage = (overrides: Record<string, unknown> = {}) => ({
    type: "parentIdentify",
    requestId: "r1",
    metadata: { name: "Test App" },
    ...overrides,
  })

  const dispatch = (data: unknown, origin: string, source: unknown) =>
    messageListener({ data, origin, source } as MessageEvent)

  const proxyReadyCalls = (win: { postMessage: ReturnType<typeof vi.fn> }) =>
    win.postMessage.mock.calls.filter(
      ([message]) => message?.type === "proxyReady",
    )

  it("rejects parentIdentify when event.source is not window.parent", async () => {
    await dispatch(identifyMessage(), ATTACKER_ORIGIN, attackerWindow)

    expect(proxyReadyCalls(attackerWindow)).toHaveLength(0)

    // Parent must not be bound: a follow-up message from the attacker is ignored
    await dispatch(
      { type: "checkAuth", requestId: "r2" },
      ATTACKER_ORIGIN,
      attackerWindow,
    )
    expect(attackerWindow.postMessage).not.toHaveBeenCalled()
  })

  it("does not let a non-parent window pre-bind before the real parent", async () => {
    await dispatch(
      identifyMessage({ subsidisedGatewayUrl: "https://evil-gateway.example" }),
      ATTACKER_ORIGIN,
      attackerWindow,
    )
    await dispatch(identifyMessage(), PARENT_ORIGIN, parentWindow)

    expect(attackerWindow.postMessage).not.toHaveBeenCalled()
    const ready = proxyReadyCalls(parentWindow)
    expect(ready).toHaveLength(1)
    expect(ready[0][0]).toMatchObject({
      type: "proxyReady",
      parentOrigin: PARENT_ORIGIN,
    })
  })

  it("rejects a schema-invalid parentIdentify from the real parent", async () => {
    // Missing required metadata
    await dispatch(
      { type: "parentIdentify", requestId: "r1" },
      PARENT_ORIGIN,
      parentWindow,
    )
    // Malformed subsidisedGatewayUrl
    await dispatch(
      identifyMessage({ subsidisedGatewayUrl: "not-a-url" }),
      PARENT_ORIGIN,
      parentWindow,
    )

    expect(proxyReadyCalls(parentWindow)).toHaveLength(0)
  })

  it("accepts a valid parentIdentify from window.parent", async () => {
    await dispatch(identifyMessage(), PARENT_ORIGIN, parentWindow)

    const ready = proxyReadyCalls(parentWindow)
    expect(ready).toHaveLength(1)
    expect(ready[0][0]).toMatchObject({
      type: "proxyReady",
      parentOrigin: PARENT_ORIGIN,
    })
  })
})

describe("SwarmIdProxy initialization failure (#420)", () => {
  let parentWindow: { postMessage: ReturnType<typeof vi.fn> }
  let messageListener: MessageListener
  let proxy: SwarmIdProxy

  beforeEach(() => {
    vi.restoreAllMocks()

    parentWindow = { postMessage: vi.fn() }

    const listeners: Record<string, unknown> = {}
    const mockWindow = {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        listeners[type] = listener
      }),
      removeEventListener: vi.fn(),
      parent: parentWindow,
      location: { origin: "https://id.example.com" },
    }
    vi.stubGlobal("window", mockWindow)

    proxy = new SwarmIdProxy()
    messageListener = listeners["message"] as MessageListener
  })

  const messagesOfType = (type: string) =>
    parentWindow.postMessage.mock.calls.filter(
      ([message]) => message?.type === type,
    )

  it("sends initError to the parent when parentIdentify handling throws", async () => {
    vi.spyOn(internals(proxy), "loadAuthData").mockRejectedValue(
      new Error("storage exploded"),
    )

    await messageListener({
      data: {
        type: "parentIdentify",
        requestId: "r1",
        metadata: { name: "Test App" },
      },
      origin: PARENT_ORIGIN,
      source: parentWindow,
    } as unknown as MessageEvent)

    expect(messagesOfType("proxyReady")).toHaveLength(0)
    const initErrors = messagesOfType("initError")
    expect(initErrors).toHaveLength(1)
    expect(initErrors[0][0]).toMatchObject({
      type: "initError",
      error: "storage exploded",
    })
  })
})

describe("SwarmIdProxy deriveAppSecret (#520)", () => {
  // 32-byte hex key — appSecret is raw private-key material in hex.
  const APP_SECRET_HEX = "11".repeat(32)
  let proxy: SwarmIdProxy
  let source: { postMessage: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    vi.restoreAllMocks()

    const listeners: Record<string, unknown> = {}
    vi.stubGlobal("window", {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        listeners[type] = listener
      }),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://id.example.com" },
    })

    proxy = new SwarmIdProxy()
    source = { postMessage: vi.fn() }
  })

  const derive = (label: string) =>
    internals(proxy).handleDeriveAppSecret(
      { type: "deriveAppSecret", requestId: "r1", label },
      { source, origin: PARENT_ORIGIN } as unknown as MessageEvent,
    )

  const lastMessage = () =>
    source.postMessage.mock.calls[source.postMessage.mock.calls.length - 1][0]

  const grantKeyExport = (revealSecrets: boolean) =>
    vi.spyOn(internals(proxy), "sessionPermissions").mockReturnValue({
      dataSharing: true,
      writeAccess: true,
      revealPublic: false,
      revealSecrets,
    })

  it("returns HMAC(appSecret, label) as bytes, stable and label-scoped", async () => {
    internals(proxy).authenticated = true
    internals(proxy).appSecret = APP_SECRET_HEX
    grantKeyExport(true)

    await derive("topic-seed")
    const first = lastMessage()
    expect(first).toMatchObject({
      type: "deriveAppSecretResponse",
      requestId: "r1",
    })
    expect(uint8ArrayToHex(first.secret)).toBe(
      await deriveSecret(APP_SECRET_HEX, "topic-seed"),
    )

    // Stable across calls (i.e. across sessions/devices for the same appSecret).
    await derive("topic-seed")
    expect(uint8ArrayToHex(lastMessage().secret)).toBe(
      uint8ArrayToHex(first.secret),
    )

    // A different label yields a different secret.
    await derive("other-label")
    expect(uint8ArrayToHex(lastMessage().secret)).not.toBe(
      uint8ArrayToHex(first.secret),
    )
  })

  it("errors when not authenticated instead of leaking a secret", async () => {
    await derive("topic-seed")
    expect(lastMessage()).toMatchObject({
      type: "error",
      requestId: "r1",
      code: "not-authenticated",
    })
  })

  // #889: the bytes are a permission. The handle works without one.
  it("refuses the bytes without the revealSecrets permission", async () => {
    internals(proxy).authenticated = true
    internals(proxy).appSecret = APP_SECRET_HEX
    grantKeyExport(false)

    await derive("topic-seed")
    expect(lastMessage()).toMatchObject({
      type: "error",
      requestId: "r1",
      code: "permission-denied",
      permission: "revealSecrets",
    })
    expect(lastMessage().secret).toBeUndefined()
  })

  it("derives a topic and a signer from a handle without a permission", async () => {
    internals(proxy).authenticated = true
    internals(proxy).appSecret = APP_SECRET_HEX
    grantKeyExport(false)
    const derived = deriveSecretSync(APP_SECRET_HEX, "state-feed")

    await expect(
      internals(proxy).resolveTopic({ derived: "state-feed" }),
    ).resolves.toBe(uint8ArrayToHex(Binary.keccak256(hexToUint8Array(derived))))
    await expect(internals(proxy).resolveTopic("ab".repeat(32))).resolves.toBe(
      "ab".repeat(32),
    )
    await expect(
      internals(proxy).resolveSigner({ derived: "state-feed" }),
    ).resolves.toBe(derived)
    await expect(internals(proxy).resolveSigner(undefined)).resolves.toBe(
      undefined,
    )

    // The owner of a derived signer is the proxy's to tell.
    await internals(proxy).handleSocGetOwner(
      {
        type: "socGetOwner",
        requestId: "o1",
        signer: { derived: "state-feed" },
      },
      { source, origin: PARENT_ORIGIN } as unknown as MessageEvent,
    )
    expect(lastMessage()).toMatchObject({
      type: "socGetOwnerResponse",
      requestId: "o1",
      owner: new PrivateKey(derived).publicKey().address().toHex(),
    })
  })

  it("refuses to derive from a handle when not authenticated", async () => {
    await expect(
      internals(proxy).resolveTopic({ derived: "state-feed" }),
    ).rejects.toMatchObject({ code: "not-authenticated" })
  })

  // Without a session there is no answer to give: an app is told nothing
  // about a key it does not hold (#885).
  it("errors on getPermissions when not authenticated", () => {
    internals(proxy).handleGetPermissions(
      { type: "getPermissions", requestId: "r2" },
      { source, origin: PARENT_ORIGIN } as unknown as MessageEvent,
    )
    expect(lastMessage()).toMatchObject({
      type: "error",
      requestId: "r2",
      code: "not-authenticated",
    })
  })
})

describe("SwarmIdProxy honours a Bee URL change mid-session (#515)", () => {
  const NEW_BEE_URL = "https://custom-node.example.com/"
  let storageListeners: Array<(event: StorageEvent) => void>
  let store: Map<string, string>
  let proxy: SwarmIdProxy

  const setNetworkSettings = (beeNodeUrl: string) =>
    store.set(
      STORAGE_KEY_NETWORK_SETTINGS,
      JSON.stringify({ beeNodeUrl, gnosisRpcUrl: "https://rpc.example.com/" }),
    )

  const fireStorage = (key: string | undefined) =>
    storageListeners.forEach((listener) => listener({ key } as StorageEvent))

  beforeEach(() => {
    vi.restoreAllMocks()

    store = new Map()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })

    storageListeners = []
    vi.stubGlobal("window", {
      addEventListener: (
        type: string,
        listener: (event: StorageEvent) => void,
      ) => {
        if (type === "storage") storageListeners.push(listener)
      },
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://id.example.com" },
    })

    proxy = new SwarmIdProxy()
  })

  it("rebuilds the Bee client at the newly configured node", () => {
    expect(internals(proxy).bee.url).toBe(clientUrl(DEFAULT_BEE_NODE_URL))

    setNetworkSettings(NEW_BEE_URL)
    fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

    expect(internals(proxy).bee.url).toBe(clientUrl(NEW_BEE_URL))
  })

  it("ignores storage events for other keys and unchanged URLs", () => {
    const client = internals(proxy).bee

    fireStorage("some-other-key")
    setNetworkSettings(DEFAULT_BEE_NODE_URL)
    fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

    expect(internals(proxy).bee).toBe(client)
  })
})

// The button is painted INSIDE the cross-origin iframe, so `buttonConfig` is
// the only channel the embedding page has for styling it (#779).
describe("SwarmIdProxy auth button typography (#779)", () => {
  type ButtonInternals = {
    buttonConfig: ButtonConfig | undefined
    authButtonContainer: unknown
    showAuthButton: () => void
  }

  type FakeButton = {
    style: Record<string, string>
    textContent: string
    disabled: boolean
  }

  let proxy: SwarmIdProxy

  beforeEach(() => {
    vi.restoreAllMocks()

    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://id.example.com" },
    })
    vi.stubGlobal("document", {
      createElement: vi.fn(() => ({
        style: {} as Record<string, string>,
        textContent: "",
        disabled: false,
        addEventListener: vi.fn(),
      })),
    })

    proxy = new SwarmIdProxy()
  })

  /** Render the button with `config` and hand back the styles it carries. */
  const render = (config: ButtonConfig): Record<string, string> => {
    const buttons: FakeButton[] = []
    const internal = proxy as unknown as ButtonInternals
    internal.buttonConfig = config
    internal.authButtonContainer = {
      innerHTML: "stale",
      appendChild: (button: FakeButton) => buttons.push(button),
    }

    internal.showAuthButton()

    expect(buttons).toHaveLength(1)
    return buttons[0].style
  }

  it("applies fontFamily, fontSize and fontWeight to the button", () => {
    const style = render({
      fontFamily: "Inter, system-ui, sans-serif",
      fontSize: "18px",
      fontWeight: "300",
    })

    expect(style.fontFamily).toBe("Inter, system-ui, sans-serif")
    expect(style.fontSize).toBe("18px")
    expect(style.fontWeight).toBe("300")
  })

  it("renders a numeric fontWeight as the CSS string it has to be", () => {
    expect(render({ fontWeight: 500 }).fontWeight).toBe("500")
  })

  it("keeps the built-in size and weight, and no font-family, when unset", () => {
    const style = render({ backgroundColor: "#000" })

    expect(style.fontSize).toBe("14px")
    expect(style.fontWeight).toBe("600")
    // Deliberately unset rather than `inherit`: inheriting would pick up the
    // IFRAME's font, which is no closer to the embedding page.
    expect(style.fontFamily).toBeUndefined()
  })
})

// What the button shows in each auth state, and what a click on it does.
describe("SwarmIdProxy auth button", () => {
  type ButtonInternals = {
    buttonConfig: ButtonConfig | undefined
    authButtonContainer: unknown
    authenticated: boolean
    authLoading: boolean
    isConnecting: boolean
    parentOrigin: string | undefined
    showAuthButton: () => void
    openAuthPopup: () => boolean
    handleConnect: (
      message: { type: "connect"; requestId: string },
      event: MessageEvent,
    ) => void
    clearAuthData: () => void
    sendToParent: (message: unknown) => void
  }

  type FakeButton = {
    style: Record<string, string>
    textContent: string
    innerHTML: string
    disabled: boolean
    click: () => void
  }

  let proxy: SwarmIdProxy
  let internal: ButtonInternals
  let container: { innerHTML: string; appendChild: (b: FakeButton) => void }
  let buttons: FakeButton[]
  let headChildren: unknown[]

  beforeEach(() => {
    vi.restoreAllMocks()
    headChildren = []
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://id.example.com" },
    })
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const listeners: Array<() => void> = []
        return {
          style: {} as Record<string, string>,
          textContent: "",
          innerHTML: "",
          disabled: false,
          addEventListener: (_type: string, listener: () => void) =>
            listeners.push(listener),
          click: () => listeners.forEach((listener) => listener()),
        }
      }),
      getElementById: vi.fn(() => undefined),
      head: { appendChild: (child: unknown) => headChildren.push(child) },
    })

    proxy = new SwarmIdProxy()
    internal = proxy as unknown as ButtonInternals
    buttons = []
    container = {
      innerHTML: "stale",
      appendChild: (button: FakeButton) => buttons.push(button),
    }
    internal.authButtonContainer = container
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const show = (state: { authenticated: boolean; authLoading: boolean }) => {
    internal.authenticated = state.authenticated
    internal.authLoading = state.authLoading
    internal.showAuthButton()
    expect(buttons).toHaveLength(1)
    return buttons[0]
  }

  it("shows a disabled grey loading button while auth loads", () => {
    const button = show({ authenticated: false, authLoading: true })
    expect(container.innerHTML).toBe("")
    expect(button.textContent).toBe("⏳ Loading...")
    expect(button.disabled).toBe(true)
    expect(button.style).toMatchObject({
      backgroundColor: "#999",
      cursor: "default",
      color: "white",
    })
  })

  it("shows the connect button when signed out", () => {
    const button = show({ authenticated: false, authLoading: false })
    expect(button.textContent).toBe("🔐 Login with Swarm ID")
    expect(button.disabled).toBe(false)
    expect(button.style).toMatchObject({
      backgroundColor: "#dd7200",
      cursor: "pointer",
    })
  })

  it("shows the disconnect button when signed in", () => {
    const button = show({ authenticated: true, authLoading: false })
    expect(button.textContent).toBe("🔓 Disconnect from Swarm ID")
    expect(button.style).toMatchObject({
      backgroundColor: "#666",
      cursor: "pointer",
    })
  })

  it("takes its texts and colours from buttonConfig", () => {
    internal.buttonConfig = {
      connectText: "Connect",
      disconnectText: "Leave",
      loadingText: "Wait",
      backgroundColor: "#123456",
      color: "black",
      borderRadius: "8px",
    }
    const connect = show({ authenticated: false, authLoading: false })
    expect(connect.textContent).toBe("Connect")
    expect(connect.style).toMatchObject({
      backgroundColor: "#123456",
      color: "black",
      borderRadius: "8px",
    })

    buttons = []
    expect(show({ authenticated: true, authLoading: false }).textContent).toBe(
      "Leave",
    )
    buttons = []
    expect(show({ authenticated: false, authLoading: true }).textContent).toBe(
      "Wait",
    )
  })

  it("does nothing while connecting, or without a container", () => {
    internal.isConnecting = true
    internal.showAuthButton()
    internal.isConnecting = false
    internal.authButtonContainer = undefined
    internal.showAuthButton()
    expect(buttons).toHaveLength(0)
    expect(container.innerHTML).toBe("stale")
  })

  it("a connect click spins the button and opens the popup", () => {
    const openAuthPopup = vi
      .spyOn(internal, "openAuthPopup")
      .mockReturnValue(true)
    const button = show({ authenticated: false, authLoading: false })

    button.click()

    expect(internal.isConnecting).toBe(true)
    expect(button.disabled).toBe(true)
    expect(button.innerHTML).toContain("<span")
    expect(headChildren).toHaveLength(1)
    expect(headChildren[0]).toMatchObject({ id: "swarm-id-spinner-style" })
    expect(openAuthPopup).toHaveBeenCalledOnce()
  })

  // Mobile Safari blocks the popup more often than not; the user must get a
  // button to try again, not a spinner that never stops.
  it("puts the connect button back when the popup is blocked", () => {
    vi.stubGlobal("window", {
      ...window,
      location: { origin: "https://id.example.com", pathname: "/proxy" },
      open: vi.fn(() => undefined),
    })
    internal.parentOrigin = "https://app.example.com"
    show({ authenticated: false, authLoading: false }).click()

    expect(window.open).toHaveBeenCalledOnce()
    expect(internal.isConnecting).toBe(false)
    expect(buttons).toHaveLength(2)
    expect(buttons[1].textContent).toBe("🔐 Login with Swarm ID")
    expect(buttons[1].disabled).toBe(false)
  })

  // A click before `parentIdentify` lands, or after it was rejected, has no
  // origin to open the popup for, and must not strand the button either.
  it("puts the connect button back when there is no parent origin", () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("window", { ...window, open: vi.fn() })
    show({ authenticated: false, authLoading: false }).click()

    expect(window.open).not.toHaveBeenCalled()
    expect(internal.isConnecting).toBe(false)
    expect(buttons).toHaveLength(2)
    expect(buttons[1].textContent).toBe("🔐 Login with Swarm ID")
    expect(buttons[1].disabled).toBe(false)
  })

  // A `connect` message whose popup is blocked answers `success: false`; it
  // must not cut short a click whose popup is still open.
  it("keeps a click spinning when a connect message's popup is blocked", () => {
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const store = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })
    const open = vi
      .fn()
      .mockReturnValueOnce({ closed: false })
      .mockReturnValueOnce(undefined)
    vi.stubGlobal("window", {
      ...window,
      location: { origin: "https://id.example.com", pathname: "/proxy" },
      open,
    })
    internal.parentOrigin = "https://app.example.com"
    const button = show({ authenticated: false, authLoading: false })
    button.click()

    const source = { postMessage: vi.fn() }
    internal.handleConnect({ type: "connect", requestId: "r1" }, {
      source,
      origin: "https://app.example.com",
    } as unknown as MessageEvent)

    expect(open).toHaveBeenCalledTimes(2)
    expect(source.postMessage).toHaveBeenCalledWith(
      { type: "connectResponse", requestId: "r1", success: false },
      { targetOrigin: "https://app.example.com" },
    )
    expect(internal.isConnecting).toBe(true)
    expect(buttons).toHaveLength(1)
    expect(button.disabled).toBe(true)
  })

  it("adds the spinner style only once", () => {
    vi.spyOn(internal, "openAuthPopup").mockReturnValue(true)
    vi.mocked(document.getElementById).mockReturnValue(
      {} as unknown as HTMLElement,
    )
    show({ authenticated: false, authLoading: false }).click()
    expect(headChildren).toEqual([])
  })

  it("a disconnect click clears the session and tells the parent", () => {
    const clearAuthData = vi
      .spyOn(internal, "clearAuthData")
      .mockImplementation(() => {})
    const sendToParent = vi
      .spyOn(internal, "sendToParent")
      .mockImplementation(() => {})
    show({ authenticated: true, authLoading: false }).click()

    expect(clearAuthData).toHaveBeenCalledOnce()
    expect(sendToParent).toHaveBeenCalledWith({
      type: "authStatusResponse",
      requestId: "disconnect",
      authenticated: false,
      origin: undefined,
    })
  })
})

describe("SwarmIdProxy subsidised-mode selection", () => {
  const GATEWAY_URL = "https://gateway.example.com/"
  const CUSTOM_BEE_URL = "https://custom-node.example.com/"
  const APP_SECRET_HEX = "11".repeat(32)
  const BATCH_ID = "22".repeat(32)
  const SIGNER_KEY = "33".repeat(32)
  const STAMP_DEPTH = 17
  /** A TTL measured twice its own length ago: it has run out. */
  const EXPIRED_TTL_SECONDS = 60
  const MEASURED_AGO_MS = 120_000

  const ID = "11".repeat(32)
  const REF = "22".repeat(32)
  /** Every write handler but the ACT ones, with the fields it needs. */
  const WRITES: [string, Record<string, unknown>][] = [
    ["uploadFile", { data: new Uint8Array(16), options: {} }],
    [
      "uploadFiles",
      {
        files: [{ path: "a.txt", data: new Uint8Array(16) }],
        options: {},
      },
    ],
    ["uploadChunk", { data: new Uint8Array(16), options: {} }],
    ["socUpload", { identifier: ID, data: new Uint8Array(16), options: {} }],
    ["socRawUpload", { identifier: ID, data: new Uint8Array(16), options: {} }],
    [
      "seqFeedUploadPayload",
      { topic: ID, data: new Uint8Array(16), index: 0, options: {} },
    ],
    [
      "seqFeedUploadRawPayload",
      { topic: ID, data: new Uint8Array(16), index: 0, options: {} },
    ],
    [
      "seqFeedUploadReference",
      { topic: ID, reference: REF, index: 0, options: {} },
    ],
    ["createFeedManifest", { topic: ID, uploadOptions: {} }],
    [
      "gsocSend",
      {
        signer: "33".repeat(32),
        identifier: ID,
        data: new Uint8Array(16),
        options: {},
      },
    ],
    ["epochFeedUploadReference", { topic: ID, at: 1, reference: REF }],
  ]

  /**
   * The two stored records the session refuses to stamp with even once the
   * stamper has built from them — the refusal is read off the record.
   */
  const REFUSED_DRIVES = [
    {
      reason: "stamp-expired",
      lifetime: (): StampLifetimeFields => ({
        batchTTL: EXPIRED_TTL_SECONDS,
        createdAt: Date.now() - MEASURED_AGO_MS,
      }),
    },
    {
      reason: "stamp-not-usable",
      lifetime: (): StampLifetimeFields => ({
        createdAt: Date.now(),
        usable: false,
      }),
    },
  ]

  let proxy: SwarmIdProxy
  let parentWindow: { postMessage: ReturnType<typeof vi.fn> }
  let messageListener: MessageListener
  let storageListeners: Array<(event: StorageEvent) => void>
  let store: Map<string, string>
  let localStorageFake: Storage

  const setNetworkSettings = (beeNodeUrl: string) =>
    store.set(
      STORAGE_KEY_NETWORK_SETTINGS,
      JSON.stringify({ beeNodeUrl, gnosisRpcUrl: "https://rpc.example.com/" }),
    )

  const fireStorage = (key: string) =>
    storageListeners.forEach((listener) => listener({ key } as StorageEvent))

  function mountProxy(): void {
    const listeners: Record<string, unknown> = {}
    vi.stubGlobal("window", {
      addEventListener: vi.fn((type: string, listener: unknown) => {
        if (type === "storage") {
          storageListeners.push(listener as (event: StorageEvent) => void)
        }
        listeners[type] = listener
      }),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      parent: parentWindow,
      location: { origin: "https://id.example.com", pathname: "/proxy" },
      localStorage: localStorageFake,
    })
    proxy = new SwarmIdProxy()
    messageListener = listeners["message"] as MessageListener
  }

  /** Bind the parent, optionally handing the proxy a subsidised gateway. */
  const identify = (subsidisedGatewayUrl?: string) =>
    messageListener({
      data: {
        type: "parentIdentify",
        requestId: "r1",
        metadata: { name: "Test App" },
        subsidisedGatewayUrl,
      },
      origin: PARENT_ORIGIN,
      source: parentWindow,
    } as unknown as MessageEvent)

  /**
   * Put the proxy in the state a given account leaves it in. `stamper` is the
   * one that is not a straight consequence of the others: `initializeStamper`
   * logs and returns rather than throwing, so a resolved stamp with no stamper
   * is a state the proxy really reaches.
   */
  function setAccountState(state: {
    postageBatchId?: string
    signerKey?: string
    stamper?: boolean
    stampLifetime?: StampLifetimeFields
  }): void {
    internals(proxy).authenticated = true
    internals(proxy).appSecret = APP_SECRET_HEX
    // A record with no measured TTL and no node verdict refuses nothing,
    // which is what leaving `stampLifetime` out means here.
    const drive =
      state.postageBatchId && state.signerKey
        ? new DriveWritePath(
            state.postageBatchId,
            state.signerKey,
            state.stampLifetime ?? { createdAt: 0 },
          )
        : undefined
    if (drive && state.stamper) {
      drive.attach(
        { mock: "stamper" } as unknown as NonNullable<
          DriveWritePath["stamper"]
        >,
        "test-fingerprint",
        { mock: "coordinator" } as unknown as NonNullable<
          DriveWritePath["coordinator"]
        >,
      )
    }
    internals(proxy).drives.clear()
    if (drive) internals(proxy).drives.set(drive.batchId, drive)
    internals(proxy).primaryBatchId = drive?.batchId
  }

  const connectionInfo = () => internals(proxy).buildConnectionInfo()

  /**
   * The target an upload would actually be executed against, through the
   * same two gates every upload handler passes: the refusal check, then the
   * mode-aware write.
   */
  const uploadTarget = async () => {
    internals(proxy).ensureCanUpload()
    return internals(proxy).withModeAwareWriteLock(
      undefined,
      async (target) => target,
    )
  }

  beforeEach(() => {
    vi.restoreAllMocks()

    store = new Map()
    localStorageFake = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    } as unknown as Storage
    vi.stubGlobal("localStorage", localStorageFake)

    storageListeners = []
    parentWindow = { postMessage: vi.fn() }
    mountProxy()
  })

  describe("which mode the dApp is told it is in", () => {
    it("is subsidised when the account has no stamp and a gateway was given", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})

      expect(connectionInfo()).toMatchObject({
        canUpload: true,
        uploadMode: "subsidised",
        uploadUnavailableReason: undefined,
      })
    })

    // The gateway is a fallback, not a preference: a user who can pay for their
    // own upload does.
    it("is user-stamp when the account can stamp for itself", async () => {
      await identify(GATEWAY_URL)
      setAccountState({
        postageBatchId: BATCH_ID,
        signerKey: SIGNER_KEY,
        stamper: true,
      })

      expect(connectionInfo()).toMatchObject({
        canUpload: true,
        uploadMode: "user-stamp",
      })
    })

    it("is unavailable, no-stamp, with neither a stamp nor a gateway", async () => {
      await identify()
      setAccountState({})

      expect(connectionInfo()).toMatchObject({
        canUpload: false,
        uploadMode: "unavailable",
        uploadUnavailableReason: "no-stamp",
      })
    })

    // The user's say on the app's own storage (#999), read off the grant.
    describe("with the user's choice on the app's storage", () => {
      it("uses the gateway when chosen, even with a stamp of their own", async () => {
        await identify(GATEWAY_URL)
        setAccountState({
          postageBatchId: BATCH_ID,
          signerKey: SIGNER_KEY,
          stamper: true,
        })
        internals(proxy).appStorage = true

        expect(connectionInfo().uploadMode).toBe("subsidised")
        await expect(uploadTarget()).resolves.toMatchObject({
          mode: "subsidised",
        })
      })

      it("never falls back to the gateway when turned off", async () => {
        await identify(GATEWAY_URL)
        setAccountState({})
        internals(proxy).appStorage = false

        expect(connectionInfo()).toMatchObject({
          canUpload: false,
          uploadMode: "unavailable",
          uploadUnavailableReason: "no-stamp",
        })
        await expect(uploadTarget()).rejects.toThrow()
      })

      it("stamps with the user's drive when chosen but no gateway is given", async () => {
        await identify()
        setAccountState({
          postageBatchId: BATCH_ID,
          signerKey: SIGNER_KEY,
          stamper: true,
        })
        internals(proxy).appStorage = true

        expect(connectionInfo().uploadMode).toBe("user-stamp")
      })
    })

    it("is unavailable, stamper-failed, when nothing can cover a failed stamper", async () => {
      await identify()
      setAccountState({ postageBatchId: BATCH_ID, signerKey: SIGNER_KEY })

      expect(connectionInfo()).toMatchObject({
        canUpload: false,
        uploadMode: "unavailable",
        uploadUnavailableReason: "stamper-failed",
      })
    })
  })

  // What the dApp is told and where the bytes go have to be the same answer.
  // `buildConnectionInfo` decides the first and `isSubsidisedModeActive` the
  // second; a stamp counts as usable only with a built stamper and no refusal,
  // and a term one of them misses reports `subsidised, canUpload: true` for a
  // session whose uploads then take the user-stamp branch and fail there.
  describe("where the upload actually goes", () => {
    // What a write cost reaches the dApp with its result (#932). Through the
    // gateway, which returns no tag a dApp could read the count from.
    describe("reports the chunks a write sent", () => {
      const CHUNK_PAYLOAD_SIZE = 4096
      /** Four leaves under one intermediate chunk. */
      const MULTI_CHUNK_SIZE = CHUNK_PAYLOAD_SIZE * 3 + 1

      const gatewayAccepts = () =>
        vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(
            async () =>
              new Response(JSON.stringify({ reference: "ab".repeat(32) })),
          )

      const send = (data: Record<string, unknown>) =>
        messageListener({
          data,
          origin: PARENT_ORIGIN,
          source: parentWindow,
        } as unknown as MessageEvent)

      const response = async (type: string) => {
        await vi.waitFor(() =>
          expect(
            parentWindow.postMessage.mock.calls.some(
              ([message]) =>
                message?.type === type || message?.type === "error",
            ),
          ).toBe(true),
        )
        return parentWindow.postMessage.mock.calls
          .map(([message]) => message)
          .find(
            (message) => message?.type === type || message?.type === "error",
          )
      }

      it("on uploadData", async () => {
        await identify(GATEWAY_URL)
        setAccountState({})
        const fetchSpy = gatewayAccepts()
        await send({
          type: "uploadData",
          requestId: "u1",
          data: new Uint8Array(MULTI_CHUNK_SIZE),
          options: {},
        })
        const answer = await response("uploadDataResponse")
        expect(answer).toMatchObject({
          type: "uploadDataResponse",
          stampedChunks: 5,
        })
        expect(answer.stampedChunks).toBe(fetchSpy.mock.calls.length)
      })

      it("on an ACT upload, its history and grantee list included", async () => {
        await identify(GATEWAY_URL)
        setAccountState({})
        const fetchSpy = gatewayAccepts()
        await send({
          type: "actUploadData",
          requestId: "a1",
          data: new Uint8Array(16),
          grantees: [],
          options: {},
        })
        const answer = await response("actUploadDataResponse")
        expect(answer.type).toBe("actUploadDataResponse")
        // The content chunk and the ACT's own: more than the content alone.
        expect(answer.stampedChunks).toBeGreaterThan(1)
        expect(answer.stampedChunks).toBe(fetchSpy.mock.calls.length)
      })

      // Every write handler, not only the two above: one that dropped its
      // counter would report 0, telling the dApp the write cost nothing.
      it.each(WRITES)("on %s", async (type, fields) => {
        await identify(GATEWAY_URL)
        setAccountState({})
        const fetchSpy = gatewayAccepts()
        await send({ type, requestId: "w1", ...fields })
        const answer = await response(`${type}Response`)
        expect(answer.type).toBe(`${type}Response`)
        // Chunk and SOC POSTs only: a tag is not a chunk.
        const posts = fetchSpy.mock.calls.filter(
          ([url, init]) =>
            init?.method === "POST" && /\/(chunks|soc\/)/.test(String(url)),
        ).length
        expect(posts).toBeGreaterThan(0)
        expect(answer.stampedChunks).toBe(posts)
      })
    })

    it("routes to the gateway in subsidised mode", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})

      await expect(uploadTarget()).resolves.toEqual({
        mode: "subsidised",
        gatewayUrl: GATEWAY_URL,
      })
    })

    it("routes a failed stamper to the gateway, as the dApp was told", async () => {
      await identify(GATEWAY_URL)
      setAccountState({ postageBatchId: BATCH_ID, signerKey: SIGNER_KEY })

      expect(connectionInfo().uploadMode).toBe("subsidised")
      await expect(uploadTarget()).resolves.toEqual({
        mode: "subsidised",
        gatewayUrl: GATEWAY_URL,
      })
    })

    it("refuses rather than silently subsidising when no gateway was given", async () => {
      await identify()
      setAccountState({ postageBatchId: BATCH_ID, signerKey: SIGNER_KEY })

      await expect(uploadTarget()).rejects.toMatchObject({
        code: "not-authenticated",
        message: expect.stringContaining("Stamper not initialized"),
      })
    })

    // `initializeStamper` awaits the account lookup before it builds anything,
    // and the stamp is already set while it does: the window in which an
    // upload sees a stamp and no stamper.
    it("routes to the gateway while the stamper is still being built, and after it fails", async () => {
      await identify(GATEWAY_URL)
      setAccountState({ postageBatchId: BATCH_ID, signerKey: SIGNER_KEY })
      let finishLookup: ((account: undefined) => void) | undefined
      vi.spyOn(internals(proxy), "lookupAccountForApp").mockImplementation(
        () =>
          new Promise((resolve) => {
            finishLookup = resolve
          }),
      )

      const init = internals(proxy).initializeStamper(
        internals(proxy).drive!,
        STAMP_DEPTH,
      )
      await vi.waitFor(() => expect(finishLookup).toBeDefined())

      expect(connectionInfo().uploadMode).toBe("subsidised")
      await expect(uploadTarget()).resolves.toEqual({
        mode: "subsidised",
        gatewayUrl: GATEWAY_URL,
      })

      // The lookup finds no account, so the init gives up without a stamper.
      finishLookup!(undefined)
      await init

      expect(internals(proxy).drive?.stamper).toBeUndefined()
      expect(connectionInfo().uploadMode).toBe("subsidised")
      await expect(uploadTarget()).resolves.toEqual({
        mode: "subsidised",
        gatewayUrl: GATEWAY_URL,
      })
    })
  })

  // An expired drive, or one whose record says the node cannot use it, still
  // resolves and still builds a stamper. The gateway is the fallback for it
  // as for no stamp at all; without one, the refusal is what the dApp hears.
  describe.each(REFUSED_DRIVES)(
    "a drive refused as $reason",
    ({ reason, lifetime }) => {
      it("falls back to the gateway, in what the dApp is told and where the upload goes", async () => {
        await identify(GATEWAY_URL)
        setAccountState({
          postageBatchId: BATCH_ID,
          signerKey: SIGNER_KEY,
          stamper: true,
          stampLifetime: lifetime(),
        })

        expect(connectionInfo()).toMatchObject({
          canUpload: true,
          uploadMode: "subsidised",
          uploadUnavailableReason: undefined,
        })
        await expect(uploadTarget()).resolves.toEqual({
          mode: "subsidised",
          gatewayUrl: GATEWAY_URL,
        })
      })

      it("is refused with that reason when there is no gateway", async () => {
        await identify()
        setAccountState({
          postageBatchId: BATCH_ID,
          signerKey: SIGNER_KEY,
          stamper: true,
          stampLifetime: lifetime(),
        })

        expect(connectionInfo()).toMatchObject({
          canUpload: false,
          uploadMode: "unavailable",
          uploadUnavailableReason: reason,
        })
        await expect(uploadTarget()).rejects.toMatchObject({
          code: "upload-unavailable",
          reason,
        })
      })
    },
  )

  describe("abortRequest", () => {
    /** Several leaves, so a stopped upload shows as chunks never sent. */
    const MULTI_CHUNK_SIZE = 4096 * 3 + 1

    const send = (data: Record<string, unknown>) =>
      messageListener({
        data,
        origin: PARENT_ORIGIN,
        source: parentWindow,
      } as unknown as MessageEvent)

    const upload = (requestId: string) =>
      send({
        type: "uploadData",
        requestId,
        data: new Uint8Array(MULTI_CHUNK_SIZE),
        options: {},
      })

    const gatewayHangsUntilAborted = () =>
      vi.spyOn(globalThis, "fetch").mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            )
          }),
      )

    it("aborts the Bee request in flight and sends no further chunk", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      const fetchSpy = gatewayHangsUntilAborted()
      const handled = upload("u1")
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))

      await send({ type: "abortRequest", requestId: "u1" })
      await handled

      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it("leaves every other request running", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      const fetchSpy = gatewayHangsUntilAborted()
      const first = upload("u1")
      const second = upload("u2")
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      const signals = fetchSpy.mock.calls.map(([, init]) => init?.signal)

      await send({ type: "abortRequest", requestId: "u1" })
      await first

      expect(signals.map((signal) => signal?.aborted)).toEqual([true, false])

      await send({ type: "abortRequest", requestId: "u2" })
      await second
    })

    it("answers nothing for a write it aborted", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      const fetchSpy = gatewayHangsUntilAborted()
      const handled = upload("u1")
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
      parentWindow.postMessage.mockClear()

      await send({ type: "abortRequest", requestId: "u1" })
      await handled

      expect(parentWindow.postMessage).not.toHaveBeenCalled()
    })

    it("ignores a request it does not know", async () => {
      await identify(GATEWAY_URL)
      parentWindow.postMessage.mockClear()

      await send({ type: "abortRequest", requestId: "unknown" })

      expect(parentWindow.postMessage).not.toHaveBeenCalled()
    })

    it("forgets a request once it is handled", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(JSON.stringify({ reference: "ab".repeat(32) })),
      )

      await upload("u1")

      expect(internals(proxy).inFlightRequests.size).toBe(0)
    })

    // As with the counter: a handler that left the signal behind would finish
    // a write its caller has already seen rejected.
    it.each<[string, Record<string, unknown>]>([
      ...WRITES,
      [
        "actUploadData",
        { data: new Uint8Array(16), grantees: [], options: {} },
      ],
    ])(
      "%s sends every chunk with the request's signal",
      async (type, fields) => {
        await identify(GATEWAY_URL)
        setAccountState({})
        const sentWithIt: boolean[] = []
        vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
          if (init?.method === "POST" && /\/(chunks|soc\/)/.test(String(url))) {
            sentWithIt.push(
              init.signal ===
                internals(proxy).inFlightRequests.get("w1")?.signal,
            )
          }
          return new Response(JSON.stringify({ reference: "ab".repeat(32) }))
        })

        await send({ type, requestId: "w1", ...fields })

        expect(sentWithIt.length).toBeGreaterThan(0)
        expect(sentWithIt).not.toContain(false)
      },
    )

    describe("a sequential feed write aborted during its index lookup", () => {
      const FEED_WRITES: [string, Record<string, unknown>][] = [
        [
          "seqFeedUploadPayload",
          { topic: ID, data: new Uint8Array(16), options: {} },
        ],
        [
          "seqFeedUploadRawPayload",
          { topic: ID, data: new Uint8Array(16), options: {} },
        ],
        ["seqFeedUploadReference", { topic: ID, reference: REF, options: {} }],
      ]

      /** Index 0 exists; the read of index 1 hangs until the request aborts. */
      function feedHangsAtSecondIndex() {
        let reads = 0
        const download = vi.fn(
          (
            _address: string,
            _options: unknown,
            { signal }: { signal: AbortSignal },
          ) =>
            new Promise<Uint8Array>((resolve, reject) => {
              const refuse = () => reject(new Error("Request aborted"))
              if (signal.aborted) return refuse()
              reads++
              if (reads === 1) return resolve(new Uint8Array(32))
              signal.addEventListener("abort", refuse)
            }),
        )
        Object.assign(internals(proxy).bee, { chunk: { download } })
        return download
      }

      it.each(FEED_WRITES)("%s writes nothing", async (type, fields) => {
        await identify(GATEWAY_URL)
        setAccountState({})
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(
            async () =>
              new Response(JSON.stringify({ reference: "ab".repeat(32) })),
          )
        const download = feedHangsAtSecondIndex()
        const handled = send({ type, requestId: "f1", ...fields })
        await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2))

        await send({ type: "abortRequest", requestId: "f1" })
        await handled

        expect(fetchSpy).not.toHaveBeenCalled()
      })

      it("does not queue for the write lock", async () => {
        await identify()
        setAccountState({
          postageBatchId: BATCH_ID,
          signerKey: SIGNER_KEY,
          stamper: true,
        })
        const withWrite = vi.fn()
        Object.assign(internals(proxy).drive!.coordinator!, { withWrite })
        const download = feedHangsAtSecondIndex()
        const [type, fields] = FEED_WRITES[0]
        const handled = send({ type, requestId: "f1", ...fields })
        await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2))

        await send({ type: "abortRequest", requestId: "f1" })
        await handled

        expect(withWrite).not.toHaveBeenCalled()
      })
    })
  })

  // Bee defers a stream's chunks exactly when the stream has a tag, and has
  // no pinning on it.
  describe("a WebSocket upload with the user's own stamp", () => {
    const TAG_UID = 42
    const CALLER_TAG = 7

    /** Opens at once and acknowledges every chunk it is sent. */
    class AckingWebSocket {
      static readonly OPEN = 1
      static readonly CLOSED = 3
      /** The URL of every stream opened, in order. */
      static opened: string[] = []
      readyState = 0
      binaryType = ""
      onopen: (() => void) | undefined
      onmessage: (() => void) | undefined
      onclose: (() => void) | undefined

      constructor(readonly url: string) {
        AckingWebSocket.opened.push(url)
        queueMicrotask(() => {
          this.readyState = AckingWebSocket.OPEN
          this.onopen?.()
        })
      }

      send(): void {
        queueMicrotask(() => this.onmessage?.())
      }

      close(): void {
        this.readyState = AckingWebSocket.CLOSED
        this.onclose?.()
      }
    }

    const send = (data: Record<string, unknown>) =>
      messageListener({
        data,
        origin: PARENT_ORIGIN,
        source: parentWindow,
      } as unknown as MessageEvent)

    const answer = () =>
      parentWindow.postMessage.mock.calls
        .map(([message]) => message)
        .find((message) => message?.requestId === "w1")

    /** A user-stamp session whose writes run against a mock Bee. */
    async function userStampSession() {
      await identify()
      setAccountState({
        postageBatchId: BATCH_ID,
        signerKey: SIGNER_KEY,
        stamper: true,
      })
      vi.stubGlobal("WebSocket", AckingWebSocket)
      AckingWebSocket.opened = []
      const withWrite = vi.fn(
        (operation: (target: UploadTarget) => Promise<unknown>) =>
          operation({
            mode: "stamper",
            bee: new MockBee(),
            stamper: createMockStamper(),
          }),
      )
      Object.assign(internals(proxy).drive!.coordinator!, { withWrite })
      const tagCreate = vi.fn(async () => ({ uid: TAG_UID }))
      Object.assign(internals(proxy).bee, { tag: { create: tagCreate } })
      return { withWrite, tagCreate }
    }

    const fileUpload = (options: Record<string, unknown>) => ({
      type: "uploadFile",
      requestId: "w1",
      data: new Uint8Array(16),
      name: "a.txt",
      options,
      useWebSocket: true,
    })

    it("creates no tag for a direct file upload, and reports none", async () => {
      const { tagCreate } = await userStampSession()

      await send(fileUpload({}))

      expect(answer()).toMatchObject({ type: "uploadFileResponse" })
      expect(answer().tagUid).toBeUndefined()
      expect(tagCreate).not.toHaveBeenCalled()
    })

    it("sends an ACT upload's content over the stream", async () => {
      await userStampSession()

      await send({ ...fileUpload({}), type: "actUploadData", grantees: [] })

      expect(answer()).toMatchObject({ type: "actUploadDataResponse" })
      expect(AckingWebSocket.opened).not.toHaveLength(0)
    })

    it("tags a deferred file upload", async () => {
      await userStampSession()

      await send(fileUpload({ deferred: true }))

      expect(answer()).toMatchObject({
        type: "uploadFileResponse",
        tagUid: TAG_UID,
      })
    })

    it.each([
      {
        title: "an explicit tag without deferred",
        options: { tag: CALLER_TAG },
      },
      { title: "pin", options: { pin: true, deferred: true } },
    ])(
      "refuses $title before taking the write lock or a tag",
      async ({ options }) => {
        for (const type of ["uploadData", "uploadFile", "actUploadData"]) {
          parentWindow.postMessage.mockClear()
          const { withWrite, tagCreate } = await userStampSession()

          await send({ ...fileUpload(options), type, grantees: [] })

          expect(answer()).toMatchObject({
            type: "error",
            code: "invalid-request",
          })
          expect(withWrite).not.toHaveBeenCalled()
          expect(tagCreate).not.toHaveBeenCalled()
        }
      },
    )

    it("refuses what the stream cannot honour ahead of a session that cannot upload", async () => {
      for (const type of ["uploadData", "uploadFile", "actUploadData"]) {
        parentWindow.postMessage.mockClear()
        await identify()

        await send({
          ...fileUpload({ pin: true, deferred: true }),
          type,
          grantees: [],
        })

        expect(answer()).toMatchObject({
          type: "error",
          code: "invalid-request",
        })
      }
    })

    // The gateway stamps the chunks itself and takes no stream, so neither a
    // pin nor a tag conflicts with anything there.
    it("accepts in subsidised mode what only the stream would refuse", async () => {
      for (const type of ["uploadData", "uploadFile", "actUploadData"]) {
        parentWindow.postMessage.mockClear()
        await identify(GATEWAY_URL)
        setAccountState({})
        vi.spyOn(globalThis, "fetch").mockImplementation(
          async () =>
            new Response(JSON.stringify({ reference: "ab".repeat(32) })),
        )

        await send({
          ...fileUpload({ pin: true, tag: CALLER_TAG }),
          type,
          grantees: [],
        })

        await vi.waitFor(() => expect(answer()).toBeDefined())
        expect(answer()).toMatchObject({ type: `${type}Response` })
      }
    })
  })

  describe("a custom Bee node drops the dApp's gateway", () => {
    it("drops it at parentIdentify when the node is already custom", async () => {
      setNetworkSettings(CUSTOM_BEE_URL)
      fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

      await identify(GATEWAY_URL)
      setAccountState({})

      expect(connectionInfo()).toMatchObject({
        canUpload: false,
        uploadMode: "unavailable",
      })
    })

    it("drops it mid-session when the node changes", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      expect(connectionInfo().uploadMode).toBe("subsidised")

      setNetworkSettings(CUSTOM_BEE_URL)
      fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

      expect(connectionInfo().uploadMode).toBe("unavailable")
      expect(internals(proxy).bee.url).toBe(clientUrl(CUSTOM_BEE_URL))
    })

    // Documented one-way door: going back to the default node does NOT bring
    // the gateway back — that needs a fresh parentIdentify (a dApp reload).
    it("does not bring it back when the node returns to the default", async () => {
      await identify(GATEWAY_URL)
      setAccountState({})
      setNetworkSettings(CUSTOM_BEE_URL)
      fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

      setNetworkSettings(DEFAULT_BEE_NODE_URL)
      fireStorage(STORAGE_KEY_NETWORK_SETTINGS)

      expect(connectionInfo().uploadMode).toBe("unavailable")
      expect(internals(proxy).bee.url).toBe(clientUrl(DEFAULT_BEE_NODE_URL))
    })
  })

  // Downloads have to come from the same place the uploads went, or a dApp
  // reads back a 404 for the chunk it just wrote.
  it("points the Bee client at the gateway in subsidised mode", async () => {
    await identify(GATEWAY_URL)

    expect(internals(proxy).bee.url).toBe(clientUrl(GATEWAY_URL))
  })
})

// A change scheduled in one session is that session's: ending it must not
// leave the next session's first announce running as a change, which skips
// the announce-once gate and sends a delta of the new session's account.
describe("SwarmIdProxy publish scheduling across sessions", () => {
  type PublishInternals = {
    schedulePublish: (reason: "acquired" | "change") => void
    runAccountStatePublish: (reason: "acquired" | "change") => Promise<void>
    clearAuthData: () => void
    parentOrigin?: string
  }

  beforeEach(() => {
    vi.restoreAllMocks()
    const store = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      parent: { postMessage: vi.fn() },
      location: { origin: "https://id.example.com", pathname: "/proxy" },
    })
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("runs the next session's announce as an announce", async () => {
    const internal = new SwarmIdProxy() as unknown as PublishInternals
    // A session is bound to a parent; without one there is none to end.
    internal.parentOrigin = "https://app.example.com"
    const run = vi
      .spyOn(internal, "runAccountStatePublish")
      .mockResolvedValue(undefined)

    internal.schedulePublish("change")
    internal.clearAuthData()
    internal.schedulePublish("acquired")
    await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS)

    expect(run.mock.calls).toEqual([["acquired"]])
  })
})
