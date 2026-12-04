# JewPad holder drops bot

Runs on GitHub Actions (`.github/workflows/drops.yml`), free because the repo is public.

Every 10 minutes (at :00, :10, :20 ...) it:

1. Takes the SOL that JewPad launch fees sent to the fee wallet (keeping 0.02 SOL for fees), buys $JEWPAD with it and burns 100% of it.
2. Claims $JEWPAD's pump.fun creator fees and pays them out in SOL to every wallet holding at least 0.2% of the supply, split by how much each holds. The dev keeps none.

For step 2 the fee wallet has to be $JEWPAD's creator: launch $JEWPAD from the fee wallet as a normal creator-fee coin (not Holder Rewards).
Pools, bonding curves and the fee wallet are skipped automatically. If the pot is under 0.01 SOL it waits for the next round.
Drop history is saved to `drops.json` on the `stats` branch, which the site reads.

## Setup (repo Settings > Secrets and variables > Actions)

- Secret `WALLET_SECRET`: the fee wallet's private key. Only paste it here.
- Variable `JEWPAD_MINT`: the $JEWPAD contract address.
- Variable `EXCLUDE` (optional): comma-separated wallets that never get drops, e.g. the dev wallet.
- Variable `RPC_URL` (optional): your own RPC if the free ones get slow.

Until `JEWPAD_MINT` and `WALLET_SECRET` are set, the hourly run just exits.
To test holder lookups safely: Actions > Holder drops > Run workflow, and paste any token CA into "Test only".
