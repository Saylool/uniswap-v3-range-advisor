/**
 * Safe close-to-close realised-volatility engine.
 *
 * This is deliberately independent of fetching, orientation and range choice:
 * it consumes an already canonical `PoolSeries` and returns either a fully
 * described estimate or an explicit unavailable result. It never manufactures
 * a sigma from a sparse, synthetic, invalid or non-contiguous price path.
 *
 * Parkinson high-low volatility is intentionally NOT implemented here. The
 * normalisation layer can repair malformed OHLC by widening high-low, which
 * biases Parkinson variance upward. Close-to-close returns avoid that known
 * bias and are the Stage 2 baseline.
 */

import type { Candle, PoolSeries } from "./types";

/** One hourly return per hour, annualised to a 365-day calendar year. */
export const HOURS_PER_YEAR = 24 * 365;
export const ANNUALIZATION_FACTOR = Math.sqrt(HOURS_PER_YEAR);

/**
 * Sample variance needs >= 2 returns. We require 30 instead: fewer than one
 * day's worth of truly consecutive hourly moves is not a meaningful annualised
 * realised-volatility estimate, even though a number can be calculated.
 */
export const MIN_VALID_HOURLY_RETURNS = 30;

/**
 * At >=60% synthetic hours, most of the hourly grid is filler rather than
 * observed price discovery. A volatility estimate would primarily describe our
 * gap-filling rule, so refuse at the source rather than leaving Stage 2 to
 * remember this caveat.
 */
export const MAX_SYNTHETIC_RATIO = 0.6;

/**
 * Three uninterrupted synthetic days is a materially different failure shape
 * from scattered quiet hours. It can hide an outage or an illiquid regime even
 * when the overall synthetic percentage is low, so reject it independently.
 */
export const MAX_LONGEST_SYNTHETIC_RUN_HOURS = 72;

export type VolatilityUnavailableCode =
  | "EXCESSIVE_SYNTHETIC_RATIO"
  | "LONG_SYNTHETIC_RUN"
  | "INSUFFICIENT_VALID_RETURNS"
  | "NUMERIC_FAILURE";

export type VolatilityWarning =
  | "FALLBACK_PRICE_ONLY"
  | "SYNTHETIC_CANDLES_EXCLUDED"
  | "INVALID_REAL_CLOSES_DROPPED"
  | "NON_HOURLY_TRANSITIONS_EXCLUDED";

/** Counts are explicit so a consumer never has to reverse-engineer quality. */
export interface VolatilityCounts {
  totalCandles: number;
  realCandles: number;
  syntheticCandles: number;
  validRealCloseObservations: number;
  /** Real candles skipped because `close` was non-finite or <= 0. */
  droppedInvalidCloseObservations: number;
  /** Adjacent chronological candle pairs inspected for a possible return. */
  candidateTransitions: number;
  usedReturns: number;
  /** Candidate transitions rejected for exactly one, prioritised reason. */
  rejectedReturns: number;
  rejectedSyntheticTransitions: number;
  rejectedNonHourlyTransitions: number;
  rejectedInvalidCloseTransitions: number;
  rejectedNonFiniteReturnTransitions: number;
}

export interface VolatilityQuality {
  /** Fallback price data is valid for sigma, but never full-quality data. */
  source: PoolSeries["meta"]["source"];
  degraded: boolean;
  /** Conservative max of the observed and data-layer-declared ratios. */
  syntheticRatio: number;
  /** Conservative max of observed and data-layer-declared longest runs. */
  longestSyntheticRun: number;
  warnings: VolatilityWarning[];
}

interface VolatilityBase {
  annualizationFactor: number;
  counts: VolatilityCounts;
  quality: VolatilityQuality;
}

export interface VolatilityAvailable extends VolatilityBase {
  status: "available";
  /** Hourly close-to-close sample standard deviation. */
  hourlySigma: number;
  /** Sample variance (`n - 1` denominator), before annualisation. */
  hourlySampleVariance: number;
  /** `hourlySigma * sqrt(24 * 365)`. Zero is a valid constant-price result. */
  annualizedSigma: number;
}

