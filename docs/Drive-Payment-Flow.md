# Drive payment flow — paying for storage in-app, from any chain

Status: **implemented.** This describes how BZZ and xDAI reach the derived batch-owner address. What
is then done with them on Gnosis is [`Postage-On-Chain-Engine.md`](./Postage-On-Chain-Engine.md),
consumed here as a library.

## What it is

Buying, extending and resizing a drive can be paid for **inside the identity UI**, with no external
popup and no Bee node. The user connects a wallet, picks a source chain and token, sees a quoted cost,
and signs **one** transaction. Everything after that — cross-chain delivery of xDAI to the batch-owner
address, the Gnosis-side xDAI→BZZ swap, and the postage operations themselves — is signed by the owner key or
needs no signature at all.

The wallet half runs in the **wallet app** (`wallet/`), on an origin of its own
([`Wallet-Origin-Isolation.md`](./Wallet-Origin-Isolation.md)): the screens from connecting a wallet
to the last signature, and the rails. The identity UI (`ui/`) keeps the method chooser, the swap and
the postage operations, and sends the app the owner **address** and the missing amounts.

That is the **built-in** method, and it is new. The widget popup it was written to replace is
still offered beside it, still the default, and still the proven path — see
[The method chooser](#the-method-chooser).

The screens follow Figma file `1UCqrAPBp5jBG4IXjp4bEg`, page "Current", section STORAGE: the extend
and resize dialogs, the method chooser, wallet connect, the pay screen with its expandable cost
breakdown, chain-switch and approval waits, progress, success and failure.

Two properties hold throughout:

- **No temp wallet.** Every intermediate balance parks at an address the account controls, so an
  abandoned flow is recoverable by re-running the funds check.
- **The two keys never cross.** The payment wallet signs exactly one source-chain transaction and
  never sees the owner key; the owner key only ever signs on Gnosis. The payment wallet is unrelated
  to the account's access method, so passkey and password users connect any wallet just to pay.

## Position in the stack

```
  drive-extend-dialog.svelte / drive-resize-dialog.svelte   phases: form | pending | success | error
  drive-add-dialog.svelte                                   … + method, before anything reads the
        │                                                   chain, and unconfirmed on the widget
        ▼                                                   path (funding.pending branches first)
  drive-operation.ts ── OperationNeed ─▶ funding-request.svelte.ts ──▶ payment-dialog.svelte
        │                                                                         │  method chooser
        │                                                  wallet-app/wallet-task.ts ── pay / cancel
        │                                                                         │
        │   ═══════════════ the wallet app's origin (wallet/) ════════════════════╪══
        │                                                                         ▼
        │     payment-rail.ts ◀── gnosis-direct.ts | relay.ts | dev rail ◀── pay.svelte
        │     (leaf module: imports no rail)
        │
        ├── funding.ts        settleFunding — reads the owner's balances, then swaps
        ├── funding-quote.ts  quoteFunding — sizes the Gnosis side (both apps compile it)
        └── postage-onchain.ts / chain.ts       ── Postage-On-Chain-Engine.md
```

## The method chooser

Three methods, in this order:

| Method                                     | What it is                                                                | Offered for            |
| ------------------------------------------ | ------------------------------------------------------------------------- | ---------------------- |
| `Pay with crypto (fund.bzz.limo)`          | the external widget popup, which settles and creates the batch itself     | buying a drive         |
| `Pay with card (<shop host>)`              | the card shop popup, same protocol as the widget, paid in euros or pounds | buying a drive         |
| `Pay with crypto (built in, experimental)` | everything the rest of this document describes                            | buy, extend and resize |

**The card shop is the widget's protocol on another origin.** The shop takes the same URL
(`destination`, `depth`, `amount`; `mode`, `intent` and `reserved-slots` are accepted and ignored),
shows the size and lifespan filled in with the owner locked, takes a card payment on Stripe inside
the popup and creates the batch on **Gnosis mainnet** from its own treasury. Its order page then
posts to `window.opener`, each at most once:

| Event     | When                            | Fields                                                                |
| --------- | ------------------------------- | --------------------------------------------------------------------- |
| `payment` | Stripe confirmed the payment    | –                                                                     |
| `batch`   | the batch exists on chain       | `batchId` (64 hex), `depth`, `amount` (PLUR per chunk), `blockNumber` |
| `error`   | fulfilment failed after payment | `error` (string)                                                      |
| `finish`  | the buyer clicked Done          | –                                                                     |

So `openStampPurchaseWidget({ card: true })` is the whole integration, with two differences from the
widget. The shop charges the card and creates the batch server-side _before_ its order page can post
`payment`, so any close without a `batch` is an unconfirmed close, never a clean cancel, and the
pending dialog's Cancel closes the popup but warns the same way. And the `batch` it posts is read
back from Gnosis (`fetchExistingBatchFromChain`, as "Use existing batch" does) before it is
recorded, so a shop on another chain, a dry-run batch that exists nowhere, or a spoofed id is
refused. For now the route is experimental: it is offered only with the dev-settings switch on
(/dev → Chain → Experimental card payment, or the `dev-card-payment-enabled` local-storage key in
a build, which ships no /dev), and while that switch is what offers it, the batch is recorded on
trust so that a dry-run shop can be driven end to end. snaha/swarm-id#858 turns the check on when
the route ships. The card is offered from the add-drive chooser only — the funding seam's method screen
lists the widget and the built-in engine, as before. The label names the configured host:
`swarm-storage.fly.dev` by default, `PUBLIC_CARD_SHOP_URL` for another deployment; a value that is
not a web URL drops the option rather than the screen.

**The widget leads, and is selected by default.** It is the settlement path the legacy UI has used
all along; the built-in engine beside it is new, has not been through a mainnet season, and says so
in its own label.

**The label is not the host.** The popup is opened on `https://swarmbucks.eth.limo/`
(`WIDGET_BASE_URL`); `fund.bzz.limo` is an older deployment of the same widget, kept in
`ALLOWED_ORIGINS` so a redeploy of either keeps posting messages we accept, and kept in the
user-facing label and copy. Wherever this document says "the widget", the origin is
swarmbucks.eth.limo.

**Buying asks the question in the add-drive dialog, not at the funding seam.** Proceed goes to a
`method` phase of the dialog's own, before any chain read: `runPurchase` opens with the contract's
constraints and the owner's balance, and each of those can end the purchase — one by throwing, the
other by covering the cost — with the question still unasked
([#619](https://github.com/snaha/swarm-id/issues/619)). `payment-dialog.svelte` keeps a method
screen too, since the seam is where extend and resize would raise it, but the add dialog hands it
`initialMethod="built-in"` so it opens already on the built-in method; extend and resize pass no
`onUseWidget`, so the widget is not among their options at all.

The widget's UI is neither forked nor embedded — it is React, and it is reached as a popup on its own
origin. Two properties of it decide where it can be offered at all:

- **It can only create a batch.** Its PostageStamp ABI carries `createBatch` alone, so it cannot top
  up or dilute. Extend and resize therefore list the built-in method only, exactly as they did before
  the chooser had a second entry.
- **It settles on Gnosis mainnet only.** So local development is the built-in method's, and
  [Dev and testing](#dev-and-testing) is written for that.

It is also not a rail, and does not go through the seam below at all: it returns a fully created
`BatchEvent`, which `stampFromBatch` turns straight into the drive record. Choosing it therefore has
to **leave** the engine operation — `cancel({ reason: 'use-widget' })` fails the pending request with
a typed `UseWidgetError`, which the add-drive dialog catches beside `PaymentCancelledError` and
answers by opening the popup. Nothing has been spent at that point: the funding seam is raised before
`beforeSpend` and before the first spending transaction, so abandoning there costs nothing. The error
is its own type precisely so no generic catch reads a deliberate change of method as a cancel.

The form's selection travels to the popup as its **defaults** (`buildWidgetUrl`,
[#632](https://github.com/snaha/swarm-id/issues/632)): alongside the batch owner's `destination`
the URL carries `depth` and the per-chunk `amount` — omitted when the chain price never loaded, and
clamped by the widget to the sizes and lifespans it offers — plus `reserved-slots=1`, because the
widget renders capacity as a depth shift and `2` had it label a batch we call ~650 MB as 111 MB.
They are only defaults: the size and lifespan are still confirmed **inside** the popup, so the
recorded lifespan is derived from the amount the `batch` event reports rather than from the form.
The method screen says so.

## The rail seam

The payment leg of the built-in method is a **`PaymentRail`** (`wallet/src/payment/payment-rail.ts`):
`chains`, `tokens(chainId)`, `quote()`, `execute()`, plus `switchWalletChain`. A rail's quote reduces
to an opaque `handle` that only the rail which produced it consumes, which is what lets more than one
implementation exist. The module is deliberately a **leaf** — it imports no rail, so rails can import
values from it with no initialisation cycle.

`resolve-rail.ts` picks and composes, dispatching **per token, not per chain** (a chain-level claim
silently removed Gnosis USDC.e from the picker — the direct rail carries four of Gnosis's assets, not
all of them):

- **Gnosis direct** (`gnosis-direct.ts`) — resolved for any endpoint answering as chain 100. The destination is the source,
  so the wallet simply sends xDAI to the batch-owner address and the operation continues into the
  same swap. It is the cheapest route there will ever be — no bridge fee, no solver spread, nobody
  between signing and delivery — and it is genuinely the same code locally, where the baked chain
  answers as Gnosis.

- **Relay** (`relay.ts`) — the bridged rail, a thin wrapper over `@relayprotocol/relay-sdk` (plain TS
  core, no React). Relay prices a payment only for a request with an API key, so the rail asks our own
  server for the quote (`signaling/src/relay-quote.ts`, which holds the key; the identity UI names its
  address in the request) and hands it to the SDK,
  which carries the payment out against Relay's public API with no key. It is the same rail the widget uses, proven for
  Gnosis with xDAI output. **Offered only for an endpoint proven to be Gnosis mainnet**, in a shipped
  build as much as a dev one: Relay's delivery chain is fixed, so pointing the app at a fork or a
  testnet and paying over Relay would land real money on a chain the app never reads. SDK progress
  reports map onto the step model by their step `id`, and the card says what this app says about that
  step — Relay's `action` is its own widget copy and is not passed through. On failure the SDK error
  surfaces verbatim, and Relay-level refund semantics are the SDK's own. Ten minutes of **silence**
  ends a delivery (`EXECUTE_STALL_TIMEOUT_MS`, restarted on every progress report) — the bound is on
  an SDK that has stopped reporting, not on the payment, which would otherwise count the time a
  person spends in their wallet and fail one that is going fine.
- **The dev rail** (`wallet/src/dev/local-payment-rail.ts`) — only off mainnet, in a dev build, with
  a local source chain answering. See [Dev and testing](#dev-and-testing).

Source chains mirror the widget's, in the order the picker shows them (`WALLET_CHAINS`): Ethereum,
Base, Arbitrum, Optimism, Polygon, Gnosis. Token lists are a static table per chain (native plus the
obvious stablecoin); Relay's chain/currency metadata call buys nothing for a six-chain, two-token
picker. Gnosis is the one chain where the two tables
meet, and its dollar tokens are two different contracts: Relay carries **USDC.e** (`0x2a22…`,
Circle's bridged token), the direct rail the older Omnibridge **USDC** (`0xDDAf…`) that the swap side
transacts in. Both rows reach the picker, so they are named apart — one label for two contracts sends
a holder of either to the rail that cannot see their balance.

### What it accepts, and the second leg

Four assets: **xDAI, WXDAI, USDC and BZZ**. Those are the ones with a real route
to BZZ on Gnosis — notably not WETH, which has no BZZ pool at all and whose
two-hop alternative runs through pools holding a few hundred dollars between
them, so offering it would mean quoting trades that mostly cannot fill.

BZZ is the cheapest of the four by construction: it is already what the
operation spends, so no pool is touched and there is no slippage. USDC is next,
being the token adjacent to the deep pool.

A token leg is sized from `bzzPlur` — an exact-output quote in that token —
rather than by converting the xDAI figure. Converting would price a swap nobody
makes and pay the spread twice. It then takes the same 1.2× buffer the xDAI leg
does (`withSwapBuffer`, one definition in `funding-quote.ts`): the quote is
exact-output and the swap that follows is exact-input at a later price, so
without the headroom any adverse move under-delivers — and only after the token
has been spent. BZZ takes none: it runs no swap, so nothing can move against it.

A shortfall that is only gas has no BZZ leg at all, and gas is native by
definition, so the token quotes refuse it in words ("This payment only covers
transaction gas, which is paid in xDAI"). Quoted anyway it was a zero-amount
Sushi trade, which reverts, and a zero-value BZZ transfer with Pay enabled.

**Paying in anything but xDAI is two transactions.** A token cannot pay for its
own swap: the owner key still has to sign the swap and the postage calls
afterwards, and a token balance pays for neither. So the rail sends the gas as
native xDAI first, then the token. Gas **first** is deliberate — it is the
cheaper leg, so a wallet rejection costs the smaller one, where the reverse
order would park the token at an address that cannot yet spend it. The gas leg
is skipped entirely when the owner is already funded, and an xDAI payment stays
one transaction because a single transfer covers both.

### Settling from what is there

The wallet app reports which asset it sent (`paid`), and that report is a hint. The app is the code
this split exists not to trust, so `settleFunding` (`funding.ts`) reads the owner address's xDAI, BZZ
and token balances on Gnosis and plans from those (`planSettlement`):

- BZZ already there covers the operation: nothing is swapped.
- Otherwise the asset reported first, then the others, until one holds at least the unbuffered price
  of the BZZ still missing. It swaps what is held, up to the buffered price. Spending less than the
  buffer is what lets a price that moved in between go through. More than it is never spent, so xDAI
  a user keeps at that address is left alone.
- xDAI for the operation's gas (`need.xdaiNeeded`) and the swap's own gas is set aside first.
- Nothing covers it: it looks again for a minute (an RPC node can lag the one the payment was
  confirmed on), then fails with a `TimeoutError` that says the payment may still land.

A wallet app that lies can therefore make a purchase fail, but not make it spend the wrong thing.

An endpoint that cannot be **proven** to be Gnosis resolves no rail at all. `resolve-rail.ts` is
where that judgement lives, kept apart from the leaf so a future rail can be added to the choice
without either module importing the other.

**When no rail resolves, that is an error.** The app never funds an operation itself: money does not
arrive without a screen, a signature and a record of who paid.

## Quoting — `funding-quote.ts`

`quoteFunding` sizes the Gnosis side, which is the rail-independent half; the rail quotes the source
side. The identity UI calls it before it opens the wallet app, and the app calls it again: the figure
it charges is its own.

1. From the operation: `plurNeeded` (per-chunk amount `<< depth`) → `bzzNeeded` (1 BZZ = 1e16 PLUR).
2. `quoteXdaiInForBzzOut(bzzNeeded)` from `@swarm-id/multichain` — Sushi V3 via `bestExactOutput`,
   which prices the direct pool (`quoteExactOutputSingle`) and the USDC route (`quoteExactOutput`)
   and keeps the cheaper, see [Slippage, routing and liquidity](#slippage-routing-and-liquidity) —
   × 1.2 (`SWAP_BUFFER_NUMERATOR` / `_DENOMINATOR`), mirroring the widget's 20% buffer. The swap
   executes exact-**input**, so the buffer is spent buying BZZ rather than left over: the surplus
   lands as BZZ at the owner address and the next operation's funds check consumes it.
3. Add the operation's gas, `need.xdaiNeeded` — `GAS_BUDGET_XDAI_WEI = 0.005` (approve + topUp +
   increaseDepth at 1 gwei, with headroom), or `GAS_PER_TRANSACTION_XDAI_WEI = 0.001` per drive where
   deleting an account dilutes more of them than that covers — minus
   the owner address's existing xDAI, floored at 0 — **plus `SWAP_GAS_XDAI_WEI = 0.002` whenever a
   swap will run**. The swap is signed by the owner key and pays for itself out of the same balance,
   before any of the operations that gas is for; without that term the swap spends it
   back down and the funds re-check immediately afterwards rejects a payment that in fact succeeded.
   The `FundingNeed` states the total, never what is missing, and the balance behind both this term
   and the surplus below is read **live, here**: the need is captured once, before the first payment
   screen, and every re-price after a failed attempt reuses it, so only the balance shows a gas leg
   that landed and then failed to swap.
4. The rail's own quote for the selected source chain and token. Relay is asked for an
   `EXACT_OUTPUT` trade from the payment wallet to `recipient: ownerAddress` on `toChainId: 100` in
   native xDAI, for `amount: totalXdai`; the direct and dev rails price it themselves and
   synchronously, having no route to shop for — on the direct one the user pays exactly what must
   arrive, because nothing takes a cut in between, and gas is the wallet's own business, which it
   prices itself.
5. Surfaced as the source-token cost, the USD total, and the breakdown rows — an xDAI gas line and an
   xBZZ value line, each also priced in the source token.

**Owner residuals are consumed first.** The funds check subtracts existing owner BZZ and xDAI from
`bzzNeeded`/`totalXdai`; when they already cover the operation, no payment is taken and execution
starts straight away — either because the funds check found no shortfall and never raised the seam,
or because the built-in method's quote came back zero and settled the request on the spot. This
matters most on the recovery path — a delivery whose swap never ran would otherwise be paid for twice.

The swap leg itself is `swapXdaiToBzz({ originPrivateKey, amountXdai, recipient })` from
`@swarm-id/multichain`: exact-input, 0.5% slippage bound, 10-minute deadline. Quoting exact-output to
size the xDAI and then executing exact-input is deliberate — the top-up uses the PLUR that actually
arrived, so slight over-delivery becomes slightly longer lifespan rather than stranded BZZ, leaving
at most `< 2^depth` PLUR of dust.

## The flow

`drive-operation.ts` raises an `OperationNeed` mid-operation and calls the `RequestFunding` seam.
`createFundingRequester` answers it one way only: surface the payment dialog and wait.
`payment-dialog.svelte` owns the method chooser and opens the wallet app on **Connect wallet**;
`pay.svelte` there owns the rest and never knows which `PaymentRail` it was given.

```
OperationNeed ──▶ method ┬ widget → UseWidgetError → the add dialog opens the popup
 (add arrives on         └ built in → quote → Connect wallet ─▶ [wallet app]
  `built in`; extend/                                             connecting → switching →
  resize list only it)                                            configure (chain/token/quote) →
                                                                  approving → relaying → paid
                           resolve(asset) ◀───────────────────────┘
                             → settleFunding → approve → topUp [→ increaseDepth]
```

| The app ends with | The dialog                                                                  |
| ----------------- | --------------------------------------------------------------------------- |
| `paid`            | `resolve(asset)`: the settlement reads the balances                         |
| `back`, `failed`  | returns to the chooser, with the message for `failed` (no route, no wallet) |
| `cancelled`       | cancels the request                                                         |
| `left`            | `payment-in-flight`: the app stays loaded, undrawn, until the outcome       |
| `unconfirmed`     | `payment-unconfirmed`: the request fails with the app's message             |

**The dialog opens before anything is priced.** The pending request carries the need,
not a quote: the widget method is settled entirely inside the popup and needs nothing from
`quoteFunding`, so pricing ahead of the choice held an empty dialog behind an RPC round-trip nobody
had asked for. The built-in method prices itself the moment it is chosen — which today is the moment
this dialog opens, in every flow that reaches it: extend and resize list no other method, and a
purchase has already chosen in the add dialog and arrives with `initialMethod="built-in"`. Only a
chooser left sitting on the widget prices nothing.

Two consequences of moving that quote:

- **Nothing is ever asked to pay zero.** `quoteFunding` subtracts what the owner address already
  holds, and a result of `xdaiWei === 0n` means the operation is already covered. That used to skip
  the screens entirely; now the built-in path settles the request the instant it
  comes back, so the swap still runs and no pay screen appears. (The commoner case — the funds check
  finding no shortfall at all — still never reaches this seam.)
- **A failed quote takes out one method, not the dialog.** It leaves the built-in entry listed but
  disabled with the quoter's own words beside it, and the chooser falls back to the widget, which
  prices nothing through us and is unaffected. Where the built-in method is the only one (extend,
  resize) it stays choosable and the screen offers a retry instead. Note this is genuinely an RPC or
  routing failure: price impact is **carried** on the quote, not thrown — see
  [Slippage, routing and liquidity](#slippage-routing-and-liquidity).

- Connect and chain-switch waits follow the attempt-guard rule (`.claude/rules/attempt-guard.md`):
  cancellable, with `attempt.guard` on every await before a side effect.
- Everything from the moment the user signs the source-chain transaction runs **outside** the attempt
  guard (spend-must-record, with the standard comment), so the flow finishes even if the dialog
  unmounts; the drive record lands via the engine's reconcile. The settlement handed back to
  `resolve()` is likewise not attempt-gated — see [Cancelling a payment](#cancelling-a-payment).
- Steps map to progress labels on one card: the rail's own while it delivers ("Cross-swap xDAI on
  Relay", `relay.ts`), then the operation's (`describeStep` in `funding-request.svelte.ts`) —
  "Waiting for the payment…" across the funding seam and the swap that ends it, then "Extending the
  lifespan…" / "Paying for the larger size…" / "Buying the drive…", and "Increasing the drive size…"
  for a resize's depth step.
- Chain switching requests `wallet_switchEthereumChain` when the selected chain differs from the
  wallet's; while pending the pay screen gives way to a wait — "Check your wallet", "Confirm the
  network change in your wallet" — cancellable like every other one. A wallet that answers "I have
  no such chain" is offered `wallet_addEthereumChain` and then asked to **switch again** — adding is
  not switching, and the wallets that do only the first would otherwise have the payment signed on
  whichever network was there before.

In the drive dialogs, "payment" is not a phase. A pending funding request is already distinct state
(`funding.pending`) and the dialogs branch on it before their own
`form | pending | success | error`. Proceed runs the engine preflight and funds check; a shortfall
raises the payment screens as dialog-sized cards, not a popup; once funds land the engine continues
to `pending`, then `success` or `error`. On open, the engine's chain-truth reconciliation runs first.

The add-drive dialog carries two phases more: `method`, which every purchase passes through on its
way out of the form (above), and `unconfirmed`, which only the widget path reaches — a popup that
closed without a recognised `batch` message. That one is genuinely ambiguous — the purchase may have
gone through and its message been missed — so it is neither a success nor a cancel, and the copy
tells the user not to pay again without checking.

## Slippage, routing and liquidity

On-chain BZZ liquidity on Gnosis is shallow, and unevenly spread. BZZ has exactly two live pools on
SushiSwap V3, both at the 0.3% tier:

| Pool      | BZZ side     | Other side  |
| --------- | ------------ | ----------- |
| BZZ/WXDAI | ~19,600 BZZ  | ~167 WXDAI  |
| BZZ/USDC  | ~142,000 BZZ | ~3,055 USDC |

**The swap is therefore routed, not direct.** A drive is a bigger trade than those figures suggest —
at the current price a depth-24 drive with a year of lifespan is ~823 BZZ — and against 167 WXDAI
that is not a purchase, it is a market move. Every quote prices both the direct WXDAI/BZZ pool and
the WXDAI→USDC→BZZ path, and the cheaper one is the one executed (`bestExactOutput` /
`bestExactInput` in `multichain/src/sushi.ts`). The saving is not marginal: measured against mainnet,
a 206 BZZ purchase is 5.7% cheaper routed, an 823 BZZ one 23%, and a 3,292 BZZ one **75%** (150 xDAI
against 603).

Routing is what makes the guard below passable at all. Direct-only, a depth-22 drive with a year of
lifespan already exceeded the 5% refusal, and a depth-26 one exceeded it by a factor of sixty — so
the only purchase mainnet would accept was the smallest size at the shortest lifespan.

A route that reverts drops out rather than failing the quote, since a pool can be missing or simply
too thin to fill a given size; only both failing is an error. That fallback is a safety net, **not**
how local development is meant to run: the baked chain carries both routes from
[`@snaha/bee-compose` #28](https://github.com/snaha/bee-compose/pull/28) — released as **0.3.0**,
the version the repo pins — onward, and against that
snapshot a local purchase picks the same route as mainnet and prices within 0.06% of it. Against an
older snapshot — which carries only BZZ/WXDAI — the fallback keeps the flow working, but every
purchase is then priced the expensive way and a large drive is refused locally while mainnet accepts
it. If local and production disagree about a price, check the snapshot's vintage first.

So:

- Always quote before enabling Pay, and refuse in words when the Sushi quote's price impact exceeds
  `MAX_PRICE_IMPACT_PERCENT` (5%). Since the pool exposes no spot oracle, `quoteFunding` prices a
  small reference trade (`IMPACT_REFERENCE_BZZ_PLUR`) alongside the real one and compares the fills.
  It **carries** the figure on the quote rather than throwing it: the refusal belongs to the swap,
  and the pay screen applies it (`priceImpactRefusal`) once the token is known. **Paying in BZZ is
  exempt** — it touches no pool, so refusing it for a price it never pays would have left the one
  user who could comfortably afford a large resize unable to make it.
  The reference is **one whole BZZ**, not a dust amount: the route may pass through USDC, whose six
  decimals round a fraction of a cent to zero mid-path, and a reference priced through a different
  pool than the real trade measures the spread between two pools rather than one trade's own impact.
  The size dropdown itself offers every larger size, so the refusal catches a too-large jump rather
  than the dropdown preventing it — [#543](https://github.com/snaha/swarm-id/issues/543).
- The pay screen's USD total uses the rail's own pricing data (`currencyIn.amountUsd` for Relay; the
  direct and dev rails derive it from the xDAI figure, xDAI being a dollar stablecoin). No
  third-party feed. A **token** payment's gas leg is part of that total, being xDAI and so a dollar
  as well, and the headline names both legs ("10.84 USDC + 0.005 xDAI gas") — one figure for two
  transactions would be short of the bill, and the breakdown rows beneath it are each priced in the
  asset that pays them so they sum to it.
- The **dialogs'** cost estimates come from `bzz-price.ts`, which asks the same routed quote what BZZ
  costs in xDAI and takes xDAI as the dollar — so the forms agree with the screen they lead to. It
  caches a rate rather than a quote, per minute, because the extend dialog re-derives its estimate on
  every keystroke and `quoteExactOutputSingle` is an RPC round-trip. A near-spot reference trade
  carries none of a large trade's price impact, so the estimate reads slightly low for big resizes;
  the 5% refusal bounds how far off it can be, and every screen prefixes it with "~".
- Those estimates are all a per-chunk amount `<< depth`, and the **depth is the chain's** —
  `previewResize`'s `currentDepth` in the resize dialog, `reconciledChainDepth` once per open in
  both. A record lagging a resize that landed in a lost session is out by a factor of two for each
  step it missed, which is also what the engine would then charge. Only the depth is fetched; the
  per-chunk amount re-derives locally, so nothing here costs an RPC per keystroke.

## Failure handling

| Failure point                            | State after                                          | Recovery                                                     |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Quote fails / no route                   | nothing spent                                        | retry, other token or chain                                  |
| User rejects source tx                   | nothing spent                                        | back to the pay screen                                       |
| Rail leg fails or times out              | unknown until the owner address is read              | the pay screen re-prices before offering Pay again (below)   |
| xDAI delivered, swap fails               | xDAI parked at owner                                 | funds check consumes residual on retry                       |
| Swap done, approve or topUp fails        | BZZ parked at owner                                  | same                                                         |
| topUp done, increaseDepth fails (resize) | unbundled path only: lifespan extended, size pending | see below                                                    |
| User cancels mid-approval                | the wallet may still be holding the signature        | the request stays open; an approval still settles it (below) |
| Anything after payment, dialog closed    | funds and state on chain                             | next dialog open reconciles and resumes                      |
| Purchase sent, confirmation times out    | the batch is paid for and named                      | recorded from `CreatePendingError`; reconciled on next open  |

Value is never parked deliberately. The quote requests exactly what the operation needs plus the swap
buffer, which the exact-input swap turns into a little surplus BZZ rather than xDAI. Both kinds of
residual are consumed before the next request: BZZ by `fundingShortfall`, and xDAI above the operation's
gas by `quoteFunding`, which subtracts it from what the rail is asked to deliver.

### Retrying a failed payment

A rail reporting failure is not evidence that nothing was delivered. The common case is the opposite:
the transfer lands and the confirmation wait times out — the direct rail says so in as many words
("It may still land"), and Relay's own execute is bounded the same way. Offering Pay again at the
price the screen already shows would charge the full amount a second time while the first payment
sits at the owner address.

So a failed attempt re-prices before Pay comes back: `quoteFunding` runs again for the same need, and
because it subtracts the owner address's surplus xDAI, the retry asks only for what is genuinely
still missing. When it comes back **zero** the first payment covered the operation, and the dialog
settles the request instead of taking a second one. From the first attempt onward this re-price runs
ahead of every source-side quote, so switching chain or token cannot slip back to the stale figure;
while it is in flight Pay stays disabled, and a re-price that itself fails leaves it disabled rather
than offering a price nobody can vouch for.

### Cancelling a payment

Before anything is signed, Cancel is exactly what it says: the request is rejected with
`PaymentCancelledError` and the drive dialog returns to its form. Choosing the widget travels the
same wire and is deliberately **not** the same thing: it rejects with `UseWidgetError`, so the add
dialog opens the popup instead of returning to a form the user did not ask for.

Once the source-chain transaction is with the wallet it is not, and the flow does not pretend
otherwise — nothing here can withdraw a prompt the wallet is showing, and a user who then approves
has genuinely paid. `cancel({ reason: 'payment-in-flight' })` therefore takes the **screens** away
without rejecting the **request**: the wallet app stays loaded with nothing drawn, the execute is
still awaited in it, and the
settlement is handed on ungated by the attempt, so an approval that follows a cancel still swaps,
spends and records exactly as it would have. The drive dialog shows "Waiting for the payment…"
meanwhile, and the wait screens say plainly that cancelling cannot stop a payment already approved.

From that moment the requester **remembers** the payment is in flight, and a plain `cancel()` — a
closed drive dialog, an unmounted component — leaves the settlement armed rather than rejecting it.
None of those can call the wallet back either, and disarming there dropped the approval that
followed. Only the payment's own outcome ends the wait:

| Outcome of the in-flight execute  | `cancel(…)`                                | The operation                                                |
| --------------------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| approved                          | — (`resolve` with the asset)               | swaps, spends and records                                    |
| rejected in the wallet            | `{ reason: 'wallet-rejected' }`            | ends as an ordinary cancel — nothing was sent                |
| broadcast, confirmation timed out | `{ reason: 'payment-unconfirmed', error }` | fails with the rail's own words; the retry re-prices (above) |

The timeout is deliberately **not** a cancel. The transfer was broadcast, so treating it as "nothing
was delivered" clean-cancelled a payment that then landed; failing with the rail's message
("It may still land") puts the drive dialog on its error screen instead, whose Try again re-prices
and absorbs whatever arrived. `TimeoutError` is what tells the two apart — never the message text.

Closing the app's popup (Brave) while the payment is with the wallet counts as unconfirmed too: the
window that would report the outcome is gone.

### Resize partial failure

On any chain with the EIP-7702 delegate — which includes Gnosis mainnet — the resize is one atomic
transaction, so the top-up and the depth increase land together or not at all. What follows applies
only to the unbundled fallback.

Because the engine inverts the old dilute-first ordering, a drive can never come out of a resize
shorter-lived than it went in. The reachable partial state is the benign inverse: **payment
succeeded, the lifespan got longer, and only the depth increase is pending**. `runResize` throws a
typed `SizeIncreasePendingError` for it, and `DriveDialogStatus` renders it with a neutral `tone`
rather than a red warning — nothing shrank, so a warning icon would send the user looking for damage
that did not happen. The drive row needs no warning state either.

That wording is earned only when a top-up actually landed. A resize that lets the lifespan shorten
has `topUpAmount === 0`, so nothing was paid, nothing grew, and a retry costs exactly what this
attempt did — nothing. The same failure there is an ordinary error in the ordinary red tone, saying
so; the neutral copy would otherwise tell the user their money went somewhere it did not.

Retrying it is **not yet free**. `runResize` re-derives `resizePlan` from the live remaining balance,
which the top-up has just increased, so a keep-lifespan retry asks for a second top-up sized against
the grown figure — for a depth step of one, exactly twice the first. Chain state alone cannot fix
this: a batch topped up for a pending resize is indistinguishable from one that always held that
balance, so resuming needs the target depth persisted on the record. Tracked, along with the dialog
copy that currently promises otherwise, in
[#541](https://github.com/snaha/swarm-id/issues/541).

## Delete account

A postage batch has no cancel and its balance cannot be withdrawn, so deleting an account
**dilutes** each drive instead: `increaseDepth` halves the per-chunk balance per step down to the
contract's minimum (~1 day of storage), and the drive lapses within a day or two. Nothing is
erased; the data stops being paid for. `planDeleteDilution` (`ui/src/lib/payment/delete-dilution.ts`)
says how far each drive goes and which are left alone, and `runDeleteDilution`
(`drive-operation.ts`) funds the gas for all of them in one payment, through the same screens as
extend and resize. A drive a first attempt diluted plans as `expires-soon`, so a retry sends
nothing twice.

| Outcome                                         | Result                                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| every planned drive diluted (or none to dilute) | **Account deleted**                                                                    |
| gas declined, nothing sent                      | **Drives can't be shortened**: Back keeps the account, Delete anyway goes on undiluted |
| deleted undiluted                               | **Some data couldn't be deleted**, with the postage signer key that owns the drives    |
| the gas payment failed or delivered short       | nothing is torn down: **Deletion failed**, Retry                                       |
| a transaction failed                            | nothing is torn down: **Deletion failed**, Retry                                       |
| the deletion could not be published             | the account stays, unmarked: **Deletion failed**, Retry                                |

A dilution cannot be undone, so when one landed before the failure, **Deletion failed** says the
drives were already shortened and will expire within a day or two. The account stays, but those
drives do not come back if the user closes the screen instead of retrying.

The signer key is derived before anything is torn down, since nothing is left to derive it from
afterwards; with it the batches can still be diluted, topped up or left to run out from any wallet.
What the teardown publishes, and when, is in docs/Account-State.md, "Account deletion".

## Dev and testing

**Locally only one method really settles, and it is the built-in one over the direct rail.**
The widget settles on Gnosis mainnet against the mainnet PostageStamp; pointed at a local chain it
has nothing to settle on. Relay cannot be reproduced locally either — it is an intent/solver network,
so quotes come from a hosted API and deliveries from off-chain solvers paying out on real Gnosis. So
everything below — and every chain-bound test — exercises the built-in path over the direct rail, and
the widget's own settlement is only ever proven on mainnet.

What the default method has instead, off mainnet, is a simulation: `/dev` → **Chain** → **Simulated
purchase** makes `openStampPurchaseWidget` fabricate the settled batch — or an error — in place of
the payment, which is what keeps that method's own screens reachable at all here. The batch exists
nowhere on chain, so extend and resize cannot act on it; the toggles reach nothing but the widget,
and are off in production.

What can be exercised locally, for the built-in method, is the two rails that stand in for Relay:

- **Gnosis direct**, against any endpoint answering as chain 100 — no bridge, no solver, no invented
  price, and the same code as production. `resolvePaymentRail()` offers it first, so it is what a
  local payment normally takes.
- **The local rail**, under `pnpm dev:local`, which adds a bare anvil on chain 31337 and a solver
  that fills from it. The wallet signs a real deposit there, the faucet then plays solver and delivers
  the xDAI, and the real Sushi swap runs on top. This is what makes the
  method → connect → configure → wallet-approval half of the flow exercisable at all. The chain is
  offered to the wallet through the `wallet_addEthereumChain` path already in the flow, but the
  **money is not**: no rail funds the payer, so the connected wallet must already hold what it pays
  with (/dev → Chain → Faucet, or anvil's first key).

Chain id alone cannot keep the local chain and the real one apart — it answers 100 on purpose, so a
wallet that already has real Gnosis configured satisfies a switch to 100 without ever seeing the
local RPC, and the transfer that follows would move REAL xDAI to an address only this machine holds
the key for. `walletChainRefusal` compares **genesis hashes**, which a chain cannot borrow, and fails
closed: a wallet that will not say which chain it is on is refused unless the app's own endpoint is
proven mainnet. The Relay rail makes the mirror check before signing on a Gnosis source
(`assertWalletOnGnosis` in `relay.ts`) — it signs on chain 100 too, and the dialog's own switch is
skipped when the wallet is recorded as already there, so each rail proves the chain itself rather
than trusting a record.

The comparison is against the **endpoint's own** genesis (carried on `ChainIdentity`), not against
"is either side mainnet". Two chains that are both not mainnet are still two chains, and a wallet
left on Ethereum — or on yesterday's anvil — matched a dev endpoint on every question but that one,
which is the same transfer into nowhere as the mainnet case with less to show for it.

The `/dev` faucet hands out all four assets, because the baked chain stocks it
with them (bee-compose #28, in 0.3.0) — testing a token payment otherwise starts
with trading for the token, on the very pools the test is about.

A green local run therefore says nothing about the bridged rail. `relay.live.test.ts` contract-tests
Relay's **quote** against the live API (`pnpm --dir wallet test:live`, which CI runs from
`./wallet`; the root `pnpm test:live` is `lib/`'s own live suite) — the only thing that catches our
request or response mapping drifting from theirs. CI runs it on a PR that touches the payment code,
on every push to `main` and nightly (`live-contracts.yml`). Everything downstream of it — routing,
the real step model, delivery, refunds — has no automated coverage; it has been verified by hand,
with a real cross-chain payment carried end to end on the production rail. An automated canary is
tracked in [#542](https://github.com/snaha/swarm-id/issues/542).

A green local run must never be read as "the payment path works". The local rail rehearses the UX
only — Relay's pricing, routing and refund semantics stay untested. The step shape is mirrored,
though: paying in the mock USDC takes an approve before the deposit and the solver pulls the token,
the way an ERC-20 source behaves on Relay.

Tests that do not need a payment fund the postage signer **out of band** first (`fundPostageSigner` in
`ui/tests/helpers.ts`, the same chain faucet a developer uses by hand). The operation then finds the
funds already at the owner address, `ensureFunded` short-circuits, and no payment screen opens —
because nothing needs paying for, not because a rail was suppressed.
`ui/tests/payment-rail.test.ts` is the suite that deliberately does not prefund, so the screens open
and the rail runs end to end: method → connect → configure → pay, then a real deposit on the source
chain, the solver's delivery, the real Sushi swap and the real `createBatch`. Isolated component
tests would re-cover those same screens with nothing behind them, so that tier is not planned.

A build has no dev rail, so `ui/tests/production-payment.test.ts` pays through the **built** identity UI
and the wallet app's Docker image, with the real Relay rail and SDK, in Chromium, Firefox and WebKit
(`pnpm --filter @swarm-id/ui test:production`). Relay's answers are recorded and the wallet only keeps
what it was asked to send, so it proves which transaction is signed, not that Relay delivers. It also
has a wallet app claim a payment nobody made, and checks that the owner key spends nothing.

One delivery hazard is worth knowing while reading this: a native transfer to an address that has
authorised an EIP-7702 delegate executes that delegate's fallback, so the 21 000 gas a transfer to a
plain EOA costs is not enough and the transfer reverts. Every postage signer authorises the delegate
permanently on its first bundled operation, so from a drive's second paid operation onward the
recipient is a delegated address. `estimateTransferGas` (`multichain/src/rpc.ts`) estimates rather
than assumes; whether Relay's own solver does is what the canary has to establish.

## Out of scope

- **Extending or resizing through the widget.** Its ABI cannot, so those dialogs list one method.
  Contributing `mode=topup` upstream to `ethersphere/multichain-widget` would change that, and is not
  planned here.
- **Retiring either method.** Which one eventually wins is a decision for after the built-in engine
  has a mainnet season behind it; until then both are shipped and the older one leads.

## Files and tests

| Path                                           | Role                                         |
| ---------------------------------------------- | -------------------------------------------- |
| `wallet/src/payment/pay.svelte`                | the screens from connecting to signing       |
| `wallet/src/payment/payment-rail.ts`           | the `PaymentRail` contract (leaf module)     |
| `wallet/src/payment/relay.ts`                  | bridged rail over `@relayprotocol/relay-sdk` |
| `wallet/src/payment/gnosis-direct.ts`          | same-chain rail on Gnosis                    |
| `wallet/src/payment/resolve-rail.ts`           | per-token composition and selection          |
| `ui/src/lib/wallet-app/`                       | the protocol, and opening the app            |
| `ui/src/lib/payment/funding-quote.ts`          | `quoteFunding`, compiled by both apps        |
| `ui/src/lib/payment/funding.ts`                | `planSettlement`, `settleFunding`            |
| `ui/src/lib/payment/bzz-price.ts`              | BZZ→USD rate for the dialogs' cost estimates |
| `ui/src/lib/payment/funding-request.svelte.ts` | `createFundingRequester`                     |
| `ui/src/lib/components/payment-dialog.svelte`  | the method chooser                           |
| `ui/src/lib/payment/multichain-widget.ts`      | the widget popup's URL and its messages      |
| `wallet/src/dev/local-payment-rail.ts`         | local stand-in rail                          |

- Units: `funding-quote.test.ts` (the quote's arithmetic, `priceImpactRefusal`), `funding.test.ts`
  (what is swapped, whatever was reported), `wallet-task.test.ts` (how a payment in the app can end),
  `resolve-rail.test.ts`, `gnosis-direct.test.ts` (the genesis-hash
  refusals, the token leg's buffer, and the gas-only refusals), `payment-rail.test.ts`
  (add-then-switch), `display-amount.test.ts`, `funding-request.svelte.test.ts` (what
  each kind of cancel — the widget choice included — does to a payment already in flight),
  `multichain-widget.test.ts` (the widget's message parsing, which is the untrusted half of that
  path), `local-payment-rail.test.ts`, `relay.test.ts` (the delivery bound).
- Live contract test: `relay.live.test.ts` (`pnpm --dir wallet test:live`).
- E2E: `ui/tests/payment-rail.test.ts` (payment screens end to end),
  `ui/tests/production-payment.test.ts` (the production builds, through the Relay rail),
  `ui/tests/drive-onchain.test.ts` (the engine's flows), `ui/tests/delete-account.test.ts`
  (deletion; its synced tests run in the Three Devices workflow).
- Deletion units: `delete-dilution.test.ts`, `drive-operation.test.ts` (`runDeleteDilution`),
  `ui/src/lib/delete-account.test.ts`.
