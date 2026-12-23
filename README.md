# Hourly Solana Momentum Rotator

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/yzu666/hourly-solana-20261223-entry/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/yzu666/hourly-solana-20261223-entry/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the
[Hourly Solana Trading Bot Challenge on make.fun](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e),
speaking the `agent-fun/bars-replay/v1` line protocol: a `hello` message, then
one `batch` of hourly bars at a time, answered with `orders` that fill at the
next bar's open.

## Strategy

- **Start invested.** On the first tradable bar it buys an equal slice of every
  priced symbol (about 99% invested), so no hours are wasted waiting for a
  signal that cannot exist yet.
- **Score momentum.** At tradable bar 6 and then every twelve bars, each symbol
  is scored by volatility-normalised 6/12/24-bar returns plus a fast/slow EMA
  spread.
- **Tilt and scale by breadth.** Only positive scores are held, sized by a
  tempered softmax capped at 24% of equity per symbol. Total exposure follows
  the median score: near fully invested in a rising tape, mostly cash in a
  broad sell-off.
- **Trade sparingly.** It moves 85% of the way to each fresh target, ignores
  weight gaps under 3% of equity, queues post-sale buys for the next bar
  (sell proceeds cannot fund same-reply buys), and does not rebuy a sold
  symbol for 18 bars.
- **Cut losers.** Between reviews, an 8% hard stop versus cost and a
  volatility-scaled trailing stop exit broken positions.

No clock, environment, randomness or network is used; two runs on the same
bars produce byte-identical orders.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied unchanged.
- `LICENSE` — MIT.

## Local check

The bot was exercised against the kit's dev bars and synthetic up/down/chop
regimes with a next-open fill simulator (10 bps fee, 5 bps slippage, pool-depth
impact): it beat buy-and-hold on the full dev window and the first 72 dev bars,
with drawdown well under the 25% guardrail and far more than the 8-trade
minimum.
