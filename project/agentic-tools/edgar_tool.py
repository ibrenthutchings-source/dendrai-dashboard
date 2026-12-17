#!/usr/bin/env python3
"""
EDGAR Financial Data Tool

Fetches CIK/SIC, 10-K/10-Q/8-K/DEF 14A filings from SEC EDGAR for a public
company and writes financials.json, proxy.json, and risks.json.

Usage:
    python edgar_tool.py AAPL
    python edgar_tool.py MSFT --output-dir ./output --max-filings 3
"""

import argparse
import html
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

import threading
import warnings

import requests

try:
    from bs4 import BeautifulSoup, NavigableString, XMLParsedAsHTMLWarning
    warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)
    _BS4 = True
except ImportError:
    BeautifulSoup: Any = None
    _BS4 = False

# ── Constants ─────────────────────────────────────────────────────────────────

EDGAR_BASE = "https://www.sec.gov"
DATA_BASE  = "https://data.sec.gov"

HEADERS = {
    "User-Agent": "EDGARFinancialTool/1.0 (research@example.com)",
    "Accept-Encoding": "gzip, deflate",
    "Accept": "application/json, text/html, */*",
}

# Five years back from today
CUTOFF = datetime.now(timezone.utc) - timedelta(days=5 * 365)

# XBRL tags to harvest (metric_name → possible tag names, tried in order)
XBRL_METRICS = {
    "Revenue": [
        "Revenues",
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "SalesRevenueNet",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ],
    "GrossProfit": ["GrossProfit"],
    "OperatingIncome": ["OperatingIncomeLoss"],
    "NetIncome": ["NetIncomeLoss"],
    "EPS_Basic": ["EarningsPerShareBasic"],
    "EPS_Diluted": ["EarningsPerShareDiluted"],
    "TotalAssets": ["Assets"],
    "CurrentAssets": ["AssetsCurrent"],
    "CurrentLiabilities": ["LiabilitiesCurrent"],
    "TotalLiabilities": ["Liabilities"],
    "StockholdersEquity": ["StockholdersEquity", "StockholdersEquityAttributableToParent",
                           "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
    "RetainedEarnings": ["RetainedEarningsAccumulatedDeficit"],
    "Cash": [
        "CashAndCashEquivalentsAtCarryingValue",
        "CashCashEquivalentsAndShortTermInvestments",
        "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents",
    ],
    "LongTermDebt": ["LongTermDebt", "LongTermDebtNoncurrent"],
    "OperatingCashFlow": ["NetCashProvidedByUsedInOperatingActivities"],
    # Filers migrate between capex tags (NVIDIA stopped using the PP&E tag in 2012 and
    # reports PaymentsToAcquireProductiveAssets), so list every common one:
    # fetch_xbrl_facts() keeps whichever has the FRESHEST data.
    "CapEx": ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets",
              "PaymentsToAcquirePropertyPlantAndEquipmentAndIntangibleAssets"],
    # Liquid securities held alongside cash. Cash-and-equivalents alone makes a cash-rich
    # issuer that keeps most of it in marketable securities (NVIDIA: ~$10.6B cash vs ~$39.5B
    # securities) look illiquid. CashAndShortTermInvestments is the combined tag some filers use.
    "ShortTermInvestments": ["ShortTermInvestments", "MarketableSecuritiesCurrent",
                             "AvailableForSaleSecuritiesDebtSecuritiesCurrent",
                             "AvailableForSaleSecuritiesDebtSecurities", "MarketableSecurities"],
    "CashAndShortTermInvestments": ["CashCashEquivalentsAndShortTermInvestments"],
    "Depreciation": ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization"],
    "SharesOutstanding": ["CommonStockSharesOutstanding"],
    "Dividends": ["DividendsCommonStockCash", "PaymentsOfDividendsCommonStock"],
    "ResearchAndDevelopment": ["ResearchAndDevelopmentExpense"],
    "IncomeTaxExpense": ["IncomeTaxExpenseBenefit"],
    "InterestExpense": ["InterestExpense", "InterestExpenseNonoperating", "InterestExpenseDebt", "InterestAndDebtExpense"],
    "Inventory": ["InventoryNet"],
    "AccountsReceivable": ["AccountsReceivableNetCurrent"],
    "COGS": ["CostOfGoodsAndServicesSold", "CostOfRevenue", "CostOfGoodsSold"],

    # Beneish M-Score inputs (AQI, DEPI, SGAI, LVGI) — see compute_beneish_mscore.
    # Non-current debt is its own metric: "LongTermDebt" above often includes the
    # current portion, which LVGI would double-count with current liabilities.
    "SGA": ["SellingGeneralAndAdministrativeExpense"],
    "PPENet": ["PropertyPlantAndEquipmentNet"],
    "LongTermDebtNoncurrent": ["LongTermDebtNoncurrent"],

    # Debt service / refinancing and impairment inputs (TX-CAP, TX-FRQ rules in
    # risk_taxonomy.py). Missing tags are skipped per filer, like every metric here.
    "DebtCurrent": ["DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings"],
    "DebtMaturityYear1": ["LongTermDebtMaturitiesRepaymentsOfPrincipalInNextTwelveMonths"],
    "DebtMaturityYear2": ["LongTermDebtMaturitiesRepaymentsOfPrincipalInYearTwo"],
    "Goodwill": ["Goodwill"],
    # Contingent liabilities (TX-LIT) and the tax estimate (TX-FRQ). Matter-level amounts are
    # dimensioned and not in companyfacts; these are the filer's own undimensioned totals.
    "LossContingencyAccrual": ["LossContingencyAccrualAtCarryingValue"],
    "LossContingencyPossible": ["LossContingencyEstimateOfPossibleLoss", "LossContingencyRangeOfPossibleLossMaximum"],
    "UnrecognizedTaxBenefits": ["UnrecognizedTaxBenefits"],
    "PretaxIncome": ["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest",
                     "IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments"],
    "IntangiblesNet": ["FiniteLivedIntangibleAssetsNet", "IntangibleAssetsNetExcludingGoodwill"],
    "GoodwillImpairment": ["GoodwillImpairmentLoss", "GoodwillAndIntangibleAssetImpairment"],

    # ── Industry-template accounts (material_accounts_tool.py) ─────────────
    # Not every filer discloses these — fetch_xbrl_facts() below already
    # skips any tag missing from a filer's own us-gaap facts, same as every
    # metric above, so listing them here costs nothing for a filer that
    # doesn't use them. No new network call: fetch_xbrl_facts() already
    # pulls the filer's FULL companyfacts payload and only the whitelist
    # here determines what's kept.

    # Manufacturing — inventory sub-components. Falls back to the flat
    # "Inventory" (InventoryNet) above when a filer doesn't break these out;
    # material_accounts_tool.py treats these three as children of Inventory.
    "InventoryRawMaterials": ["InventoryRawMaterialsNetOfReserves", "InventoryRawMaterials"],
    "InventoryWorkInProcess": ["InventoryWorkInProcessNetOfReserves", "InventoryWorkInProcess"],
    "InventoryFinishedGoods": ["InventoryFinishedGoodsNetOfReserves", "InventoryFinishedGoods"],
    "PPEGross": ["PropertyPlantAndEquipmentGross"],
    "AccumulatedDepreciation": ["AccumulatedDepreciationDepletionAndAmortizationPropertyPlantAndEquipment"],

    # Financial services
    "LoansReceivable": ["LoansAndLeasesReceivableNetReportedAmount", "NotesReceivableNet"],
    "AllowanceForLoanLosses": ["AllowanceForLoanAndLeaseLosses", "FinancingReceivableAllowanceForCreditLosses"],
    "InterestIncome": ["InterestAndDividendIncomeOperating", "InterestAndFeeIncomeLoansAndLeases"],
    "Deposits": ["Deposits", "InterestBearingDepositLiabilities"],

    # SaaS / software
    "DeferredRevenueCurrent": ["DeferredRevenueCurrent", "ContractWithCustomerLiabilityCurrent"],
    "DeferredRevenueNoncurrent": ["DeferredRevenueNoncurrent", "ContractWithCustomerLiabilityNoncurrent"],
    "CapitalizedSoftware": ["CapitalizedComputerSoftwareNet"],
}

