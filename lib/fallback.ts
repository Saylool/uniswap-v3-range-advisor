/**
 * GeckoTerminal OHLCV fallback.
 *
 * PURPOSE AND LIMITS
 * ------------------
 * This exists so a live demo keeps showing *something* when the subgraph
 * rate-limits, errors or is thin. It is strictly degraded data and must never
 * masquerade as the real thing:
 *
 *   - no `tick`      -> orientation cannot be tick-calibrated here
 *   - no `liquidity` -> set to 0n; fee-share estimation is impossible
 *   - no trustworthy `volumeUSD` in our units -> forced to 0 so that
 *     downstream `volumeUSD * feeTier / 1e6` cannot silently invent fees
 *
 * Callers see `meta.source === "fallback"` and must degrade the UI
 * accordingly. TODO(step-2): refuse to render fee/APR figures for this source.
 */

import { fillHourlyGaps, assertCandleInvariants, type AssemblyResult } from "./normalize";
import { DataLayerError, HOUR } from "./subgraph";
import type { OrientationMemo } from "./cache";
import type { Candle, Orientation, PoolMeta } from "./types";

const GECKO_BASE = "https://api.geckoterminal.com/api/v2";
const GECKO_NETWORK = "eth"; // Ethereum mainnet
const GECKO_PAGE_LIMIT = 1000; // hard API maximum
const GECKO_MAX_PAGES = 12; // 12 * 1000 hours > 365 days
const GECKO_TIMEOUT_MS = 10_000;
const GECKO_PAGE_DELAY_MS = 250; // be polite to a free public API
const GECKO_MAX_ATTEMPTS = 3;
const GECKO_MAX_BACKOFF_MS = 5_000;

export const FALLBACK_LIMITATIONS =
  "Fallback source (GeckoTerminal): price only. liquidity=0, volumeUSD=0, tick=null — fee and fee-share estimation are UNAVAILABLE for this series.";

interface GeckoOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<Array<number | string>>;
    };
  };
  meta?: {
    base?: { address?: string; symbol?: string };
    quote?: { address?: string; symbol?: string };
  };
}

export interface FallbackResult extends AssemblyResult {
  orientation: Orientation;
  /** Whether GeckoTerminal's returned prices had to be inverted to reach canonical. */
  sourceInverted: boolean;
  /** How the direction above was decided — for logs and the sanity report. */
  directionBasis: "reference-price" | "gecko-meta" | "requested-token" | "cached-orientation";
  limitations: string;
}

/**
 * One GeckoTerminal request, with bounded retries.
 *
 * 429 is retried deliberately: this whole module exists to keep the app alive
 * when the *primary* source rate-limits, so giving up on the first rate-limit
 * from the backup source would defeat the point. Backoff is longer for 429
 * than for a server error, and the attempt count stays small so a route with a
 * request budget cannot stall behind it.
 */
