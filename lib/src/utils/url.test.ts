// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "vitest"
import { buildAuthUrl } from "./url"

describe("buildAuthUrl", () => {
  it("should build URL with origin only", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
    )

    expect(url).toBe(
      "https://swarm-id.example.com/connect#origin=https%3A%2F%2Fmyapp.example.com",
    )
  })

  it("should build URL with origin and minimal metadata", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      {
        name: "Test App",
      },
    )

    expect(url).toBe(
      "https://swarm-id.example.com/connect#origin=https%3A%2F%2Fmyapp.example.com&appName=Test+App",
    )
  })

  it("should build URL with origin and full metadata", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      {
        name: "Test App",
        description: "A test application",
        icon: "data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTYiIGhlaWdodD0iMTYiPjwvc3ZnPg==",
      },
    )

    const expectedUrl =
      "https://swarm-id.example.com/connect#origin=https%3A%2F%2Fmyapp.example.com&appName=Test+App&appDescription=A+test+application&appIcon=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB3aWR0aD0iMTYiIGhlaWdodD0iMTYiPjwvc3ZnPg%3D%3D"
    expect(url).toBe(expectedUrl)
  })

  it("should properly encode URL parameters", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://my-app.example.com/path?query=value",
      {
        name: "My App & Co.",
        description: "An app with special chars: äöü",
      },
    )

    expect(url).toContain(
      "origin=https%3A%2F%2Fmy-app.example.com%2Fpath%3Fquery%3Dvalue",
    )
    expect(url).toContain("appName=My+App+%26+Co.")
    expect(url).toContain(
      "appDescription=An+app+with+special+chars%3A+%C3%A4%C3%B6%C3%BC",
    )
  })

  it("should handle empty description and icon", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      {
        name: "Test App",
        description: "",
        icon: "",
      },
    )

    // URLSearchParams omits empty strings, so only origin and appName should be included
    expect(url).toBe(
      "https://swarm-id.example.com/connect#origin=https%3A%2F%2Fmyapp.example.com&appName=Test+App",
    )
  })

  it("carries the permissions request as JSON (#862)", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      undefined,
      {
        permissions: {
          drives: [{ kind: "scratch", description: "For calls" }],
        },
      },
    )
    const params = new URLSearchParams(url.split("#")[1])
    expect(JSON.parse(params.get("permissions")!)).toEqual({
      drives: [{ kind: "scratch", description: "For calls" }],
    })
  })

  it("says when the app offers storage of its own (#1009), and nothing when it does not", () => {
    const offered = buildAuthUrl(
      "https://id.example.com",
      "https://app.example.com",
      undefined,
      {
        appStorage: true,
      },
    )
    expect(new URLSearchParams(offered.split("#")[1]).get("appStorage")).toBe(
      "1",
    )
    const none = buildAuthUrl(
      "https://id.example.com",
      "https://app.example.com",
      undefined,
      {
        appStorage: false,
      },
    )
    expect(new URLSearchParams(none.split("#")[1]).has("appStorage")).toBe(
      false,
    )
  })

  // #711: a request for more opens the permissions page for the session's
  // account; a parent-opened popup for a partitioned session is marked so.
  it("opens the permissions page for an account, marked for the bus when the page opened it", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      undefined,
      { permissions: { drives: [{ kind: "scratch" }] }, permissionsFor: "ab" },
    )
    expect(url).toContain("https://swarm-id.example.com/permissions#")
    const params = new URLSearchParams(url.split("#")[1])
    expect(params.get("account")).toBe("ab")
    expect(params.get("handover")).toBeNull()

    const viaBus = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      undefined,
      { permissions: {}, permissionsFor: "ab", handOverViaBus: true },
    )
    expect(new URLSearchParams(viaBus.split("#")[1]).get("handover")).toBe(
      "bus",
    )
  })

  it("should include challenge when provided", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      { name: "Test App" },
      { challenge: "test-challenge-123" },
    )

    expect(url).toContain("challenge=test-challenge-123")
  })

  it("should not include challenge when not provided", () => {
    const url = buildAuthUrl(
      "https://swarm-id.example.com",
      "https://myapp.example.com",
      { name: "Test App" },
    )

    expect(url).not.toContain("challenge")
  })
})