# ── Utilities ─────────────────────────────────────────────────────────────────

def _sleep():
    """Respect SEC EDGAR's 10 req/s guidance."""
    time.sleep(0.12)


def _get(url: str, **kw) -> requests.Response:
    _sleep()
    resp = requests.get(url, headers=HEADERS, timeout=30, **kw)
    resp.raise_for_status()
    return resp


def _get_safe(url: str, **kw) -> Optional[requests.Response]:
    try:
        return _get(url, **kw)
    except Exception:
        return None


# A DEF 14A or 10-K primary document is routinely 5-20 MB of HTML. BeautifulSoup
# + lxml build a parse tree roughly 10-30x the source size, so parsing a whole
# large filing inside a request worker spikes memory well past the container
# limit and the process is OOM-killed with no traceback (the 2026-09-10
# /edgar/proxy incident: crashed the API every Risk Loop run). The governance /
# risk sections we actually keep sit near the front of the document and every
# _extract_section() call already caps its own output at 40-50K chars, so
# reading only the first few MB costs nothing downstream.
_MAX_FILING_BYTES = 5_000_000
# Download limit: larger than the parse limit because inline-XBRL filings open with a multi-MB hidden fact
# block that _strip_html removes before the parse limit applies (otherwise the body, and Item 9A, were cut off).
_MAX_DOWNLOAD_BYTES = 14_000_000


def _get_text_capped(url: str, max_bytes: int = _MAX_DOWNLOAD_BYTES) -> Optional[str]:
    """GET a potentially very large document, decoding at most ``max_bytes`` of
    it. Returns decoded text, or None on any failure (same contract as
    ``_get_safe``)."""
    try:
        _sleep()
        with requests.get(url, headers=HEADERS, timeout=30, stream=True) as resp:
            resp.raise_for_status()
            chunks: list[bytes] = []
            total = 0
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                chunks.append(chunk)
                total += len(chunk)
                if total >= max_bytes:
                    break
            enc = resp.encoding or resp.apparent_encoding or "utf-8"
        return b"".join(chunks).decode(enc, errors="replace")
    except Exception:
        return None


_AUDIT_REPORT_TABLE = re.compile(r"description of the matter|how we addressed the matter|critical audit matter|"
                                 r"how the critical audit matter was addressed|why the matter is a critical audit matter", re.I)


def _strip_html(raw: str) -> str:
    """Return plain text from an HTML string, with paragraph structure preserved.

    get_text(separator="\n") inserts a newline at *every* tag boundary — DEF
    14A/10-K filings wrap running prose in many inline <span>/<b>/<font> tags
    for formatting, so a single flowing paragraph fragmented into a dozen
    inline tags came out as a dozen separate one-line "paragraphs" downstream
    (each looking like a truncated, disconnected bullet on screen). Only
    block-level tags get a paragraph break; everything else is joined with
    spaces so sentences stay whole.
    """
    # Defensive cap: callers should already bound the download (_get_text_capped),
    # but never hand an unbounded string to the parser — that is the OOM path.
    # Inline-XBRL filings carry a huge hidden <ix:header> block of facts; it is not readable text.
    raw = re.sub(r"<ix:header>.*?</ix:header>", " ", raw, flags=re.I | re.S)
    # Inline-XBRL fact wrappers and styling attributes are most of a modern filing's bytes. Unwrap the
    # facts (their text stays) and drop style/class attributes so the parse cap below applies to real
    # content: without this a large filer's text stopped around Note 8, before Item 9A.
    raw = re.sub(r"</?ix:[^>]*>", "", raw, flags=re.I)
    raw = re.sub(r"""\s(?:style|class)=(?:"[^"]*"|'[^']*')""", "", raw, flags=re.I)
    # Defensive cap on what is parsed (the OOM path): applied after the hidden block is gone.
    if len(raw) > _MAX_FILING_BYTES:
        raw = raw[:_MAX_FILING_BYTES]

    if _BS4:
        soup = BeautifulSoup(raw, "lxml")
        for tag in soup(["script", "style"]):
            tag.decompose()
        # Data tables are dropped, but a short table that is really a heading ("Item 9A. Controls and
        # Procedures" laid out in a table cell, as several filers do) is kept as a line of text, or the
        # section it opens cannot be found.
        for tag in soup.find_all("table"):
            txt = re.sub(r"\s+", " ", tag.get_text(" ", strip=True))
            if len(txt) <= 220 and re.match(r"(?i)^\W*(?:part\s+[ivx]+\b|item\s*\d)", txt):
                tag.replace_with(NavigableString("\n\n" + txt + "\n\n"))
            elif len(txt) <= 12_000 and _AUDIT_REPORT_TABLE.search(txt):
                # Some auditors (EY) lay out each critical audit matter as a table; dropping it
                # would leave "the critical audit matter communicated below" with nothing below it.
                tag.replace_with(NavigableString("\n\n" + tag.get_text("\n\n", strip=True) + "\n\n"))
            else:
                tag.decompose()
        for tag in soup.find_all(["p", "div", "tr", "li", "br",
                                   "h1", "h2", "h3", "h4", "h5", "h6"]):
            tag.append("\n\n")
        # Join text nodes with NO separator: block tags above already give paragraph breaks, and a
        # filer that splits a word across inline tags (small-caps headings: "R" + "isk Factors")
        # otherwise came out as "R isk Factors", so no section heading could be matched.
        text = soup.get_text(separator="")
    else:
        text = re.sub(r"<(?:p|div|tr|li|br|h[1-6])\b[^>]*>", "\n\n", raw, flags=re.I)
        text = re.sub(r"<[^>]+>", "", text)
        text = html.unescape(text)

    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return "\n".join(ln.strip() for ln in text.split("\n")).strip()


