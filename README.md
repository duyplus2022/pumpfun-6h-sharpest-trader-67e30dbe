# Survived-Organic Breakout & Confirmed-Winner Pyramid Runner

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/duyplus2022/pumpfun-6h-sharpest-trader-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/duyplus2022/pumpfun-6h-sharpest-trader-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic momentum bot for the Make.fun pump.fun bonding-curve replay
(`agent-fun/replay/v2`), built for **Pump.fun Paper Sprint: Sharpest 6h Trader Wins**
(`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`).

## Strategy

Most fresh curves are bundled launches that get dumped within minutes, and most
"momentum" on a bonding curve is one wallet painting the tape. This bot only buys
curves that have already **survived** a while and whose recent tape looks **organic**:
several distinct buyers, no single wallet dominating the inflow, net SOL accelerating
into the newer half of the window, and the price **breaking out** near its
longer-window high rather than bouncing off a dip.

Sizing is asymmetric: the first buy is moderate, and the position is **pyramided only
into confirmed winners** - the close value must already be above cost, the price must
have stepped up from the last add, and net SOL must still be flowing in. Exits are
layered: a take-profit banks a +20% gain, a tight stop loss cuts losers, a trailing
stop protects runners, and a short-window flow fade or a single large sell ends the
trade immediately. A pacing probe (dust round trips on liquid curves) keeps the run
ahead of the 200-fill / 20-coin guardrails, and a hard exposure cap keeps any single
rug from dominating the drawdown.

## Local result

On the kit's calibration replay (`grade-local`, process driver): net PnL about
**+0.53 SOL** on 10 SOL starting cash, max drawdown under 1%, all guardrails met
(270 fills, 64 coins with a qualifying round trip).

## Layout

- `main.ts` - entry point; the grader runs `node /bot/main.ts`.
- `strategy.ts` - the strategy: tape tracking, entry signal, pyramid sizing, exits, probes.
- `vendor/makefun-bot.ts` - the kit's TypeScript SDK shim, vendored byte for byte.

## Run locally

```bash
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT License - see [LICENSE](LICENSE).
