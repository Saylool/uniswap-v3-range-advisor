# Data layer — Uniswap v3 LP range advisor

Read-only historical data for Uniswap v3 pools on Ethereum mainnet: 365 days of
hourly candles, normalised to one unambiguous price convention, on a gap-free
hourly grid.

**This is stage 1 only.** No volatility math, no range generation, no
backtesting, no UI. Later stages consume `PoolSeries` and nothing else.

---

## Quick start

```bash
npm install
cp .env.example .env.local   # then fill in both values — see .env.example
npm run sanity               # verification report, exits non-zero on failure
```

Run the API locally (requires `next`, `react`, `react-dom` to be installed):

```bash
npm run dev
```

```bash
curl 'http://localhost:3000/api/pool/0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640?days=365'
```

### Configuration

Both variables are **server-side only**. Never prefix either with
`NEXT_PUBLIC_` — that would inline your billable Graph key into the browser
bundle.

| Variable | Meaning |
|---|---|
| `THEGRAPH_API_KEY` | Gateway key from The Graph Studio |
| `UNISWAP_V3_SUBGRAPH_ID` | Subgraph ID — **look this up in The Graph Explorer yourself**; see `.env.example` |

A missing variable logs a `FATAL CONFIG` line on the first import and returns a
`CONFIG_ERROR` from every request. A *rejected* key (HTTP 401/403, or the
gateway's auth error at the GraphQL level) is also reported as `CONFIG_ERROR`
and is deliberately **not** maskable by the fallback — otherwise a revoked key
would quietly serve degraded GeckoTerminal data forever while the app looked
healthy. A *wrong* subgraph ID does not error at all —
it silently returns empty results, which surfaces here as `POOL_NOT_FOUND` for a
pool you know exists. Suspect the ID first when that happens.

---

## The one thing to understand: price orientation

The canonical convention, enforced everywhere outside the UI layer:

```
price == amount of token1 per 1 token0, in HUMAN units (decimals applied)
P     == 1.0001^tick * 10^(dec0 - dec1)
```

Uniswap orders pool tokens by address, so `token0` is frequently the
stablecoin. In the ETH/USDC 0.05% pool, `token0 = USDC` (6 decimals) and
`token1 = WETH` (18). A canonical price there is therefore ~`0.00052` WETH per
USDC, **not** ~`1900`. The UI flips it at render time; nothing else does.

The subgraph's `open/high/low/close` on `PoolHourData` have had genuinely
ambiguous direction — the naming reads both ways and the semantics have differed
across subgraph versions. So the layer **never assumes**. `tick` is protocol
state rather than a derived field, and it is the ground truth both signals below
are measured against.

### Primary signal: co-movement (first differences)

`P_tick` is monotonically increasing in `tick`, so a canonical `close` must move
**with** the tick and an inverted one **against** it:

```
rho = corr( Δln(close), Δtick )        rho > +0.9 => direct,  rho < -0.9 => inverted
```

Only consecutive real hours are paired (`Δt === 3600`), and only pairs that
actually moved (`|Δtick| >= 1`) — a gap-filled hour repeats the previous close
and would dilute the signal, and a pair with no tick movement carries no
directional information at all.

This is **scale-free**: the `10^(dec0-dec1)` factor is constant and cancels in
first differences, so it works identically at 3000 and at 1.0000.

### Secondary signal: level residual

`median|ln(close / P_tick)|` against `median|ln((1/close) / P_tick)|`, decisive
when the winner is under 0.01 and beats the loser by 5×. Median, not mean — a
handful of MEV-distorted hours must not swing the verdict.

### Why levels alone are not enough

For a pegged pair (USDC/DAI, USDC/USDT) the canonical price is ~1.0, so
`close ≈ 1/close` **by construction** and the two hypotheses are
indistinguishable at the level. That is structural, not a tuning problem.

It is also unstable: `scripts/fixtures.ts` runs six independent peg histories
with identical parameters, and the level separation swings between ~2× and ~12×
depending on nothing but where the peg happened to sit that year, while `|rho|`
stays at ~0.98 throughout. A supported pool class must not be admitted or
refused on a coin flip — hence correlation leads.

Pegged pools route to the depeg-quantile range engine, so refusing them here
would strand that engine as unreachable code.

### How the two are combined

| Situation | Result |
|---|---|
| Correlation decisive **and** residual agrees | `confident: true`, `method: "correlation"` |
| Correlation decisive, residual **disagrees** | **throw** — a real conflict means something upstream is broken |
| Correlation decisive, residual inconclusive (price ≈ 1) | `confident: true`, `method: "correlation"` — the pegged case |
| Too few moving pairs for correlation | residual alone, still requiring 5× separation, `method: "residual"` |
| Neither available | throw, with a descriptive error |

A decisive correlation alongside two *large* residuals means a constant
multiplicative offset (usually wrong decimals). That does not change the
direction, so it is accepted — but it logs a warning, because every absolute
price will carry that factor.

### The high/low swap

`x ↦ 1/x` is monotonically decreasing, so inversion reverses order: the hour's
high becomes its low. On inversion the layer sets `high = 1/low` and
`low = 1/high`, then asserts
`high >= max(open, close) >= min(open, close) >= low` on every candle. Forgetting
the swap produces `high < low`, which the assertion catches immediately.

## What you get back

`GET /api/pool/{address}?days=365&refresh=0` → `PoolSeries` as JSON.

- `address` must match `/^0x[a-f0-9]{40}$/` after lowercasing; otherwise `400`.
- `days` is clamped to `1..365`.
- `refresh=1` bypasses both cache layers (for development and demos).

`meta.orientation` carries both signals: `inverted`, `method`
(`"correlation" | "residual"`), `correlation` (Pearson rho, or `null`),
`movementSamples`, `residual`, `samples`, `confident`.

**Wire format caveat:** `Candle.liquidity` is a `bigint`, and JSON has no
bigint, so it is serialised as a **decimal string** (`"22773065490833950336"`).
Parse it back with `BigInt(candle.liquidity)`. Every other numeric field is a
plain JSON number.

Errors return `{ "error": string, "code": string }` — never a stack trace:

| code | HTTP | Meaning |
|---|---|---|
| `BAD_REQUEST` | 400 | Malformed address or `days` |
| `CONFIG_ERROR` | 500 | Missing env var, or the gateway rejected the API key |
| `POOL_NOT_FOUND` | 404 | No such v3 pool (or wrong subgraph ID) |
| `ORIENTATION_UNCERTAIN` | 422 | Could not calibrate direction — refusing to guess |
| `SUBGRAPH_ERROR` / `SUBGRAPH_TIMEOUT` | 502 / 504 | Upstream failure |
| `INCOMPLETE_SERIES` | 502 | A window could not be fetched and no complete source was available — names the missing ranges |
| `INSUFFICIENT_DATA` | 502 | Subgraph unusable *and* fallback failed |
| `INTERNAL` | 500 | Invariant violation — a bug in this layer |

---

## Behaviours later stages must know about

**Grid convention.** Every hourly range in this layer is **half-open**
`[start, end)` — see the note next to `Candle` in `lib/types.ts`. A series
covers `[candles[0].t, candles[n-1].t + 3600)`, so
`candles.length === (last.t + 3600 - first.t) / 3600` with no endpoint term
anywhere, and a `days` request covers exactly `days * 24` hours. This is
enforced by an assertion in the sanity check and in the fixtures, because stage
2 indexes into `candles` for rolling windows and backtest slices, where a
one-hour drift would surface in tick alignment and be very hard to see.

**Gap filling.** `PoolHourData` rows exist only for hours with activity. Missing
hours are filled with `open = high = low = close = previous close`,
`volumeUSD = 0`, and tick/TVL/liquidity carried forward, flagged
`synthetic: true`. The grid starts at the **first real candle** (no invented
prehistory) and ends at the last one (no fabricated present).

`meta.realHours` / `meta.syntheticHours` are how you judge whether a pool is
worth advising on. **A pool that is 60% synthetic has an unreliable volatility
estimate and the advisor must refuse to give advice on it.**

Gate on `meta.longestSyntheticRun` as well, not only the percentage. A pool that
was quiet for a solid 30 days and a pool that is merely sparse can produce the
same synthetic percentage while needing completely different treatment, and a
percentage cannot express the difference. The longest run can.

**Fees are not fetched.** `feesUSD` is computed inconsistently across subgraph
versions and is deliberately absent from every query. Compute fees downstream as
`volumeUSD * (feeTier / 1_000_000)`.

**Liquidity is an end-of-hour point sample.** `PoolHourData.liquidity` is the
active in-range liquidity at the *end* of the hour, used as an approximation of
the hour's average. Document this as a methodology caveat wherever fee share is
estimated.

**The fallback is degraded data, by design.** If the subgraph errors, times out
(10s), or returns less than ~30 days, the layer falls back to GeckoTerminal
hourly OHLCV so a live demo still shows something. It provides price only:

- `meta.source === "fallback"` — check this before showing any fee figure
- `liquidity = 0n`, `volumeUSD = 0`, `tick = null` — **fee and fee-share
  estimation are unavailable**; `volumeUSD` is zeroed rather than filled with a
  non-comparable number so downstream fee math cannot silently invent revenue
- orientation cannot be tick-calibrated, so the last tick-calibrated verdict for
  that pool is reused when cached, otherwise `confident: false`

The 30-day bar is relative to the pool's own age — a pool created last week is
not sent to the fallback for being younger than 30 days.

---

## Caching

1. **CDN (does the real work).** The route sets
   `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, shared
   across lambdas and surviving cold starts. Errors are always `no-store`.
   We rely on this rather than the Next.js Data Cache because Next does not
   cache `POST` fetches, and every subgraph call is a `POST`.
2. **In-memory.** A module-level LRU map (50 entries, 1-hour TTL) serves repeat
   hits inside a warm lambda. Orientation verdicts and pool metadata are cached
   separately with a 7-day TTL and read *stale* on purpose — they are what keeps
   the fallback path honest when the subgraph is unreachable.

`?refresh=1` bypasses both.

---

## Verification

```bash
npm run verify      # typecheck + fixtures + offline checks, no API key needed
npm run sanity      # the acceptance run, needs a key
```

| Script | What it covers | Needs a key |
|---|---|---|
| `npm run fixtures` | Orientation and assembly against generated ground truth | no |
| `npm run offline` | Windowing, cache, route wire format, pipeline, key scrubbing | no |
| `npm run rehearse` | Drives `sanity-check` against a simulated subgraph | no |
| `npm run sanity` | The real acceptance run against the live subgraph | **yes** |

`scripts/fixtures.ts` builds every case **ground-truth-first**: a tick path is
generated, and the "direct" and "inverted" views are both derived from it, so no
fixture can encode an assumption about which view is correct. It covers the
volatile pool, the pegged pool (across six histories), conflicting signals, a
dormant pool that must fall back to the level signal, a pool that is both
dormant and pegged (must refuse), gap filling, and the high/low swap.

### The acceptance run

```bash
npm run sanity
```

Optional: `npm run sanity -- 0x<pool> --days=90 --allow-fallback --refresh`

With no arguments it checks **two** pools, one per class the layer must support:

| Pool | Address | Asserts |
|---|---|---|
| ETH/USDC 0.05% | `0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640` | ETH price in 100–100000 USD |
| DAI/USDC 0.01% | `0x5777d92f208679db4b9778590fa3cab3ac9e2168` | accepted via `method: "correlation"`, canonical price in 0.9–1.1 |

Both addresses were verified against a live source, not recalled from memory.

By default the script **disallows the fallback**, so it verifies the real
subgraph path rather than quietly passing on degraded data. It prints pool
metadata, the orientation verdict (both signals, and whether the level check
could separate at all), the latest candle with raw subgraph `close` beside
canonical `close`, `P_tick` to eyeball against it, coverage, and a PASS/FAIL
line per assertion:

- `high >= max(open, close)` and `low <= min(open, close)` for every candle
- candles strictly ascending in `t`, spaced exactly 3600s
- no `NaN`, no non-positive prices
- orientation residual < 0.01, confident, and method is one of the two
- series starts at the first **real** candle
- the per-pool class assertions in the table above

It exits non-zero if any assertion fails.

## File map

| File | Role |
|---|---|
| `lib/types.ts` | Canonical types and tick↔price helpers (fixed contract) |
| `lib/subgraph.ts` | Typed `fetch` GraphQL client, queries, cursor pagination, error types |
| `lib/orientation.ts` | Tick-calibrated price-direction detection |
| `lib/normalize.ts` | Orientation application (incl. high/low swap), gap filling |
| `lib/fallback.ts` | GeckoTerminal OHLCV fallback |
| `lib/cache.ts` | LRU+TTL caches (series, orientation memo, pool metadata) |
| `lib/pipeline.ts` | Composition root shared by the route and the sanity script |
| `app/api/pool/[address]/route.ts` | Route handler, bigint serialisation, CDN headers |
| `scripts/sanity-check.ts` | Acceptance run against the live subgraph |
| `scripts/fixtures.ts` | Ground-truth-first orientation and assembly fixtures |
| `scripts/offline-checks.mts` | Stubbed-fetch checks: windows, cache, route, pipeline |
| `scripts/rehearse-sanity.ts` | Runs the acceptance script against a simulated subgraph |

`lib/pipeline.ts` exists so the route handler and the sanity script exercise the
*same* code path; a node script cannot cleanly import an App Router route module.

---

## Fetching: bounded-parallel windows, not chained cursors

The requested time range is known up front, so the pages are **independent** and
are fetched by a small worker pool (currently three concurrent windows):

1. The range is split into **30-day windows** (720 hourly rows each, well under
   the 1000-row response cap). 365 days → **13 windows**.
2. At most three windows are in flight with `periodStartUnix_gte / _lt`, then
   results are merged, sorted and deduped by timestamp. This preserves the
   one-round-trip-per-window design without causing an active pool's 13-window
   request to self-inflict a gateway burst.
3. A window returning exactly 1000 rows may have been truncated, so **that
   window only** is re-fetched with cursor pagination (`periodStartUnix_gt`,
   guarded by a 20-page cap and a cursor-must-advance check). `skip` is never
   used — it is capped and degrades as the offset grows.
4. Windows retry independently, and one failed window does **not** fail the
   batch: its hours go missing and are reported in `failedWindows`.

This avoids a long cursor chain while keeping the gateway load bounded. A
serverless duration limit is short, and a cold start during a live demo is
exactly when chained round-trips run out of budget. Quota cost goes from 9 to
13 queries per pool, which is irrelevant against a 100k/month budget. The
subgraph phase ceiling is **25s**, with part reserved for cursor escalation.

**Caveat for later stages:** a failed window leaves an *interior* hole, which the
span-based coverage check cannot see. It surfaces as a run of synthetic hours,
so `meta.syntheticHours` — already the signal for judging whether a pool is
advisable — covers this case too. **A hole never leaves this layer.** A failed window would put a gap in the
*interior* of the series, where a span-based coverage check cannot see it — the
first and last hours are present, so the span looks complete while a month is
missing from the middle. Downstream volatility maths would run straight across
it with nothing throwing, which is the same class of silent corruption as a
flipped price. So:

1. A failed window is escalated to the **cursor path** — a different code path
   against a different query shape (`_gt/_lt` rather than `_gte/_lt`), so it can
   succeed where the window filter failed, including if a filter argument name
   turns out to be wrong for the deployed subgraph version.
2. If hours are still missing, the layer hands over to the **fallback**, which
   returns a complete series from another source.
3. If no complete series is available anywhere, it throws
   **`INCOMPLETE_SERIES`**, naming every missing range, the hour count, and the
   fact that the hole is interior.

`meta.failedWindows` is therefore always empty on a served `source: "subgraph"`
series. On a `source: "fallback"` series it names the subgraph windows that
caused the handover, so the cause stays inspectable.

---

## Stage 4A — Mainnet analysis / Base Sepolia execution preparation

The advisor's analysis remains **read-only Ethereum mainnet history**. Base
Sepolia is a separate, disposable demo environment for a later minting demo;
it does not affect the mainnet data source, orientation, volatility, range, or
backtest calculations.

Stage 4A adds only safe local tooling. It does **not** deploy a contract, mint
a token, create liquidity, or submit any transaction by itself.

### Demo contracts and official v3 configuration

- `src/DemoToken.sol` contains `DemoWETH` (18 decimals) and `DemoUSDC` (6
  decimals). They are deliberately open, faucet-style test tokens: anyone can
  call `mint(address, amount)`. They have no owner, tax, blacklist, transfer
  restriction, or other privileged control, and must never be used as a
  production asset.
- `demo/base-sepolia.config.json` records the public Base Sepolia v3 Factory
  and NonfungiblePositionManager addresses. They were verified against
  Uniswap's official [Base v3 deployment list](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments), which lists Factory
  `0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24` and Position Manager
  `0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2` for chain ID `84532`.
- `demo/base-sepolia.json` is a public-only manifest. Before deployment it is
  `not-deployed`; after an explicitly approved broadcast it holds public token
  and pool addresses, never an RPC URL or private key. A repeat broadcast
  validates an existing deployed manifest instead of silently deploying a
  second pool.

### Safe commands

```bash
# Default: calculation/report only. No RPC write and no transaction.
npm run demo:base-sepolia

# Optional read-only account/CREATE-address prediction for the dry run.
# Set BASE_SEPOLIA_RPC_URL and BASE_SEPOLIA_DEPLOYER_ADDRESS first.
npm run demo:base-sepolia -- --dry-run

# NOT run by this project setup task. Requires explicit later approval.
npm run demo:base-sepolia -- --broadcast
```

The dry run shows the initial human price (`1 dWETH = 3000 dUSDC`), token order
when it can be predicted from the public deployer nonce, the integer-only
`sqrtPriceX96`, wide snapped ticks `[-887270, 887270]`, desired raw amounts,
and expected transactions. The script only broadcasts after `--broadcast`,
requires `BASE_SEPOLIA_RPC_URL` and `BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY`, checks
chain ID `84532`, and never prints either secret. The 0.05% pool uses fee `500`
and spacing `10`. Its initial liquidity parameters use `amount0Min=0` and
`amount1Min=0` deliberately for this one transaction in a disposable testnet
pool; that no-slippage policy is not a production recommendation.

### Later user flow (not executed in Stage 4A)

1. Obtain Base Sepolia ETH from a faucet.
2. Run the dry run and inspect its public plan.
3. After explicit approval, run the guarded broadcast command.
4. Use the manifest's public demo-token addresses to call their public testnet
   `mint` functions.
5. Point the later UI execution demo at the manifest's pool address.

The mainnet-recommended range and the Base Sepolia demo pool price need not be
identical. A later execution stage must map range centre/width in log-price
space; this setup intentionally does not pretend that a mainnet price is a
testnet execution price.