def _extract_section(
    text: str,
    start_patterns: list[str],
    stop_patterns: list[str],
    max_chars: int = 40_000,
) -> str:
    """Find the first matching start pattern and return up to the first stop."""
    tl = text.lower()
    start = None
    for pat in start_patterns:
        m = re.search(pat, tl, re.IGNORECASE)
        if m:
            start = m.start()
            break
    if start is None:
        return ""

    end = len(text)
    search_region = tl[start + 80:]
    for pat in stop_patterns:
        m = re.search(pat, search_region, re.IGNORECASE)
        if m:
            candidate = start + 80 + m.start()
            end = min(end, candidate)

    snippet = text[start:end]
    return snippet[:max_chars]


# ── EDGAR lookup ───────────────────────────────────────────────────────────────

def get_company_info(ticker: str) -> tuple[dict, dict]:
    """
    Return (company_metadata, raw_submissions).
    Raises ValueError if ticker is not found.
    """
    print(f"  [1/6] Resolving CIK for {ticker.upper()} …")
    resp = _get(f"{EDGAR_BASE}/files/company_tickers.json")
    ticker_map = resp.json()

    ticker_up = ticker.upper()
    cik_int = None
    name_hint = ""
    for entry in ticker_map.values():
        if entry.get("ticker", "").upper() == ticker_up:
            cik_int = entry["cik_str"]
            name_hint = entry.get("title", "")
            break

    if cik_int is None:
        raise ValueError(
            f"Ticker '{ticker}' not found in EDGAR company_tickers.json.\n"
            "Check spelling or try the company's legal name."
        )

    cik_padded = str(cik_int).zfill(10)

    print(f"  [2/6] Fetching submissions for CIK {cik_padded} …")
    sub = _get(f"{DATA_BASE}/submissions/CIK{cik_padded}.json").json()

    meta = {
        "ticker": ticker_up,
        "cik": cik_padded,
        "cik_plain": str(cik_int),
        "company_name": sub.get("name", name_hint),
        "sic": sub.get("sic", ""),
        "sic_description": sub.get("sicDescription", ""),
        "entity_type": sub.get("entityType", ""),
        "state_of_incorporation": sub.get("stateOfIncorporation", ""),
        "fiscal_year_end": sub.get("fiscalYearEnd", ""),
        "ein": sub.get("ein", ""),
        "phone": sub.get("phone", ""),
        "business_address": sub.get("addresses", {}).get("business", {}),
        "exchanges": sub.get("exchanges", []),
        "former_names": sub.get("formerNames", []),
    }

    # Merge any additional filing pages (companies with >1000 filings have
    # continuation references in sub["filings"]["files"])
    _merge_extra_filings(sub, cik_padded)

    # A holding-company reorganisation leaves the ticker on a NEW registrant with no
    # filing history (the history stays under the predecessor's CIK). Detect it from the
    # successor's own 8-K12B/8-K12G3 and bring the predecessor's filings in.
    if not _has_form(sub, ("10-K", "10-K/A")):
        pred = find_predecessor(cik_padded, sub)
        if pred:
            _merge_predecessor_filings(sub, cik_padded, pred["cik"])
            meta["predecessor"] = pred

    return meta, sub


# ── Successor issuers (holding-company reorganisations) ───────────────────────
# Rule 12g-3 successors file an 8-K12B / 8-K12G3 naming the predecessor registrant.
# The ticker moves to the successor's CIK; XBRL history and 10-Ks stay under the
# predecessor's. Only a registrant with NO 10-K of its own is ever looked up, so an
# ordinary filer (and a brand-new IPO with no successor form) is untouched.

_SUCCESSOR_FORMS = ("8-K12B", "8-K12G3")
_PRED_CACHE: dict[str, Optional[dict]] = {}
_PRED_LOCK = threading.Lock()
_PRED_NAME_PATTERNS = [
    # "Exxon Mobil Corporation, a New Jersey corporation and the predecessor registrant"
    re.compile(r"([A-Z][A-Za-z0-9&.'\u2019\- ]{2,80}?),\s+an?\s+[A-Za-z ]{3,40}?\s+"
               r"(?:[Cc]orporation|[Cc]ompany|[Ll]imited [Ll]iability [Cc]ompany|[Tt]rust|[Pp]artnership)\s+"
               r"(?:and\s+)?(?:the\s+|our\s+)?(?:predecessor|former)"),
    # "Acme Corp. (the \u201cPredecessor\u201d)"
    re.compile(r"([A-Z][A-Za-z0-9&.'\u2019\- ]{2,80}?)\s*\((?:the\s+)?[\u201c\"']\s*Predecessor"),
]
_SUFFIXES = {"corporation": "corp", "incorporated": "inc", "company": "co", "limited": "ltd"}


def _has_form(sub: dict, forms: tuple) -> bool:
    return any(f in forms for f in sub.get("filings", {}).get("recent", {}).get("form", []))


def _norm_company(name: str) -> str:
    words = re.sub(r"[^a-z0-9 ]", " ", (name or "").lower()).split()
    return " ".join(_SUFFIXES.get(w, w) for w in words)


def _predecessor_name(text: str) -> Optional[str]:
    t = re.sub(r"\s+", " ", text or "")
    for rx in _PRED_NAME_PATTERNS:
        m = rx.search(t)
        if m:
            return m.group(1).strip(" ,.")
    return None


