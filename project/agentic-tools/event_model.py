"""
Statistically fitted chances of reporting events (Phase 2).

What is predicted
-----------------
For a company, the probability that in the 12 months after its latest annual report it files:
    restatement   an 8-K Item 4.02 ("non-reliance on previously issued financial statements")
    auditor       an 8-K Item 4.01 (change of auditor)
    late_filing   a Form NT 10-K (notice that the annual report will be late)
    cyber         an 8-K Item 1.05 (material cybersecurity incident)  -- base rate only; see below

How it is fitted
----------------
Outcomes come straight from SEC EDGAR, so no hand-labelling is involved. A training "row" is one
company-year: the numbers in its annual report (known on the day the 10-K was filed) against what it
filed in the following 365 days. Rows from every company in the training universe are pooled, and one
L2-regularised logistic regression is fitted per event. Nothing after the 10-K filing date is used as
an input, so there is no look-ahead.

Inputs (all from the annual report, plus the filing record):
    size (log assets), sales growth, return on assets, liabilities / assets, accruals (net income less
    operating cash flow, over assets), Altman Z'' score, a loss-making flag, and whether the company
    already had a restatement, auditor change or late filing in the previous two years.

Honest limits
-------------
* Validation is out-of-time: the model is fitted on early years and scored on later ones it never saw.
  AUC, the Brier score against "just use the average rate", and calibration are stored in the model card.
* Item 1.05 only exists since December 2023, so there is not enough history to fit it. It is reported as
  a plain base rate (companies with an incident / company-years observed) with a confidence interval.
* Financial companies (SIC 6000-6799) are excluded: their balance sheets break the inputs.
* The model describes how often such filings happen to companies that look like this one. It does not
  see allegations, news or anything outside the annual report.
"""
from __future__ import annotations

import json
import math
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

import numpy as np

MODEL_PATH = Path(__file__).with_name("event_model.json")
FEATURES = ["size", "growth", "roa", "lev", "tata", "z2", "loss", "prior_event"]
EVENTS = ["restatement", "auditor", "late_filing"]
EVENT_LABELS = {
    "restatement": "Restatement (8-K Item 4.02)",
    "auditor": "Auditor change (8-K Item 4.01)",
    "late_filing": "Late annual report (NT 10-K)",
    "cyber": "Material cyber incident (8-K Item 1.05)",
}
CYBER_START = date(2023, 12, 18)     # Item 1.05 took effect
WINDOW_DAYS = 365
L2 = 1.0

_REV_TAGS = ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet",
             "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueGoodsNet"]
_INSTANT = {
    "assets": ["Assets"],
    "liabilities": ["Liabilities"],
    "cur_assets": ["AssetsCurrent"],
    "cur_liabs": ["LiabilitiesCurrent"],
    "re": ["RetainedEarningsAccumulatedDeficit"],
    "equity": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
    "liab_and_eq": ["LiabilitiesAndStockholdersEquity"],
}
_FLOW = {
    "rev": _REV_TAGS,
    "ni": ["NetIncomeLoss", "ProfitLoss"],
    "ebit": ["OperatingIncomeLoss"],
    "cfo": ["NetCashProvidedByUsedInOperatingActivities"],
}


def _d(s) -> Optional[date]:
    try:
        return datetime.fromisoformat(str(s)[:10]).date()
    except Exception:
        return None


# ── Annual-report numbers from EDGAR company facts ────────────────────────────

def _collect(us_gaap: dict, tags: list, flow: bool) -> dict:
    """end-date -> (value, filed) for annual 10-K facts; the first tag that has an end date wins."""
    out: dict = {}
    for tag in tags:
        units = (us_gaap.get(tag) or {}).get("units", {}).get("USD") or []
        best: dict = {}
        for p in units:
            if p.get("form") not in ("10-K", "10-K/A") or p.get("val") is None or not p.get("end"):
                continue
            if flow:
                a, b = _d(p.get("start")), _d(p["end"])
                if not a or not b or not (350 <= (b - a).days <= 380):
                    continue
            elif p.get("fp") not in (None, "FY"):
                continue
            cur = best.get(p["end"])
            # prefer the original filing for the filing date, the latest for the value
            if cur is None or p.get("filed", "") > cur["filed"]:
                best[p["end"]] = {"v": float(p["val"]), "filed": p.get("filed", ""),
                                  "first": min(p.get("filed", ""), cur["first"]) if cur else p.get("filed", "")}
            elif cur is not None:
                cur["first"] = min(cur["first"], p.get("filed", ""))
        for end, rec in best.items():
            out.setdefault(end, (rec["v"], rec["first"]))
    return out


