// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * DEV ONLY — the local source chain (`pnpm dev:source-chain`): where it is, and
 * a faucet for it. The rail that takes a payment on it lives in the wallet app
 * (`wallet/src/dev/local-payment-rail.ts`).
 *
 * Production code must never import this module.
 */
import { LOCAL_SOURCE_USDC_ADDRESS, devRpc } from '@swarm-id/multichain/dev'
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem'

/** Where `pnpm dev:source-chain` listens. */
export const DEFAULT_SOURCE_RPC_URL = 'http://localhost:31337'

/**
 * Lets a test pin the source chain rather than inherit whatever happens to be
 * running. Without it, whether the payment screens open depends on a developer
 * having `pnpm dev:local` up — so the same suite behaves differently on a
 * laptop and in CI, which is the worst kind of flake.
 */
export const SOURCE_RPC_OVERRIDE_KEY = 'swarm-id-dev-source-rpc'

export function localSourceRpcUrl(): string {
  return (
    (typeof localStorage !== 'undefined' && localStorage.getItem(SOURCE_RPC_OVERRIDE_KEY)) ||
    DEFAULT_SOURCE_RPC_URL
  )
}

/**
 * Deliberately anvil's own default, not 1: with the rail mocked the source
 * chain never talks to Relay, so its id is free, and one that reads as local
 * cannot be confused with a real chain by a wallet that has both configured.
 */
export const LOCAL_SOURCE_CHAIN_ID = 31337

const sourceRpc = (method: string, params: unknown[]): Promise<unknown> =>
  devRpc(localSourceRpcUrl(), method, params)

/** Native balance on the local source chain, in wei. */
export async function sourceEthBalance(address: string): Promise<bigint> {
  return BigInt((await sourceRpc('eth_getBalance', [address, 'latest'])) as string)
}

/**
 * Hand an address source-chain ETH.
 *
 * Minted rather than transferred: the source chain is a bare anvil with no bake
 * behind it, so there is no faucet account to send from — the cheat code is the
 * only source of funds here. Added to the balance rather than assigned, so two
 * sends accumulate the way a faucet's would.
 */
export async function mintSourceEth(address: string, wei: bigint): Promise<void> {
  const balance = await sourceEthBalance(address).catch(() => {
    throw new Error(
      `No source chain answering at ${localSourceRpcUrl()} — start it with \`pnpm dev:source-chain\` (or the whole stack with \`pnpm dev:local\`).`,
    )
  })
  await sourceRpc('anvil_setBalance', [address, `0x${(balance + wei).toString(16)}`])
}

/**
 * Mock-USDC balance on the local source chain, in the token's base units.
 * Rejects while the mock is not installed — a call to a codeless address
 * answers `0x`, and reporting that as a zero balance would hide that the
 * token does not exist yet.
 */
export async function sourceUsdcBalance(address: string): Promise<bigint> {
  const result = (await sourceRpc('eth_call', [
    {
      to: LOCAL_SOURCE_USDC_ADDRESS,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [address as `0x${string}`],
      }),
    },
    'latest',
  ])) as string
  if (result === '0x') {
    throw new Error(
      'No mock USDC on the source chain yet — the solver installs it at startup (pnpm dev:local).',
    )
  }
  return BigInt(result)
}

/** The mock's own open mint — see `MockUsdc.sol` for why it is ungated. */
const MOCK_USDC_MINT_ABI = parseAbi(['function mint(address to, uint256 value)'])

/** Anvil's first default account signs the mint; any unlocked account would do. */
const SOURCE_MINTER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'

/**
 * Hand an address mock USDC, through the token's own open mint.
 *
 * The code check first is what turns "sent, but nothing arrived" into an
 * actionable message: a transaction to a codeless address succeeds as a no-op,
 * and the mock is only installed by the solver at ITS startup.
 */
export async function mintSourceUsdc(address: string, units: bigint): Promise<void> {
  const code = await sourceRpc('eth_getCode', [LOCAL_SOURCE_USDC_ADDRESS, 'latest']).catch(() => {
    throw new Error(
      `No source chain answering at ${localSourceRpcUrl()} — start it with \`pnpm dev:source-chain\` (or the whole stack with \`pnpm dev:local\`).`,
    )
  })
  if (typeof code !== 'string' || code === '0x') {
    throw new Error(
      'No mock USDC on the source chain yet — the solver installs it at startup (pnpm dev:local).',
    )
  }
  await sourceRpc('eth_sendTransaction', [
    {
      from: SOURCE_MINTER,
      to: LOCAL_SOURCE_USDC_ADDRESS,
      data: encodeFunctionData({
        abi: MOCK_USDC_MINT_ABI,
        functionName: 'mint',
        args: [address as `0x${string}`, units],
      }),
    },
  ])
}
