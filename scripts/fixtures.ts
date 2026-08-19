#!/usr/bin/env tsx
/**
 * Deterministic offline fixtures for orientation detection and candle assembly.
 *
 *   npm run fixtures
 *
 * GROUND-TRUTH-FIRST CONSTRUCTION
 * -------------------------------
 * Every fixture starts from a single truth: a tick path, and the canonical
 * price implied by it. The "direct" and "inverted" views are then DERIVED from
 * that same truth. No fixture states which view is correct — both describe the
 * identical market — so a fixture cannot smuggle in an assumption about the
 * answer. What is asserted is that detection recovers the view it was handed,
 * and that both views collapse back onto one identical canonical series.
 *
 * No network, no API key, no clock dependence.
 */

import {
  detectOrientation,
  pearson,
  signCertainty,
  CORRELATION_THRESHOLD,
  MIN_MOVEMENT_SAMPLES,
} from "../lib/orientation";
import { assembleSeries, toCanonicalOHLC } from "../lib/normalize";
import { DataLayerError, HOUR, type RawHourData } from "../lib/subgraph";
import { priceFromTick, tickFromPrice, type Candle, type PoolSeries } from "../lib/types";
import {
  ANNUALIZATION_FACTOR,
  MAX_LONGEST_SYNTHETIC_RUN_HOURS,
  MAX_SYNTHETIC_RATIO,
  MIN_VALID_HOURLY_RETURNS,
  calculateRealizedVolatility,
  type VolatilityAvailable,
  type VolatilityResult,
} from "../lib/volatility";
import {
  CONFIDENCE_MULTIPLIER,
  RANGE_CONFIDENCE_TARGETS,
  RANGE_HORIZON_DAYS,
  generateVolatilityRanges,
  type RangeGenerationResult,
} from "../lib/ranges";
import {
  BACKTEST_ANCHOR_INTERVAL_HOURS,
  BACKTEST_HOUR_SECONDS,
  BACKTEST_LOOKBACK_HOURS,
  backtestVolatilityRanges,
  type BacktestResult,
  type EvaluatedBandAnchor,
} from "../lib/backtest";
import { advisePoolSeries } from "../lib/advisor";

let failures = 0;

