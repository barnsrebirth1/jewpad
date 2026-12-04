# JewPad holder drops bot

Every 10 minutes (at :00, :10, :20 ...) this bot:

1. Takes the SOL that JewPad launch fees sent to the fee wallet (keeping 0.02 SOL for fees).
2. Buys $JEWPAD with it on pump.fun / PumpSwap.
3. Burns half of what it bought.
4. Sends the other half to every wallet holding at least 0.2% of the $JEWPAD supply, split by how much each holds.

Pools, bonding curves and the fee wallet are skipped automatically. If the pot is under 0.01 SOL it waits for the next round.

## Railway variables

| Variable | What to put |
|---|---|
| `WALLET_SECRET` | The fee wallet's private key. Paste it yourself in Railway only. |
| `JEWPAD_MINT` | The $JEWPAD contract address. |
| `RPC_URL` | A Helius RPC URL (free key at dashboard.helius.dev). Public RPCs block holder lookups. |
| `SUPABASE_URL` | `https://aghdonrkjvyzkzreyhja.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Supabase secret key, so the bot can post drop stats to the site. Paste it yourself. |
| `EXCLUDE` | Optional. Comma-separated wallets that never get drops (your dev wallet). |

Optional: `MIN_HOLD_PCT` (default 0.2), `BURN_SHARE` (0.5), `INTERVAL_MIN` (10), `DRY_RUN=1` to test without sending anything.

Root directory on Railway: `bot`. Start command: `npm start`.
