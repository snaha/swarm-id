// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * The wallet picker for securing and unlocking an account: it offers only wallets
 * whose message signature can be reproduced. Injected wallets reach only browsers
 * a wallet ships an extension for; Coinbase and WalletConnect need nothing
 * installed, so they are offered everywhere.
 */
import coinbaseModule from '@web3-onboard/coinbase'
import Onboard, { type WalletState } from '@web3-onboard/core'
import injectedModule from '@web3-onboard/injected-wallets'
import walletConnectModule from '@web3-onboard/walletconnect'
import { arbitrum, base, gnosis, mainnet, optimism, polygon } from 'viem/chains'

import { SWARM_MARK_SVG } from '$ui/components/swarm-mark'
import { walletConnectOptions } from '$ui/crypto/wallet-connect'

import { forgetCoinbaseSmartWallet } from './coinbase-signer'

/** The identity UI's `WALLET_CHAINS` (`payment-rail.ts`). Signing a message needs none in particular. */
const CHAINS = [mainnet, base, arbitrum, optimism, polygon, gnosis]
const HEX_RADIX = 16

const walletConnect = walletConnectOptions(
  import.meta.env.PUBLIC_WALLETCONNECT_PROJECT_ID,
  window.location.origin,
  CHAINS,
)

const onboard = Onboard({
  wallets: [
    injectedModule(),
    // `eoaOnly` leaves out Coinbase Smart Wallet, whose ERC-1271 signature cannot
    // be reproduced into a key. `reloadOnDisconnect` is deprecated and passed
    // only to silence the warning its default logs on every connect.
    coinbaseModule({ reloadOnDisconnect: false, supportedWalletType: 'eoaOnly' }),
    ...(walletConnect ? [walletConnectModule(walletConnect)] : []),
  ],
  chains: CHAINS.map((chain) => ({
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

/** Show the picker and connect what is picked. Empty when it is closed instead. */
export function connectAccessWallet(): Promise<WalletState[]> {
  forgetCoinbaseSmartWallet(localStorage)
  return onboard.connectWallet()
}
