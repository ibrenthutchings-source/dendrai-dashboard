"""Holding-company reorganisations: the ticker moves to a successor CIK with no history."""
import edgar_tool as e

EXPLANATORY = ("Explanatory Note On July 1, 2026, Exxon Mobil Corporation, a New Jersey corporation and the predecessor "
               "registrant (“ ExxonMobil ”), completed its previously announced redomiciliation reorganization.")


def test_predecessor_name_is_parsed_from_the_8k12b():
    assert e._predecessor_name(EXPLANATORY) == "Exxon Mobil Corporation"
    alt = "Acme Holdings Inc. (the “Predecessor”) merged into the registrant."
    assert e._norm_company(e._predecessor_name(alt)) == e._norm_company("Acme Holdings Inc.")
    assert e._predecessor_name("Quarterly results were strong.") is None


def test_company_name_normalisation_matches_edgar_registered_names():
    assert e._norm_company("Exxon Mobil Corporation") == e._norm_company("EXXON MOBIL CORP")
    assert e._norm_company("Acme Incorporated") == e._norm_company("ACME, INC.")
    assert e._norm_company("Exxon Mobil Corp") != e._norm_company("ExxonMobil Holdings Corp")


def _pt(end, val, form="10-K", filed="2026-01-01"):
    return {"end": end, "val": val, "form": form, "fp": "FY", "filed": filed, "start": None}


def test_xbrl_merge_keeps_predecessor_history_and_successor_latest():
    succ = {"Revenue": {"tag": "R", "data_points": [_pt("2026-09-30", 5, "10-Q", "2026-11-02")]}}
    pred = {"Revenue": {"tag": "R", "data_points": [_pt("2025-12-31", 100), _pt("2024-12-31", 90)]},
            "NetIncome": {"tag": "N", "data_points": [_pt("2025-12-31", 10)]}}
    m = e._merge_xbrl(succ, pred)
    assert [p["end"] for p in m["Revenue"]["data_points"]] == ["2026-09-30", "2025-12-31", "2024-12-31"]
    assert "NetIncome" in m and not e._has_annual_facts(succ) and e._has_annual_facts(m)


def test_merged_filings_carry_their_own_cik(monkeypatch):
    sub = {"filings": {"recent": {"form": ["10-Q"], "filingDate": ["2026-11-02"], "accessionNumber": ["N-1"],
                                  "primaryDocument": ["q.htm"]}}}
    psub = {"filings": {"recent": {"form": ["10-K"], "filingDate": ["2026-02-18"], "accessionNumber": ["O-1"],
                                   "primaryDocument": ["k.htm"], "items": [""]}, "files": []}}

    class R:
        def json(self):
            return psub
    monkeypatch.setattr(e, "_get_safe", lambda url, **kw: R())
    e._merge_predecessor_filings(sub, "2115436", "34088")
    f = e.parse_filings(sub, {"10-K", "10-Q"})
    assert f["10-K"][0]["cik"] == "0000034088" and f["10-Q"][0]["cik"] == "0002115436"
    assert len(sub["filings"]["recent"]["items"]) == 2          # parallel arrays stay aligned


def test_ordinary_filer_never_triggers_a_predecessor_lookup(monkeypatch):
    calls = []
    monkeypatch.setattr(e, "_get_safe", lambda *a, **k: calls.append(a) or None)
    e._PRED_CACHE.clear()
    sub = {"filings": {"recent": {"form": ["10-Q", "8-K"], "filingDate": ["2026-05-01", "2026-04-01"],
                                  "accessionNumber": ["a", "b"], "primaryDocument": ["a.htm", "b.htm"]}}}
    assert e.find_predecessor("123", sub) is None      # no 8-K12B: nothing fetched, nothing guessed
    assert calls == []
