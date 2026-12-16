// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The messages between the identity UI and the wallet app
 * (docs/Wallet-Origin-Isolation.md). The wallet app compiles this file from
 * here, so both ends run one definition: import nothing but `zod`.
 *
 * The app announces itself on the window that embedded or opened it, the
 * identity UI answers with a port, and everything after that goes over the port:
 * one task, then events until it ends. A payment can be asked to stop.
 *
 * Requests carry public inputs only: no key, seed or account ever crosses.
 */
import { z } from 'zod'

/** An event with a longer text is dropped, so the app clips what a wallet says. */
export const MAX_TEXT_LENGTH = 2000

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

const AddressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
const HttpUrlSchema = z.url({ protocol: /^https?$/ }).max(MAX_TEXT_LENGTH)

/** Connect a wallet and pay `need`: show the cost, take the money, see it arrive. */
export const PaySchema = z.object({
  type: z.literal('pay'),
  need: z.object({
    destination: AddressSchema,
    bzz: z.bigint().nonnegative(),
    xdaiNeeded: z.bigint().nonnegative(),
  }),
  /** The Gnosis endpoint the identity UI will look for the money on. */
  gnosisRpcUrl: HttpUrlSchema,
  /** Absent where the site has no server to ask Relay through. */
  relayQuoteUrl: HttpUrlSchema.optional(),
  theme: z.enum(['light', 'dark']),
  /** The local source chain. A shipped wallet app ignores it. */
  devSourceRpcUrl: HttpUrlSchema.optional(),
})

/** Take the payment screens away. Answered with `cancelled` or `left`. */
export const CancelSchema = z.object({ type: z.literal('cancel') })

/** Identity UI → app, on the port. */
export const WalletRequestSchema = z.discriminatedUnion('type', [
  SignAccessSchema,
  PaySchema,
  CancelSchema,
])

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
  /**
   * The payment arrived, as far as the app can tell. `input` is the asset it was
   * made in: a hint, never a reason to spend.
   */
  z.object({ type: z.literal('paid'), input: z.enum(['xdai', 'wxdai', 'usdc', 'bzz']) }),
  /** Nothing is with the wallet, and the user is done paying. */
  z.object({ type: z.literal('cancelled') }),
  /** Nothing is with the wallet, and the user wants to choose another method. */
  z.object({ type: z.literal('back') }),
  /** Whether the wallet holds a transaction that can no longer be withdrawn. */
  z.object({ type: z.literal('paying'), paying: z.boolean() }),
  /** The screens are gone while the wallet holds a transaction; its outcome follows. */
  z.object({ type: z.literal('left') }),
  /** Sent, but not seen to arrive in time. It may still. */
  z.object({ type: z.literal('unconfirmed'), message: z.string().max(MAX_TEXT_LENGTH) }),
])

export type SignAccessRequest = z.infer<typeof SignAccessSchema>
export type PayRequest = z.infer<typeof PaySchema>
export type WalletRequest = z.infer<typeof WalletRequestSchema>
export type WalletEvent = z.infer<typeof WalletEventSchema>
export type SignedAccess = Omit<Extract<WalletEvent, { type: 'signed' }>, 'type'>
