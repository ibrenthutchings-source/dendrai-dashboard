"""Tests for the Grey Swan speed backtest: path construction and per-event timing, on synthetic prices."""
from datetime import date, timedelta

import grey_swan_speed_backtest as bt

T0 = date(2020, 3, 2)


def series(fn, start=T0 - timedelta(days=15), days=140):
    return {start + timedelta(days=k): fn(k - 15) for k in range(days)}


def flat_market():
    return series(lambda d: 100.0)


def test_path_is_cumulative_abnormal_return_from_the_close_before():
    stock = series(lambda d: 100.0 if d < 0 else 90.0)          # drops 10% on the trigger day, stays
    p = bt.path(stock, flat_market(), T0)
    assert p is not None and len(p) == bt.HORIZON + 1
    assert abs(p[0] + 0.10) < 1e-9 and abs(p[90] + 0.10) < 1e-9


def test_the_market_move_is_taken_out():
    stock = series(lambda d: 100.0 if d < 0 else 90.0)
    mkt = series(lambda d: 100.0 if d < 0 else 90.0)             # the whole market fell 10% too
    p = bt.path(stock, mkt, T0)
    assert max(abs(v) for v in p) < 1e-9


def test_a_fast_loss_reaches_80_percent_early_and_plateaus():
    stock = series(lambda d: 100.0 if d < 0 else max(80.0, 100.0 - 2.0 * (d + 1)))   # -20% over 10 days, then flat
    m = bt.measure(bt.path(stock, flat_market(), T0))
    assert m["lost"] and m["peak_day"] <= 10 and m["t80"] <= 8
    assert m["by30"] == 1.0 and m["by60"] == 1.0


def test_a_slow_loss_is_still_arriving_late():
    stock = series(lambda d: 100.0 if d < 0 else 100.0 - 0.25 * d)                   # steady slide, no plateau
    m = bt.measure(bt.path(stock, flat_market(), T0))
    assert m["lost"] and m["peak_day"] >= 85 and m["t80"] >= 65 and m["by30"] < 0.5


def test_a_small_move_is_not_counted_as_a_loss():
    stock = series(lambda d: 100.0 if d < 0 else 97.0)
    m = bt.measure(bt.path(stock, flat_market(), T0))
    assert not m["lost"]


def test_too_little_price_history_gives_no_path():
    stock = {T0 + timedelta(days=k): 100.0 for k in range(-5, 20)}
    assert bt.path(stock, flat_market(), T0) is None


def test_summary_reports_the_hit_rate_and_quartiles():
    rows = [{"lost": True, "peak_day": d, "t80": d, "by30": 1.0, "by60": 1.0, "end_share": 1.0, "depth": -0.2} for d in (5, 10, 20)]
    rows.append({"lost": False, "depth": -0.01})
    s = bt.summarise(rows)
    assert s["events"] == 4 and s["lost_5pct_or_more"] == 3 and s["hit_rate"] == 0.75
    assert s["t80"]["median"] == 10 and s["t80"]["q1"] == 7.5 and s["t80"]["q3"] == 15
