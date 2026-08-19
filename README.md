# Uniswap v3 LP Range Advisor

Read-only advisor that analyses a Uniswap v3 pool's last 365 days of hourly
price history and proposes nine candidate liquidity ranges, each backtested
walk-forward against the pool's own realised price path.

**Live:** https://uniswap-v3-range-advisor.vercel.app

The app never signs a transaction. No approvals, no minting, no wallet writes.

---

## What it does

1. Fetches 365 days of hourly candles from the Uniswap v3 subgraph.
2. Auto-detects price orientation against tick-derived truth (see below).
3. Estimates annualised close-to-close realised volatility.
4. Generates nine nested ranges — three horizons (30/7/1 days) × three width
   targets — snapped to the pool's tick spacing so they are actually mintable.
5. Backtests every band walk-forward: anchors stepped through history, each one
   scored only on prices it could not have seen.

## The problem it is built around

Uniswap orders pool tokens by address, so `token0` is often the stablecoin. In
the ETH/USDC 0.05% pool `token0 = USDC` (6 decimals) and `token1 = WETH` (18).
The subgraph's derived price fields have had genuinely ambiguous direction
across versions.

Guessing wrong is the worst kind of bug available here: nothing throws, every
number stays plausible (3000 vs 0.00033), and every downstream volatility, fee
and IL figure is silently wrong.

So the layer never assumes. It calibrates against `tick`, which is protocol
state rather than a derived field:

```
P_tick = 1.0001^tick · 10^(dec0 - dec1)     // token1 per token0, human units
```

Two signals decide direction. The primary one is co-movement — does `close`
move *with* the tick or *against* it — tested for sign certainty rather than
effect size, so it works identically at 3000 and at 1.0000. The secondary one
is the level residual, which is decisive far from parity and structurally
useless near it. Pegged pools (USDC/DAI) are admitted by the first and would be
refused by the second; that is exactly why the first leads.

When the two conflict, the layer refuses rather than picking a winner.

## Design stance: refuse rather than guess

Every failure mode that could produce a plausible-but-wrong number throws with a
named code instead:

| Code | Meaning |
|---|---|
| `ORIENTATION_UNCERTAIN` | Direction not decisive, or the two signals disagree |
| `PRICE_LEVEL_MISMATCH` | Direction known but absolute level does not match the tick basis |
| `INCOMPLETE_SERIES` | A time window could not be fetched — names the missing ranges |
| `STALE_SUBGRAPH` | Index is behind wall-clock — names the lag |
| `SCHEMA_MISMATCH` | Subgraph does not expose the entities this client needs |
| `CONFIG_ERROR` | Missing env var, or the gateway rejected the key |

A partial series is never served: a hole in the interior is invisible to a
span-based coverage check, and volatility maths would run straight across it.

## Running locally

```bash
npm install
cp .env.example .env.local   # fill in both values
npm run dev
```

```bash
npm run verify   # typecheck + fixtures + offline checks, no API key needed
npm run sanity   # acceptance run against the live subgraph, needs a key
```

| Script | Covers | Needs a key |
|---|---|---|
| `npm run fixtures` | Orientation, volatility, ranges, backtest, advisor | no |
| `npm run offline` | Windowing, cache, route wire format, credential scrubbing | no |
| `npm run rehearse` | Drives the acceptance script against a simulated subgraph | no |
| `npm run sanity` | Two real pools, one volatile and one pegged | **yes** |

See [README-datalayer.md](README-datalayer.md) for the data layer in depth and
[DEPLOY.md](DEPLOY.md) for deployment.

## Known limitations

- Bands report in-range probability. **Expected fees, impermanent loss and
  rebalance cost are not implemented yet.**
- The `confidence` label describes the hourly in-range target, not the
  probability of never being knocked out over the horizon. Those differ, and
  the gap widens with horizon — read `breach-free` for the second question.
- `PoolHourData.liquidity` is an end-of-hour point sample, not an hourly
  average. Any future fee-share estimate inherits that approximation.
- Repaired OHLC rows only ever widen high–low, biasing range-based volatility
  estimators upward. The count is surfaced as `meta.repairedRows`.

## Stack

Next.js 15 (App Router) · TypeScript strict · The Graph decentralised network ·
GeckoTerminal fallback · Vercel
