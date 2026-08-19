/**
 * Walk-forward price-behaviour backtest for the fixed Stage 2B range matrix.
 *
 * It deliberately measures only whether price stayed inside a mechanically
 * generated range. Fees, liquidity share, impermanent loss and strategy
 * selection are intentionally absent: each requires assumptions that would
 * obscure this stage's strict no-look-ahead price validation.
 */

import {
  RANGE_BAND_TEMPLATES,
  generateVolatilityRanges,
  type RangeBand,
  type RangeBandTemplate,
} from "./ranges";
import { calculateRealizedVolatility } from "./volatility";
import type { Candle, PoolSeries } from "./types";

/** A completed 30-day history window, expressed as 720 hourly candles. */
export const BACKTEST_LOOKBACK_HOURS = 30 * 24;
/** One anchor per completed day keeps overlapping-horizon samples deterministic. */
export const BACKTEST_ANCHOR_INTERVAL_HOURS = 24;
export const BACKTEST_HOUR_SECONDS = 3600;

export type BacktestWarning =
  | "FALLBACK_PRICE_ONLY"
  | "REPAIRED_OHLC_MAY_OVERSTATE_BREACHES";

export type BacktestSkipReason =
  | "INSUFFICIENT_HISTORY"
  | "NON_CONTIGUOUS_HISTORY"
  | "VOLATILITY_UNAVAILABLE"
  | "RANGE_UNAVAILABLE"
  | "INSUFFICIENT_FUTURE"
  | "NON_CONTIGUOUS_FUTURE";

export type BacktestUnavailableCode = "INSUFFICIENT_SERIES" | "INVALID_SERIES" | "NO_EVALUABLE_ANCHORS";

export interface BacktestQuality {
  degraded: boolean;
  /** Raw-row repairs are retained; widened highs/lows can conservatively add breaches. */
  repairedRows: number;
  warnings: BacktestWarning[];
}

export interface EvaluationCounts {
  /** Requested length for this band: horizonDays * 24. */
  expectedHours: number;
  /** Real candles whose complete OHLC is finite, positive and internally ordered. */
  realHours: number;
  /** Gap-filled candles; never counted as in range. */
  syntheticHours: number;
  /** Non-synthetic candles with unusable OHLC; also excluded from price metrics. */
  unknownHours: number;
  closeInRangeHours: number;
  boundaryBreachHours: number;
  lowerBoundaryBreaches: number;
  upperBoundaryBreaches: number;
}

export interface EvaluatedBandAnchor {
  status: "evaluated";
  anchorTimestamp: number;
  centerPrice: number;
  band: RangeBand;
  counts: EvaluationCounts;
  /** Null when the horizon has no usable real close observations. */
  closeInRangeRatio: number | null;
  /** Null when every evaluation hour was synthetic or unusable. */
  completedWithoutBreach: boolean | null;
  /** First real OHLC breach, or null when none was observed. */
  firstBreachTimestamp: number | null;
  /** Duration from anchor to first breach, or null when none was observed. */
  firstBreachHours: number | null;
  /** Null when the horizon's final candle was synthetic or had unusable OHLC. */
  endCloseInRange: boolean | null;
}

export interface SkippedBandAnchor {
  status: "skipped";
  anchorTimestamp: number;
  band: RangeBandTemplate;
  reason: BacktestSkipReason;
}

export type BandAnchorResult = EvaluatedBandAnchor | SkippedBandAnchor;

export interface BandBacktestAggregate extends RangeBandTemplate {
  evaluatedAnchors: number;
  /** Evaluated anchors with at least one real complete OHLC observation. */
  observedMetricAnchors: number;
  skippedAnchors: number;
  skippedByReason: Record<BacktestSkipReason, number>;
  averageCloseInRangeRatio: number | null;
  breachFreeHorizonRatio: number | null;
  medianFirstBreachHours: number | null;
  evaluationHours: number;
  realHours: number;
  syntheticHours: number;
  unknownHours: number;
  /** `(syntheticHours + unknownHours) / evaluationHours`, or null if none ran. */
  syntheticOrUnknownRatio: number | null;
  warnings: BacktestWarning[];
}

export interface BacktestAvailable {
  status: "available";
  lookbackHours: number;
  anchorIntervalHours: number;
  quality: BacktestQuality;
  observations: BandAnchorResult[];
  aggregates: BandBacktestAggregate[];
}

