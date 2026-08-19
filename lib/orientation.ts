/**
 * Price-direction auto-detection.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Uniswap sorts a pool's tokens by address, so `token0` is frequently the
 * stablecoin: in the ETH/USDC 0.05% pool, token0 = USDC (6 decimals) and
 * token1 = WETH (18 decimals). On top of that, the subgraph's derived price
 * fields (`token0Price` / `token1Price` on Pool, `open/high/low/close` on
 * PoolHourData) have had genuinely ambiguous semantics: the naming reads both
 * ways ("price OF token0" vs "price IN token0") and the direction has differed
 * across subgraph versions.
 *
 * Guessing wrong is the worst class of bug available here: nothing throws,
 * every number stays finite and plausible-looking (3000 vs 0.00033), and every
 * downstream volatility, fee and IL figure is silently wrong.
 *
 * TWO SIGNALS, IN PRIORITY ORDER
 * ------------------------------
 * `tick` is protocol state rather than a derived field, so it is the ground
 * truth both signals are measured against:
 *
 *     P_tick = 1.0001^tick * 10^(dec0 - dec1)      // token1 per token0, human
 *
 * 1. PRIMARY — co-movement (first differences). P_tick is monotonically
 *    increasing in `tick`, so a canonical `close` must move WITH the tick and
 *    an inverted one must move AGAINST it:
 *
 *        rho = corr( Δln(close), Δtick )
 *
 *    This is scale-free. It works identically at 3000 and at 1.0000, which is
 *    precisely where the level comparison below cannot work at all.
 *
 * 2. SECONDARY — level residual. median|ln(close/P_tick)| vs
 *    median|ln((1/close)/P_tick)|. Decisive for pools whose price is far from
 *    1.0, useless for pools whose price is near it.
 *
 * WHY LEVELS ALONE ARE NOT ENOUGH (the pegged-pool case)
 * ------------------------------------------------------
 * For a pegged pair such as USDC/DAI the canonical price is ~1.0, so
 * close ~= 1/close by construction and the two hypotheses are indistinguishable
 * AT THE LEVEL. That is structural, not a threshold-tuning problem: no residual
 * threshold rescues it. Refusing these pools would strand an entire supported
 * pool class (pegged -> depeg-quantile ladder) inside the data layer, so the
 * correlation signal — which is unaffected by price magnitude — leads, and the
 * residual is kept only to corroborate or to contradict it.
 */

import { DataLayerError, HOUR, type RawHourData } from "./subgraph";
import { priceFromTick, type Orientation } from "./types";

/** Residual below which a level candidate is considered a match (~1% in log space). */
export const RESIDUAL_THRESHOLD = 0.01;
/** The winning level candidate must beat the loser by this factor to be decisive. */
export const SEPARATION_FACTOR = 5;
/** Minimum tick-carrying candles required before the level signal counts. */
export const MIN_SAMPLES = 50;
/** Target level sample size; we stride over the series rather than taking a prefix. */
export const TARGET_SAMPLES = 500;
/**
 * |rho| above which co-movement is decisive on magnitude alone.
 *
 * Retained as the strong-signal fast path. It is NOT sufficient on its own,
 * because it asks the wrong question for a binary decision — see
 * MIN_T_STATISTIC.
 */
export const CORRELATION_THRESHOLD = 0.9;

/**
 * Sign certainty, not signal strength.
 *
 * We are not measuring how tightly close tracks tick; we are deciding ONE BIT:
 * does it track with or against. The right statistic for that is whether rho is
 * significantly non-zero:
 *
 *     t = |rho| * sqrt((n - 2) / (1 - rho^2))
 *
 * Real data forced this. On the DAI/USDC 0.01% pool the reported `close`
 * disagrees with its own `tick` by ~1 tick (median 9.9e-5), and the peg moves
 * ~1 tick per hour, so signal and noise are the same size and rho lands at
 * -0.74 over 394 moving pairs. That is t = 21.9 — the sign is certain to about
 * 22 sigma — yet a |rho| > 0.9 rule would refuse the pool and strand the whole
 * pegged class. A fixed magnitude threshold also ignores sample size, which is
 * precisely the information that makes a weak correlation trustworthy.
 *
 * With n >= MIN_MOVEMENT_SAMPLES, |rho| > 0.9 always implies t > 10, so this
 * rule is a strict superset of the old one rather than a loosening of it.
 */
export const MIN_T_STATISTIC = 10;

/**
 * Floor on |rho| regardless of significance.
 *
 * With thousands of samples a correlation of 0.15 can be "significant" while
 * explaining almost nothing — the kind of relationship that is real but not
 * the one we think we are measuring. 0.5 means the relationship accounts for
 * at least a quarter of the variance.
 */
