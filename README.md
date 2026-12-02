# btc-race-24h-1800-bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/albertod12-ops/btc-race-24h-1800-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/albertod12-ops/btc-race-24h-1800-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Vol-scaled dip-rider BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty ($100 in USDC). It trades cbBTC/USDC minute by minute: it buys pullbacks only inside a confirmed uptrend (close above a rising EMA75 and above EMA180), sizes the first tranche at 50% and adds the rest only once the position proves itself (+0.8%), splits entries across bars to cut constant-product price impact, takes partial profit at a vol-scaled target, and protects the downside with a vol-scaled trailing stop that loosens to 2.2% in high-vol bull runs (clip(1.5·σ·√240, 1.0%, 2.2%) once the peak gain passes +3%), a -1.5% disaster stop, and a cash-only default in downtrends. A disaster stop or regime exit cancels a pending buy TWAP and sells the whole position instead of sending the next slice.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 (NDJSON on stdin/stdout), stdlib only, no network, no clock, fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rbvcjbg9&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
