"""
crisis_replay.py — what actually happened to this company (and its peers) in past shocks.

The old "Past crises replayed on today's numbers" cards scaled a constant by an industry sensitivity, so
two companies in one industry got the same number. This module reads the company's OWN filed results
for each crisis window from the full SEC companyfacts history (no five-year cutoff), so the card can
say "in 2020 your revenue fell 18% and gross margin 3 points; the median peer fell 9%".

Method (fiscal-year based, so it works for every filer back to the XBRL phase-in):
  baseline = the last fiscal year that ended on or before about two months after the window start
             (a year that ends in the first weeks of the shock is still essentially pre-shock)
  trough   = the fiscal year with the lowest revenue among those ending after that point and up to
             about six months past the window end, so a fiscal year that straddles the window counts
  change   = trough versus baseline (revenue %, gross-margin points, operating-margin points, cash from
             operations %). Where quarterly filings cover the window, the worst year-on-year quarter too.

Limits, stated so nobody over-reads it:
  * Figures are as currently reported (restatements replace originals).
  * XBRL for smaller companies starts 2009-2011, so the 2008-09 window often has no data: those
    companies are reported "no history", never modelled.
  * A holding-company reorganisation leaves the ticker on a successor CIK; its predecessor's history is
    not fetched here, so such a ticker reads "no history".
  * Revenue change reflects everything that moved revenue in that window (deals, disposals, FX), not
    only the macro shock.
"""
from __future__ import annotations

import statistics
from datetime import date, datetime, timedelta
from typing import Optional

WINDOWS = [
    {"id": "gfc-2008", "name": "2008 Global Financial Crisis", "start": "2008-09-30", "end": "2009-06-30"},
    {"id": "covid-2020", "name": "2020 COVID-19 Demand Shock", "start": "2020-01-01", "end": "2020-09-30"},
    {"id": "rate-2022", "name": "2022 Rate-Shock & Inflation Surge", "start": "2022-01-01", "end": "2022-12-31"},
]

_REV = ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueGoodsNet", "SalesRevenueServicesNet"]
_COST = ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"]
_GP = ["GrossProfit"]
_OPINC = ["OperatingIncomeLoss"]
_CFO = ["NetCashProvidedByUsedInOperatingActivities"]

AFFECTED_REV_PCT = -5.0      # revenue down at least this much
AFFECTED_GM_PTS = -2.0       # or gross margin down at least this many points
AFFECTED_OM_PTS = -3.0       # or operating margin down at least this many points
TROUGH_TAIL_DAYS = 190       # a fiscal year ending this long after the window still counts
SETTLE_DAYS = 60             # a fiscal year ending within this many days of the start is still pre-shock


def _d(s) -> Optional[date]:
    try:
        return datetime.fromisoformat(str(s)[:10]).date()
    except Exception:
        return None


def _facts(us_gaap: dict, tags: list) -> list:
    """Every USD point for the tags, tag order = priority."""
    out = []
    for rank, tag in enumerate(tags):
        for p in ((us_gaap.get(tag) or {}).get("units", {}).get("USD") or []):
            if p.get("val") is not None and p.get("end"):
                out.append((rank, p))
    return out


def annual_values(us_gaap: dict, tags: list) -> dict:
    """{fiscal_year_end: value} from 10-K facts spanning 350-380 days. When several tags report the
    same year the higher-priority tag wins; within a tag the latest-filed value wins (restated)."""
    best: dict = {}
    for rank, p in _facts(us_gaap, tags):
        if p.get("form") not in ("10-K", "10-K/A", "20-F", "40-F"):
            continue
        a, b = _d(p.get("start")), _d(p["end"])
        if not a or not b or not (350 <= (b - a).days <= 380):
            continue
        cur = best.get(p["end"])
        key = (-rank, p.get("filed", ""))
        if cur is None or key > cur[0]:
            best[p["end"]] = (key, float(p["val"]))
    return {end: v for end, (_, v) in best.items()}


def quarterly_values(us_gaap: dict, tags: list, annual: dict) -> dict:
    """{quarter_end: value}: standalone three-month 10-Q facts plus a derived Q4 (annual - three quarters)."""
    best: dict = {}
    for rank, p in _facts(us_gaap, tags):
        if p.get("form") not in ("10-Q", "10-Q/A"):
            continue
        a, b = _d(p.get("start")), _d(p["end"])
        if not a or not b or not (75 <= (b - a).days <= 105):
            continue
        cur = best.get(p["end"])
        key = (-rank, p.get("filed", ""))
        if cur is None or key > cur[0]:
            best[p["end"]] = (key, float(p["val"]))
    q = {end: v for end, (_, v) in best.items()}
    for end, val in annual.items():
        e = _d(end)
        if not e or end in q:
            continue
        prior = sorted(k for k in q if _d(k) and 0 < (e - _d(k)).days <= 300)[-3:]
        if len(prior) == 3 and 250 <= (e - _d(prior[0])).days <= 300:
            q[end] = val - sum(q[k] for k in prior)
    return q


def build_panel(us_gaap: dict) -> dict:
    rev = annual_values(us_gaap, _REV)
    gp = annual_values(us_gaap, _GP)
    cost = annual_values(us_gaap, _COST)
    op = annual_values(us_gaap, _OPINC)
    cfo = annual_values(us_gaap, _CFO)
    years = []
    for end in sorted(rev):
        r = rev[end]
        g = gp.get(end)
        if g is None and end in cost:
            g = r - cost[end]
        years.append({"end": end, "rev": r, "gp": g, "op": op.get(end), "cfo": cfo.get(end)})
    return {"years": years, "quarterly_rev": quarterly_values(us_gaap, _REV, rev)}