def _cik_candidates_by_name(name: str) -> list[str]:
    """CIKs EDGAR's company search returns for a name. The search is a prefix match on the
    registered name ("EXXON MOBIL CORP"), so the corporate suffix is dropped from the query;
    the caller still verifies the full normalised name."""
    stem = re.sub(r"[,.]?\s+(?:corporation|incorporated|company|corp|inc|co|ltd|limited|llc|plc)\.?$", "",
                  (name or "").strip(), flags=re.I)
    seen: list[str] = []
    for q in dict.fromkeys([stem, name]):
        r = _get_safe(f"{EDGAR_BASE}/cgi-bin/browse-edgar?action=getcompany&company={requests.utils.quote(q)}"
                      f"&type=10-K&owner=include&count=10&output=atom")
        if r is None:
            continue
        for c in re.findall(r"<cik>0*(\d+)</cik>", r.text or ""):
            if c not in seen:
                seen.append(c)
    return seen[:6]


def find_predecessor(cik: str, sub: Optional[dict] = None) -> Optional[dict]:
    """{cik, name, via, filed} of the predecessor registrant, or None.

    Accepted only when (a) the registrant filed an 8-K12B/8-K12G3 that names a
    predecessor, and (b) a CIK found by that name has a matching submissions name AND
    its own 10-K history. A name that cannot be matched to exactly that is not guessed."""
    cik = str(cik).zfill(10)
    with _PRED_LOCK:
        if cik in _PRED_CACHE:
            return _PRED_CACHE[cik]
    result: Optional[dict] = None
    try:
        if sub is None:
            r = _get_safe(f"{DATA_BASE}/submissions/CIK{cik}.json")
            sub = r.json() if r is not None else {}
        forms = parse_filings(sub, set(_SUCCESSOR_FORMS))
        fl = sorted([f for lst in forms.values() for f in lst], key=lambda f: f["date"], reverse=True)
        if fl:
            name = _predecessor_name(fetch_filing_text(cik, fl[0]))
            if name:
                for cand in _cik_candidates_by_name(name):
                    cand_pad = cand.zfill(10)
                    if cand_pad == cik:
                        continue
                    rr = _get_safe(f"{DATA_BASE}/submissions/CIK{cand_pad}.json")
                    csub = rr.json() if rr is not None else {}
                    if _norm_company(csub.get("name", "")) == _norm_company(name) and _has_form(csub, ("10-K", "10-K/A")):
                        result = {"cik": cand_pad, "name": csub.get("name", name), "filed": fl[0]["date"],
                                  "via": f"{fl[0]['form']} {fl[0]['date']} ({fl[0]['accession_number']})"}
                        break
    except Exception:
        result = None   # never break a run over a history lookup; the caller just sees no predecessor
    with _PRED_LOCK:
        _PRED_CACHE[cik] = result
    return result


def _merge_predecessor_filings(sub: dict, cik: str, pred_cik: str) -> None:
    """Append the predecessor's filings to sub['filings']['recent'], recording each
    filing's own CIK in a parallel '_cik' array (accession URLs are CIK-specific)."""
    r = _get_safe(f"{DATA_BASE}/submissions/CIK{pred_cik}.json")
    if r is None:
        return
    psub = r.json()
    _merge_extra_filings(psub, pred_cik)
    new, old = sub["filings"]["recent"], psub["filings"]["recent"]
    n_new, n_old = len(new.get("form", [])), len(old.get("form", []))
    for k in set(new) | set(old):
        if k == "_cik":
            continue
        a = new.get(k, [""] * n_new)
        b = old.get(k, [""] * n_old)
        if isinstance(a, list) and isinstance(b, list):
            new[k] = a + b
    new["_cik"] = [str(cik).zfill(10)] * n_new + [str(pred_cik).zfill(10)] * n_old


def _merge_extra_filings(sub: dict, cik_padded: str):
    """Append older filings from pagination links into sub['filings']['recent']."""
    extra_files = sub.get("filings", {}).get("files", [])
    recent = sub["filings"]["recent"]

    for file_ref in extra_files:
        fname = file_ref.get("name", "")
        if not fname:
            continue
        url = f"{DATA_BASE}/submissions/{fname}"
        r = _get_safe(url)
        if r is None:
            continue
        data = r.json()
        for key, vals in data.items():
            if isinstance(vals, list) and key in recent:
                recent[key].extend(vals)


def parse_filings(sub: dict, form_types: set[str]) -> dict[str, list[dict]]:
    """Return {form_type: [filing_dict, …]} filtered to the last 5 years."""
    recent = sub.get("filings", {}).get("recent", {})
    forms  = recent.get("form", [])
    dates  = recent.get("filingDate", [])
    accnos = recent.get("accessionNumber", [])
    docs   = recent.get("primaryDocument", [])
    items  = recent.get("items", [])  # present on some filings (8-K items)
    descs  = recent.get("primaryDocDescription", [])
    ciks   = recent.get("_cik", [])    # only present after a predecessor merge

    cutoff_str = CUTOFF.strftime("%Y-%m-%d")
    result: dict[str, list[dict]] = {ft: [] for ft in form_types}

    for i, form in enumerate(forms):
        if form not in form_types:
            continue
        date = dates[i] if i < len(dates) else ""
        if date < cutoff_str:
            continue
        entry = {
            "form": form,
            "date": date,
            "accession_number": accnos[i] if i < len(accnos) else "",
            "primary_document": docs[i] if i < len(docs) else "",
            "description": descs[i] if i < len(descs) else "",
            "items": items[i] if i < len(items) else "",
        }
        if i < len(ciks) and ciks[i]:
            entry["cik"] = ciks[i]    # the registrant that actually filed it
        result[form].append(entry)

    for ft in result:
        result[ft].sort(key=lambda x: x["date"], reverse=True)

    return result


# ── Document fetching ──────────────────────────────────────────────────────────

def _filing_index(cik: str, accession_number: str) -> list[dict]:
    """Return the document list from a filing's JSON index.

    EDGAR serves the machine-readable directory listing at plain
    `index.json` in the filing's own accession folder — `{accession-with-
    dashes}-index.json` (what this used to build) 404s; that dashed-name
    convention only exists for the *human* `-index.htm` page. This was
    previously a silent no-op for every caller: fetch_filing_text()'s
    _best_document() falls through to the already-known primary_document
    when items is empty, which happens to be right most of the time, so the
    bug never surfaced — until a caller needed a *different* file in the
    same directory (edgar_segments.py, locating the XBRL instance doc),
    where there's no equivalent fallback.
    """
    cik_int = int(cik)
    acc_clean = accession_number.replace("-", "")
    url = f"{EDGAR_BASE}/Archives/edgar/data/{cik_int}/{acc_clean}/index.json"
    r = _get_safe(url)
    if r is None:
        return []
    data = r.json()
    return data.get("directory", {}).get("item", [])


