"""
Statistically fitted probabilities for the Bear / Base / Bull scenarios.

What is fitted
--------------
The company's own quarterly revenue history. We model the year-over-year log growth
    y_t = ln(R_t / R_{t-4})
(which removes seasonality) as a first-order autoregression
    y_t = c + phi * y_{t-1} + e_t
fitted by ordinary least squares. The next four quarters are then simulated many times by
resampling the model's own residuals (so fat tails in the company's history are kept, not
assumed away). Each simulated path gives next-12-month revenue S.

What the three cases mean
-------------------------
Measured against the model's central forecast (the median of the simulated S):
    Bear : S is at least BEAR_SHORTFALL below the expectation   (matches the Bear card's -18%)
    Bull : S is at least BULL_BEAT above the expectation        (matches the Bull card's +8 pts)
    Base : everything in between
The three probabilities always add to 100%. The constants mirror risk-engine.js buildScenarios.

Honest limits
-------------
* One company's history is short and the future need not look like the past. Uncertainty from
  estimating the model on a short sample is carried through (parameter bootstrap) and reported as
  a range, not just a point.
* The model is checked against its own past: a walk-forward backtest records how often the
  realised revenue fell inside the model's 80% / 90% range. If that is badly off, a warning is
  returned and the UI says so.
* Fewer than MIN_QUARTERS of unbroken quarterly history -> no fit (fitted=False); the caller keeps
  the judgement-based numbers and labels them as such.
* Revenue only. Margin, macro and peer pooling are not part of this version.
"""
from __future__ import annotations

from datetime import datetime
from typing import Optional

import numpy as np

BEAR_SHORTFALL = 0.18   # Bear = revenue >= 18% below expectation
BULL_BEAT      = 0.08   # Bull = revenue >= 8% above expectation
MIN_QUARTERS   = 16     # unbroken quarters needed (gives >= 12 growth observations)
HORIZON        = 4      # quarters ahead = next 12 months
N_PARAM_BOOT   = 80     # refits to carry parameter uncertainty
N_PATHS        = 250    # simulated futures per refit  (80 * 250 = 20,000 paths)
PHI_MIN, PHI_MAX = -0.2, 0.95


# ── Long revenue history straight from EDGAR company facts ─────────────────────
# The dashboard's own XBRL loader keeps only 5 years of filings (and caps each metric at 48 points),
# which is too short to fit anything. This reads the full history once, merging the several tags
# a filer may have used over the years (e.g. SalesRevenueNet -> Revenues -> RevenueFromContract...).
_REV_TAGS = ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet",
             "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueGoodsNet"]
MAX_QUARTERS = 60   # older than ~15 years is a different business; also bounds run time


def quarters_from_facts(us_gaap: dict) -> list:
    """Standalone quarterly revenue [{quarter_end, value}] oldest-first from companyfacts us-gaap."""
    def days(p):
        try:
            return (datetime.fromisoformat(p["end"]) - datetime.fromisoformat(p["start"])).days
        except Exception:
            return None

    quarters: dict = {}   # end -> (start, value)
    annuals: dict = {}
    for tag in _REV_TAGS:
        units = (us_gaap.get(tag) or {}).get("units", {}).get("USD") or []
        best: dict = {}
        for p in units:
            if p.get("form") not in {"10-K", "10-Q", "10-K/A", "10-Q/A"} or p.get("val") is None or not p.get("start"):
                continue
            key = (p["start"], p["end"])
            if key not in best or p.get("filed", "") > best[key].get("filed", ""):
                best[key] = p
        for (st, en), p in best.items():
            d = days(p)
            if d is None:
                continue
            if 80 <= d <= 100 and en not in quarters:
                quarters[en] = (st, float(p["val"]))
            elif 350 <= d <= 380 and en not in annuals:
                annuals[en] = (st, float(p["val"]))
    # Q4 is never reported on its own: derive it as the fiscal year less the three quarters inside it.
    for en, (st, val) in annuals.items():
        if en in quarters:
            continue
        inside = [(qe, qv) for qe, (qs, qv) in quarters.items() if qs and qs >= st and qe < en]
        if len(inside) == 3:
            quarters[en] = (None, val - sum(v for _, v in inside))
    return [{"quarter_end": e, "value": v} for e, (_, v) in sorted(quarters.items())][-MAX_QUARTERS:]


_FACTS_CACHE: dict = {}


def fetch_company_facts(cik) -> dict:
    """EDGAR company facts for a CIK ({} if unreachable). Kept for the last few companies so the revenue
    fit and the event model (which both need it) share one download."""
    key = str(cik).strip().zfill(10)
    if key in _FACTS_CACHE:
        return _FACTS_CACHE[key]
    try:
        import edgar_tool
        r = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/api/xbrl/companyfacts/CIK{key}.json")
        facts = r.json() if r is not None else {}
    except Exception:
        facts = {}
    if facts:
        if len(_FACTS_CACHE) >= 3:
            _FACTS_CACHE.pop(next(iter(_FACTS_CACHE)))
        _FACTS_CACHE[key] = facts
    return facts