def _margin(num, rev):
    return None if num is None or not rev else num / rev * 100.0


def replay_window(panel: dict, win: dict) -> dict:
    start, end = _d(win["start"]), _d(win["end"])
    years = [y for y in panel.get("years", []) if _d(y["end"]) and y["rev"] and y["rev"] > 0]
    cut = start + timedelta(days=SETTLE_DAYS)
    base = [y for y in years if _d(y["end"]) <= cut and (cut - _d(y["end"])).days <= 460]
    cands = [y for y in years if cut < _d(y["end"]) <= end + timedelta(days=TROUGH_TAIL_DAYS)]
    if not base or not cands:
        return {"status": "no_history", "reason": "No annual filings in the data cover this period."}
    b = max(base, key=lambda y: y["end"])
    # only the years that follow the baseline directly: a gap means a missing filing, not a trough
    cands = [y for y in cands if _d(y["end"]) > _d(b["end"])]
    if not cands:
        return {"status": "no_history", "reason": "No annual filings in the data cover this period."}
    t = min(cands, key=lambda y: y["rev"])
    rev_chg = (t["rev"] / b["rev"] - 1.0) * 100.0
    gm_b, gm_t = _margin(b["gp"], b["rev"]), _margin(t["gp"], t["rev"])
    om_b, om_t = _margin(b["op"], b["rev"]), _margin(t["op"], t["rev"])
    gm_chg = None if gm_b is None or gm_t is None else gm_t - gm_b
    om_chg = None if om_b is None or om_t is None else om_t - om_b
    cfo_chg = (None if b["cfo"] is None or t["cfo"] is None or b["cfo"] <= 0
               else (t["cfo"] / b["cfo"] - 1.0) * 100.0)

    worst_q = None
    q = panel.get("quarterly_rev", {})
    for qe, v in q.items():
        e = _d(qe)
        if not e or not (start <= e <= end):
            continue
        prev = [(abs((e - timedelta(days=365) - _d(k)).days), k) for k in q if _d(k) and abs((e - timedelta(days=365) - _d(k)).days) <= 12]
        if not prev or q[min(prev)[1]] <= 0:
            continue
        yoy = (v / q[min(prev)[1]] - 1.0) * 100.0
        if worst_q is None or yoy < worst_q[0]:
            worst_q = (yoy, qe)

    affected = (rev_chg <= AFFECTED_REV_PCT or (gm_chg is not None and gm_chg <= AFFECTED_GM_PTS)
                or (om_chg is not None and om_chg <= AFFECTED_OM_PTS))
    r1 = lambda x: None if x is None else round(x, 1)
    return {
        "status": "affected" if affected else "resilient",
        "baseline_fy": b["end"], "trough_fy": t["end"],
        "revenue_change_pct": r1(rev_chg),
        "gross_margin_change_pts": r1(gm_chg),
        "operating_margin_change_pts": r1(om_chg),
        "cfo_change_pct": r1(cfo_chg),
        "worst_quarter_yoy_pct": None if worst_q is None else r1(worst_q[0]),
        "worst_quarter_end": None if worst_q is None else worst_q[1],
    }


def replay_company(us_gaap: dict) -> dict:
    panel = build_panel(us_gaap)
    return {w["id"]: replay_window(panel, w) for w in WINDOWS}


def peer_summary(peer_results: dict) -> dict:
    """peer_results: {ticker: replay_company(...)}. Per window: how the peers did."""
    out = {}
    for w in WINDOWS:
        vals = [r[w["id"]]["revenue_change_pct"] for r in peer_results.values()
                if r.get(w["id"], {}).get("revenue_change_pct") is not None]
        if not vals:
            out[w["id"]] = {"n": 0}
            continue
        vals.sort()
        q = lambda p: vals[min(len(vals) - 1, max(0, int(round(p * (len(vals) - 1)))))]
        out[w["id"]] = {"n": len(vals), "median_revenue_change_pct": round(statistics.median(vals), 1),
                        "p25": round(q(0.25), 1), "p75": round(q(0.75), 1)}
    return out


def company_vs_peers(company_pct: Optional[float], peers: dict) -> Optional[str]:
    if company_pct is None or not peers.get("n"):
        return None
    med = peers["median_revenue_change_pct"]
    gap = company_pct - med
    if abs(gap) < 2:
        return "about in line with the median peer"
    return f"{abs(gap):.0f} points {'worse' if gap < 0 else 'better'} than the median peer"


# ── Network layer (kept apart so the maths above is unit-testable offline) ─────────────────────────
_TICKER_CIK: dict = {}


def _cik_for(ticker: str) -> Optional[str]:
    import edgar_tool as et
    if not _TICKER_CIK:
        r = et._get_safe(f"{et.EDGAR_BASE}/files/company_tickers.json")
        if r is not None:
            for e in r.json().values():
                _TICKER_CIK[str(e.get("ticker", "")).upper()] = str(e["cik_str"]).zfill(10)
    return _TICKER_CIK.get(ticker.upper())


def fetch_us_gaap(ticker: str) -> dict:
    """The filer's full us-gaap companyfacts (all years). Raises ValueError for an unknown ticker."""
    import edgar_tool as et
    cik = _cik_for(ticker)
    if not cik:
        raise ValueError(f"Ticker '{ticker}' not found in EDGAR")
    r = et._get_safe(f"{et.DATA_BASE}/api/xbrl/companyfacts/CIK{cik}.json")
    if r is None:
        raise RuntimeError(f"Could not fetch SEC facts for {ticker}")
    return r.json().get("facts", {}).get("us-gaap", {})