def _best_document(items: list[dict], primary_doc: str) -> str:
    """
    Pick the best HTML/text document from a filing index.
    Prefers the primary document; falls back to first .htm file.
    """
    names = [it.get("name", "") for it in items]
    # Exact match first
    if primary_doc in names:
        return primary_doc
    # Case-insensitive
    for name in names:
        if name.lower() == primary_doc.lower():
            return name
    # First .htm document
    for name in names:
        if name.lower().endswith((".htm", ".html")):
            return name
    return primary_doc


def fetch_filing_text(cik: str, filing: dict) -> str:
    """Download a filing and return its plain text (empty string on failure)."""
    acc = filing["accession_number"]
    primary = filing["primary_document"]
    if not acc or not primary:
        return ""
    cik = filing.get("cik") or cik    # a predecessor's filing lives under the predecessor's CIK

    items = _filing_index(cik, acc)
    doc_name = _best_document(items, primary)

    cik_int = int(cik)
    acc_clean = acc.replace("-", "")
    url = f"{EDGAR_BASE}/Archives/edgar/data/{cik_int}/{acc_clean}/{doc_name}"

    raw = _get_text_capped(url)
    if raw is None:
        return ""

    if raw.lstrip()[:1] == "<" or doc_name.lower().endswith((".htm", ".html")):
        return _strip_html(raw)
    return raw


def fetch_filing_raw(cik: str, filing: dict) -> str:
    """The filing's primary document as served (e.g. a Form 4's raw XML), '' on failure.
    Form 4 lists an XSL-rendered path ('xslF345X05/doc.xml'); the raw XML is the bare file name."""
    acc, primary = filing.get("accession_number"), filing.get("primary_document")
    if not acc or not primary:
        return ""
    cik = filing.get("cik") or cik
    url = f"{EDGAR_BASE}/Archives/edgar/data/{int(cik)}/{acc.replace('-', '')}/{primary.split('/')[-1]}"
    r = _get_safe(url)
    return r.text if r is not None else ""


# ── XBRL financial data ────────────────────────────────────────────────────────

def _has_annual_facts(result: dict) -> bool:
    return any(p.get("form") in ("10-K", "10-K/A") and p.get("val") is not None
               for m in result.values() for p in m.get("data_points", []))


def _merge_xbrl(successor: dict, predecessor: dict) -> dict:
    """Union of two fetch_xbrl_facts results (successor's newest facts + predecessor's
    history). Duplicate observations of the same period are dropped."""
    out = dict(predecessor)
    for metric, rec in successor.items():
        base = out.get(metric)
        if base is None:
            out[metric] = rec
            continue
        seen, pts = set(), []
        for p in sorted(rec["data_points"] + base["data_points"], key=lambda q: (q.get("end", ""), q.get("filed", "")), reverse=True):
            k = (p.get("start"), p.get("end"), p.get("val"), p.get("fp"), p.get("form"))
            if k not in seen:
                seen.add(k)
                pts.append(p)
        newest = rec if max((q.get("end", "") for q in rec["data_points"]), default="") >= \
            max((q.get("end", "") for q in base["data_points"]), default="") else base
        out[metric] = {**newest, "data_points": pts[:48]}
    return out


def fetch_xbrl_facts(cik: str) -> dict:
    """XBRL facts for a registrant. When the registrant is a successor issuer with no
    annual data of its own (holding-company reorganisation), the predecessor's history
    is merged in (see find_predecessor)."""
    result = _fetch_xbrl_facts_single(cik)
    if result and not _has_annual_facts(result):
        pred = find_predecessor(cik)
        if pred:
            result = _merge_xbrl(result, _fetch_xbrl_facts_single(pred["cik"]))
    return result


def _fetch_xbrl_facts_single(cik: str) -> dict:
    """
    Pull structured financial metrics from the XBRL company facts endpoint.
    Returns a dict keyed by metric name.

    Zero-pads cik to SEC's required 10 digits regardless of what the caller
    passed in — get_company_info() already returns a padded CIK for a fresh
    live lookup, but a CIK read back from companies.cik after a DB round
    trip is not guaranteed to still have its leading zeros (confirmed: this
    silently broke Board Intelligence's peer-benchmarking subject-history
    line, which reads the saved CIK via db.get_sic_peers() — the API 404s on
    an unpadded CIK, _get_safe swallows that into a plain None, and this
    function's own `if r is None: return {}` makes the failure indistinguishable
    from "no data," never raising or logging anything).
    """
    cik = str(cik).strip().zfill(10)
    url = f"{DATA_BASE}/api/xbrl/companyfacts/CIK{cik}.json"
    r = _get_safe(url)
    if r is None:
        return {}

    facts    = r.json()
    us_gaap  = facts.get("facts", {}).get("us-gaap", {})
    cutoff_s = CUTOFF.strftime("%Y-%m-%d")
    result   = {}

    for metric, tags in XBRL_METRICS.items():
        # Tag choice: the candidate with the FRESHEST observation wins (ties go to the
        # earlier tag in the list). Taking the first tag that merely EXISTS picked
        # legacy tags a filer abandoned years ago, so one metric could come from a
        # stale period while the others were current.
        best = None   # (latest_end, -index, record)
        for idx, tag in enumerate(tags):
            if tag not in us_gaap:
                continue
            concept = us_gaap[tag]
            units   = concept.get("units", {})
            # Try USD, then shares, then USD/shares
            unit_vals = units.get("USD") or units.get("shares") or units.get("USD/shares") or []

            if not unit_vals:
                continue

            filtered = [
                e for e in unit_vals
                if e.get("filed", "0") >= cutoff_s
                and e.get("form") in {"10-K", "10-Q", "20-F", "10-K/A", "10-Q/A"}
            ]
            if not filtered:
                continue

            filtered.sort(key=lambda e: e.get("end", ""), reverse=True)
            record = {
                "tag": tag,
                "label": concept.get("label") or tag,
                "description": (concept.get("description") or "")[:300],
                "unit": "USD" if "USD" in units else ("shares" if "shares" in units else ""),
                "data_points": filtered[:48],   # enough for 5yr standalone+cumulative mix
            }
            rank = (filtered[0].get("end", ""), -idx)
            if best is None or rank > best[0]:
                best = (rank, record)
        if best is not None:
            result[metric] = best[1]

    return result


# ── Section extractors ─────────────────────────────────────────────────────────