async function geckoFetch(
  url: string,
  timeoutMs: number,
  attempts = GECKO_MAX_ATTEMPTS,
): Promise<GeckoOhlcvResponse> {
  let lastError: DataLayerError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json;version=20230302" },
        signal: controller.signal,
        cache: "no-store",
      });

      if (res.ok) return (await res.json()) as GeckoOhlcvResponse;

      const body = (await res.text().catch(() => "")).slice(0, 200);
      lastError = new DataLayerError(
        "FALLBACK_ERROR",
        `GeckoTerminal HTTP ${res.status}${body ? `: ${body}` : ""}`,
      );
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === attempts) throw lastError;

      // Honour Retry-After when the API sends one, else back off progressively.
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, GECKO_MAX_BACKOFF_MS)
        : Math.min((res.status === 429 ? 2000 : 500) * attempt, GECKO_MAX_BACKOFF_MS);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch (err) {
      if (err instanceof DataLayerError) {
        if (err === lastError && attempt < attempts) continue;
        throw err;
      }
      if (err instanceof Error && err.name === "AbortError") {
        lastError = new DataLayerError(
          "FALLBACK_ERROR",
          `GeckoTerminal request timed out after ${timeoutMs}ms.`,
          504,
        );
      } else {
        lastError = new DataLayerError(
          "FALLBACK_ERROR",
          `GeckoTerminal request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (attempt === attempts) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new DataLayerError("FALLBACK_ERROR", "GeckoTerminal request failed.");
}

interface RawGeckoRow {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

function parseRows(payload: GeckoOhlcvResponse): { rows: RawGeckoRow[]; dropped: number } {
  const list = payload.data?.attributes?.ohlcv_list ?? [];
  const rows: RawGeckoRow[] = [];
  let dropped = 0;
  for (const entry of list) {
    if (!Array.isArray(entry) || entry.length < 5) {
      dropped++;
      continue;
    }
    const t = Math.floor(Number(entry[0]) / HOUR) * HOUR;
    const open = Number(entry[1]);
    const high = Number(entry[2]);
    const low = Number(entry[3]);
    const close = Number(entry[4]);
    if (![t, open, high, low, close].every((v) => Number.isFinite(v))) {
      dropped++;
      continue;
    }
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) {
      dropped++;
      continue;
    }
    rows.push({ t, open, high, low, close });
  }
  return { rows, dropped };
}

export interface FallbackOptions {
  pool: PoolMeta;
  days: number;
  now?: number;
  /** Last tick-calibrated orientation for this pool, if we ever had one. */
  memo?: OrientationMemo | undefined;
  /** Canonical price to sanity-check direction against, when available. */
  referencePrice?: number | null;
  timeoutMs?: number;
}

/**
 * Fetch hourly OHLCV from GeckoTerminal and return a canonical-orientation series.
 *
 * We ask for `currency=token&token=<token0>` — GeckoTerminal then denominates
 * token0 in the *other* pool token, which is exactly our canonical convention
 * (token1 per token0). We still verify the direction rather than trusting it,
 * because a silently inverted fallback is the same catastrophic bug the
 * subgraph path guards against.
 */
export async function fetchFallbackSeries(options: FallbackOptions): Promise<FallbackResult> {
  const { pool } = options;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const timeoutMs = options.timeoutMs ?? GECKO_TIMEOUT_MS;
  const startTs = now - options.days * 24 * HOUR;

  const rowsByHour = new Map<number, RawGeckoRow>();
  let droppedRows = 0;
  let before = now;
  let meta: GeckoOhlcvResponse["meta"];

  for (let page = 0; page < GECKO_MAX_PAGES; page++) {
    const url =
      `${GECKO_BASE}/networks/${GECKO_NETWORK}/pools/${pool.address}/ohlcv/hour` +
      `?aggregate=1&limit=${GECKO_PAGE_LIMIT}&before_timestamp=${before}` +
      `&currency=token&token=${pool.token0.address}`;

    const payload = await geckoFetch(url, timeoutMs);
    meta = payload.meta ?? meta;
    const parsed = parseRows(payload);
    droppedRows += parsed.dropped;
    const rows = parsed.rows;
    if (rows.length === 0) break;

    let oldest = before;
    for (const row of rows) {
      if (row.t < startTs) continue;
      rowsByHour.set(row.t, row);
      if (row.t < oldest) oldest = row.t;
    }

    // GeckoTerminal returns newest-first; walk the window backwards.
    const pageOldest = Math.min(...rows.map((r) => r.t));
    if (!Number.isFinite(pageOldest) || pageOldest >= before) break;
    before = pageOldest;
    if (pageOldest <= startTs) break;
    if (rows.length < GECKO_PAGE_LIMIT) break;
    await new Promise((resolve) => setTimeout(resolve, GECKO_PAGE_DELAY_MS));
  }

  if (rowsByHour.size === 0) {
    throw new DataLayerError(
      "FALLBACK_ERROR",
      `GeckoTerminal returned no hourly candles for pool ${pool.address}.`,
    );
  }

  const sorted = [...rowsByHour.values()].sort((a, b) => a.t - b.t);
  const latest = sorted[sorted.length - 1] as RawGeckoRow;

  // ---- direction, in order of decreasing trustworthiness ------------------
  const reference = options.referencePrice ?? options.memo?.referencePrice ?? null;
  let sourceInverted = false;
  let directionBasis: FallbackResult["directionBasis"] = "requested-token";

  if (reference !== null && Number.isFinite(reference) && reference > 0) {
    // Magnitude test in log space against a known canonical price. Prices move,
    // so this only needs to distinguish "same ballpark" from "reciprocal".
    const direct = Math.abs(Math.log(latest.close / reference));
    const flipped = Math.abs(Math.log(1 / latest.close / reference));
    sourceInverted = flipped < direct;
    directionBasis = "reference-price";
  } else {
    const baseAddr = meta?.base?.address?.toLowerCase();
    if (baseAddr === pool.token0.address) {
      sourceInverted = false;
      directionBasis = "gecko-meta";
    } else if (baseAddr === pool.token1.address) {
      // The API answered in token0-per-token1; flip to canonical.
      sourceInverted = true;
      directionBasis = "gecko-meta";
    } else if (options.memo !== undefined) {
      sourceInverted = options.memo.orientation.inverted;
      directionBasis = "cached-orientation";
    }
  }

  const candles: Candle[] = sorted.map((row) => {
    // Same reciprocal rule as normalize.ts: inverting swaps high and low.
    const candle: Candle = {
      t: row.t,
      open: sourceInverted ? 1 / row.open : row.open,
      high: sourceInverted ? 1 / row.low : row.high,
      low: sourceInverted ? 1 / row.high : row.low,
      close: sourceInverted ? 1 / row.close : row.close,
      tick: null, // GeckoTerminal has no tick — this is why we cannot calibrate
      volumeUSD: 0, // deliberately zeroed: not comparable to subgraph volume
      tvlUSD: 0,
      liquidity: 0n, // no liquidity data => fee-share estimation unavailable
      synthetic: false,
    };
    assertCandleInvariants(candle, "fetchFallbackSeries");
    return candle;
  });

  const assembled = fillHourlyGaps(candles);

  /**
   * Orientation reporting for a tick-less source.
   *
   * If we have previously tick-calibrated this pool, that memo is the last
   * known good answer and we report it. Otherwise we report what we used, with
   * `confident: false` — never a fabricated confident verdict.
   */
  const orientation: Orientation =
    options.memo !== undefined
      ? { ...options.memo.orientation }
      : {
          inverted: sourceInverted,
          // Neither signal can run without a tick: samples/movementSamples of 0
          // are the marker that `residual` and `correlation` mean nothing here.
          residual: 0,
          correlation: null,
          movementSamples: 0,
          samples: 0,
          confident: false,
          method: "residual",
        };

  console.warn(
    `[datalayer] serving FALLBACK data for pool ${pool.address} (direction basis: ${directionBasis}). ${FALLBACK_LIMITATIONS}`,
  );

  return {
    candles: assembled.candles,
    stats: {
      realHours: assembled.stats.realHours,
      syntheticHours: assembled.stats.syntheticHours,
      longestSyntheticRun: assembled.stats.longestSyntheticRun,
      // GeckoTerminal rows are never OHLC-repaired: we drop malformed entries
      // rather than widen them, so a repair count would be a lie.
      repairedRows: 0,
      droppedRows,
    },
    orientation,
    sourceInverted,
    directionBasis,
    limitations: FALLBACK_LIMITATIONS,
  };
}
