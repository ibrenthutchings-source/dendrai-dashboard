#!/usr/bin/env python3
"""
grey_swan_speed_backtest.py - how fast do the losses from a Grey Swan trigger actually arrive?

The Grey Swan cascade used one fixed speed for every event (29% / 63% / 100% of the loss at day 30 / 60 / 90).
This measures real speeds from dated SEC events so each event type can carry its own profile.

    python grey_swan_speed_backtest.py            # uses the price cache, fetches what is missing
    python grey_swan_speed_backtest.py --offline  # cache only, no network

Method
  * Events: dated 8-K items already in the event-model cache (.event_cache): 4.02 restatement,
    4.01 auditor change, 1.05 material cyber incident, 2.06 material impairment, 2.04 acceleration of a
    debt obligation, 1.03 bankruptcy. Plus a short hand-entered list of named cases (NAMED) for event types
    that have no 8-K item. Each named date is a public, dated trigger.
  * Measure: the company's daily share-price return minus the S&P 500 (SPY) return, accumulated from the
    close before the filing. This is the market's running estimate of the loss, a proxy for the company's
    own loss, not the loss itself.
  * Per event: depth = worst cumulative abnormal return inside 90 days; peak day = the day it was reached;
    t80 = first day 80% of that depth had arrived (the "plateau" day); share of the depth already in at
    day 30 and day 60.
  * Per event type (only events that lost at least DEPTH_MIN, so the timing is of a real loss): the median
    and the inter-quartile range of each, and how many events lost at least DEPTH_MIN at all.
  * Placebo: for every event the same company's window PLACEBO_SHIFT_DAYS earlier is measured the same way. The
    worst point in any noisy 90-day series arrives late and loses "at least 5%" often, so event timing is only
    meaningful against this control. The profile is built from the AVERAGE abnormal-return path of the events minus
    the average placebo path (the excess), not from each event's own minimum.
  * Out of time: events before SPLIT_YEAR (fit) vs on or after (test), so the stability of the timing is
    shown, not asserted.

Limits (also written to the output file)
  * Share price reacts to expectations, usually faster than the underlying revenue or cash loss arrives.
    The profile describes when the market prices the loss, which is when the credit and funding reaction
    starts; it is not a revenue timeline.
  * Tickers come from today's SEC list, so companies that have since been delisted are missing
    (survivorship bias: the worst outcomes are under-represented, and drops look smaller and shorter).
  * An 8-K filed after the close is priced on the next session; filings made days after the trigger
    (a late 8-K) start the clock late. Both bias peak days later by a day or two, not by weeks.
  * Overlapping events for the same company inside 90 days are dropped after the first.
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import requests

HERE = Path(__file__).parent
EVENT_CACHE = HERE / ".event_cache"
PRICE_CACHE = HERE / ".price_cache"
OUT = HERE / "grey_swan_speed.json"

HORIZON = 90          # calendar days
DEPTH_MIN = -0.05     # an event "lost value" if its worst abnormal return is at least 5% below zero
SPLIT_YEAR = 2018
PLACEBO_SHIFT_DAYS = 365
MIN_EVENTS = 8        # below this a type is reported but not used to set a profile
HEADERS = {"User-Agent": "Mozilla/5.0"}
SEC_HEADERS = {"User-Agent": "EDGARFinancialTool/1.0 (research@example.com)"}

# 8-K item -> event type
ITEMS = {
    "4.02": "restatement",
    "4.01": "auditor_change",
    "1.05": "cyber",
    "2.06": "impairment",
    "2.04": "debt_acceleration",
    "1.03": "bankruptcy",
}

# Hand-entered, dated public triggers for event types with no 8-K item. (type, ticker, trigger date, what)
NAMED = [
    ("export_controls", "NVDA", "2022-08-31", "8-K: US licence requirement on advanced chips to China"),
    ("export_controls", "AMD", "2022-08-31", "8-K: same US licence requirement"),
    ("fraud_allegation", "SMCI", "2024-08-27", "Short-seller report published"),
    ("auditor_resignation", "SMCI", "2024-10-30", "Auditor resigned"),
]


def _d(s):
    return datetime.fromisoformat(str(s)[:10]).date()


def _ts(d: date) -> int:
    return int(datetime(d.year, d.month, d.day, 12).timestamp())


def prices(sym: str, start: date, end: date, offline: bool):
    """{date: adjusted close} for sym over [start, end]; cached per symbol/year."""
    PRICE_CACHE.mkdir(exist_ok=True)
    f = PRICE_CACHE / f"{sym.replace('^', '_')}.json"
    have = json.loads(f.read_text()) if f.exists() else {"lo": None, "hi": None, "px": {}}
    need_lo, need_hi = start.isoformat(), end.isoformat()
    if not offline and (have["lo"] is None or need_lo < have["lo"] or need_hi > have["hi"]):
        lo = min(need_lo, have["lo"] or need_lo)
        hi = max(need_hi, have["hi"] or need_hi)
        url = (f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?period1={_ts(_d(lo))}"
               f"&period2={_ts(_d(hi) + timedelta(days=2))}&interval=1d&events=div,splits")
        try:
            r = requests.get(url, headers=HEADERS, timeout=25)
            res = r.json()["chart"]["result"][0] if r.status_code == 200 else None
        except Exception:
            res = None
        if res and res.get("timestamp"):
            adj = (res["indicators"].get("adjclose") or [{}])[0].get("adjclose") or res["indicators"]["quote"][0]["close"]
            px = {datetime.fromtimestamp(t).date().isoformat(): c for t, c in zip(res["timestamp"], adj) if c}
            have = {"lo": lo, "hi": hi, "px": {**have["px"], **px}}
        else:
            have.setdefault("lo", lo); have.setdefault("hi", hi)
        f.write_text(json.dumps(have))
        time.sleep(0.25)
    return {_d(k): v for k, v in have["px"].items()}


def _at_or_before(series: dict, keys: list, d: date):
    """last close on or before d (keys sorted)."""
    lo, hi, best = 0, len(keys) - 1, None
    while lo <= hi:
        m = (lo + hi) // 2
        if keys[m] <= d:
            best = keys[m]; lo = m + 1
        else:
            hi = m - 1
    return series[best] if best else None


def path(stock: dict, mkt: dict, trigger: date):
    """Cumulative abnormal return at each calendar day 0..HORIZON, from the close before the trigger date."""
    sk, mk = sorted(stock), sorted(mkt)
    p0 = _at_or_before(stock, sk, trigger - timedelta(days=1))
    m0 = _at_or_before(mkt, mk, trigger - timedelta(days=1))
    if not p0 or not m0 or sk[-1] < trigger + timedelta(days=HORIZON - 5):
        return None
    out = []
    for k in range(HORIZON + 1):
        d = trigger + timedelta(days=k)
        p, m = _at_or_before(stock, sk, d), _at_or_before(mkt, mk, d)
        if p is None or m is None:
            return None
        out.append(p / p0 - m / m0)
    return out


def measure(p):
    depth = min(p)
    if depth > DEPTH_MIN:
        return {"depth": depth, "lost": False}
    peak = p.index(depth)
    t80 = next(k for k, v in enumerate(p) if v <= 0.8 * depth)
    return {"depth": depth, "lost": True, "peak_day": peak, "t80": t80,
            "by30": max(0.0, min(1.0, p[30] / depth)), "by60": max(0.0, min(1.0, p[60] / depth)),
            "end_share": max(0.0, min(1.0, p[HORIZON] / depth))}


def _q(xs, q):
    xs = sorted(xs)
    if not xs:
        return None
    i = (len(xs) - 1) * q
    lo, hi = int(i), min(int(i) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)


def summarise(rows):
    lost = [r for r in rows if r["lost"]]
    s = {"events": len(rows), "lost_5pct_or_more": len(lost),
         "hit_rate": round(len(lost) / len(rows), 3) if rows else None}
    if lost:
        for k in ("peak_day", "t80", "by30", "by60", "end_share", "depth"):
            v = [r[k] for r in lost]
            s[k] = {"median": round(statistics.median(v), 3), "q1": round(_q(v, .25), 3), "q3": round(_q(v, .75), 3)}
    return s


def _mean_path(paths):
    return [sum(p[k] for p in paths) / len(paths) for k in range(HORIZON + 1)]


def excess_profile(rows):
    """Average abnormal-return path of the events minus that of their placebo windows, and the share of the
    day-90 excess already in at each day. Only meaningful when the day-90 excess is a real loss."""
    ev = [r["_path"] for r in rows if r.get("_placebo")]
    pl = [r["_placebo"] for r in rows if r.get("_placebo")]
    if len(ev) < 3:
        return None
    me, mp = _mean_path(ev), _mean_path(pl)
    ex = [a - b for a, b in zip(me, mp)]
    diffs = [a[HORIZON] - b[HORIZON] for a, b in zip(ev, pl)]
    n = len(diffs)
    mean = sum(diffs) / n
    sd = statistics.pstdev(diffs) if n > 1 else 0.0
    se = sd / (n ** 0.5) if n > 1 else None
    out = {"pairs": n, "excess_day90": round(ex[HORIZON], 4), "se_day90": round(se, 4) if se else None,
           "t_stat": round(mean / se, 2) if se else None,
           "event_mean_day90": round(me[HORIZON], 4), "placebo_mean_day90": round(mp[HORIZON], 4),
           "excess_by_day": {str(d): round(ex[d], 4) for d in (1, 5, 10, 20, 30, 45, 60, 75, 90)}}
    out["is_loss"] = bool(se and mean / se <= -2.0 and ex[HORIZON] <= -0.01)
    if out["is_loss"]:
        tot = ex[HORIZON]
        share = lambda d: max(0.0, min(1.0, ex[d] / tot))
        out["share_by_day"] = {str(d): round(share(d), 2) for d in (1, 5, 10, 20, 30, 45, 60, 75, 90)}
        out["day_80pct"] = next((d for d in range(HORIZON + 1) if share(d) >= 0.8), HORIZON)
        out["day_50pct"] = next((d for d in range(HORIZON + 1) if share(d) >= 0.5), HORIZON)
    return out


def collect(offline: bool):
    tick = {}
    try:
        r = requests.get("https://www.sec.gov/files/company_tickers.json", headers=SEC_HEADERS, timeout=30)
        for v in r.json().values():
            tick[int(v["cik_str"])] = v["ticker"]
    except Exception as e:
        raise SystemExit(f"cannot read the SEC ticker list: {e}")
    cases = []
    for f in EVENT_CACHE.glob("*.json"):
        d = json.loads(f.read_text())
        t = tick.get(d.get("cik"))
        if not t or "filings" not in d:
            continue
        last = {}
        for x in sorted(d["filings"], key=lambda x: x["filingDate"]):
            if not x["form"].startswith("8-K"):
                continue
            for it in (x.get("items") or "").split(","):
                typ = ITEMS.get(it)
                if not typ:
                    continue
                dt = _d(x["filingDate"])
                if dt.year < 2005 or dt > date.today() - timedelta(days=HORIZON + 5):
                    continue
                if t in last and (dt - last[t]).days < HORIZON:      # overlapping events: keep the first
                    continue
                last[t] = dt
                cases.append((typ, t, dt, "8-K item " + it))
    for typ, t, dt, what in NAMED:
        cases.append((typ, t, _d(dt), what))
    return cases


def run(offline: bool):
    cases = collect(offline)
    if not offline:
        # fetch the market once over the whole span
        lo = min(c[2] for c in cases) - timedelta(days=10)
        hi = date.today()
        prices("SPY", lo, hi, False)
    mkt = prices("SPY", date(2004, 12, 1), date.today(), True)
    if not mkt:
        raise SystemExit("no market series: run once without --offline")
    by_type, skipped = {}, 0
    span = {}
    for typ, t, dt, what in cases:
        lo_, hi_ = span.get(t, (dt, dt))
        span[t] = (min(lo_, dt - timedelta(days=PLACEBO_SHIFT_DAYS)), max(hi_, dt))
    for typ, t, dt, what in sorted(cases, key=lambda c: (c[1], c[2])):
        lo_, hi_ = span[t]
        st = prices(t, lo_ - timedelta(days=10), min(date.today(), hi_ + timedelta(days=HORIZON + 10)), offline)
        p = path(st, mkt, dt) if st else None
        if p is None:
            skipped += 1
            continue
        m = measure(p)
        m.update({"ticker": t, "date": dt.isoformat(), "what": what})
        m["_path"] = p
        pp = path(st, mkt, dt - timedelta(days=PLACEBO_SHIFT_DAYS))
        m["_placebo"] = pp
        m["_placebo_measure"] = measure(pp) if pp else None
        by_type.setdefault(typ, []).append(m)
    result = {"as_of": date.today().isoformat(), "horizon_days": HORIZON, "depth_min": DEPTH_MIN,
              "skipped_no_price": skipped, "types": {}, "limits": __doc__.split("Limits")[1].strip()}
    for typ, rows in sorted(by_type.items()):
        fit = [r for r in rows if int(r["date"][:4]) < SPLIT_YEAR]
        test = [r for r in rows if int(r["date"][:4]) >= SPLIT_YEAR]
        pl_rows = [{**r["_placebo_measure"]} for r in rows if r.get("_placebo_measure")]
        result["types"][typ] = {"all": summarise(rows), "placebo": summarise(pl_rows),
                                "excess": excess_profile(rows),
                                "excess_before_%d" % SPLIT_YEAR: excess_profile(fit),
                                "excess_from_%d" % SPLIT_YEAR: excess_profile(test), "before_%d" % SPLIT_YEAR: summarise(fit),
                                "from_%d" % SPLIT_YEAR: summarise(test),
                                "usable": len(rows) >= MIN_EVENTS,
                                "examples": [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows if r["lost"]][:6]}
    OUT.write_text(json.dumps(result, indent=1))
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--offline", action="store_true")
    a = ap.parse_args()
    res = run(a.offline)
    print(f"skipped (no price history): {res['skipped_no_price']}")
    print(f"{'type':20} {'pairs':>5} {'excess d90':>10} {'t':>6} {'loss?':>5} {'50% by':>6} {'80% by':>6}  share by d30/d60   fit t / test t")
    for typ, v in res["types"].items():
        e = v.get("excess")
        if not e:
            print(f"{typ:20} too few events")
            continue
        sh = e.get("share_by_day", {})
        f_, t_ = v.get("excess_before_%d" % SPLIT_YEAR), v.get("excess_from_%d" % SPLIT_YEAR)
        ft = f"{(f_ or {}).get('t_stat', '-')}/{(t_ or {}).get('t_stat', '-')}"
        print(f"{typ:20} {e['pairs']:5d} {e['excess_day90']*100:9.1f}% {str(e['t_stat']):>6} {str(e['is_loss']):>5} "
              f"{str(e.get('day_50pct', '-')):>6} {str(e.get('day_80pct', '-')):>6}  {sh.get('30', '-')}/{sh.get('60', '-')}   {ft}")


if __name__ == "__main__":
    main()
