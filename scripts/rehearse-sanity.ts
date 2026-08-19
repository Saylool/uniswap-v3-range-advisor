#!/usr/bin/env tsx
/**
 * Dress rehearsal for `npm run sanity`, against a simulated subgraph.
 *
 *   npm run rehearse
 *
 * Runs the real sanity-check script end to end without an API key, so the
 * acceptance report can be verified before credentials exist. Serves BOTH
 * default pools:
 *
 *   - ETH/USDC 0.05% over 365 days, reported INVERTED (close = USD per ETH),
 *     with gaps — the case the flip logic must catch.
 *   - DAI/USDC 0.01% over 365 days, a tight peg reported DIRECT — the case the
 *     level residual cannot decide and co-movement must.
 *
 * The simulated feed is generated from a tick path, exactly as the fixtures
 * are: the tick is the truth and the price fields are derived from it.
 */

import { priceFromTick, tickFromPrice } from "../lib/types";

const HOUR = 3600;
const NOW = Math.floor(Date.now() / 1000);
const END = Math.floor(NOW / HOUR) * HOUR;
const START = END - 365 * 24 * HOUR;

process.env.THEGRAPH_API_KEY = "rehearsal-key";
process.env.UNISWAP_V3_SUBGRAPH_ID = "rehearsal-subgraph";

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface SimPool {
  address: string;
  feeTier: string;
  token0: { id: string; symbol: string; decimals: string };
  token1: { id: string; symbol: string; decimals: string };
  createdAtTimestamp: string;
  reportInverted: boolean;
  rows: Map<number, Record<string, string>>;
  lastTick: number;
}

/**
 * Build one simulated pool.
 *
 * `reportInverted` decides which of the two possible directions the simulated
 * subgraph reports in — the layer is not told, and has to work it out.
 */
function buildPool(opts: {
  address: string;
  feeTier: string;
  token0: { id: string; symbol: string; decimals: string };
  token1: { id: string; symbol: string; decimals: string };
  reportInverted: boolean;
  canonicalPriceAt: (i: number) => number;
  skip?: (i: number) => boolean;
  seed: number;
}): SimPool {
  const dec0 = Number(opts.token0.decimals);
  const dec1 = Number(opts.token1.decimals);
  const jitter = lcg(opts.seed);
  const rows = new Map<number, Record<string, string>>();
  let lastTick = 0;

  for (let t = START + HOUR, i = 0; t <= END; t += HOUR, i++) {
    if (opts.skip?.(i) === true) continue;
    const tick = Math.round(tickFromPrice(opts.canonicalPriceAt(i), dec0, dec1));
    const canonical = priceFromTick(tick, dec0, dec1) * (1 + (jitter() - 0.5) * 6e-5);
    lastTick = tick;

    // The source reports high/low consistently in ITS OWN direction; the layer
    // is what has to swap them when it inverts.
    const close = opts.reportInverted ? 1 / canonical : canonical;
    const spread = 0.0015;
    const hi = close * (1 + spread);
    const lo = close * (1 - spread);
    rows.set(t, {
      periodStartUnix: String(t),
      open: String(close * 0.9995),
      high: String(hi),
      low: String(lo),
      close: String(close),
      tick: String(tick),
      volumeUSD: String(2e7 + 1e7 * Math.sin(i / 11)),
      tvlUSD: "180000000",
      liquidity: "22773065490833950336",
    });
  }
  return { ...opts, createdAtTimestamp: "1620250931", rows, lastTick };
}

// ETH/USDC 0.05% — token0 = USDC (6), token1 = WETH (18); reported INVERTED.
const ethWalk = lcg(5);
let usdPerEth = 1400;
const ethPrices: number[] = [];
for (let i = 0; i < 365 * 24 + 2; i++) {
  usdPerEth *= 1 + (ethWalk() - 0.5) * 0.012 + 0.00006;
  ethPrices.push(1 / usdPerEth);
}

// DAI/USDC 0.01% — token0 = DAI (18), token1 = USDC (6); reported DIRECT.
const pegWalk = lcg(99);
let offsetTicks = 0;
const pegPrices: number[] = [];
for (let i = 0; i < 365 * 24 + 2; i++) {
  offsetTicks += (pegWalk() - 0.5) * 2 - 0.9 * offsetTicks;
  pegPrices.push(Math.exp(offsetTicks * 1e-4));
}

const POOLS: SimPool[] = [
  buildPool({
    address: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
    feeTier: "500",
    token0: { id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: "6" },
    token1: { id: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", decimals: "18" },
    reportInverted: true,
    canonicalPriceAt: (i) => ethPrices[i] as number,
    // ~4% of hours inactive, plus one long quiet stretch.
    skip: (i) => i % 25 === 7 || (i > 3000 && i < 3040),
    seed: 21,
  }),
  buildPool({
    address: "0x5777d92f208679db4b9778590fa3cab3ac9e2168",
    feeTier: "100",
    token0: { id: "0x6b175474e89094c44da98b954eedeac495271d0f", symbol: "DAI", decimals: "18" },
    token1: { id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: "6" },
    reportInverted: false,
    canonicalPriceAt: (i) => pegPrices[i] as number,
    skip: (i) => i % 31 === 5,
    seed: 33,
  }),
];

for (const p of POOLS) {
  console.log(
    `[rehearsal] ${p.token0.symbol}/${p.token1.symbol}: ${p.rows.size} rows over 365 days, reported ${
      p.reportInverted ? "INVERTED" : "DIRECT"
    }`,
  );
}
console.log();

let hourRequests = 0;
globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as {
    query: string;
    variables: {
      id?: string;
      pool?: string;
      wStart?: number;
      wEnd?: number;
      cursor?: number;
      end?: number;
      first: number;
    };
  };
  const v = body.variables;
  // The metadata query keys on $id; the hour-data queries key on $pool.
  const pool = POOLS.find((p) => p.address === (v.pool ?? v.id));

  if (body.query.includes("NewestPoolHour")) {
    // Freshness preflight: newest indexed hour, descending.
    hourRequests++;
    const newest =
      pool === undefined ? [] : [...pool.rows.entries()].sort((a, b) => b[0] - a[0]).slice(0, 1).map(([, r]) => r);
    return new Response(JSON.stringify({ data: { poolHourDatas: newest } }), { status: 200 });
  }

  if (body.query.includes("poolHourDatas")) {
    hourRequests++;
    const rows =
      pool === undefined
        ? []
        : [...pool.rows.entries()]
            .filter(([t]) =>
              v.wStart !== undefined
                ? t >= (v.wStart as number) && t < (v.wEnd as number)
                : t > (v.cursor as number) && t < (v.end as number),
            )
            .sort((a, b) => a[0] - b[0])
            .slice(0, v.first)
            .map(([, r]) => r);
    return new Response(JSON.stringify({ data: { poolHourDatas: rows } }), { status: 200 });
  }

  return new Response(
    JSON.stringify({
      data:
        pool === undefined
          ? { pool: null }
          : {
              pool: {
                id: pool.address,
                feeTier: pool.feeTier,
                tick: String(pool.lastTick),
                createdAtTimestamp: pool.createdAtTimestamp,
                token0: pool.token0,
                token1: pool.token1,
              },
            },
    }),
    { status: 200 },
  );
}) as typeof fetch;

process.on("exit", (code) => {
  console.log(`\n[rehearsal] hour-data requests: ${hourRequests} | sanity-check exit code: ${code}`);
});

void import("./sanity-check");
