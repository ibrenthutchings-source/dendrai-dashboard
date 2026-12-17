#!/usr/bin/env python3
"""
Out-of-time backtest of the deterministic financial risk scores against what companies
actually filed in the following 12 months (restatement 8-K 4.02, auditor change 8-K 4.01,
late-filing NT 10-K). Uses the cached EDGAR panel from event_build.py; no network.

Question answered: do the scores DISCRIMINATE (rank riskier company-years above safer ones),
and do they add anything over the naive rule "it had a bad event recently"?

    python backtest_scores.py            # prints a table, writes backtest_scores.json

Split: fit on the earlier ~65% of years, test on later years the fit never saw (same rule as
event_model.train). AUC confidence intervals come from a bootstrap that resamples COMPANIES, not
rows, because one company's years are correlated.

NOT covered: the composite category scores in risk-engine.js (they need a point-in-time replay of
filings, 8-K text, FRED and RSS through the JS engine) and any score that depends on news or
allegations. This tests the financial-ratio layer only.
"""
from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import numpy as np

import event_model as em

CACHE = Path(__file__).parent / ".event_cache"
FEATURES = em.FEATURES if hasattr(em, "FEATURES") else None
# index into em.features() output
IDX = {"size": 0, "sales_growth": 1, "roa": 2, "leverage": 3, "accruals": 4, "altman_z2": 5, "loss": 6, "prior_event": 7}
# direction: +1 means a HIGHER value is riskier; -1 means LOWER is riskier
SCORES = {"altman_z2": -1, "accruals": +1, "leverage": +1, "roa": -1, "loss": +1, "size": -1, "sales_growth": -1,
          "prior_event": +1, "m_partial": +1}
# m_partial = the SGI and TATA terms of Beneish M (0.892*SGI + 4.679*TATA). The cached panel has no
# receivables / COGS / PP&E / SG&A, so DSRI, GMI, AQI, DEPI, SGAI cannot be rebuilt here. This is a
# PARTIAL M-score test, not the full one. It is scoring-only: never fed to the fitted model.
IDX["m_partial"] = 8


def load():
    rows = []
    for f in CACHE.glob("*.json"):
        c = json.loads(f.read_text(encoding="utf-8"))
        if c.get("skipped") or not c.get("annual"):
            continue
        for r in em.panel_rows(c, date.today()):
            r["cik"] = c["cik"]
            rows.append(r)
    return [r for r in rows if r["y"]["restatement"] is not None]


def boot_auc(y, s, groups, n=300, seed=7):
    rng = np.random.default_rng(seed)
    ug = np.unique(groups)
    by = {g: np.where(groups == g)[0] for g in ug}
    out = []
    for _ in range(n):
        pick = rng.choice(ug, len(ug))
        idx = np.concatenate([by[g] for g in pick])
        if y[idx].sum() >= 3 and (1 - y[idx]).sum() >= 3:
            out.append(em.auc(y[idx], s[idx]))
    return (float(np.percentile(out, 5)), float(np.percentile(out, 95))) if out else (None, None)


def lift_top_quintile(y, s):
    cut = np.quantile(s, 0.8)
    top = y[s >= cut]
    return float(top.mean() / y.mean()) if y.mean() > 0 and len(top) else None


def main():
    L = load()
    X = np.array([r["x"] for r in L])
    years = np.array([int(r["obs"][:4]) for r in L])
    cik = np.array([r["cik"] for r in L])
    split = int(np.percentile(years, 65))
    tr, te = years <= split, years > split
    Xs = np.column_stack([X, 0.892 * (X[:, IDX["sales_growth"]] + 1.0) + 4.679 * X[:, IDX["accruals"]]])
    mu, sd = X.mean(0), X.std(0)
    sd[sd < 1e-9] = 1.0
    Z = (X - mu) / sd
    res = {"split_year": split, "train_rows": int(tr.sum()), "test_rows": int(te.sum()),
           "test_companies": int(len(np.unique(cik[te]))), "events": {}}
    print(f"train <= {split}: {tr.sum()} company-years | test > {split}: {te.sum()} "
          f"({len(np.unique(cik[te]))} companies)\n")
    for ev in ("restatement", "auditor", "late_filing"):
        y = np.array([r["y"][ev] for r in L], dtype=float)
        yt = y[te]
        out = {"test_events": int(yt.sum()), "base_rate_pct": round(float(yt.mean()) * 100, 2), "scores": {}}
        print(f"== {ev}: {int(yt.sum())} events in {te.sum()} test rows (base {yt.mean()*100:.2f}%)")
        print(f"   {'score':<14}{'AUC':>7}   90% CI          top-quintile lift")
        for name, sign in SCORES.items():
            s = sign * Xs[te, IDX[name]]
            a = em.auc(yt, s)
            lo, hi = boot_auc(yt, s, cik[te])
            lf = lift_top_quintile(yt, s)
            out["scores"][name] = {"auc": round(a, 3), "ci90": [None if lo is None else round(lo, 3),
                                   None if hi is None else round(hi, 3)], "top_quintile_lift": None if lf is None else round(lf, 2)}
            ci = f"[{lo:.3f}, {hi:.3f}]" if lo is not None else "n/a"
            print(f"   {name:<14}{a:>7.3f}   {ci:<16}{'' if lf is None else f'{lf:.2f}x'}")
        w = em.fit_logistic(Z[tr], y[tr])
        p = em._sigmoid(np.column_stack([np.ones(te.sum()), Z[te]]) @ w)
        a = em.auc(yt, p)
        lo, hi = boot_auc(yt, p, cik[te])
        lf = lift_top_quintile(yt, p)
        out["fitted_model"] = {"auc": round(a, 3), "ci90": [round(lo, 3), round(hi, 3)], "top_quintile_lift": round(lf, 2)}
        print(f"   {'FITTED MODEL':<14}{a:>7.3f}   [{lo:.3f}, {hi:.3f}]   {lf:.2f}x")
        # Does the model beat the naive prior-event rule? paired bootstrap on the AUC difference
        naive = X[te, IDX["prior_event"]]
        rng = np.random.default_rng(11)
        ug = np.unique(cik[te]); by = {g: np.where(cik[te] == g)[0] for g in ug}
        diffs = []
        for _ in range(300):
            idx = np.concatenate([by[g] for g in rng.choice(ug, len(ug))])
            if yt[idx].sum() >= 3:
                diffs.append(em.auc(yt[idx], p[idx]) - em.auc(yt[idx], naive[idx]))
        d = float(np.mean(diffs)); dlo, dhi = float(np.percentile(diffs, 5)), float(np.percentile(diffs, 95))
        out["model_minus_naive_prior_event_auc"] = {"mean": round(d, 3), "ci90": [round(dlo, 3), round(dhi, 3)]}
        print(f"   model minus 'prior event' rule: {d:+.3f} AUC  90% CI [{dlo:+.3f}, {dhi:+.3f}]\n")
        res["events"][ev] = out
    Path(__file__).with_name("backtest_scores.json").write_text(json.dumps(res, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
