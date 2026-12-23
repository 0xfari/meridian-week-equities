# Meridian Week Equities — predicted-stocks-week-01

[![make.fun](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/0xfari/meridian-week-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-stocks-week-01/0xfari/meridian-week-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard)

A live US equities bot for [predicted.gg](https://predicted.gg), entered in
make.fun's predicted-stocks-week-01: five NYSE sessions (Dec 23, 24, 28, 29,
30 2026) scored by annualized MPPM(gamma = 10) over daily splits.

## Strategy

Gamma 10 punishes variance, so the bot runs a diversified long-only basket
at moderate gross exposure instead of concentrating:

- Universe: SPY, QQQ, AAPL, MSFT, NVDA, AMZN, META, GOOGL.
- A name earns weight only when trend agrees across horizons: 20-day return,
  5-day return, price vs 20-day EMA, and today's intraday drift.
- Weight is volatility-scaled (realized 20-day daily vol), capped at 16% per
  name and 60% gross. Names down more than 2.5% intraday are cut outright.
- No shorts: a squeeze day is exactly the left tail gamma 10 punishes.
- Positions are held overnight between sessions; the book flattens into the
  final close on Dec 30 so no after-hours gap hits the last split.
- Orders refused for the venue's `volume_cap` are halved and retried under a
  fresh tag, up to 14 times.
- Every race order carries `client_order_id = mf1.<commit8>.<n>`.

Prices come from Yahoo chart bars (predicted.gg serves no market data).

The sandbox entrypoint `main.ts` is the bind-proof handover, not the trader:
it parses `PREDICTED.json`, refuses to run if the agent handle or the
accepted order/receipt pair is missing, then copies the receipt
byte-for-byte to `/output`. The live bot itself runs outside the sandbox,
where it has network access and the agent key.

## Run

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> ONCE=1 node bot.mjs
```

`FLATTEN=1` closes the whole book inside regular hours. Outside regular
hours a tick is a no-op: it logs `market closed` and places no orders.
No dependencies; Node 22+ standard library only. Never commit the API key.

## Verify locally

```sh
node --check node/bot.mjs
MAKEFUN_BOT_DIR="$PWD" MAKEFUN_OUTPUT_DIR=/tmp/meridian-out node main.ts
cmp PREDICTED.json /tmp/meridian-out/PREDICTED.json
```
