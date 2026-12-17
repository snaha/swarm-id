// Copyright 2026 The Swarm Authors. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
import { mount } from 'svelte'

import type { PayRequest, WalletEvent } from '$ui/wallet-app/protocol'

import { devWalletChains } from './dev-rail'
import { paymentOnboard } from './onboard'
import Pay from './payment/pay.svelte'

/** A payment on screen. Its outcome goes out as events. */
export interface PayTask {
  cancel(): void
}

/** The `pay` task: draw the payment screens and report how the payment ends. */
export function startPayment(
  request: PayRequest,
  embedded: boolean,
  post: (event: WalletEvent) => void,
): PayTask {
  document.documentElement.classList.toggle('dark', request.theme === 'dark')
  const { cancel } = mount(Pay, {
    target: document.body,
    props: {
      request,
      onboard: paymentOnboard(devWalletChains(request)),
      backdrop: !embedded,
      post,
    },
  })
  return { cancel }
}
