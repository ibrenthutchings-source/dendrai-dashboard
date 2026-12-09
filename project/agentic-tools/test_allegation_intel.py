"""allegation_intel: allegations / investigations -> evidence with status, reliability and impact.

Fixtures reuse the wording of NVIDIA's Form NT 10-Q (2026-12-04) and ordinary 10-K risk-factor
boilerplate, so the tests pin both halves of the behaviour: real disclosures are caught, hypothetical
risk language is not."""
from datetime import date

import pytest

import allegation_intel as a

TODAY = date(2026, 12, 9)

NT = (
    "On November 8, 2026, following media reports, the Board of Directors of NVIDIA commenced an independent "
    "investigation of its CEO's relationship with a former executive of Megaspeed International Pte. Ltd. "
    "The independent members of the Board have retained outside counsel to conduct the investigation. "
    "In addition, the investigation is reviewing whether there have been violations of export control rules. "
    "In connection with the above matters, NVIDIA identified material weaknesses in its internal control over "
    "financial reporting, or ICFR. "
    "Management's conclusion with respect to the effectiveness of ICFR as of January 25, 2026 should no longer be relied upon. "
    "NVIDIA is re-evaluating certain shipments of controlled products in Taiwan for compliance with U.S. rules and regulations. "
    "NVIDIA is also re-evaluating and reviewing its disclosures following recent hearings before U.S. Congressional committees. "
    "These material weaknesses could result in a material misstatement of future financial statements."
)
BOILERPLATE = (
    "If we fail to maintain effective internal control, a material weakness could harm our business. "
    "Our export control compliance could be challenged and violations may result in penalties. "
    "Our audit of internal control over financial reporting included assessing the risk that a material weakness exists. "
    "We have trade secrets and a secret sauce for our China sales agreements, which may be difficult to protect. "
    "Statements as to the potential identification of additional material weaknesses are forward-looking statements."
)


def types(text):
    return {i["type"] for i in a.scan_filing_text(text, source="x", when="2026-12-04")}


def test_nt_10q_disclosures_are_caught():
    assert {"control_weakness", "export_violation", "icfr_non_reliance",
            "internal_investigation", "government_investigation"} <= types(NT)


def test_hypothetical_and_boilerplate_language_is_not_an_allegation():
    assert types(BOILERPLATE) == set()


def test_hypothetical_clause_in_a_disclosure_is_dropped():
    got = [i["snippet"] for i in a.scan_filing_text(NT, source="x", when="2026-12-04")]
    assert not any("could result in a material misstatement" in s for s in got)


def test_sentence_split_keeps_us_and_initials_together():
    s = a._sentences("NVIDIA is re-evaluating shipments for compliance with U.S. rules and regulations of export control today. "
                     "Ajay K. Puri was a former executive of the company and a subject of the review.")
    assert len(s) == 2 and s[0].endswith("today.") and "K. Puri" in s[1]


def test_negated_weakness_is_not_flagged():
    assert types("Management identified no material weakness in internal control over financial reporting as of year end.") == set()


def test_antitrust_finding_is_a_regulator_action_not_an_export_violation():
    t = types("China's antitrust regulators published their preliminary finding that our compliance with U.S. export controls discriminated against customers.")
    assert "export_violation" not in t and "antitrust" in t


def test_china_secret_deal_needs_a_deal_a_secret_and_china_but_not_trade_secrets():
    assert "undisclosed_arrangement" in {i["type"] for i in a.classify_article(
        "Nvidia made 'non-public' agreement with China, top lawyer tells Congress", "", url="https://www.bbc.com/x",
        source_domain="bbc.com", published="2026-12-08", company_terms=["nvidia"])}
    assert not a.classify_article("Nvidia protects trade secrets in China sales", "", url="", source_domain="reuters.com",
                                  published="2026-12-08", company_terms=["nvidia"])


def test_article_must_name_the_company():
    assert a.classify_article("Acme chip smuggling probe widens", "", url="", source_domain="reuters.com",
                              published="2026-12-08", company_terms=["nvidia"]) == []


def test_reliability_tiers():
    assert a.reliability_of("justice.gov") == "primary" and a.reliability_of("www.reuters.com".replace("www.", "")) == "press"
    assert a.reliability_of("randomblog.example") == "low" and a.reliability_of("news.sec.gov") == "primary"


