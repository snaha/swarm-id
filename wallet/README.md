# @swarm-id/wallet

Connects an Ethereum wallet for the identity UI, and takes payments with one, on an origin of its own. Why, and the protocol:
[docs/Wallet-Origin-Isolation.md](../docs/Wallet-Origin-Isolation.md).

It has its own lockfile. From the repository root: `pnpm dev:wallet` (`:5530`), `pnpm build:wallet`,
`pnpm check:wallet`.

`PUBLIC_IDENTITY_ORIGINS` names the origins a build takes tasks from, separated by spaces. A build
without it serves nobody.

The WalletConnect project id is committed (`src/wallet-connect.ts`). `PUBLIC_WALLETCONNECT_PROJECT_ID`
picks another Reown project; register every origin the app is served from with it.

`pnpm --dir wallet test:live` asks Relay's real API for prices. It needs `RELAY_API_KEY`.

## Deployment

A release deploys it to [fly.io](https://fly.io) (`fly.toml`, `.github/workflows/deploy-do.yml`),
before the identity UI that embeds it. Once, by hand:

1. Create the app: `fly apps create swarm-id-wallet`
2. Give it its addresses: `fly ips allocate-v4 --shared -a swarm-id-wallet`, and
   `fly ips allocate-v6 -a swarm-id-wallet`
3. Ask for the certificate: `fly certs add wallet.swarm-id.snaha.net -a swarm-id-wallet`, and set
   the DNS records it prints
4. Save the output of `fly tokens create deploy -a swarm-id-wallet` as the repository secret
   `FLY_API_TOKEN`
5. Allow `https://wallet.swarm-id.snaha.net` on the WalletConnect project in the Reown dashboard