export interface VolatilityUnavailable extends VolatilityBase {
  status: "unavailable";
  code: VolatilityUnavailableCode;
  reason: string;
}

export type VolatilityResult = VolatilityAvailable | VolatilityUnavailable;

interface ReturnScan {
  counts: VolatilityCounts;
  returns: number[];
  observedLongestSyntheticRun: number;
}

/** A valid price observation has a finite, strictly positive close. */
function hasValidClose(candle: Candle): boolean {
  return Number.isFinite(candle.close) && candle.close > 0;
}

/**
 * Scan once, with a single rejection reason per adjacent pair.
 *
 * The sort is defensive: data-layer series are already ascending, but this
 * standalone module must not calculate an accidental backwards return if a
 * future producer changes that precondition. Crucially, we do NOT bridge an
 * omitted or synthetic hour: only t-delta === 3600 between two real valid
 * candles produces a return.
 */
function scanReturns(candles: Candle[]): ReturnScan {
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  const counts: VolatilityCounts = {
    totalCandles: sorted.length,
    realCandles: 0,
    syntheticCandles: 0,
    validRealCloseObservations: 0,
    droppedInvalidCloseObservations: 0,
    candidateTransitions: Math.max(0, sorted.length - 1),
    usedReturns: 0,
    rejectedReturns: 0,
    rejectedSyntheticTransitions: 0,
    rejectedNonHourlyTransitions: 0,
    rejectedInvalidCloseTransitions: 0,
    rejectedNonFiniteReturnTransitions: 0,
  };
  const returns: number[] = [];
  let consecutiveSynthetic = 0;
  let observedLongestSyntheticRun = 0;

  for (const candle of sorted) {
    if (candle.synthetic) {
      counts.syntheticCandles++;
      consecutiveSynthetic++;
      observedLongestSyntheticRun = Math.max(observedLongestSyntheticRun, consecutiveSynthetic);
      continue;
    }
    counts.realCandles++;
    consecutiveSynthetic = 0;
    if (hasValidClose(candle)) counts.validRealCloseObservations++;
    else counts.droppedInvalidCloseObservations++;
  }

  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1] as Candle;
    const current = sorted[i] as Candle;

    // Synthetic wins the reason priority: it documents the key safety rule.
    if (previous.synthetic || current.synthetic) {
      counts.rejectedSyntheticTransitions++;
      counts.rejectedReturns++;
      continue;
    }
    if (current.t - previous.t !== 3600) {
      counts.rejectedNonHourlyTransitions++;
      counts.rejectedReturns++;
      continue;
    }
    if (!hasValidClose(previous) || !hasValidClose(current)) {
      counts.rejectedInvalidCloseTransitions++;
      counts.rejectedReturns++;
      continue;
    }

    const logReturn = Math.log(current.close / previous.close);
    if (!Number.isFinite(logReturn)) {
      counts.rejectedNonFiniteReturnTransitions++;
      counts.rejectedReturns++;
      continue;
    }
    returns.push(logReturn);
    counts.usedReturns++;
  }

  return { counts, returns, observedLongestSyntheticRun };
}

/** Sample variance via Welford's stable one-pass algorithm (`n - 1`). */
function sampleVariance(values: number[]): number | null {
  if (values.length < 2) return null;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < values.length; i++) {
    const x = values[i] as number;
    const delta = x - mean;
    mean += delta / (i + 1);
    m2 += delta * (x - mean);
  }
  const variance = m2 / (values.length - 1);
  // Floating-point round-off may leave an infinitesimal negative value for a
  // constant path. Mathematically zero is valid; NaN/Infinity never is.
  return Number.isFinite(variance) ? Math.max(0, variance) : null;
}

function unavailable(
  code: VolatilityUnavailableCode,
  reason: string,
  base: VolatilityBase,
): VolatilityUnavailable {
  return { status: "unavailable", code, reason, ...base };
}

