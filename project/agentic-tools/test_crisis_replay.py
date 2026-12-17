"""Crisis replay: company's own results in the 2008 / 2020 / 2022 windows, from synthetic SEC facts."""
import crisis_replay as cr


def fy(tag, end, val, form="10-K", start=None, filed=None):
    from datetime import date, timedelta
    e = date.fromisoformat(end)
    s = start or (e - timedelta(days=364)).isoformat()
    return tag, {"end": end, "start": s, "val": val, "form": form, "filed": filed or end}


def facts(points):
    out = {}
    for tag, p in points:
        out.setdefault(tag, {"units": {"USD": []}})["units"]["USD"].append(p)
    return out


def test_dec_filer_gfc_uses_prior_year_baseline_and_worst_year():
    g = facts([fy("Revenues", "2007-12-31", 1000), fy("Revenues", "2008-12-31", 900), fy("Revenues", "2009-12-31", 700),
               fy("Revenues", "2010-12-31", 950),
               fy("GrossProfit", "2007-12-31", 400), fy("GrossProfit", "2009-12-31", 245),
               fy("OperatingIncomeLoss", "2007-12-31", 200), fy("OperatingIncomeLoss", "2009-12-31", 35)])
    r = cr.replay_company(g)["gfc-2008"]
    assert r["status"] == "affected"
    assert r["baseline_fy"] == "2007-12-31" and r["trough_fy"] == "2009-12-31"
    assert r["revenue_change_pct"] == -30.0
    assert r["gross_margin_change_pts"] == -5.0          # 40% -> 35%
    assert r["operating_margin_change_pts"] == -15.0     # 20% -> 5%


def test_year_after_the_window_is_not_the_trough():
    g = facts([fy("Revenues", "2021-12-31", 1000), fy("Revenues", "2022-12-31", 1100), fy("Revenues", "2023-12-31", 600)])
    r = cr.replay_company(g)["rate-2022"]
    assert r["trough_fy"] == "2022-12-31" and r["revenue_change_pct"] == 10.0
    assert r["status"] == "resilient"                    # the 2023 drop is not the 2022 shock


def test_company_that_was_not_hit_is_resilient_not_modelled():
    g = facts([fy("Revenues", "2019-12-31", 1000), fy("Revenues", "2020-12-31", 990),
               fy("GrossProfit", "2019-12-31", 500), fy("GrossProfit", "2020-12-31", 495)])
    r = cr.replay_company(g)["covid-2020"]
    assert r["status"] == "resilient" and r["revenue_change_pct"] == -1.0


def test_no_filings_for_the_period_is_no_history_never_a_number():
    g = facts([fy("Revenues", "2019-12-31", 1000), fy("Revenues", "2020-12-31", 800)])
    r = cr.replay_company(g)["gfc-2008"]
    assert r["status"] == "no_history" and "revenue_change_pct" not in r


def test_tag_change_between_years_is_bridged_and_cost_of_revenue_gives_gross_margin():
    g = facts([fy("SalesRevenueNet", "2019-12-31", 1000), fy("Revenues", "2020-12-31", 820),
               fy("CostOfRevenue", "2019-12-31", 600), fy("CostOfRevenue", "2020-12-31", 540)])
    r = cr.replay_company(g)["covid-2020"]
    assert r["revenue_change_pct"] == -18.0
    assert r["gross_margin_change_pts"] == round((280 / 820 - 400 / 1000) * 100, 1)


def test_worst_quarter_year_on_year_and_derived_q4():
    pts = [fy("Revenues", "2019-12-31", 1000), fy("Revenues", "2020-12-31", 800)]
    for end, v in [("2019-03-31", 240), ("2019-06-30", 250), ("2019-09-30", 250),
                   ("2020-03-31", 230), ("2020-06-30", 150), ("2020-09-30", 190)]:
        pts.append(fy("Revenues", end, v, form="10-Q", start=None))
        pts[-1][1]["start"] = cr._d(end).replace(day=1).isoformat() if False else None
    # give the quarters proper 3-month starts
    from datetime import date, timedelta
    for tag, p in pts:
        if p["form"] == "10-Q":
            p["start"] = (date.fromisoformat(p["end"]) - timedelta(days=90)).isoformat()
    r = cr.replay_company(facts(pts))["covid-2020"]
    assert r["worst_quarter_yoy_pct"] == -40.0 and r["worst_quarter_end"] == "2020-06-30"


def test_peer_summary_and_comparison():
    peers = {f"P{i}": {"covid-2020": {"revenue_change_pct": v}} for i, v in enumerate([-10, -8, -4, 3])}
    s = cr.peer_summary(peers)["covid-2020"]
    assert s["n"] == 4 and s["median_revenue_change_pct"] == -6.0
    assert "worse" in cr.company_vs_peers(-18.0, s)
    assert cr.company_vs_peers(-6.5, s) == "about in line with the median peer"
    assert cr.company_vs_peers(None, s) is None and cr.peer_summary({})["covid-2020"] == {"n": 0}
