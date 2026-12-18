// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest"

import {
  ButtonConfigSchema,
  DownloadOptionsSchema,
  IframeToParentMessageSchema,
  ParentToIframeMessageSchema,
  PermissionsSchema,
} from "./types"
import type { UploadFilesOptions } from "./types"

const REFERENCE = "a".repeat(64)

describe("UploadFilesOptions", () => {
  it("takes a redundancy level, as the folder upload does (#307)", () => {
    // A compile-time check: tsc refuses the literal without the key
    const options: UploadFilesOptions = { redundancyLevel: 1 }
    expect(options.redundancyLevel).toBe(1)
  })
})

describe("redundancyLevel at the message boundary (#307)", () => {
  const OUT_OF_RANGE = 5
  const messages = [
    { type: "uploadData", data: new Uint8Array(1), options: {} },
    { type: "getDriveCapacity" },
    { type: "fitProbability", bytes: 1 },
  ]

  for (const message of messages) {
    const withLevel = (redundancyLevel: number) =>
      "options" in message
        ? { ...message, requestId: "r", options: { redundancyLevel } }
        : { ...message, requestId: "r", redundancyLevel }

    it(`${message.type} takes level 4 and refuses level 5`, () => {
      expect(ParentToIframeMessageSchema.safeParse(withLevel(4)).success).toBe(
        true,
      )
      expect(
        ParentToIframeMessageSchema.safeParse(withLevel(OUT_OF_RANGE)).success,
      ).toBe(false)
    })
  }
})

describe("DownloadOptionsSchema (#420)", () => {
  it("accepts plain non-ACT options", () => {
    const options = { timeoutMs: 5000 }

    const parsed = DownloadOptionsSchema.parse(options)

    expect(parsed).toEqual(options)
  })

  it("accepts an empty options object", () => {
    expect(DownloadOptionsSchema.parse({})).toEqual({})
  })

  it("accepts omitted options", () => {
    expect(DownloadOptionsSchema.parse(undefined)).toBeUndefined()
  })

  it("round-trips the full ACT option set", () => {
    const options = {
      redundancyStrategy: 1 as const,
      fallback: true,
      timeoutMs: 5000,
      actPublisher: "02".padEnd(66, "ab"),
      actHistoryAddress: REFERENCE,
      actTimestamp: 1,
    }

    const parsed = DownloadOptionsSchema.parse(options)

    expect(parsed).toEqual(options)
  })
})

describe("download messages with plain options (#420)", () => {
  const messages = [
    { type: "downloadData", requestId: "r1", reference: REFERENCE },
    { type: "downloadFile", requestId: "r2", reference: REFERENCE },
    { type: "downloadChunk", requestId: "r3", reference: REFERENCE },
  ]

  it.each(messages)("$type validates with non-ACT options", (message) => {
    const parsed = ParentToIframeMessageSchema.parse({
      ...message,
      options: { timeoutMs: 5000 },
    })

    expect(parsed).toMatchObject({
      type: message.type,
      options: { timeoutMs: 5000 },
    })
  })
})

describe("connectionInfoChanged forward compatibility (#642)", () => {
  const MESSAGE = {
    type: "connectionInfoChanged" as const,
    canUpload: false,
    uploadMode: "unavailable" as const,
  }

  it("drops an unknown uploadUnavailableReason rather than the whole snapshot", () => {
    // An older proxy (#616–#642) can emit a value this lib does not know.
    // Hard-parsing the enum would fail the message, and the client drops a
    // message it cannot parse — if it is the first one after `proxyReady`,
    // `initialize()` then rejects on its timeout and the dApp never starts.
    const parsed = IframeToParentMessageSchema.parse({
      ...MESSAGE,
      uploadUnavailableReason: "download-only",
    })

    expect(parsed).toMatchObject({
      type: "connectionInfoChanged",
      canUpload: false,
    })
    expect(
      (parsed as { uploadUnavailableReason?: string }).uploadUnavailableReason,
    ).toBeUndefined()
  })

  it("still carries a reason it knows", () => {
    const parsed = IframeToParentMessageSchema.parse({
      ...MESSAGE,
      uploadUnavailableReason: "stamper-failed",
    })

    expect(parsed).toMatchObject({ uploadUnavailableReason: "stamper-failed" })
  })
})

