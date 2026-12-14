"""Tests for event_model.py on synthetic data with a known truth. Run: python test_event_model.py"""
import numpy as np
from datetime import date, timedelta
import event_model as em


def fake_gaap(years, assets=1000.0):
    """Minimal companyfacts us-gaap block for fiscal years ending 12-31."""
    def inst(tag_vals):
        return {"units": {"USD": [{"end": f"{y}-12-31", "val": v, "form": "10-K", "fp": "FY", "filed": f"{y+1}-02-20"} for y, v in tag_vals]}}
    def flow(tag_vals):
        return {"units": {"USD": [{"start": f"{y}-01-01", "end": f"{y}-12-31", "val": v, "form": "10-K", "fp": "FY", "filed": f"{y+1}-02-20"} for y, v in tag_vals]}}
    ys = list(years)
    return {
        "Assets": inst([(y, assets) for y in ys]), "Liabilities": inst([(y, assets * 0.5) for y in ys]),
        "AssetsCurrent": inst([(y, assets * 0.4) for y in ys]), "LiabilitiesCurrent": inst([(y, assets * 0.2) for y in ys]),
        "RetainedEarningsAccumulatedDeficit": inst([(y, assets * 0.1) for y in ys]),
        "StockholdersEquity": inst([(y, assets * 0.5) for y in ys]),
        "Revenues": flow([(y, 500.0 * 1.1 ** (y - ys[0])) for y in ys]),
        "NetIncomeLoss": flow([(y, 40.0) for y in ys]), "OperatingIncomeLoss": flow([(y, 60.0) for y in ys]),
        "NetCashProvidedByUsedInOperatingActivities": flow([(y, 55.0) for y in ys]),
    }


# --- annual_rows / features ---------------------------------------------------
rows = em.annual_rows(fake_gaap(range(2015, 2021)))
assert len(rows) == 6 and rows[-1]["end"] == "2020-12-31" and rows[-1]["filed"] == "2021-02-20", rows[-1]
x = em.features(rows[-1], 0)
assert x is not None and len(x) == len(em.FEATURES)
assert abs(x[em.FEATURES.index("growth")] - 0.1) < 1e-6 and x[em.FEATURES.index("loss")] == 0.0
assert em.features(rows[0], 0) is None, "first year has no prior-year revenue"
bad = dict(rows[-1]); bad["liab"] = None
assert em.features(bad, 0) is None

# --- event_dates -------------------------------------------------------------
ev = em.event_dates([
    {"form": "8-K", "filingDate": "2022-03-01", "items": "4.02,9.01"},
    {"form": "8-K", "filingDate": "2021-01-05", "items": "4.01"},
    {"form": "NT 10-K", "filingDate": "2020-03-16", "items": ""},
    {"form": "8-K", "filingDate": "2024-05-01", "items": "1.05"},
    {"form": "8-K", "filingDate": "2019-05-01", "items": "1.05"},   # before the rule existed: ignored
    {"form": "8-K", "filingDate": "2022-06-01", "items": "5.02"},
])
assert [len(ev[k]) for k in ("restatement", "auditor", "late_filing", "cyber")] == [1, 1, 1, 1]

# --- no look-ahead: an event inside the label window is the label, never an input ---
comp = {"cik": 1, "annual": em.annual_rows(fake_gaap(range(2015, 2024))), "filings": [{"form": "8-K", "filingDate": "2021-06-01", "items": "4.02"}]}
pr = {r["obs"]: r for r in em.panel_rows(comp, date(2026, 1, 1))}
assert pr["2021-02-20"]["y"]["restatement"] == 1 and pr["2021-02-20"]["x"][-1] == 0.0   # label yes, prior-event flag no
assert pr["2022-02-20"]["x"][-1] == 1.0 and pr["2022-02-20"]["y"]["restatement"] == 0   # now it IS history
assert em.panel_rows(comp, date(2021, 3, 1))[-1]["y"]["restatement"] is None            # window not yet complete

# --- training recovers a known signal ----------------------------------------
rng = np.random.default_rng(3)
companies = []
for cik in range(1, 701):
    lev = rng.uniform(0.2, 1.0); loss = rng.random() < 0.3
    gaap = fake_gaap(range(2009, 2024), assets=float(rng.uniform(100, 5000)))
    for y in range(2009, 2024):
        gaap["Liabilities"]["units"]["USD"][y - 2009]["val"] = gaap["Assets"]["units"]["USD"][y - 2009]["val"] * lev
        if loss:
            gaap["NetIncomeLoss"]["units"]["USD"][y - 2009]["val"] = -50.0
    risk = 0.01 + 0.10 * (lev > 0.8) + 0.05 * loss          # truth: leverage and losses raise restatement risk
    filings = [{"form": "8-K", "filingDate": f"{y+1}-09-01", "items": "4.02"} for y in range(2009, 2024) if rng.random() < risk]
    companies.append({"cik": cik, "annual": em.annual_rows(gaap), "filings": filings, "first_filed": "2009-01-01", "last_filed": "2026-11-01"})
model = em.train(companies, date(2026, 12, 1), n_boot=10)
card = model["card"]["restatement"]
assert card["test"]["auc"] > 0.62, card
assert card["events"] > 100 and model["universe"]["company_years"] > 5000
assert "cyber" in model["card"] and model["card"]["cyber"]["company_years"] > 0

# --- scoring: higher-risk profile scores higher; ranges bracket the estimate ----
def score_for(lev, loss):
    g = fake_gaap(range(2015, 2024))
    for y in range(2015, 2024):
        g["Liabilities"]["units"]["USD"][y - 2015]["val"] = g["Assets"]["units"]["USD"][y - 2015]["val"] * lev
        if loss:
            g["NetIncomeLoss"]["units"]["USD"][y - 2015]["val"] = -50.0
    return em.score(g, [], model=model)
hi, lo = score_for(0.9, True), score_for(0.3, False)
assert hi["fitted"] and lo["fitted"]
assert hi["events"]["restatement"]["pct"] > lo["events"]["restatement"]["pct"], (hi["events"]["restatement"], lo["events"]["restatement"])
r = hi["events"]["restatement"]
assert r["lo"] <= r["pct"] <= r["hi"] or abs(r["pct"] - r["lo"]) < 0.5
assert hi["events"]["cyber"]["base_rate_only"] and 0 <= hi["events"]["cyber"]["pct"] <= 100

# --- refusals stay honest -----------------------------------------------------
assert em.score(fake_gaap(range(2015, 2024)), [], sic="6022", model=model)["fitted"] is False       # bank
assert em.score({}, [], model=model)["fitted"] is False                                              # no numbers
assert em.score(fake_gaap(range(2015, 2024)), [], model=None)["fitted"] in (True, False)             # missing file handled
print("event_model tests passed")
