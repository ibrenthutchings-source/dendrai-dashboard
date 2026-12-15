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
