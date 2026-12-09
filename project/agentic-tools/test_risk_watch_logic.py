"""risk_watch_logic: what counts as new information that warrants re-assessing a company's risks."""
from datetime import date, timedelta

import pytest

import risk_watch_logic as w

TODAY = date.today().isoformat()


def T(status="alleged", rel="press", mult=0.25, corr=1, filing=False, label="Export-control / sanctions violation", denies=False):
    return {"label": label, "status": status, "reliability": rel, "multiplier": mult, "corroboration": corr,
            "from_filing": filing, "denies": denies, "lead": "x"}


def S(types=None, cats=None, withdrawn=False, filings=None):
    return {"v": 1, "types": types or {}, "cats": cats or {}, "withdrawn_controls": withdrawn, "news_complete": True,
            "filings": filings or []}


def F(form, items=(), when=None, acc="1"):
    return {"sig": f"{form}:{acc}", "form": form, "date": when or TODAY, "items": list(items)}


def kinds(d):
    return [c["kind"] for c in d["reasons"]]


def test_first_observation_is_a_baseline_not_a_trigger():
    d = w.diff(None, S({"a": T()}))
    assert d["first"] and not d["material"]


def test_no_change_is_not_material():
    s = S({"a": T()}, {"TX-TRD": 1.0})
    assert not w.diff(s, s)["material"]


def test_new_matter_with_weight_is_material_but_hearsay_is_only_noted():
    d = w.diff(S(), S({"a": T(mult=0.25)}))
    assert d["material"] and kinds(d) == ["new_matter"] and d["direction"] == "up"
    h = w.diff(S(), S({"a": T(rel="low", mult=0.0)}))
    assert not h["material"] and h["changes"][0]["kind"] == "noted"


def test_status_escalation_is_material():
    d = w.diff(S({"a": T("alleged", "press", 0.25)}), S({"a": T("under_investigation", "primary", 1.0)}))
    assert kinds(d) == ["escalated"] and "alleged → under investigation" in d["reasons"][0]["text"]
    assert "press → primary" in d["reasons"][0]["text"]


def test_a_second_outlet_that_changes_the_weight_is_material_but_repetition_is_not():
    assert kinds(w.diff(S({"a": T(mult=0.25, corr=1)}), S({"a": T(mult=0.5, corr=2)}))) == ["strengthened"]
    d = w.diff(S({"a": T(mult=0.5, corr=2)}), S({"a": T(mult=0.5, corr=5)}))
    assert not d["material"] and d["changes"][0]["kind"] == "repeated"


def test_closure_lowers_risk_and_is_material():
    d = w.diff(S({"a": T("under_investigation", "primary", 1.0)}), S({"a": T("closed", "primary", 0.3)}))
    assert kinds(d) == ["closed"] and d["direction"] == "down"


def test_weight_drop_is_material_downward():
    d = w.diff(S({"a": T("alleged", "press", 0.5, 2)}), S({"a": T("alleged", "press", 0.25, 1)}))
    assert kinds(d) == ["weakened"] and d["direction"] == "down"


def test_a_news_matter_missing_from_search_results_is_not_resolution():
    d = w.diff(S({"a": T(filing=False)}), S())
    assert not d["material"] and d["changes"][0]["kind"] == "absent"


def test_a_company_filing_matter_ageing_out_is_material_downward():
    d = w.diff(S({"a": T("disclosed", "primary", 1.0, filing=True)}), S())
    assert kinds(d) == ["aged_out"] and d["direction"] == "down"


def test_withdrawn_controls_conclusion_is_material():
    d = w.diff(S(withdrawn=False), S(withdrawn=True))
    assert kinds(d) == ["controls_withdrawn"]