export const MIN_CORRELATION_FLOOR = 0.5;
/** Minimum moving pairs required before the correlation signal counts. */
export const MIN_MOVEMENT_SAMPLES = 50;

export interface OrientationSample {
  t: number;
  close: number;
  tick: number;
  pTick: number;
}

export interface OrientationDetail extends Orientation {
  /** Sign-certainty statistic behind the correlation verdict. */
  tStatistic: number | null;
  residualDirect: number;
  residualInverted: number;
  samplesUsed: OrientationSample[];
}

/** Project the internal detail down to the `Orientation` carried in `PoolSeries.meta`. */
export function toOrientation(detail: OrientationDetail): Orientation {
  return {
    inverted: detail.inverted,
    residual: detail.residual,
    correlation: detail.correlation,
    movementSamples: detail.movementSamples,
    samples: detail.samples,
    confident: detail.confident,
    method: detail.method,
  };
}

/**
 * Median, not mean.
 *
 * A handful of MEV-distorted or thin-liquidity hours can put a `close` far
 * away from the end-of-hour tick. The mean would let those few rows drag the
 * decision; the median cannot be moved by a minority of outliers at all.
 */
export function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Pearson correlation. Returns null when either series has zero variance. */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i] as number;
    sumY += ys[i] as number;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] as number) - meanX;
    const dy = (ys[i] as number) - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  // Zero variance => correlation is undefined, not zero. A pool whose close
  // never moves (or whose tick never moves) carries no directional evidence.
  if (sxx <= 0 || syy <= 0) return null;

  const rho = sxy / Math.sqrt(sxx * syy);
  if (!Number.isFinite(rho)) return null;
  // A correlation coefficient is mathematically confined to [-1, 1], but the
  // floating-point division can land just outside it — measured 1.0000000000000009
  // on a perfectly collinear series. Downstream that would make (1 - rho^2)
  // negative and any sqrt of it NaN, and NaN fails every comparison silently.
  // Clamping here fixes it for every consumer rather than at each use site.
  return Math.min(1, Math.max(-1, rho));
}

/**
 * How certain the SIGN of a correlation is: t = |rho| * sqrt((n-2)/(1-rho^2)).
 *
 * Two edge cases, both of which have a right answer rather than a fallback:
 *
 *  - n < 3 leaves no degrees of freedom. Any two points are perfectly
 *    collinear, so rho carries no information at all — the answer is "unknown"
 *    (null), NOT "infinitely certain". Getting this backwards would be inert
 *    today only because `decisive` separately demands MIN_MOVEMENT_SAMPLES,
 *    which is exactly the kind of load-bearing accident that breaks later.
 *  - 1 - rho^2 <= 0 means a perfect fit (after clamping, rho is exactly +/-1).
 *    The sign is then as certain as it can be, so t is genuinely infinite.
 *    Computing it directly would divide by zero, or take sqrt of a negative
 *    if rho had not been clamped, and NaN silently fails every comparison —
 *    turning the STRONGEST possible signal into "inconclusive".
 */
export function signCertainty(rho: number | null, n: number): number | null {
  if (rho === null || n < 3) return null;
  const denom = 1 - rho * rho;
  if (denom <= 0) return Number.POSITIVE_INFINITY;
  return Math.abs(rho) * Math.sqrt((n - 2) / denom);
}

/**
 * Pick up to `target` rows spread evenly across the series.
 *
 * PRECONDITION: `rows` is in chronological order. Striding is only meaningful
 * over a sorted series, and `detectOrientation` sorts once before calling
 * either verdict rather than relying on the fetch layer happening to.
 *
 * A prefix sample would only ever see the oldest hours, which is exactly where
 * a subgraph version change would be invisible. Striding covers the whole
 * window, so a mid-series semantic flip shows up as a poor residual on both
 * candidates rather than a confident wrong answer.
 */
function strideSample<T>(rows: T[], target: number): T[] {
  if (rows.length <= target) return rows;
  const step = rows.length / target;
  const out: T[] = [];
  for (let i = 0; i < target; i++) {
    const row = rows[Math.floor(i * step)];
    if (row !== undefined) out.push(row);
  }
  return out;
}

interface LevelVerdict {
  inverted: boolean;
  residualDirect: number;
  residualInverted: number;
  best: number;
  worst: number;
  samples: number;
  /** Decisive means: one candidate matches AND clearly beats the other. */
  decisive: boolean;
  sample: OrientationSample[];
}