def _news(domain, title, when="2026-12-07", atype="export_violation"):
    return a._mk_item(atype, title, source=f"News ({domain})", when=when, reliability=a.reliability_of(domain),
                      company_filing=False, domain=domain)


def test_low_reliability_hearsay_is_recorded_but_not_scored():
    out = a.build_evidence([_news("randomblog.example", "Nvidia accused of smuggling chips")], TODAY)
    ev = [e for lst in out["evidence"].values() for e in lst]
    assert ev and all(e["points"] == 0 for e in ev)
    assert out["review"] and out["review"][0]["why"].startswith("Unverified source")


def test_press_allegation_scores_more_when_corroborated():
    one = a.build_evidence([_news("reuters.com", "Nvidia accused of export violation")], TODAY)
    two = a.build_evidence([_news("reuters.com", "Nvidia accused of export violation"),
                            _news("wsj.com", "Nvidia faces export violation allegations")], TODAY)
    p = lambda o: sum(e["points"] for e in o["evidence"]["TX-TRD"])
    assert 0 < p(one) < p(two)


def test_company_filing_is_scored_in_full_and_states_impact():
    items = a.scan_filing_text(NT, source="NT 10-Q (Form 12b-25)", when="2026-12-04")
    out = a.build_evidence(items, TODAY)
    trd = out["evidence"]["TX-TRD"][0]
    assert trd["points"] == 2.5 and trd["observed"]["status"] == "disclosed" and trd["observed"]["link_kind"] == "direct"
    assert "TX-AUD" in out["evidence"] and "TX-GOV" in out["evidence"]          # contingent / direct knock-ons
    kinds = {(r["type"], r["tx"]): r["kind"] for r in out["impact"]}
    assert kinds[("export_violation", "TX-REV")] == "contingent"


def test_converging_allegations_are_flagged_as_one_matter():
    out = a.build_evidence(a.scan_filing_text(NT, source="x", when="2026-12-04"), TODAY)
    assert out["patterns"] and out["patterns"][0]["label"] == "Converging allegations"


def test_category_points_are_capped_and_strongest_effect_gets_budget_first():
    items = a.scan_filing_text(NT, source="x", when="2026-12-04")
    out = a.build_evidence(items, TODAY)
    for tx, lst in out["evidence"].items():
        assert sum(e["points"] for e in lst) <= a.MAX_POINTS_PER_CATEGORY + 1e-9
    aud = out["evidence"]["TX-AUD"]
    assert aud[0]["observed"]["allegation_type"] == "icfr_non_reliance"            # strongest first


def test_old_items_age_out():
    out = a.build_evidence([_news("reuters.com", "Nvidia accused of export violation", when="2022-01-01")], TODAY)
    assert out["evidence"] == {}


def test_company_denial_is_carried_to_the_reviewer():
    items = [_news("reuters.com", "Nvidia denies export violation allegations, calls claims baseless")]
    out = a.build_evidence(items, TODAY)
    assert out["review"][0]["company_denies"] is True


def test_10q_item_4_adverse_conclusion_scores_and_effective_is_benign():
    bad = ("Item 4. Controls and Procedures Our management concluded that our disclosure controls and procedures were not effective "
           "because of a material weakness in internal control over financial reporting. " + "x " * 120 + "Part II Item 1. Legal Proceedings")
    r = a.analyze_10q_controls(bad, "2026-08-26", "acc")
    assert "10q_disclosure_controls_not_effective" in r["flags"] and r["evidence"]["TX-AUD"][0]["points"] > 0
    good = ("Item 4. Controls and Procedures Our management concluded that our disclosure controls and procedures were effective. "
            "There were no changes in our internal control over financial reporting. " + "x " * 120 + "Part II Item 1. Legal Proceedings")
    g = a.analyze_10q_controls(good, "2026-08-26", "acc")
    assert g["flags"] == [] and g["evidence"]["TX-AUD"][0]["points"] == 0


def test_8k_other_event_acquisition_routes_to_strategic_transactions():
    items = a.classify_8k_other_event(
        "On September 2, 2026, the registrant entered into a definitive agreement to acquire Hugging Face, Inc. (the Target). "
        "The transaction is subject to regulatory approvals.", when="2026-09-03")
    out = a.build_evidence(items, TODAY)
    assert "TX-STR" in out["evidence"] and out["evidence"]["TX-STR"][0]["observed"]["allegation_type"] == "transaction"