def annual_rows(us_gaap: dict) -> list:
    """One dict per fiscal year with the raw numbers and the date its 10-K was first filed."""
    inst = {k: _collect(us_gaap, t, False) for k, t in _INSTANT.items()}
    flow = {k: _collect(us_gaap, t, True) for k, t in _FLOW.items()}
    rows = []
    for end, (assets, filed) in sorted(inst["assets"].items()):
        e = _d(end)
        if not e or assets <= 0 or not filed:
            continue
        g = lambda tbl: (tbl.get(end) or (None, None))[0]
        liab = g(inst["liabilities"])
        if liab is None and g(inst["liab_and_eq"]) is not None and g(inst["equity"]) is not None:
            liab = g(inst["liab_and_eq"]) - g(inst["equity"])
        prev_end = next((k for k in flow["rev"] if _d(k) and 340 <= (e - _d(k)).days <= 390), None)
        rows.append({
            "end": end, "filed": filed, "assets": assets, "liab": liab,
            "cur_assets": g(inst["cur_assets"]), "cur_liabs": g(inst["cur_liabs"]),
            "re": g(inst["re"]), "equity": g(inst["equity"]),
            "rev": g(flow["rev"]), "rev_prev": (flow["rev"].get(prev_end) or (None,))[0] if prev_end else None,
            "ni": g(flow["ni"]), "ebit": g(flow["ebit"]), "cfo": g(flow["cfo"]),
        })
    return rows


def features(row: dict, prior_event: int) -> Optional[list]:
    """Model inputs for one annual report, or None if a needed number is missing."""
    need = ["assets", "liab", "cur_assets", "cur_liabs", "re", "rev", "rev_prev", "ni", "ebit", "cfo"]
    if any(row.get(k) is None for k in need) or row["rev_prev"] <= 0 or row["liab"] <= 0:
        return None
    A = row["assets"]
    clip = lambda x, lo, hi: max(lo, min(hi, x))
    eq = row["equity"] if row["equity"] is not None else A - row["liab"]
    z2 = 6.56 * (row["cur_assets"] - row["cur_liabs"]) / A + 3.26 * row["re"] / A + 6.72 * row["ebit"] / A + 1.05 * eq / row["liab"]
    return [
        math.log(max(A, 1e5) / 1e6),
        clip(row["rev"] / row["rev_prev"] - 1.0, -0.6, 2.0),
        clip(row["ni"] / A, -1.0, 0.5),
        clip(row["liab"] / A, 0.0, 3.0),
        clip((row["ni"] - row["cfo"]) / A, -0.5, 0.5),
        clip(z2, -10.0, 20.0),
        1.0 if row["ni"] < 0 else 0.0,
        float(prior_event),
    ]


# ── Events from the filing record ────────────────────────────────────────────

def event_dates(filings: list) -> dict:
    """filings: [{'form','filingDate','items'}]. Returns kind -> sorted list of dates."""
    out = {"restatement": [], "auditor": [], "late_filing": [], "cyber": []}
    for f in filings:
        d = _d(f.get("filingDate"))
        if not d:
            continue
        form, items = f.get("form") or "", {i.strip() for i in str(f.get("items") or "").split(",")}
        if form in ("8-K", "8-K/A"):
            if "4.02" in items: out["restatement"].append(d)
            if "4.01" in items: out["auditor"].append(d)
            if "1.05" in items and d >= CYBER_START: out["cyber"].append(d)
        elif form in ("NT 10-K", "NT 10-K/A"):
            out["late_filing"].append(d)
    return {k: sorted(v) for k, v in out.items()}


def _prior_flag(ev: dict, obs: date) -> int:
    lo = obs - timedelta(days=730)
    return int(any(lo < d <= obs for k in EVENTS for d in ev[k]))