/** Level signal: compare close against P_tick both ways. */
function levelVerdict(rows: RawHourData[], dec0: number, dec1: number): LevelVerdict {
  const usable: OrientationSample[] = [];

  for (const row of rows) {
    if (row.tick === null) continue;
    const tick = Number(row.tick);
    const close = Number(row.close);
    if (!Number.isFinite(tick) || !Number.isFinite(close) || close <= 0) continue;

    const pTick = priceFromTick(tick, dec0, dec1);
    // Guard against pathological decimals producing 0 / Infinity, which would
    // poison the log-ratio below.
    if (!Number.isFinite(pTick) || pTick <= 0) continue;

    usable.push({ t: row.periodStartUnix, close, tick, pTick });
  }

  const sample = strideSample(usable, TARGET_SAMPLES);
  const directResiduals: number[] = [];
  const invertedResiduals: number[] = [];
  for (const s of sample) {
    // Log-space distance is scale-free: it treats "2x too big" and "2x too
    // small" as equally wrong, which a plain ratio or difference would not.
    directResiduals.push(Math.abs(Math.log(s.close / s.pTick)));
    invertedResiduals.push(Math.abs(Math.log(1 / s.close / s.pTick)));
  }

  const residualDirect = median(directResiduals);
  const residualInverted = median(invertedResiduals);
  const inverted = residualInverted < residualDirect;
  const best = inverted ? residualInverted : residualDirect;
  const worst = inverted ? residualDirect : residualInverted;

  return {
    inverted,
    residualDirect,
    residualInverted,
    best,
    worst,
    samples: sample.length,
    decisive:
      Number.isFinite(best) &&
      best < RESIDUAL_THRESHOLD &&
      best * SEPARATION_FACTOR < worst &&
      sample.length >= MIN_SAMPLES,
    sample,
  };
}

interface CorrelationVerdict {
  rho: number | null;
  /** |rho| * sqrt((n-2)/(1-rho^2)) — how certain the SIGN of rho is. */
  tStatistic: number | null;
  /**
   * Regression slope of Δln(close) on Δtick:
   *     slope = Σ(Δln(close)·Δtick) / Σ(Δtick)²
   * For a price that really is 1.0001^tick this is ±ln(1.0001) = ±9.9995e-5
   * exactly. rho says the two move together; slope says they move together AT
   * THE RIGHT RATE, which separates a decimals problem from a schema problem.
   */
  slope: number | null;
  movementSamples: number;
  inverted: boolean | null;
  decisive: boolean;
}

/** d(ln P)/d(tick) for a Uniswap v3 price. The slope any correct feed must show. */
export const LN_TICK_BASE = Math.log(1.0001);
/** How far |slope| may sit from LN_TICK_BASE before we call the tick basis wrong. */
export const SLOPE_TOLERANCE = 0.2;

/**
 * Co-movement signal: does `close` rise when `tick` rises?
 *
 * Only CONSECUTIVE REAL hours are paired. Two guards matter here:
 *
 *  - Δt must be exactly one hour. This runs on RAW subgraph rows, before gap
 *    filling, so the only thing that can separate two rows is an hour the pool
 *    saw no activity in. Rows either side of such a gap are not a single price
 *    step, and pairing them would invent one. (There is no ordering dependency
 *    on gap filling here — this guard is sufficient on its own.)
 *  - |Δtick| >= 1. A pair where the tick did not move carries no directional
 *    information at all; keeping such pairs would just add noise-on-noise.
 *
 * Note the decimals do not appear: P_tick's 10^(dec0-dec1) factor is a constant
 * that cancels in first differences, which is exactly why this signal is
 * immune to the price magnitude that defeats the level comparison.
 */
function correlationVerdict(sorted: RawHourData[]): CorrelationVerdict {
  const dLnClose: number[] = [];
  const dTick: number[] = [];

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as RawHourData;
    const cur = sorted[i] as RawHourData;
    if (prev.tick === null || cur.tick === null) continue;
    if (Number(cur.periodStartUnix) - Number(prev.periodStartUnix) !== HOUR) continue;

    const tickPrev = Number(prev.tick);
    const tickCur = Number(cur.tick);
    const closePrev = Number(prev.close);
    const closeCur = Number(cur.close);
    if (![tickPrev, tickCur, closePrev, closeCur].every((v) => Number.isFinite(v))) continue;
    if (closePrev <= 0 || closeCur <= 0) continue;

    const deltaTick = tickCur - tickPrev;
    if (Math.abs(deltaTick) < 1) continue;

    dTick.push(deltaTick);
    dLnClose.push(Math.log(closeCur / closePrev));
  }

  const rho = pearson(dLnClose, dTick);
  const movementSamples = dTick.length;

  // Least-squares slope through the origin; both arrays are already here.
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < dTick.length; i++) {
    const x = dTick[i] as number;
    sumXY += x * (dLnClose[i] as number);
    sumXX += x * x;
  }
  const slope = sumXX > 0 && Number.isFinite(sumXY) ? sumXY / sumXX : null;

  const tStatistic = signCertainty(rho, movementSamples);

  const decisive =
    rho !== null &&
    movementSamples >= MIN_MOVEMENT_SAMPLES &&
    Math.abs(rho) >= MIN_CORRELATION_FLOOR &&
    tStatistic !== null &&
    tStatistic >= MIN_T_STATISTIC;

  return {
    rho,
    tStatistic,
    slope,
    movementSamples,
    inverted: decisive && rho !== null ? rho < 0 : null,
    decisive,
  };
}

