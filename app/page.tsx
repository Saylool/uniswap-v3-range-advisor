"use client";

import { FormEvent, useState } from "react";

const DEFAULT_POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";

interface ApiError {
  error: string;
  code: string;
}

interface RangeBandView {
  rank: number;
  horizonDays: number;
  confidence: number;
  snappedPrices: { lower: number; upper: number };
  snappedTicks: { lower: number; upper: number };
  warnings: string[];
}

interface BacktestView {
  evaluatedAnchors: number;
  averageCloseInRangeRatio: number | null;
  breachFreeHorizonRatio: number | null;
  medianFirstBreachHours: number | null;
  syntheticOrUnknownRatio: number | null;
  warnings: string[];
}

interface AdviceView {
  status: "available";
  pool: {
    address: string;
    token0: { symbol: string; decimals: number };
    token1: { symbol: string; decimals: number };
    feeTier: number;
    tickSpacing: number;
  };
  latestPrice: { price: number; timestamp: number } | null;
  dataQuality: {
    source: "subgraph" | "fallback";
    realHours: number;
    syntheticHours: number;
    longestSyntheticRun: number;
    repairedRows: number;
    droppedRows: number;
  };
  volatility: {
    annualizedSigma: number;
    quality: { degraded: boolean; warnings: string[] };
  };
  bands: Array<{ range: RangeBandView; backtest: BacktestView }>;
}

interface UnavailableAdviceView {
  status: "unavailable";
  stage: string;
  code: string;
  reason: string;
  pool: AdviceView["pool"];
  latestPrice: AdviceView["latestPrice"];
  dataQuality: AdviceView["dataQuality"];
  volatility?: AdviceView["volatility"];
  ranges?: RangeBandView[];
}

type AdviceResponse = AdviceView | UnavailableAdviceView;

function formatNumber(value: number, digits = 6): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(value);
}

/**
 * Human-readable price orientation, applied at RENDER TIME ONLY.
 *
 * Everything below the UI speaks one canonical convention: token1 per token0.
 * For the ETH/USDC pool that is ~0.00052 WETH per USDC, which is correct but
 * unreadable. A reader wants "1,921.91 USDC per WETH".
 *
 * We flip only when token0 is a USD stablecoin and token1 is not, so the
 * displayed number is the one a person quotes. No other layer is affected.
 */
const USD_STABLES = new Set(["USDC", "USDT", "DAI", "USDS", "TUSD", "FRAX", "LUSD", "USDE", "PYUSD"]);

interface PriceDisplay {
  inverted: boolean;
  /** e.g. "USDC per WETH" */
  label: string;
  format(canonical: number): string;
  /** Bounds in display orientation. SWAPPED when inverted — 1/upper is the new lower. */
  bounds(lower: number, upper: number): { lower: string; upper: string };
}

function makePriceDisplay(pool: AdviceView["pool"]): PriceDisplay {
  const s0 = pool.token0.symbol.toUpperCase();
  const s1 = pool.token1.symbol.toUpperCase();
  const inverted = USD_STABLES.has(s0) && !USD_STABLES.has(s1);

  const label = inverted
    ? `${pool.token0.symbol} per ${pool.token1.symbol}`
    : `${pool.token1.symbol} per ${pool.token0.symbol}`;

  const show = (canonical: number): number => (inverted ? 1 / canonical : canonical);
  const format = (canonical: number): string => {
    const v = show(canonical);
    return formatNumber(v, v >= 1 ? 2 : 6);
  };

  return {
    inverted,
    label,
    format,
    bounds: (lower, upper) =>
      // x -> 1/x reverses order, so the inverted upper bound comes from the
      // canonical LOWER one. Getting this wrong renders lower > upper.
      inverted
        ? { lower: format(upper), upper: format(lower) }
        : { lower: format(lower), upper: format(upper) },
  };
}

function formatPercent(value: number | null, digits = 1): string {
  return value === null ? "Bilinmiyor" : `${(value * 100).toFixed(digits)}%`;
}

function formatTimestamp(timestamp: number | null | undefined): string {
  return timestamp === null || timestamp === undefined
    ? "Bilinmiyor"
    : new Date(timestamp * 1000).toLocaleString("tr-TR", { dateStyle: "medium", timeStyle: "short" });
}

function isApiError(value: AdviceResponse | ApiError): value is ApiError {
  return "error" in value;
}

