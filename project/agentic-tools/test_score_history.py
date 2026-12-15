"""Fiscal-year Altman Z'' / Beneish M history, recomputed from annual filings."""
import predictive_analytics_tool as p

YEARS = ["2021-12-31", "2022-12-31", "2023-12-31", "2024-12-31"]


def _metric(vals, years=YEARS, form="10-K"):
    return {"data_points": [{"form": form, "end": e, "val": v, "filed": e[:4] + "-12-31", "fp": "FY"}
                            for e, v in zip(years, vals)]}


def _xbrl(years=YEARS):
    n = len(years)
    def s(*v): return _metric(list(v)[:n], years)
    return {
        "Revenue": s(100, 120, 150, 170), "GrossProfit": s(50, 58, 70, 80), "OperatingIncome": s(20, 24, 30, 32),
        "NetIncome": s(15, 18, 22, 25), "OperatingCashFlow": s(18, 20, 24, 26), "TotalAssets": s(200, 230, 260, 300),
        "CurrentAssets": s(90, 100, 120, 130), "CurrentLiabilities": s(40, 45, 50, 60), "TotalLiabilities": s(100, 110, 120, 140),
        "StockholdersEquity": s(100, 120, 140, 160), "RetainedEarnings": s(40, 55, 75, 100), "AccountsReceivable": s(15, 20, 28, 34),
    }


def test_latest_year_matches_the_live_computation():
    x = _xbrl()
    hist = p.compute_score_history(x)
    live = p.compute_financial_ratios(x)
    assert hist[-1]["period"] == "2024-12-31"
    assert hist[-1]["z_score"] == p.compute_altman_zscore(live)["z_score"]
    assert hist[-1]["m_score"] == p.compute_beneish_mscore(live)["m_score"]


def test_oldest_year_has_z_but_no_m():
    hist = p.compute_score_history(_xbrl())
    assert [h["period"] for h in hist] == YEARS            # oldest first
    assert hist[0]["z_score"] is not None and hist[0]["m_score"] is None


def test_max_years_keeps_the_most_recent():
    hist = p.compute_score_history(_xbrl(), max_years=2)
    assert [h["period"] for h in hist] == YEARS[-2:]


def test_a_year_missing_revenue_is_skipped_not_mixed():
    x = _xbrl()
    x["Revenue"]["data_points"] = [pt for pt in x["Revenue"]["data_points"] if pt["end"] != "2023-12-31"]
    assert "2023-12-31" not in [h["period"] for h in p.compute_score_history(x)]


def test_quarterly_points_are_ignored():
    x = _xbrl()
    x["TotalAssets"]["data_points"].append({"form": "10-Q", "end": "2025-03-31", "val": 999, "filed": "2025-04-30", "fp": "Q1"})
    x["Revenue"]["data_points"].append({"form": "10-Q", "end": "2025-03-31", "val": 999, "filed": "2025-04-30", "fp": "Q1"})
    assert p.compute_score_history(x)[-1]["period"] == "2024-12-31"


def test_no_data_gives_empty_history():
    assert p.compute_score_history({}) == []


def test_endpoint_registered_before_catchall_and_cached(monkeypatch):
    import api_server as api
    calls = []
    monkeypatch.setattr(api, "build_company_xbrl", lambda t: (calls.append(t) or _xbrl(), {"company_name": "Acme"}))
    api._SCORE_HISTORY_CACHE.clear()
    a = api.edgar_score_history("acme", 8)
    b = api.edgar_score_history("ACME", 8)
    assert a["history"][-1]["period"] == "2024-12-31" and a["company_name"] == "Acme"
    assert b is a and calls == ["acme"]                    # second call served from cache


# ── quarterly (trailing four quarters) ────────────────────────────────────────

def _quarter_ends(n):
    return [f"{2019 + k // 4}-{['03-31', '06-30', '09-30', '12-31'][k % 4]}" for k in range(n)]


def _flow(per_q, q):
    pts = []
    for k, e in enumerate(q):
        if k % 4 == 3:   # fiscal year end: the 10-K reports the full year
            pts.append({"form": "10-K", "end": e, "val": sum(per_q[k - 3:k + 1]), "filed": e, "fp": "FY", "start": f"{e[:4]}-01-01"})
        else:
            pts.append({"form": "10-Q", "end": e, "val": per_q[k], "filed": e, "fp": ["Q1", "Q2", "Q3"][k % 4],
                        "start": f"{e[:4]}-{['01-01', '04-01', '07-01'][k % 4]}"})
    return {"data_points": pts}


