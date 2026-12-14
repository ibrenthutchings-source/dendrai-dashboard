"""Tests for scenario_probability.py. Run: python test_scenario_probability.py"""
import time
from datetime import date, timedelta
import numpy as np
from scenario_probability import fit_scenario_probabilities, MIN_QUARTERS


def make(n, c=0.01, phi=0.6, sd=0.04, seed=1, start_rev=1000.0, gap_at=None):
    """Quarterly revenue whose YoY log growth truly follows AR(1)."""
    rng = np.random.default_rng(seed)
    y = c / (1 - phi)
    rev = [start_rev * (1 + 0.01 * i) for i in range(4)]
    for _ in range(n - 4):
        y = c + phi * y + rng.normal(0, sd)
        rev.append(rev[-4] * np.exp(y))
    d = date(2012, 3, 31)
    out = []
    for i, v in enumerate(rev):
        out.append({"quarter_end": (d + timedelta(days=91 * i + (200 if gap_at is not None and i >= gap_at else 0))).isoformat(), "value": v})
    return out


t0 = time.time()
r = fit_scenario_probabilities(make(44))
dt = time.time() - t0
assert r["fitted"], r
p = r["probabilities"]
assert p["bear"]["pct"] + p["base"]["pct"] + p["bull"]["pct"] == 100
for k in p.values():
    assert 0 <= k["lo"] <= k["pct"] + 1 and k["pct"] - 1 <= k["hi"] <= 100
assert abs(r["model"]["persistence"] - 0.6) < 0.3, r["model"]
assert r["backtest"]["n"] >= 8, r["backtest"]
# calibration on data where the model is true: coverage is near nominal on average (short samples run a little low)
cov = np.mean([fit_scenario_probabilities(make(52, seed=s))["backtest"]["coverage_80"] for s in range(8)])
assert 0.62 <= cov <= 0.92, cov
assert r["reliability"] in ("good", "fair", "low")
print("fitted ok:", p, "persistence", r["model"]["persistence"], "backtest", r["backtest"], f"{dt:.1f}s")

# more volatile company -> wider spread -> larger Bear and Bull probabilities
calm = fit_scenario_probabilities(make(44, sd=0.02))["probabilities"]
wild = fit_scenario_probabilities(make(44, sd=0.10))["probabilities"]
assert wild["bear"]["pct"] > calm["bear"]["pct"] and wild["base"]["pct"] < calm["base"]["pct"], (calm, wild)

# deterministic
assert fit_scenario_probabilities(make(44)) == r

# too little history, or a gap that leaves too few unbroken quarters
short = fit_scenario_probabilities(make(MIN_QUARTERS - 1))
assert short["fitted"] is False and "unbroken" in short["reason"]
broken = fit_scenario_probabilities(make(44, gap_at=30))
assert broken["fitted"] is False and broken["n_quarters"] < MIN_QUARTERS, broken["n_quarters"]
# junk in
assert fit_scenario_probabilities([])["fitted"] is False
assert fit_scenario_probabilities([{"quarter_end": "x", "value": None}])["fitted"] is False
print("scenario_probability tests passed")
