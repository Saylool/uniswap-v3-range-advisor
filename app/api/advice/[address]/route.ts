/** GET /api/advice/{address}?days=365&refresh=0 — read-only demo advice. */

import { loadPoolAdvice } from "@/lib/advisor";
import { isValidAddress, normalizeAddress } from "@/lib/pipeline";
import { DataLayerError, type DataErrorCode } from "@/lib/subgraph";

export const runtime = "nodejs";
export const maxDuration = 120;
export const dynamic = "force-dynamic";

const NO_CACHE = "no-store, max-age=0";

interface ErrorBody {
  error: string;
  code: DataErrorCode;
}

function jsonResponse(body: unknown, status: number): Response {
  const payload = JSON.stringify(body, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  return new Response(payload, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": NO_CACHE },
  });
}

function errorResponse(code: DataErrorCode, error: string, status: number): Response {
  return jsonResponse({ error, code } satisfies ErrorBody, status);
}

function parseAdviceDays(value: string | null): number | null {
  if (value === null) return 365;
  if (!/^\d+$/.test(value.trim())) return null;
  const days = Number(value);
  return Number.isSafeInteger(days) && days >= 90 && days <= 365 ? days : null;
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
  const days = parseAdviceDays(url.searchParams.get("days"));
  if (days === null) {
    return errorResponse("BAD_REQUEST", 'Invalid "days" parameter: must be an integer 90..365.', 400);
  }
  const refreshValue = url.searchParams.get("refresh");
  const refresh = refreshValue === "1" || refreshValue === "true";

  try {
    const advice = await loadPoolAdvice(address, { days, refresh, signal: request.signal });
    return jsonResponse(advice, 200);
  } catch (err) {
    if (err instanceof DataLayerError) {
      // DataLayerError scrubs the configured key before it reaches route logs.
      console.error(`[api/advice] ${err.code} for ${address}: ${err.message}`);
      return errorResponse(err.code, err.message, err.status);
    }
    // Do not echo arbitrary upstream exceptions: request/config details can be
    // present in them. The browser only needs the structured generic failure.
    console.error(`[api/advice] unhandled failure for ${address}`);
    return errorResponse("INTERNAL", "Internal error while building pool advice. See server logs.", 500);
  }
}
