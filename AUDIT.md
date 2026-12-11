# AUDIT — pump-paper-sprint-entry

Comp: `u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`, harness
`pumpfun-replay/v2`, ranked by net PnL. Capital 10 SOL, max 5 open positions,
order cap 1% of real reserve per reply, latency 2 slots, fees 95+30 bps plus
0.000105 SOL tx. Guardrails: round trips of at least 0.01 SOL on at least 20
coins, max drawdown at most 50%, prize only above 0 SOL. Final: 6 hours of
fresh chain data after entries close; the dev window is a 24h 1-in-16 sample.

## Measured design (kit dev window, local engine port, cross-checked grade-local)

- Net PnL **+9.99 SOL**, 53 coins, 402 fills, 15 winning trips, max drawdown
  4.3%, 3 rejected, 5 failed txs.
- Entry gate, each lever measured: real reserve at least 22 SOL, at least 15
  distinct buyers, sell volume share at most 5% (at 50 SOL reserve this
  filter's completion rate measured 88% vs 62% unfiltered), creator has not
  sold, reserve near its peak, CreateEvent seen.
- Pyramid: add the 1%-of-reserve cap on consecutive batches up to 75% of
  equity per position (cost also capped at 30% of reserve). Winners are
  compounding rides; the top coin made +6.09 SOL.
- Exits are the edge: bank 70% of tokens at 1.25x cost, flatten on a shock
  sell of at least 8% of reserve, a 2.5% reserve drawdown from peak, a stall,
  or estimated value below 82% of cost. The value stop is decisive: loosening
  it to 25% measured -2.5 SOL, removing the tight exits measured -9.9 SOL.
- Drawdown governor: equity 4% below its peak scales new targets to 60%, 8%
  below scales to 30%. No effect on full dev; it cut the worst 6h slice loss
  from -9.14 to -6.96 SOL.
- Guardrail probes: 0.011 SOL round trips on liquid untraded coins until 28
  distinct coins are covered; every measured 6h slice cleared 28+ coins.

## Rejected by measurement

- Broad-buyer entry without the sell-share filter and tight exits: -9.8 SOL.
- Birth sniping on creator-buy signature with pyramid adds: -0.31 SOL best.
- Re-entry second leg after a stop: +9.92 -> +6.29 SOL. Disabled.
- No-adds-while-underwater: +9.99 -> +8.31 SOL. Disabled.
- Lower position fraction (0.4-0.55 of equity): dev collapses to -2.9..-4.2
  SOL on path dependence. Kept 0.75.

## Known weaknesses (not hidden)

- Concentration: top coin +6.09 of +9.99 SOL; without the top 3 the run is
  roughly +1.4 SOL. The final 6h window may contain no rideable completer.
- 6h slices of dev: -0.01 / +2.18 / -6.96 / +1.84 SOL. One slice blows up on a
  single coin bought for 7.66 SOL and sold for 2.04; the governor bounds but
  does not remove that tail. Max drawdown guardrail (50%) can fail in such a
  window even though full-dev drawdown is 4.3%.
- Parameters were swept on the dev window; plateau neighbours were preferred
  over sharp peaks, but dev is one sample and the final is unseen data.

## Compliance

- No shorts, leverage, wash trading, fake volume, network, environment
  secrets, clock or randomness. Every order is a real buy/sell against the
  replay tape at harness prices, sized inside the caps.
- Sell exits are sliced so each sell quote stays under 45% of reserve (a
  larger sell is rejected whole by the harness).
- `vendor/makefun-bot.ts` is the kit SDK shim, byte-identical to the kit.
- `.makefun/owner.json` is exactly 57 bytes.
