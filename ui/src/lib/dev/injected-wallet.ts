// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * DEV ONLY — the browser's injected wallet, asked directly. Every other wallet
 * is the wallet app's business (`wallet/`).
 */
import { GNOSIS_CHAIN_ID } from '@swarm-id/multichain'

import { LOCAL_SOURCE_CHAIN_ID, localSourceRpcUrl } from '$lib/dev/local-source-chain'
import type { ChainIdentity } from '$lib/payment/chain-client'

interface InjectedProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
}

/** A network as `wallet_addEthereumChain` takes it. */
export interface WalletNetwork {
  chainId: string
  chainName: string
  nativeCurrency: { name: string; symbol: string; decimals: number }
  rpcUrls: string[]
}

const NATIVE_DECIMALS = 18
const HEX_RADIX = 16

function network(id: number, name: string, currency: string, rpcUrl: string): WalletNetwork {
  return {
    chainId: `0x${id.toString(HEX_RADIX)}`,
    chainName: name,
    nativeCurrency: { name: currency, symbol: currency, decimals: NATIVE_DECIMALS },
    rpcUrls: [rpcUrl],
  }
}

/** The networks a payment is made on here, under the names the wallet app gives them. */
export function walletNetworks(kind: ChainIdentity['kind'], gnosisRpcUrl: string): WalletNetwork[] {
  if (kind === 'unsupported') {
    return []
  }
  if (kind === 'mainnet') {
    return [network(GNOSIS_CHAIN_ID, 'Gnosis Chain', 'xDAI', gnosisRpcUrl)]
  }
  return [
    network(GNOSIS_CHAIN_ID, 'Gnosis Chain (fake)', 'xDAI', gnosisRpcUrl),
    network(LOCAL_SOURCE_CHAIN_ID, 'Ethereum Mainnet (fake)', 'ETH', localSourceRpcUrl()),
  ]
}

/** Connect the injected wallet. MetaMask ignores every other request until then. */
export async function connectInjectedWallet(): Promise<string> {
  const address = ((await provider().request({ method: 'eth_requestAccounts' })) as string[])[0]
  if (!address) {
    throw new Error('No wallet connected — select an account and try again.')
  }
  return address
}

/** Offer a network to the injected wallet, which adds it and switches to it. */
export async function addWalletNetwork(target: WalletNetwork): Promise<void> {
  await connectInjectedWallet()
  await provider().request({ method: 'wallet_addEthereumChain', params: [target] })
}

function provider(): InjectedProvider {
  const { ethereum } = window as { ethereum?: InjectedProvider }
  if (!ethereum) {
    throw new Error('No injected wallet found — is MetaMask installed and enabled here?')
  }
  return ethereum
}