/**
 * Decide whether the subgraph's price fields are canonical or inverted.
 *
 * @throws DataLayerError('ORIENTATION_UNCERTAIN') when the evidence is not
 * decisive, or when the two signals actively contradict each other.
 */
export function detectOrientation(
  rows: RawHourData[],
  dec0: number,
  dec1: number,
  context: { poolAddress: string; symbol0: string; symbol1: string },
): OrientationDetail {
  // Sort ONCE here, so neither verdict depends on the fetch layer happening to
  // return ordered rows: strideSample needs chronological order to spread its
  // sample, and the co-movement pass needs it to pair adjacent hours.
  const sorted = [...rows].sort((a, b) => Number(a.periodStartUnix) - Number(b.periodStartUnix));
  const level = levelVerdict(sorted, dec0, dec1);
  const movement = correlationVerdict(sorted);

  // ---- primary: co-movement --------------------------------------------
  if (movement.decisive && movement.inverted !== null) {
    const inverted = movement.inverted;

    // A genuine contradiction means an assumption upstream is broken (wrong
    // decimals, a mixed-semantics series, a corrupted feed). Picking a winner
    // would paper over it, so refuse instead.
    if (level.decisive && level.inverted !== inverted) {
      throw new DataLayerError(
        "ORIENTATION_UNCERTAIN",
        `Conflicting orientation signals for pool ${context.poolAddress} (${context.symbol0}/${context.symbol1}): ` +
          `co-movement says ${inverted ? "INVERTED" : "DIRECT"} (rho=${fmt(movement.rho ?? Number.NaN)} over ${movement.movementSamples} moving pairs) ` +
          `but the level residual says ${level.inverted ? "INVERTED" : "DIRECT"} ` +
          `(direct=${fmt(level.residualDirect)}, inverted=${fmt(level.residualInverted)} over ${level.samples} samples). ` +
          `Refusing to pick a winner: a conflict this sharp means something upstream is wrong (check token decimals and that every row comes from one subgraph version).`,
        422,
      );
    }

    // Correlation fixes the DIRECTION, but everything this product emits is an
    // ABSOLUTE price: range bounds, the ticks they snap to, the IL figure. A
    // constant multiplicative offset shifts every bound by the same factor, so
    // nothing looks internally inconsistent — a $190-$240 range for ETH at
    // $1900 fires no assertion anywhere. A log line would not be read during a
    // live demo, so this refuses rather than warns.
    if (!level.decisive && level.best >= RESIDUAL_THRESHOLD) {
      const slope = movement.slope;
      const slopeOk =
        slope !== null &&
        Math.abs(Math.abs(slope) - LN_TICK_BASE) < SLOPE_TOLERANCE * LN_TICK_BASE;
      // Same symptom, two very different causes — name which one it is.
      const diagnosis = slopeOk
        ? `The slope is correct (|slope|=${fmt(Math.abs(slope ?? Number.NaN))} vs the expected ${fmt(LN_TICK_BASE)}), so close IS a ratio price on this tick basis and the error is a CONSTANT MULTIPLICATIVE OFFSET — almost always wrong token decimals. Check that token0/token1 decimals match the on-chain values.`
        : `The slope is also wrong (|slope|=${fmt(
            Math.abs(slope ?? Number.NaN),
          )} vs the expected ${fmt(LN_TICK_BASE)}), so close is NOT a ratio price on this tick basis at all — suspect a schema or subgraph-version problem, not decimals.`;

      throw new DataLayerError(
        "PRICE_LEVEL_MISMATCH",
        `Price direction resolved for pool ${context.poolAddress} (${context.symbol0}/${context.symbol1}) — ` +
          `co-movement says ${inverted ? "INVERTED" : "DIRECT"} with rho=${fmt(movement.rho ?? Number.NaN)} over ${movement.movementSamples} moving pairs — ` +
          `but the price LEVEL does not match the tick-implied price in either direction ` +
          `(direct=${fmt(level.residualDirect)}, inverted=${fmt(level.residualInverted)}; need < ${RESIDUAL_THRESHOLD}). ` +
          `${diagnosis} ` +
          `Refusing to continue: every range bound, snapped tick and IL number this product emits is an ABSOLUTE price, ` +
          `so a constant offset would shift all of them together and look perfectly self-consistent.`,
        422,
      );
    }

    return {
      inverted,
      // Report the residual for the direction actually chosen, not the smaller
      // of the two — otherwise the number would flatter a bad fit.
      residual: inverted ? level.residualInverted : level.residualDirect,
      correlation: movement.rho,
      tStatistic: movement.tStatistic,
      movementSamples: movement.movementSamples,
      samples: level.samples,
      confident: true,
      method: "correlation",
      residualDirect: level.residualDirect,
      residualInverted: level.residualInverted,
      samplesUsed: level.sample,
    };
  }

  // ---- secondary: levels alone -----------------------------------------
  // Reached when the pool barely moves (too few |Δtick| >= 1 pairs) or the
  // correlation is ambiguous. Requires the original 5x separation.
  if (level.decisive) {
    return {
      inverted: level.inverted,
      residual: level.best,
      correlation: movement.rho,
      tStatistic: movement.tStatistic,
      movementSamples: movement.movementSamples,
      samples: level.samples,
      confident: true,
      method: "residual",
      residualDirect: level.residualDirect,
      residualInverted: level.residualInverted,
      samplesUsed: level.sample,
    };
  }

  throw new DataLayerError(
    "ORIENTATION_UNCERTAIN",
    buildFailureMessage({
      poolAddress: context.poolAddress,
      symbol0: context.symbol0,
      symbol1: context.symbol1,
      rowsSeen: rows.length,
      level,
      movement,
    }),
    422,
  );
}