export interface BacktestUnavailable {
  status: "unavailable";
  code: BacktestUnavailableCode;
  reason: string;
  lookbackHours: number;
  anchorIntervalHours: number;
  quality: BacktestQuality;
  observations: BandAnchorResult[];
  aggregates: BandBacktestAggregate[];
}

export type BacktestResult = BacktestAvailable | BacktestUnavailable;

interface AggregateState {
  aggregate: BandBacktestAggregate;
  closeRatios: number[];
  breachFree: boolean[];
  firstBreachHours: number[];
}

function validOhlc(candle: Candle): boolean {
  return (
    Number.isFinite(candle.open) && candle.open > 0 &&
    Number.isFinite(candle.high) && candle.high > 0 &&
    Number.isFinite(candle.low) && candle.low > 0 &&
    Number.isFinite(candle.close) && candle.close > 0 &&
    candle.high >= Math.max(candle.open, candle.close) &&
    candle.low <= Math.min(candle.open, candle.close) &&
    candle.high >= candle.low
  );
}

function longestSyntheticRun(candles: Candle[]): number {
  let longest = 0;
  let current = 0;
  for (const candle of candles) {
    if (candle.synthetic) {
      current++;
      longest = Math.max(longest, current);
    } else current = 0;
  }
  return longest;
}

/** Metadata must describe the historical slice, never the full future series. */
function historySlice(series: PoolSeries, candles: Candle[]): PoolSeries {
  const syntheticHours = candles.filter((candle) => candle.synthetic).length;
  return {
    ...series,
    candles,
    meta: {
      ...series.meta,
      realHours: candles.length - syntheticHours,
      syntheticHours,
      longestSyntheticRun: longestSyntheticRun(candles),
    },
  };
}

function isContiguous(candles: Candle[], expectedStart: number): boolean {
  return candles.every((candle, index) => candle.t === expectedStart + index * BACKTEST_HOUR_SECONDS);
}

function qualityFor(series: PoolSeries): BacktestQuality {
  const warnings: BacktestWarning[] = [];
  if (series.meta.source === "fallback") warnings.push("FALLBACK_PRICE_ONLY");
  // We retain repaired rows instead of hiding them. Their widened high/low can
  // make OHLC boundary breaches conservative, which a later strategy layer may
  // choose to gate on but must never unknowingly treat as raw market evidence.
  if (series.meta.repairedRows > 0) warnings.push("REPAIRED_OHLC_MAY_OVERSTATE_BREACHES");
  return { degraded: series.meta.source === "fallback", repairedRows: series.meta.repairedRows, warnings };
}

function emptySkips(): Record<BacktestSkipReason, number> {
  return {
    INSUFFICIENT_HISTORY: 0,
    NON_CONTIGUOUS_HISTORY: 0,
    VOLATILITY_UNAVAILABLE: 0,
    RANGE_UNAVAILABLE: 0,
    INSUFFICIENT_FUTURE: 0,
    NON_CONTIGUOUS_FUTURE: 0,
  };
}

function aggregateStates(quality: BacktestQuality): Map<number, AggregateState> {
  return new Map(
    RANGE_BAND_TEMPLATES.map((template) => [
      template.rank,
      {
        aggregate: {
          ...template,
          evaluatedAnchors: 0,
          observedMetricAnchors: 0,
          skippedAnchors: 0,
          skippedByReason: emptySkips(),
          averageCloseInRangeRatio: null,
          breachFreeHorizonRatio: null,
          medianFirstBreachHours: null,
          evaluationHours: 0,
          realHours: 0,
          syntheticHours: 0,
          unknownHours: 0,
          syntheticOrUnknownRatio: null,
          warnings: [...quality.warnings],
        },
        closeRatios: [],
        breachFree: [],
        firstBreachHours: [],
      },
    ]),
  );
}

