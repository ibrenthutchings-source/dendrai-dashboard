"""
Build and validate the fitted event-probability model from SEC EDGAR.

    python event_build.py --n 1200            # fetch (resumable, cached) then train
    python event_build.py --train-only        # retrain from the cache without any network use

Writes event_model.json (coefficients + model card) next to this file. Nothing here runs inside the
app: the app only reads event_model.json.  Fetching is paced under SEC's 10 requests/second guidance.
"""
import argparse
import json
import random
import sys
import time
from datetime import date, datetime
from pathlib import Path

import edgar_tool
import event_model as em
from scenario_probability import quarters_from_facts  # noqa: F401  (keeps imports honest)

CACHE = Path(__file__).with_name(".event_cache")
KEEP_FORMS = {"8-K", "8-K/A", "NT 10-K", "NT 10-K/A"}


def _all_filings(cik10: str):
    r = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/submissions/CIK{cik10}.json")
    if r is None:
        return None, []
    sub = r.json()
    rec = sub.get("filings", {}).get("recent", {})
    blocks = [rec]
    for f in sub.get("filings", {}).get("files", []):
        rr = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/submissions/{f['name']}")
        if rr is not None:
            blocks.append(rr.json())
    rows, first, last = [], None, None
    for b in blocks:
        for i in range(len(b.get("form", []))):
            d = b["filingDate"][i]
            first = d if first is None or d < first else first
            last = d if last is None or d > last else last
            if b["form"][i] in KEEP_FORMS:
                rows.append({"form": b["form"][i], "filingDate": d, "items": b["items"][i] if "items" in b else ""})
    return {"sic": str(sub.get("sic") or ""), "first_filed": first, "last_filed": last}, rows


def fetch_company(cik: int) -> dict | None:
    cik10 = str(cik).zfill(10)
    meta, filings = _all_filings(cik10)
    if meta is None:
        return None
    try:
        if meta["sic"] and 6000 <= int(meta["sic"][:4]) <= 6799:
            return {"cik": cik, "skipped": "financial", **meta, "filings": [], "annual": []}
    except ValueError:
        pass
    r = edgar_tool._get_safe(f"{edgar_tool.DATA_BASE}/api/xbrl/companyfacts/CIK{cik10}.json")
    if r is None:
        return {"cik": cik, "skipped": "no facts", **meta, "filings": filings, "annual": []}
    us_gaap = r.json().get("facts", {}).get("us-gaap", {})
    return {"cik": cik, **meta, "filings": filings, "annual": em.annual_rows(us_gaap)}


def universe(n: int, seed: int) -> list:
    r = edgar_tool._get_safe("https://www.sec.gov/files/company_tickers_exchange.json")
    data = r.json()["data"]
    ciks = sorted({row[0] for row in data if row[3] in ("Nasdaq", "NYSE")})
    random.Random(seed).shuffle(ciks)
    return ciks[:n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=1200)
    ap.add_argument("--seed", type=int, default=20260101)
    ap.add_argument("--train-only", action="store_true")
    a = ap.parse_args()
    CACHE.mkdir(exist_ok=True)

    if not a.train_only:
        ciks = universe(a.n, a.seed)
        t0 = time.time()
        for i, cik in enumerate(ciks, 1):
            f = CACHE / f"{cik}.json"
            if f.exists():
                continue
            try:
                c = fetch_company(cik)
            except Exception as e:                      # one bad company never stops the build
                print(f"  {cik}: {e}", flush=True); continue
            if c is not None:
                f.write_text(json.dumps(c), encoding="utf-8")
            if i % 25 == 0:
                print(f"fetched {i}/{len(ciks)}  {time.time()-t0:.0f}s", flush=True)

    companies = []
    for f in CACHE.glob("*.json"):
        c = json.loads(f.read_text(encoding="utf-8"))
        if not c.get("skipped") and c["annual"]:
            companies.append(c)
    print(f"training on {len(companies)} companies", flush=True)
    model = em.train(companies, date.today())
    em.MODEL_PATH.write_text(json.dumps(model), encoding="utf-8")
    print(json.dumps({"universe": model["universe"], "card": model["card"]}, indent=1))


if __name__ == "__main__":
    sys.exit(main())