describe("connectionInfoChanged identity (#230)", () => {
  // Wire-valid shapes: bare hex, no 0x prefix.
  const IDENTITY = {
    id: "4".repeat(40),
    name: "carol",
    address: "4".repeat(40),
    publicKey: "02" + "ef".repeat(32),
  }
  const MESSAGE = {
    type: "connectionInfoChanged" as const,
    canUpload: true,
    uploadMode: "user-stamp" as const,
    identity: IDENTITY,
  }

  it("accepts an identity carrying an avatar", () => {
    expect(() =>
      IframeToParentMessageSchema.parse({
        ...MESSAGE,
        identity: {
          ...IDENTITY,
          avatar: { source: "generated", url: "data:image/svg+xml,%3Csvg%3E" },
        },
      }),
    ).not.toThrow()
  })

  it("carries the sharing key, and still parses without it (#519)", () => {
    const avatar = { source: "generated", url: "data:image/svg+xml,%3Csvg%3E" }
    const parsed = IframeToParentMessageSchema.parse({
      ...MESSAGE,
      identity: {
        ...IDENTITY,
        avatar,
        sharingPublicKey: "03" + "ab".repeat(32),
      },
    })
    expect(parsed).toMatchObject({
      identity: { sharingPublicKey: "03" + "ab".repeat(32) },
    })
    // A proxy deployed before the field still speaks to this lib
    expect(() =>
      IframeToParentMessageSchema.parse({
        ...MESSAGE,
        identity: { ...IDENTITY, avatar },
      }),
    ).not.toThrow()
  })

  it("rejects an identity with no avatar", () => {
    // Every identity has an avatar; the proxy is the only writer and always
    // sends one, so a message without it is malformed rather than legacy.
    expect(() => IframeToParentMessageSchema.parse(MESSAGE)).toThrow()
  })
})

describe("ButtonConfigSchema typography (#779)", () => {
  const TYPOGRAPHY = {
    fontFamily: "Inter, system-ui, sans-serif",
    fontSize: "18px",
    fontWeight: "300",
  }

  it("accepts the typography fields", () => {
    expect(ButtonConfigSchema.parse(TYPOGRAPHY)).toEqual(TYPOGRAPHY)
  })

  it("accepts a numeric fontWeight, which is how CSS weights are written", () => {
    // A TypeScript caller is stopped at compile time; a plain-JS one would
    // otherwise reach `sendMessage` and fail as "Invalid message format".
    expect(ButtonConfigSchema.parse({ fontWeight: 500 })).toEqual({
      fontWeight: 500,
    })
  })

  it("leaves them optional", () => {
    expect(ButtonConfigSchema.parse({ color: "white" })).toEqual({
      color: "white",
    })
  })

  it("carries them to the iframe on parentIdentify rather than stripping them", () => {
    const parsed = ParentToIframeMessageSchema.parse({
      type: "parentIdentify",
      requestId: "r1",
      metadata: { name: "Test App" },
      buttonConfig: { connectText: "Connect", ...TYPOGRAPHY },
    })

    expect(parsed).toMatchObject({ buttonConfig: TYPOGRAPHY })
  })
})

describe("PermissionsSchema switch requests (#1031)", () => {
  const MAX = 120

  it("takes true, an empty object, or a description of up to 120 characters", () => {
    expect(PermissionsSchema.safeParse({ dataSharing: true }).success).toBe(
      true,
    )
    expect(PermissionsSchema.safeParse({ dataSharing: {} }).success).toBe(true)
    expect(
      PermissionsSchema.safeParse({
        writeAccess: { description: "a".repeat(MAX) },
      }).success,
    ).toBe(true)
    expect(
      PermissionsSchema.safeParse({
        writeAccess: { description: "a".repeat(MAX + 1) },
      }).success,
    ).toBe(false)
    expect(PermissionsSchema.safeParse({ dataSharing: false }).success).toBe(
      false,
    )
  })

  it("trims a description, so one of spaces alone is empty", () => {
    expect(
      PermissionsSchema.parse({
        dataSharing: { description: "   " },
        drives: [{ kind: "regular", description: "  To save notes. " }],
      }),
    ).toEqual({
      dataSharing: { description: "" },
      drives: [{ kind: "regular", description: "To save notes." }],
    })
  })
})

