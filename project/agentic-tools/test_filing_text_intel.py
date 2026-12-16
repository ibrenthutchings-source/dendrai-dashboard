"""Concentration, Item 7A market risk and debt-covenant passes over 10-K text."""
import filing_text_intel as f


def _tx(out, tx):
    return out["evidence"].get(tx, [])


def test_single_customer_share_is_scored_by_size():
    t = "Sales to one customer, Customer A, accounted for 27% of our total revenue in fiscal 2025."
    out = f.analyze(t, "2026-02-20", "acc1")
    ev = _tx(out, "TX-STR")
    assert len(ev) == 1 and ev[0]["points"] == 1.0 and "27%" in ev[0]["label"]
    assert ev[0]["observed"]["accession"] == "acc1"


def test_only_the_worst_customer_item_is_emitted():
    t = ("Customer A accounted for 31% of revenue. Customer B accounted for 12% of revenue. "
         "Our top five customers accounted for 55% of net revenue.")
    ev = _tx(f.analyze(t), "TX-STR")
    assert len(ev) == 1 and ev[0]["points"] == 1.0  # 31% single (1.0) ties top-5 (1.0): never stacked


def test_no_customer_over_ten_percent_is_assessed_and_benign():
    ev = _tx(f.analyze("No single customer accounted for 10% or more of our revenue."), "TX-STR")
    assert len(ev) == 1 and ev[0]["points"] == 0.0


def test_end_market_and_geography_are_not_customer_concentration():
    t = ("Automotive customers accounted for 38% of revenue. Revenue from customers located in China was 22% of "
         "total revenue.")
    assert _tx(f.analyze(t), "TX-STR") == []


def test_supplier_scored_only_with_a_percentage():
    unq = f.analyze("We rely on a sole source supplier for key components. A single foundry makes our wafers.")
    assert _tx(unq, "TX-OPS") == [] and unq["concentration"]["unquantified_supply_mentions"] == 2
    q = f.analyze("One supplier accounted for 34% of our inventory purchases in fiscal 2025.")
    assert _tx(q, "TX-OPS")[0]["points"] == 1.2


_7A = ("Item 7A. Quantitative and Qualitative Disclosures About Market Risk\n\nInterest rate risk. A hypothetical 100 basis point "
       "increase in interest rates would reduce the fair value of our investment portfolio of $4.0 billion by approximately "
       "$120 million. Foreign currency risk. A hypothetical 10% adverse change in exchange rates would have reduced "
       "operating income by $80 million.\n\nItem 8. Financial Statements and Supplementary Data")
_TOC = "Item 7A. Quantitative and Qualitative Disclosures About Market Risk 52\nItem 8. Financial Statements 54\n\n"


def test_market_risk_takes_smallest_amount_per_sentence_and_skips_toc():
    mr = f.market_risk(_TOC + "Item 7. MD&A " + "x " * 50 + _7A)
    assert mr["status"] == "quantified" and {"interest rate", "foreign currency"} <= set(mr["exposures"])
    assert sorted(s["amount"] for s in mr["sensitivities"]) == [80e6, 120e6]  # not the $4.0B portfolio


def test_market_risk_scaled_to_operating_income():
    mr = f.market_risk(_7A)
    big = f.market_risk_evidence(mr, 400e6)["TX-MAC"][0]      # 120/400 = 30%
    small = f.market_risk_evidence(mr, 10e9)["TX-MAC"][0]     # 1.2%
    assert big["points"] == 1.0 and small["points"] == 0.0
    assert f.market_risk_evidence(mr, None) == {} and f.market_risk_evidence(mr, -5e6) == {}


def test_smaller_reporting_company_7a_is_not_required_not_clean():
    t = "Item 7A. Quantitative and Qualitative Disclosures About Market Risk\n\nAs a smaller reporting company we are not required to provide this information.\n\nItem 8. Financial Statements"
    mr = f.market_risk(t)
    assert mr["status"] == "not_required" and f.market_risk_evidence(mr, 1e9) == {}


def test_unquantified_7a_yields_no_evidence():
    t = "Item 7A. Quantitative and Qualitative Disclosures About Market Risk\n\nWe are exposed to interest rate and foreign currency risk.\n\nItem 8. Financial Statements"
    mr = f.market_risk(t)
    assert mr["status"] == "unquantified" and f.market_risk_evidence(mr, 1e9) == {}


def test_covenant_breach_scores_cap_and_liq():
    out = f.analyze("As of December 31, 2025 we were not in compliance with the leverage covenant under our credit agreement.")
    assert _tx(out, "TX-CAP")[0]["points"] == 2.0 and _tx(out, "TX-LIQ")[0]["points"] == 0.5
    assert "covenant_breach" in out["flags"]


def test_covenant_waiver_scores_less():
    out = f.analyze("In March we obtained a waiver of the interest coverage covenant from our lenders.")
    assert _tx(out, "TX-CAP")[0]["points"] == 1.0 and "covenant_waiver" in out["flags"]


def test_hypothetical_and_compliant_covenant_language_is_not_evidence():
    t = ("A breach of these covenants could result in an event of default. We were in compliance with all covenants. "
         "Failure to comply with the covenants may result in acceleration of our debt.")
    out = f.analyze(t)
    assert out["evidence"] == {}


def test_group_of_named_count_customers_is_summed():
    t = "Three direct customers accounted for 25 %, 18 %, and 13 % of our accounts receivable balance."
    c = f.concentration(t)
    assert c["customer_max"]["pct"] == 25 and c["customer_topn"]["pct"] == 56.0


def test_percent_far_from_customer_wording_is_not_a_disclosure():
    t = ("2025 Executive Overview: we grew revenue 25% as customers returned and our customer satisfaction improved, "
         "and operating margin was strong.")
    assert f.concentration(t)["customer_max"] is None
