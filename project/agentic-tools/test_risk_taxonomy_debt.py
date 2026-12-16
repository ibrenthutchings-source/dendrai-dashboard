"""Debt-service / impairment rules added to TX-CAP and TX-FRQ."""
import risk_taxonomy as rt
import rss_ingest_service as rss


def _row(res, tid):
    return next(r for r in res["risks"] if r["id"] == tid)


def _labels(row):
    return [e["label"] for e in row["evidence"]]


def test_weak_interest_coverage_and_leverage_raise_cap():
    ratios = {"interest_coverage": 1.2, "net_debt": 900.0, "ebitda": 150.0, "maturity_to_liquid": 1.4}
    row = _row(rt.score_taxonomy(ratios), "TX-CAP")
    assert row["assessed"]
    assert sum(e["points"] for e in row["evidence"]) == 1.5 + 1.2 + 1.5  # coverage + maturities + 6.0x leverage


def test_net_cash_is_benign_but_assessed():
    row = _row(rt.score_taxonomy({"net_debt": -500.0, "ebitda": 300.0}), "TX-CAP")
    assert row["assessed"] and sum(e["points"] for e in row["evidence"]) == 0.0


def test_net_debt_with_negative_ebitda_is_flagged():
    row = _row(rt.score_taxonomy({"net_debt": 200.0, "ebitda": -10.0}), "TX-CAP")
    assert any("non-positive EBITDA" in l for l in _labels(row))


def test_missing_debt_inputs_add_no_evidence():
    row = _row(rt.score_taxonomy({}), "TX-CAP")
    assert not row["assessed"]
    row = _row(rt.score_taxonomy({"interest_coverage": None, "maturity_to_liquid": None}), "TX-CAP")
    assert not row["assessed"]


def test_goodwill_share_and_impairment_feed_frq():
    row = _row(rt.score_taxonomy({"goodwill_intang_share": 0.55, "goodwill_impairment_share": 0.03}), "TX-FRQ")
    pts = {e["label"].split(" ")[0]: e for e in row["evidence"]}
    assert sum(e["points"] for e in row["evidence"]) == 0.8 + 1.2
    assert any(e["trend"] for e in row["evidence"])  # the realised charge is a recent change


def test_zero_impairment_adds_nothing():
    row = _row(rt.score_taxonomy({"goodwill_intang_share": 0.1, "goodwill_impairment_share": 0.0}), "TX-FRQ")
    assert sum(e["points"] for e in row["evidence"]) == 0.0


def test_audit_articles_reach_tx_aud_beyond_the_domain_cap():
    ids = rss.domain_taxonomy_ids(["Financial Reporting"])
    assert "TX-AUD" not in ids and len(ids) == 3          # why the domain match alone can never reach it
    routed = rss.route_audit(ids, "PCAOB sanctions auditor over internal control failures")
    assert routed[-1] == "TX-AUD" and routed[:3] == ids
    assert rss.route_audit(ids, "Quarterly earnings beat expectations") == ids
