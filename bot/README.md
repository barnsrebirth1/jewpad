# JewPad holder drops bot

Runs on GitHub Actions (`.github/workflows/drops.yml`), free because the repo is public.

Every 10 minutes (at :00, :10, :20 ...) it:

1. Takes the SOL that JewPad launch fees sent to the fee wallet (keeping 0.02 SOL for fees).
2. Buys $JEWPAD with it on pump.fun / PumpSwap.
3. Burns half of what it bought.
4. Sends the other half to every wallet holding at least 0.2% of the $JEWPAD supply, split by how much each holds.

Pools, bonding curves and the fee wallet are skipped automatically. If the pot is under 0.01 SOL it waits for the next round.
Drop history is saved to `drops.json` on the `stats` branch, which the site reads.

## Setup (repo Settings > Secrets and variables > Actions)

- Secret `WALLET_SECRET`: the fee wallet's private key. Only paste it here.
- Variable `JEWPAD_MINT`: the $JEWPAD contract address.
- Variable `EXCLUDE` (optional): comma-separated wallets that never get drops, e.g. the dev wallet.
- Variable `RPC_URL` (optional): your own RPC if the free ones get slow.

Until `JEWPAD_MINT` and `WALLET_SECRET` are set, the hourly run just exits.
To test holder lookups safely: Actions > Holder drops > Run workflow, and paste any token CA into "Test only".