def test_icfr_non_reliance_supersedes_stale_effective_conclusion(monkeypatch):
    nt = {"form": "NT 10-Q", "date": "2026-12-04", "accession_number": "0001-26-1", "primary_document": "x.htm", "items": ""}
    monkeypatch.setattr("edgar_tool.parse_filings", lambda sub, forms: {f: ([nt] if f == "NT 10-Q" else []) for f in forms})
    monkeypatch.setattr("edgar_tool.fetch_filing_text", lambda cik, f: NT)
    monkeypatch.setattr(a, "fetch_news", lambda *x, **k: {"items": [], "gaps": [], "cached": False, "queries": 0})
    a._FILING_CACHE.clear()
    r = a.analyze("ZZZ", "ZZZ Corp", "0000000001", {}, today=TODAY)
    assert r["supersedes"] and "late_filing" in r["flags"] and "icfr_non_reliance" in r["flags"]
    assert r["filings_checked"][0]["form"] == "NT 10-Q"


def test_news_failure_is_reported_as_a_gap_not_as_no_allegations(monkeypatch):
    import rss_ingest_service as rss
    monkeypatch.setattr(rss, "_fetch_raw", lambda url, timeout=12: None)
    a._NEWS_CACHE.clear()
    r = a.fetch_news("Gapco", ["gapco"], now=1.0)
    assert r["items"] == [] and len(r["gaps"]) == len(a.news_queries("Gapco"))


def test_bullet_points_are_sentence_boundaries():
    s = a._sentences("NVIDIA determined that: • Management's conclusion on ICFR as of January 25, 2026 should no longer be relied upon. "
                     "• The auditor's report on ICFR should no longer be relied upon either.")
    assert any(x.startswith("Management's conclusion") for x in s)
    assert "icfr_non_reliance" in {i["type"] for i in a.scan_filing_text(
        "NVIDIA determined that: • Management's conclusion on ICFR as of January 25, 2026 should no longer be relied upon.", source="x", when="2026-12-04")}


def test_types_summary_leads_with_the_item_the_status_came_from():
    filing = a.scan_filing_text(NT, source="NT 10-Q", when="2026-12-04")
    news = [_news("reuters.com", "Justice Department indicts executive in Nvidia chip smuggling case", when="2026-12-08")]
    t = {x["type"]: x for x in a.build_evidence(filing + news, TODAY)["types"]}
    assert t["export_violation"]["status"] == "disclosed" and t["export_violation"]["lead"]["source"] == "NT 10-Q"
    assert t["export_violation"]["corroboration"] == 1                      # the Reuters item corroborates, it does not lead


# ── the framework is issuer-agnostic: nothing below involves NVIDIA, chips or China ─────────────────
def _art(title, domain="reuters.com", terms=("acme",), when="2026-12-05"):
    return a.classify_article(title, "", url=f"https://www.{domain}/x", source_domain=domain, published=when,
                              company_terms=list(terms))


@pytest.mark.parametrize("title,expected", [
    ("Acme pays $120 million to settle FCPA bribery charges over Brazilian contracts", "corruption"),
    ("EU competition authority opens antitrust investigation into Acme's bundling practices", "antitrust"),
    ("Shareholders file securities class action against Acme after short-seller report", "securities_litigation"),
    ("Former Acme auditor turned whistleblower alleges accounting fraud in revenue recognition", "whistleblower_fraud"),
    ("Acme accused of secret deal with Russian state-owned bank to evade sanctions", "undisclosed_arrangement"),
    ("Acme discloses material weakness in internal controls, delays annual report", "control_weakness"),
    ("Acme faces DOJ probe over sanctions violations in Iran shipments", "export_violation"),
])
def test_allegation_types_apply_to_any_issuer(title, expected):
    assert expected in {i["type"] for i in _art(title)}


def test_compliance_programme_boilerplate_is_not_a_corruption_or_antitrust_matter():
    assert types("We maintain policies and training designed to prevent violations of the FCPA and the UK Bribery Act. "
                 "We are subject to antitrust and competition laws in the jurisdictions where we operate.") == set()