function addSkip(
  states: Map<number, AggregateState>,
  observations: BandAnchorResult[],
  anchorTimestamp: number,
  reason: BacktestSkipReason,
): void {
  for (const template of RANGE_BAND_TEMPLATES) {
    const state = states.get(template.rank);
    if (state === undefined) continue;
    state.aggregate.skippedAnchors++;
    state.aggregate.skippedByReason[reason]++;
    observations.push({ status: "skipped", anchorTimestamp, band: template, reason });
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const right = sorted[middle];
  if (right === undefined) return null;
  if (sorted.length % 2 === 1) return right;
  const left = sorted[middle - 1];
  return left === undefined ? null : (left + right) / 2;
}

function finaliseAggregates(states: Map<number, AggregateState>): BandBacktestAggregate[] {
  return RANGE_BAND_TEMPLATES.map((template) => {
    const state = states.get(template.rank);
    if (state === undefined) throw new Error("Backtest aggregate template invariant failed.");
    const { aggregate, closeRatios, breachFree, firstBreachHours } = state;
    aggregate.averageCloseInRangeRatio =
      closeRatios.length === 0 ? null : closeRatios.reduce((sum, value) => sum + value, 0) / closeRatios.length;
    aggregate.breachFreeHorizonRatio =
      breachFree.length === 0 ? null : breachFree.filter(Boolean).length / breachFree.length;
    aggregate.medianFirstBreachHours = median(firstBreachHours);
    aggregate.syntheticOrUnknownRatio =
      aggregate.evaluationHours === 0
        ? null
        : (aggregate.syntheticHours + aggregate.unknownHours) / aggregate.evaluationHours;
    return aggregate;
  });
}

function evaluateBand(
  anchorTimestamp: number,
  band: RangeBand,
  candles: Candle[],
): EvaluatedBandAnchor {
  const counts: EvaluationCounts = {
    expectedHours: band.horizonDays * 24,
    realHours: 0,
    syntheticHours: 0,
    unknownHours: 0,
    closeInRangeHours: 0,
    boundaryBreachHours: 0,
    lowerBoundaryBreaches: 0,
    upperBoundaryBreaches: 0,
  };
  let firstBreachTimestamp: number | null = null;

  for (const candle of candles) {
    if (candle.synthetic) {
      counts.syntheticHours++;
      continue;
    }
    if (!validOhlc(candle)) {
      counts.unknownHours++;
      continue;
    }
    counts.realHours++;
    const closeInRange =
      candle.close >= band.snappedPrices.lower && candle.close <= band.snappedPrices.upper;
    if (closeInRange) counts.closeInRangeHours++;

    const lowerBreach = candle.low < band.snappedPrices.lower;
    const upperBreach = candle.high > band.snappedPrices.upper;
    if (lowerBreach) counts.lowerBoundaryBreaches++;
    if (upperBreach) counts.upperBoundaryBreaches++;
    if (lowerBreach || upperBreach) {
      counts.boundaryBreachHours++;
      if (firstBreachTimestamp === null) firstBreachTimestamp = candle.t;
    }
  }

  const ending = candles[candles.length - 1];
  const endCloseInRange =
    ending !== undefined && !ending.synthetic && validOhlc(ending)
      ? ending.close >= band.snappedPrices.lower && ending.close <= band.snappedPrices.upper
      : null;
  const closeInRangeRatio = counts.realHours === 0 ? null : counts.closeInRangeHours / counts.realHours;

  return {
    status: "evaluated",
    anchorTimestamp,
    centerPrice: band.centerPrice,
    band,
    counts,
    closeInRangeRatio,
    completedWithoutBreach: counts.realHours === 0 ? null : counts.boundaryBreachHours === 0,
    firstBreachTimestamp,
    firstBreachHours:
      firstBreachTimestamp === null ? null : (firstBreachTimestamp - anchorTimestamp) / BACKTEST_HOUR_SECONDS,
    endCloseInRange,
  };
}

function recordEvaluation(state: AggregateState, result: EvaluatedBandAnchor): void {
  const aggregate = state.aggregate;
  aggregate.evaluatedAnchors++;
  aggregate.evaluationHours += result.counts.expectedHours;
  aggregate.realHours += result.counts.realHours;
  aggregate.syntheticHours += result.counts.syntheticHours;
  aggregate.unknownHours += result.counts.unknownHours;
  if (result.closeInRangeRatio !== null) {
    aggregate.observedMetricAnchors++;
    state.closeRatios.push(result.closeInRangeRatio);
  }
  if (result.completedWithoutBreach !== null) state.breachFree.push(result.completedWithoutBreach);
  if (result.firstBreachHours !== null) state.firstBreachHours.push(result.firstBreachHours);
}

function unavailable(
  code: BacktestUnavailableCode,
  reason: string,
  quality: BacktestQuality,
  observations: BandAnchorResult[],
  aggregates: BandBacktestAggregate[],
): BacktestUnavailable {
  return {
    status: "unavailable",
    code,
    reason,
    lookbackHours: BACKTEST_LOOKBACK_HOURS,
    anchorIntervalHours: BACKTEST_ANCHOR_INTERVAL_HOURS,
    quality,
    observations,
    aggregates,
  };
}

/**
 * Backtest the nine ranges with strict walk-forward information boundaries.
 *
 * At anchor i, history is exactly `candles[i - 720 .. i)`, so neither sigma
 * nor range centre can see candle i or later. Evaluation starts at candle i
 * and runs for the particular band's own horizon. All formulas remain inside
 * `calculateRealizedVolatility` and `generateVolatilityRanges`.
 */
export function backtestVolatilityRanges(series: PoolSeries): BacktestResult {
  const quality = qualityFor(series);
  const states = aggregateStates(quality);
  const observations: BandAnchorResult[] = [];
  const candles = [...series.candles].sort((a, b) => a.t - b.t);

  if (candles.some((candle) => !Number.isFinite(candle.t))) {
    return unavailable(
      "INVALID_SERIES",
      "Cannot backtest: series contains a non-finite candle timestamp.",
      quality,
      observations,
      finaliseAggregates(states),
    );
  }
  if (candles.length === 0) {
    return unavailable(
      "INSUFFICIENT_SERIES",
      "Cannot backtest: the series has no candles.",
      quality,
      observations,
      finaliseAggregates(states),
    );
  }

  for (let anchorIndex = 0; anchorIndex < candles.length; anchorIndex += BACKTEST_ANCHOR_INTERVAL_HOURS) {
    const anchor = candles[anchorIndex];
    if (anchor === undefined) continue;
    const history = candles.slice(Math.max(0, anchorIndex - BACKTEST_LOOKBACK_HOURS), anchorIndex);
    if (history.length < BACKTEST_LOOKBACK_HOURS) {
      addSkip(states, observations, anchor.t, "INSUFFICIENT_HISTORY");
      continue;
    }
    if (!isContiguous(history, anchor.t - BACKTEST_LOOKBACK_HOURS * BACKTEST_HOUR_SECONDS)) {
      addSkip(states, observations, anchor.t, "NON_CONTIGUOUS_HISTORY");
      continue;
    }

    const volatility = calculateRealizedVolatility(historySlice(series, history));
    if (volatility.status !== "available") {
      addSkip(states, observations, anchor.t, "VOLATILITY_UNAVAILABLE");
      continue;
    }
    const ranges = generateVolatilityRanges(historySlice(series, history), volatility);
    if (ranges.status !== "available") {
      addSkip(states, observations, anchor.t, "RANGE_UNAVAILABLE");
      continue;
    }

    for (const band of ranges.bands) {
      const hours = band.horizonDays * 24;
      const future = candles.slice(anchorIndex, anchorIndex + hours);
      if (future.length < hours) {
        const state = states.get(band.rank);
        if (state !== undefined) {
          state.aggregate.skippedAnchors++;
          state.aggregate.skippedByReason.INSUFFICIENT_FUTURE++;
        }
        observations.push({ status: "skipped", anchorTimestamp: anchor.t, band: templateFor(band), reason: "INSUFFICIENT_FUTURE" });
        continue;
      }
      if (!isContiguous(future, anchor.t)) {
        const state = states.get(band.rank);
        if (state !== undefined) {
          state.aggregate.skippedAnchors++;
          state.aggregate.skippedByReason.NON_CONTIGUOUS_FUTURE++;
        }
        observations.push({ status: "skipped", anchorTimestamp: anchor.t, band: templateFor(band), reason: "NON_CONTIGUOUS_FUTURE" });
        continue;
      }
      const evaluated = evaluateBand(anchor.t, band, future);
      const state = states.get(band.rank);
      if (state !== undefined) recordEvaluation(state, evaluated);
      observations.push(evaluated);
    }
  }

  const aggregates = finaliseAggregates(states);
  const evaluated = aggregates.reduce((sum, aggregate) => sum + aggregate.evaluatedAnchors, 0);
  if (evaluated === 0) {
    return unavailable(
      "NO_EVALUABLE_ANCHORS",
      "Cannot backtest: no anchor had a usable 720-hour history, available volatility/range, and sufficient contiguous future for any band.",
      quality,
      observations,
      aggregates,
    );
  }
  return {
    status: "available",
    lookbackHours: BACKTEST_LOOKBACK_HOURS,
    anchorIntervalHours: BACKTEST_ANCHOR_INTERVAL_HOURS,
    quality,
    observations,
    aggregates,
  };
}

function templateFor(band: RangeBand): RangeBandTemplate {
  const template = RANGE_BAND_TEMPLATES.find((candidate) => candidate.rank === band.rank);
  if (template === undefined) throw new Error(`Unknown range rank ${band.rank}.`);
  return template;
}