function buildFailureMessage(info: {
  poolAddress: string;
  symbol0: string;
  symbol1: string;
  rowsSeen: number;
  level: LevelVerdict;
  movement: CorrelationVerdict;
}): string {
  const reasons: string[] = [];

  if (info.movement.movementSamples < MIN_MOVEMENT_SAMPLES) {
    reasons.push(
      `co-movement unavailable: only ${info.movement.movementSamples} consecutive hourly pairs had |Δtick| >= 1 (need >= ${MIN_MOVEMENT_SAMPLES})`,
    );
  } else if (!info.movement.decisive) {
    const rho = info.movement.rho ?? Number.NaN;
    const t = info.movement.tStatistic ?? Number.NaN;
    const why =
      Math.abs(rho) < MIN_CORRELATION_FLOOR
        ? `|rho| is below the ${MIN_CORRELATION_FLOOR} floor — the relationship explains too little of the variance to be the one we think we are measuring`
        : `t=${fmt(t)} is below ${MIN_T_STATISTIC}, so the SIGN of the relationship is not certain`;
    reasons.push(
      `co-movement inconclusive: rho=${fmt(rho)} over ${info.movement.movementSamples} moving pairs; ${why}`,
    );
  }

  if (info.level.samples < MIN_SAMPLES) {
    reasons.push(
      `level check unavailable: only ${info.level.samples} of ${info.rowsSeen} rows carried a usable tick (need >= ${MIN_SAMPLES})`,
    );
  } else if (!(info.level.best < RESIDUAL_THRESHOLD)) {
    reasons.push(
      `neither level candidate matched the tick-implied price (best median residual ${fmt(
        info.level.best,
      )}, need < ${RESIDUAL_THRESHOLD})`,
    );
  } else if (!(info.level.best * SEPARATION_FACTOR < info.level.worst)) {
    reasons.push(
      `level candidates too close to separate (${fmt(info.level.best)} vs ${fmt(
        info.level.worst,
      )}; need a ${SEPARATION_FACTOR}x gap) — expected for pools priced near 1.0, which is why co-movement is the primary signal`,
    );
  }

  const example = info.level.sample[Math.floor(info.level.sample.length / 2)];
  const exampleText =
    example === undefined
      ? "no usable sample rows"
      : `example row t=${example.t}: close=${example.close}, tick=${example.tick}, P_tick=${example.pTick}`;

  return (
    `Could not determine price orientation for pool ${info.poolAddress} (${info.symbol0}/${info.symbol1}): ` +
    `${reasons.join("; ")}. ${exampleText}. ` +
    `Refusing to guess: a silently inverted price corrupts every downstream fee, IL and volatility number.`
  );
}

function fmt(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  return x.toExponential(3);
}