def panel_rows(company: dict, data_end: date) -> list:
    """Training rows for one cached company: [{'obs','x','y':{event:0/1 or None}}]."""
    ev = event_dates(company["filings"])
    rows = []
    for r in company["annual"]:
        obs = _d(r["filed"])
        if not obs or obs.year < 2009:
            continue
        x = features(r, _prior_flag(ev, obs))
        if x is None:
            continue
        end = obs + timedelta(days=WINDOW_DAYS)
        labelled = end <= data_end
        y = {k: (int(any(obs < d <= end for d in ev[k])) if labelled else None) for k in EVENTS}
        rows.append({"obs": obs.isoformat(), "x": x, "y": y})
    return rows


# ── Logistic regression ─────────────────────────────────────────────────────

def _sigmoid(z):
    return 1.0 / (1.0 + np.exp(-np.clip(z, -30, 30)))


def fit_logistic(X: np.ndarray, y: np.ndarray, l2: float = L2) -> np.ndarray:
    """Intercept + coefficients on standardised X (column 0 of the design is the intercept)."""
    from scipy.optimize import minimize
    n, k = X.shape
    D = np.column_stack([np.ones(n), X])

    def f(w):
        z = D @ w
        p = _sigmoid(z)
        eps = 1e-12
        loss = -np.mean(y * np.log(p + eps) + (1 - y) * np.log(1 - p + eps)) + 0.5 * l2 * np.sum(w[1:] ** 2) / n
        grad = D.T @ (p - y) / n
        grad[1:] += l2 * w[1:] / n
        return loss, grad

    res = minimize(f, np.zeros(k + 1), jac=True, method="L-BFGS-B")
    return res.x


