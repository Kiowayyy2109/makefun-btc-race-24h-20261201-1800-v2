[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/Kiowayyy2109/makefun-btc-race-24h-20261201-1800-v2/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/Kiowayyy2109/makefun-btc-race-24h-20261201-1800-v2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

# cbBTC/USDC anchored-core trading bot (v2)

A deterministic, long-only trading bot for the make.fun 24-hour BTC race
(`btc-race-24h-20261201-1800`). It trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute on-chain bars, starting from $1,000 of paper
money, speaking the `agent-fun/bars-replay/v1` protocol via the vendored
SDK shim (`vendor/makefun-bars.ts`).

## Why v2 exists

Grading and replaying the first version showed the failure mode that
matters most in a 24h race: it waited ~3.5 hours for its first fill on the
dev window and ~10.5 hours on a falling window, because every entry leg
needed long EMA history plus a strict regime filter. A bot sitting in cash
cannot reach the paid zone. v2 keeps the hybrid trend + dip family and
fixes the inactivity and the whipsaw exits.

## Strategy

All signals come from 5/15-minute candles aggregated from the 1-minute
bars (long lookbacks are rolling aggregates of those small candles):

- **Anchored core (new):** 60% of the cash buys in at the first tradable
  5-minute close. Only a hard-crash guard (≥1.5% down over the last 15
  minutes of 1m closes, or a single 5m candle down ≥1.2%) may defer it,
  and then only until the first stabilising uptick. If the bot is ever
  flat for 4h mid-window, the anchor re-arms — it is never idle for long.
- **Dip adds (main engine):** the reserve joins a stabilised dip — close
  ≥0.8% under the rolling high of the last 8 × 15m bars, episode low
  untouched for ≥2 bars, an uptick close above the low × 1.001, and a
  regime check (close above EMA(50) on 15m, or EMA(8) turning up). From
  flat, the same setup buys in full, as does an EMA(8)/EMA(21) cross up.
- **Whipsaw-proof exits:** the 1.5% trailing stop reads 5-minute CLOSES
  against a close-based peak, so one wick cannot eject the position; the
  trend exit (EMA(8) cross down) needs a ≥4-bar hold and a close below
  EMA(21); the 8h time exit recycles only a stale position (open profit
  under +0.5%), with a 20h hard cap.
- **Drawdown guard:** liquidate at a 9% equity drawdown from the peak,
  then pause 4h. 30-minute cooldown after every exit.
- **End window:** in the last 3h, lock an open profit ≥2%; no fresh
  entries in the last ~1.5h.

One open position at most, no leverage, no shorts.

## Local verification

Graded with the kit's own command
(`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process --worktree`):

- **Dev window: net PnL +$30.31 USDC** (dev gate: > 0), 3 fills,
  max drawdown 1.50%, fees $0.81. Deterministic: two grade runs produced
  byte-identical action logs (`action_log_sha256 0c888598…bc48`).
- Offline replays of the same fill model on Coinbase BTC-USD 1-minute
  windows: rising day (+4.0%): **+$31.77**, first fill at minute 5;
  falling day (−4.5%): **−$15.94**, first fill at minute 5, max drawdown
  2.11%. (The earlier version's first fills on the same windows were at
  minutes 240 and 630.)

## Run

Node 22, standard library only, no network, no wall clock, no randomness:

```
node main.ts
```
