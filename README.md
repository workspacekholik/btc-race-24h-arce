[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/workspacekholik/btc-race-24h-arce/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/workspacekholik/btc-race-24h-arce/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

# ARCE — Apex Regime-Convexity Engine

A causal, deterministic 1-minute cbBTC trading bot for the 24h race
(`btc-race-24h-20261201-1800`). Node 22, zero external dependencies,
`main.ts` at the repository root with the kit's `vendor/makefun-bars.ts` shim.

Strategy: 2-bar AMM impact-splitting, dual causal entry triggers (trend
breakout + V-bottom sniper), tiered volatility-trailing profit-lock with a
risk shield, and a bear-day micro-trade compliance shield (min 1 trade).

Dev grade (frozen 24h window, grade-local): net PnL **+$34.74**, 10 trades,
max drawdown 1.23%, 2x-fee net PnL +$32.67. See BUILD_NOTES-arce.md in the
dev directory for the full verification record.