def test_realised_corruption_in_a_filing_is_caught():
    assert "corruption" in types("In March 2026 we received a subpoena from the SEC regarding alleged improper payments "
                                 "by a foreign subsidiary under the FCPA.")


def test_multiword_names_must_match_in_full_and_ambiguous_names_need_a_qualifier():
    ua = a.company_terms("UAL", "United Airlines Holdings, Inc.")
    assert "united airlines" in ua and "united" not in ua
    assert not a._mentions("United Nations warns of famine", ua) and a._mentions("United Airlines grounds fleet", ua)
    tg = a.company_terms("TGT", "TARGET CORP")
    assert not a._mentions("Prosecutors name a target of the probe", tg)
    assert a._mentions("Target Corporation shares fall after earnings", tg) and a._mentions("TGT slides", tg)
    assert a._mentions("Meta faces EU fine", a.company_terms("META", "Meta Platforms, Inc."))
    assert a.is_ambiguous("Target Corp") and not a.is_ambiguous("NVIDIA CORP")


def test_news_query_subject_is_qualified_for_ambiguous_names():
    q = dict(a.news_queries("Target", "TGT"))["investigation"]
    assert '"Target Corporation"' in q and '"TGT stock"' in q
    assert '"NVDA"' in dict(a.news_queries("Nvidia", "NVDA"))["trade"]
    assert {"trade", "corruption", "litigation", "resolution", "primary"} <= {t for t, _ in a.news_queries("Acme", "ACME")}


def test_a_closed_matter_carries_less_weight_than_an_open_one():
    open_ = _news("reuters.com", "SEC opens investigation into Acme accounting", when="2026-10-01", atype="whistleblower_fraud")
    closed = _news("reuters.com", "SEC closes investigation into Acme with no action", when="2026-12-01", atype="whistleblower_fraud")
    assert closed["status"] == "closed" and a._multiplier("closed", "press", 1) == 0.3
    only_open = a.build_evidence([open_], TODAY)
    both = a.build_evidence([open_, closed], TODAY)
    p = lambda o: sum(e["points"] for lst in o["evidence"].values() for e in lst)
    assert p(both) < p(only_open)                                   # later closure lowers the risk
    assert both["types"][0]["status"] == "closed"


def test_an_open_item_reported_after_a_closure_wins():
    closed = _news("reuters.com", "SEC closes investigation into Acme with no action", when="2026-09-01", atype="whistleblower_fraud")
    reopened = _news("reuters.com", "SEC reopens probe into Acme accounting, issues subpoena", when="2026-12-01", atype="whistleblower_fraud")
    assert a.build_evidence([closed, reopened], TODAY)["types"][0]["status"] in ("under_investigation", "alleged")


def test_foreign_private_issuer_filings_are_read(monkeypatch):
    sixk = {"form": "6-K", "date": "2026-11-20", "accession_number": "0002-26-1", "primary_document": "a.htm", "items": ""}
    twentyf = {"form": "20-F", "date": "2026-04-01", "accession_number": "0002-26-0", "primary_document": "b.htm", "items": ""}
    nt = {"form": "NT 20-F", "date": "2026-12-01", "accession_number": "0002-26-2", "primary_document": "c.htm", "items": ""}
    by = {"6-K": [sixk], "20-F": [twentyf], "NT 20-F": [nt]}
    monkeypatch.setattr("edgar_tool.parse_filings", lambda sub, forms: {f: by.get(f, []) for f in forms})
    texts = {"0002-26-1": "The Company received a subpoena from the Department of Justice regarding alleged bribery of officials.",
             "0002-26-0": "Nothing adverse is reported in this annual report.",
             "0002-26-2": "The Company identified material weaknesses in its internal control over financial reporting."}
    monkeypatch.setattr("edgar_tool.fetch_filing_text", lambda cik, f: texts[f["accession_number"]])
    a._FILING_CACHE.clear()
    r = a.collect_filing_items("0000000002", {}, today=TODAY)
    forms = {c["form"] for c in r["checked"]}
    assert {"6-K", "20-F", "NT 20-F"} <= forms
    assert {"corruption", "control_weakness", "late_filing"} <= {i["type"] for i in r["items"]}