def extract_risk_factors(text: str) -> str:
    return _extract_section(
        text,
        start_patterns=[
            r"item\s+1a[\.\s:—]+risk\s+factors",
            r"risk\s+factors",
        ],
        stop_patterns=[
            r"item\s+1b[\.\s:—]+",
            r"item\s+2[\.\s:—]+",
            r"unresolved\s+staff\s+comments",
            r"properties",
        ],
        max_chars=50_000,
    )


def extract_proxy_sections(text: str) -> dict:
    sections = {}

    sections["executive_compensation"] = _extract_section(
        text,
        start_patterns=[
            r"compensation\s+discussion\s+and\s+analysis",
            r"executive\s+compensation",
            r"named\s+executive\s+officer",
        ],
        stop_patterns=[
            r"director\s+compensation",
            r"security\s+ownership",
            r"audit\s+committee\s+report",
            r"certain\s+relationships",
        ],
        max_chars=30_000,
    )

    sections["board_of_directors"] = _extract_section(
        text,
        start_patterns=[
            r"proposal\s+no\.\s*1[\s:—]+election",
            r"election\s+of\s+directors",
            r"director\s+nominees",
            r"board\s+of\s+directors",
        ],
        stop_patterns=[
            r"proposal\s+no\.\s*2",
            r"executive\s+compensation",
            r"audit\s+committee",
        ],
        max_chars=20_000,
    )

    sections["say_on_pay"] = _extract_section(
        text,
        start_patterns=[
            r"say.on.pay",
            r"advisory\s+vote.*compensation",
            r"proposal.*advisory.*compensation",
        ],
        stop_patterns=[
            r"proposal\s+no\.\s*[34]",
            r"ratification",
            r"director\s+compensation",
        ],
        max_chars=10_000,
    )

    sections["shareholder_proposals"] = _extract_section(
        text,
        start_patterns=[
            r"stockholder\s+proposal",
            r"shareholder\s+proposal",
        ],
        stop_patterns=[
            r"additional\s+information",
            r"other\s+matters",
            r"signature",
            r"general\s+information",
        ],
        max_chars=20_000,
    )

    # Auditor ratification proposal — the only place a proxy states audit-firm
    # tenure ("has served as our auditor since YYYY") and audit/non-audit fees.
    sections["audit_matters"] = _extract_section(
        text,
        start_patterns=[
            r"ratification\s+of\s+(the\s+)?(appointment|selection)\s+of\s+(the\s+)?(independent|our)",
            r"independent\s+registered\s+public\s+accounting\s+firm",
        ],
        stop_patterns=[
            r"proposal\s+no\.\s*[4-9]",
            r"shareholder\s+proposals?",
            r"other\s+matters",
        ],
        max_chars=12_000,
    )

    return {k: v for k, v in sections.items() if v.strip()}


# ── 8-K item descriptions ──────────────────────────────────────────────────────

_8K_ITEMS = {
    "1.01": "Entry into a Material Definitive Agreement",
    "1.02": "Termination of a Material Definitive Agreement",
    "1.03": "Bankruptcy or Receivership",
    "1.04": "Mine Safety – Reporting of Shutdowns and Patterns of Violations",
    "1.05": "Material Cybersecurity Incidents",
    "2.01": "Completion of Acquisition or Disposition of Assets",
    "2.02": "Results of Operations and Financial Condition",
    "2.03": "Creation of a Direct Financial Obligation",
    "2.04": "Triggering Events That Accelerate or Increase a Direct Financial Obligation",
    "2.05": "Cost Associated with Exit or Disposal Activities",
    "2.06": "Material Impairments",
    "3.01": "Notice of Delisting or Failure to Satisfy Continued Listing Rules",
    "3.02": "Unregistered Sales of Equity Securities",
    "3.03": "Material Modification to Rights of Security Holders",
    "4.01": "Changes in Registrant's Certifying Accountant",
    "4.02": "Non-Reliance on Previously Issued Financial Statements",
    "5.01": "Changes in Control of Registrant",
    "5.02": "Departure/Election of Directors or Principal Officers",
    "5.03": "Amendments to Articles of Incorporation or Bylaws",
    "5.04": "Temporary Suspension of Trading Under Registrant's Employee Benefit Plans",
    "5.05": "Amendments to the Registrant's Code of Ethics",
    "5.07": "Submission of Matters to a Vote of Security Holders",
    "5.08": "Shareholder Director Nominations",
    "6.01": "ABS Informational and Computational Material",
    "7.01": "Regulation FD Disclosure",
    "8.01": "Other Events",
    "9.01": "Financial Statements and Exhibits",
}


def annotate_8k(filing: dict) -> dict:
    """Add human-readable item descriptions to an 8-K filing dict."""
    raw_items = filing.get("items", "")
    item_list = [i.strip() for i in re.split(r"[,\s]+", raw_items) if i.strip()]
    filing["item_descriptions"] = {
        item: _8K_ITEMS.get(item, "Unknown item") for item in item_list
    }
    return filing


# Item codes worth the cost of fetching + classifying the actual filing body —
# these are the ones that can represent a genuine change in risk exposure
# (M&A, divestiture/exit, distress, control, or accounting-integrity events),
# as opposed to routine/procedural items (Reg FD disclosures, exhibit lists,
# shareholder-vote mechanics) that are common, low-signal, and not worth an
# LLM call every time. This is a judgment call, not an SEC-defined category —
# revisit if a real customer's risk model needs a wider or narrower net.
_MATERIAL_8K_ITEMS = {
    "1.01",  # Entry into a Material Definitive Agreement — often the FIRST signal
             # of an announced-but-not-yet-closed acquisition/divestiture
    "1.03",  # Bankruptcy or Receivership
    "1.05",  # Material Cybersecurity Incidents
    "2.01",  # Completion of Acquisition or Disposition of Assets
    "2.05",  # Costs Associated with Exit or Disposal Activities — e.g. closing/selling a facility
    "2.06",  # Material Impairments
    "4.01",  # Change in Registrant's Certifying Accountant
    "4.02",  # Non-Reliance on Previously Issued Financial Statements (restatement)
    "5.01",  # Changes in Control of Registrant
}


def has_material_item(filing: dict) -> bool:
    """True if this 8-K's item codes intersect _MATERIAL_8K_ITEMS."""
    raw_items = filing.get("items", "")
    item_list = {i.strip() for i in re.split(r"[,\s]+", raw_items) if i.strip()}
    return bool(item_list & _MATERIAL_8K_ITEMS)


