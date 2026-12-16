"""Tranche 2: litigation & contingent liabilities (TX-LIT) and key-person & succession (TX-KEY)."""
import event_risk_map as erm
import filing_text_intel as f
import risk_factor_intel as rfi
import risk_taxonomy as rt
import allegation_intel as ai


def _row(res, tid):
    return next(r for r in res["risks"] if r["id"] == tid)


# ── taxonomy ────────────────────────────────────────────────────────────────
def test_new_categories_exist_have_impact_and_are_appended():
    ids = rt.TAXONOMY_IDS
    assert ids[14:16] == ["TX-LIT", "TX-KEY"] and ids.index("TX-TRD") == 13   # existing order untouched
    res = rt.score_taxonomy({})
    assert _row(res, "TX-LIT")["impact"] == 3 and _row(res, "TX-KEY")["impact"] == 3
    assert not _row(res, "TX-LIT")["assessed"] and not _row(res, "TX-KEY")["assessed"]


def test_benign_tax_benefit_does_not_make_litigation_look_assessed():
    assert not _row(rt.score_taxonomy({"utb_to_equity": 0.02}), "TX-LIT")["assessed"]
    adverse = _row(rt.score_taxonomy({"utb_to_equity": 0.20}), "TX-LIT")
    assert adverse["assessed"] and adverse["evidence"][0]["points"] == 0.8


def test_xbrl_litigation_exposure_scales_with_equity():
    row = _row(rt.score_taxonomy({"lit_exposure_to_equity": 0.30}), "TX-LIT")
    assert row["evidence"][0]["points"] == 1.5
    assert _row(rt.score_taxonomy({"lit_exposure_to_equity": 0.01}), "TX-LIT")["evidence"][0]["points"] == 0.0


def test_effective_tax_rate_swing_is_a_trend_item_on_frq():
    row = _row(rt.score_taxonomy({"etr_now": 0.30, "etr_swing": 0.18}), "TX-FRQ")
    e = [x for x in row["evidence"] if "tax rate" in x["label"]][0]
    assert e["points"] == 0.4 and e["trend"] is True
    calm = [x for x in _row(rt.score_taxonomy({"etr_now": 0.17, "etr_swing": 0.02}), "TX-FRQ")["evidence"] if "tax rate" in x["label"]][0]
    assert calm["points"] == 0.0


# ── 10-K text: litigation ──────────────────────────────────────────────────
LEGAL = ("Item 3. Legal Proceedings. In February 2018, a securities class action lawsuit was filed against the Company in the "
         "United States District Court. A putative derivative action is pending in the Court of Chancery and plaintiffs allege breach "
         "of fiduciary duty. The Company received a subpoena from the SEC in March 2025. The range of reasonably possible loss for "
         "these matters is up to $900 million in excess of amounts accrued. The Company has accrued $120 million for litigation.")


def test_described_matters_and_stated_exposure_are_extracted():
    lit = f.litigation(LEGAL)
    assert lit["status"] == "matters" and lit["n_matters"] >= 3
    assert lit["exposure"]["possible"]["amount"] == 900e6 and lit["exposure"]["accrual"]["amount"] == 120e6


def test_exposure_is_scaled_to_equity_per_request():
    lit = f.litigation(LEGAL)
    big = f.litigation_evidence(lit, 2e9)["TX-LIT"][0]      # 900M / 2B = 45%
    small = f.litigation_evidence(lit, 200e9)["TX-LIT"][0]  # 0.45%
    assert big["points"] == 1.5 and small["points"] == 0.0
    assert f.litigation_evidence(lit, None) == {} and f.litigation_evidence(lit, -5) == {}


def test_no_material_proceedings_is_assessed_and_benign():
    out = f.analyze("Item 3. Legal Proceedings. We are not currently a party to any material legal proceedings.")
    ev = out["evidence"]["TX-LIT"]
    assert len(ev) == 1 and ev[0]["points"] == 0.0


def test_risk_factor_language_and_generic_boilerplate_are_not_matters():
    t = ("• litigation, including class action lawsuits; We may be subject to legal proceedings from time to time. "
         "A class action could be filed against us if our stock price declines.")
    assert f.litigation(t)["n_matters"] == 0


