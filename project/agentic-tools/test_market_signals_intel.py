"""Form 4 insider trades and Schedule 13D activism -> small trend evidence."""
from datetime import date

import market_signals_intel as m
import risk_taxonomy as rt

TODAY = date(2026, 12, 1)


def _form4(owner="Jane Roe", title="Chief Financial Officer", code="S", shares=10000, price=100.0, disposed="D",
           after=20000, officer=1, director=0, plan=False, foot=""):
    return f"""<ownershipDocument>
  <issuer><issuerCik>0000000001</issuerCik></issuer>
  {'<aff10b5One>1</aff10b5One>' if plan else ''}
  <reportingOwner><reportingOwnerId><rptOwnerName>{owner}</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isDirector>{director}</isDirector><isOfficer>{officer}</isOfficer><officerTitle>{title}</officerTitle></reportingOwnerRelationship></reportingOwner>
  <nonDerivativeTable><nonDerivativeTransaction>
    <transactionDate><value>2026-11-10</value></transactionDate>
    <transactionCoding><transactionCode>{code}</transactionCode></transactionCoding>
    <transactionAmounts><transactionShares><value>{shares}</value></transactionShares>
      <transactionPricePerShare><value>{price}</value></transactionPricePerShare>
      <transactionAcquiredDisposedCode><value>{disposed}</value></transactionAcquiredDisposedCode></transactionAmounts>
    <postTransactionAmounts><sharesOwnedFollowingTransaction><value>{after}</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
  </nonDerivativeTransaction></nonDerivativeTable>
  <footnotes>{foot}</footnotes>
</ownershipDocument>"""


def _sum(*xmls):
    return m.summarise_form4([t for x in xmls for t in m.parse_form4(x)])


def test_parse_reads_owner_role_price_and_holding():
    t = m.parse_form4(_form4())[0]
    assert t["owner"] == "Jane Roe" and t["officer"] and t["code"] == "S" and t["disposed"]
    assert t["shares"] == 10000 and t["price"] == 100.0 and t["owned_after"] == 20000 and not t["plan_10b5_1"]


def test_garbage_and_oversized_xml_yield_nothing():
    assert m.parse_form4("not xml") is None and m.parse_form4("") is None and m.parse_form4("<a>" + "x" * 300_000) is None
    assert m.parse_form4("<ownershipDocument></ownershipDocument>") == []      # readable, no trades


def test_only_discretionary_open_market_trades_by_insiders_count():
    plan = _sum(_form4(plan=True))
    assert plan["sellers"] == 0                                   # 10b5-1 plan
    assert _sum(_form4(code="F"))["sellers"] == 0                 # tax withholding
    assert _sum(_form4(code="A", disposed="A"))["sellers"] == 0   # award
    assert _sum(_form4(foot="Sold under a Rule 10b5-1 trading plan"))["sellers"] == 0
    assert _sum(_form4(officer=0, director=0))["sellers"] == 0    # a pure 10% owner is not insider confidence
    assert _sum(_form4())["sellers"] == 1


def test_cluster_of_discretionary_sellers_is_small_trend_evidence_on_governance():
    sm = _sum(*[_form4(owner=f"O{i}", shares=5000, price=100.0) for i in range(3)])   # 3 x $500k
    ev = m.form4_evidence(sm, 3)["TX-GOV"]
    assert len(ev) == 1 and ev[0]["points"] == 0.4 and ev[0]["trend"] is True and ev[0]["source"] == m.SRC_F4


def test_ordinary_selling_emits_no_evidence():
    assert m.form4_evidence(_sum(_form4(after=500000), _form4(owner="B", after=500000)), 2) == {}   # 2 small-fraction sellers, below the cluster bar
    assert m.form4_evidence(_sum(_form4(shares=100)), 1) == {}                  # tiny


def test_ceo_cfo_selling_a_quarter_of_their_holding_is_flagged():
    sm = _sum(_form4(title="Chief Executive Officer", shares=30000, price=100.0, after=60000))   # 33% of holding, $3M
    ev = m.form4_evidence(sm, 1)["TX-GOV"]
    assert ev[0]["points"] == 0.3 and "Chief Executive Officer" in ev[0]["label"]
    assert m.form4_evidence(_sum(_form4(title="Chief Executive Officer", shares=1000, after=500000)), 1) == {}