def fetch_long_revenue_history(cik) -> list:
    """Full quarterly revenue history for a CIK, or [] if EDGAR is unreachable."""
    try:
        return quarters_from_facts(fetch_company_facts(cik).get("facts", {}).get("us-gaap", {}))
    except Exception:
        return []


def _contiguous_tail(rev_q: list) -> tuple[list, list]:
    """Latest unbroken run of quarterly points (gap between quarter ends <= ~4 months), oldest first."""
    pts = []
    for p in rev_q or []:
        v, d = p.get("value"), p.get("quarter_end")
        if v is None or not d or not (v > 0):
            continue
        try:
            pts.append((datetime.fromisoformat(str(d)[:10]), float(v)))
        except ValueError:
            continue
    pts.sort(key=lambda x: x[0])
    run = pts[-1:] if pts else []
    for i in range(len(pts) - 2, -1, -1):
        if (pts[i + 1][0] - pts[i][0]).days > 125:
            break
        run.insert(0, pts[i])
    return [d for d, _ in run], [v for _, v in run]


def _fit_ar1(y: np.ndarray) -> tuple[float, float, np.ndarray]:
    """OLS of y_t on y_{t-1}. Returns (c, phi, centred residuals)."""
    x, z = y[:-1], y[1:]
    xm, zm = x.mean(), z.mean()
    var = ((x - xm) ** 2).sum()
    phi = float(((x - xm) * (z - zm)).sum() / var) if var > 1e-12 else 0.0
    phi = min(PHI_MAX, max(PHI_MIN, phi))
    c = float(zm - phi * xm)
    resid = z - (c + phi * x)
    return c, phi, resid - resid.mean()


def _simulate(R: np.ndarray, y: np.ndarray, c: float, phi: float, resid: np.ndarray,
              n: int, rng: np.random.Generator, scale: float = 1.0) -> np.ndarray:
    """n simulated next-12-month revenue totals."""
    T = len(R)
    ylast = np.full(n, y[-1])
    # revenue four quarters earlier for each step: R[T-4], R[T-3], R[T-2], R[T-1] are known
    tot = np.zeros(n)
    for k in range(HORIZON):
        ylast = c + phi * ylast + scale * rng.choice(resid, size=n, replace=True)
        tot += R[T - HORIZON + k] * np.exp(ylast)
    return tot


def _predictive_sims(R, y, c, phi, resid, boots, paths, rng, scale: float = 1.0) -> list:
    """Parameter bootstrap: resample (y_{t-1}, y_t) pairs, refit, simulate. Returns one array of
    simulated next-12-month totals per refit, so estimation uncertainty is carried through."""
    pairs = np.column_stack([y[:-1], y[1:]])
    out = []
    for _ in range(boots):
        idx = rng.integers(0, len(pairs), len(pairs))
        s = pairs[idx]
        if np.ptp(s[:, 0]) < 1e-9:
            cb, pb, rb = c, phi, resid
        else:
            xb, zb = s[:, 0], s[:, 1]
            xm, zm = xb.mean(), zb.mean()
            pb = float(((xb - xm) * (zb - zm)).sum() / ((xb - xm) ** 2).sum())
            pb = min(PHI_MAX, max(PHI_MIN, pb))
            cb = float(zm - pb * xm)
            rb = zb - (cb + pb * xb)
            rb = rb - rb.mean()
        out.append(_simulate(R, y, cb, pb, rb, paths, rng, scale))
    return out


def _round_to_100(vals: list[float]) -> list[int]:
    """Largest-remainder rounding so the three integers add to exactly 100."""
    floors = [int(np.floor(v)) for v in vals]
    rem = 100 - sum(floors)
    order = sorted(range(len(vals)), key=lambda i: vals[i] - floors[i], reverse=True)
    for i in order[:rem]:
        floors[i] += 1
    return floors


def _backtest(R: np.ndarray, seed: int, scale: float = 1.0) -> dict:
    """Walk forward: refit at each past origin, check whether the realised next-12-month revenue
    fell inside the model's own 80% / 90% range."""
    y_all = np.log(R[4:] / R[:-4])
    n_obs_min = MIN_QUARTERS - HORIZON
    hits80 = hits90 = n = 0
    rng = np.random.default_rng(seed + 7)
    # origin index o = number of quarters used for fitting; need o + HORIZON <= len(R)
    for o in range(MIN_QUARTERS, len(R) - HORIZON + 1):
        Rtr = R[:o]
        ytr = np.log(Rtr[4:] / Rtr[:-4])
        if len(ytr) < n_obs_min:
            continue
        c, phi, res = _fit_ar1(ytr)
        sims = np.concatenate(_predictive_sims(Rtr, ytr, c, phi, res, 25, 40, rng, scale))
        actual = R[o:o + HORIZON].sum()
        lo80, hi80 = np.percentile(sims, [10, 90])
        lo90, hi90 = np.percentile(sims, [5, 95])
        hits80 += int(lo80 <= actual <= hi80)
        hits90 += int(lo90 <= actual <= hi90)
        n += 1
    if n == 0:
        return {"n": 0}
    return {"n": n, "coverage_80": round(hits80 / n, 3), "coverage_90": round(hits90 / n, 3)}