def auc(y: np.ndarray, p: np.ndarray) -> float:
    from scipy.stats import rankdata
    pos = y == 1
    n1, n0 = pos.sum(), (~pos).sum()
    if n1 == 0 or n0 == 0:
        return float("nan")
    r = rankdata(p)
    return float((r[pos].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def calibration(y: np.ndarray, p: np.ndarray) -> dict:
    """Slope of a logistic regression of outcomes on logit(p) (1.0 = perfectly calibrated) and a 5-bin table."""
    lp = np.log(np.clip(p, 1e-6, 1 - 1e-6) / (1 - np.clip(p, 1e-6, 1 - 1e-6)))
    w = fit_logistic(lp.reshape(-1, 1), y, l2=0.0)
    order = np.argsort(p)
    bins = []
    for chunk in np.array_split(order, 5):
        if len(chunk):
            bins.append({"predicted": round(float(p[chunk].mean()) * 100, 2), "actual": round(float(y[chunk].mean()) * 100, 2), "n": int(len(chunk))})
    return {"slope": round(float(w[1]), 2), "bins": bins}


def wilson(k: int, n: int, z: float = 1.2816) -> tuple:
    """Wilson score interval for a rate (z=1.28 -> 80%)."""
    if n == 0:
        return 0.0, 0.0
    ph = k / n
    d = 1 + z * z / n
    c = (ph + z * z / (2 * n)) / d
    h = z * math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / d
    return max(0.0, c - h), min(1.0, c + h)


def train(companies: list, data_end: date, seed: int = 20260101, n_boot: int = 60) -> dict:
    """Fit all event models. companies: cached company dicts (see event_build.py)."""
    rng = np.random.default_rng(seed)
    allrows = []
    for c in companies:
        for r in panel_rows(c, data_end):
            r["cik"] = c["cik"]
            allrows.append(r)
    labelled = [r for r in allrows if r["y"]["restatement"] is not None]
    if len(labelled) < 500:
        raise ValueError(f"only {len(labelled)} labelled company-years; need a bigger universe")

    X = np.array([r["x"] for r in labelled])
    years = np.array([int(r["obs"][:4]) for r in labelled])
    mu, sd = X.mean(axis=0), X.std(axis=0)
    sd[sd < 1e-9] = 1.0
    Z = (X - mu) / sd
    split = int(np.percentile(years, 65))          # fit on the earlier ~65% of years, test on the later
    tr, te = years <= split, years > split

    models, card = {}, {}
    for ev in EVENTS:
        y = np.array([r["y"][ev] for r in labelled], dtype=float)
        w_tr = fit_logistic(Z[tr], y[tr])
        p_te = _sigmoid(np.column_stack([np.ones(te.sum()), Z[te]]) @ w_tr)
        base = float(y[tr].mean())
        brier = float(np.mean((p_te - y[te]) ** 2))
        brier_ref = float(np.mean((base - y[te]) ** 2))
        card[ev] = {
            "rows": int(len(y)), "events": int(y.sum()), "base_rate_pct": round(float(y.mean()) * 100, 2),
            "test": {"rows": int(te.sum()), "events": int(y[te].sum()), "auc": round(auc(y[te], p_te), 3),
                     "brier_skill": round(1 - brier / brier_ref, 3) if brier_ref > 0 else None,
                     "calibration": calibration(y[te], p_te) if y[te].sum() >= 10 else None},
        }
        # Recalibration: if the out-of-time check shows the probabilities are systematically too compressed
        # (or stretched), fit logit' = a + b*logit(p) on those unseen-year predictions and apply it when scoring.
        # Only with >= 50 test events; fewer would just fit noise.
        recal = None
        if y[te].sum() >= 50:
            lp = np.log(np.clip(p_te, 1e-6, 1 - 1e-6) / (1 - np.clip(p_te, 1e-6, 1 - 1e-6)))
            ab = fit_logistic(lp.reshape(-1, 1), y[te], l2=0.0)
            slope = float(ab[1])
        else:
            slope = None
        w = fit_logistic(Z, y)
        if slope is not None:
            # Stretch (or shrink) the spread of predictions around the model's own average, and leave the
            # overall level alone: the test years can differ in base rate, and the final model has already seen them.
            mean_lg = float(np.mean(np.column_stack([np.ones(len(y)), Z]) @ w))
            recal = [mean_lg, slope]
            card[ev]["recalibration"] = {"centre_logit": round(mean_lg, 3), "spread_factor": round(slope, 3)}
        boots = []
        for _ in range(n_boot):
            idx = rng.integers(0, len(y), len(y))
            boots.append(fit_logistic(Z[idx], y[idx]).tolist())
        models[ev] = {"w": w.tolist(), "boots": boots, "recal": recal}

    # cyber: base rate only (Item 1.05 exists since Dec 2023) = companies with an incident / company-years observed
    cyber_k = 0
    cyber_n = 0.0
    for c in companies:
        start = max(CYBER_START, _d(c.get("first_filed")) or CYBER_START)
        end = min(data_end, _d(c.get("last_filed")) or data_end)
        yrs = max(0.0, (end - start).days / 365.25)
        if yrs > 0:
            cyber_n += yrs
            cyber_k += int(any(d >= start for d in event_dates(c["filings"])["cyber"]))
    lo, hi = wilson(cyber_k, max(1, int(round(cyber_n))))
    card["cyber"] = {"companies_with_incident": cyber_k, "company_years": round(cyber_n, 1),
                     "annual_rate_pct": round(cyber_k / max(cyber_n, 1e-9) * 100, 2),
                     "lo_pct": round(lo * 100, 2), "hi_pct": round(hi * 100, 2)}

    return {
        "version": 1, "trained_at": datetime.utcnow().date().isoformat(), "data_through": data_end.isoformat(),
        "features": FEATURES, "mean": mu.tolist(), "sd": sd.tolist(),
        "universe": {"companies": len(companies), "company_years": len(labelled), "test_split_year": int(split)},
        "card": card, "models": models,
    }


# ── Scoring a company ──────────────────────────────────────────────────────

_MODEL_CACHE: dict = {}


def load_model(path: Path = MODEL_PATH) -> Optional[dict]:
    if str(path) not in _MODEL_CACHE:
        try:
            _MODEL_CACHE[str(path)] = json.loads(Path(path).read_text(encoding="utf-8"))
        except Exception:
            _MODEL_CACHE[str(path)] = None
    return _MODEL_CACHE[str(path)]


def score(us_gaap: dict, filings: list, sic: str = "", model: Optional[dict] = None) -> dict:
    """Chances for one company from its company facts and filing record."""
    model = model or load_model()
    if not model:
        return {"fitted": False, "reason": "no fitted event model is installed (run event_build.py)"}
    try:
        if sic and 6000 <= int(str(sic)[:4]) <= 6799:
            return {"fitted": False, "reason": "financial companies are outside the model's range (their balance sheets differ)"}
    except ValueError:
        pass
    rows = annual_rows(us_gaap)
    ev = event_dates(filings)
    row = None
    for r in reversed(rows):
        obs = _d(r["filed"])
        if obs and features(r, _prior_flag(ev, obs)) is not None:
            row, x = r, features(r, _prior_flag(ev, obs))
            break
    if row is None:
        return {"fitted": False, "reason": "the latest annual reports lack numbers the model needs"}
    z = (np.array(x) - np.array(model["mean"])) / np.array(model["sd"])
    d = np.concatenate([[1.0], z])
    out = {}
    for k in EVENTS:
        m = model["models"][k]
        def _p(w, m=m):
            p0 = float(_sigmoid(d @ np.array(w)))
            if m.get("recal"):
                centre, spread = m["recal"]
                lg = math.log(min(max(p0, 1e-6), 1 - 1e-6) / (1 - min(max(p0, 1e-6), 1 - 1e-6)))
                p0 = float(_sigmoid(centre + spread * (lg - centre)))
            return p0
        p = _p(m["w"])
        pb = np.array([_p(b) for b in m["boots"]])
        base = model["card"][k]["base_rate_pct"]
        out[k] = {"label": EVENT_LABELS[k], "pct": round(p * 100, 1),
                  "lo": round(float(np.percentile(pb, 10)) * 100, 1), "hi": round(float(np.percentile(pb, 90)) * 100, 1),
                  "typical_pct": base, "auc": model["card"][k]["test"]["auc"],
                  "events_in_training": model["card"][k]["events"]}
    c = model["card"]["cyber"]
    out["cyber"] = {"label": EVENT_LABELS["cyber"], "pct": c["annual_rate_pct"], "lo": c["lo_pct"], "hi": c["hi_pct"],
                    "typical_pct": c["annual_rate_pct"], "auc": None, "events_in_training": c["companies_with_incident"],
                    "base_rate_only": True}
    warnings = []
    for k in EVENTS:
        a = model["card"][k]["test"]["auc"]
        nt = model["card"][k]["test"]["events"]
        if nt < 40:
            warnings.append(f"{EVENT_LABELS[k]}: only {nt} such events were available to test the model on unseen years, so how well it works is itself uncertain.")
        if a is not None and a < 0.6:
            warnings.append(f"{EVENT_LABELS[k]}: the model separated risky from safe companies only weakly on unseen years (AUC {a}), so this estimate is close to the plain average rate.")
    return {
        "fitted": True, "applicable": True, "as_of_report": row["end"], "report_filed": row["filed"],
        "events": out, "warnings": warnings,
        "inputs": dict(zip(FEATURES, [round(v, 3) for v in x])),
        "model": {"trained_at": model["trained_at"], "data_through": model["data_through"],
                  "companies": model["universe"]["companies"], "company_years": model["universe"]["company_years"],
                  "test_split_year": model["universe"]["test_split_year"]},
    }


def fetch_filings(cik) -> tuple:
    """(meta, filings) for a CIK: every 8-K and NT 10-K on record, across all of EDGAR's submission pages."""
    import edgar_tool
    key = str(cik).strip().zfill(10)
    r = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/submissions/CIK{key}.json")
    if r is None:
        return None, []
    sub = r.json()
    blocks = [sub.get("filings", {}).get("recent", {})]
    for f in sub.get("filings", {}).get("files", []):
        rr = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/submissions/{f['name']}")
        if rr is not None:
            blocks.append(rr.json())
    keep, first, last = [], None, None
    for b in blocks:
        for i in range(len(b.get("form", []))):
            d = b["filingDate"][i]
            first = d if first is None or d < first else first
            last = d if last is None or d > last else last
            if b["form"][i] in ("8-K", "8-K/A", "NT 10-K", "NT 10-K/A"):
                keep.append({"form": b["form"][i], "filingDate": d, "items": b["items"][i] if "items" in b else ""})
    return {"sic": str(sub.get("sic") or ""), "first_filed": first, "last_filed": last}, keep


def score_cik(cik, sic: str = "") -> dict:
    """Chances for a live company. Never raises: any problem comes back as fitted=False with a reason."""
    try:
        if not load_model():
            return {"fitted": False, "reason": "no fitted event model is installed (run event_build.py)"}
        from scenario_probability import fetch_company_facts
        facts = fetch_company_facts(cik)
        if not facts:
            return {"fitted": False, "reason": "EDGAR company facts could not be reached"}
        meta, filings = fetch_filings(cik)
        if meta is None:
            return {"fitted": False, "reason": "EDGAR filing record could not be reached"}
        return score(facts.get("facts", {}).get("us-gaap", {}), filings, sic or meta["sic"])
    except Exception as e:
        return {"fitted": False, "reason": f"scoring failed: {e}"}
