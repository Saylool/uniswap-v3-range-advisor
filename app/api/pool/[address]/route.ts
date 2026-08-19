/**
 * GET /api/pool/{address}?days=365&refresh=0
 *
 * Returns a `PoolSeries` as JSON.
 *
 * WIRE FORMAT NOTE: `Candle.liquidity` is a `bigint` in TypeScript and JSON has
 * no bigint, so it is serialised as a DECIMAL STRING (e.g. "123456789012345").
 * Clients must parse it back with `BigInt(candle.liquidity)`. Every other
 * numeric field is a plain JSON number.
 *
 * Uses the Web-standard `Request`/`Response` types rather than `next/server`,
 * so the module has no framework import and can be type-checked standalone.
 */

import { loadPoolSeries, clampDays, isValidAddress, normalizeAddress } from "@/lib/pipeline";
import { DataLayerError, type DataErrorCode } from "@/lib/subgraph";

// Node runtime: the pipeline uses bigint-heavy parsing and long fetches.
export const runtime = "nodejs";
/**
 * Vercel's default function duration is shorter than the subgraph phase budget
 * (25s) plus the GeckoTerminal fallback, so a cold start on a 365-day request
 * would be killed by the platform before the layer's own guards could fire —
 * turning a clean, diagnosable error into an opaque platform timeout.
 * Available maximums vary by plan; lower this if your plan caps below it.
 */
export const maxDuration = 120;
// We manage freshness with the CDN Cache-Control header below, not with Next's
// route cache — Next does not cache POST fetches in its Data Cache, and every
// subgraph call is a POST, so there would be nothing to reuse.
export const dynamic = "force-dynamic";

const CDN_CACHE_CONTROL = "public, s-maxage=3600, stale-while-revalidate=86400";
const NO_CACHE = "no-store, max-age=0";

interface ErrorBody {
  error: string;
  code: DataErrorCode;
}

function jsonResponse(body: unknown, status: number, cacheControl: string, extra: Record<string, string> = {}): Response {
  // Custom replacer: bigint -> decimal string (documented above).
  const payload = JSON.stringify(body, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return new Response(payload, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      ...extra,
    },
  });
}

function errorResponse(code: DataErrorCode, message: string, status: number): Response {
  const body: ErrorBody = { error: message, code };
  // Never cache an error: a transient upstream failure must not be pinned to
  // the CDN for an hour.
  return jsonResponse(body, status, NO_CACHE);
}

export async function GET(
  request: Request,
  context: { params: Promise<{ address: string }> },
): Promise<Response> {
  const { address: rawAddress } = await context.params;
  const address = normalizeAddress(rawAddress ?? "");

  if (!isValidAddress(address)) {
    return errorResponse(
      "BAD_REQUEST",
      `Invalid pool address. Expected a 0x-prefixed 40-hex-character Ethereum address, got "${rawAddress}".`,
      400,
    );
  }

  const url = new URL(request.url);
  const daysParam = url.searchParams.get("days");
  if (daysParam !== null && !/^\d+$/.test(daysParam.trim())) {
    return errorResponse("BAD_REQUEST", `Invalid "days" parameter: must be an integer 1..365.`, 400);
  }
  const days = clampDays(daysParam ?? 365);
  const refreshParam = url.searchParams.get("refresh");
  const refresh = refreshParam === "1" || refreshParam === "true";

  try {
    const { series, diagnostics } = await loadPoolSeries(address, {
      days,
      refresh,
      signal: request.signal,
    });

    return jsonResponse(series, 200, refresh ? NO_CACHE : CDN_CACHE_CONTROL, {
      "x-data-source": series.meta.source,
      "x-data-cache": diagnostics.cacheHit ? "hit" : "miss",
      "x-orientation-inverted": String(series.meta.orientation.inverted),
    });
  } catch (err) {
    if (err instanceof DataLayerError) {
      // Log the full detail server-side; the client gets the message only,
      // never a stack trace.
      console.error(`[api/pool] ${err.code} for ${address}: ${err.message}`);
      return errorResponse(err.code, err.message, err.status);
    }
    console.error(`[api/pool] unhandled error for ${address}:`, err);
    return errorResponse(
      "INTERNAL",
      "Internal error while building the pool series. See server logs.",
      500,
    );
  }
}
