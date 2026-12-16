// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The wallet picker. One per page, since a page runs one task. Injected wallets reach only browsers
 * a wallet ships an extension for; Coinbase and WalletConnect need nothing
 * installed, so they are offered everywhere.
 */
import coinbaseModule from '@web3-onboard/coinbase'
import Onboard, { type WalletState } from '@web3-onboard/core'
import injectedModule from '@web3-onboard/injected-wallets'
import walletConnectModule from '@web3-onboard/walletconnect'
import type { Chain } from 'viem'

import { SWARM_MARK_SVG } from '$ui/components/swarm-mark'

import { forgetCoinbaseSmartWallet } from './coinbase-signer'
import { WALLET_CHAINS } from './payment/payment-rail'
import { walletConnectOptions } from './wallet-connect'

const HEX_RADIX = 16

export type Onboard = ReturnType<typeof Onboard>

/**
 * Which Coinbase wallets to offer. A Smart Wallet can pay, but its ERC-1271
 * signature cannot be reproduced into a key, so it cannot secure an account.
 */
type CoinbaseWallets = 'all' | 'eoaOnly'

/**
 * @param chains every chain a wallet may be asked to sign on, each id once:
 *   onboard reports any other as unsupported, and throws on a duplicate.
 */
function createOnboard(coinbaseWallets: CoinbaseWallets, chains: Chain[]): Onboard {
  const walletConnect = walletConnectOptions(
    import.meta.env.PUBLIC_WALLETCONNECT_PROJECT_ID,
    window.location.origin,
    chains,
  )
  return Onboard({
    wallets: [
      injectedModule(),
      // `reloadOnDisconnect` is deprecated and passed only to silence the warning
      // its default logs on every connect.
      coinbaseModule({ reloadOnDisconnect: false, supportedWalletType: coinbaseWallets }),
      ...(walletConnect ? [walletConnectModule(walletConnect)] : []),
    ],
    chains: chains.map((chain) => ({
      id: `0x${chain.id.toString(HEX_RADIX)}`,
      token: chain.nativeCurrency.symbol,
      label: chain.name,
      rpcUrl: chain.rpcUrls.default.http[0],
    })),
    appMetadata: {
      name: 'Swarm ID',
      description: 'The identity system for Swarm',
      // Markup, since onboard renders it inline; WalletConnect sends `logo` to the
      // wallet, which takes only a URL.
      icon: SWARM_MARK_SVG,
      logo: `${window.location.origin}${import.meta.env.BASE_URL}favicon.png`,
      recommendedInjectedWallets: [
        { name: 'Coinbase', url: 'https://wallet.coinbase.com/' },
        { name: 'MetaMask', url: 'https://metamask.io' },
      ],
    },
    connect: { showSidebar: false },
    accountCenter: { desktop: { enabled: false }, mobile: { enabled: false } },
  })
}

/** The picker a payment is made from: any wallet, on the chains it may sign on. */
export function paymentOnboard(devChains: Chain[]): Onboard {
  return createOnboard('all', [...WALLET_CHAINS, ...devChains])
}

/**
 * Show the picker for securing or unlocking an account, and connect what is
 * picked: only wallets whose signature can be reproduced. Empty when it is
 * closed instead.
 */
export function connectAccessWallet(): Promise<WalletState[]> {
  // Before the Coinbase module is built: a Smart Wallet that paid here is remembered.
  forgetCoinbaseSmartWallet(localStorage)
  return createOnboard('eoaOnly', WALLET_CHAINS).connectWallet()
}