def test_insider_buying_is_mitigating_and_buyers_block_the_selling_cluster():
    buys = _sum(_form4(owner="A", code="P", disposed="A"), _form4(owner="B", code="P", disposed="A"))
    assert m.form4_evidence(buys, 2)["TX-GOV"][0]["points"] == -0.3
    mixed = _sum(*[_form4(owner=f"S{i}", shares=5000) for i in range(3)], _form4(owner="Buyer", code="P", disposed="A"))
    assert all(e["points"] != 0.4 for e in m.form4_evidence(mixed, 4).get("TX-GOV", []))


# ── Schedule 13D ───────────────────────────────────────────────────────────
ACTIVIST = ("Item 4. Purpose of Transaction. The Reporting Persons intend to engage in discussions with the Board and management "
            "regarding strategic alternatives and may nominate candidates for election to the Board. Item 5. Interest in Securities")
PASSIVE = "Item 4. Purpose of Transaction. The shares were acquired for investment purposes. Item 5. Interest in Securities"


def test_13d_intent_is_read_from_item_4():
    assert m.classify_13d_intent(ACTIVIST) == "activist"
    assert m.classify_13d_intent(PASSIVE) == "passive"
    assert m.classify_13d_intent("") == "unknown"


def _f(form, d, acc="0001"):
    return {"form": form, "date": d, "accession_number": acc, "primary_document": "x.htm"}


def test_new_activist_13d_scores_strategic_and_governance():
    ev = m.thirteen_d_evidence([_f("SCHEDULE 13D", "2026-10-15")], "activist", TODAY)
    assert ev["TX-STR"][0]["points"] == 0.5 and ev["TX-GOV"][0]["points"] == 0.6
    passive = m.thirteen_d_evidence([_f("SCHEDULE 13D", "2026-10-15")], "passive", TODAY)
    assert passive["TX-GOV"][0]["points"] == 0.1


def test_amendment_only_is_weaker_and_old_13d_is_ignored():
    amend = m.thirteen_d_evidence([_f("SCHEDULE 13D/A", "2026-10-15")], "activist", TODAY)
    assert list(amend) == ["TX-STR"] and amend["TX-STR"][0]["points"] == 0.2
    assert m.thirteen_d_evidence([_f("SCHEDULE 13D", "2025-01-15")], "activist", TODAY) == {}


# ── orchestration (offline) ────────────────────────────────────────────────
def test_analyze_end_to_end_with_injected_fetchers():
    m._CACHE.clear()
    forms = ["4"] * 3 + ["SCHEDULE 13D"]
    sub = {"filings": {"recent": {
        "form": forms, "filingDate": ["2026-11-20", "2026-11-18", "2026-11-15", "2026-11-01"],
        "accessionNumber": ["a1", "a2", "a3", "d1"], "primaryDocument": ["xslF345X05/f1.xml", "xslF345X05/f2.xml", "xslF345X05/f3.xml", "d.htm"]}}}
    owners = {"a1": "O1", "a2": "O2", "a3": "O3"}
    fetch_xml = lambda cik, f: _form4(owner=owners[f["accession_number"]], shares=5000, price=100.0)
    out = m.analyze("ZZZ", "1", sub, fetch_xml=fetch_xml, fetch_text=lambda c, f: ACTIVIST, today=date(2026, 12, 1))
    assert out["form4"]["sellers"] == 3 and out["form4"]["filings_read"] == 3
    assert out["schedule_13d"]["intent"] == "activist"
    assert {"TX-GOV", "TX-STR"} <= set(out["evidence"]) and len(out["evidence"]["TX-GOV"]) == 2   # the selling cluster + the 13D holder
    assert out["not_covered"] and all(tx in rt.TAXONOMY_IDS for tx in out["evidence"])


def test_unreadable_form4s_are_reported_not_silently_clean():
    m._CACHE.clear()
    sub = {"filings": {"recent": {"form": ["4"], "filingDate": ["2026-11-20"], "accessionNumber": ["a1"], "primaryDocument": ["f.xml"]}}}
    out = m.analyze("ZZZ", "2", sub, fetch_xml=lambda c, f: "", fetch_text=lambda c, f: "", today=date(2026, 12, 1))
    assert out["evidence"] == {} and any("none could be read" in g for g in out["gaps"])