function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail === "" ? "" : ` — ${detail}`}`);
}

function heading(text: string): void {
  console.log(`\n${text}\n${"-".repeat(text.length)}`);
}

function info(text: string): void {
  console.log(`   ${text}`);
}

/** Deterministic PRNG — fixtures must be reproducible run to run. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// --------------------------------------------------------------------------
// Ground truth, and the two views derived from it
// --------------------------------------------------------------------------

interface TruthRow {
  t: number;
  tick: number;
  /** Canonical price (token1 per token0) reported for this hour. */
  canonicalClose: number;
  canonicalHigh: number;
  canonicalLow: number;
  canonicalOpen: number;
}

interface TruthOptions {
  n: number;
  dec0: number;
  dec1: number;
  /** Canonical price the pool trades at, hour by hour. */
  priceAt: (i: number) => number;
  /** Multiplicative mismatch between the reported close and its own tick. */
  jitterAt?: (i: number) => number;
  /** Hours with no swaps — no PoolHourData row is created for these. */
  skip?: (i: number) => boolean;
  /** Override the reported close entirely (used to build a conflicting feed). */
  closeOverride?: (pTick: number, i: number, meanLnPrice: number) => number;
  startT?: number;
}

function buildTruth(opts: TruthOptions): TruthRow[] {
  const startT = opts.startT ?? 1_700_000_000 - (1_700_000_000 % HOUR);
  const rows: TruthRow[] = [];

  let sumLn = 0;
  for (let i = 0; i < opts.n; i++) sumLn += Math.log(opts.priceAt(i));
  const meanLnPrice = sumLn / opts.n;

  for (let i = 0; i < opts.n; i++) {
    if (opts.skip?.(i) === true) continue;
    const price = opts.priceAt(i);
    // The tick is an integer, and it is the ground truth the layer calibrates
    // against — so derive it from the price, then read the price back OUT of
    // the tick, exactly as the chain would.
    const tick = Math.round(tickFromPrice(price, opts.dec0, opts.dec1));
    const pTick = priceFromTick(tick, opts.dec0, opts.dec1);
    const canonicalClose =
      opts.closeOverride !== undefined
        ? opts.closeOverride(pTick, i, meanLnPrice)
        : pTick * (opts.jitterAt?.(i) ?? 1);
    const spread = 0.0015;
    rows.push({
      t: startT + i * HOUR,
      tick,
      canonicalClose,
      canonicalHigh: canonicalClose * (1 + spread),
      canonicalLow: canonicalClose * (1 - spread),
      canonicalOpen: canonicalClose * (1 - spread / 3),
    });
  }
  return rows;
}

/**
 * Render the truth as the subgraph would, in one of the two possible
 * directions. `inverted: true` means the source reports 1/canonical — note the
 * high/low swap, which is a property of the reciprocal, not a convention.
 */
function view(truth: TruthRow[], inverted: boolean): RawHourData[] {
  return truth.map((r) => ({
    periodStartUnix: r.t,
    open: String(inverted ? 1 / r.canonicalOpen : r.canonicalOpen),
    high: String(inverted ? 1 / r.canonicalLow : r.canonicalHigh),
    low: String(inverted ? 1 / r.canonicalHigh : r.canonicalLow),
    close: String(inverted ? 1 / r.canonicalClose : r.canonicalClose),
    tick: String(r.tick),
    volumeUSD: "1000000",
    tvlUSD: "50000000",
    liquidity: "22773065490833950336",
  }));
}

const CTX = (s0: string, s1: string) => ({ poolAddress: "0xfixture", symbol0: s0, symbol1: s1 });

// --------------------------------------------------------------------------
// Shapes
// --------------------------------------------------------------------------

/** ETH/USDC-like: token0 = USDC (6 dec), token1 = WETH (18). Price ~5e-4. */
const VOLATILE = { dec0: 6, dec1: 18 };
/** DAI/USDC-like: token0 = DAI (18 dec), token1 = USDC (6). Price ~1.0. */
const PEGGED = { dec0: 18, dec1: 6 };

function volatileTruth(n: number, seed = 7): TruthRow[] {
  const rand = lcg(seed);
  let usdPerEth = 1900;
  const jitter = lcg(seed + 1);
  return buildTruth({
    n,
    ...VOLATILE,
    priceAt: (i) => {
      // Random walk in price; the closure is called once per i in order.
      usdPerEth *= 1 + (rand() - 0.5) * 0.01;
      void i;
      return 1 / usdPerEth; // canonical: WETH per USDC
    },
    jitterAt: () => 1 + (jitter() - 0.5) * 4e-5,
  });
}

/**
 * A tight peg: the pool sits essentially AT 1.0 while its tick still jitters a
 * few ticks hour to hour.
 *
 * WHY THESE PARAMETERS. The level residual can only separate the two
 * hypotheses when median|ln P| > 2.5 * median|jitter|, while co-movement needs
 * sigma(d jitter) < 0.484 * sigma(d ln P_tick). Both hold together only when
 * the pool's distance FROM the peg is smaller than its typical hourly tick
 * MOVEMENT — which is exactly what a pegged pool looks like. Mean reversion k
 * sets the margin (sigma_dX/sigma_X = sqrt(2k)); k=0.9 with +/-1-tick steps
 * and a 3e-5 jitter sits comfortably inside that window.
 */
function peggedTruth(n: number, seed: number): TruthRow[] {
  const rand = lcg(seed);
  const jitter = lcg(seed + 1);
  let offsetTicks = 0;
  return buildTruth({
    n,
    ...PEGGED,
    priceAt: () => {
      // Mean-reverting walk of ~1 tick around the peg (1 tick = 1bp).
      offsetTicks += (rand() - 0.5) * 2 - 0.9 * offsetTicks;
      return Math.exp(offsetTicks * 1e-4);
    },
    jitterAt: () => 1 + (jitter() - 0.5) * 6e-5,
  });
}

// --------------------------------------------------------------------------
// Fixtures
// --------------------------------------------------------------------------

console.log("Data layer fixtures — orientation and candle assembly (offline, deterministic)");

// F1 ------------------------------------------------------------------------
heading("F1. Volatile pool (ETH/USDC shape) — both views recover the same truth");
{
  const truth = volatileTruth(600);
  const direct = detectOrientation(view(truth, false), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
  const flipped = detectOrientation(view(truth, true), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));

  info(`direct view : inverted=${direct.inverted} method=${direct.method} rho=${direct.correlation?.toFixed(6)} movementSamples=${direct.movementSamples}`);
  info(`flipped view: inverted=${flipped.inverted} method=${flipped.method} rho=${flipped.correlation?.toFixed(6)}`);

  check("direct view detected as NOT inverted", direct.inverted === false);
  check("flipped view detected as inverted", flipped.inverted === true);
  check("both confident", direct.confident && flipped.confident);
  check("co-movement is the deciding signal", direct.method === "correlation" && flipped.method === "correlation");
  check("rho is ~+1 for direct and ~-1 for inverted",
    (direct.correlation ?? 0) > 0.99 && (flipped.correlation ?? 0) < -0.99,
    `${direct.correlation?.toFixed(6)} / ${flipped.correlation?.toFixed(6)}`);

  const a = assembleSeries(view(truth, false), direct.inverted).candles;
  const b = assembleSeries(view(truth, true), flipped.inverted).candles;
  let maxDiff = 0;
  for (let i = 0; i < a.length; i++) {
    maxDiff = Math.max(maxDiff, Math.abs(Math.log((a[i] as Candle).close / (b[i] as Candle).close)));
  }
  check("both views collapse onto one identical canonical series", maxDiff < 1e-9, `max |ln ratio| = ${maxDiff.toExponential(2)}`);

  const lastA = a[a.length - 1] as Candle;
  check("canonical price is recognisably ETH-priced", 1 / lastA.close > 100 && 1 / lastA.close < 100000,
    `${(1 / lastA.close).toFixed(2)} USD per ETH`);
}

// F1b -----------------------------------------------------------------------
heading("F1b. A perfect signal (rho = +/-1) must be MAXIMALLY decisive, not NaN");
{
  // Floating point can push |rho| just past 1 on a collinear series (measured
  // 1.0000000000000009). Un-clamped that makes (1 - rho^2) negative, t = NaN,
  // and `NaN > threshold` is false — so the STRONGEST possible signal would
  // silently fall through to "inconclusive". The exact inversion of correct.
  check("pearson never returns a value outside [-1, 1]",
    [pearson([1, 2, 3], [3, 6, 9]), pearson(Array.from({ length: 200 }, (_, i) => i * 1e-4), Array.from({ length: 200 }, (_, i) => i))]
      .every((r) => r !== null && Math.abs(r) <= 1),
    `${pearson(Array.from({ length: 200 }, (_, i) => i * 1e-4), Array.from({ length: 200 }, (_, i) => i))}`);
  check("a perfect fit yields infinite sign certainty, never NaN",
    signCertainty(1, 400) === Number.POSITIVE_INFINITY && signCertainty(-1, 400) === Number.POSITIVE_INFINITY);
  check("too few points yields UNKNOWN certainty, not infinite certainty",
    signCertainty(1, 2) === null,
    "two points are always collinear — that is no evidence, not perfect evidence");

  // End to end: a zero-noise series where close === P_tick exactly.
  const truth = buildTruth({
    n: 400, ...VOLATILE,
    priceAt: (i) => 1 / (1900 + i * 0.7),
    jitterAt: () => 1, // zero noise => rho is exactly +/-1
  });
  const direct = detectOrientation(view(truth, false), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
  const flipped = detectOrientation(view(truth, true), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
  info(`zero-noise: rho=${direct.correlation} t=${String(direct.tStatistic)}`);
  check("a zero-noise series resolves as decisive", direct.confident && flipped.confident);
  // The inverted view goes through a reciprocal, so |rho| is 1 - epsilon
  // rather than exactly 1. What matters is that it is never ABOVE 1.
  check("|rho| is at the bound but never past it",
    Math.abs(direct.correlation ?? 0) <= 1 && Math.abs(flipped.correlation ?? 0) <= 1 &&
      Math.abs(direct.correlation ?? 0) > 1 - 1e-12 && Math.abs(flipped.correlation ?? 0) > 1 - 1e-12,
    `direct=${direct.correlation}, flipped=${flipped.correlation}`);
  check("direction still recovered correctly",
    direct.inverted === false && flipped.inverted === true);
}

// F2 — THE PEGGED-POOL ACCEPTANCE FIXTURE -----------------------------------
heading("F2. Pegged pool (DAI/USDC shape, price ~1.0) — MUST be accepted");
{
  // Several independent peg histories, deliberately. Whether the LEVEL signal
  // can separate the two hypotheses depends on where the peg happened to sit
  // during the window — luck — while co-movement is decisive every time. A
  // supported pool class must not be admitted or refused on a coin flip, which
  // is exactly why correlation leads and the residual only corroborates.
  const seeds = [11, 23, 47, 99, 500, 1234];
  let acceptedAll = true;
  let correlationAll = true;
  let directionAll = true;
  let bandAll = true;
  let levelInconclusiveCount = 0;
  let minRho = 1;

  console.log("   seed | level ratio | level verdict   | rho    | method      | inverted");
  console.log("   -----+-------------+-----------------+--------+-------------+---------");
  for (const seed of seeds) {
    const truth = peggedTruth(700, seed);
    const direct = detectOrientation(view(truth, false), PEGGED.dec0, PEGGED.dec1, CTX("DAI", "USDC"));
    const flipped = detectOrientation(view(truth, true), PEGGED.dec0, PEGGED.dec1, CTX("DAI", "USDC"));

    const ratio =
      Math.max(direct.residualDirect, direct.residualInverted) /
      Math.min(direct.residualDirect, direct.residualInverted);
    const levelFails = ratio < 5;
    if (levelFails) levelInconclusiveCount++;

    if (!(direct.confident && flipped.confident)) acceptedAll = false;
    if (direct.method !== "correlation" || flipped.method !== "correlation") correlationAll = false;
    if (direct.inverted !== false || flipped.inverted !== true) directionAll = false;
    minRho = Math.min(minRho, Math.abs(direct.correlation ?? 0), Math.abs(flipped.correlation ?? 0));

    const candles = assembleSeries(view(truth, false), direct.inverted).candles;
    const last = candles[candles.length - 1] as Candle;
    if (!(last.close > 0.9 && last.close < 1.1)) bandAll = false;

    console.log(
      `   ${String(seed).padStart(4)} | ${(ratio.toFixed(2) + "x").padStart(11)} | ${(levelFails ? "CANNOT SEPARATE" : "separates").padEnd(15)} | ${(direct.correlation ?? 0).toFixed(4)} | ${direct.method.padEnd(11)} | ${String(direct.inverted)}`,
    );
  }

  check("pegged pools are ACCEPTED on every history, not refused", acceptedAll);
  check("every one resolved via method=correlation", correlationAll);
  check("direction recovered correctly for both views on every history", directionAll);
  check("canonical price lands in the pegged band 0.9–1.1 on every history", bandAll);
  check(
    `|rho| stays above ${CORRELATION_THRESHOLD} on every history`,
    minRho > CORRELATION_THRESHOLD,
    `worst |rho| = ${minRho.toFixed(4)}`,
  );
  check(
    "the level signal genuinely fails on some histories (this is why co-movement leads)",
    levelInconclusiveCount > 0,
    `level could not separate ${levelInconclusiveCount}/${seeds.length} histories — a level-only rule would have refused those pools`,
  );
}

// F2b ------------------------------------------------------------------------
heading("F2b. Weak but CERTAIN co-movement is accepted; weak and uncertain is not");
{
  /*
   * Modelled on the real DAI/USDC 0.01% pool, where the reported close
   * disagrees with its own tick by ~1 tick (median 9.9e-5) and the peg moves
   * ~1 tick an hour — so signal and noise are the same size and rho lands near
   * -0.74 over a few hundred moving pairs. Magnitude is unimpressive; the SIGN
   * is certain to ~22 sigma, and the sign is the entire decision.
   */
  const rand = lcg(77);
  const jitter = lcg(78);
  let offsetTicks = 0;
  const truth = buildTruth({
    n: 4000,
    ...PEGGED,
    priceAt: () => {
      // Mostly still, occasionally steps a tick — like a real tight peg.
      if (rand() < 0.06) offsetTicks += rand() < 0.5 ? 1 : -1;
      return Math.exp(offsetTicks * 1e-4);
    },
    // One tick of close-vs-tick noise: the real pool's measured noise floor.
    jitterAt: () => 1 + (jitter() - 0.5) * 2e-4,
  });

  const got = detectOrientation(view(truth, true), PEGGED.dec0, PEGGED.dec1, CTX("DAI", "USDC"));
  info(`rho=${got.correlation?.toFixed(4)} over ${got.movementSamples} pairs, t=${got.tStatistic?.toFixed(1)}`);
  check("|rho| is genuinely weak — below the old 0.9 rule",
    Math.abs(got.correlation ?? 1) < CORRELATION_THRESHOLD, `${got.correlation?.toFixed(4)}`);
  check("but the sign is certain, so the pool is ACCEPTED",
    got.confident === true && got.method === "correlation", `t=${got.tStatistic?.toFixed(1)}`);
  check("and the direction is recovered correctly", got.inverted === true);

  // Same shape, but the relationship is destroyed: noise swamps the tick step
  // entirely, so neither the sign nor the level can be trusted.
  // The tick moves plenty here, but close is swamped by noise 20x larger than
  // the tick step — so there are thousands of moving pairs and rho is still
  // near zero. This is the case the floor exists for: significant-by-sample-
  // size but explaining almost nothing.
  const noise = lcg(91);
  const walk = lcg(92);
  let drift = 0;
  const noisy = buildTruth({
    n: 4000,
    ...PEGGED,
    priceAt: () => {
      // Mean-reverting, so the price stays AT the peg and the level signal
      // cannot separate either — otherwise levels would legitimately rescue it.
      drift += (walk() - 0.5) * 2 - 0.5 * drift;
      return Math.exp(drift * 1e-4);
    },
    jitterAt: () => 1 + (noise() - 0.5) * 4e-3,
  });
  try {
    const bad = detectOrientation(view(noisy, false), PEGGED.dec0, PEGGED.dec1, CTX("DAI", "USDC"));
    check("a destroyed relationship is still refused", false,
      `accepted with rho=${bad.correlation?.toFixed(4)} t=${bad.tStatistic?.toFixed(1)}`);
  } catch (err) {
    const e = err as DataLayerError;
    check("a destroyed relationship is still refused", e.code === "ORIENTATION_UNCERTAIN");
    check("the message says whether it was the floor or the sign certainty that failed",
      e.message.includes("floor") || e.message.includes("SIGN"), e.message.slice(80, 240));
  }
}

// F3 ------------------------------------------------------------------------
heading("F3. Conflicting signals — co-movement says DIRECT, level says INVERTED");
{
  // A feed mirrored about its own mean: ln(close) = ln(P_tick) - 2*mean.
  // Movement still tracks the tick (rho = +1 => direct), but the LEVEL sits on
  // top of the reciprocal (=> inverted). Deliberately unphysical: the point is
  // that the two signals cannot both be right, so the layer must refuse.
  const rand = lcg(3);
  let usdPerEth = 1900;
  const truth = buildTruth({
    n: 400,
    ...VOLATILE,
    // Nearly constant price, so the mirrored level still lands inside the
    // residual threshold and the level verdict is decisive.
    priceAt: () => {
      usdPerEth *= 1 + (rand() - 0.5) * 0.0006;
      return 1 / usdPerEth;
    },
    closeOverride: (pTick, _i, meanLnPrice) => Math.exp(Math.log(pTick) - 2 * meanLnPrice),
  });

  try {
    const got = detectOrientation(view(truth, false), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
    check("conflicting signals throw", false,
      `returned inverted=${got.inverted} method=${got.method} rho=${got.correlation?.toFixed(4)} residuals ${got.residualDirect.toExponential(2)}/${got.residualInverted.toExponential(2)}`);
  } catch (err) {
    const e = err as DataLayerError;
    check("conflicting signals throw ORIENTATION_UNCERTAIN", e.code === "ORIENTATION_UNCERTAIN");
    check("error names both signals and refuses to pick",
      e.message.includes("co-movement") && e.message.includes("level residual") && e.message.includes("Refusing"));
    info(e.message.slice(0, 190) + "...");
  }
}

// F3b -----------------------------------------------------------------------
heading("F3b. Direction right, LEVEL wrong — refuse, and name which cause");
{
  // Wrong token decimals: close is a perfectly good ratio price on this tick
  // basis, just scaled by a constant. Direction is recoverable; the absolute
  // level is not — and every bound this product emits is an absolute price.
  const truth = volatileTruth(500);
  const wrongDecimals = () =>
    detectOrientation(view(truth, false), VOLATILE.dec0 + 3, VOLATILE.dec1, CTX("USDC", "WETH"));
  try {
    const got = wrongDecimals();
    check("a constant price-level offset is refused", false,
      `returned inverted=${got.inverted} residual=${got.residual.toExponential(2)}`);
  } catch (err) {
    const e = err as DataLayerError;
    check("a constant price-level offset is refused", e.code === "PRICE_LEVEL_MISMATCH", e.code);
    check("it is NOT reported as an orientation failure — direction was determined",
      e.message.includes("Price direction resolved"));
    check("it diagnoses the cause as a constant offset / wrong decimals",
      e.message.includes("CONSTANT MULTIPLICATIVE OFFSET") && e.message.includes("decimals"));
    check("it reports the slope against the expected ln(1.0001)",
      e.message.includes("slope"));
    info(e.message.slice(0, 220) + "...");
  }

  // Second cause, identical symptom: close tracks the tick but at the WRONG
  // RATE, so it is not a ratio price on this tick basis at all.
  const t0 = 1_700_000_000 - (1_700_000_000 % HOUR);
  const wrongBasis: RawHourData[] = [];
  for (let i = 0; i < 500; i++) {
    const tick = 196_300 + Math.round(40 * Math.sin(i / 7));
    const close = Math.exp(tick * 3e-4); // 3x the correct ln(1.0001) slope
    wrongBasis.push({
      periodStartUnix: t0 + i * HOUR,
      open: String(close), high: String(close * 1.001), low: String(close * 0.999),
      close: String(close), tick: String(tick),
      volumeUSD: "1", tvlUSD: "1", liquidity: "1",
    });
  }
  try {
    detectOrientation(wrongBasis, VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
    check("a wrong tick basis is refused", false, "did not throw");
  } catch (err) {
    const e = err as DataLayerError;
    check("a wrong tick basis is refused", e.code === "PRICE_LEVEL_MISMATCH", e.code);
    check("it diagnoses schema/version rather than decimals",
      e.message.includes("NOT a ratio price on this tick basis") && e.message.includes("schema"));
    info(e.message.slice(-190));
  }
}

// F3c ------------------------------------------------------------------------
heading("F3c. A conflict still throws at the NEW decisive boundary, not just the old one");
{
  /*
   * The round-3 conflict rule was written when co-movement was decisive only
   * at |rho| > 0.9. That region is now t-based and much wider, so this checks
   * the guard at the new edge: co-movement decisive ONLY under the t rule
   * (|rho| ~0.66, far below 0.9), level independently decisive, and the two
   * disagreeing. It must still refuse rather than pick a winner.
   */
  const rand = lcg(5);
  const jitter = lcg(6);
  let off = 0;
  const n = 600;
  const lnP: number[] = [];
  for (let i = 0; i < n; i++) {
    off += (rand() - 0.5) * 4 - 0.25 * off;
    lnP.push(Math.log(1 / 1900) + off * 1e-4);
  }
  const mean = lnP.reduce((a, b) => a + b, 0) / n;
  const t0 = 1_700_000_000 - (1_700_000_000 % HOUR);
  const rows: RawHourData[] = [];
  for (let i = 0; i < n; i++) {
    const tick = Math.round(tickFromPrice(Math.exp(lnP[i] as number), VOLATILE.dec0, VOLATILE.dec1));
    const p = priceFromTick(tick, VOLATILE.dec0, VOLATILE.dec1);
    // Mirrored about the mean: movement tracks the tick (DIRECT) while the
    // level sits on the reciprocal (INVERTED). Jitter weakens rho to ~0.66.
    const close = Math.exp(Math.log(p) - 2 * mean) * (1 + (jitter() - 0.5) * 4e-4);
    rows.push({
      periodStartUnix: t0 + i * HOUR,
      open: String(close), high: String(close * 1.0001), low: String(close * 0.9999),
      close: String(close), tick: String(tick),
      volumeUSD: "1", tvlUSD: "1", liquidity: "1",
    });
  }

  try {
    const got = detectOrientation(rows, VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
    check("a weak-but-certain conflict throws", false,
      `did not throw: rho=${got.correlation?.toFixed(3)} t=${got.tStatistic?.toFixed(1)} method=${got.method}`);
  } catch (err) {
    const e = err as DataLayerError;
    const rho = /rho=([-\d.e+]+)/.exec(e.message)?.[1] ?? "?";
    check("a weak-but-certain conflict still throws ORIENTATION_UNCERTAIN",
      e.code === "ORIENTATION_UNCERTAIN");
    check("it is reported as a CONFLICT, not as an inconclusive signal",
      e.message.includes("Conflicting orientation signals"));
    check("the deciding rho is well below the old 0.9 rule",
      Math.abs(Number(rho)) < CORRELATION_THRESHOLD, `rho=${rho}`);
    info(`conflict fired at rho=${rho} — the guard keys off the verdict flags, so it widened with them`);
  }
}

// F4 ------------------------------------------------------------------------
heading("F4. Dormant pool (few tick moves) — falls back to the level signal");
{
  // Tick pinned for all but a handful of hours: too few moving pairs for
  // correlation, but the price is far from 1.0 so levels still separate.
  const truth = buildTruth({
    n: 500,
    ...VOLATILE,
    priceAt: (i) => 1 / (1900 + (i > 480 ? 25 : 0)),
    jitterAt: () => 1,
  });
  const got = detectOrientation(view(truth, true), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
  info(`movementSamples=${got.movementSamples} (< ${MIN_MOVEMENT_SAMPLES}) rho=${got.correlation === null ? "null" : got.correlation.toFixed(4)}`);
  check("too few moving pairs for co-movement", got.movementSamples < MIN_MOVEMENT_SAMPLES, `${got.movementSamples}`);
  check("resolved via method=residual", got.method === "residual");
  check("still detected as inverted", got.inverted === true);
  check("still confident (levels are decisive far from 1.0)", got.confident === true,
    `residual=${got.residual.toExponential(3)}`);
}

// F5 ------------------------------------------------------------------------
heading("F5. Dormant AND pegged — neither signal available, must refuse");
{
  // Tick pinned (no co-movement) AND priced at the peg with realistic
  // close-vs-tick noise, so both level residuals are dominated by that noise
  // and neither can separate. Nothing is left to decide on.
  //
  // NOTE: with ZERO noise this pool would be decidable at the level, because
  // close would match P_tick exactly while 1/close would not. Real feeds are
  // never noiseless, and it is the noisy case that has to refuse.
  const jitter = lcg(31);
  const truth = buildTruth({
    n: 400,
    ...PEGGED,
    priceAt: () => 1.00003,
    jitterAt: () => 1 + (jitter() - 0.5) * 3e-4,
  });
  try {
    const got = detectOrientation(view(truth, false), PEGGED.dec0, PEGGED.dec1, CTX("DAI", "USDC"));
    check(
      "refuses when neither signal is available",
      false,
      `did not throw — method=${got.method} inverted=${got.inverted} residuals ${got.residualDirect.toExponential(2)}/${got.residualInverted.toExponential(2)}`,
    );
  } catch (err) {
    const e = err as DataLayerError;
    check("refuses when neither signal is available", e.code === "ORIENTATION_UNCERTAIN");
    check(
      "error explains that both signals failed",
      e.message.includes("co-movement") && e.message.includes("level"),
    );
    info(e.message.slice(0, 200) + "...");
  }
}

// F6 ------------------------------------------------------------------------
heading("F6. Too few tick samples — must refuse rather than guess");
{
  const truth = volatileTruth(20);
  try {
    detectOrientation(view(truth, false), VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
    check("refuses on a too-short series", false, "did not throw");
  } catch (err) {
    check("refuses on a too-short series", (err as DataLayerError).code === "ORIENTATION_UNCERTAIN");
  }
}

// F7 ------------------------------------------------------------------------
heading("F7. MEV-distorted hours must not move the verdict");
{
  const truth = volatileTruth(600);
  const rows = view(truth, true);
  // 12% of hours report a close 40% away from their own tick.
  for (let i = 0; i < rows.length; i += 8) {
    const row = rows[i] as RawHourData;
    rows[i] = { ...row, close: String(Number(row.close) * 1.4) };
  }
  const got = detectOrientation(rows, VOLATILE.dec0, VOLATILE.dec1, CTX("USDC", "WETH"));
  check("still detected as inverted despite outliers", got.inverted === true);
  check("median residual stays small", got.residual < 0.01, got.residual.toExponential(3));
}

// F8 ------------------------------------------------------------------------
heading("F8. Gap filling — starts at the first real candle, never before it");
{
  // A pool that only starts trading well into the requested window: the first
  // 200 hours have no rows at all, and there are gaps after that.
  const truth = buildTruth({
    n: 600,
    ...VOLATILE,
    priceAt: (i) => 1 / (1900 + 30 * Math.sin(i / 25)),
    skip: (i) => i < 200 || i % 17 === 3,
  });
  const rows = view(truth, false);
  const firstRealT = Math.min(...rows.map((r) => r.periodStartUnix));
  const lastRealT = Math.max(...rows.map((r) => r.periodStartUnix));

  const { candles, stats } = assembleSeries(rows, false);
  const first = candles[0] as Candle;
  const last = candles[candles.length - 1] as Candle;

  info(`first raw row t=${firstRealT}, first candle t=${first.t}, requested window began ${200 * HOUR}s earlier`);
  check("series begins exactly at the first REAL row, not at the window start", first.t === firstRealT,
    `${first.t} vs ${firstRealT}`);
  check("first candle is real, not synthetic", first.synthetic === false);
  check("no candle predates the first real row", candles.every((c) => c.t >= firstRealT));
  check("series ends at the last real row (no fabricated present)", last.t === lastRealT && last.synthetic === false);
  check("grid obeys the half-open convention [first, last+1h)",
    candles.length === (last.t + HOUR - first.t) / HOUR,
    `${candles.length} === (${last.t} + 3600 - ${first.t}) / 3600`);
  check("grid is contiguous hourly across the covered span",
    candles.length === (lastRealT + HOUR - firstRealT) / HOUR, `${candles.length} candles`);
  check("real + synthetic == candle count",
    stats.realHours + stats.syntheticHours === candles.length,
    `${stats.realHours} + ${stats.syntheticHours}`);
  check("synthetic hours were actually created (gaps existed)", stats.syntheticHours > 0, `${stats.syntheticHours}`);
}

// F9 ------------------------------------------------------------------------
heading("F9. Gap-filled candles carry forward correctly");
{
  const truth = buildTruth({
    n: 300,
    ...VOLATILE,
    priceAt: (i) => 1 / (1900 + 20 * Math.sin(i / 13)),
    skip: (i) => i % 5 === 2,
  });
  const { candles } = assembleSeries(view(truth, false), false);
  const idx = candles.findIndex((c) => c.synthetic);
  const syn = candles[idx] as Candle;
  const prev = candles[idx - 1] as Candle;

  check("synthetic OHLC collapses to the previous close",
    syn.open === prev.close && syn.high === prev.close && syn.low === prev.close && syn.close === prev.close);
  check("synthetic volume is zero", syn.volumeUSD === 0);
  check("tick, TVL and liquidity carry forward",
    syn.tick === prev.tick && syn.tvlUSD === prev.tvlUSD && syn.liquidity === prev.liquidity);
  check("grid spacing is exactly 3600s throughout",
    candles.every((c, i) => i === 0 || c.t - (candles[i - 1] as Candle).t === HOUR));
}

// F10 -----------------------------------------------------------------------
heading("F10. Inversion swaps high and low");
{
  const canonical = { open: 2, high: 4, low: 1, close: 3 };
  const flipped = toCanonicalOHLC(canonical, true);
  check("high becomes 1/low", flipped.high === 1 / canonical.low, `${flipped.high} === ${1 / canonical.low}`);
  check("low becomes 1/high", flipped.low === 1 / canonical.high);
  check("inverted candle still satisfies high >= max(open, close) >= min(open, close) >= low",
    flipped.high >= Math.max(flipped.open, flipped.close) &&
      flipped.low <= Math.min(flipped.open, flipped.close));

  const truth = volatileTruth(300);
  const { candles } = assembleSeries(view(truth, true), true);
  check("every assembled candle satisfies the OHLC invariant after inversion",
    candles.every((c) => c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close)),
    `${candles.length} candles`);
}

// F11 -----------------------------------------------------------------------
heading("F11. Dirty source rows are repaired or dropped, never crash");
{
  const rows = view(volatileTruth(200), true);
  rows[10] = { ...(rows[10] as RawHourData), high: "0.0000000001" }; // high below close
  rows[11] = { ...(rows[11] as RawHourData), close: "0" }; // unusable
  rows[12] = { ...(rows[12] as RawHourData), low: "NaN" }; // unusable
  const { candles, stats } = assembleSeries(rows, true);
  check("one row repaired, two dropped", stats.repairedRows === 1 && stats.droppedRows === 2,
    `repaired=${stats.repairedRows} dropped=${stats.droppedRows}`);
  check("dropped hours reappear as synthetic, keeping the grid intact",
    candles.every((c, i) => i === 0 || c.t - (candles[i - 1] as Candle).t === HOUR));
}

// F12 -----------------------------------------------------------------------
heading("F12. Correlation helper edge cases");
{
  check("zero variance returns null, not zero", pearson([1, 1, 1], [1, 2, 3]) === null);
  check("too few points returns null", pearson([1], [2]) === null);
  check("perfect positive correlation is 1", Math.abs((pearson([1, 2, 3], [2, 4, 6]) ?? 0) - 1) < 1e-12);
  check("perfect negative correlation is -1", Math.abs((pearson([1, 2, 3], [-2, -4, -6]) ?? 0) + 1) < 1e-12);
}

// --------------------------------------------------------------------------
// Stage 2A — realised-volatility fixtures
// --------------------------------------------------------------------------

/** Build a self-contained PoolSeries without invoking fetch/orientation logic. */
function volatilitySeries(
  closes: number[],
  options: {
    syntheticAt?: Set<number>;
    source?: "subgraph" | "fallback";
    timeAt?: (index: number, regularT: number) => number;
  } = {},
): PoolSeries {
  const syntheticAt = options.syntheticAt ?? new Set<number>();
  const t0 = 1_710_000_000 - (1_710_000_000 % HOUR);
  let currentSyntheticRun = 0;
  let longestSyntheticRun = 0;
  let syntheticHours = 0;

  const candles: Candle[] = closes.map((close, i) => {
    const synthetic = syntheticAt.has(i);
    if (synthetic) {
      syntheticHours++;
      currentSyntheticRun++;
      longestSyntheticRun = Math.max(longestSyntheticRun, currentSyntheticRun);
    } else {
      currentSyntheticRun = 0;
    }
    return {
      t: options.timeAt?.(i, t0 + i * HOUR) ?? t0 + i * HOUR,
      open: close,
      high: close,
      low: close,
      close,
      tick: null,
      volumeUSD: 0,
      tvlUSD: 0,
      liquidity: 0n,
      synthetic,
    };
  });

  return {
    pool: {
      address: "0x0000000000000000000000000000000000000001",
      token0: { address: "0x0000000000000000000000000000000000000002", symbol: "T0", decimals: 18 },
      token1: { address: "0x0000000000000000000000000000000000000003", symbol: "T1", decimals: 18 },
      feeTier: 500,
      tickSpacing: 10,
      createdAtTimestamp: t0,
    },
    candles,
    meta: {
      source: options.source ?? "subgraph",
      orientation: {
        inverted: false,
        residual: 0,
        correlation: 1,
        movementSamples: 100,
        samples: 100,
        confident: true,
        method: "correlation",
      },
      requestedDays: 1,
      realHours: closes.length - syntheticHours,
      syntheticHours,
      longestSyntheticRun,
      failedWindows: [],
      repairedRows: 0,
      droppedRows: 0,
      subgraphLagHours: 0,
      fetchedAt: t0,
    },
  };
}

function pricesFromReturns(returns: number[], start = 100): number[] {
  const prices = [start];
  for (const r of returns) prices.push((prices[prices.length - 1] as number) * Math.exp(r));
  return prices;
}

function checkFiniteVolatility(result: VolatilityResult, label: string): void {
  const baseFinite =
    Number.isFinite(result.annualizationFactor) &&
    Number.isFinite(result.quality.syntheticRatio) &&
    Number.isFinite(result.quality.longestSyntheticRun);
  const estimateFinite =
    result.status === "unavailable" ||
    (Number.isFinite(result.hourlySigma) &&
      Number.isFinite(result.hourlySampleVariance) &&
      Number.isFinite(result.annualizedSigma));
  check(`${label}: no NaN or Infinity escapes`, baseFinite && estimateFinite);
}

/** A controlled available estimate isolates deterministic range math from V1–V6. */
function knownAvailableVolatility(annualizedSigma: number, degraded = false): VolatilityAvailable {
  return {
    status: "available",
    hourlySigma: annualizedSigma / ANNUALIZATION_FACTOR,
    hourlySampleVariance: (annualizedSigma / ANNUALIZATION_FACTOR) ** 2,
    annualizedSigma,
    annualizationFactor: ANNUALIZATION_FACTOR,
    counts: {
      totalCandles: 40,
      realCandles: 40,
      syntheticCandles: 0,
      validRealCloseObservations: 40,
      droppedInvalidCloseObservations: 0,
      candidateTransitions: 39,
      usedReturns: 39,
      rejectedReturns: 0,
      rejectedSyntheticTransitions: 0,
      rejectedNonHourlyTransitions: 0,
      rejectedInvalidCloseTransitions: 0,
      rejectedNonFiniteReturnTransitions: 0,
    },
    quality: {
      source: degraded ? "fallback" : "subgraph",
      degraded,
      syntheticRatio: 0,
      longestSyntheticRun: 0,
      warnings: degraded ? ["FALLBACK_PRICE_ONLY"] : [],
    },
  };
}

function checkFiniteRanges(result: RangeGenerationResult, label: string): void {
  const bandsFinite =
    result.status === "unavailable" ||
    result.bands.every((band) =>
      [
        band.rank,
        band.horizonDays,
        band.confidence,
        band.confidenceMultiplier,
        band.centerPrice,
        band.logHalfWidth,
        band.rawPrices.lower,
        band.rawPrices.upper,
        band.snappedPrices.lower,
        band.snappedPrices.upper,
        band.rawTicks.lower,
        band.rawTicks.upper,
        band.snappedTicks.lower,
        band.snappedTicks.upper,
      ].every(Number.isFinite),
    );
  check(`${label}: no NaN or Infinity escapes`, bandsFinite);
}

// V1 ------------------------------------------------------------------------
heading("V1. Close-to-close sigma matches a hand-calculated log-return path");
{
  const returns = [0.01, -0.02, 0.03, 0.01, -0.01, 0.02];
  // Repeat to clear the meaningful-sample threshold without changing the
  // sample moments in any surprising way.
  const path = Array.from({ length: 6 }, () => returns).flat();
  const result = calculateRealizedVolatility(volatilitySeries(pricesFromReturns(path)));

  const mean = path.reduce((sum, value) => sum + value, 0) / path.length;
  const handSampleVariance =
    path.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (path.length - 1);
  const handAnnualized = Math.sqrt(handSampleVariance) * ANNUALIZATION_FACTOR;

  check("known path is available", result.status === "available");
  if (result.status === "available") {
    check("uses every consecutive real return", result.counts.usedReturns === path.length, `${result.counts.usedReturns}`);
    check("uses sample variance (n - 1)", Math.abs(result.hourlySampleVariance - handSampleVariance) < 1e-15);
    check("annualised sigma matches hand calculation", Math.abs(result.annualizedSigma - handAnnualized) < 1e-12,
      `${result.annualizedSigma.toFixed(12)} vs ${handAnnualized.toFixed(12)}`);
  }
  checkFiniteVolatility(result, "known path");
}

// V2 ------------------------------------------------------------------------
heading("V2. Constant price is a valid zero-volatility result");
{
  const result = calculateRealizedVolatility(volatilitySeries(Array.from({ length: 40 }, () => 123.45)));
  check("constant path is available", result.status === "available");
  if (result.status === "available") {
    check("constant path returns hourly sigma 0", result.hourlySigma === 0);
    check("constant path returns annualised sigma 0", result.annualizedSigma === 0);
  }
  checkFiniteVolatility(result, "constant path");
}

// V3 ------------------------------------------------------------------------
heading("V3. Synthetic or non-hourly gaps never become one-hour returns");
{
  const path = pricesFromReturns(Array.from({ length: 40 }, () => 0.01));
  const synthetic = calculateRealizedVolatility(volatilitySeries(path, { syntheticAt: new Set([20]) }));
  check("a single synthetic hour still leaves enough real returns", synthetic.status === "available");
  check("the two transitions touching that synthetic candle are rejected",
    synthetic.counts.rejectedSyntheticTransitions === 2 && synthetic.counts.usedReturns === 38,
    `used=${synthetic.counts.usedReturns}, syntheticRejected=${synthetic.counts.rejectedSyntheticTransitions}`);
  check("the retained returns remain exactly the real one-hour returns",
    synthetic.status === "available" && Math.abs(synthetic.hourlySigma) < 1e-14);

  const nonHourly = calculateRealizedVolatility(
    volatilitySeries(path, { timeAt: (i, t) => (i >= 22 ? t + HOUR : t) }),
  );
  check("a missing raw hour rejects its adjacent transition instead of bridging it",
    nonHourly.counts.rejectedNonHourlyTransitions === 1 && nonHourly.counts.usedReturns === 39,
    `used=${nonHourly.counts.usedReturns}, nonHourlyRejected=${nonHourly.counts.rejectedNonHourlyTransitions}`);
  checkFiniteVolatility(synthetic, "synthetic-gap path");
  checkFiniteVolatility(nonHourly, "non-hourly-gap path");
}

// V4 ------------------------------------------------------------------------
heading("V4. Data-quality gates refuse unsafe series explicitly");
{
  const longPath = pricesFromReturns(Array.from({ length: 120 }, () => 0.002));
  const syntheticAt = new Set<number>();
  // 73 / 121 > 60%; 72 / 121 would be only 59.5% and is intentionally not
  // enough for the inclusive >= gate.
  for (let i = 0; i < 73; i++) syntheticAt.add(i);
  const ratio = calculateRealizedVolatility(volatilitySeries(longPath, { syntheticAt }));
  check("synthetic ratio >= 60% is rejected", ratio.status === "unavailable" && ratio.code === "EXCESSIVE_SYNTHETIC_RATIO",
    ratio.status === "unavailable" ? ratio.reason : "available");
  check("the 60% threshold is exported and applied inclusively", MAX_SYNTHETIC_RATIO === 0.6);

  // Use a much longer path so the 73-hour run tests its OWN gate rather than
  // being masked by the 60% synthetic-ratio gate above.
  const longRunPath = pricesFromReturns(Array.from({ length: 300 }, () => 0.002));
  const runAt = new Set<number>();
  for (let i = 25; i < 25 + MAX_LONGEST_SYNTHETIC_RUN_HOURS + 1; i++) runAt.add(i);
  const longRun = calculateRealizedVolatility(volatilitySeries(longRunPath, { syntheticAt: runAt }));
  check("a run longer than the exported limit is rejected",
    longRun.status === "unavailable" && longRun.code === "LONG_SYNTHETIC_RUN",
    `${longRun.quality.longestSyntheticRun}h`);

  const short = calculateRealizedVolatility(
    volatilitySeries(pricesFromReturns(Array.from({ length: MIN_VALID_HOURLY_RETURNS - 1 }, () => 0.01))),
  );
  check("fewer than the named minimum valid returns is rejected",
    short.status === "unavailable" && short.code === "INSUFFICIENT_VALID_RETURNS",
    `${short.counts.usedReturns}/${MIN_VALID_HOURLY_RETURNS}`);
  checkFiniteVolatility(ratio, "high-synthetic path");
  checkFiniteVolatility(longRun, "long-run path");
  checkFiniteVolatility(short, "short path");
}

// V5 ------------------------------------------------------------------------
heading("V5. Invalid close observations are dropped without contaminating sigma");
{
  const prices = pricesFromReturns(Array.from({ length: 40 }, () => 0.01));
  prices[10] = Number.NaN;
  prices[25] = 0;
  const result = calculateRealizedVolatility(volatilitySeries(prices));
  check("invalid real closes are counted", result.counts.droppedInvalidCloseObservations === 2,
    `${result.counts.droppedInvalidCloseObservations}`);
  check("transitions touching invalid closes are rejected", result.counts.rejectedInvalidCloseTransitions === 4,
    `${result.counts.rejectedInvalidCloseTransitions}`);
  check("remaining valid returns can still produce a sigma", result.status === "available");
  checkFiniteVolatility(result, "invalid-close path");
}

// V6 ------------------------------------------------------------------------
heading("V6. Fallback price sigma is available but explicitly degraded");
{
  const result = calculateRealizedVolatility(
    volatilitySeries(pricesFromReturns(Array.from({ length: 40 }, () => 0.005)), { source: "fallback" }),
  );
  check("fallback price-only series is allowed for sigma", result.status === "available");
  check("fallback result is explicitly degraded, never normal subgraph quality",
    result.quality.degraded && result.quality.warnings.includes("FALLBACK_PRICE_ONLY"),
    result.quality.warnings.join(", "));
  checkFiniteVolatility(result, "fallback path");
}

// --------------------------------------------------------------------------
// Stage 2B — volatility-to-range fixtures
// --------------------------------------------------------------------------

// R1 ------------------------------------------------------------------------
heading("R1. Nine fixed volatility bands are complete, auditable and nested");
{
  const series = volatilitySeries(Array.from({ length: 40 }, () => 100));
  const sigma = 0.4;
  const result = generateVolatilityRanges(series, knownAvailableVolatility(sigma));
  const expectedOrder = [
    "30/90", "30/70", "30/50", "7/90", "7/70", "7/50", "1/90", "1/70", "1/50",
  ];

  check("fixed 3×3 matrix has nine output bands",
    result.status === "available" && result.bands.length === RANGE_HORIZON_DAYS.length * RANGE_CONFIDENCE_TARGETS.length);
  if (result.status === "available") {
    check("each horizon/confidence combination appears in wide-to-narrow order",
      result.bands.map((band) => `${band.horizonDays}/${Math.round(band.confidence * 100)}`).join(",") === expectedOrder.join(","));

    const widest = result.bands[0];
    const expectedB = CONFIDENCE_MULTIPLIER[0.9] * sigma * Math.sqrt(30 / 365);
    check("raw bounds use the documented log-space formula",
      widest !== undefined &&
        Math.abs(widest.logHalfWidth - expectedB) < 1e-15 &&
        Math.abs(widest.rawPrices.lower - 100 * Math.exp(-expectedB)) < 1e-12 &&
        Math.abs(widest.rawPrices.upper - 100 * Math.exp(expectedB)) < 1e-12);
    check("every snapped tick obeys spacing, is strict, and never narrows its raw band",
      result.bands.every((band) =>
        band.snappedTicks.lower % series.pool.tickSpacing === 0 &&
        band.snappedTicks.upper % series.pool.tickSpacing === 0 &&
        band.snappedTicks.lower < band.snappedTicks.upper &&
        band.snappedTicks.lower <= band.rawTicks.lower &&
        band.snappedTicks.upper >= band.rawTicks.upper,
      ));
    check("snapped ladder never reverses containment after tick rounding",
      result.bands.every((band, index) => {
        const wider = result.bands[index - 1];
        return index === 0 ||
          (wider !== undefined &&
            wider.snappedTicks.lower <= band.snappedTicks.lower &&
            wider.snappedTicks.upper >= band.snappedTicks.upper);
      }));
  }
  checkFiniteRanges(result, "nine-band result");
}

// R2 ------------------------------------------------------------------------
heading("R2. Zero sigma still produces a minimum mintable range");
{
  const series = volatilitySeries(Array.from({ length: 40 }, () => 100));
  const result = generateVolatilityRanges(series, knownAvailableVolatility(0));
  check("zero sigma remains available", result.status === "available");
  if (result.status === "available") {
    const rawCenterTick = tickFromPrice(100, series.pool.token0.decimals, series.pool.token1.decimals);
    check("every equal raw band is widened with an explicit warning",
      result.bands.every((band) =>
        band.warnings.includes("MINIMUM_TICK_WIDTH_ENFORCED") &&
        band.snappedTicks.lower <= rawCenterTick - series.pool.tickSpacing &&
        band.snappedTicks.upper >= rawCenterTick + series.pool.tickSpacing,
      ));
  }
  checkFiniteRanges(result, "zero-sigma result");
}

// R3 ------------------------------------------------------------------------
heading("R3. Centre selection ignores a synthetic tail but not an invalid real close");
{
  const closes = Array.from({ length: 40 }, () => 100);
  closes[38] = 111;
  closes[39] = 999;
  const syntheticTail = generateVolatilityRanges(
    volatilitySeries(closes, { syntheticAt: new Set([39]) }),
    knownAvailableVolatility(0.2),
  );
  check("a synthetic last candle is never used as centre",
    syntheticTail.status === "available" && syntheticTail.center.price === 111,
    syntheticTail.status === "available" ? `${syntheticTail.center.price}` : syntheticTail.reason);

  const invalidCloses = Array.from({ length: 40 }, () => 100);
  invalidCloses[39] = Number.NaN;
  const invalidCenter = generateVolatilityRanges(volatilitySeries(invalidCloses), knownAvailableVolatility(0.2));
  check("a newest real candle with an invalid close returns an explicit unavailable result",
    invalidCenter.status === "unavailable" && invalidCenter.code === "CENTER_PRICE_UNAVAILABLE",
    invalidCenter.status === "unavailable" ? invalidCenter.reason : "available");
  checkFiniteRanges(syntheticTail, "synthetic-tail result");
  checkFiniteRanges(invalidCenter, "invalid-centre result");
}

// R4 ------------------------------------------------------------------------
heading("R4. Unavailable or degraded volatility is never silently upgraded");
{
  const series = volatilitySeries(Array.from({ length: 40 }, () => 100));
  const unavailableVolatility = calculateRealizedVolatility(
    volatilitySeries(pricesFromReturns(Array.from({ length: MIN_VALID_HOURLY_RETURNS - 1 }, () => 0.01))),
  );
  const unavailableResult = generateVolatilityRanges(series, unavailableVolatility);
  check("an unavailable volatility result produces no fabricated bands",
    unavailableResult.status === "unavailable" && unavailableResult.code === "VOLATILITY_UNAVAILABLE",
    unavailableResult.status === "unavailable" ? unavailableResult.reason : "available");

  const degraded = generateVolatilityRanges(series, knownAvailableVolatility(0.2, true));
  check("fallback-derived volatility remains degraded in every generated result",
    degraded.status === "available" &&
      degraded.quality.degraded &&
      degraded.quality.warnings.includes("DEGRADED_VOLATILITY_INPUT") &&
      degraded.bands.every((band) => band.warnings.includes("DEGRADED_VOLATILITY_INPUT")));
  checkFiniteRanges(unavailableResult, "unavailable-volatility result");
  checkFiniteRanges(degraded, "degraded-volatility result");
}

// --------------------------------------------------------------------------
// Stage 3A — walk-forward range-backtest fixtures
// --------------------------------------------------------------------------

function evaluatedAt(
  result: BacktestResult,
  anchorTimestamp: number,
  rank: number,
): EvaluatedBandAnchor | null {
  const found = result.observations.find(
    (observation) =>
      observation.status === "evaluated" &&
      observation.anchorTimestamp === anchorTimestamp &&
      observation.band.rank === rank,
  );
  return found?.status === "evaluated" ? found : null;
}

function checkFiniteBacktest(result: BacktestResult, label: string): void {
  const finiteOrNull = (value: number | null): boolean => value === null || Number.isFinite(value);
  const aggregateFinite = result.aggregates.every((aggregate) =>
    [
      aggregate.rank,
      aggregate.horizonDays,
      aggregate.confidence,
      aggregate.confidenceMultiplier,
      aggregate.evaluatedAnchors,
      aggregate.observedMetricAnchors,
      aggregate.skippedAnchors,
      aggregate.evaluationHours,
      aggregate.realHours,
      aggregate.syntheticHours,
      aggregate.unknownHours,
      aggregate.averageCloseInRangeRatio,
      aggregate.breachFreeHorizonRatio,
      aggregate.medianFirstBreachHours,
      aggregate.syntheticOrUnknownRatio,
      ...Object.values(aggregate.skippedByReason),
    ].every((value) => typeof value === "number" && Number.isFinite(value) || value === null),
  );
  const observationsFinite = result.observations.every((observation) => {
    if (observation.status === "skipped") {
      return Number.isFinite(observation.anchorTimestamp) && Number.isFinite(observation.band.rank);
    }
    return [
      observation.anchorTimestamp,
      observation.centerPrice,
      observation.band.centerPrice,
      observation.band.logHalfWidth,
      observation.counts.expectedHours,
      observation.counts.realHours,
      observation.counts.syntheticHours,
      observation.counts.unknownHours,
      observation.counts.closeInRangeHours,
      observation.counts.boundaryBreachHours,
      observation.counts.lowerBoundaryBreaches,
      observation.counts.upperBoundaryBreaches,
    ].every(Number.isFinite) &&
      finiteOrNull(observation.closeInRangeRatio) &&
      finiteOrNull(observation.firstBreachTimestamp) &&
      finiteOrNull(observation.firstBreachHours);
  });
  check(`${label}: no NaN or Infinity escapes`,
    Number.isFinite(result.lookbackHours) &&
      Number.isFinite(result.anchorIntervalHours) &&
      Number.isFinite(result.quality.repairedRows) &&
      aggregateFinite &&
      observationsFinite);
}

// BT1 -----------------------------------------------------------------------
heading("BT1. Walk-forward ranges cannot see a post-anchor price jump");
{
  const hours = BACKTEST_LOOKBACK_HOURS + 30 * 24;
  const calm = volatilitySeries(Array.from({ length: hours }, () => 100));
  const jumped = volatilitySeries(Array.from({ length: hours }, (_, index) =>
    index < BACKTEST_LOOKBACK_HOURS ? 100 : 10_000,
  ));
  const calmResult = backtestVolatilityRanges(calm);
  const jumpedResult = backtestVolatilityRanges(jumped);
  const anchorTimestamp = calm.candles[BACKTEST_LOOKBACK_HOURS]?.t;
  const calmBand = anchorTimestamp === undefined ? null : evaluatedAt(calmResult, anchorTimestamp, 1);
  const jumpedBand = anchorTimestamp === undefined ? null : evaluatedAt(jumpedResult, anchorTimestamp, 1);

  check("the first complete-history anchor exists in both paths",
    calmBand !== null && jumpedBand !== null);
  check("future movement does not alter that anchor's generated range",
    calmBand !== null && jumpedBand !== null &&
      calmBand.centerPrice === jumpedBand.centerPrice &&
      calmBand.band.snappedTicks.lower === jumpedBand.band.snappedTicks.lower &&
      calmBand.band.snappedTicks.upper === jumpedBand.band.snappedTicks.upper &&
      calmBand.band.logHalfWidth === jumpedBand.band.logHalfWidth);
  check("the post-anchor jump changes only realised breach behaviour",
    calmBand !== null && jumpedBand !== null &&
      calmBand.counts.boundaryBreachHours === 0 &&
      jumpedBand.counts.boundaryBreachHours > 0);
  checkFiniteBacktest(calmResult, "calm walk-forward path");
  checkFiniteBacktest(jumpedResult, "jumped walk-forward path");
}

// BT2 -----------------------------------------------------------------------
heading("BT2. Constant real prices complete all nine bands without a breach");
{
  const series = volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 30 * 24 }, () => 100));
  const result = backtestVolatilityRanges(series);
  const anchorTimestamp = series.candles[BACKTEST_LOOKBACK_HOURS]?.t;
  const atFirstAnchor = anchorTimestamp === undefined
    ? []
    : result.observations.filter((observation) =>
      observation.status === "evaluated" && observation.anchorTimestamp === anchorTimestamp,
    );
  check("all nine bands are evaluated when history and the longest future horizon exist",
    result.status === "available" && atFirstAnchor.length === 9,
    `${atFirstAnchor.length}/9`);
  check("constant-price horizons are breach-free with a 1.0 close-in-range ratio",
    atFirstAnchor.every((observation) =>
      observation.status === "evaluated" &&
      observation.counts.boundaryBreachHours === 0 &&
      observation.completedWithoutBreach === true &&
      observation.closeInRangeRatio === 1,
    ));
  checkFiniteBacktest(result, "constant-price backtest");
}

// BT3 -----------------------------------------------------------------------
heading("BT3. A real OHLC wick breaches even when its close remains in range");
{
  const series = volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 30 * 24 }, () => 100));
  const anchorIndex = BACKTEST_LOOKBACK_HOURS;
  const wickIndex = anchorIndex + 5;
  const wick = series.candles[wickIndex];
  if (wick !== undefined) {
    wick.high = 200;
    wick.low = 100;
    wick.close = 100;
    wick.open = 100;
  }
  const result = backtestVolatilityRanges(series);
  const anchorTimestamp = series.candles[anchorIndex]?.t;
  const observation = anchorTimestamp === undefined ? null : evaluatedAt(result, anchorTimestamp, 9);
  check("a high-only wick is counted as a boundary breach while close stays in range",
    observation !== null &&
      observation.counts.boundaryBreachHours === 1 &&
      observation.counts.upperBoundaryBreaches === 1 &&
      observation.counts.closeInRangeHours === observation.counts.realHours);
  check("first breach timestamp and duration identify the wick hour",
    observation !== null &&
      observation.firstBreachTimestamp === series.candles[wickIndex]?.t &&
      observation.firstBreachHours === 5);
  checkFiniteBacktest(result, "OHLC-wick backtest");
}

// BT4 -----------------------------------------------------------------------
heading("BT4. Synthetic evaluation hours are excluded, visible and never fabricate breaches");
{
  const hours = BACKTEST_LOOKBACK_HOURS + 24;
  const syntheticIndex = BACKTEST_LOOKBACK_HOURS + 5;
  const series = volatilitySeries(Array.from({ length: hours }, () => 100), {
    syntheticAt: new Set([syntheticIndex]),
  });
  const result = backtestVolatilityRanges(series);
  const anchorTimestamp = series.candles[BACKTEST_LOOKBACK_HOURS]?.t;
  const observation = anchorTimestamp === undefined ? null : evaluatedAt(result, anchorTimestamp, 9);
  const aggregate = result.aggregates.find((candidate) => candidate.rank === 9);
  check("synthetic hour is not counted as an in-range real observation",
    observation !== null &&
      observation.counts.syntheticHours === 1 &&
      observation.counts.realHours === 23 &&
      observation.counts.closeInRangeHours === 23 &&
      observation.closeInRangeRatio === 1);
  check("synthetic hour adds neither a false breach nor a false close observation",
    observation !== null && observation.counts.boundaryBreachHours === 0);
  check("aggregate reports the synthetic/unknown share explicitly",
    aggregate !== undefined && Math.abs((aggregate.syntheticOrUnknownRatio ?? -1) - 1 / 24) < 1e-15,
    `${aggregate?.syntheticOrUnknownRatio}`);
  checkFiniteBacktest(result, "synthetic-evaluation backtest");
}

// BT5 -----------------------------------------------------------------------
heading("BT5. Missing or non-contiguous windows are explicit machine-readable skips");
{
  const shortHistory = backtestVolatilityRanges(
    volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS }, () => 100)),
  );
  check("fewer than one completed lookback produces no made-up score and records history skips",
    shortHistory.status === "unavailable" &&
      shortHistory.observations.some((observation) =>
        observation.status === "skipped" && observation.reason === "INSUFFICIENT_HISTORY",
      ));

  const shortFuture = backtestVolatilityRanges(
    volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 1 }, () => 100)),
  );
  check("a complete lookback with insufficient future records future skips",
    shortFuture.status === "unavailable" &&
      shortFuture.observations.some((observation) =>
        observation.status === "skipped" && observation.reason === "INSUFFICIENT_FUTURE",
      ));

  const nonContiguousHistory = backtestVolatilityRanges(
    volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 24 }, () => 100), {
      timeAt: (index, regularT) => (index >= 100 ? regularT + BACKTEST_HOUR_SECONDS : regularT),
    }),
  );
  check("a time gap inside history records NON_CONTIGUOUS_HISTORY",
    nonContiguousHistory.observations.some((observation) =>
      observation.status === "skipped" && observation.reason === "NON_CONTIGUOUS_HISTORY",
    ));

  const nonContiguousFuture = backtestVolatilityRanges(
    volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 24 }, () => 100), {
      timeAt: (index, regularT) => (index >= BACKTEST_LOOKBACK_HOURS + 5 ? regularT + BACKTEST_HOUR_SECONDS : regularT),
    }),
  );
  check("a time gap inside future records NON_CONTIGUOUS_FUTURE",
    nonContiguousFuture.observations.some((observation) =>
      observation.status === "skipped" && observation.reason === "NON_CONTIGUOUS_FUTURE",
    ));
  checkFiniteBacktest(shortHistory, "short-history backtest");
  checkFiniteBacktest(shortFuture, "short-future backtest");
  checkFiniteBacktest(nonContiguousHistory, "non-contiguous-history backtest");
  checkFiniteBacktest(nonContiguousFuture, "non-contiguous-future backtest");
}

// BT6 -----------------------------------------------------------------------
heading("BT6. Fallback backtests remain visibly degraded");
{
  const series = volatilitySeries(
    Array.from({ length: BACKTEST_LOOKBACK_HOURS + 30 * 24 }, () => 100),
    { source: "fallback" },
  );
  const result = backtestVolatilityRanges(series);
  check("fallback backtest is available only as an explicitly degraded result",
    result.status === "available" &&
      result.quality.degraded &&
      result.quality.warnings.includes("FALLBACK_PRICE_ONLY") &&
      result.aggregates.every((aggregate) => aggregate.warnings.includes("FALLBACK_PRICE_ONLY")));
  checkFiniteBacktest(result, "fallback backtest");
}

// --------------------------------------------------------------------------
// Demo advisor composition fixtures
// --------------------------------------------------------------------------

// A1 ------------------------------------------------------------------------
heading("A1. Advisor exposes nine rank-matched aggregate cards, never raw observations");
{
  const series = volatilitySeries(Array.from({ length: BACKTEST_LOOKBACK_HOURS + 30 * 24 }, () => 100));
  const advice = advisePoolSeries(series);
  check("available advisor returns exactly nine range/backtest pairs",
    advice.status === "available" && advice.bands.length === 9);
  check("every range is matched with the aggregate carrying its own rank",
    advice.status === "available" && advice.bands.every(({ range, backtest }) => range.rank === backtest.rank));
  check("the API-oriented advisor model cannot leak raw backtest observations",
    !JSON.stringify(advice).includes('"observations"'));
}

// A2 ------------------------------------------------------------------------
heading("A2. Advisor surfaces unavailable stages instead of hiding them");
{
  const advice = advisePoolSeries(volatilitySeries(Array.from({ length: 20 }, () => 100)));
  check("insufficient volatility is returned as an explicit unavailable result",
    advice.status === "unavailable" &&
      advice.stage === "volatility" &&
      advice.code === "INSUFFICIENT_VALID_RETURNS",
    advice.status === "unavailable" ? `${advice.stage}/${advice.code}` : "available");
  check("unavailable advisor payload still contains no raw observations",
    !JSON.stringify(advice).includes('"observations"'));
}

heading("Result");
if (failures === 0) {
  console.log("  ALL FIXTURES PASSED");
} else {
  console.log(`  ${failures} FIXTURE CHECK(S) FAILED`);
  process.exitCode = 1;
}
