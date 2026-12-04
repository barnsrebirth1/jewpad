# JewPad holder drops bot

Runs on GitHub Actions (`.github/workflows/drops.yml`), free because the repo is public.

Every 10 minutes (at :00, :10, :20 ...) it:

1. Drips a slice of the drop reserve (the $JEWPAD sitting in the fee wallet) to holders, even if nobody launched. By default each round sends 1/4320 of the reserve (`DRIP_DAYS` = 30), so it shrinks slowly and never runs dry.
2. Takes the SOL that JewPad launch fees sent to the fee wallet (keeping 0.02 SOL for fees) and buys $JEWPAD with it.
3. Burns half of what it bought, and adds the other half to this round's drop.
4. Sends the drop to every wallet holding at least 0.2% of the $JEWPAD supply, split by how much each holds.

To fill the reserve, send $JEWPAD to the fee wallet. Top it up any time.

Pools, bonding curves and the fee wallet are skipped automatically. If the pot is under 0.01 SOL it waits for the next round.
Drop history is saved to `drops.json` on the `stats` branch, which the site reads.

## Setup (repo Settings > Secrets and variables > Actions)

- Secret `WALLET_SECRET`: the fee wallet's private key. Only paste it here.
- Variable `JEWPAD_MINT`: the $JEWPAD contract address.
- Variable `EXCLUDE` (optional): comma-separated wallets that never get drops, e.g. the dev wallet.
- Variable `RPC_URL` (optional): your own RPC if the free ones get slow.

Until `JEWPAD_MINT` and `WALLET_SECRET` are set, the hourly run just exits.
To test holder lookups safely: Actions > Holder drops > Run workflow, and paste any token CA into "Test only".