function AdviceContent({ result }: { result: AdviceResponse }): React.ReactNode {
  const { pool } = result;
  const display = makePriceDisplay(pool);
  const priceLabel = display.label;
  const canonicalLabel = `${pool.token1.symbol} / ${pool.token0.symbol}`;
  return (
    <>
      {result.status === "unavailable" && (
        <section className="notice warning" role="status">
          <strong>Analiz kullanılamıyor: {result.code}</strong><br />
          Aşama: {result.stage}. {result.reason}
        </section>
      )}
      <section className="summary-grid" aria-label="Havuz özeti">
        <article className="card"><span>Token çifti</span><strong>{pool.token0.symbol} / {pool.token1.symbol}</strong><small>{pool.token0.decimals} / {pool.token1.decimals} decimals</small></article>
        <article className="card"><span>Fee tier</span><strong>{(pool.feeTier / 10_000).toFixed(2)}%</strong><small>tick spacing {pool.tickSpacing}</small></article>
        <article className="card"><span>Veri kaynağı</span><strong>{result.dataQuality.source}</strong><small>{result.dataQuality.realHours} gerçek / {result.dataQuality.syntheticHours} synthetic saat</small></article>
        <article className="card"><span>Son gerçek fiyat</span><strong>{result.latestPrice === null ? "Bilinmiyor" : display.format(result.latestPrice.price)}</strong><small>{priceLabel} · {formatTimestamp(result.latestPrice?.timestamp)}</small></article>
      </section>

      {(result.dataQuality.source === "fallback" || result.dataQuality.repairedRows > 0 || result.dataQuality.droppedRows > 0) && (
        <section className="notice warning">
          {result.dataQuality.source === "fallback" && "Fallback fiyat verisi kullanılıyor; sonuç degraded olarak değerlendirilmelidir. "}
          {result.dataQuality.repairedRows > 0 && `${result.dataQuality.repairedRows} OHLC satırı onarıldı; boundary breach ölçümü muhafazakâr olabilir. `}
          {result.dataQuality.droppedRows > 0 && `${result.dataQuality.droppedRows} ham satır atıldı. `}
          En uzun synthetic koşu: {result.dataQuality.longestSyntheticRun} saat.
        </section>
      )}

      {result.status === "available" && (
        <>
          <section className="sigma-panel">
            <div><span>Yıllıklaştırılmış realized sigma</span><strong>{formatPercent(result.volatility.annualizedSigma, 2)}</strong></div>
            <p>{result.volatility.quality.degraded ? "Degraded volatility input" : "Subgraph kalitesinde volatility input"}</p>
            {result.volatility.quality.warnings.length > 0 && <small>{result.volatility.quality.warnings.join(" · ")}</small>}
          </section>

          <section className="ranges-section">
            <div className="section-heading"><div><p className="eyebrow">9 ADAY ARALIK</p><h2>Snapped Uniswap v3 tick ranges</h2></div><p>Fiyatlar okunabilirlik için <strong>{priceLabel}</strong> olarak gösterilir{display.inverted ? ` (kanonik ${canonicalLabel} değerinin tersi)` : ""}. Tick değerleri her zaman kanoniktir.</p></div>
            <div className="range-grid">
              {result.bands.map(({ range, backtest }) => (
                <article className="range-card" key={range.rank}>
                  <div className="range-top"><span>#{range.rank}</span><strong>{range.horizonDays} gün · %{Math.round(range.confidence * 100)}</strong></div>
                  <p className="bound-label">Snapped fiyat aralığı ({priceLabel})</p>
                  <p className="bounds">{display.bounds(range.snappedPrices.lower, range.snappedPrices.upper).lower} <span>—</span> {display.bounds(range.snappedPrices.lower, range.snappedPrices.upper).upper}</p>
                  <p className="ticks">ticks {range.snappedTicks.lower} → {range.snappedTicks.upper}</p>
                  {range.warnings.length > 0 && <p className="micro warning-text">{range.warnings.join(" · ")}</p>}
                  <dl className="metrics">
                    <div><dt>Evaluated anchor</dt><dd>{backtest.evaluatedAnchors}</dd></div>
                    <div><dt>Close in range</dt><dd>{formatPercent(backtest.averageCloseInRangeRatio)}</dd></div>
                    <div><dt>Breach-free</dt><dd>{formatPercent(backtest.breachFreeHorizonRatio)}</dd></div>
                    <div><dt>Medyan ilk breach</dt><dd>{backtest.medianFirstBreachHours === null ? "Bilinmiyor" : `${formatNumber(backtest.medianFirstBreachHours, 1)} sa`}</dd></div>
                    <div><dt>Synthetic / unknown</dt><dd>{formatPercent(backtest.syntheticOrUnknownRatio)}</dd></div>
                  </dl>
                </article>
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );
}

export default function HomePage(): React.ReactNode {
  const [address, setAddress] = useState(DEFAULT_POOL);
  const [result, setResult] = useState<AdviceResponse | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);

  async function analyse(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const response = await fetch(`/api/advice/${encodeURIComponent(address.trim())}?days=365`, {
        headers: { accept: "application/json" },
      });
      const payload = (await response.json()) as AdviceResponse | ApiError;
      if (!response.ok || isApiError(payload)) {
        setError(isApiError(payload) ? payload : { code: "HTTP_ERROR", error: "Analiz isteği başarısız oldu." });
      } else {
        setResult(payload);
      }
    } catch {
      setError({ code: "NETWORK_ERROR", error: "Ağ hatası nedeniyle analiz alınamadı." });
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="shell">
      <section className="hero">
        <p className="eyebrow">READ-ONLY · ETHEREUM MAINNET</p>
        <h1>Uniswap v3 LP range advisor</h1>
        <p className="lede">Geçmiş fiyat davranışından sigma, uygulanabilir tick aralıkları ve walk-forward kapsam özeti.</p>
      </section>

      <form className="address-form" onSubmit={analyse}>
        <label htmlFor="pool-address">Uniswap v3 pool adresi</label>
        <div className="form-row">
          <input
            id="pool-address"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            spellCheck="false"
            autoCapitalize="none"
            aria-describedby="pool-help"
          />
          <button type="submit" disabled={loading}>{loading ? "Analiz ediliyor…" : "Analiz Et"}</button>
        </div>
        <p id="pool-help">Varsayılan: Ethereum mainnet ETH/USDC 0.05% havuzu. Analiz 365 günlük saatlik veri kullanır.</p>
      </form>

      {loading && <section className="notice loading" aria-live="polite">Veri yükleniyor, sigma ve dokuz range hesaplanıyor…</section>}
      {error !== null && <section className="notice error" role="alert"><strong>{error.code}</strong><br />{error.error}</section>}

      {result !== null && <AdviceContent result={result} />}

      <footer>Analiz mainnet geçmiş verisine dayanır. Base Sepolia mint demosu sonraki aşamada eklenecektir.</footer>
    </main>
  );
}