def test_tax_interest_and_inventory_reserves_are_not_litigation_exposure():
    t = ("The amount of interest and penalties accrued as of December 31 was $2.60 billion. "
         "We recorded a provision for excess inventory purchase obligations of $1.5 billion related to a legal claim.")
    assert f.litigation(t)["exposure"] == {"possible": None, "accrual": None, "sought": None}


def test_damages_sought_count_at_half_weight():
    lit = f.litigation("The plaintiffs filed a complaint in court seeking damages of $1.0 billion in this litigation.")
    ev = f.litigation_evidence(lit, 4e9)["TX-LIT"][0]       # 0.5B / 4B = 12.5% -> 0.8
    assert ev["points"] == 0.8 and "half weight" in ev["label"]


# ── 8-K 5.02 -> TX-KEY ─────────────────────────────────────────────────────
def _routes(text, d=None):
    det = erm.extract_5_02_details(text)
    routes, _ = erm._routes_for_item("5.02", det)
    return {tx: (pts, why) for tx, pts, why in routes}


def test_sudden_ceo_exit_scores_higher_than_a_retirement():
    sudden = _routes("The Board terminated the Chief Executive Officer, effective immediately.")
    planned = _routes("The Chief Executive Officer will retire at year end and the Board named a successor.")
    assert sudden["TX-KEY"][0] == 1.5 and planned["TX-KEY"][0] == 0.8


def test_cfo_departure_and_interim_appointment_route_to_key_person():
    assert _routes("The Chief Financial Officer resigned effective immediately.")["TX-KEY"][0] == 1.0
    interim = _routes("The Board appointed John Doe as interim Chief Executive Officer.")
    assert interim["TX-KEY"][0] == 0.5 and "interim" in interim["TX-KEY"][1].lower()


def test_director_changes_and_compensation_only_do_not_touch_key_person():
    assert "TX-KEY" not in _routes("A director resigned from the Board.")
    assert "TX-KEY" not in _routes("The Compensation Committee approved a new employment agreement and equity award.")


def test_two_csuite_departures_in_a_year_add_a_cluster_item():
    from datetime import date
    today = date(2026, 12, 1)
    cfo = erm.extract_5_02_details("The Chief Financial Officer resigned.")
    evs = []
    for i, d in enumerate(("2026-09-01", "2026-06-01")):
        filing = {"items": "5.02", "date": d, "accession_number": f"A{i}", "item_descriptions": {}}
        filing["risk_routing"] = erm.route_filing(filing, {"5.02": cfo}, today=today)
        evs.append(filing)
    agg = erm.aggregate_evidence(evs, today=today)
    assert any("leadership bench" in e["label"] for e in agg["evidence"]["TX-KEY"])
    one = erm.aggregate_evidence(evs[:1], today=today)
    assert not any("leadership bench" in e["label"] for e in one["evidence"]["TX-KEY"])


# ── 10-K Item 1A topics + allegations ─────────────────────────────────────
def test_item_1a_topics_route_to_the_new_categories():
    assert rfi.classify("We may be unable to attract and retain key personnel and senior management.")["tx"] == "TX-KEY"
    assert rfi.classify("We are subject to class action litigation that could be costly.")["tx"] == "TX-LIT"
    assert rfi.classify("Changes in regulation could affect our business.")["tx"] == "TX-REG"
    assert rfi.classify("Our dual-class structure concentrates control with our founder.")["tx"] in ("TX-GOV", "TX-KEY")


def test_allegation_types_carry_litigation_and_key_person_routes():
    tx = lambda t: {r[0] for r in ai.ALLEGATION_TYPES[t]["routes"]}
    for t in ("securities_litigation", "antitrust", "corruption", "government_investigation", "export_violation"):
        assert "TX-LIT" in tx(t), t
    assert "TX-KEY" in tx("internal_investigation")
    assert all(r[0] in rt.TAXONOMY_IDS for a in ai.ALLEGATION_TYPES.values() for r in a["routes"])