_8K_CLASSIFY_SYSTEM = """You are a risk analyst reading a single SEC Form 8-K filing. \
Extract exactly what the filing states — do not infer or speculate beyond the text. \
If the filing does not actually describe a corporate action (acquisition, divestiture, \
restructuring, bankruptcy, impairment, accounting restatement, or change of control), \
set is_corporate_action to false and leave the other fields null. Numbers/dates must be \
copied verbatim from the text, not estimated.

If is_corporate_action is true, also write suggested_risk_note: one or two plain-English \
sentences telling an internal auditor what to actually go check in the risk register or \
scenario models as a result — not a restatement of the summary. Be specific to what changed \
(e.g. "This closes the previously-flagged pending acquisition — confirm integration risk and \
purchase-price/goodwill exposure are reflected" or "This divestiture removes a segment — the \
liquidity/covenant runway model's revenue base should be re-checked"). This is a suggestion for \
a human to act on, not an instruction you're executing — never claim the register was updated."""

_8K_CLASSIFY_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "is_corporate_action": {"type": "boolean"},
        "action_type": {
            "type": "string",
            "enum": ["acquisition", "divestiture", "restructuring", "bankruptcy",
                     "impairment", "auditor_change", "restatement", "change_of_control",
                     "cybersecurity_incident", "other", "none"],
        },
        "counterparty": {"type": ["string", "null"]},
        "assets_or_business_description": {"type": ["string", "null"]},
        "consideration": {"type": ["string", "null"]},
        "expected_close_or_effective_date": {"type": ["string", "null"]},
        "rationale": {"type": ["string", "null"]},
        "summary": {"type": "string"},
        "suggested_risk_note": {"type": ["string", "null"]},
    },
    "required": ["is_corporate_action", "action_type", "summary"],
}


def classify_8k_event(item_descriptions: dict, filing_text: str) -> Optional[dict]:
    """
    LLM-based structured extraction of a material 8-K's actual content —
    counterparty, consideration, what was acquired/sold, stated rationale.
    Returns None on any failure (missing API key, empty text, malformed
    response) rather than raising — this must never break the ingestion run,
    matching every other best-effort path in this codebase.
    """
    if not filing_text or not filing_text.strip():
        return None
    try:
        import claude_client
    except ImportError:
        return None
    if not claude_client.is_available():
        return None
    try:
        items_line = "; ".join(f"Item {k}: {v}" for k, v in (item_descriptions or {}).items())
        user = (
            f"Filed items: {items_line}\n\n"
            f"Filing text (truncated to 20,000 chars):\n{filing_text[:20_000]}"
        )
        result = claude_client.complete_json(
            _8K_CLASSIFY_SYSTEM, user, _8K_CLASSIFY_SCHEMA,
            label="edgar_8k_classify", model=claude_client.FAST_MODEL, effort="medium", max_tokens=1000,
        )
        return result
    except Exception:
        return None


# ── SIC peer lookup ────────────────────────────────────────────────────────────

def _cik_to_ticker_map() -> dict[str, str]:
    """Return {cik_str: ticker} from EDGAR company_tickers.json."""
    resp = _get_safe(f"{EDGAR_BASE}/files/company_tickers.json")
    if resp is None:
        return {}
    return {str(v["cik_str"]): v["ticker"] for v in resp.json().values()}


def fetch_sic_peers(sic: str, max_peers: int = 20) -> list[dict]:
    """
    Return companies sharing the given SIC code by scraping EDGAR's browse page,
    preferring companies that are still actively trading over long-defunct ones.
    Each entry: {cik, cik_plain, company_name, state, sic, ticker}.

    EDGAR's browse-edgar company list for a SIC code is alphabetical across
    EVERY company that has ever filed a matching form — type=10-K only
    requires "filed a 10-K at some point," not "still files one." For
    SIC=3674 (semiconductors), a plain first-N cut off that list is
    dominated by decades-old delisted names (3DLABS, ACTEL CORP, AEROFLEX,
    AGERE SYSTEMS, ...): confirmed live, 13 of the first 15 alphabetical
    entries had zero enrichable financial data, leaving the peer-benchmarking
    chart with 1-2 lines (or none) after _peer_has_data drops the rest — this
    is the actual cause behind "no peers in the chart," not a data-fetch bug.
    Fix: pull a much larger raw pool (EDGAR's max page size, 100, vs. the
    max_peers-sized page fetched before) and rank companies with a live
    ticker in SEC's company_tickers.json first — a delisted/defunct company
    drops out of that file, so "has a current ticker" is a solid proxy for
    "still an active filer" without a per-company submissions.json round trip.
    """
    url = (
        f"{EDGAR_BASE}/cgi-bin/browse-edgar"
        f"?action=getcompany&SIC={sic}&type=10-K"
        f"&dateb=&owner=include&count=100&search_text="
    )
    r = _get_safe(url)
    if r is None:
        return []

    peers = []
    if _BS4:
        soup = BeautifulSoup(r.text, "lxml")
        table = soup.find("table", class_="tableFile2")
        if table:
            for row in table.find_all("tr")[1:]:
                cells = row.find_all("td")
                if len(cells) < 2:
                    continue
                cik_link = cells[0].find("a")
                if not cik_link:
                    continue
                cik_int = re.sub(r"\D", "", cik_link.get_text(strip=True))
                name = cells[1].get_text(strip=True)
                state = cells[2].get_text(strip=True) if len(cells) > 2 else ""
                peers.append({
                    "cik": cik_int.zfill(10),
                    "cik_plain": cik_int,
                    "company_name": name,
                    "state": state,
                })
    else:
        for m in re.finditer(
            r'CIK=(\d+)[^"]*">\s*\1\s*</a>.*?<a[^>]+>([^<]+)</a>.*?<td[^>]*>([^<]*)</td>',
            r.text, re.DOTALL,
        ):
            peers.append({
                "cik": m.group(1).zfill(10),
                "cik_plain": m.group(1),
                "company_name": m.group(2).strip(),
                "state": m.group(3).strip(),
            })

    ticker_map = _cik_to_ticker_map()
    for p in peers:
        # company_tickers.json keys its CIKs unpadded (e.g. "2488", not
        # "0000002488") while cik_plain here is the zero-padded text EDGAR's
        # browse page renders — normalize both to a bare int before the
        # lookup, or every single match silently misses and p["ticker"] is
        # always "" (this was the actual state of the code before: not one
        # peer, including still-trading names like AMD, ever resolved a
        # ticker here).
        p["ticker"] = ticker_map.get(str(int(p["cik_plain"])), "")
        p["sic"] = sic

    # Stable sort: live-ticker (active) companies first, defunct ones after,
    # each group keeping its original alphabetical order. A SIC code with
    # fewer than max_peers active filers still returns a full page rather
    # than an artificially short list — the defunct tail just won't have
    # usable financial data once _peer_has_data filters it downstream.
    peers.sort(key=lambda p: 0 if p["ticker"] else 1)

    return peers[:max_peers]