describe("ACT messages carry Bee's version-1 references", () => {
  // 81 bytes: the 64-byte sealed reference, its 16-byte nonce, the version byte
  const ACT_REFERENCE = "a".repeat(162)
  const TOO_SHORT = "a".repeat(160)
  const LEGACY_ENCRYPTED_REFERENCE = "a".repeat(128)
  const LEGACY_PLAIN_REFERENCE = "a".repeat(64)
  const PUBLISHER = "02" + "b".repeat(64)

  const downloads = (encryptedReference: string) =>
    ["actDownloadData", "actDownloadDataStream"].map((type) => ({
      type,
      requestId: "r1",
      encryptedReference,
      historyReference: REFERENCE,
      publisherPubKey: PUBLISHER,
    }))

  it("accepts an 81-byte encryptedReference", () => {
    for (const message of downloads(ACT_REFERENCE)) {
      expect(ParentToIframeMessageSchema.safeParse(message).success).toBe(true)
    }
    expect(
      ParentToIframeMessageSchema.safeParse({
        type: "actRevokeGrantees",
        requestId: "r1",
        historyReference: REFERENCE,
        encryptedReference: ACT_REFERENCE,
        revokeGrantees: [PUBLISHER],
      }).success,
    ).toBe(true)
  })

  it("rejects an encryptedReference of 80 bytes", () => {
    for (const message of downloads(TOO_SHORT)) {
      expect(ParentToIframeMessageSchema.safeParse(message).success).toBe(false)
    }
  })

  it("takes only a version-1 encryptedReference to revoke", () => {
    const revoke = (encryptedReference: string) =>
      ParentToIframeMessageSchema.safeParse({
        type: "actRevokeGrantees",
        requestId: "r1",
        historyReference: REFERENCE,
        encryptedReference,
        revokeGrantees: [PUBLISHER],
      }).success

    expect(revoke(ACT_REFERENCE)).toBe(true)
    expect(revoke(LEGACY_ENCRYPTED_REFERENCE)).toBe(false)
    expect(revoke(LEGACY_PLAIN_REFERENCE)).toBe(false)
  })

  it("downloads a legacy reference too", () => {
    for (const message of downloads(LEGACY_ENCRYPTED_REFERENCE)) {
      expect(ParentToIframeMessageSchema.safeParse(message).success).toBe(true)
    }
  })

  it("answers an upload, an add and a revoke with version-1 references only", () => {
    const answers = [
      {
        type: "actUploadDataResponse",
        requestId: "r1",
        encryptedReference: ACT_REFERENCE,
        historyReference: REFERENCE,
        granteeListReference: ACT_REFERENCE,
        publisherPubKey: PUBLISHER,
        actReference: REFERENCE,
        timestamp: 1_700_000_000,
      },
      {
        type: "actAddGranteesResponse",
        requestId: "r1",
        historyReference: REFERENCE,
        granteeListReference: ACT_REFERENCE,
        actReference: REFERENCE,
      },
      {
        type: "actRevokeGranteesResponse",
        requestId: "r1",
        encryptedReference: ACT_REFERENCE,
        historyReference: REFERENCE,
        granteeListReference: ACT_REFERENCE,
        actReference: REFERENCE,
        timestamp: 1_700_000_000,
      },
    ]

    for (const answer of answers) {
      expect(IframeToParentMessageSchema.safeParse(answer).success).toBe(true)
      for (const field of ["encryptedReference", "granteeListReference"]) {
        if (!(field in answer)) continue
        expect(
          IframeToParentMessageSchema.safeParse({
            ...answer,
            [field]: LEGACY_ENCRYPTED_REFERENCE,
          }).success,
        ).toBe(false)
      }
    }
  })

  it("answers an upload with the 81-byte references and the version's timestamp", () => {
    const answer = {
      type: "actUploadDataResponse",
      requestId: "r1",
      encryptedReference: ACT_REFERENCE,
      historyReference: REFERENCE,
      granteeListReference: ACT_REFERENCE,
      publisherPubKey: PUBLISHER,
      actReference: REFERENCE,
      timestamp: 1_700_000_000,
    }

    expect(IframeToParentMessageSchema.parse(answer)).toMatchObject({
      timestamp: 1_700_000_000,
    })
    expect(
      IframeToParentMessageSchema.safeParse({
        ...answer,
        encryptedReference: TOO_SHORT,
      }).success,
    ).toBe(false)
  })

  it("has no beeCompatible upload option", () => {
    const parsed = ParentToIframeMessageSchema.parse({
      type: "actUploadData",
      requestId: "r1",
      data: new Uint8Array(1),
      grantees: [],
      options: { beeCompatible: true },
    })

    expect(parsed).toMatchObject({ type: "actUploadData" })
    expect((parsed as { options?: object }).options).not.toHaveProperty(
      "beeCompatible",
    )
  })
})