def fit_scenario_probabilities(rev_q: list, seed: int = 20260101) -> dict:
    """Entry point. rev_q is predictive_analytics_tool.extract_quarterly_series(xbrl, 'Revenue')."""
    dates, vals = _contiguous_tail(rev_q)
    n_q = len(vals)
    base = {"fitted": False, "n_quarters": n_q, "horizon_quarters": HORIZON,
            "thresholds": {"bear_shortfall_pct": round(BEAR_SHORTFALL * 100), "bull_beat_pct": round(BULL_BEAT * 100)}}
    if n_q < MIN_QUARTERS:
        base["reason"] = f"only {n_q} unbroken quarters of revenue history; at least {MIN_QUARTERS} are needed to fit"
        return base

    R = np.array(vals, dtype=float)
    y = np.log(R[4:] / R[:-4])
    c, phi, resid = _fit_ar1(y)
    rng = np.random.default_rng(seed)

    # Calibration: if the model's own backtest shows its 80% range is too narrow, widen the simulated
    # errors by the smallest factor that makes it hold up (capped), then use that factor for the forecast.
    bt0 = _backtest(R, seed)
    scale, bt = 1.0, bt0
    if bt0.get("n", 0) >= 8 and bt0["coverage_80"] < 0.72:
        for k in (1.15, 1.3, 1.5, 1.75, 2.0):
            btk = _backtest(R, seed, k)
            scale, bt = k, btk
            if btk["coverage_80"] >= 0.76:
                break
    sims_by_fit = _predictive_sims(R, y, c, phi, resid, N_PARAM_BOOT, N_PATHS, rng, scale)
    allsims = np.concatenate(sims_by_fit)
    expected = float(np.median(allsims))   # the central forecast; the mean is dragged up by extreme paths when growth is skewed

    def probs(sims: np.ndarray) -> tuple[float, float, float]:
        rel = sims / expected - 1.0
        bear = float((rel <= -BEAR_SHORTFALL).mean())
        bull = float((rel >= BULL_BEAT).mean())
        return bear, 1.0 - bear - bull, bull

    pooled = probs(allsims)
    per_fit = np.array([probs(s) for s in sims_by_fit])          # shape (B, 3)
    lo = np.percentile(per_fit, 10, axis=0)
    hi = np.percentile(per_fit, 90, axis=0)
    ints = _round_to_100([p * 100 for p in pooled])

    trailing = float(R[-HORIZON:].sum())
    g = lambda s: round(float((s / trailing - 1.0) * 100), 1)
    p10, p50, p90 = np.percentile(allsims, [10, 50, 90])

    warnings = []
    if bt.get("n", 0) >= 8:
        if scale > 1.0:
            warnings.append(f"In past tests the model's 80% range held the actual outcome only {bt0['coverage_80']*100:.0f}% of the time, so its uncertainty was widened by {int(round((scale-1)*100))}% (now {bt['coverage_80']*100:.0f}%).")
        if bt["coverage_80"] < 0.60:
            warnings.append(f"Even after widening, the model's 80% range held the actual outcome only {bt['coverage_80']*100:.0f}% of the time in past tests. Treat the probabilities as too confident.")
        elif bt["coverage_80"] > 0.97:
            warnings.append(f"The model's 80% range contained the actual outcome {bt['coverage_80']*100:.0f}% of the time in past tests, so it overstates the real uncertainty.")
    else:
        warnings.append("Too little history to test the model against its own past, so its calibration is unchecked.")
    if n_q < 24:
        warnings.append(f"Only {n_q} quarters of history, so the range around each probability is wide.")

    cov = bt.get("coverage_80") if bt.get("n", 0) >= 8 else None
    reliability = ("unchecked" if cov is None else "good" if cov >= 0.70 and scale <= 1.3
                   else "fair" if cov >= 0.70 else "low")
    names = ["bear", "base", "bull"]
    return {
        **base,
        "fitted": True,
        "method": "First-order autoregression on year-over-year quarterly revenue growth, fitted by least squares; "
                  f"{N_PARAM_BOOT * N_PATHS:,} simulated futures from resampled residuals; "
                  f"estimation uncertainty carried by {N_PARAM_BOOT} bootstrap refits",
        "last_quarter_end": dates[-1].date().isoformat(),
        "n_growth_obs": int(len(y)),
        "model": {"intercept": round(c, 4), "persistence": round(phi, 3),
                  "residual_sd": round(float(resid.std(ddof=1)), 4)},
        "expected_growth_pct": g(expected),
        "growth_range_pct": {"p10": g(p10), "p50": g(p50), "p90": g(p90)},
        "probabilities": {n: {"pct": ints[i], "lo": round(lo[i] * 100), "hi": round(hi[i] * 100)}
                          for i, n in enumerate(names)},
        "backtest": bt,
        "reliability": reliability,
        "calibration": {"uncertainty_scale": scale, "coverage_80_before": bt0.get("coverage_80"), "coverage_80_after": bt.get("coverage_80")},
        "warnings": warnings,
    }
