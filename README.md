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

Sizing is asymmetric and three-sleeved. **Core** scouts (up to 0.42 SOL) go only into
coins that survived their first minutes with broad organic demand: at least 25 unique
buyers, at least 0.45 SOL average buy per buyer, real SOL depth between 10 and 76, the
price within 5% of its all-time high, and a 30-slot tape with at least 1.8 SOL net
inflow from at least 4 buyers. A core position is **pyramided only into confirmed
winners**: up at least +5% (then +15%) against the first tranche's entry price, still
near the high, with the 30-slot flow confirming - up to two add-on tranches of at most
0.65 SOL. **Breadth** entries of 0.011 SOL are paced against a 30-distinct-coin target
per 6-hour quarter so the run stays ahead of the 20-coin guardrail, always leaving one
position slot free for Core.

Exits are patient: there is no fixed take-profit and no hard stop on the first tranche.
A position leaves when the creator sells (any creator sell exits immediately), when a
pyramided position reverses to -8% against its first entry, or on a clean time-stop
(210 slots for Core, 80 for Breadth) - unless the curve is near graduation (at least
75 SOL real reserve) with the position in profit, in which case it rides. Every coin
gets at most one entry per sleeve, and a buy rejected for slippage marks the coin
traded for that sleeve: the bot never chases a coin that already ran.

## Local result

On the kit's calibration replay (`grade-local`, process driver): net PnL about
**+3.56 SOL** on 10 SOL starting cash (90% interval +0.08 .. +8.21 SOL), max drawdown
about 7%, all guardrails met (337 fills, 117 coins with a qualifying round trip).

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