/**
 * Annualised close-to-close realised volatility from canonical hourly candles.
 *
 * No fetches, no tick logic, no range generation and no price orientation live
 * here. The function is intentionally pure and deterministic: a caller gets a
 * quantitative estimate with its evidence, or an explicit unavailable result.
 */
export function calculateRealizedVolatility(series: PoolSeries): VolatilityResult {
  const scan = scanReturns(series.candles);
  const declaredTotal = series.meta.realHours + series.meta.syntheticHours;
  const observedSyntheticRatio =
    scan.counts.totalCandles === 0 ? 1 : scan.counts.syntheticCandles / scan.counts.totalCandles;
  const declaredSyntheticRatio =
    declaredTotal <= 0 ? 1 : series.meta.syntheticHours / declaredTotal;
  const syntheticRatio = Math.max(observedSyntheticRatio, declaredSyntheticRatio);
  const longestSyntheticRun = Math.max(
    scan.observedLongestSyntheticRun,
    series.meta.longestSyntheticRun,
  );

  const warnings: VolatilityWarning[] = [];
  if (series.meta.source === "fallback") warnings.push("FALLBACK_PRICE_ONLY");
  if (scan.counts.syntheticCandles > 0) warnings.push("SYNTHETIC_CANDLES_EXCLUDED");
  if (scan.counts.droppedInvalidCloseObservations > 0) {
    warnings.push("INVALID_REAL_CLOSES_DROPPED");
  }
  if (scan.counts.rejectedNonHourlyTransitions > 0) {
    warnings.push("NON_HOURLY_TRANSITIONS_EXCLUDED");
  }

  const base: VolatilityBase = {
    annualizationFactor: ANNUALIZATION_FACTOR,
    counts: scan.counts,
    quality: {
      source: series.meta.source,
      // Fallback OHLC is enough for price sigma, but has no tick/liquidity or
      // comparable volume, so consumers must never present it as full-quality.
      degraded: series.meta.source === "fallback",
      syntheticRatio,
      longestSyntheticRun,
      warnings,
    },
  };

  if (syntheticRatio >= MAX_SYNTHETIC_RATIO) {
    return unavailable(
      "EXCESSIVE_SYNTHETIC_RATIO",
      `Refusing volatility: ${(syntheticRatio * 100).toFixed(1)}% of the series is synthetic (limit < ${(MAX_SYNTHETIC_RATIO * 100).toFixed(0)}%).`,
      base,
    );
  }
  if (longestSyntheticRun > MAX_LONGEST_SYNTHETIC_RUN_HOURS) {
    return unavailable(
      "LONG_SYNTHETIC_RUN",
      `Refusing volatility: longest synthetic run is ${longestSyntheticRun}h (limit <= ${MAX_LONGEST_SYNTHETIC_RUN_HOURS}h).`,
      base,
    );
  }
  if (scan.returns.length < MIN_VALID_HOURLY_RETURNS) {
    return unavailable(
      "INSUFFICIENT_VALID_RETURNS",
      `Refusing volatility: ${scan.returns.length} valid consecutive real hourly returns (need >= ${MIN_VALID_HOURLY_RETURNS}).`,
      base,
    );
  }

  const variance = sampleVariance(scan.returns);
  if (variance === null) {
    return unavailable(
      "NUMERIC_FAILURE",
      "Refusing volatility: sample variance was non-finite after input validation.",
      base,
    );
  }
  const hourlySigma = Math.sqrt(variance);
  const annualizedSigma = hourlySigma * ANNUALIZATION_FACTOR;
  if (!Number.isFinite(hourlySigma) || !Number.isFinite(annualizedSigma)) {
    return unavailable(
      "NUMERIC_FAILURE",
      "Refusing volatility: annualised sigma was non-finite after input validation.",
      base,
    );
  }

  return {
    status: "available",
    hourlySigma,
    hourlySampleVariance: variance,
    annualizedSigma,
    ...base,
  };
}
