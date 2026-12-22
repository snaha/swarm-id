// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The messages between the identity UI and the wallet app
 * (docs/Wallet-Origin-Isolation.md). The wallet app compiles this file from
 * here, so both ends run one definition: import nothing but `zod`.
 *
 * The app announces itself on the window that embedded or opened it, the
 * identity UI answers with a port, and everything after that goes over the port:
 * one request, then events until the task ends.
 */
import { z } from 'zod'

const MAX_TEXT_LENGTH = 2000

/** App → identity UI, on the window. Carries nothing, so it is posted to any origin. */
export const WalletReadySchema = z.object({ type: z.literal('wallet-ready') })

/** Identity UI → app, on the window, with the port attached. */
export const WalletConnectPortSchema = z.object({ type: z.literal('wallet-port') })

/** Connect a wallet and sign `message`. Enrolling may ask for the signature twice. */
export const SignAccessSchema = z.object({
  type: z.literal('sign-access'),
  mode: z.enum(['enroll', 'unlock']),
  message: z.string().min(1).max(MAX_TEXT_LENGTH),
})

/** Identity UI → app, on the port. */
export const WalletRequestSchema = z.discriminatedUnion('type', [SignAccessSchema])

/** Schemes a browser runs or renders itself, and Android's, which names any activity. */
const WEB_SCHEMES: ReadonlySet<string> = new Set([
  'about',
  'blob',
  'data',
  'file',
  'filesystem',
  'http',
  'https',
  'intent',
  'javascript',
  'vbscript',
  'view-source',
])
/** `<scheme>://wc?…`, the form of every WalletConnect link into a wallet app. */
const WALLET_LINK = /^([a-z][a-z0-9+.-]*):\/\/(?:[^?#\s]*\/)?wc\?\S*$/i

/** Whether `url` is a WalletConnect link that opens an installed wallet, and nothing else. */
export function isWalletAppLink(url: string): boolean {
  const scheme = WALLET_LINK.exec(url)?.[1]
  return scheme !== undefined && !WEB_SCHEMES.has(scheme.toLowerCase())
}

/** App → identity UI, on the port. */
export const WalletEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('signed'),
    walletAddress: z.string().max(MAX_TEXT_LENGTH),
    signature: z.string().max(MAX_TEXT_LENGTH),
  }),
  z.object({ type: z.literal('failed'), message: z.string().max(MAX_TEXT_LENGTH).optional() }),
  /** Whether the app is drawing something to click, so clicks should reach it. */
  z.object({ type: z.literal('interactive'), interactive: z.boolean() }),
  /** Open a wallet app from the top-level page: iOS drops the link from a frame. */
  z.object({
    type: z.literal('open-app'),
    url: z.string().max(MAX_TEXT_LENGTH).refine(isWalletAppLink),
  }),
])

export type SignAccessRequest = z.infer<typeof SignAccessSchema>
export type WalletRequest = z.infer<typeof WalletRequestSchema>
export type WalletEvent = z.infer<typeof WalletEventSchema>
export type SignedAccess = Omit<Extract<WalletEvent, { type: 'signed' }>, 'type'>