def summarize_xbrl_annual(xbrl: dict) -> dict:
    """
    Collapse full XBRL time-series to the single most-recent annual (10-K) value
    per metric. Returns {metric: {value, period_end, unit}}.
    """
    out = {}
    for metric, data in xbrl.items():
        annual = [
            p for p in data.get("data_points", [])
            if p.get("form") in {"10-K", "20-F", "10-K/A"}
        ]
        if not annual:
            continue
        best = max(annual, key=lambda p: p.get("end", ""))
        out[metric] = {
            "value": best.get("val"),
            "period_end": best.get("end"),
            "unit": data.get("unit"),
        }
    return out


# ── Main orchestration ─────────────────────────────────────────────────────────

def run(ticker: str, output_dir: Path, max_filings: int):
    # 1. Company lookup
    meta, sub = get_company_info(ticker)
    cik = meta["cik"]
    print(
        f"       {meta['company_name']}  "
        f"CIK={meta['cik_plain']}  "
        f"SIC={meta['sic']} ({meta['sic_description']})"
    )

    # 2. Parse all relevant filings
    print("  [3/6] Cataloguing filings (10-K, 10-Q, 8-K, DEF 14A) …")
    filing_map = parse_filings(sub, {"10-K", "10-Q", "8-K", "DEF 14A"})
    for ft, lst in filing_map.items():
        print(f"         {ft}: {len(lst)} filings in range")

    # 3. XBRL financial facts
    print("  [4/6] Fetching XBRL company facts …")
    xbrl = fetch_xbrl_facts(cik)
    print(f"         Extracted {len(xbrl)} financial metric series")

    # 4. Risk factors (from latest 10-Ks)
    print("  [5/6] Extracting risk factors from 10-K filings …")
    risk_entries = []
    for filing in filing_map["10-K"][:max_filings]:
        print(f"         10-K {filing['date']} …", end="", flush=True)
        text = fetch_filing_text(cik, filing)
        risks = extract_risk_factors(text) if text else ""
        entry = {
            "filing_date": filing["date"],
            "accession_number": filing["accession_number"],
            "edgar_url": (
                f"{EDGAR_BASE}/Archives/edgar/data/{int(filing.get('cik') or cik)}"
                f"/{filing['accession_number'].replace('-','')}"
                f"/{filing['primary_document']}"
            ),
            "risk_factors": risks,
            "word_count": len(risks.split()) if risks else 0,
        }
        risk_entries.append(entry)
        print(f" {entry['word_count']:,} words extracted")

    # 5. Proxy data (from latest DEF 14As)
    print("  [6/6] Extracting proxy data from DEF 14A filings …")
    proxy_entries = []
    for filing in filing_map["DEF 14A"][:max_filings]:
        print(f"         DEF 14A {filing['date']} …", end="", flush=True)
        text = fetch_filing_text(cik, filing)
        sections = extract_proxy_sections(text) if text else {}
        entry = {
            "filing_date": filing["date"],
            "accession_number": filing["accession_number"],
            "edgar_url": (
                f"{EDGAR_BASE}/Archives/edgar/data/{int(filing.get('cik') or cik)}"
                f"/{filing['accession_number'].replace('-','')}"
                f"/{filing['primary_document']}"
            ),
            "sections": sections,
        }
        proxy_entries.append(entry)
        print(f" {len(sections)} sections extracted")

    # ── Build output documents ────────────────────────────────────────────────

    now_iso = datetime.now(timezone.utc).isoformat()

    financials = {
        "generated_at": now_iso,
        "period_from": CUTOFF.strftime("%Y-%m-%d"),
        "period_to": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "company": meta,
        "filings_index": {
            "10-K":    [{"date": f["date"], "accession_number": f["accession_number"]} for f in filing_map["10-K"]],
            "10-Q":    [{"date": f["date"], "accession_number": f["accession_number"]} for f in filing_map["10-Q"]],
            "8-K":     [{"date": f["date"], "accession_number": f["accession_number"], "items": f["items"]} for f in filing_map["8-K"]],
            "DEF 14A": [{"date": f["date"], "accession_number": f["accession_number"]} for f in filing_map["DEF 14A"]],
        },
        "current_reports_8k": [annotate_8k(dict(f)) for f in filing_map["8-K"]],
        "xbrl_metrics": xbrl,
    }

    proxy = {
        "generated_at": now_iso,
        "company": meta["company_name"],
        "ticker": ticker.upper(),
        "cik": meta["cik_plain"],
        "proxy_statements": proxy_entries,
    }

    risks = {
        "generated_at": now_iso,
        "company": meta["company_name"],
        "ticker": ticker.upper(),
        "cik": meta["cik_plain"],
        "risk_filings": risk_entries,
    }

    # ── Write files ───────────────────────────────────────────────────────────

    output_dir.mkdir(parents=True, exist_ok=True)

    _write_json(output_dir / "financials.json", financials)
    _write_json(output_dir / "proxy.json", proxy)
    _write_json(output_dir / "risks.json", risks)

    print("\n  Output files written:")
    for name in ("financials.json", "proxy.json", "risks.json"):
        p = output_dir / name
        size_kb = p.stat().st_size / 1024
        print(f"    {p}  ({size_kb:.1f} KB)")


def _write_json(path: Path, data):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False, default=str)
    print(f"  ✓ {path.name}")


# ── Entry point ────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Fetch SEC EDGAR data for a public company.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("ticker", help="NYSE/NASDAQ ticker symbol, e.g. AAPL")
    parser.add_argument(
        "--output-dir", "-o", default=".",
        help="Directory for output JSON files (default: current directory)",
    )
    parser.add_argument(
        "--max-filings", "-n", type=int, default=5,
        help="Max 10-K and DEF 14A filings to download for text extraction (default: 5)",
    )
    args = parser.parse_args()

    try:
        run(
            ticker=args.ticker,
            output_dir=Path(args.output_dir),
            max_filings=args.max_filings,
        )
        print("\nDone.")
    except ValueError as e:
        print(f"\nError: {e}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("\nAborted.", file=sys.stderr)
        sys.exit(130)


if __name__ == "__main__":
    main()