def _inst(vals, q):
    return {"data_points": [{"form": "10-K" if k % 4 == 3 else "10-Q", "end": e, "val": vals[k], "filed": e} for k, e in enumerate(q)]}


def _quarterly_xbrl(n=24):
    q = _quarter_ends(n)
    g = lambda base, rate: [base * (1 + rate) ** k for k in range(n)]
    return q, {
        "Revenue": _flow(g(25, .02), q), "GrossProfit": _flow(g(12, .02), q), "OperatingIncome": _flow(g(5, .02), q),
        "NetIncome": _flow(g(4, .02), q), "OperatingCashFlow": _flow(g(4.5, .02), q),
        "TotalAssets": _inst(g(200, .02), q), "CurrentAssets": _inst(g(90, .02), q), "CurrentLiabilities": _inst(g(40, .02), q),
        "TotalLiabilities": _inst(g(100, .02), q), "StockholdersEquity": _inst(g(100, .02), q),
        "RetainedEarnings": _inst(g(40, .03), q), "AccountsReceivable": _inst(g(15, .02), q),
    }


def test_quarterly_equals_annual_at_each_fiscal_year_end():
    q, x = _quarterly_xbrl()
    quarterly = {h["period"]: h for h in p.compute_quarterly_score_history(x, 40)}
    annual = {h["period"]: h for h in p.compute_score_history(x)}
    checked = 0
    for end, a in annual.items():
        if end in quarterly:
            assert quarterly[end]["z_score"] == a["z_score"] and quarterly[end]["m_score"] == a["m_score"]
            checked += 1
    assert checked >= 4


def test_quarterly_needs_history_before_scoring():
    q, x = _quarterly_xbrl(24)
    h = p.compute_quarterly_score_history(x, 40)
    assert h[0]["period"] == q[3]                       # first scored quarter has four quarters of flows
    assert h[0]["m_score"] is None                      # but no year-ago comparison yet
    assert any(r["m_score"] is not None for r in h)
    assert [r["period"] for r in h] == sorted(r["period"] for r in h)


def test_quarterly_is_trailing_four_quarters_not_a_single_quarter():
    q, x = _quarterly_xbrl()
    h = {r["period"]: r for r in p.compute_quarterly_score_history(x, 40)}
    # Z'' EBIT term uses the sum of four quarters, so a mid-year quarter is not 4x off the year-end value
    assert abs(h[q[10]]["z_score"] - h[q[11]]["z_score"]) < 0.5


def test_quarterly_max_quarters_and_empty():
    q, x = _quarterly_xbrl()
    assert len(p.compute_quarterly_score_history(x, 5)) == 5
    assert p.compute_quarterly_score_history({}) == []


def test_quarterly_gap_breaks_the_window():
    q, x = _quarterly_xbrl()
    # drop one quarter of revenue: windows spanning the gap are not scored from mismatched periods
    x["Revenue"]["data_points"] = [pt for pt in x["Revenue"]["data_points"] if pt["end"] != q[9]]
    periods = {r["period"] for r in p.compute_quarterly_score_history(x, 40)}
    assert q[9] not in periods and q[10] not in periods and q[11] not in periods


def test_multi_endpoint_isolates_a_failing_peer(monkeypatch):
    import api_server as api
    q, x = _quarterly_xbrl()
    def fake(t):
        if t == "BAD":
            raise ValueError("Unknown private company ticker 'BAD'")
        return x, {"company_name": t}
    monkeypatch.setattr(api, "build_company_xbrl", fake)
    api._SCORE_HISTORY_CACHE.clear()
    res = api.edgar_score_history_multi("hpe, bad, hpe, ibm", 8, 24)
    assert set(res["results"]) == {"HPE", "IBM"} and "BAD" in res["errors"]
    assert res["results"]["HPE"]["quarterly"] and res["results"]["HPE"]["history"]


def test_multi_endpoint_rejects_junk(monkeypatch):
    import api_server as api, pytest
    from fastapi import HTTPException
    with pytest.raises(HTTPException):
        api.edgar_score_history_multi("../etc,;;", 8, 24)