def test_category_points_shift_of_half_a_point_is_material_smaller_is_not():
    assert kinds(w.diff(S(cats={"TX-AUD": 1.0}), S(cats={"TX-AUD": 1.6}))) == ["category_shift"]
    d = w.diff(S(cats={"TX-AUD": 1.0}), S(cats={"TX-AUD": 1.3}))
    assert not d["material"] and d["cat_delta"] == {"TX-AUD": 0.3}
    dn = w.diff(S(cats={"TX-AUD": 3.0}), S(cats={"TX-AUD": 1.0}))
    assert dn["direction"] == "down"


@pytest.mark.parametrize("form,items,kind", [
    ("NT 10-Q", [], "late_filing"), ("NT 10-K", [], "late_filing"), ("NT 20-F", [], "late_filing"),
    ("10-K/A", [], "amended_report"), ("10-Q/A", [], "amended_report"),
    ("10-Q", [], "periodic_report"), ("10-K", [], "periodic_report"),
    ("8-K", ["4.02", "9.01"], "current_report"), ("8-K", ["8.01"], "current_report"), ("8-K", ["5.02"], "current_report"),
])
def test_new_risk_bearing_filings_are_material(form, items, kind):
    d = w.diff(S(filings=[F("8-K", ["2.02"], acc="0")]), S(filings=[F("8-K", ["2.02"], acc="0"), F(form, items, acc="9")]))
    assert kind in kinds(d)


def test_earnings_release_and_exhibit_only_8k_are_not_material():
    d = w.diff(S(), S(filings=[F("8-K", ["2.02", "9.01"]), F("4"), F("144")]))
    assert not d["material"]


def test_back_filled_history_is_not_news():
    old = (date.today() - timedelta(days=200)).isoformat()
    assert not w.diff(S(), S(filings=[F("NT 10-Q", when=old)]))["material"]


def test_direction_mixed_when_one_matter_rises_and_another_falls():
    prev = S({"a": T("alleged", "press", 0.25), "b": T("under_investigation", "primary", 1.0, label="Antitrust")})
    cur = S({"a": T("disclosed", "primary", 1.0), "b": T("closed", "primary", 0.3, label="Antitrust")})
    assert w.diff(prev, cur)["direction"] == "mixed"


def test_describe_is_notification_sized():
    prev, cur = S(), S({"a": T()}, filings=[F("NT 10-Q")])
    txt = w.describe(w.diff(prev, cur))
    assert "New:" in txt and "NT 10-Q" in txt


def test_summarize_digest_roundtrip():
    analysis = {"types": [{"type": "x", "label": "L", "status": "disclosed", "reliability": "primary", "multiplier": 1.0,
                           "corroboration": 3, "from_filing": True, "company_denies": False, "lead": {"snippet": "hi"}}],
                "impact": [{"tx": "TX-AUD", "points": 2.0}, {"tx": "TX-AUD", "points": 1.0}, {"tx": "TX-REG", "points": 0.5}],
                "supersedes": [{"x": 1}], "gaps": ["News query 'trade' could not be fetched"], "news": {"queries": 8}}
    s = w.summarize(analysis, [F("NT 10-Q")])
    assert s["cats"] == {"TX-AUD": 3.0, "TX-REG": 0.5} and s["withdrawn_controls"] and not s["news_complete"]
    assert s["types"]["x"]["from_filing"] and s["filings"][0]["form"] == "NT 10-Q"


def test_recent_filings_trims_and_sorts():
    today = date(2026, 12, 9)
    fm = {"NT 10-Q": [{"form": "NT 10-Q", "date": "2026-12-04", "accession_number": "a", "items": ""}],
          "8-K": [{"form": "8-K", "date": "2026-11-23", "accession_number": "b", "items": "5.02,9.01"},
                  {"form": "8-K", "date": "2024-01-01", "accession_number": "old", "items": "8.01"}]}
    r = w.recent_filings(fm, today)
    assert [f["sig"] for f in r] == ["NT 10-Q:a", "8-K:b"] and r[1]["items"] == ["5.02", "9.01"]
