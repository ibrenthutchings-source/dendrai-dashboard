/* ============================================================
   Dendrai Risk Engine — dynamic profile builder
   Derives risk profiles from EDGAR financials + 8-K / proxy /
   comment-letter evidence + FRED + RSS. Every entity is scored
   against one universal taxonomy from its OWN evidence — there
   are no industry templates or baseline scores. A category with
   no evidence is "not assessed", never given a default.
   ============================================================ */

window.RISK_ENGINE = (function () {
  'use strict';
  // $ amount given in millions → "$850M" / "$1.3B" / "$1.2T" (rolls up past 1,000).
  const fmtMoneyM = (v) => {
    if (v == null || !Number.isFinite(Number(v))) return 'n/a';
    const n = Number(v), a = Math.abs(n), s = n < 0 ? '−' : '';
    if (a >= 1e6)  return `${s}$${(a / 1e6).toFixed(1)}T`;
    if (a >= 1000) return `${s}$${(a / 1000).toFixed(1)}B`;
    return `${s}$${Math.round(a)}M`;
  };

  // ── Utilities ──────────────────────────────────────────────
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const pct   = (v, d=1) => v != null ? (v * 100).toFixed(d) + '%' : 'n/a';
  const fmt   = (v, d=0) => v != null ? v.toFixed(d) : 'n/a';
  // Thresholds on 0-25 scale (impact × likelihood)
  const RAG_RED = 15, RAG_AMBER = 9;   // single definition; Stage 2's trace text reads these
  const ragOf = s => s >= RAG_RED ? 'R' : s >= RAG_AMBER ? 'A' : 'G';
  const ceOf  = (s, base) => {
    const d = s - base;
    if (d > 5.0)  return 'WEAK';
    if (d > 1.25) return 'ADEQUATE';
    return 'STRONG';
  };
  const velOf = (score, base) => {
    const d = score - base;
    if (d > 3.75) return 3;
    if (d > 1.75) return 2;
    if (d > 0.25) return 1;
    if (d < -2.0) return -1;
    return 0;
  };
  const histOf = (score, base, n = 6) => {
    const step = (score - base) / Math.max(1, n - 1);
    return Array.from({ length: n }, (_, i) =>
      +clamp(base + step * i, 1.0, 25.0).toFixed(1));
  };
  // tier(val, fallback, [pred, delta], ...) — picks FIRST matching
  function tier(val, fallback, ...tiers) {
    if (val == null) return fallback;
    for (const [pred, delta] of tiers) {
      if (pred(val)) return delta;
    }
    return fallback;
  }

  // ── Impact by category (0-5 scale) ────────────────────────
  const CATEGORY_IMPACT = {
    'Revenue':             4,
    'Operational':         3,
    'Financial Reporting': 4,
    'Supply':              4,
    'Cybersecurity':       4,
    'Trade Compliance':    5,
    'ESG':                 2,
    'Compliance':          3,
    'Legal':               3,
    'Strategic':           3,
    // Added with the evidence-scored taxonomy; mirrors risk_rating_engine.py.
    'Liquidity':           5,
    'Governance':          3,
    'Audit Oversight':     4,
    'Technology':          3,
  };

  // ── SIC → Industry ─────────────────────────────────────────
  // Synchronous lookup (required — buildProfile() is called synchronously).
  // The backend exposes GET /industry/from-sic as the canonical source.
  // This table must stay in sync with _classify_sic() in api_server.py.
  function sic2industry(sic) {
    const n = parseInt(sic, 10);
    if (!isFinite(n)) return 'Generic';
    if (n === 3674 || (n >= 3672 && n <= 3679) || n === 3559 || n === 3577) return 'Semiconductors';
    if (n === 3711 || n === 3714 || n === 3716 || n === 3519) return 'Automotive OEM';
    if (n >= 7370 && n <= 7379) return 'Software & Cloud';
    if (n >= 6020 && n <= 6199) return 'Financial Services';
    if ((n >= 2830 && n <= 2836) || (n >= 8010 && n <= 8099)) return 'Healthcare & Pharma';
    if (n >= 5200 && n <= 5999) return 'Retail & Consumer';
    if ((n >= 1300 && n <= 1382) || n === 2911) return 'Energy & Resources';
    if (n >= 4911 && n <= 4939) return 'Utilities';
    if (n >= 2000 && n <= 3999) return 'Industrial & Manufacturing';
    return 'Generic';
  }

  // ── Industry label → canonical taxonomy key ────────────────
  // cfg.industry (the Setup screen's dropdown, and TICKER_META's autofill)
  // uses a more granular label set than the risk/forecast templates below
  // are keyed by. Without this, any manually-selected or autofilled industry
  // label fails every TEMPLATES/GREY_SWAN_EVENTS/FRED_BY_INDUSTRY/
  // INDUSTRY_KPI_DEFS/ANALYST_CONSENSUS_DB/_GEO_DEFAULTS/_SEG_DEFAULTS lookup
  // and silently falls back to 'Generic' — sic2industry()'s output already
  // matches this taxonomy, only the dropdown labels need mapping.
  const INDUSTRY_ALIASES = {
    'Analog Semiconductors':      'Semiconductors',
    'Digital Semiconductors':     'Semiconductors',
    'Semiconductor Equipment':    'Semiconductors',
    'Memory Semiconductors':      'Semiconductors',
    'Industrial / Manufacturing': 'Industrial & Manufacturing',
    'Energy / Utilities':         'Energy & Resources',
    'Retail':                     'Retail & Consumer',
  };
  function normalizeIndustry(industry) {
    return INDUSTRY_ALIASES[industry] || industry;
  }

  // ── Ratio Computation ──────────────────────────────────────
  function computeRatios(fin) {
    if (!fin) return {};
    const getV = f => f?.latestAnnual?.val ?? null;
    const getP = f => {
      const s = (f?.series ?? [])
        .filter(x => x.form === '10-K' && x.fp === 'FY')
        .sort((a, b) => b.end > a.end ? 1 : -1);
      return s[1]?.val ?? null;
    };
    const div  = (n, d) => (n != null && d && d !== 0) ? n / d : null;
    const yoy  = (c, p) => (c != null && p && p !== 0) ? (c - p) / p : null;

    const rev    = getV(fin.revenue);
    const revP   = getP(fin.revenue);
    const cogs   = getV(fin.cogs);
    const rd     = getV(fin.rd);
    const sga    = getV(fin.sga);
    const assets = getV(fin.assets);
    const assetsP= getP(fin.assets);
    const cash   = getV(fin.cash);
    const ar     = getV(fin.ar);
    const arP    = getP(fin.ar);
    const ni     = getV(fin.netIncome);
    const cfo    = getV(fin.cfo);
    const capex  = getV(fin.capex);
    const currentAssets      = getV(fin.currentAssets);
    const currentLiabilities = getV(fin.currentLiabilities);
    const liabilities        = getV(fin.liabilities);
    const stockholdersEquity = getV(fin.stockholdersEquity);
    const retainedEarnings   = getV(fin.retainedEarnings);
    const operatingIncome    = getV(fin.operatingIncome);

    const revGrowth    = yoy(rev, revP);
    const grossMargin  = (rev && cogs) ? (rev - cogs) / rev
                       : (fin.grossMarginPct != null ? fin.grossMarginPct / 100 : null);
    const rdIntensity  = div(rd, rev);
    const sgaIntensity = div(sga, rev);
    const niMargin     = div(ni, rev);
    const assetGrowth  = yoy(assets, assetsP);
    const cashRatio    = div(cash, assets);
    const fcf          = (cfo != null && capex != null) ? cfo - capex : cfo;
    const fcfMargin    = div(fcf, rev);
    const tata         = (ni != null && cfo != null && assets) ? (ni - cfo) / assets : null;
    const dsri         = (ar && rev && arP && revP) ? (ar / rev) / (arP / revP) : null;
    const sgi          = (rev && revP) ? rev / revP : null;
    const cogsP        = getP(fin.cogs);
    const grossMarginPrev = (revP && cogsP) ? (revP - cogsP) / revP : null;

    // Simplified Beneish M-score (5 of 8 variables; missing require prior-yr COGS)
    const mscore = (() => {
      const d = dsri ?? 1.0;
      const t = tata ?? 0.0;
      const s = sgi ?? 1.0;
      return -4.84 + 0.920 * d + 0.528 * 1.0 + 0.892 * s + 4.679 * t;
    })();

    // Altman Z''-Score (general/non-manufacturer variant, book equity in
    // place of market equity — this app has no stock-price data source).
    // Missing sub-terms held at neutral 0, same resilience as mscore above.
    const workingCapital = (currentAssets != null && currentLiabilities != null) ? currentAssets - currentLiabilities : null;
    const zscore = (() => {
      const x1 = div(workingCapital, assets) ?? 0.0;
      const x2 = div(retainedEarnings, assets) ?? 0.0;
      const x3 = div(operatingIncome, assets) ?? 0.0;
      const x4 = div(stockholdersEquity, liabilities) ?? 0.0;
      return 6.56 * x1 + 3.26 * x2 + 6.72 * x3 + 1.05 * x4;
    })();

    const wcToAssets = div(workingCapital, assets);
    const equityToLiabilities = div(stockholdersEquity, liabilities);
    return { rev, revP, revGrowth, grossMargin, grossMarginPrev, rdIntensity, sgaIntensity,
             wcToAssets, equityToLiabilities, mscoreVal: mscore, zscoreVal: zscore,
             niMargin, assetGrowth, cashRatio, fcf, fcfMargin, tata, dsri, sgi,
             mscore, zscore, workingCapital, liabilities, stockholdersEquity,
             cash, assets, ar, ni, cfo, capex, operatingIncome };
  }

  // ── Universal risk taxonomy (replaces the per-industry templates) ──────
  // Every entity is assessed against the SAME categories; a category's score
  // is derived only from evidence about THAT entity. No industry baseline,
  // no hand-set base score. Mirrors agentic-tools/risk_taxonomy.py (the
  // authoritative scorer when the MCP server is reachable) so Live-JS and
  // Mock mode score identically.
  //
  //   likelihood = clamp(1.0 + Σ evidence points, 0.5, 5.0)
  //   score      = impact(category) × likelihood           (0-25; R≥15, A≥9)
  //
  // A category with NO evidence input is "not assessed": it is withheld from
  // profile.risks (so RAG counts, appetite, audit scope and every score-
  // reading screen only ever see real scores) and listed in
  // profile.notAssessed so Gate 1 / reports can show the coverage gap.
  const BASE_LIKELIHOOD = 1.0;
  const ev = (source, label, points, o = {}) =>
    ({ source, label, points: +(+points).toFixed(2), trend: !!o.trend, observed: o.observed ?? null });
  const _gt = (v, tiers, label, o = {}) => {
    if (v == null || Number.isNaN(v)) return null;
    const d = o.digits ?? 3;
    for (const [thr, pts] of [...tiers].sort((a, b) => b[0] - a[0]))
      if (v > thr) return ev(o.source || 'XBRL', `${label} ${v.toFixed(d)} > ${thr}`, pts, { trend: o.trend, observed: v });
    return ev(o.source || 'XBRL', `${label} ${v.toFixed(d)} within normal range`, 0, { trend: o.trend, observed: v });
  };
  const _lt = (v, tiers, label, o = {}) => {
    if (v == null || Number.isNaN(v)) return null;
    const d = o.digits ?? 3;
    for (const [thr, pts] of [...tiers].sort((a, b) => a[0] - b[0]))
      if (v < thr) return ev(o.source || 'XBRL', `${label} ${v.toFixed(d)} < ${thr}`, pts, { trend: o.trend, observed: v });
    return ev(o.source || 'XBRL', `${label} ${v.toFixed(d)} within normal range`, 0, { trend: o.trend, observed: v });
  };
  const _ok = a => a.filter(Boolean);

  // Ratio → evidence rules (same thresholds as risk_taxonomy.py). `r` is the
  // camelCase ratios object computeRatios() / the MCP mapper produce.
  const RATIO_RULES = {
    'TX-FRQ': r => _ok([
      // Shown, not scored: backtest (2026-12-14) found high accruals went with LOWER restatement / late-filing risk.
      _gt(r.tata, [[0.0, 0.0]], 'Total accruals / assets (informational, not scored)'),
      _gt(r.dsri, [[1.20, 1.0], [1.05, 0.4]], 'Receivables-to-sales index (DSRI)', { trend: true, digits: 2 }),
      r.mscoreVal != null ? _gt(r.mscoreVal, [[-1e9, 0.0]], 'Beneish M-Score (informational, not scored)', { source: 'Beneish', digits: 2 }) : null,
    ]),
    'TX-LIQ': r => _ok([
      _lt(r.cashRatio, [[0.05, 1.5], [0.10, 0.8]], 'Cash + securities / assets'),
      _lt(r.fcfMargin, [[-0.10, 1.5], [0.0, 0.7]], 'FCF margin'),
      r.zscoreVal != null ? _lt(r.zscoreVal, [[1.1, 2.0], [2.6, 0.8]], "Altman Z''-Score", { source: 'Altman', digits: 2 }) : null,
      _lt(r.wcToAssets, [[0.0, 0.5]], 'Working capital / assets'),
    ]),
    'TX-PRF': r => _ok([
      (r.grossMargin != null && r.grossMarginPrev != null)
        ? _lt(r.grossMargin - r.grossMarginPrev, [[-0.03, 1.2], [-0.01, 0.5]], 'Gross-margin change YoY', { trend: true }) : null,
      _lt(r.niMargin, [[0.0, 1.2], [0.03, 0.4]], 'Net margin'),
    ]),
    'TX-REV': r => _ok([
      _lt(r.revGrowth, [[-0.10, 2.0], [-0.05, 1.2], [0.0, 0.6]], 'Revenue growth YoY', { trend: true }),
      _gt(r.sgi, [[1.5, 0.6]], 'Sales growth index (SGI)', { trend: true, digits: 2 }),
    ]),
    'TX-CAP': r => _ok([
      _lt(r.equityToLiabilities, [[0.1, 1.5], [0.3, 0.8]], 'Equity / liabilities'),
      _gt(r.lvgi, [[1.2, 0.8]], 'Leverage index (LVGI)', { trend: true, digits: 2 }),
    ]),
  };

  // Presentation + audit-response text per category. Narrative text is built
  // from the evidence, never from industry boilerplate.
  const CATALOG = [
    { id: 'TX-FRQ', name: 'Financial Reporting Quality', category: 'Financial Reporting',
      obj: 'Test accrual quality, revenue-recognition cut-off and the drivers behind any restatement, impairment or non-reliance signal',
      controls: ['FRQ-101 Period-end close and reconciliation review', 'FRQ-105 Revenue recognition cut-off testing', 'FRQ-110 Journal-entry authorization and override monitoring'],
      mapFinding: 'Reporting-quality indicators (accruals, receivables, M-Score) or filings signal elevated misstatement risk',
      mapAction: 'Targeted substantive testing of accruals and revenue; management-override review; remediation tracked to Audit Committee',
      mapOwner: 'Chief Financial Officer / Controller', mapSuccessCriteria: 'Indicators back within normal range or each driver explained and evidenced; no unremediated deficiencies', reductionPct: 12 },
    { id: 'TX-LIQ', name: 'Liquidity & Going Concern', category: 'Liquidity',
      obj: 'Assess liquidity runway, covenant headroom and the going-concern basis of preparation',
      controls: ['LIQ-201 13-week cash forecast review', 'LIQ-205 Covenant compliance monitoring', 'LIQ-210 Going-concern assessment memo'],
      mapFinding: 'Liquidity / solvency indicators or events indicate elevated going-concern risk',
      mapAction: 'Refresh cash-flow forecast and covenant model; document management going-concern assessment; agree contingency funding plan',
      mapOwner: 'Chief Financial Officer / Treasurer', mapSuccessCriteria: 'Forecast shows adequate runway under downside case; covenant headroom documented; assessment reviewed by Audit Committee', reductionPct: 15 },
    { id: 'TX-PRF', name: 'Profitability & Margin Pressure', category: 'Financial Reporting',
      obj: 'Analyse margin drivers (price, mix, cost, inventory) and the reliability of cost allocations and reserves',
      controls: ['PRF-301 Margin bridge review', 'PRF-305 Inventory and cost-allocation testing'],
      mapFinding: 'Margin trend or profitability is below expectation without a documented driver analysis',
      mapAction: 'Quarterly margin-bridge reviewed by IA; reserve and cost-allocation methodology validated',
      mapOwner: 'Chief Financial Officer', mapSuccessCriteria: 'Margin drivers documented each quarter; reserve methodology validated', reductionPct: 10 },
    { id: 'TX-REV', name: 'Revenue Growth & Demand', category: 'Revenue',
      obj: 'Review revenue trend, concentration and the sustainability of reported growth or decline',
      controls: ['REV-401 Revenue trend and concentration analysis', 'REV-405 Bookings / backlog reconciliation'],
      mapFinding: 'Revenue trend deviates materially from prior year without a documented demand analysis',
      mapAction: 'Quarterly demand and concentration review; reconcile bookings to recognised revenue',
      mapOwner: 'Chief Revenue Officer / CFO', mapSuccessCriteria: 'Trend explained and reflected in forecast; concentration within policy', reductionPct: 10 },
    { id: 'TX-CAP', name: 'Capital Structure & Financial Obligations', category: 'Financial Reporting',
      obj: 'Review leverage, new obligations, off-balance-sheet arrangements and covenant exposure',
      controls: ['CAP-501 Debt and covenant register', 'CAP-505 Off-balance-sheet obligation register', 'CAP-510 Equity issuance log'],
      mapFinding: 'Leverage or obligation events are not tracked against covenant headroom in the risk register',
      mapAction: 'Trigger GRC review on 8-K Items 1.01 / 2.03 / 2.04 / 3.02; quarterly obligation-vs-covenant review',
      mapOwner: 'Treasurer / Chief Legal Officer', mapSuccessCriteria: 'Obligation register complete; covenant headroom reported quarterly', reductionPct: 12 },
    { id: 'TX-CYB', name: 'Cybersecurity & Data Protection', category: 'Cybersecurity',
      obj: 'Assess cyber incident response, materiality-determination process and Item 106 / 1C disclosure readiness',
      controls: ['CYB-601 Incident response and escalation', 'CYB-605 Materiality determination procedure', 'CYB-610 Third-party access review'],
      mapFinding: 'Cyber incident or threat signal not linked to a documented materiality and disclosure decision',
      mapAction: 'Document 8-K Item 1.05 decision path; tabletop the incident-to-disclosure workflow; review board cyber oversight',
      mapOwner: 'Chief Information Security Officer / General Counsel', mapSuccessCriteria: 'Materiality procedure tested; disclosure decision log maintained', reductionPct: 12 },
    { id: 'TX-GOV', name: 'Board & Executive Governance', category: 'Governance',
      obj: 'Review board and executive turnover, tenure / refreshment, succession coverage and committee continuity',
      controls: ['GOV-701 Director and officer change log', 'GOV-705 Succession plan coverage', 'GOV-710 Board refreshment and evaluation'],
      mapFinding: 'Leadership change or board tenure profile is not tracked as a governance risk with documented succession and refreshment',
      mapAction: 'Link 8-K Item 5.02 events to the register; document C-suite and committee-chair succession; adopt / confirm a board refreshment policy',
      mapOwner: 'General Counsel / Board Chair', mapSuccessCriteria: 'Succession documented for all C-suite roles; refreshment policy reviewed annually; KRI reported at each Audit Committee', reductionPct: 8 },
    { id: 'TX-AUD', name: 'Audit Oversight & Internal Control', category: 'Audit Oversight',
      obj: 'Assess auditor change circumstances, auditor tenure and partner rotation, ICFR conclusions and Audit Committee oversight',
      controls: ['AUD-801 Auditor independence and tenure monitoring', 'AUD-805 ICFR deficiency evaluation', 'AUD-810 Audit Committee pre-approval of services'],
      mapFinding: 'Auditor change, ICFR signal or auditor-tenure indicator needs documented Audit Committee evaluation',
      mapAction: 'Audit Committee to document the auditor-change rationale, review any Item 304 matters, and confirm partner-rotation compliance (5-yr lead / 7-yr other)',
      mapOwner: 'Audit Committee Chair / Chief Accounting Officer', mapSuccessCriteria: 'Rationale and rotation compliance minuted; no open ICFR deficiencies without remediation owner', reductionPct: 10 },
    { id: 'TX-REG', name: 'Regulatory, Legal & Enforcement', category: 'Compliance',
      obj: 'Review SEC comment-letter status, regulatory notices, listing compliance and legal contingencies',
      controls: ['REG-901 SEC comment-letter tracker', 'REG-905 Regulatory notice triage', 'REG-910 Legal contingency review'],
      mapFinding: 'Open or repeated regulator comments / notices are not tracked to resolution',
      mapAction: 'Track each comment through closure; assess whether prior-period disclosure needs amendment; report status to Audit Committee',
      mapOwner: 'General Counsel / Chief Compliance Officer', mapSuccessCriteria: 'All comment letters closed or on a documented plan; no unassessed regulatory notices', reductionPct: 10 },
    { id: 'TX-OPS', name: 'Operations & Supply Chain', category: 'Operational',
      obj: 'Review operational disruption, restructuring execution and supply-chain dependency',
      controls: ['OPS-1001 Supplier dependency register', 'OPS-1005 Restructuring cost and liability review'],
      mapFinding: 'Operational disruption or restructuring signal lacks a documented dependency and cost review',
      mapAction: 'Map critical suppliers and single points of failure; validate restructuring estimates',
      mapOwner: 'Chief Operating Officer', mapSuccessCriteria: 'Dependency register complete; restructuring liabilities validated', reductionPct: 10 },
    { id: 'TX-STR', name: 'Strategic Transactions & Concentration', category: 'Strategic',
      obj: 'Review acquisition / disposition accounting, integration risk and revenue or segment concentration',
      controls: ['STR-1101 Transaction accounting review', 'STR-1105 Concentration analysis'],
      mapFinding: 'Material transactions or concentration are not reflected in the risk register',
      mapAction: 'Post-transaction accounting review; annual concentration analysis by customer, product and geography',
      mapOwner: 'Chief Strategy Officer / CFO', mapSuccessCriteria: 'Purchase accounting validated; concentration analysis in annual IA report', reductionPct: 10 },
    { id: 'TX-MAC', name: 'Macro & Market Conditions', category: 'Strategic',
      obj: 'Assess exposure to the macro indicators currently moving against the entity and the adequacy of scenario planning',
      controls: ['MAC-1201 Macro indicator monitoring', 'MAC-1205 Scenario and stress-test refresh'],
      mapFinding: 'Adverse macro indicators are not reflected in scenario planning',
      mapAction: 'Refresh scenarios with current leading indicators; set indicator-based triggers',
      mapOwner: 'Chief Financial Officer', mapSuccessCriteria: 'Scenarios refreshed quarterly with indicator triggers', reductionPct: 8 },
    { id: 'TX-ESG', name: 'ESG & Climate Disclosure', category: 'ESG',
      obj: 'Review climate / sustainability disclosure accuracy and substantiation of public claims',
      controls: ['ESG-1301 Disclosure controls for sustainability data', 'ESG-1305 Claim substantiation review'],
      mapFinding: 'Sustainability disclosures lack documented data controls or substantiation',
      mapAction: 'Establish disclosure controls over ESG metrics; review public claims for substantiation',
      mapOwner: 'Chief Sustainability Officer / General Counsel', mapSuccessCriteria: 'Metrics under disclosure controls; claims substantiated', reductionPct: 8 },
    { id: 'TX-TRD', name: 'Trade & Sanctions Compliance', category: 'Trade Compliance',
      obj: 'Assess export-control, sanctions and restricted-party screening effectiveness',
      controls: ['TRD-1401 Restricted-party screening', 'TRD-1405 Export classification review'],
      mapFinding: 'Trade / sanctions signal is not matched to screening and classification controls',
      mapAction: 'Validate screening coverage and export classification; consider voluntary self-disclosure where warranted',
      mapOwner: 'Chief Compliance Officer', mapSuccessCriteria: 'Screening coverage validated; classification current', reductionPct: 10 },
    // Added in Tranche 2 (mirrors risk_taxonomy.py; appended so existing order is unchanged).
    { id: 'TX-LIT', name: 'Litigation & Contingent Liabilities', category: 'Legal',
      obj: 'Assess the completeness of loss-contingency accruals and disclosure for pending litigation, investigations and uncertain tax positions',
      controls: ['LIT-1501 Legal-matter inventory and attorney letters', 'LIT-1505 Loss-contingency (ASC 450) accrual review'],
      mapFinding: 'Pending matters or stated exposure are not matched to an accrual / disclosure review',
      mapAction: 'Reconcile the legal-matter inventory to accruals and disclosures; obtain updated attorney letters',
      mapOwner: 'General Counsel / Chief Financial Officer', mapSuccessCriteria: 'Every material matter has a documented accrual or disclosure conclusion', reductionPct: 8 },
    { id: 'TX-KEY', name: 'Key-Person & Succession', category: 'Governance',
      obj: 'Review succession planning and continuity of control ownership for key executives after recent or pending leadership changes',
      controls: ['KEY-1601 Succession plan for CEO / CFO / key officers', 'KEY-1605 Delegation of authority and ICFR ownership during transitions'],
      mapFinding: 'Recent leadership departures or interim appointments are not matched to a succession and control-ownership plan',
      mapAction: 'Document succession cover for key roles and reassign control ownership held by departed officers',
      mapOwner: 'Board / Chief Human Resources Officer', mapSuccessCriteria: 'Succession plan approved; control owners re-assigned within 30 days of a departure', reductionPct: 8 },
    { id: 'TX-3PR', name: 'Third-Party & Technology Dependency', category: 'Technology',
      obj: 'Assess dependence on critical third parties, cloud / outsourced services, legacy systems and AI, and the oversight and exit plans around them',
      controls: ['3PR-1701 Critical-vendor inventory and tiering', '3PR-1705 Third-party SOC report review and exit / concentration plan', '3PR-1710 AI and model inventory with owner and review'],
      mapFinding: 'Critical third-party and technology dependencies are not matched to oversight, resilience and exit plans',
      mapAction: 'Tier critical vendors, review their assurance reports, and document concentration and exit plans',
      mapOwner: 'Chief Information Officer / Chief Procurement Officer', mapSuccessCriteria: 'All critical vendors tiered with current assurance and an exit plan', reductionPct: 8 },
  ];
  const CATALOG_BY_ID = Object.fromEntries(CATALOG.map(c => [c.id, c]));

  // Narrative built from the evidence the score rests on.
  function narrativeFromEvidence(name, items, score) {
    const top = [...items].filter(i => i.points > 0).sort((a, b) => b.points - a.points).slice(0, 3);
    if (!top.length) return `${name}: ${items.length} data point(s) reviewed, none adverse (score ${score}/25).`;
    return `${name} — score ${score}/25 driven by: ${top.map(i => `${i.label} [${i.source}]`).join('; ')}.`;
  }

  // Score one catalog category from its evidence list. Returns a risk row,
  // or null when there is no evidence at all ("not assessed").
  function scoreRow(cat, evidence) {
    if (!evidence || !evidence.length) return null;
    const impact = CATEGORY_IMPACT[cat.category] || 3;
    const total = evidence.reduce((s, e) => s + e.points, 0);
    const structural = evidence.filter(e => !e.trend).reduce((s, e) => s + e.points, 0);
    const lik = clamp(BASE_LIKELIHOOD + total, 0.5, 5.0);
    let score = +clamp(impact * lik, 0, 25).toFixed(1);
    // An evidence item may carry floor:'R' (8-K Item 1.03 bankruptcy).
    if (evidence.some(e => e.floor === 'R') && score < RAG_RED) score = RAG_RED;
    const base25 = +clamp(impact * clamp(BASE_LIKELIHOOD + structural, 0.5, 5.0), 0, 25).toFixed(1);
    return {
      id: cat.id, taxonomy_id: cat.id, name: cat.name, category: cat.category,
      impact, likelihood: +lik.toFixed(1), score, rag: ragOf(score),
      velocity: velOf(score, base25), ce: ceOf(score, base25), base: base25,
      inherent: +clamp(score + 2.5, score, 25.0).toFixed(1), residual: score,
      peer: score > base25 + 2.5 ? 'above' : score < base25 - 1.25 ? 'below' : 'in-line',
      hist: histOf(score, base25),
      assessed: true, evidence,
      narrative: narrativeFromEvidence(cat.name, evidence, score),
    };
  }


  // ── SIC-peer comparison ──────────────────────────────────────────────────
  // Deterministic: the subject's gross margin, revenue growth, Beneish M-score and
  // Altman Z'' against the MEDIAN of its SIC peers (needs >= MIN_PEERS peers with
  // that metric). Structural evidence (not "recent change"): it says where the
  // entity sits against its industry, in either direction.
  const MIN_PEERS = 3;
  const _median = (a) => {
    const v = a.filter(Number.isFinite).sort((x, y) => x - y);
    if (v.length < MIN_PEERS) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  };
  function peerEvidence(subject, peers, label = 'SIC peers') {
    const out = {}, comparison = {};
    const rows = Array.isArray(peers) ? peers : [];
    const add = (id, name, fmt, s, med, n, pts, higherIsWorse) => {
      const diff = s - med;
      comparison[name] = { subject: s, median: med, n };
      (out[id] = out[id] || []).push(ev(label,
        `${name} ${fmt(s)} vs ${label} median ${fmt(med)} (${diff >= 0 ? '+' : ''}${fmt(diff)}; n=${n})`,
        pts, { observed: { subject: s, median: med, n } }));
    };
    const pct = (v) => `${(v * 100).toFixed(1)}%`;
    const num = (v) => v.toFixed(2);
    const get = (k) => rows.map(p => p[k]).filter(Number.isFinite);
    const s = subject || {};

    const gm = _median(get('gross_margin'));
    if (Number.isFinite(s.grossMargin) && gm != null) {
      const d = s.grossMargin - gm;
      add('TX-PRF', 'Gross margin', pct, s.grossMargin, gm, get('gross_margin').length, d <= -0.10 ? 0.8 : d <= -0.05 ? 0.4 : d >= 0.05 ? -0.2 : 0.0);
    }
    const rg = _median(get('revenue_growth'));
    if (Number.isFinite(s.revGrowth) && rg != null) {
      const d = s.revGrowth - rg;
      add('TX-REV', 'Revenue growth', pct, s.revGrowth, rg, get('revenue_growth').length, d <= -0.10 ? 0.8 : d <= -0.05 ? 0.4 : d >= 0.10 ? -0.2 : 0.0);
    }
    const ms = _median(get('m_score'));
    if (Number.isFinite(s.mscore) && ms != null) {
      const d = s.mscore - ms;
      add('TX-FRQ', 'Beneish M-score', num, s.mscore, ms, get('m_score').length, 0.0 /* display-only: M-score not supported by the 2026-12-16 backtest */);
    }
    const zs = _median(get('z_score'));
    if (Number.isFinite(s.zscore) && zs != null) {
      const d = s.zscore - zs;   // lower Z'' = closer to distress
      add('TX-LIQ', "Altman Z''", num, s.zscore, zs, get('z_score').length, d <= -1.5 ? 0.5 : d <= -0.75 ? 0.25 : d >= 1.5 ? -0.2 : 0.0);
    }
    return { evidence: out, comparison, n: rows.length };
  }

  // Ratio evidence for every category (JS mirror of risk_taxonomy._RATIO_RULES).
  function ratioEvidence(ratios) {
    const out = {};
    for (const [id, rule] of Object.entries(RATIO_RULES)) out[id] = ratios && Object.keys(ratios).length ? rule(ratios) : [];
    return out;
  }

  // Combine evidence maps ({txId: [items]}) and score the whole taxonomy.
  // Returns { risks (assessed only), notAssessed: [{id,name,category,reason}] }.
  function scoreTaxonomy(evidenceMaps) {
    const merged = {};
    for (const m of evidenceMaps) for (const [k, v] of Object.entries(m || {})) (merged[k] = merged[k] || []).push(...v);
    const risks = [], notAssessed = [];
    for (const cat of CATALOG) {
      const row = scoreRow(cat, merged[cat.id]);
      if (row) risks.push(row);
      else notAssessed.push({ id: cat.id, name: cat.name, category: cat.category,
        reason: 'No evidence available for this category in the current data sources' });
    }
    return { risks, notAssessed };
  }

  // ── Build Risk Array from ratios (Live-JS / Mock mode) ──────
  function buildRisks(ratios, extraEvidenceMaps = []) {
    return scoreTaxonomy([ratioEvidence(ratios), ...extraEvidenceMaps]);
  }

  // ── Build Objectives ────────────────────────────────────────
  function buildObjectives(risks, industry) {
    const sorted = [...risks].sort((a, b) => b.score - a.score).slice(0, 6);
    return sorted.map((r, i) => {
      // A segment/geography-specific risk (segment_risk_tool.py — id like
      // "SGG01C") has no matching template; there's no per-segment
      // objective template to borrow one from either (see
      // mapSegmentRisks' docstring in mcp-data.js for why). Falling back to
      // tmpl[0] here used to silently borrow an unrelated template's
      // objective text and controls list — worse than building the
      // objective from the risk's own name/narrative directly.
      const t = r.segment_name ? null : CATALOG_BY_ID[r.id];
      const priority = r.score >= 17 ? 'P1' : r.score >= 11 ? 'P2' : 'P3';
      return {
        id: `O-${String(i + 1).padStart(2, '0')}`,
        priority,
        objective: t?.obj || `Audit ${r.name}`,
        evidence_basis: (r.evidence || []).filter(e => e.points > 0).slice(0, 3).map(e => e.label),
        linked_risk: r.id,
        sprint: priority === 'P1' ? 1 : priority === 'P2' ? 2 : 3,
        hours: priority === 'P1' ? 120 : priority === 'P2' ? 80 : 40,
        controls: t?.controls || [],
        rationale: `${r.name} score ${r.score}/25 (${r.rag}), velocity ${r.velocity > 0 ? '+' : ''}${r.velocity}. ${(r.narrative || '').slice(0, 120)}…`,
        segment_type: r.segment_type || null,
        segment_name: r.segment_name || null,
      };
    });
  }

  // ── Build MAPs ───────────────────────────────────────────────
  function buildMAPs(risks, objectives) {
    return objectives.map((o, i) => {
      const r = risks.find(x => x.id === o.linked_risk);
      if (!r) return null;
      const tmpl = CATALOG_BY_ID[r.id];
      return {
        id: `MAP-${String(i + 1).padStart(2, '0')}`,
        finding: tmpl?.mapFinding || `${r.name} — control gap identified`,
        condition: r.narrative,
        root_cause: `Root cause analysis required — risk score ${r.score}/25 with velocity ${r.velocity > 0 ? '+' : ''}${r.velocity}.`,
        risk_impact: r.rag,
        linked_risk: r.id,
        action: tmpl?.mapAction || `Implement controls to reduce ${r.name} risk to target level`,
        owner: tmpl?.mapOwner || 'Chief Risk Officer',
        due_date: (() => { const now = new Date(); const curQ = Math.ceil((now.getMonth()+1)/3); const off = 1 + (r.rag === 'R' ? 0 : 1) + i; const tq = curQ + off; const dq = ((tq - 1) % 4) + 1; const dy = now.getFullYear() + Math.floor((tq - 1) / 4); return `${dy}-Q${dq}`; })(),
        completion_pct: Math.max(0, 30 - i * 5),
        success_criteria: tmpl?.mapSuccessCriteria || `${r.name} risk score reduced to target level; controls validated by IA`,
        reduction_pct: tmpl?.reductionPct || 12,
      };
    }).filter(Boolean);
  }

  // ── Build Scenarios ─────────────────────────────────────────
  function buildScenarios(risks, ratios, ticker, industry) {
    const topRed = risks.filter(r => r.rag === 'R').map(r => r.id);
    // Plain names for the "risks that would reach red" list (ids like TX-REG mean nothing to a reader)
    const riskLabel = id => { const r = risks.find(x => x.id === id); return r ? (r.name || id).split('—')[0].trim() : id; };
    const redNames = n => topRed.slice(0, n).map(riskLabel);
    // "A, B, C and 2 others" in plain English, de-duplicated, for sentences
    const plainList = (ids, max = 3) => {
      const names = [...new Set(ids.map(riskLabel))];
      if (names.length <= max) return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
      const rest = names.length - max;
      return `${names.slice(0, max).join(', ')} and ${rest} other${rest > 1 ? 's' : ''}`;
    };
    const topAmb = risks.filter(r => r.rag === 'A').map(r => r.id).slice(0, 2);
    // Probability of each case over the next 12 months. A judgement model, not a statistical fit:
    // the more risks are red, the higher their average score and the faster they are moving, the
    // more weight moves from Bull to Bear. The three always add up to 100%.
    const nR = risks.length || 1;
    const avgScore = risks.reduce((t, r) => t + (r.score || 0), 0) / nR / 25;
    const redShare = risks.filter(r => r.rag === 'R').length / nR;
    const meanVel  = risks.reduce((t, r) => t + (r.velocity || 0), 0) / nR;
    const velN     = Math.min(1, Math.max(0, (meanVel + 1) / 4));
    const stress   = Math.min(1, Math.max(0, 0.40 * Math.min(1, avgScore / 0.5) + 0.35 * Math.min(1, redShare / 0.3) + 0.25 * velN));
    const pBear = Math.round(15 + 30 * stress), pBull = Math.round(25 - 17 * stress), pBase = 100 - pBear - pBull;
    const probBasis = `Chance over the next 12 months, set by judgement (not a statistical forecast). It moves toward the Bear case as more risks turn red, their scores rise and they speed up. Current stress reading: ${Math.round(stress * 100)} out of 100 (${risks.filter(r => r.rag === 'R').length} of ${nR} risks red, average score ${(avgScore * 25).toFixed(1)} out of 25). The three cases always add up to 100%.`;
    const revStr  = ratios.revGrowth != null ? `${(ratios.revGrowth * 100).toFixed(1)}%` : 'n/a';
    const gmStr   = ratios.grossMargin != null ? `${(ratios.grossMargin * 100).toFixed(1)}%` : 'n/a';
    // revenue_at_risk_m: revenue not realized vs. prior year if scenario materialises (millions).
    // Each value is derived from the scenario's own revenue_impact_pct for consistency.
    // Only a negative impact (contraction) produces a positive at-risk figure; upside returns 0.
    const revM = ratios.rev != null ? ratios.rev / 1e6 : null;
    const bearRiskM  = revM != null ? Math.round(revM * 0.18)                                                          : null;
    const baseImpact = ratios.revGrowth ?? -0.03;
    const baseRiskM  = revM != null ? Math.max(0, Math.round(revM * -baseImpact))                                      : null;
    const bullImpact = ratios.revGrowth != null ? (ratios.revGrowth + 0.08) : 0.05;
    const bullRiskM  = revM != null ? Math.max(0, Math.round(revM * -bullImpact))                                      : 0;
    return [
      { id:'bear', name:`Bear — Several risks go wrong at once: ${risks[0]?.name?.split('—')[0].trim() || 'Primary Risk'} plus a weak economy`,
        description: `${topRed.length > 0 ? `The risks already rated red (${plainList(topRed)}) all go wrong together` : 'The top two amber risks get worse and turn red'}. Sales fall by 15–25% and the profit margin on products sold shrinks ${ratios.grossMargin != null ? `from ${gmStr} to below ${(Math.max(0,ratios.grossMargin-0.12)*100).toFixed(1)}%` : 'sharply'}. The business starts burning cash, and it gets harder to stay within loan conditions.`,
        probability:(pBear >= 35 ? 'HIGH' : pBear >= 22 ? 'MEDIUM' : 'LOW'), probability_pct:pBear, probability_basis:probBasis, revenue_impact_pct:-18, gross_margin_impact_bps:-380,
        revenue_at_risk_m: bearRiskM,
        runway_days:30, liquidity:'CONSTRAINED', kris_red: topRed.slice(0,3), red_risks: redNames(3),
        recovery:'PROLONGED_5Q_PLUS', audit_focus:['Are the money set aside for losses and expected costs big enough?','Are we meeting our loan conditions?','Is the going-concern disclosure (can the business keep operating?) adequate?'],
        vs_peers:`${ticker} is more exposed than similar companies on ${risks[0]?.name?.split('—')[0] || 'its biggest risk area'}.`,
        assumptions:{ 'Sales change':'-18%', 'Margin change':'-3.8 pts', 'Economy':'shrinking', 'Cash':'tight' } },
      { id:'base', name:`Base — Most likely case: current controls keep working`,
        description: `Risk scores level off because current controls keep working. Sales growth is ${revStr} and the profit margin on products sold stays near ${gmStr}. The biggest risks stay high but within what the company has said it can accept. Fix-it plans (MAPs) are delivered on time.`,
        probability:(pBase >= 50 ? 'HIGH' : pBase >= 35 ? 'MEDIUM' : 'LOW'), probability_pct:pBase, probability_basis:probBasis, revenue_impact_pct: ratios.revGrowth!=null?Math.round(ratios.revGrowth*100):-3,
        gross_margin_impact_bps:-50, revenue_at_risk_m: baseRiskM,
        runway_days:60, liquidity:'SUFFICIENT', kris_red: topRed.slice(0,1), red_risks: redNames(1),
        recovery:'MODERATE_3_4Q', audit_focus:['Fixing the top 3 risks','Are fix-it plans (MAPs) finishing by their due dates?','Watching how fast risks are moving'],
        vs_peers:`${ticker} is in line with similar companies; the top-priority fix-it plans (P1 MAPs) must be delivered.`,
        assumptions:{ 'Sales change': revStr, 'Margin change':'−0.5 pts', 'Controls':'hold', 'Fix-it plans':'on track' } },
      { id:'bull', name:`Bull — Risks fall and the economy helps`,
        description: `Fix-it plans (MAPs) finish early and the biggest risks drop one colour band. Sales ${ratios.revGrowth!=null&&ratios.revGrowth<0?'return to flat or modest growth':'grow faster'} and the profit margin on products sold improves. Every loan condition is met with room to spare.`,
        probability:(pBull >= 20 ? 'MEDIUM' : 'LOW'), probability_pct:pBull, probability_basis:probBasis, revenue_impact_pct: ratios.revGrowth!=null?Math.round((ratios.revGrowth+0.08)*100):5,
        gross_margin_impact_bps:150, revenue_at_risk_m: bullRiskM,
        runway_days:90, liquidity:'COMFORTABLE', kris_red:[], red_risks:[],
        recovery:'NONE', audit_focus:['Check that controls really are working','Check that sales booked early are recorded in the right period'],
        vs_peers:`${ticker} would do better than similar companies, taking risk into account, if the fix-it plans are delivered.`,
        assumptions:{ 'Sales change':'+5–8% above base', 'Fix-it plans':'ahead of schedule', 'Economy':'growing', 'Cash':'comfortable' } },
    ];
  }

  // ── Statistically fitted Bear / Base / Bull probabilities ─────────────
  // The backend (scenario_probability.py) fits the company's own revenue history and returns the
  // chance of each case. When it is present and fitted, it replaces the judgement numbers; when it
  // is missing (short history, offline, older run) the judgement numbers stay and say so.
  function applyFittedProbabilities(scenarios, fit) {
    if (!fit || !scenarios) return scenarios;
    const label = p => (p >= 50 ? 'HIGH' : p >= 20 ? 'MEDIUM' : 'LOW');
    if (!fit.fitted || !fit.probabilities) {
      scenarios.forEach(s => { s.probability_method = 'judgement';
        s.probability_fit_note = `Not statistically fitted: ${fit.reason || 'the fit was not available'}. The numbers shown are judgement estimates.`; });
      return scenarios;
    }
    const bt = fit.backtest || {};
    const g = fit.growth_range_pct || {};
    const basis = `Fitted to ${fit.n_quarters} quarters of this company's own revenue (through ${fit.last_quarter_end}). ` +
      `The model expects sales to grow ${fit.expected_growth_pct}% over the next 12 months (80% range ${g.p10}% to ${g.p90}%). ` +
      `Bear means sales end the year at least ${fit.thresholds.bear_shortfall_pct}% below that expectation, Bull at least ${fit.thresholds.bull_beat_pct}% above it, and Base anything in between. ` +
      `The range beside each figure reflects how uncertain the fit itself is. ` +
      (bt.n >= 8 ? `Tested against its own past: over ${bt.n} earlier forecasts the model's 80% range contained the actual outcome ${Math.round(bt.coverage_80 * 100)}% of the time. ` : '') +
      'It uses revenue only, so sudden events such as a new regulation or a cyber attack are not in these numbers (the Grey Swan covers those).';
    scenarios.forEach(s => {
      const p = fit.probabilities[s.id];
      if (!p) return;
      s.probability_pct = p.pct; s.probability_range = [p.lo, p.hi];
      s.probability = label(p.pct); s.probability_method = 'fitted';
      s.probability_basis = basis; s.probability_fit = fit;
    });
    return scenarios;
  }

  // ── Fitted chances of reporting events (restatement, auditor change, late filing, cyber) ──
  // From the backend's event model (event_model.py), fitted on SEC filings. Replaces the Grey Swan's
  // judgement probability when the chosen event is one the model covers.
  const GS_EVENT_FIT = {
    'Restatement and auditor resignation destroy trust in our reports': { key: 'restatement', what: 'files a restatement notice (8-K Item 4.02)' },
    'Ransomware attack takes core systems offline for weeks': { key: 'cyber', what: 'reports a material cyber incident to the SEC (8-K Item 1.05)',
      caveat: 'A weeks-long shutdown is only the severe end of such incidents, so the true chance of this exact event is lower than the figure shown.' },
  };
  function applyFittedEvents(gs, events) {
    if (!gs || !events || !events.fitted) return gs;
    const m = GS_EVENT_FIT[gs.name];
    const ev = m && events.events && events.events[m.key];
    if (!ev) return gs;
    const mod = events.model || {};
    gs.probability_pct = ev.pct; gs.probability_range = [ev.lo, ev.hi];
    gs.probability = `${ev.pct}% in the next 12 months`; gs.probability_method = 'fitted';
    gs.probability_basis = ev.base_rate_only
      ? `Base rate from SEC filings: ${ev.events_in_training} of the companies we studied reported an incident since the rule began in December 2023 (range ${ev.lo}% to ${ev.hi}%). There is too little history to adjust for company details. ${m.caveat || ''}`
      : `Fitted on ${mod.company_years} company-years of SEC filings from ${mod.companies} companies (${ev.events_in_training} such events), through ${mod.data_through}. Chance that a company with this one's size, growth, profits, debt, accruals and filing record ${m.what} in the next 12 months. A typical company: ${ev.typical_pct}%. Tested on later years the model had not seen: AUC ${ev.auc} (0.5 is a coin flip, 1.0 is perfect). It does not see allegations or news, which the Grey Swan's choice of event does.`;
    return gs;
  }

  // ── Grey Swan exogenous event library ──────────────────────
  // These are EXOGENOUS tail events — plausible but not yet in the risk register.
  // Each industry gets at least one event. The anchor risk from the register is used
  // only to provide context for *how* the external event propagates internally.
  const GREY_SWAN_EVENTS = {
    'Semiconductors': [
      { tx: ['TX-OPS', 'TX-TRD'],
        name: "Taiwan conflict cuts off our chip manufacturers",
        description: "Military tension around Taiwan stops shipments from the factories that make our chips, and we have no other maker who can step in. At first the delay looks manageable. Within a month our stock runs out and we cannot fill orders. This is much worse than the supply problems the register currently allows for.",
        catalysts: [
          "Military drills near Taiwan run longer than announced",
          "The US government suddenly restricts the sale of chip-making equipment",
          "Other factories quote lead times of 40 weeks or more, so there is no real alternative",
          "A review shows that more than 60% of our critical parts depend on one supplier",
        ] },
      { tx: ['TX-TRD', 'TX-REG'],
        name: "Sweeping US–China export controls wipe out China sales",
        description: "The US adds new export controls that cover older chips as well as advanced ones. Within about 90 days a large share of our China sales can no longer be shipped legally. This goes well beyond the trade restrictions the register currently allows for.",
        catalysts: [
          "More Chinese factories and equipment makers are added to the US restricted-buyers list",
          "The share of US content that triggers the rules is cut from 25% to 10%",
          "Customers cancel orders while they wait for the new rules to be explained",
          "Lawyers confirm that over 30% of our China-bound revenue now needs a new export licence",
        ] },
    ],
    'Automotive OEM': [
      { tx: ['TX-REV', 'TX-STR', 'TX-FRQ'],
        name: "Electric-vehicle demand collapses, leaving us with idle factories",
        description: "Far fewer people buy electric vehicles than forecast, because of worries about range, too few chargers and higher insurance costs. Within about 90 days the lines built for electric vehicles sit mostly empty, and we have to write down the value of that equipment. The Bear scenario does not cover this.",
        catalysts: [
          "Industry EV sales run more than 30% below forecasts for two months in a row",
          "Used and leased EVs lose value quickly, so our finance arm lends more cautiously",
          "The federal EV tax credit is narrowed, so buyers get less help",
          "Competitors postpone their EV programmes, which confirms the weak demand is lasting",
        ] },
    ],
    'Software & Cloud': [
      { tx: ['TX-CYB', 'TX-OPS', 'TX-REG'],
        name: "Major cloud outage or sudden AI ban hits our whole product",
        description: "Either our main cloud provider has a long outage across several regions, or a regulator suddenly bans an AI feature our product relies on. Customers leave and claim penalties for broken service promises. The damage then spreads into legal trouble and reputation harm that the register does not currently cover.",
        catalysts: [
          "The cloud provider misses its uptime promise, which triggers penalty clauses with our business customers",
          "A regulator in the US or EU orders us to stop using a core AI feature",
          "Large customers cite the outage to get out of multi-year contracts",
          "A cyber incident hits the system that delivers our service, and our security audit report has to be reissued",
        ] },
    ],
    'Financial Services': [
      { tx: ['TX-LIQ', 'TX-CAP', 'TX-MAC'],
        name: "Credit losses spread across the whole portfolio at once",
        description: "A shock hits many borrowers at the same time, such as a commercial property collapse, trouble at regional banks or a government debt downgrade. We have to set aside much more for loan losses, late payments jump and depositors withdraw money, all at once and by more than our stress tests assume.",
        catalysts: [
          "The Federal Reserve steps in because of stress beyond anything in its past stress tests",
          "Late payments rise at the same time across several loan types",
          "A rating agency puts one of our major counterparties on negative watch",
          "Regulators bring forward an examination after a system-wide warning",
        ] },
    ],
    'Healthcare & Pharma': [
      { tx: ['TX-REG', 'TX-REV'],
        name: "FDA rejection or trial halt destroys the value of our main drug",
        description: "The FDA unexpectedly rejects our lead drug application or stops a key trial. The expected value of our drug pipeline collapses, we have to withdraw our revenue outlook, and the loss of patent protection arrives sooner than planned. None of this is in any current scenario.",
        catalysts: [
          "The FDA sends a rejection letter for our flagship drug, citing manufacturing or trial data problems",
          "A late-stage trial is put on hold because of an unexpected safety signal",
          "A generic maker launches a copy of our main product while our appeal is still pending",
          "Medicare names our top-selling drug for price negotiation earlier than expected",
        ] },
    ],
    'Generic': [
      { tx: ['TX-REG', 'TX-GOV'],
        name: "Regulator action forces changes to how we operate",
        description: "A regulator takes unexpected action against us, such as a consent decree, a cease-and-desist order or a criminal referral. We have to change how we operate right away. Sales are disrupted and legal costs climb well beyond what the register currently allows for.",
        catalysts: [
          "A regulator publicly announces a formal investigation",
          "The board is told about a subpoena or an order to preserve documents",
          "A key customer stops ordering until the regulatory outcome is known",
          "Outside lawyers warn that the matter could become a criminal referral",
        ] },
    ],
  };
  // Cross-industry events: every entity is also scored against these, so a cyber / funding /
  // reporting problem in the evidence can surface a matching tail event whatever the industry.
  const GREY_SWAN_UNIVERSAL = [
    { tx: ['TX-CYB', 'TX-OPS'],
      name: "Ransomware attack takes core systems offline for weeks",
      description: "A ransomware attack locks us out of the systems we use to take orders, make products and keep the books. We cannot book sales for weeks. Customers and regulators expect us to disclose what happened, and the cost of recovery and lawsuits ends up far above what the register currently allows for.",
      catalysts: [
        "A security advisory names our industry, or one of our key suppliers, as an active target",
        "An attacker gains administrator-level access at a company that manages our IT",
        "A test of our backups fails, or restoring data takes longer than our target",
        "A competitor or critical supplier files a cyber-incident report with the SEC",
      ] },
    { tx: ['TX-LIQ', 'TX-CAP', 'TX-MAC'],
      name: "Funding-market freeze leaves us unable to refinance",
      description: "Credit markets seize up just as our debt falls due. Our banks cancel or reprice our credit line, we can no longer borrow in the market, and the room we have before breaking our loan terms disappears faster than our cash plan assumes.",
      catalysts: [
        "The extra interest lenders charge companies with our credit rating rises past anything in past stress tests",
        "A lender hints it may waive, or tighten, a loan condition",
        "A rating agency puts us on negative watch",
        "Short-term and term lending is effectively shut for our sector",
      ] },
    { tx: ['TX-FRQ', 'TX-AUD', 'TX-GOV'],
      name: "Restatement and auditor resignation destroy trust in our reports",
      description: "A serious accounting weakness forces us to correct past financial statements. The audit committee starts an investigation, and our auditor resigns or refuses to give an opinion. Late filings then put us in default with lenders and draw warnings from the stock exchange.",
      catalysts: [
        "The audit committee says it has opened an independent investigation into our accounting",
        "We file an SEC notice that past financials can no longer be relied on (8-K Item 4.02), or that the auditor has changed (Item 4.01)",
        "An annual or quarterly report is filed late (SEC Form NT 10-K or NT 10-Q)",
        "SEC staff comments move from questions to asking for a restatement analysis",
      ] },
  ];
  // ── Extra tail events, so more sectors have their own, and the pool can react to macro / regulatory news ──
  const mk = (tx, name, description, catalysts) => ({ tx, name, description, catalysts });
  GREY_SWAN_EVENTS['Semiconductors'].push(mk(['TX-REV', 'TX-STR'],
    'Big customers pause AI chip spending and orders are cancelled',
    'The few very large customers who buy most of our chips decide they have bought enough for now. Orders are pushed back or cancelled, our own stock piles up, and the price of what we hold falls. Sales drop much faster than our forecasts, which assume steady growth.',
    ['Our biggest customers say they will spend less on data centres next year', 'Orders are cancelled or pushed back by more than one quarter', 'Chips pile up unsold in distributors\' warehouses', 'A competitor or a customer\'s own chip takes a large share of new orders']));
  GREY_SWAN_EVENTS['Software & Cloud'].push(mk(['TX-REG', 'TX-CYB'],
    'A privacy ruling or large fine limits how we can use customer data',
    'A regulator or court finds that the way we collect or use customer data breaks privacy law. We have to change core features, pay a large fine and tell customers, and some customers stop buying while the changes are made.',
    ['A data-protection regulator opens a formal case against us or a close rival', 'A court rules against a similar data practice', 'Large customers ask for new data-handling guarantees before they renew', 'A new privacy law takes effect sooner than planned']));
  GREY_SWAN_EVENTS['Healthcare & Pharma'].push(mk(['TX-REG', 'TX-REV'],
    'New drug-pricing rules cut the price of our best-selling products',
    'Government price controls or a forced price negotiation sharply cut what we can charge for our top products, while rebate payments rise. Sales and margins fall together, long before any replacement product is ready.',
    ['Our top product is named for a government price negotiation', 'Insurers and pharmacy managers demand bigger rebates', 'A new price-cap rule is proposed in Congress or by the health regulator', 'Prescriptions for our top product fall month after month']));
  GREY_SWAN_EVENTS['Automotive OEM'].push(mk(['TX-OPS', 'TX-TRD'],
    'Tariffs or a parts shortage stop our assembly lines',
    'New tariffs, or a shortage of one key part, stop vehicles from being finished. Dealers run out of stock, costs jump and we cannot easily switch to other suppliers in time.',
    ['New tariffs are announced on vehicles or parts we import', 'A key supplier warns it cannot deliver on time', 'Plants cut shifts because parts are missing', 'Dealer stock of our models falls below a month\'s supply']));
  GREY_SWAN_EVENTS['Energy & Resources'] = [mk(['TX-REV', 'TX-MAC'],
    'Oil and gas prices collapse and stay low',
    'Prices for the fuels we sell fall sharply because of oversupply or weaker demand, and stay low for months. Sales and cash flow shrink, some of our reserves are no longer worth producing, and lenders ask for more security.',
    ['Producer groups fail to agree on output cuts', 'Prices stay below our break-even cost for several weeks', 'Global demand forecasts are cut again', 'Lenders re-test the value of our reserves and ask for more security'])];
  GREY_SWAN_EVENTS['Retail & Consumer'] = [mk(['TX-REV', 'TX-OPS'],
    'Shoppers cut spending sharply and shelves fill with unsold stock',
    'Households under pressure cut back on everything but essentials. Sales miss plans, stock builds up and has to be marked down, and cash is tied up in goods nobody is buying.',
    ['Consumer confidence falls for several months in a row', 'Same-store sales turn negative', 'Stock grows faster than sales for two quarters', 'Competitors start deep discounting early'])];
  GREY_SWAN_EVENTS['Industrial & Manufacturing'] = [mk(['TX-REV', 'TX-OPS'],
    'Factory orders collapse and a key plant has to close',
    'Customers cut orders at the same time as input costs rise. One of our main plants runs far below capacity, fixed costs are no longer covered and we face closure costs and job cuts.',
    ['The manufacturing activity index stays below 50 for several months', 'Order backlog falls more than 20%', 'Key customers delay deliveries or cancel contracts', 'Input costs rise while we cannot pass them on'])];
  GREY_SWAN_EVENTS['Utilities'] = [mk(['TX-OPS', 'TX-REG', 'TX-LIQ'],
    'A wildfire, storm or grid failure creates a very large liability',
    'A major disaster is traced to our equipment or operations. We face large claims and fines, regulators refuse to let us pass the costs on to customers, and our credit rating comes under pressure.',
    ['Extreme-weather warnings across our service area', 'Equipment inspections find overdue repairs', 'The regulator opens an investigation into a past incident', 'Insurers refuse to renew cover or raise the price sharply'])];
  ['Industrial & Manufacturing', 'Retail & Consumer', 'Energy & Resources', 'Utilities'].forEach(k => GREY_SWAN_EVENTS[k].push(...GREY_SWAN_EVENTS['Generic']));
  GREY_SWAN_UNIVERSAL.push(
    mk(['TX-REV', 'TX-MAC'],
      'A recession cuts customer spending across the whole economy',
      'The economy tips into recession. Customers delay purchases and cancel projects, payments come in slower, and our sales fall faster than our plans allow for.',
      ['Several economic indicators turn down together', 'Unemployment rises for three months in a row', 'Customers ask for longer payment terms', 'Our own order book weakens before the official data does']),
    mk(['TX-CAP', 'TX-LIQ', 'TX-MAC'],
      'Interest rates stay high and borrowing becomes much more expensive',
      'Interest rates stay high or rise further. Our interest bill grows, refinancing costs far more than planned, and spending we had counted on has to be cut to keep within our loan terms.',
      ['The central bank signals further rate rises or no cuts', 'Our borrowing cost on new debt rises sharply', 'Debt due within 12 months is larger than our cash', 'A lender reviews our loan terms']));
  // Cross-industry tail events, so the watchlist reflects the risk landscape of any public company, not one sector.
  GREY_SWAN_UNIVERSAL.push(
    mk(['TX-TRD', 'TX-REV', 'TX-REG'],
      'New sanctions or trade restrictions cut off a key market or supplier',
      'A government imposes sanctions, tariffs or an export ban that closes a market we sell into, or cuts off a supplier or material we rely on. Orders stop, goods are stuck at borders, and we cannot quickly replace the lost sales or supply.',
      ['A government announces sanctions or tariffs that cover our products, customers or suppliers', 'Our lawyers say a share of our sales now needs a licence we may not get', 'Customers or suppliers in the affected country stop dealing with us', 'Shipments are held up at borders or banks refuse to process payments']),
    mk(['TX-REV', 'TX-OPS'],
      'A key customer or supplier fails or walks away',
      'One of the few customers or suppliers we depend on goes bankrupt, switches to a competitor or stops delivering. A large part of our sales or supply disappears at once, and there is no ready replacement.',
      ['A top customer or supplier warns about its own finances or delays payments', 'A large customer announces it is moving work in-house or to a rival', 'We find out that one supplier is the only source of a critical part', 'A credit agency downgrades a major counterparty']),
    mk(['TX-REG', 'TX-LIQ'],
      'A large lawsuit or product-liability ruling creates a huge liability',
      'A court rules against us, or many claims are joined into one large case, such as a class action or a product-safety claim. Damages, legal costs and insurance gaps add up to far more than we have set aside, and the headlines hurt sales.',
      ['A class action is certified or a judge refuses to dismiss a major case', 'Our insurers dispute or refuse to cover the claims', 'The number of claims against us grows quickly', 'A settlement demand is far larger than the amount we have set aside']),
    mk(['TX-REG', 'TX-STR'],
      'Antitrust action forces us to change or break up the business',
      'Competition regulators win a case, or block a deal, that forces us to change how we sell, drop products or sell parts of the business. Growth plans stall and management time goes into the fight.',
      ['A competition regulator opens a formal case or sends a statement of objections', 'A planned acquisition is challenged or extended for a second review', 'Rivals and customers file complaints with regulators', 'Officials publicly call for the company to be broken up']),
    mk(['TX-STR', 'TX-REV'],
      'A new technology or rival makes our main product far less valuable',
      'A new technology, a low-cost entrant or a shift in what customers want makes our main product look dated. Customers switch faster than we can respond, prices fall and the sales we planned on do not arrive.',
      ['A rival launches a cheaper or clearly better product', 'Our market share falls for two quarters in a row', 'Customers start asking for the new alternative in tenders', 'We have to cut prices to hold on to major accounts']),
    mk(['TX-GOV', 'TX-FRQ', 'TX-REG'],
      'Fraud allegations from a short-seller or whistleblower hit our share price and credit',
      'A short-seller report or a whistleblower accuses us of misleading investors. The share price drops, regulators ask questions, lenders and customers ask for reassurance, and management has to spend months answering.',
      ['A short-seller publishes a detailed report about our accounts or sales', 'A whistleblower files a complaint with a regulator', 'The SEC or DOJ requests documents', 'The audit committee is asked to review the claims']),
    mk(['TX-GOV', 'TX-STR'],
      'Sudden loss of the CEO or other key leaders in the middle of a crisis',
      'The chief executive or another key leader leaves suddenly, through scandal, illness or a dispute with the board. There is no ready successor, decisions stall, and investors and partners lose confidence.',
      ['The CEO or CFO is named in an investigation or lawsuit', 'Several senior leaders leave within a short period', 'The board announces a search without naming an interim leader', 'Key customers or partners ask who is now in charge']),
    mk(['TX-OPS', 'TX-REV'],
      'A severe storm, flood, fire or other disaster hits our main sites or suppliers',
      'A natural disaster or extreme weather event shuts a major site, port or supplier region for weeks. We cannot make or ship products, costs rise and insurance covers only part of the loss.',
      ['Extreme-weather warnings for the areas where our main sites or suppliers are', 'Insurers raise prices or cut cover for those areas', 'A supplier in a high-risk area has no backup site', 'Inspections find overdue flood, fire or heat protection work']));
  GREY_SWAN_EVENTS['Semiconductors'].push(mk(['TX-TRD', 'TX-OPS'],
    'China retaliates by restricting materials and customers we rely on',
    'In response to US export controls, China restricts exports of critical materials such as gallium, germanium and rare earths, or opens probes into our business. Production costs jump, some customers are barred from buying our products, and there is no fast alternative source.',
    ['China announces export licences for critical minerals or materials', 'Chinese regulators open an antitrust or security probe into us or our customers', 'Prices of the materials rise sharply and lead times lengthen', 'Customers in China shift orders to local chip makers']));
  GREY_SWAN_EVENTS['Financial Services'].push(mk(['TX-LIQ', 'TX-CAP'],
    'Depositors or funders pull money out much faster than planned',
    'Worry about the bank, or about banks in general, spreads quickly. Depositors and short-term funders withdraw money in days, we have to sell assets at a loss, and the funding we count on dries up faster than our plans assume.',
    ['Deposits fall for several weeks in a row', 'Uninsured deposits make up a large share of the total', 'Our share price falls sharply and funding costs rise', 'A similar bank fails and the news spreads on social media']));
  GREY_SWAN_EVENTS['Energy & Resources'].push(mk(['TX-REG', 'TX-REV'],
    'New climate rules or a shift away from fossil fuels leave our assets worth far less',
    'Stricter emission rules, carbon prices or a faster switch away from fossil fuels make some of our reserves and plants uneconomic. We have to write them down and fund the clean-up, and lenders and investors pull back.',
    ['A new emissions or methane rule is proposed or finalised', 'Large buyers or lenders announce they will stop backing our type of asset', 'The price of carbon or of alternatives moves against us', 'Auditors ask how we have tested the value of our reserves and plants']));

  // How each tail event is scored beyond the risk register:
  //   kw    - words that, when found in filings / allegations / news / regulatory feeds, point to this event
  //   macro - 0..1 how strongly a weak economy feeds it (uses live FRED readings when the loop fetched them)
  //   sev   - share of a year's revenue at risk by day 90 before company-specific adjustments
  //   vuln  - which company-specific ratio test makes this company more exposed
  const GS_META = {
    'Taiwan conflict cuts off our chip manufacturers':                        { kw: /taiwan|tsmc|foundry|single.source|geopolit|shipment|supply chain/i, macro: 0.2, sev: 0.40, vuln: 'supply' },
    'Sweeping US–China export controls wipe out China sales':                 { kw: /export|bis\b|entity list|china|chinese|licen[cs]e|sanction|trade restrict|tariff/i, macro: 0.2, sev: 0.35, vuln: 'demand' },
    'Big customers pause AI chip spending and orders are cancelled':          { kw: /capex|data cent|hyperscal|ai demand|order cancel|inventory (digestion|glut|correction)|customer concentration/i, macro: 0.5, sev: 0.38, vuln: 'demand' },
    'Electric-vehicle demand collapses, leaving us with idle factories':      { kw: /\bev\b|electric vehicle|battery|charging|tax credit|lease residual/i, macro: 0.6, sev: 0.35, vuln: 'demand' },
    'Tariffs or a parts shortage stop our assembly lines':                    { kw: /tariff|shortage|supplier|strike|recall|plant (shut|clos)/i, macro: 0.4, sev: 0.33, vuln: 'supply' },
    'Major cloud outage or sudden AI ban hits our whole product':             { kw: /outage|downtime|cloud|\bai act\b|ai regulation|uptime|sla\b/i, macro: 0.2, sev: 0.30, vuln: null },
    'A privacy ruling or large fine limits how we can use customer data':     { kw: /privacy|gdpr|data protection|ftc|consent|data breach|personal data/i, macro: 0.1, sev: 0.26, vuln: null },
    'Credit losses spread across the whole portfolio at once':                { kw: /credit loss|delinquen|charge-?off|commercial real estate|regional bank|downgrade|deposit|non-?performing/i, macro: 0.9, sev: 0.30, vuln: 'funding' },
    'FDA rejection or trial halt destroys the value of our main drug':        { kw: /\bfda\b|clinical|trial|complete response|patent|recall|warning letter/i, macro: 0.1, sev: 0.40, vuln: null },
    'New drug-pricing rules cut the price of our best-selling products':      { kw: /drug pric|medicare|negotiat|rebate|price cap|inflation reduction/i, macro: 0.1, sev: 0.30, vuln: null },
    'Oil and gas prices collapse and stay low':                               { kw: /oil price|crude|opec|natural gas|commodity|demand destruction|reserves/i, macro: 0.8, sev: 0.38, vuln: 'funding' },
    'Shoppers cut spending sharply and shelves fill with unsold stock':       { kw: /consumer|retail sales|inventory|markdown|holiday|tariff|discount/i, macro: 0.9, sev: 0.30, vuln: 'demand' },
    'Factory orders collapse and a key plant has to close':                   { kw: /\bpmi\b|orders|backlog|capacity|plant|strike|recall/i, macro: 0.8, sev: 0.32, vuln: 'demand' },
    'A wildfire, storm or grid failure creates a very large liability':       { kw: /wildfire|storm|outage|grid|rate case|\bpuc\b|liabilit|hurricane/i, macro: 0.1, sev: 0.28, vuln: 'funding' },
    'Regulator action forces changes to how we operate':                      { kw: /investigat|subpoena|\bsec\b|\bdoj\b|enforcement|consent decree|cease|probe|class action|whistleblow|allegation|fine\b|penalt/i, macro: 0.1, sev: 0.25, vuln: null },
    'Ransomware attack takes core systems offline for weeks':                 { kw: /ransom|cyber|breach|malware|item 1\.05|incident|hack|vulnerabilit/i, macro: 0.1, sev: 0.25, vuln: null },
    'Funding-market freeze leaves us unable to refinance':                    { kw: /refinanc|credit (line|facility)|covenant|downgrade|liquidity|debt matur|going concern|credit spread/i, macro: 0.6, sev: 0.22, vuln: 'funding' },
    'Restatement and auditor resignation destroy trust in our reports':       { kw: /restat|material weakness|auditor|non-?reliance|item 4\.0[12]|\bnt 10|late filing|sec comment|internal control|accounting/i, macro: 0.1, sev: 0.25, vuln: 'reporting' },
    'A recession cuts customer spending across the whole economy':            { kw: /recession|slowdown|contraction|layoff|unemployment|consumer (spending|confidence)|\bgdp\b|\bpmi\b/i, macro: 1.0, sev: 0.30, vuln: 'demand' },
    'Interest rates stay high and borrowing becomes much more expensive':     { kw: /interest rate|rate hike|higher for longer|yield|inflation|borrowing cost|\bfed\b/i, macro: 0.8, sev: 0.24, vuln: 'funding' },
    'New sanctions or trade restrictions cut off a key market or supplier':   { kw: /sanction|tariff|embargo|export (control|ban|restrict)|entity list|trade war|retaliat|china|russia|licen[cs]e/i, macro: 0.2, sev: 0.30, vuln: 'demand' },
    'A key customer or supplier fails or walks away':                         { kw: /customer concentration|major customer|largest customer|sole.source|single.source|bankrupt|insolven|supplier (fail|default)|going concern/i, macro: 0.3, sev: 0.28, vuln: 'demand' },
    'A large lawsuit or product-liability ruling creates a huge liability':   { kw: /class action|litigation|lawsuit|verdict|product liability|mass tort|settlement|damages|plaintiff/i, macro: 0.1, sev: 0.24, vuln: 'funding' },
    'Antitrust action forces us to change or break up the business':          { kw: /antitrust|monopol|\bftc\b|\bdoj\b|competition (authority|commission|law)|merger (block|challenge)|divest/i, macro: 0.1, sev: 0.25, vuln: null },
    'A new technology or rival makes our main product far less valuable':     { kw: /disrupt|obsolet|substitut|generative ai|new entrant|market share|price war|commoditi/i, macro: 0.2, sev: 0.30, vuln: 'demand' },
    'Fraud allegations from a short-seller or whistleblower hit our share price and credit': { kw: /short.?seller|whistleblow|fraud|allegation|hindenburg|muddy waters|qui tam|misleading investors/i, macro: 0.1, sev: 0.24, vuln: 'reporting' },
    'Sudden loss of the CEO or other key leaders in the middle of a crisis':  { kw: /ceo (resign|depart|step|exit)|chief executive|succession|key person|executive departure|cfo (resign|depart)|leadership change/i, macro: 0.1, sev: 0.22, vuln: null },
    'A severe storm, flood, fire or other disaster hits our main sites or suppliers': { kw: /hurricane|flood|earthquake|wildfire|drought|typhoon|heat wave|climate|natural disaster|extreme weather/i, macro: 0.1, sev: 0.26, vuln: 'supply' },
    'China retaliates by restricting materials and customers we rely on':     { kw: /rare earth|gallium|germanium|critical (mineral|material)|retaliat|china.{0,30}(probe|ban|restrict)|unreliable entity|export licen/i, macro: 0.2, sev: 0.33, vuln: 'supply' },
    'Depositors or funders pull money out much faster than planned':          { kw: /deposit (outflow|flight|run)|bank run|uninsured|funding (stress|pressure)|liquidity coverage|\bfdic\b|outflow/i, macro: 0.6, sev: 0.30, vuln: 'funding' },
    'New climate rules or a shift away from fossil fuels leave our assets worth far less': { kw: /carbon|emission|methane|stranded|energy transition|climate (rule|regulation)|\besg\b|impairment/i, macro: 0.2, sev: 0.30, vuln: 'funding' },
  };
  const GS_DEFAULT_META = { kw: null, macro: 0.3, sev: 0.30, vuln: null };

  // Company-specific exposure from the ratios the loop already computed. Returns points (0..2.5) and why.
  function gsVulnerability(kind, ratios) {
    const why = []; let pts = 0;
    const r = ratios || {};
    const has = v => Number.isFinite(v);
    if (kind === 'funding') {
      if (has(r.cashRatio) && r.cashRatio < 0.05) { pts += 1.0; why.push('cash and securities are under 5% of assets'); }
      if (has(r.fcfMargin) && r.fcfMargin < 0)    { pts += 1.0; why.push('the company is spending more cash than it generates'); }
      if (has(r.zscore) && r.zscore <= 1.1)       { pts += 1.0; why.push('the Altman distress score is in the distress zone'); }
      else if (has(r.zscore) && r.zscore <= 2.6)  { pts += 0.5; why.push('the Altman distress score is in the grey zone'); }
    } else if (kind === 'reporting') {
      if (has(r.mscore) && r.mscore > -1.78)      { pts += 2.0; why.push('the earnings-manipulation test is in its elevated band'); }
      else if (has(r.mscore) && r.mscore > -2.22) { pts += 1.0; why.push('the earnings-manipulation test is in its grey zone'); }
    } else if (kind === 'demand') {
      if (has(r.revGrowth) && r.revGrowth < 0)    { pts += 1.5; why.push('sales are already shrinking'); }
      else if (has(r.revGrowth) && r.revGrowth > 0.4) { pts += 1.0; why.push('sales have grown very fast, so there is more to lose if demand reverses'); }
      if (has(r.grossMargin) && r.grossMargin < 0.25) { pts += 0.5; why.push('gross margins are thin'); }
    } else if (kind === 'supply') {
      if (has(r.grossMargin) && r.grossMargin < 0.30) { pts += 0.5; why.push('thin margins leave little room to absorb supply costs'); }
      if (has(r.revGrowth) && r.revGrowth > 0.3)      { pts += 1.0; why.push('fast growth leans heavily on uninterrupted supply'); }
    }
    return { pts: Math.min(2.5, pts), why };
  }

  // ── Build Grey Swan ─────────────────────────────────────────

  // ── Grey Swan financial channels ─────────────────────────────
  // Revenue is the wrong loss channel for many events (a lawsuit is a cash charge, a deposit run is a
  // funding problem, a climate rule is a write-down). Each event names its PRIMARY channel; the loss is
  // then carried through operating profit, free cash flow, cash cover and equity. The severity shares and
  // channel parameters below are judgement, shown as a mild / central / severe range, never as a point.
  const GS_CHANNELS = {
    demand:    { label: 'Lost sales',              headline: 'Sales at risk',            noun: 'of sales',               rec: [4, 8],  second: 'Share price and credit spreads usually react before the sales numbers do.' },
    price:     { label: 'Price or margin squeeze', headline: 'Operating profit at risk', noun: 'of operating profit',    rec: [8, 16], second: 'A price cut is permanent until products or costs change, so recovery is slow.' },
    supply:    { label: 'Supply disruption',       headline: 'Sales and cost at risk',   noun: 'of sales and extra cost', rec: [3, 6],  second: 'Customers who switch supplier during the gap often do not return.' },
    liquidity: { label: 'Funding and liquidity',   headline: 'Funding shortfall',        noun: 'of funding',             rec: [2, 6],  second: 'Credit rating, deposit or lender confidence and the cost of new debt all move against the company.' },
    charge:    { label: 'One-time cash charge',    headline: 'Cash charge',              noun: 'of cash charge',         rec: [4, 8],  second: 'Share price, credit rating and customer confidence usually take a further hit. This is not quantified here.' },
    writedown: { label: 'Asset write-down',        headline: 'Write-down',               noun: 'of write-down',          rec: null,    second: 'A write-down is permanent. It lowers equity and can trip covenants without any cash moving.' },
  };
  // Event-name prefix -> [channel, params]. wd = share of liabilities (liquidity) or of assets (writedown);
  // cost = extra yearly cost as a share of liabilities; rev = share of the severity applied to sales.
  const GS_CHANNEL_OF = [
    ['Taiwan conflict', 'supply'], ['Sweeping US', 'demand'], ['Big customers pause', 'demand'], ['Electric-vehicle', 'demand'],
    ['Tariffs or a parts', 'supply'], ['Major cloud outage', 'demand'], ['A privacy ruling', 'charge'],
    ['Credit losses spread', 'writedown', { wd: 0.03 }], ['FDA rejection', 'writedown', { wd: 0.06, rev: 0.5 }],
    ['New drug-pricing', 'price'], ['Oil and gas prices', 'price'], ['Shoppers cut', 'demand'], ['Factory orders', 'demand'],
    ['A wildfire', 'charge'], ['Regulator action forces', 'charge'], ['Ransomware', 'charge'],
    ['Funding-market freeze', 'liquidity', { wd: 0.12, cost: 0.01 }], ['Restatement and auditor', 'charge'], ['A recession', 'demand'],
    ['Interest rates stay', 'liquidity', { wd: 0, cost: 0.02 }], ['New sanctions', 'demand'], ['A key customer', 'demand'],
    ['A large lawsuit', 'charge'], ['Antitrust action', 'charge'], ['A new technology', 'demand'], ['Fraud allegations', 'charge'],
    ['Sudden loss of the CEO', 'charge'], ['A severe storm', 'supply'], ['China retaliates', 'supply'],
    ['Depositors or funders', 'liquidity', { wd: 0.30, cost: 0.01 }], ['New climate rules', 'writedown', { wd: 0.08 }],
  ];
  const gsChannelOf = name => {
    const hit = GS_CHANNEL_OF.find(c => (name || '').startsWith(c[0]));
    return hit ? [hit[1], hit[2] || {}] : ['demand', {}];
  };
  // Numbers the company itself filed (read from register evidence): customer concentration, litigation
  // exposure, covenant waivers. Used in place of the judgement shares when they exist.
  const gsFiled = risks => {
    const labels = (risks || []).flatMap(r => (r.evidence || []).map(e => e.label || ''));
    const grab = re => { for (const l of labels) { const m = re.exec(l); if (m) return m; } return null; };
    const cust = grab(/Largest customer is ([\d.]+)% of revenue/);
    const lit = grab(/Stated litigation (.*?) \$([\d,]+(?:\.\d+)?)M/);
    const cov = grab(/covenant (?:breach|waiver)|waiver \/ amendment/i);
    return {
      customerPct: cust ? parseFloat(cust[1]) : null,
      litigationM: lit ? parseFloat(lit[2].replace(/,/g, '')) * (/half weight/.test(lit[1]) ? 0.5 : 1) : null,
      litigationKind: lit ? lit[1].replace(/\s*\(half weight\)/, '') : null,
      covenant: !!cov,
    };
  };
  function buildGsFinancials(name, sevFrac, ratios, risks) {
    const [ch, prm] = gsChannelOf(name);
    const cfg = GS_CHANNELS[ch];
    const M = v => Number.isFinite(v) ? v / 1e6 : null;
    const R = M(ratios.rev); if (R == null || R <= 0) return null;
    const cash = M(ratios.cash), fcf = M(ratios.fcf), eq = M(ratios.stockholdersEquity),
          assets = M(ratios.assets), liab = M(ratios.liabilities), ebit0 = M(ratios.operatingIncome);
    const gm = Number.isFinite(ratios.grossMargin) ? Math.min(0.95, Math.max(0.05, ratios.grossMargin)) : null;
    const filed = gsFiled(risks);
    const gaps = [];
    if (gm == null) gaps.push('Gross margin is not on file, so the profit and cash effects of lost sales are not shown.');
    if (cash == null) gaps.push('Cash is not on file, so cash cover is not shown.');
    gaps.push('Segment or country revenue, insurance cover, undrawn credit lines and interest cover are not in the data, so the loss is not split by market and is shown before insurance.');
    const basis = [];
    const legal = (ch === 'charge' && filed.litigationM != null && /lawsuit|Regulator action|Fraud/.test(name)) ? filed.litigationM : null;
    if (legal != null) basis.push(`Cash charge uses the litigation exposure the 10-K states (${filed.litigationKind}, $${Math.round(legal)}M)`);
    else if (ch === 'charge') basis.push(`Cash charge is a judgement: ${Math.round(sevFrac * 20)}% of a year's sales`);
    if (/^A key customer/.test(name) && filed.customerPct != null) basis.push(`Sales loss is the largest customer's share the company filed (${filed.customerPct}%)`);
    if (ch === 'price') basis.push('A price cut has no cost offset, so the whole sales loss falls to operating profit: a judgement');
    if (ch === 'supply') basis.push('60% of the severity is lost volume and 40% is extra cost, with the extra cost taken at half the severity share: a judgement');
    if (ch === 'liquidity') basis.push(`${Math.round((prm.wd || 0) * 100)}% of liabilities must be replaced or withdrawn and funding costs rise ${(prm.cost || 0) * 100}% of liabilities a year: a judgement`);
    if (ch === 'writedown') basis.push(`${Math.round((prm.wd || 0) * 100)}% of assets written down: a judgement`);
    if (ch === 'demand') basis.push(gm != null ? `Lost sales flow through to profit at the gross margin (${Math.round(gm * 100)}%)` : 'Profit effect needs a gross margin');
    const at = k => {
      let revLoss = 0, opLoss = 0, cashCharge = 0, nonCash = 0, extraCost = 0, funding = 0, ok = true;
      const sv = sevFrac * k;
      if (ch === 'demand') { revLoss = R * sv; if (gm == null) ok = false; else opLoss = revLoss * gm; }
      else if (ch === 'price') { revLoss = R * sv; opLoss = revLoss; }
      else if (ch === 'supply') { revLoss = R * sv * 0.6; extraCost = R * sv * 0.2; if (gm == null) ok = false; else opLoss = revLoss * gm; }
      else if (ch === 'liquidity') { if (liab == null) ok = false; else { funding = liab * (prm.wd || 0) * k; extraCost = liab * (prm.cost || 0) * k; } }
      else if (ch === 'charge') { cashCharge = (legal != null ? legal : R * sevFrac * 0.20) * k; revLoss = R * sevFrac * 0.20 * k; if (gm == null) ok = false; else opLoss = revLoss * gm; }
      else if (ch === 'writedown') { if (assets == null) ok = false; else nonCash = assets * (prm.wd || 0) * k; revLoss = R * sevFrac * (prm.rev || 0) * k; if (revLoss > 0) { if (gm == null) ok = false; else opLoss = revLoss * gm; } }
      const ebitHit = opLoss + cashCharge + nonCash + extraCost;
      const fcfHit = opLoss + cashCharge + extraCost;
      const fcfAfter = fcf != null ? fcf - fcfHit : null;
      const cashAfter = (cash != null && fcfAfter != null) ? cash + fcfAfter - funding : null;
      return { ok, revLoss, ebitHit, fcfHit, cashCharge, nonCash, extraCost, funding, fcfAfter, cashAfter,
               cover: (cash != null && fcfAfter != null && fcfAfter < 0 && cash / (-fcfAfter / 12) <= 60) ? cash / (-fcfAfter / 12) : null,
               fcfMarginAfter: fcfAfter != null && (R - revLoss) > 0 ? fcfAfter / (R - revLoss) : null,
               ebitAfter: ebit0 != null ? ebit0 - ebitHit : null,
               equityAfter: eq != null ? eq - ebitHit : null };
    };
    const lo = at(0.6), mid = at(1), hi = at(1.5);
    const row = (key, label, f, o = {}) => {
      const v = [lo, mid, hi].map(x => (x.ok || o.always) ? f(x) : null);
      return v.every(x => x == null || !Number.isFinite(x) || (o.skipZero && Math.abs(x) < 0.5)) ? null
        : { key, label, unit: o.unit || '$M', mild: v[0], central: v[1], severe: v[2], note: o.note || null };
    };
    const metrics = [
      row('revenue', 'Sales lost over 12 months', x => x.revLoss, { skipZero: true }),
      row('ebit', 'Operating profit hit', x => x.ebitHit, { skipZero: true }),
      row('charge', 'One-time cash charge', x => x.cashCharge, { skipZero: true }),
      row('writedown', 'Non-cash write-down', x => x.nonCash, { skipZero: true }),
      row('funding', 'Funding that must be replaced', x => x.funding, { skipZero: true }),
      row('fcf', 'Free cash flow after the event (12 months)', x => x.fcfAfter),
      row('cash', 'Cash after 12 months, with no new funding', x => x.cashAfter),
      row('cover', 'Months of cash cover while burning cash', x => x.cover, { unit: 'months' }),
      row('equity', 'Book equity after the loss (before tax)', x => x.equityAfter),
    ].filter(Boolean);
    const flags = [];
    if (mid.fcfMarginAfter != null && mid.fcfMarginAfter < -0.12) flags.push({ level: 'R', text: 'Free cash flow margin falls below -12%, the going-concern trigger used in the Reverse Stress Test' });
    else if (hi.fcfMarginAfter != null && hi.fcfMarginAfter < -0.12) flags.push({ level: 'A', text: 'In the severe case, free cash flow margin falls below -12%, the trigger used in the Reverse Stress Test' });
    if (mid.cashAfter != null && mid.cashAfter < 0) flags.push({ level: 'R', text: 'Cash runs out within 12 months unless new funding is found' });
    else if (hi.cashAfter != null && hi.cashAfter < 0) flags.push({ level: 'A', text: 'In the severe case, cash runs out within 12 months unless new funding is found' });
    if (mid.equityAfter != null && mid.equityAfter < 0) flags.push({ level: 'R', text: 'Book equity turns negative' });
    else if (hi.equityAfter != null && hi.equityAfter < 0) flags.push({ level: 'A', text: 'In the severe case, book equity turns negative' });
    if (filed.covenant && (flags.length || ch === 'liquidity' || ch === 'writedown')) flags.push({ level: 'A', text: 'The latest 10-K already reports a covenant waiver or breach, so there is little headroom' });
    const head = { demand: mid.revLoss, price: mid.ebitHit, supply: mid.revLoss + mid.extraCost, liquidity: mid.funding > 0 ? mid.funding : mid.extraCost,
                   charge: mid.cashCharge, writedown: mid.nonCash }[ch];
    const headlineM = Math.round(head || 0);
    const label = ch === 'liquidity' && !(mid.funding > 0) ? 'Extra yearly funding cost' : cfg.headline;
    return {
      channel: ch, channel_label: cfg.label, headline_label: label, noun: ch === 'liquidity' && !(mid.funding > 0) ? 'of extra yearly funding cost' : cfg.noun,
      headline_m: headlineM,
      revenue_loss_m: Math.round(mid.revLoss), revenue_loss_pct: Math.round(mid.revLoss / R * 100),
      metrics, flags, basis, data_gaps: gaps, secondary_effects: cfg.second,
      recovery_quarters: cfg.rec, recovery_note: cfg.rec ? `Judgement: ${cfg.rec[0]} to ${cfg.rec[1]} quarters to get back to the earlier level` : 'Judgement: permanent. The lost value does not come back by itself',
      range_note: 'Mild is 60% and severe is 150% of the central loss. The shares behind it are judgement, so read the range, not the point.',
      filed_inputs: { customer_pct: filed.customerPct, litigation_m: legal, covenant_flag: filed.covenant },
    };
  }

  // ── Grey Swan speed profiles ─────────────────────────────────
  // How fast the loss arrives differs a lot by event: a ransomware outage or a restatement notice does most of
  // its damage in days, a recession or a rate regime builds over months. Each event carries
  //   p30 / p60 - share of its 90-day loss already in at day 30 / day 60 (used only while still rising)
  //   plat      - the day the loss stops growing (90 = still rising when the 90 days end)
  //   src       - 'judgement' for every event. grey_swan_speed_backtest.py tested these timings against about 1,500
  //               dated 8-K events (restatement, auditor change, impairment, debt acceleration, cyber, bankruptcy) and
  //               could not confirm or reject any of them: after removing ordinary price noise no event type showed a
  //               statistically reliable 90-day loss. See MODEL_CARD.md. Only restatements and debt acceleration show
  //               even a hint of timing (see the card), so no profile has been changed to a measured one.
  const GS_SPEED = [
    ['Taiwan conflict',        0.25, 0.75, 90, 'judgement'],
    ['Sweeping US',            0.50, 0.90, 75, 'judgement'],
    ['Big customers pause',    0.30, 0.70, 90, 'judgement'],
    ['Electric-vehicle',       0.15, 0.45, 90, 'judgement'],
    ['Tariffs or a parts',     0.35, 0.80, 75, 'judgement'],
    ['Major cloud outage',     0.80, 1.00, 45, 'judgement'],
    ['A privacy ruling',       0.60, 0.95, 50, 'judgement'],
    ['Credit losses spread',   0.40, 0.85, 75, 'judgement'],
    ['FDA rejection',          0.95, 1.00, 10, 'judgement'],
    ['New drug-pricing',       0.20, 0.55, 90, 'judgement'],
    ['Oil and gas prices',     0.30, 0.65, 90, 'judgement'],
    ['Shoppers cut',           0.25, 0.60, 90, 'judgement'],
    ['Factory orders',         0.25, 0.60, 90, 'judgement'],
    ['A wildfire',             0.85, 1.00, 30, 'judgement'],
    ['Regulator action forces',0.55, 0.90, 70, 'judgement'],
    ['Ransomware',             0.80, 1.00, 35, 'judgement'],
    ['Funding-market freeze',  0.70, 1.00, 45, 'judgement'],
    ['Restatement and auditor',0.90, 1.00, 25, 'judgement'],
    ['A recession',            0.15, 0.40, 90, 'judgement'],
    ['Interest rates stay',    0.15, 0.40, 90, 'judgement'],
    ['New sanctions',          0.50, 0.85, 75, 'judgement'],
    ['A key customer',         0.50, 0.90, 60, 'judgement'],
    ['A large lawsuit',        0.60, 0.95, 60, 'judgement'],
    ['Antitrust action',       0.30, 0.70, 90, 'judgement'],
    ['A new technology',       0.15, 0.40, 90, 'judgement'],
    ['Fraud allegations',      0.85, 1.00, 30, 'judgement'],
    ['Sudden loss of the CEO', 0.90, 1.00, 15, 'judgement'],
    ['A severe storm',         0.60, 0.95, 50, 'judgement'],
    ['China retaliates',       0.40, 0.80, 80, 'judgement'],
    ['Depositors or funders',  0.85, 1.00, 20, 'judgement'],
    ['New climate rules',      0.10, 0.35, 90, 'judgement'],
  ];
  const GS_SPEED_DEFAULT = { p30: 0.29, p60: 0.63, plat: 90, src: 'judgement' };
  const gsSpeedOf = name => {
    const h = GS_SPEED.find(r => (name || '').startsWith(r[0]));
    return h ? { p30: h[1], p60: h[2], plat: h[3], src: h[4] } : GS_SPEED_DEFAULT;
  };
  // Share of the 90-day loss in by day d: straight lines through the knots, flat once the plateau day is reached.
  function gsFrac(sp, d) {
    const knots = [[0, 0]];
    if (30 < sp.plat) knots.push([30, sp.p30]);
    if (60 < sp.plat) knots.push([60, sp.p60]);
    knots.push([Math.min(90, sp.plat), 1]);
    if (d >= knots[knots.length - 1][0]) return 1;
    for (let i = 1; i < knots.length; i++) {
      if (d <= knots[i][0]) {
        const [x0, y0] = knots[i - 1], [x1, y1] = knots[i];
        return y0 + (y1 - y0) * (d - x0) / (x1 - x0);
      }
    }
    return 1;
  }

  function buildGreySwan(risks, ratios, ticker, industry, ctx, opts) {
    opts = opts || {};
    // The tail event is chosen, and sized, from everything the loop knows about THIS company:
    //   1. register evidence (adverse evidence points in the categories the event would hit)
    //   2. filings / allegations / enforcement text anywhere in the register matching the event's keywords
    //   3. live news, regulatory-feed and economic-indicator signals from this run
    //   4. company ratios (cash, cash burn, distress score, earnings-quality test, sales trend)
    //   5. sector (events written for this industry get a small preference)
    // Deterministic: same inputs, same result. Ties break on the best single category score, then list order.
    const signals = (ctx && Array.isArray(ctx.signals) ? ctx.signals : []).filter(sg => sg && sg.relevance !== 'ambient');
    const byVel = [...risks].sort((a, b) => (b.velocity - a.velocity) || (b.score - a.score));
    const fallbackAnchor = byVel.find(r => r.velocity >= 3) || byVel.find(r => r.velocity >= 2) ||
                   byVel[0] || { id:'R-01', name:'Primary Risk', score:5.0, rag:'A', velocity:0 };

    const pts = r => (r.evidence || []).reduce((t, e) => t + Math.max(0, e.points || 0), 0);
    const byId = Object.fromEntries(risks.map(r => [r.id, r]));
    const sectorEvents = GREY_SWAN_EVENTS[industry] || GREY_SWAN_EVENTS['Generic'];
    const pool = [...sectorEvents, ...GREY_SWAN_UNIVERSAL.filter(u => !sectorEvents.includes(u))];

    // Live economic backdrop: share of the fetched FRED indicators pointing to a slowdown (null if none fetched)
    const fredSigs = signals.filter(sg => sg.src === 'FRED Macro');
    const macroShare = fredSigs.length ? fredSigs.filter(sg => sg.delta === 'contractionary').length / fredSigs.length : null;
    const relW = { company: 1.0, industry: 0.7, macro: 0.5 };
    const allEvidence = risks.flatMap(r => (r.evidence || []).filter(e => e.points > 0).map(e => ({ r, e })));

    const ranked = pool.map((ev, order) => {
      const meta = GS_META[ev.name] || GS_DEFAULT_META;
      const linked = (ev.tx || []).map(t => byId[t]).filter(Boolean);
      const regPts = linked.reduce((t, r) => t + pts(r), 0);
      const factors = [];

      // 2. keyword hits in evidence (filings, allegations, enforcement) of any assessed risk
      let kwPts = 0; const kwHits = [];
      if (meta.kw) allEvidence.forEach(({ r, e }) => {
        if (meta.kw.test(`${e.label || ''} ${e.source || ''}`) && !linked.includes(r)) {
          kwPts += Math.min(e.points, 2) * 0.5; kwHits.push(e);
        }
      });
      kwPts = Math.min(kwPts, 2.5);
      kwHits.slice(0, 2).forEach(e => factors.push({ kind: 'Filings & allegations', text: `${e.label}${e.source ? ` [${e.source}]` : ''}`, points: +(Math.min(e.points, 2) * 0.5).toFixed(2) }));

      // 3. live signals (news, regulatory feeds)
      let sigPts = 0; const sigHits = [];
      if (meta.kw) signals.forEach(sg => {
        if (sg.src === 'FRED Macro') return;
        const text = `${sg.title || ''} ${sg.label || ''} ${sg.snippet || ''}`;
        if (!meta.kw.test(text)) return;
        const w = (relW[sg.relevance] ?? 0.4) * (1 + Math.min(Math.max(sg.velocity || 0, 0), 3) * 0.25) * 0.6;
        sigPts += w; sigHits.push({ sg, w });
      });
      sigPts = Math.min(sigPts, 3);
      sigHits.sort((a, b) => b.w - a.w).slice(0, 3).forEach(({ sg, w }) =>
        factors.push({ kind: 'Regulatory & news', text: `${sg.title || sg.label}${sg.feedName || sg.src ? ` [${sg.feedName || sg.src}]` : ''}`, points: +w.toFixed(2) }));

      // 3b. economic backdrop (live only)
      let macroPts = 0;
      if (macroShare != null && macroShare > 0 && meta.macro >= 0.3) {
        macroPts = +(meta.macro * macroShare * 2.5).toFixed(2);
        factors.push({ kind: 'Economy', text: `${fredSigs.filter(sg => sg.delta === 'contractionary').length} of ${fredSigs.length} economic indicators fetched for this run point to a slowdown, and this event feeds on a weak economy`, points: macroPts });
      }

      // 4. company exposure
      const vul = gsVulnerability(meta.vuln, ratios);
      if (vul.pts > 0) factors.push({ kind: 'Company', text: `Exposed because ${vul.why.join('; ')}`, points: +vul.pts.toFixed(2) });

      const evidenceBase = regPts + kwPts + sigPts + macroPts;
      // 5. sector preference: only breaks ties between events that already have some support
      const sectorPts = sectorEvents.includes(ev) && (evidenceBase + vul.pts) > 0 ? 0.5 : 0;
      if (sectorPts) factors.push({ kind: 'Sector', text: `A typical worst-case event for ${industry === 'Generic' ? 'a company like this' : industry + ' companies'}`, points: sectorPts });

      return { ev, meta, order, linked, regPts, kwPts, sigPts, macroPts, vul, factors,
               total: regPts + kwPts + sigPts + macroPts + vul.pts + sectorPts,
               top: linked.reduce((m, r) => Math.max(m, r.score), 0) };
    }).sort((a, b) => (b.total - a.total) || (b.top - a.top) || (a.order - b.order));

    const defaultEv = sectorEvents[0];
    const forced = opts.eventName ? ranked.find(x => x.ev.name === opts.eventName) : null;
    const pick = forced ? forced : ranked[0].total > 0 ? ranked[0]
      : { ...ranked.find(x => x.ev === defaultEv), linked: [], total: 0, regPts: 0, kwPts: 0, sigPts: 0, macroPts: 0, vul: { pts: 0, why: [] }, factors: [] };
    const event = pick.ev;
    const meta = pick.meta || GS_DEFAULT_META;
    const evidenceDriven = pick.total > 0;
    const runnerUp = ranked.find(x => x.ev !== event && x.total > 0);

    // Anchor = highest-scoring assessed risk the event hits; partner = next one, else any red / fast one.
    const hit = [...pick.linked].sort((a, b) => (b.score - a.score) || (b.velocity - a.velocity));
    const anchor = hit[0] || fallbackAnchor;
    const partner = hit[1] ||
                    risks.find(r => r.id !== anchor.id && r.rag === 'R') ||
                    risks.find(r => r.id !== anchor.id && r.velocity >= 2) ||
                    risks.find(r => r.id !== anchor.id) || anchor;
    const drivers = hit.flatMap(r => (r.evidence || []).filter(e => e.points > 0)
                         .map(e => ({ risk: r.name, label: e.label, source: e.source, points: e.points })))
                       .sort((a, b) => b.points - a.points).slice(0, 4);
    drivers.slice(0, 3).forEach(d => pick.factors.unshift({ kind: 'Risk register', text: `${d.risk.split('—')[0].trim()}: ${d.label}${d.source ? ` [${d.source}]` : ''}`, points: d.points }));

    // Severity: starts from the event's own typical size, then scales with how exposed THIS company is
    // and how weak the economy is. Always above the Bear case (18% of a year's revenue).
    const pressure = Math.min(1, pick.total / 12);                       // 0..1: how strongly the evidence points here
    const sevWhy = [`Typical size for this kind of event: about ${Math.round(meta.sev * 100)}% of a year's revenue`];
    let sevFrac = meta.sev;
    if (pick.vul.pts > 0) { sevFrac += (pick.vul.pts / 2.5) * 0.10; sevWhy.push(`Larger because ${pick.vul.why.join('; ')}`); }
    if (macroShare != null && meta.macro >= 0.5 && macroShare >= 0.5) { sevFrac += 0.05; sevWhy.push('Larger because most economic indicators point to a slowdown'); }
    sevFrac = Math.min(0.55, Math.max(0.22, sevFrac));
    if (/^A key customer/.test(event.name)) {
      const filedC = gsFiled(risks).customerPct;
      if (filedC != null) { sevFrac = Math.min(0.55, Math.max(0.03, filedC / 100)); sevWhy.push(`Set to the largest customer's share of revenue in the company's own filing (${filedC}%)`); }
    }
    const spd = gsSpeedOf(event.name);
    const f30 = gsFrac(spd, 30), f60 = gsFrac(spd, 60);
    const p90 = Math.round(sevFrac * 100), p30 = Math.round(sevFrac * 100 * f30), p60 = Math.round(sevFrac * 100 * f60);

    // Dollar estimate only with a real revenue figure (never a placeholder company size)
    const annRevM = Number.isFinite(ratios.rev) && ratios.rev > 0 ? ratios.rev / 1e6 : null;
    const haveRev = annRevM != null;
    const fmtM    = v => v >= 1000 ? `$${(v / 1000).toFixed(1)}B` : `$${Math.round(v)}M`;
    let imp30   = haveRev ? Math.round(annRevM * sevFrac * f30) : 0;
    let imp60   = haveRev ? Math.round(annRevM * sevFrac * f60) : 0;
    let imp90   = haveRev ? Math.round(annRevM * sevFrac) : 0;
    const bearImp = haveRev ? Math.round(annRevM * 0.18) : 0;
    const fin = buildGsFinancials(event.name, sevFrac, ratios, risks);
    const finOther = fin && fin.channel !== 'demand';   // demand keeps the original revenue wording
    if (finOther) { imp30 = Math.round(fin.headline_m * f30); imp60 = Math.round(fin.headline_m * f60); imp90 = fin.headline_m; }
    const loss = (amt, pct) => finOther ? `about ${fmtM(amt)} ${fin.noun}` : (haveRev ? `about ${fmtM(amt)} of revenue (roughly ${pct}% of a year)` : `roughly ${pct}% of a year's revenue`);
    const overBear = p90 - 18;

    // Score arc: starts GREEN (not in the register = unrecognised) and always ends RED; how far into red
    // and how likely depend on how strongly the evidence points to this event.
    const ragAt  = s => s >= 15 ? 'R' : s >= 9 ? 'A' : 'G';
    const gsStart = 4.5;
    const gsEnd   = +(15.5 + pressure * 4.5).toFixed(1);
    const scoreAt = d => gsStart + (gsEnd - gsStart) * gsFrac(spd, d);
    const gs30    = +scoreAt(30).toFixed(1);
    const gs60    = +scoreAt(60).toFixed(1);
    // Speed: the steepest 30-day climb in the score, the day the loss stops growing, and the day the score turns red.
    let rise30 = 0; for (let d = 0; d <= 60; d++) rise30 = Math.max(rise30, scoreAt(d + 30) - scoreAt(d));
    let daysToRed = null; for (let d = 0; d <= 90; d++) if (scoreAt(d) >= 15) { daysToRed = d; break; }
    const plateauDay = spd.plat >= 90 ? null : spd.plat;
    const speed = { rise_30d: +rise30.toFixed(1), band: rise30 >= 8 ? 'fast' : rise30 >= 5 ? 'steady' : 'slow',
                    plateau_day: plateauDay, days_to_red: daysToRed, still_rising: plateauDay == null, source: spd.src };
    const curve = []; for (let d = 0; d <= 90; d += 5) curve.push({ d, score: +scoreAt(d).toFixed(1), loss_m: Math.round(imp90 * gsFrac(spd, d)) });
    // Headline: chance the event happens in the next 12 months (a tail event, so low, and higher the
    // more the evidence, news and company numbers point at it). Stage chances: given it starts, how
    // likely it is to escalate this far.
    const probPct = Math.round(2 + 10 * pressure);
    const likeEnd = +(0.30 + 0.25 * pressure).toFixed(2);
    const lik = [1, +(1 - (1 - likeEnd) * 0.35).toFixed(2), +(1 - (1 - likeEnd) * 0.70).toFixed(2), likeEnd];
    const probability = `${probPct}% in the next 12 months`;

    const anchorVelStr = anchor.velocity > 0 ? `+${anchor.velocity}` : `${anchor.velocity}`;
    const short = x => x?.split('—')[0].trim();

    const factorKinds = ['Risk register', 'Filings & allegations', 'Regulatory & news', 'Economy', 'Company', 'Sector'];
    const factors = factorKinds.map(k => ({ kind: k, items: pick.factors.filter(f => f.kind === k) })).filter(g => g.items.length);

    const out = {
      id: 'grey-swan-gs',
      name: event.name,
      risk_id: anchor.id, risk_name: anchor.name,
      starting_rag: 'G', starting_score: gsStart,
      ending_rag: 'R', ending_score: gsEnd,
      peak_impact_m: imp90,
      speed, curve,
      revenue_impact_pct: finOther ? (fin.revenue_loss_pct ? -fin.revenue_loss_pct : 0) : -p90,
      financial_impact: fin,
      precedent: gsPrecedentFor(event.name),
      probability,
      probability_pct: probPct,
      probability_basis: `Chance this event happens within 12 months: a base of 2%, rising to at most 12% as the evidence, news and company numbers point more strongly at it (current evidence strength ${Math.round(pressure * 100)} out of 100). It is a judgement-based estimate, not a statistical forecast. The chance shown at each stage is how likely it is to get that far once it starts.`,
      as_of: new Date().toISOString(),
      built_from: { assessed_risks: risks.length, anchor_score: anchor.score,
                    signals: signals.length, live_economy: macroShare != null },
      selection: {
        basis: evidenceDriven ? 'evidence' : 'default',
        event_score: +pick.total.toFixed(2),
        categories: (event.tx || []),
        drivers: evidenceDriven ? drivers : [],
        factors: evidenceDriven ? factors : [],
        severity: { pct: p90, why: sevWhy },
        runner_up: runnerUp ? { name: runnerUp.ev.name, score: +runnerUp.total.toFixed(2) } : null,
      },
      headline: `${short(event.name)} would push ${short(anchor.name)} (now ${anchor.score} out of 25, moving ${anchorVelStr}) into a company-wide crisis`,
      description: event.description,
      catalysts: event.catalysts,
      impacts_at_max: [
        finOther
          ? `By day 90 about ${fmtM(imp90)} ${fin.noun} is at risk (${fin.channel_label.toLowerCase()}), shown as a range in the financial impact table`
          : haveRev
          ? `By day 90 about ${fmtM(imp90)} of revenue is at risk (roughly ${p90}% of a year's revenue, about ${fmtM(imp90 - bearImp)} more than the Bear scenario)`
          : `By day 90 roughly ${p90}% of a year's revenue is at risk, about ${overBear} percentage points more than the Bear scenario (no revenue figure is on file, so no dollar amount is shown)`,
        `${short(anchor.name)} rises from ${anchor.score} to about ${Math.min(25, anchor.score + 7).toFixed(1)} out of 25 under outside pressure`,
        `${short(partner.name)} gets hit as well as the problem spreads, so two risks go wrong together`,
        'Crisis management, talks with regulators and updates to investors all have to happen at the same time',
      ],
      early_warnings: [
        `${short(anchor.name)} starts rising faster than 2.5 points per period, the level at which this scenario is escalated automatically`,
        `News and regulator feeds mention "${short(event.name)}" more and more often`,
        `A related early-warning indicator reaches 80% of its internal-audit alert level within 21 days`,
        `The fix-it plan for this risk falls more than 30 days behind schedule`,
      ],
      mitigations: [
        finOther
          ? `Test how ${short(anchor.name)} holds up against ${fmtM(imp90)} ${fin.noun}, before the next review cycle`
          : `Test how ${short(anchor.name)} holds up if revenue falls ${p90}%, before the next review cycle`,
        `Commission a detailed, custom scenario for "${short(event.name)}"`,
        `Set an alert at a speed of 2.5 so that risks like this move to monthly review automatically`,
        `Bring in a specialist adviser straight away if any of the warning signs above appears`,
      ],
      timeline: [
        { t:'T+0',  label:'Not yet on the radar', score:gsStart, rag:ragAt(gsStart), likelihood:lik[0], impact_$m:0,
          impact:`${short(event.name)} — an outside event that is not yet in the risk register`,
          signals:[`Score ${gsStart} of 25`,'Not covered by any current scenario',`${short(anchor.name)} moving ${anchorVelStr}`],
          action:'Name an owner for this scenario and start watching for outside warning signs' },
        { t:'T+30', label: f30 >= 0.95 ? 'Peak reached' : 'First warning sign', score:gs30,    rag:ragAt(gs30),   likelihood:lik[1], impact_$m:imp30,
          impact:`The first warning sign is confirmed; ${loss(imp30, p30)} is at risk and an early-warning indicator is at 80% of its alert level`,
          signals:[`Score ${gs30} of 25`,'First warning sign seen','Early-warning alert raised'],
          action:'Hold an urgent review, tell the audit committee and speed up the fix-it plan' },
        { t:'T+60', label: f60 >= 0.99 && spd.plat <= 60 ? 'Plateau: loss no longer growing' : 'Spreading',  score:gs60,    rag:ragAt(gs60),   likelihood:lik[2], impact_$m:imp60,
          impact:`${short(partner.name)} is hit too; ${finOther ? loss(imp60, p60) : haveRev ? 'about ' + fmtM(imp60) + ` (roughly ${p60}% of a year)` : `roughly ${p60}% of a year's revenue`} is at risk and two risks are now going wrong together`,
          signals:[`Score ${gs60} of 25`,'Two risks active together','Revenue outlook under review'],
          action:'Bring in an outside specialist, brief the Board and start the crisis plan' },
        { t:'T+90', label: spd.plat < 90 ? 'Plateau: company-wide crisis in recovery' : 'Company-wide crisis', score:gsEnd,   rag:ragAt(gsEnd),  likelihood:lik[3], impact_$m:imp90,
          impact:`The risk has fully played out: ${finOther ? loss(imp90, p90) : haveRev ? 'about ' + fmtM(imp90) + ` of revenue (${p90}% of a year)` : `${p90}% of a year's revenue`} is at risk${finOther ? ` (${fin.channel_label.toLowerCase()}; see the financial impact table for profit, cash and equity)` : `, ${haveRev ? 'roughly ' + fmtM(imp90 - bearImp) + ' more' : `about ${overBear} percentage points more`} than the Bear scenario`}`,
          signals:[`Score ${gsEnd} of 25`,'Material finding','Crisis plan running'],
          action:'Put a formal recovery plan in place, update investors and work with regulators' },
      ],
    };
    // Watchlist: the next-best events for THIS company (evidence-backed first, then sector staples),
    // each with its own full 90-day cascade, so the reader can compare and switch between them.
    if (!opts.eventName) {
      const others = ranked.filter(x => x.ev !== event);
      let alts = others.filter(x => x.total > 0).slice(0, 4);
      if (alts.length < 2) alts = alts.concat(others.filter(x => !alts.includes(x) && sectorEvents.includes(x.ev)).slice(0, 2 - alts.length));
      out.alternatives = alts.map(x => buildGreySwan(risks, ratios, ticker, industry, ctx, { eventName: x.ev.name }));
    }
    return out;
  }

  // ── Build Reverse Stress Test ────────────────────────────────
  // Unlike Bear/Base/Bull/Grey Swan (which project forward from an event),
  // this starts from an unacceptable outcome and solves backward: how much
  // headroom exists today, and which register risks would need to jointly
  // crystallise to consume it.
  function buildReverseStressTest(risks, ratios, ticker, industry) {
    const BREACH_FCF_MARGIN   = -0.12;  // FCF margin treated as a going-concern/covenant-style trigger
    const REV_SENSITIVITY     = 0.004;  // ~0.4pt FCF-margin decline per 1pt revenue decline (operating leverage proxy)
    const MARGIN_SENSITIVITY  = 0.007;  // ~0.7pt FCF-margin decline per 100bps gross-margin compression

    const currentFcfMargin = ratios.fcfMargin ?? -0.02;
    const alreadyBreached  = currentFcfMargin <= BREACH_FCF_MARGIN;
    const gap = Math.max(0, currentFcfMargin - BREACH_FCF_MARGIN); // FCF-margin points of headroom remaining

    // Two isolated paths to breach — report whichever needs the smaller shock,
    // since that is the more urgent vector to monitor.
    const revOnlyPct    = +(gap / REV_SENSITIVITY).toFixed(1);
    const marginOnlyBps = Math.round((gap / MARGIN_SENSITIVITY) * 100);
    const primaryVector = revOnlyPct <= marginOnlyBps / 100 ? 'revenue' : 'margin';

    const byScore = arr => [...arr].sort((a, b) => b.score - a.score);
    const revDrivers    = risks.filter(r => ['Revenue', 'Supply', 'Trade Compliance'].includes(r.category));
    const marginDrivers = risks.filter(r => ['Financial Reporting', 'Operational', 'Compliance'].includes(r.category));
    const pool = primaryVector === 'revenue' ? revDrivers : marginDrivers;
    const contributors = (pool.length ? byScore(pool) : byScore(risks)).slice(0, 3);

    const scoreSum = contributors.reduce((s, r) => s + r.score, 0) || 1;
    const contributingRisks = contributors.map(r => ({
      id: r.id, name: r.name.split('—')[0].trim(), rag: r.rag, score: r.score,
      share: +((r.score / scoreSum) * 100).toFixed(0),
    }));

    return {
      id: 'reverse-stress',
      breakpoint: {
        label: 'Going-concern warning level',
        definition: `Cash generated falls to ${(BREACH_FCF_MARGIN * 100).toFixed(0)}% of sales or below, the point where auditors would question whether the business can keep operating`,
      },
      already_breached: alreadyBreached,
      current_fcf_margin_pct: +(currentFcfMargin * 100).toFixed(1),
      headroom_pts: +(gap * 100).toFixed(1),
      primary_vector: primaryVector,
      required_shock: {
        revenue_decline_pts: revOnlyPct,
        margin_compression_bps: marginOnlyBps,
      },
      narrative: alreadyBreached
        ? `${ticker} is already at or past the going-concern warning level: it generates ${(currentFcfMargin * 100).toFixed(1)}% of sales in cash. This is a problem today, not a what-if.`
        : `Today ${ticker} generates ${(currentFcfMargin * 100).toFixed(1)}% of sales in cash, which leaves ${(gap * 100).toFixed(1)} points of room before the going-concern warning level. A further ${revOnlyPct}% fall in sales on its own would use up that room, or so would a ${(marginOnlyBps / 100).toFixed(1)}-point squeeze on the profit margin on its own. Whichever of the two looks more likely is the one to watch.`,
      contributing_risks: contributingRisks,
      monitoring_kris: contributors.map(r => `${r.id} speeding up by 2 or more (now moving ${r.velocity > 0 ? '+' : ''}${r.velocity})`),
      audit_focus: [
        'Recalculate how close we are to breaking loan conditions, using cash generated over the latest 12 months',
        'Check the going-concern disclosure if there is less than two quarters of room at the current rate of cash burn',
        primaryVector === 'revenue'
          ? 'Check sales are recorded correctly and the order backlog is sound — the most likely way to cross the warning level'
          : 'Check that money set aside for expected costs and losses is big enough — the most likely way to cross the warning level',
      ],
    };
  }

  // ── Value at Risk / Conditional Value at Risk ────────────────
  // Reuses the same Monte Carlo revenue engine that drives the forecast
  // confidence band (_monteCarloRevenue below), but reports the tail of the
  // simulated distribution instead of just the 10th/90th percentile per quarter.
  function buildVarCvar(ratios, forecasts, ticker) {
    const hist = forecasts?.revenue?.history || [];
    const lastV = hist.length ? hist[hist.length - 1].v : (Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 1000);
    const trend = ratios.revGrowth ?? 0;
    const qGrowth = Math.pow(1 + trend, 0.25) - 1;
    const volatility = _qoqVolatility(hist);
    const horizonQ = 4;
    const nSims = 2000; // higher than the forecast band's 500 sims for a stabler tail estimate
    const sim = _monteCarloRevenue(lastV, qGrowth, volatility, horizonQ, nSims);
    const sorted = [...sim.finalVals].sort((a, b) => a - b);
    const pct = p => sorted[clamp(Math.round(p * (sorted.length - 1)), 0, sorted.length - 1)];

    const p5 = pct(0.05), p50 = pct(0.50), p95 = pct(0.95), p1 = pct(0.01);
    const tail95 = sorted.slice(0, Math.max(1, Math.round(sorted.length * 0.05)));
    const tail99 = sorted.slice(0, Math.max(1, Math.round(sorted.length * 0.01)));
    const cvar95 = lastV - (tail95.reduce((a, b) => a + b, 0) / tail95.length);
    const cvar99 = lastV - (tail99.reduce((a, b) => a + b, 0) / tail99.length);

    const nBins = 22;
    const min = sorted[0], max = sorted[sorted.length - 1];
    const binW = (max - min) / nBins || 1;
    const histogram = Array.from({ length: nBins }, (_, i) => ({ mid: Math.round(min + (i + 0.5) * binW), count: 0 }));
    sim.finalVals.forEach(v => {
      let idx = Math.floor((v - min) / binW);
      idx = clamp(idx, 0, nBins - 1);
      histogram[idx].count++;
    });

    return {
      id: 'var-cvar',
      ticker,
      horizon_quarters: horizonQ,
      n_sims: nSims,
      volatility_pct: +(volatility * 100).toFixed(1),
      base_revenue_m: Math.round(lastV),
      p5_m: Math.round(p5), p50_m: Math.round(p50), p95_m: Math.round(p95),
      var_95_m: Math.round(lastV - p5),
      var_99_m: Math.round(lastV - p1),
      cvar_95_m: Math.round(cvar95),
      cvar_99_m: Math.round(cvar99),
      prob_decline: sim.probDecline,
      histogram,
      assumptions: [
        `We ran ${nSims.toLocaleString()} possible futures for the next ${horizonQ} quarters (a method called Monte Carlo simulation), using the same ups-and-downs pattern as the Revenue Forecast range`,
        `Revenue typically moves about ${(volatility * 100).toFixed(1)}% from one quarter to the next, based on past results (6% is assumed when there are fewer than 3 quarters of history)`,
        `Revenue is assumed to keep growing at the latest yearly trend (${(trend * 100).toFixed(1)}%), spread evenly across quarters. Seasonal patterns and a return to the long-run average are not included`,
        'Figures are dollar drops in revenue compared with today\'s level. They are not drops in profit, earnings per share or cash',
        'Each quarter\'s change is drawn at random from a standard bell-curve pattern, independent of the last. Real revenue shocks tend to be bigger and to come in streaks, so these figures probably understate the true worst cases',
      ],
    };
  }

  // ── Sensitivity / Tornado Analysis ───────────────────────────
  // Shocks one financial-ratio input at a time (others held constant) and
  // rebuilds the risk register with buildRisks() to measure how much the total
  // portfolio score moves — reuses the real scoring logic rather than an
  // approximation, so results stay consistent with the live risk register.
  function buildSensitivity(ratios, ticker, industry) {
    const baseRisks = buildRisks(ratios).risks;
    const baselineScore = +baseRisks.reduce((s, r) => s + r.score, 0).toFixed(1);

    const pct1 = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}pt`;
    const factors = [
      { key: 'revGrowth',   label: 'Revenue Growth',           down: -0.10, up: 0.10, fmt: pct1 },
      { key: 'grossMargin', label: 'Gross Margin',             down: -0.05, up: 0.05, fmt: pct1 },
      { key: 'fcfMargin',   label: 'FCF Margin',                down: -0.05, up: 0.05, fmt: pct1 },
      { key: 'mscore',      label: 'Earnings Quality (M-Score)', down: -0.5, up: 0.5, fmt: v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}` },
      { key: 'cashRatio',   label: 'Cash Ratio',                down: -0.05, up: 0.05, fmt: pct1 },
      { key: 'assetGrowth', label: 'Asset Growth',              down: -0.05, up: 0.05, fmt: pct1 },
    ];

    const rows = factors.map(f => {
      const base = ratios[f.key] ?? 0;
      const downRatios = { ...ratios, [f.key]: base + f.down };
      const upRatios   = { ...ratios, [f.key]: base + f.up };
      const downScore = buildRisks(downRatios).risks.reduce((s, r) => s + r.score, 0);
      const upScore   = buildRisks(upRatios).risks.reduce((s, r) => s + r.score, 0);
      const downDelta = +(downScore - baselineScore).toFixed(1);
      const upDelta   = +(upScore - baselineScore).toFixed(1);
      return {
        key: f.key, label: f.label,
        down_shock_label: f.fmt(f.down), up_shock_label: f.fmt(f.up),
        down_delta: downDelta, up_delta: upDelta,
        swing: +(Math.abs(downDelta) + Math.abs(upDelta)).toFixed(1),
        low: Math.min(downDelta, upDelta, 0), high: Math.max(downDelta, upDelta, 0),
      };
    }).sort((a, b) => b.swing - a.swing);

    return {
      id: 'sensitivity',
      baseline_score: baselineScore,
      rows,
      assumptions: [
        'Effect = how many points the total risk score changes (the sum of all risk scores in the register, each out of 25) when one measure is changed on its own and everything else stays as it is today',
        'The size of each change is a fixed, illustrative amount (for example 10 points of sales growth or 5 points of margin), a realistic one-step move. They are not calculated from statistics',
        'Measures are changed one at a time, so this does not show how they affect each other. See the Combined Stress Test tab for several things going wrong together',
        'Ranked by total swing (the bad-case change plus the good-case change, ignoring signs). The top row is what the risk score reacts to most',
      ],
    };
  }

  // ── Multi-Factor Stress Test ─────────────────────────────────
  // Extends the Reverse Stress Test's single-vector breakpoint logic to
  // simultaneous revenue + margin shocks, reusing its sensitivity coefficients
  // so results are directly comparable to that card.
  function buildMultiFactorStress(risks, ratios, ticker, industry) {
    const BREACH_FCF_MARGIN  = -0.12; // mirrors buildReverseStressTest's going-concern trigger
    const REV_SENSITIVITY    = 0.004; // mirrors buildReverseStressTest
    const MARGIN_SENSITIVITY = 0.007; // mirrors buildReverseStressTest

    const baseFcfMargin = ratios.fcfMargin ?? -0.02;
    const baseRevM = Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 1000;

    const factorScenarios = [
      { id: 'revenue_only',      label: 'Sales fall only',            rev_decline_pts: 15, margin_compression_bps: 0 },
      { id: 'margin_only',       label: 'Margin squeeze only',             rev_decline_pts: 0,  margin_compression_bps: 300 },
      { id: 'combined_moderate', label: 'Combined — Moderate',           rev_decline_pts: 12, margin_compression_bps: 200 },
      { id: 'combined_severe',   label: 'Combined — Severe (like a bank regulator\'s stress test)', rev_decline_pts: 22, margin_compression_bps: 450 },
    ];

    const rows = factorScenarios.map(s => {
      const fcfMarginImpact = -(s.rev_decline_pts * REV_SENSITIVITY) - ((s.margin_compression_bps / 100) * MARGIN_SENSITIVITY);
      const stressedFcfMargin = +(baseFcfMargin + fcfMarginImpact).toFixed(4);
      return {
        ...s,
        stressed_fcf_margin_pct: +(stressedFcfMargin * 100).toFixed(1),
        revenue_at_risk_m: Math.round(baseRevM * (s.rev_decline_pts / 100)),
        breaches_going_concern: stressedFcfMargin <= BREACH_FCF_MARGIN,
        headroom_remaining_pts: +((stressedFcfMargin - BREACH_FCF_MARGIN) * 100).toFixed(1),
      };
    });

    const byScore = arr => [...arr].sort((a, b) => b.score - a.score);
    const contributingRisks = byScore(risks).slice(0, 4).map(r => ({
      id: r.id, name: r.name.split('—')[0].trim(), rag: r.rag, score: r.score,
    }));

    return {
      id: 'multi-factor-stress',
      base_fcf_margin_pct: +(baseFcfMargin * 100).toFixed(1),
      breach_threshold_pct: +(BREACH_FCF_MARGIN * 100).toFixed(1),
      rows,
      contributing_risks: contributingRisks,
      assumptions: [
        'Each combined scenario cuts sales and squeezes the profit margin at the same time. It uses the same rules of thumb as the Reverse Stress Test card (about 0.4 points less cash generated for every 1% fall in sales, and about 0.7 points less for every 1-point margin squeeze), so the two can be compared',
        'The four scenario sizes are fixed, illustrative levels. They are not calculated from how sales and margins have actually moved together, so treat this as a simplified view, not a forecast',
        `The going-concern warning level is the same as in the Reverse Stress Test: cash generated of ${(BREACH_FCF_MARGIN * 100).toFixed(0)}% of sales`,
        'Each scenario is a one-time hit. Knock-on effects are not included (for example, a broken loan condition leading to a credit downgrade, which then squeezes margins further)',
      ],
    };
  }

  // ── Liquidity / Covenant Runway ──────────────────────────────
  // Projects cash forward under three FCF-margin paths and reports the first
  // quarter each path depletes cash or crosses the going-concern trigger.
  function buildLiquidityRunway(ratios, ticker) {
    const BREACH_FCF_MARGIN = -0.12; // mirrors buildReverseStressTest's going-concern trigger
    const cashM = Number.isFinite(ratios.cash) ? ratios.cash / 1e6
      : (Number.isFinite(ratios.assets) ? (ratios.assets / 1e6) * 0.15 : 200);
    const revM  = Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 1000;
    const qRevM = revM / 4;
    const baseFcfMargin = ratios.fcfMargin ?? -0.02;
    const horizonQ = 8;

    function project(fcfMarginAt) {
      let cash = cashM;
      const points = [];
      for (let i = 0; i < horizonQ; i++) {
        const m = fcfMarginAt(i);
        cash += qRevM * m;
        points.push({ q: i + 1, cash_m: Math.round(cash), fcf_margin_pct: +(m * 100).toFixed(1) });
      }
      const depletionIdx = points.findIndex(p => p.cash_m <= 0);
      const breachIdx = points.findIndex(p => p.fcf_margin_pct / 100 <= BREACH_FCF_MARGIN);
      return { points, cash_depletion_quarter: depletionIdx === -1 ? null : depletionIdx + 1, covenant_breach_quarter: breachIdx === -1 ? null : breachIdx + 1 };
    }

    const basePath   = project(() => baseFcfMargin);
    const stressPath = project(i => baseFcfMargin - 0.02 * Math.min(i + 1, 4));
    const severePath = project(i => baseFcfMargin - 0.04 * Math.min(i + 1, 4));

    return {
      id: 'liquidity-runway',
      starting_cash_m: Math.round(cashM),
      base_fcf_margin_pct: +(baseFcfMargin * 100).toFixed(1),
      breach_threshold_pct: +(BREACH_FCF_MARGIN * 100).toFixed(1),
      horizon_quarters: horizonQ,
      scenarios: [
        { id: 'base',   label: 'Base — Things carry on as they are',            ...basePath },
        { id: 'stress', label: 'Stress — Slow decline',  ...stressPath },
        { id: 'severe', label: 'Severe — Fast decline',    ...severePath },
      ],
      assumptions: [
        `Starting from ${fmtMoneyM(cashM)} of cash, we project forward using cash generated at today\'s rate (Base) and two worsening paths (Stress: 2 points less cash generated each quarter for 4 quarters, then steady; Severe: 4 points less each quarter for 4 quarters, then steady)`,
        'The "cash runs out" quarter is the first quarter the projected cash balance reaches zero. Credit lines, asset sales and new funding are not included',
        `The "loan condition broken" quarter uses the same warning level as the Reverse Stress Test: cash generated of ${(BREACH_FCF_MARGIN * 100).toFixed(0)}% of sales`,
        'Sales are held flat at the current quarterly level for this projection. See the Revenue Downside tab for the range of possible revenue outcomes',
      ],
    };
  }

  // ── Composite Early-Warning Indicator ────────────────────────
  // Blends four signals already computed elsewhere in the platform (risk
  // velocity, revenue momentum, Beneish earnings quality, macro/FRED direction)
  // into a single 0-100 systemic-stress score.
  function buildEarlyWarningIndicator(risks, ratios, forecasts, industry) {
    const totalScoreWeight = risks.reduce((s, r) => s + r.score, 0) || 1;
    const velocityWeighted = risks.reduce((s, r) => s + (r.velocity * r.score), 0) / totalScoreWeight; // ~ -1..3
    const velocityScore = clamp(((velocityWeighted + 1) / 4) * 100, 0, 100);

    const sentScore = forecasts?.sentiment?.score ?? 0; // -25..25, positive = improving
    const momentumScore = clamp(50 - (sentScore / 25) * 50, 0, 100);

    const mscore = ratios.mscore ?? -2.5;
    const band = mscore > -1.78 ? 'ELEVATED' : mscore > -2.22 ? 'GRAY ZONE' : 'NORMAL';
    const earningsQualityScore = band === 'ELEVATED' ? 85 : band === 'GRAY ZONE' ? 50 : 15;

    const fred = FRED_BY_INDUSTRY[industry] || FRED_BY_INDUSTRY['Generic'];
    const macroScore = fred.length ? (fred.filter(f => f.dir === 'CONTRACTIONARY').length / fred.length) * 100 : 0;

    const WEIGHTS = { velocity: 0.30, momentum: 0.25, earnings: 0.25, macro: 0.20 };
    const composite = +(velocityScore * WEIGHTS.velocity + momentumScore * WEIGHTS.momentum
      + earningsQualityScore * WEIGHTS.earnings + macroScore * WEIGHTS.macro).toFixed(1);
    const level = composite >= 65 ? 'RED' : composite >= 40 ? 'AMBER' : 'GREEN';

    // Synthetic trend: rescales each register risk's own historical score
    // trajectory (already computed by buildRisks -> hist) onto the 0-100 band,
    // anchored to the actual composite on the most recent point.
    const histLen = risks[0]?.hist?.length || 6;
    const trend = Array.from({ length: histLen }, (_, i) => {
      const avgHist = risks.reduce((s, r) => s + (r.hist?.[i] ?? r.score), 0) / (risks.length || 1);
      return +clamp((avgHist / 25) * 100, 0, 100).toFixed(1);
    });
    trend[trend.length - 1] = composite;

    return {
      id: 'early-warning-indicator',
      composite_score: composite,
      level,
      components: [
        { key: 'velocity', label: 'How fast risks are moving',      score: +velocityScore.toFixed(1), weight: WEIGHTS.velocity, detail: `Average speed of change across ${risks.length} risks, giving bigger risks more weight` },
        { key: 'momentum', label: 'Sales trend',   score: +momentumScore.toFixed(1), weight: WEIGHTS.momentum, detail: `Quarter-on-quarter trend ${sentScore >= 0 ? '+' : ''}${sentScore} (${forecasts?.sentiment?.trend || 'STABLE'})` },
        { key: 'earnings', label: 'Reliability of reported earnings',   score: +earningsQualityScore.toFixed(1), weight: WEIGHTS.earnings, detail: `Earnings-manipulation test (Beneish M-score) ${mscore.toFixed(2)} — ${band}` },
        { key: 'macro',    label: 'Economic backdrop',     score: +macroScore.toFixed(1), weight: WEIGHTS.macro, detail: `${fred.filter(f => f.dir === 'CONTRACTIONARY').length} of ${fred.length} tracked economic indicators (from the US Federal Reserve\'s FRED database) are pointing to a slowdown` },
      ],
      trend,
      assumptions: [
        'The score blends four things worked out elsewhere in the platform: how fast risks are moving (30%), sales trend (25%), reliability of reported earnings (25%) and the economic backdrop (20%). The weights are judgement calls, not statistically fitted',
        'Scored 0-100, where higher means more stress: GREEN is under 40, AMBER is 40-64 and RED is 65 or more',
        'The over-time line is an estimate built from each risk\'s own past scores. It shows the direction, not an exact past value of this score',
        'This is a warning light, not a forecast. Use the other tabs on this screen to see how big the impact could be',
      ],
    };
  }

  // ── Historical analog library ────────────────────────────────
  // Real macro shocks with approximate realised deltas, replayed against the
  // current entity's ratios via this industry's FRED correlation sensitivities
  // (FRED_BY_INDUSTRY, defined below) rather than synthetic assumptions.
  const HISTORICAL_ANALOGS_LIB = [
    { id: 'gfc-2008', name: '2008 Global Financial Crisis', period: 'Q4 2008 – Q2 2009',
      macro_severity: 1.00, annual_pct: 2, once_in: 50,
      realized: { gdp_pts: -4.3, credit_spread_bps: 400, unemployment_pts: 5.0 },
      parallel: 'Lending dried up and demand collapsed in almost every industry at the same time.' },
    { id: 'covid-2020', name: '2020 COVID-19 Demand Shock', period: 'Q1 2020 – Q3 2020',
      macro_severity: 0.85, annual_pct: 2, once_in: 50,
      realized: { gdp_pts: -9.0, credit_spread_bps: 300, unemployment_pts: 11.0 },
      parallel: 'A sudden hit to customer demand and supply chains, followed by a sharp recovery helped by government support.' },
    { id: 'rate-2022', name: '2022 Rate-Shock & Inflation Surge', period: 'Q1 2022 – Q4 2022',
      macro_severity: 0.55, annual_pct: 8, once_in: 12,
      realized: { gdp_pts: -0.6, credit_spread_bps: 150, unemployment_pts: 0.5, fed_funds_pts: 4.25 },
      parallel: 'Interest rates rose fast, which cut asset values and made borrowing more expensive, without a collapse in customer demand.' },
  ];

  // ── Build Historical Analogs ─────────────────────────────────
  function buildHistoricalAnalogs(ratios, ticker, industry) {
    const fredRows = FRED_BY_INDUSTRY[industry] || FRED_BY_INDUSTRY['Generic'];
    const avgAbsCorr = fredRows.reduce((s, f) => s + Math.abs(f.r), 0) / fredRows.length;
    const annRevM = Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 2000;

    return HISTORICAL_ANALOGS_LIB.map(h => {
      // Replay impact: historical severity × this industry's average macro sensitivity,
      // scaled so a GFC-grade shock at a typical ~0.65 avg correlation lands near -20%
      // revenue — consistent with (but distinct from) the Bear scenario's -18%.
      const revenueImpactPct = -Math.round(h.macro_severity * avgAbsCorr * 30);
      const revenueAtRiskM   = Math.round(annRevM * Math.abs(revenueImpactPct) / 100);
      return {
        id: h.id, name: h.name, period: h.period,
        revenue_impact_pct: revenueImpactPct,
        revenue_at_risk_m: revenueAtRiskM,
        realized_deltas: h.realized,
        parallel: h.parallel,
        source: 'model',
        model_label: 'Industry-model estimate. It is not this company\'s own history, so two companies in one industry get the same figure.',
        sensitivity_basis: `A fixed table of how closely ${industry} results follow the economy (${avgAbsCorr.toFixed(2)} on a 0 to 1 scale, averaged across ${fredRows.length} indicators). It is not fitted to this company`,
        probability_pct: h.annual_pct,
        probability_basis: `How rare a shock this size is, roughly once in ${h.once_in} years. It describes the shock, not this company, and is not a forecast.`,
        probability: `rare: roughly once in ${h.once_in} years`,
      };
    });
  }


  // ── Crisis replay: put the company's OWN filed results on each past-crisis card ───────────
  // `replay` is the /edgar/crisis-replay response. Where the filings cover the window the card shows
  // what actually happened (and how the peers did); where they do not it says so and keeps the
  // industry-model figure, clearly labelled. Cards are ordered by how much the company was hit.
  function mergeCrisisReplay(analogs, replay) {
    const list = Array.isArray(analogs) ? analogs : [];
    const byId = Object.fromEntries(((replay && replay.windows) || []).map(w => [w.id, w]));
    const order = { affected: 0, resilient: 1, no_history: 2, model: 3 };
    const out = list.map(a => {
      const w = byId[a.id];
      if (!w || !w.company) return { ...a, status: 'model' };
      const c = w.company;
      if (c.status === 'no_history') return { ...a, status: 'no_history', no_history_reason: c.reason || null };
      return { ...a, source: 'company', status: c.status, company_actual: c, peers: w.peers || { n: 0 }, vs_peers: w.vs_peers || null,
               revenue_impact_pct: c.revenue_change_pct, model_revenue_impact_pct: a.revenue_impact_pct,
               model_label: null };
    });
    return out.map((a, i) => [a, i]).sort((x, y) => (order[x[0].status] - order[y[0].status]) || (x[1] - y[1])).map(x => x[0]);
  }

  // ── Real precedents for Grey Swan events ──────────────────────────────────────────────────
  // One real, dated case per event type, with a single checkable fact. Figures are from public
  // reporting and approximate: confirm before using them outside the company.
  const GS_PRECEDENTS = [
    ['Depositors or funders', { name: 'Silicon Valley Bank run', when: 'March 2023',
      what: 'Depositors tried to withdraw about $42 billion in a single day and regulators closed the bank the next day.',
      lesson: 'A run now moves in hours over social media, far faster than quarterly liquidity plans assume.' }],
    ['Sweeping US', { name: 'US chip export controls', when: 'August to October 2022',
      what: 'New licence rules on advanced chips for China led Nvidia to say about $400 million of a single quarter\'s sales were at risk.',
      lesson: 'The loss arrived as a disclosed licence requirement within weeks, and the hit fell on one segment, not total sales.' }],
    ['New sanctions', { name: 'US-China tariffs', when: '2018 to 2019',
      what: 'Successive tariff rounds raised costs and disrupted supply chains for importers and exporters across many industries.',
      lesson: 'Exposure depended on where products and parts were made, not on the industry label.' }],
    ['Fraud allegations', { name: 'Hindenburg report on the Adani Group', when: 'January 2023',
      what: 'A short-seller report was followed within weeks by well over $100 billion of lost group market value.',
      lesson: 'The share price and borrowing costs moved before any regulator or auditor finding.' }],
    ['Ransomware', { name: 'Colonial Pipeline ransomware attack', when: 'May 2021',
      what: 'The company shut its main pipelines for about six days and paid a ransom of roughly $4.4 million.',
      lesson: 'The operating shutdown, not the ransom, was the cost.' }],
    ['Taiwan conflict', { name: 'Automotive chip shortage', when: '2021',
      what: 'Carmakers cut output because of missing chips, and one industry estimate put the lost sales at about $210 billion for the year.',
      lesson: 'A few single-source parts stopped finished goods worth far more than the parts.' }],
    ['A severe storm', { name: 'Automotive chip shortage', when: '2021',
      what: 'Carmakers cut output because of missing chips, and one industry estimate put the lost sales at about $210 billion for the year.',
      lesson: 'A supply interruption at one tier can stop the whole line.' }],
    ['A large lawsuit', { name: 'Bayer and Roundup', when: '2018 to 2020',
      what: 'After buying Monsanto, jury verdicts over Roundup led Bayer to agree in 2020 to pay up to about $10.9 billion.',
      lesson: 'The liability was far larger than the reserve a buyer would have set at purchase.' }],
    ['Restatement and auditor', { name: 'Super Micro Computer auditor resignation', when: 'October 2024',
      what: 'The auditor resigned and the shares fell by about a third in a day.',
      lesson: 'A resignation alone, before any restatement, moved the share price and lenders.' }],
    ['Funding-market freeze', { name: 'Commercial paper market freeze', when: 'September to October 2008',
      what: 'Short-term funding markets seized after Lehman Brothers failed, and borrowers that depended on rolling funding lost access within days.',
      lesson: 'Companies that looked profitable still ran short of cash because they could not refinance.' }],
    ['Interest rates stay', { name: 'Rate shock', when: '2022',
      what: 'The Federal Reserve raised its target rate from near zero to 4.25% to 4.50% within the year.',
      lesson: 'Floating-rate debt and refinancing costs rose faster than most plans assumed.' }],
  ];
  const gsPrecedentFor = name => { const h = GS_PRECEDENTS.find(p => (name || '').startsWith(p[0])); return h ? h[1] : null; };

  // ── Build AI/Agent Governance Scenario ───────────────────────
  // Unlike Grey Swan (industry-specific exogenous event), this cascade shape is
  // cross-industry: any enterprise running AI agents against production tools
  // faces it. Anchored on the entity's own Cybersecurity/Operational/Compliance
  // risk with the highest score.
  function buildGovernanceScenario(risks, ratios, ticker, industry) {
    const candidates = risks.filter(r => ['Cybersecurity', 'Operational', 'Compliance'].includes(r.category));
    const byScore = [...(candidates.length ? candidates : risks)].sort((a, b) => b.score - a.score);
    const anchor = byScore[0] || { id: 'R-01', name: 'Primary Risk', score: 5.0, rag: 'A', velocity: 0 };

    // No revenue on file -> no dollar estimate (never a placeholder company size).
    const annRevM = Number.isFinite(ratios.rev) && ratios.rev > 0 ? ratios.rev / 1e6 : null;
    const haveRev = annRevM != null;
    const fmtM = v => v >= 1000 ? `$${(v / 1000).toFixed(1)}B` : `$${Math.round(v)}M`;
    const imp30 = haveRev ? Math.round(annRevM * 0.02) : 0;
    const imp60 = haveRev ? Math.round(annRevM * 0.06) : 0;
    const imp90 = haveRev ? Math.round(annRevM * 0.12) : 0;

    const ragAt = s => s >= 15 ? 'R' : s >= 9 ? 'A' : 'G';
    const gsStart = 3.5, gs30 = 8.0, gs60 = 12.5, gsEnd = 17.0;
    const anchorName = anchor.name?.split('—')[0].trim() || anchor.name;

    return {
      id: 'ai-governance',
      kind: 'AI GOVERNANCE',
      name: 'AI assistants given unchecked access to company systems',
      risk_id: anchor.id, risk_name: anchor.name,
      starting_rag: 'G', starting_score: gsStart,
      ending_rag: 'R', ending_score: gsEnd,
      peak_impact_m: imp90,
      revenue_impact_pct: -12,
      probability: '10% in the next 12 months',
      probability_pct: 10,
      probability_basis: 'A judgement estimate only. No company data feeds it, because this scenario is about a new kind of risk that has little history. Treat it as rising as AI assistants are given wider access to company systems.',
      headline: `AI actions that nobody reviews could push ${anchorName} (now ${anchor.score} out of 25) into changes nobody approved on live systems`,
      description: 'An AI assistant (an in-house helper, a connected tool or a third-party add-on) is given wide access to company systems with no human checkpoint. It carries out a sensitive or damaging action without anyone reviewing it, and by the time monitoring spots the pattern, several systems have already been changed.',
      catalysts: [
        'An AI assistant or connected tool is given new access without a human-approval checkpoint set up',
        'Tricked or overly broad instructions cause the AI assistant to use a sensitive or damaging tool',
        'Commands that skip safety checks (such as "skip-ci", "force" or "override") start appearing in what the AI assistant does',
        'The queue of actions waiting for human approval grows faster than reviewers can clear it, and actions start going through automatically when the wait times out',
      ],
      impacts_at_max: [
        `By day 90 ${haveRev ? 'about ' + fmtM(imp90) : 'roughly 12% of a year\'s revenue'} is at risk: the cost of dealing with the incident, telling customers and fixing the controls`,
        `${anchorName} rises from ${anchor.score} to about ${Math.min(25, anchor.score + 7).toFixed(1)} out of 25`,
        'The company may have to tell regulators and customers if the unapproved action touched customer or financial data',
        'The board and audit committee must be briefed, and trust in the company\'s AI oversight is damaged',
      ],
      early_warnings: [
        'Sensitive actions by AI assistants run at more than double the normal rate, week on week (according to Dendrai UBO™ Governance Brain monitoring)',
        'The queue of actions waiting for approval is longer than reviewers can clear for more than 48 hours',
        'The same AI assistant keeps triggering safety-check-skipping warnings and nobody escalates it',
        'A new connected tool or AI assistant goes live without being assigned an oversight level',
      ],
      mitigations: [
        'Require human approval before any sensitive or damaging action runs, as the default rather than an option',
        'Set a maximum wait time for approvals, and escalate to a manager when it is passed instead of letting actions go through silently',
        'Require every new connected tool or AI assistant to be given an oversight level before it is switched on',
        'Run a practice exercise every quarter, talking through what would happen if an AI assistant took unapproved actions',
      ],
      timeline: [
        { t: 'T+0', label: 'Access given without review', score: gsStart, rag: ragAt(gsStart), likelihood: 1, impact_$m: 0,
          impact: 'An AI assistant is given new access without an oversight review',
          signals: [`Score ${gsStart} out of 25`, 'No approval checkpoint set up for the new access'],
          action: 'Name an owner and decide the oversight level before the access goes live' },
        { t: 'T+30', label: 'Unusual activity', score: gs30, rag: ragAt(gs30), likelihood: 0.80, impact_$m: imp30,
          impact: `The first warning about a safety-check bypass or sensitive action appears; ${haveRev ? 'about ' + fmtM(imp30) : 'roughly 2% of a year\'s revenue'} is at risk if nobody acts`,
          signals: ['A warning about a skipped safety check', 'More sensitive actions than normal'],
          action: 'Put a human approval step in place and open an incident review' },
        { t: 'T+60', label: 'Approval queue backs up', score: gs60, rag: ragAt(gs60), likelihood: 0.55, impact_$m: imp60,
          impact: `Reviewers fall behind, actions start going through automatically when the wait times out, and ${haveRev ? fmtM(imp60) : 'roughly 6% of a year\'s revenue'} is at risk`,
          signals: ['More waiting for approval than reviewers can handle', 'Repeated warnings from the same AI assistant'],
          action: 'Tell security and audit leaders, and stop giving new access until it is reviewed' },
        { t: 'T+90', label: 'Unapproved action carried out', score: gsEnd, rag: ragAt(gsEnd), likelihood: 0.35, impact_$m: imp90,
          impact: `An unapproved change to live systems is confirmed; ${haveRev ? fmtM(imp90) : 'roughly 12% of a year\'s revenue'} is at risk and the company must decide whether it has to tell regulators or customers`,
          signals: ['Confirmed unapproved change or deletion', 'Customer or financial data may have been affected'],
          action: 'Start the incident plan, decide what must be disclosed and brief the board' },
      ],
    };
  }

  // ── Build Personas ──────────────────────────────────────────
  function buildPersonas(risks, ticker) {
    const red   = risks.filter(r => r.rag === 'R').map(r => r.id);
    const top3  = [...risks].sort((a,b)=>b.score-a.score).slice(0,3);
    // Sum of dollarExposureM (see allocateRiskDollarExposure) over a risk
    // subset. Returns null if no risk in the subset has an exposure figure,
    // so callers can fall back to un-quantified language rather than show "$0M".
    const exposureSum = subset => {
      const vals = subset.map(r => r.dollarExposureM).filter(v => v != null);
      return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0)) : null;
    };
    const totalExposure = exposureSum(risks);
    const finRisks = risks.filter(r=>r.category==='Financial Reporting'||r.category==='Revenue');
    const finExposure = exposureSum(finRisks);
    const opsRisks = risks.filter(r=>r.category==='Operational'||r.category==='Supply');
    const opsExposure = exposureSum(opsRisks);
    return {
      'Chief Audit Executive': {
        sections: top3.map(r => `${r.id} ${r.name.split('—')[0].trim()}`),
        summary: `${red.length > 0 ? `${red.length} RED risk${red.length>1?'s':''} require immediate remediation.` : 'No RED risks; amber risk management is the priority.'} Top priority: ${top3[0]?.name.split('—')[0].trim() || 'primary risk'} — highest score and velocity.${totalExposure != null ? ` Modeled revenue exposure across the register: ${fmtMoneyM(totalExposure)} (Bear-case allocation).` : ''}`,
        headline: `Audit impact score derived from risk velocity and score distribution across ${risks.length} risks.`,
      },
      'Chief Financial Officer': {
        sections: finRisks.slice(0,3).map(r => `${r.id} ${r.name.split('—')[0].trim()}`),
        summary: `Financial reporting risks: ${risks.filter(r=>r.category==='Financial Reporting').length} identified. ${risks.find(r=>r.category==='Financial Reporting'&&r.rag==='R')?'At least one financial reporting risk at RED — potential disclosure implications.':'Financial reporting risks within amber range; accruals and estimate review required.'}${finExposure != null ? ` Modeled revenue exposure: ${fmtMoneyM(finExposure)}.` : ''}`,
        headline: `M-score and accruals ratio are the primary financial reporting early-warning signals for this entity.`,
      },
      'Chief Operating Officer': {
        sections: opsRisks.slice(0,3).map(r => `${r.id} ${r.name.split('—')[0].trim()}`),
        summary: `Operational risks: ${opsRisks.length} identified. Priority: KRI integration with GRC to ensure velocity signals are captured before risks breach amber thresholds.${opsExposure != null ? ` Modeled revenue exposure: ${fmtMoneyM(opsExposure)}.` : ''}`,
        headline: `Operational risk KPIs should feed GRC risk register triggers; current coverage gap is the primary operational audit finding.`,
      },
    };
  }

  // ── FRED series metadata by industry ────────────────────────
  const FRED_BY_INDUSTRY = {
    'Semiconductors':           [{ id:'MANEMP',     name:'ISM Mfg PMI',             r:0.76, lead:1, dir:'CONTRACTIONARY', reading:48.3 },{ id:'CAPUTLG3311A2S', name:'Mfg Capacity Util.', r:0.72, lead:1, dir:'CONTRACTIONARY', reading:76.4 },{ id:'UMCSENT', name:'U-Mich Consumer Sent.', r:0.68, lead:3, dir:'NEUTRAL', reading:64.7 },{ id:'DTWEXBGS', name:'USD Broad Index', r:-0.62, lead:2, dir:'NEUTRAL', reading:121.4 },{ id:'DFF', name:'Fed Funds Rate', r:-0.55, lead:3, dir:'CONTRACTIONARY', reading:4.5 }],
    'Automotive OEM':           [{ id:'UMCSENT',    name:'Consumer Sentiment',       r:0.84, lead:2, dir:'CONTRACTIONARY', reading:64.7 },{ id:'TOTALSA', name:'Light Vehicle SAAR', r:0.91, lead:1, dir:'CONTRACTIONARY', reading:15.4 },{ id:'DFF', name:'Fed Funds Rate', r:-0.71, lead:3, dir:'CONTRACTIONARY', reading:4.5 },{ id:'WTISPLC', name:'WTI Crude ($/bbl)', r:-0.52, lead:2, dir:'NEUTRAL', reading:72.1 },{ id:'MANEMP', name:'ISM Mfg PMI', r:0.74, lead:1, dir:'CONTRACTIONARY', reading:48.3 }],
    'Software & Cloud':         [{ id:'PAYEMS',     name:'Nonfarm Payrolls',         r:0.72, lead:2, dir:'NEUTRAL', reading:159.2 },{ id:'UMCSENT', name:'Consumer Sentiment', r:0.65, lead:2, dir:'CONTRACTIONARY', reading:64.7 },{ id:'DFF', name:'Fed Funds Rate', r:-0.58, lead:3, dir:'CONTRACTIONARY', reading:4.5 },{ id:'GDPC1', name:'Real GDP Growth', r:0.61, lead:2, dir:'NEUTRAL', reading:2.4 },{ id:'RSXFS', name:'Retail Sales ex-Food', r:0.48, lead:1, dir:'NEUTRAL', reading:0.3 }],
    'Financial Services':       [{ id:'DFF',        name:'Fed Funds Rate',           r:0.78, lead:1, dir:'CONTRACTIONARY', reading:4.5 },{ id:'T10Y2Y', name:'Yield Curve (10Y-2Y)', r:0.71, lead:2, dir:'NEUTRAL', reading:-0.3 },{ id:'DPCCRV1Q225SBIS', name:'CC Delinquency Rate', r:-0.65, lead:2, dir:'NEUTRAL', reading:3.2 },{ id:'UMCSENT', name:'Consumer Sentiment', r:0.60, lead:3, dir:'CONTRACTIONARY', reading:64.7 },{ id:'PAYEMS', name:'Nonfarm Payrolls', r:0.55, lead:2, dir:'NEUTRAL', reading:159.2 }],
    'Healthcare & Pharma':      [{ id:'CPIMED',     name:'Medical CPI',             r:-0.62, lead:2, dir:'NEUTRAL', reading:3.4 },{ id:'PAYEMS', name:'Nonfarm Payrolls', r:0.54, lead:2, dir:'NEUTRAL', reading:159.2 },{ id:'GDPC1', name:'Real GDP Growth', r:0.50, lead:2, dir:'NEUTRAL', reading:2.4 },{ id:'DFF', name:'Fed Funds Rate', r:-0.48, lead:3, dir:'CONTRACTIONARY', reading:4.5 },{ id:'UMCSENT', name:'Consumer Sentiment', r:0.42, lead:3, dir:'CONTRACTIONARY', reading:64.7 }],
    'Generic':                  [{ id:'UMCSENT',    name:'Consumer Sentiment',       r:0.68, lead:2, dir:'CONTRACTIONARY', reading:64.7 },{ id:'DFF', name:'Fed Funds Rate', r:-0.55, lead:3, dir:'CONTRACTIONARY', reading:4.5 },{ id:'GDPC1', name:'Real GDP Growth', r:0.62, lead:2, dir:'NEUTRAL', reading:2.4 },{ id:'PAYEMS', name:'Nonfarm Payrolls', r:0.58, lead:2, dir:'NEUTRAL', reading:159.2 },{ id:'PCEPI', name:'PCE Inflation', r:-0.45, lead:1, dir:'NEUTRAL', reading:2.6 }],
  };
  FRED_BY_INDUSTRY['Industrial & Manufacturing'] = FRED_BY_INDUSTRY['Generic'];
  FRED_BY_INDUSTRY['Retail & Consumer']           = FRED_BY_INDUSTRY['Generic'];
  FRED_BY_INDUSTRY['Energy & Resources']          = FRED_BY_INDUSTRY['Generic'];
  FRED_BY_INDUSTRY['Utilities']                   = FRED_BY_INDUSTRY['Generic'];

  // ── Build derived signals from ratios ───────────────────────
  function buildSignals(ratios, ticker, industry) {
    const sigs = [];
    if (ratios.revGrowth != null) {
      const dir = ratios.revGrowth < -0.10 ? 'contractionary' : ratios.revGrowth > 0.10 ? 'expansionary' : 'neutral';
      sigs.push({ src:'EDGAR 10-K', label:`${ticker} revenue ${(ratios.revGrowth*100).toFixed(1)}% YoY — ${dir}`, delta:dir, velocity: ratios.revGrowth<-0.10?3:ratios.revGrowth<0?2:1, cat:'Filing' });
    }
    if (ratios.grossMargin != null) {
      const flag = ratios.grossMargin < 0.30 ? 'margin compression risk' : ratios.grossMargin > 0.65 ? 'healthy margins' : 'margin within range';
      sigs.push({ src:'EDGAR 10-K', label:`Gross margin ${(ratios.grossMargin*100).toFixed(1)}% — ${flag}`, delta:'financial quality', velocity:ratios.grossMargin<0.25?3:1, cat:'Filing' });
    }
    if (ratios.mscore != null) {
      const band = ratios.mscore > -1.78 ? 'ELEVATED' : ratios.mscore > -2.22 ? 'GRAY ZONE' : 'NORMAL';
      sigs.push({ src:'EDGAR 10-K', label:`M-score ${ratios.mscore.toFixed(2)} — ${band} (${ratios.mscore>-1.78?'likely manipulator threshold exceeded':ratios.mscore>-2.22?'gray zone':'within normal range'})`, delta:'financial reporting', velocity:ratios.mscore>-1.78?3:ratios.mscore>-2.22?2:0, cat:'Filing' });
    }
    if (ratios.zscore != null) {
      const band = ratios.zscore <= 1.1 ? 'DISTRESS' : ratios.zscore <= 2.6 ? 'GRAY ZONE' : 'SAFE';
      sigs.push({ src:'EDGAR 10-K', label:`Altman Z''-score ${ratios.zscore.toFixed(2)} — ${band} (${ratios.zscore<=1.1?'distress zone, going-concern risk elevated':ratios.zscore<=2.6?'gray zone':'within safe range'})`, delta:'liquidity', velocity:ratios.zscore<=1.1?3:ratios.zscore<=2.6?2:0, cat:'Filing' });
    }
    if (ratios.fcfMargin != null) {
      const flag = ratios.fcfMargin < -0.05 ? 'negative FCF — liquidity flag' : ratios.fcfMargin > 0.15 ? 'strong FCF generation' : 'modest FCF';
      sigs.push({ src:'EDGAR 10-K', label:`FCF margin ${(ratios.fcfMargin*100).toFixed(1)}% — ${flag}`, delta:ratios.fcfMargin<0?'contractionary':'neutral', velocity:ratios.fcfMargin<-0.05?3:1, cat:'Filing' });
    }
    if (ratios.rdIntensity != null && (industry === 'Semiconductors' || industry === 'Software & Cloud' || industry === 'Healthcare & Pharma')) {
      sigs.push({ src:'EDGAR 10-K', label:`R&D intensity ${(ratios.rdIntensity*100).toFixed(1)}% of revenue — ${ratios.rdIntensity<0.10?'below sector peer range':ratios.rdIntensity>0.20?'above-average investment':'within peer range'}`, delta:'technology', velocity:ratios.rdIntensity<0.08?2:1, cat:'Filing' });
    }
    const fred = (FRED_BY_INDUSTRY[industry] || FRED_BY_INDUSTRY['Generic']).slice(0, 3);
    fred.forEach(f => {
      sigs.push({ src:'FRED Macro', label:`${f.name}: ${f.reading} — ${f.dir.toLowerCase()}`, delta:f.dir.toLowerCase(), velocity:f.dir==='CONTRACTIONARY'?2:1, cat:'Macro' });
    });
    sigs.push({ src:'Industry RSS', label:`${industry} sector news monitoring active — velocity signals generated from live RSS feeds`, delta:'neutral', velocity:1, cat:'RSS' });
    sigs.push({ src:'Internal KRI', label:`${ticker} key risk indicators: ${ratios.revGrowth!=null?`revenue trend ${(ratios.revGrowth*100).toFixed(1)}%`:'revenue trend n/a'}, ${ratios.grossMargin!=null?`gross margin ${(ratios.grossMargin*100).toFixed(1)}%`:'gross margin n/a'}`, delta:'neutral', velocity:1, cat:'KRI' });
    return sigs;
  }

  // Convert an EDGAR end-date string ("2024-09-28") to "Q3-24"
  function edgarDateToQLabel(end) {
    if (!end) return null;
    const [y, m] = end.slice(0, 7).split('-').map(Number);
    return `Q${Math.ceil(m / 3)}-${String(y).slice(2)}`;
  }

  // Generate 8 chronological synthetic quarters ending at a given (year, quarter)
  function syntheticQuarters(endYY, endQ) {
    const qs = [];
    let q = endQ, y = endYY;
    for (let i = 7; i >= 0; i--) {
      qs[i] = `Q${q}-${String(y).slice(-2)}`;
      q--; if (q < 1) { q = 4; y--; }
    }
    return qs;
  }

  // Compute dynamic quarter boundaries so historical/forecast labels are never stale.
  // Returns the last *completed* fiscal quarter (Q2-2026 is still open on 2026-06-24,
  // so last completed = Q1-2026) plus 4 future forecast quarter labels.
  function _quarterBoundaries() {
    const now = new Date();
    const year = now.getFullYear();
    const curQ = Math.ceil((now.getMonth() + 1) / 3);
    let lastY = year, lastQ = curQ - 1;
    if (lastQ < 1) { lastQ = 4; lastY--; }
    const fcLabels = [];
    let fqY = year, fqQ = curQ;
    for (let i = 0; i < 4; i++) {
      fcLabels.push(`Q${fqQ}-${String(fqY).slice(-2)}`);
      fqQ++; if (fqQ > 4) { fqQ = 1; fqY++; }
    }
    return { lastY, lastQ, fcLabels, defaultLatestQ: `Q${lastQ}-${String(lastY).slice(-2)}` };
  }

  // ── Monte Carlo revenue forecast bands ───────────────────────
  // Historical QoQ volatility drives N simulated paths over the forecast horizon;
  // lo/hi become the 10th/90th percentile of simulated outcomes per quarter,
  // replacing a fixed ±8% band with a distribution anchored to how volatile
  // this company's revenue has actually been.
  function _qoqVolatility(quarters) {
    if (quarters.length < 3) return 0.06; // fallback: 6% QoQ stdev
    const rets = [];
    for (let i = 1; i < quarters.length; i++) {
      const prev = quarters[i - 1].v, curr = quarters[i].v;
      if (prev > 0) rets.push((curr - prev) / prev);
    }
    if (rets.length < 2) return 0.06;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
    return Math.sqrt(variance) || 0.06;
  }
  function _boxMuller() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function _monteCarloRevenue(lastV, qGrowth, volatility, horizonQ, nSims = 500) {
    const paths = Array.from({ length: nSims }, () => {
      let v = lastV;
      const path = [];
      for (let i = 0; i < horizonQ; i++) {
        v = v * (1 + qGrowth + volatility * _boxMuller());
        path.push(Math.max(0, v));
      }
      return path;
    });
    const pct = (arr, p) => {
      const sorted = [...arr].sort((a, b) => a - b);
      const idx = clamp(Math.round(p * (sorted.length - 1)), 0, sorted.length - 1);
      return sorted[idx];
    };
    const byQuarter = Array.from({ length: horizonQ }, (_, i) => {
      const vals = paths.map(p => p[i]);
      return { p10: pct(vals, 0.10), p50: pct(vals, 0.50), p90: pct(vals, 0.90) };
    });
    const finalVals = paths.map(p => p[horizonQ - 1]);
    const probDecline = finalVals.filter(v => v < lastV).length / nSims;
    return { byQuarter, probDecline, volatility, nSims, finalVals, lastV };
  }

  // ── Build Forecasts from EDGAR quarterly series ─────────────
  // Turn a raw SEC companyfacts .series array (form/fp/start/end/val/filed)
  // into a deduplicated, duration-guarded, Q4-synthesized quarterly series.
  //
  // Two independent EDGAR data-quality problems, both fixed here:
  //  1. fp alone doesn't reliably identify a standalone 3-month period — a
  //     10-Q reports BOTH the 3-month figure AND a year-to-date cumulative
  //     figure (6-month at Q2, 9-month at Q3) side by side, and both can
  //     share the same fp (e.g. fp='Q3' on both) AND the same period `end`
  //     date (only `start` differs: Jul1 vs Jan1). Filtering on fp alone
  //     lets the YTD figure through, and since dedup-by-end just keeps
  //     whichever was filed more recently, a chart can end up plotting the
  //     cumulative 9-month total as if it were Q3 alone — a value ~3x too
  //     large that looks like "adding to the total over the entire year."
  //     Fixed with a real duration check (60-110 days) whenever `start` is
  //     present (SEC companyfacts always includes it).
  //  2. Q4 is never reported as its own standalone fact at all — 10-Qs only
  //     ever cover Q1-Q3; Q4's contribution is only visible baked into the
  //     10-K's full-year total. Left alone, every 4th point in the chart is
  //     a gap. Synthesized here as FY (10-K annual) minus the 3 preceding
  //     standalone quarters, guarded to a plausible ~9-12 month span so a
  //     sparse-history gap can't accidentally bridge unrelated quarters.
  function deriveQuarterlyWithQ4(series) {
    if (!Array.isArray(series)) return [];
    const isStandaloneQ = x => /^Q[1-4]$/.test(x.fp);
    const isThreeMonths = x => {
      if (!x.start || !x.end) return true; // no duration info to check — trust fp alone
      const days = (new Date(x.end) - new Date(x.start)) / 86400000;
      return days >= 60 && days <= 110;
    };
    const byEnd = {};
    series
      .filter(x => x.form === '10-Q' && isStandaloneQ(x) && isThreeMonths(x))
      .forEach(x => {
        if (!x.end) return;
        if (!(x.end in byEnd) || (x.filed || '') > (byEnd[x.end].filed || ''))
          byEnd[x.end] = x;
      });

    const annual = series.filter(x => x.form === '10-K' && x.fp === 'FY' && x.val != null && x.end);
    let sortedEnds = Object.keys(byEnd).sort();
    annual.forEach(a => {
      if (a.end in byEnd) return;
      const preceding = sortedEnds.filter(e => e < a.end).slice(-3);
      if (preceding.length !== 3) return;
      const spanDays = (new Date(a.end) - new Date(preceding[0])) / 86400000;
      if (spanDays < 250 || spanDays > 400) return;
      const q4Val = a.val - preceding.reduce((sum, e) => sum + byEnd[e].val, 0);
      byEnd[a.end] = { end: a.end, val: q4Val, filed: a.filed || '', fp: 'Q4', form: '10-Q', synthesized: true };
      sortedEnds = Object.keys(byEnd).sort();
    });

    return Object.values(byEnd).sort((a, b) => a.end > b.end ? 1 : -1);
  }

  // Collapse rows that landed on the same calendar-quarter label back to one
  // per label, keeping the last (most complete/most recently filed) value at
  // that label's original chronological position. Needed because
  // edgarDateToQLabel buckets by calendar month, not by the company's actual
  // fiscal quarter — a 52/53-week fiscal year (or a synthesized Q4 landing
  // right at a quarter boundary) can produce two distinct `end` dates that
  // both round to e.g. "Q4-25". Left alone, that duplicate label ends up as
  // a React list `key` (chart x-axis, momentum table) and triggers a
  // duplicate-key warning plus a collapsed/misrendered row.
  function _dedupeByQ(arr) {
    const byLabel = new Map();
    arr.forEach(x => byLabel.set(x.q, x));
    return Array.from(byLabel.values());
  }

  function buildForecasts(ratios, ticker, industry, fin) {
    const { lastY, lastQ, fcLabels, defaultLatestQ } = _quarterBoundaries();

    const histQuarters = [];
    const revQuarterly = deriveQuarterlyWithQ4(fin?.revenue?.series);
    if (revQuarterly.length) {
      revQuarterly
        .slice(-12)
        .forEach(q => {
          const label = edgarDateToQLabel(q.end) || q.fp;
          histQuarters.push({ q: label, v: +(q.val / 1e6).toFixed(0) });
        });
      histQuarters.splice(0, histQuarters.length, ..._dedupeByQ(histQuarters));
    }
    // If EDGAR gave fewer than 4 quarters, clear partials and synthesise a full 8-quarter series
    if (histQuarters.length < 4) {
      histQuarters.length = 0; // discard any partial EDGAR entries to avoid mixed series
      const annualM = Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 1000;
      const qBase   = annualM / 4;
      const qp      = Number.isFinite(ratios.revP) ? ratios.revP / 1e6 / 4 : qBase;
      const labels  = syntheticQuarters(lastY, lastQ);
      for (let i = 0; i < 8; i++) {
        const frac = i / 7;
        histQuarters.push({ q: labels[i], v: +(qp + (qBase - qp) * frac).toFixed(0) });
      }
    }
    const lastV   = histQuarters.length ? histQuarters[histQuarters.length - 1].v : 1000;
    const trend   = ratios.revGrowth ?? 0;
    const qGrowth = Math.pow(1 + trend, 0.25) - 1;
    const revVolatility = _qoqVolatility(histQuarters);
    const revMonteCarlo = _monteCarloRevenue(lastV, qGrowth, revVolatility, fcLabels.length);
    const fcastQ  = fcLabels.map((q, i) => {
      const base = +(lastV * Math.pow(1 + qGrowth, i + 1)).toFixed(0);
      const mcQ  = revMonteCarlo.byQuarter[i];
      return { q, base, lo: +mcQ.p10.toFixed(0), hi: +mcQ.p90.toFixed(0) };
    });

    const histMargins = [];
    if (fin?.cogs?.series && fin?.revenue?.series) {
      const revQ  = deriveQuarterlyWithQ4(fin.revenue.series);
      const cogsQ = deriveQuarterlyWithQ4(fin.cogs.series);
      const revMap = {};
      revQ.forEach(x => { revMap[x.end] = x.val; });
      cogsQ
        .filter(c => revMap[c.end] != null)
        .slice(-12)
        .forEach(c => {
          const rv = revMap[c.end];
          const gm = rv > 0 ? (1 - c.val / rv) * 100 : null;
          if (gm != null && gm > 0 && gm < 100)
            histMargins.push({ q: edgarDateToQLabel(c.end) || c.end.slice(0, 7), v: +gm.toFixed(1) });
        });
      histMargins.splice(0, histMargins.length, ..._dedupeByQ(histMargins));
    }
    // Fallback: use GrossProfit series directly if COGS-based matching gave < 4 quarters
    if (histMargins.length < 4 && fin?.grossProfit?.series && fin?.revenue?.series) {
      histMargins.length = 0;
      const revQ2 = deriveQuarterlyWithQ4(fin.revenue.series);
      const gpQ   = deriveQuarterlyWithQ4(fin.grossProfit.series);
      const revMap2 = {};
      revQ2.forEach(x => { revMap2[x.end] = x.val; });
      gpQ
        .filter(p => revMap2[p.end] != null)
        .slice(-12)
        .forEach(p => {
          const rv = revMap2[p.end];
          const gm = rv > 0 ? (p.val / rv) * 100 : null;
          if (gm != null && gm > 0 && gm < 100)
            histMargins.push({ q: edgarDateToQLabel(p.end) || p.end.slice(0, 7), v: +gm.toFixed(1) });
        });
      histMargins.splice(0, histMargins.length, ..._dedupeByQ(histMargins));
    }
    if (histMargins.length < 4) {
      // Clear any partial EDGAR entries to avoid a mixed EDGAR+synthetic series
      histMargins.length = 0;
      const gm = Number.isFinite(ratios.grossMargin) ? ratios.grossMargin * 100 : 40;
      const labels = syntheticQuarters(lastY, lastQ);
      for (let i = 0; i < 8; i++)
        histMargins.push({ q: labels[i], v: +(gm - (7 - i) * 0.1).toFixed(1) });
    }
    const rawGM  = histMargins[histMargins.length - 1]?.v;
    const lastGM = Number.isFinite(rawGM) ? rawGM : 40;
    const fcastGM = fcLabels.map((q, i) => ({
      q,
      base: +(lastGM + i * 0.2).toFixed(1),
      lo:   +(lastGM + i * 0.2 - 2).toFixed(1),
      hi:   +(lastGM + i * 0.2 + 2.5).toFixed(1),
    }));

    // ── Rolling 8-quarter sentiment — QoQ revenue momentum proxy
    const sentQuarterly = [];
    if (histQuarters.length >= 2) {
      // Use up to 8 QoQ pairs from the available history
      const src = histQuarters.slice(-9);
      for (let i = 1; i < src.length; i++) {
        const prev = src[i - 1].v, curr = src[i].v;
        const qoq  = prev > 0 ? (curr - prev) / prev : 0;
        const score = Math.max(-25, Math.min(25, Math.round(qoq * 100)));
        const hedge = +(Math.max(0.05, 0.26 - i * 0.025)).toFixed(2);
        sentQuarterly.push({ q: src[i].q, score, hedge });
      }
    } else {
      // Pure synthetic — 8 quarters chronological ending at last completed quarter
      const annG   = ratios.revGrowth ?? 0;
      const qG     = Math.pow(1 + annG, 0.25) - 1;
      const labels = syntheticQuarters(lastY, lastQ);
      for (let i = 0; i < 8; i++) {
        const score = Math.max(-25, Math.min(25, Math.round(qG * 100) + (i < 4 ? -5 : 3)));
        sentQuarterly.push({ q: labels[i], score, hedge: +(Math.max(0.05, 0.26 - i * 0.025)).toFixed(2) });
      }
    }
    const latestSent = sentQuarterly[sentQuarterly.length - 1]?.score ?? 0;
    const sentTrend  = latestSent > 5 ? 'IMPROVING' : latestSent < -5 ? 'DETERIORATING' : 'STABLE';
    const hedgeLast  = sentQuarterly[sentQuarterly.length - 1]?.hedge ?? 0.10;
    const hedgePrev  = sentQuarterly[sentQuarterly.length - 3]?.hedge ?? hedgeLast;
    const hedgeTrend = hedgeLast < hedgePrev ? `↓ to ${(hedgeLast * 100).toFixed(0)}%` : `↑ to ${(hedgeLast * 100).toFixed(0)}%`;

    // ── Synthetic analyst KPI series (overridden in app.jsx with MCP real data) ─
    const annualM = Number.isFinite(ratios.rev) ? ratios.rev / 1e6 : 1000;
    const qRevM   = annualM / 4;
    const labels8 = syntheticQuarters(lastY, lastQ);

    const _synth = (base8fn, trend8 = 0, digits = 0) => {
      const hist = labels8.map((q, i) => ({ q, v: +base8fn(i).toFixed(digits) }));
      const lastV8 = hist[hist.length - 1].v;
      return {
        history:  hist,
        forecast: fcLabels.map((q, i) => {
          const base = +(lastV8 + trend8 * (i + 1)).toFixed(digits);
          const pad  = Math.abs(lastV8) * 0.1 || 0.1;
          return { q, base, lo: +(base - pad).toFixed(digits), hi: +(base + pad).toFixed(digits) };
        }),
      };
    };

    // Net Income: 12% net margin, slight ramp
    const niBase = i => qRevM * 0.12 * (0.88 + i * 0.03);
    const niTrend = qRevM * 0.12 * 0.03;
    const synthNI = _synth(niBase, niTrend, 0);

    // EPS: NI ($M) / ~435M shares = $/share
    const epsBase = i => niBase(i) / 435;
    const synthEPS = _synth(epsBase, niTrend / 435, 2);

    // FCF: 16% FCF margin
    const fcfBase = i => qRevM * 0.16 * (0.85 + i * 0.025);
    const synthFCF = _synth(fcfBase, qRevM * 0.16 * 0.025, 0);

    // EBITDA: 28% EBITDA margin
    const ebitdaBase = i => qRevM * 0.28 * (0.90 + i * 0.02);
    const synthEBITDA = _synth(ebitdaBase, qRevM * 0.28 * 0.02, 0);

    // Operating Margin: 15%
    const omLast = 15.0;
    const synthOM = {
      history: labels8.map((q, i) => ({ q, v: +(omLast * (0.88 + i * 0.018)).toFixed(1) })),
      forecast: fcLabels.map((q, i) => ({ q, base: +(omLast + 0.1 * (i + 1)).toFixed(1), lo: +(omLast - 2).toFixed(1), hi: +(omLast + 2.5).toFixed(1) })),
    };

    const fred = FRED_BY_INDUSTRY[industry] || FRED_BY_INDUSTRY['Generic'];
    return {
      revenue:   { history: histQuarters, forecast: fcastQ, monteCarlo: {
        probDecline: revMonteCarlo.probDecline,
        volatilityPct: +(revMonteCarlo.volatility * 100).toFixed(1),
        nSims: revMonteCarlo.nSims,
      } },
      margin:    { history: histMargins,  forecast: fcastGM },
      eps:       synthEPS,
      netIncome: synthNI,
      fcf:       synthFCF,
      ebitda:    synthEBITDA,
      opMargin:  synthOM,
      fred,
      sentiment: {
        score: latestSent,
        trend: sentTrend,
        hedge_ratio_trend: hedgeTrend,
        latest_quarter: sentQuarterly[sentQuarterly.length - 1]?.q ?? defaultLatestQ,
        quarterly: sentQuarterly,
      },
      mscore: {
        m: ratios.mscore ?? -2.5,
        band: ratios.mscore!=null ? (ratios.mscore>-1.78?'ELEVATED':ratios.mscore>-2.22?'GRAY ZONE':'NORMAL') : 'NORMAL',
        key_driver: ratios.dsri!=null&&ratios.dsri>1.15 ? 'DSRI (receivables quality)' : ratios.tata!=null&&ratios.tata>0.04 ? 'TATA (accrual quality)' : 'SGI (sales growth)',
        thresholds: { red:-1.78, amber:-2.22 },
        defaulted: ['GMI','AQI','DEPI','SGAI','LVGI'],
        vars: { DSRI: ratios.dsri??1.0, GMI:1.0, AQI:1.0, SGI:ratios.sgi??1.0, DEPI:1.0, SGAI:1.0, LVGI:1.0, TATA:ratios.tata??0.0 },
      },
      zscore: {
        z: ratios.zscore ?? 1.8,
        band: ratios.zscore!=null ? (ratios.zscore<=1.1?'DISTRESS':ratios.zscore<=2.6?'GRAY ZONE':'SAFE') : 'GRAY ZONE',
        key_driver: ratios.workingCapital!=null&&ratios.assets&&(ratios.workingCapital/ratios.assets)<0 ? 'X1 (working capital deficit)' : ratios.stockholdersEquity!=null&&ratios.stockholdersEquity<0 ? 'X4 (negative book equity)' : 'X3 (operating profitability)',
        thresholds: { distress:1.1, grey:2.6 },
      },
    };
  }

  // ── Build Entity ─────────────────────────────────────────────
  function buildEntity(ticker, fin, industry) {
    return {
      name: fin?.entity || ticker,
      ticker: ticker.toUpperCase(),
      industry,
      focus: industry,
      period: (() => { const y = new Date().getFullYear(); return `Q1 ${y-4} — Q4 ${y-2}`; })(),
      periodBegin: (() => { const now = new Date(); const q = Math.ceil((now.getMonth()+1)/3); return `Q${q} ${now.getFullYear()}`; })(),
      periodEnd: (() => { const y = new Date().getFullYear(); return `Q4 ${y}`; })(),
      auditor: 'Independent Auditor',
      auditor_opinion: 'Unqualified',
      fy_close: '2024-12-31',
      peers: [],
    };
  }

  // ── Build Closure & Loop ─────────────────────────────────────
  function buildClosure(risks) {
    const red = risks.filter(r=>r.rag==='R').length;
    const grn = risks.filter(r=>r.rag==='G').length;
    return { risks_closed:grn, risks_reduced:risks.length-red-grn, risks_unchanged:red,
             projected_total_risk_reduction_pct:Math.round(15+grn*3), evidence_artifacts:40+risks.length*2,
             rerun_recommended:risks.filter(r=>r.velocity>=3).map(r=>r.id) };
  }
  // Stage 6. Everything here is derived from the register and, when there are prior completed runs,
  // measured against them. `history` is the /history/runs/{ticker}/risk-trend payload:
  // { risks: { [risk_id]: [{ score, run_at }, ...] } } (oldest first, current run NOT included).
  // Nothing is assumed: with no prior run the comparison fields are null and the basis says so.
  const _RAG_RANK = { G: 0, A: 1, R: 2 };
  const _shortName = r => String(r.name || r.id || '').split('—')[0].trim();
  function buildLoop(risks, history) {
    risks = risks || [];
    const reds = risks.filter(r => r.rag === 'R'), ambers = risks.filter(r => r.rag === 'A'), greens = risks.filter(r => r.rag === 'G');
    const impact = +(12.5 + reds.length * 1.0 + risks.filter(r => r.velocity >= 2).length * 0.375).toFixed(1);
    const series = (history && history.risks) || {};

    let runs = 0, priorSum = 0, curSum = 0, matched = 0, improved = 0, worsened = 0, steady = 0, newRisks = 0;
    const movers = [], priorScores = {};
    for (const r of risks) {
      const pts = (series[r.id] || []).map(p => p && p.score).filter(Number.isFinite);
      if (!pts.length || !Number.isFinite(r.score)) { newRisks++; continue; }
      runs = Math.max(runs, pts.length);
      const prev = pts[pts.length - 1], delta = +(r.score - prev).toFixed(2);
      const fromRag = ragOf(prev), toRag = r.rag || ragOf(r.score);
      const crossed = fromRag !== toRag;
      matched++; priorSum += prev; curSum += r.score; priorScores[r.id] = prev;
      if (delta >= 0.5) worsened++; else if (delta <= -0.5) improved++; else steady++;
      if (crossed || Math.abs(delta) >= 0.5) {
        movers.push({ id: r.id, name: _shortName(r), from_score: prev, to_score: r.score, delta,
                      from_rag: fromRag, to_rag: toRag, crossed, material: crossed || Math.abs(delta) >= 2.0 });
      }
    }
    const currentIds = new Set(risks.map(r => r.id));
    const noLonger = Object.keys(series).filter(id => !currentIds.has(id) && (series[id] || []).length).length;
    movers.sort((x, y) => (y.crossed - x.crossed) || Math.abs(y.delta) - Math.abs(x.delta));
    const hasPrior = matched > 0;
    const reduction = hasPrior && priorSum > 0 ? Math.round((priorSum - curSum) / priorSum * 100) : null;
    const worseningBand = movers.some(m => m.crossed && _RAG_RANK[m.to_rag] > _RAG_RANK[m.from_rag]);

    // Cadence follows the state of the register, not a constant.
    let days, why;
    if (reds.some(r => r.velocity >= 3) || worseningBand) { days = 7;  why = worseningBand ? 'a risk moved into a worse band since the last loop' : 'a Red risk has velocity 3'; }
    else if (reds.length)                                  { days = 14; why = `${reds.length} Red risk${reds.length > 1 ? 's' : ''} open`; }
    else if (ambers.length)                                { days = 30; why = 'no Red risks; Amber risks remain'; }
    else                                                   { days = 90; why = 'all risks Green'; }

    const worseningNames = movers.filter(m => m.delta > 0).slice(0, 3).map(m => m.name);
    const velocityNames = risks.filter(r => r.velocity >= 3).map(_shortName);
    const focus = [...new Set([...worseningNames, ...velocityNames])].slice(0, 4);

    const lessons = movers.slice(0, 3).map(m =>
      `${m.name} ${m.delta > 0 ? 'rose' : 'fell'} ${m.from_score} → ${m.to_score}` +
      (m.crossed ? ` (${m.from_rag} → ${m.to_rag})` : '') + ' since the previous loop.');
    if (newRisks && hasPrior) lessons.push(`${newRisks} risk${newRisks > 1 ? 's' : ''} assessed for the first time this loop.`);
    if (noLonger) lessons.push(`${noLonger} previously-scored risk${noLonger > 1 ? 's are' : ' is'} no longer assessed (evidence withdrawn or below threshold).`);
    if (!hasPrior) lessons.push('First loop for this company — no earlier run to compare against; changes will be measured from the next loop.');
    if (velocityNames.length) lessons.push(`${velocityNames.length} risk${velocityNames.length > 1 ? 's' : ''} carry velocity 3 (${velocityNames.slice(0, 3).join('; ')}) — review on the short cycle.`);

    return { loop_health: impact >= 17.5 ? 'R' : impact >= 12.5 ? 'A' : 'G', audit_impact_score: Math.min(25, impact),
             risk_reduction_pct: reduction,
             maps_open: risks.length - greens.length, risks_closed: greens.length,
             next_trigger_days: days, next_trigger_reason: why,
             next_cycle_focus: `Re-test ${focus.join('; ') || 'top velocity risks'}`,
             lessons_learned: lessons,
             calibration_basis: hasPrior ? `measured against ${runs} prior run${runs > 1 ? 's' : ''}` : 'first run — nothing to compare against',
             vs_prior: { has_prior: hasPrior, runs, matched, new_risks: newRisks, no_longer_assessed: noLonger, improved, worsened, steady,
                         avg_score_delta: hasPrior ? +((curSum - priorSum) / matched).toFixed(2) : null,
                         total_prior: hasPrior ? +priorSum.toFixed(1) : null, total_current: hasPrior ? +curSum.toFixed(1) : null,
                         movers: movers.slice(0, 8), prior_scores: priorScores } };
  }

  // ── Risk Flow metadata ─────────────────────────────────────
  const CATEGORY_IMPACTS = {
    'Revenue':             ['Revenue Recognition', 'Sales Operations', 'Customer Relationships', 'Investor Relations'],
    'Operational':         ['Product Development', 'Manufacturing', 'Supply Chain', 'Operations'],
    'Financial Reporting': ['Finance', 'Accounting', 'External Reporting', 'Investor Relations'],
    'Supply':              ['Supply Chain', 'Procurement', 'Manufacturing', 'Operations'],
    'Cybersecurity':       ['Information Technology', 'Legal & Compliance', 'Customer Trust', 'Operations'],
    'Trade Compliance':    ['Legal & Compliance', 'Sales Operations', 'Finance', 'Government Relations'],
    'ESG':                 ['Corporate Governance', 'Investor Relations', 'Operations', 'Legal & Compliance'],
    'Compliance':          ['Legal & Compliance', 'Government Relations', 'Finance', 'Operations'],
    'Legal':               ['Legal & Compliance', 'Finance', 'Operations', 'Customer Relationships'],
    'Liquidity':           ['Finance', 'Treasury', 'Investor Relations', 'Operations'],
    'Governance':          ['Corporate Governance', 'Investor Relations', 'Legal & Compliance', 'Operations'],
    'Audit Oversight':     ['External Reporting', 'Corporate Governance', 'Finance', 'Investor Relations'],
  };
  const DEFAULT_IMPACTS = ['Operations', 'Finance', 'Legal & Compliance', 'Customer Relationships'];

  function buildRiskFlow(risks, industry, maps) {
    const cadenceFor = vel => {
      if (vel >= 3) return ['T+7d',  'T+21d', 'T+45d', 'T+75d'];
      if (vel >= 2) return ['T+14d', 'T+45d', 'T+75d'];
      if (vel >= 1) return ['T+21d', 'T+60d', 'T+90d'];
      if (vel < 0)  return ['T+60d', 'T+90d'];
      return ['T+45d', 'T+90d'];
    };
    const flow = {};
    risks.forEach(r => {
      const t = CATALOG_BY_ID[r.id];
      flow[r.id] = {
        impacts:  CATEGORY_IMPACTS[r.category] || DEFAULT_IMPACTS,
        controls: (t?.controls || []).map(name => ({ name, ce: r.ce })),
        audits:   (maps || []).filter(m => m.linked_risk === r.id).map(m => m.id),
        cadence:  cadenceFor(r.velocity ?? 0),
      };
    });
    return flow;
  }

  // ── Recompute everything derived from the risk set ───────────
  // buildProfile() derives these once, from whatever risks existed at that
  // moment. Once evidence from 8-Ks / proxy / comment letters / signals has
  // been scored, the final risk set differs, so each dependent artefact is
  // rebuilt from it — otherwise objectives, MAPs, scenarios, the grey-swan
  // cascade, risk flow, personas and the loop view silently describe an
  // earlier register than the one on screen.
  function refreshForRisks(profile, risks, ticker, industryLabel, swanContext) {
    const ctx = swanContext || profile?.swanContext || null;
    const industry = normalizeIndustry(industryLabel || profile?.entity?.focus || 'Generic');
    const ratios = profile.ratios || {};
    const objectives = buildObjectives(risks, industry);
    const maps = buildMAPs(risks, objectives);
    const scenarios = applyFittedProbabilities(buildScenarios(risks, ratios, ticker, industry), ctx?.fitted);
    allocateRiskDollarExposure(risks, scenarios);
    return {
      ...profile, risks, objectives, maps, scenarios,
      closure: buildClosure(risks), loop: buildLoop(risks),
      riskFlow: buildRiskFlow(risks, industry, maps),
      personas: buildPersonas(risks, ticker),
      greySwan: (() => { const g = applyFittedEvents(buildGreySwan(risks, ratios, ticker, industry, ctx), ctx?.events); if (g && g.alternatives) g.alternatives.forEach(a => applyFittedEvents(a, ctx?.events)); return g; })(),
      eventProbabilities: ctx?.events || null,
      swanContext: ctx,
      reverseStress: buildReverseStressTest(risks, ratios, ticker, industry),
      governanceScenario: buildGovernanceScenario(risks, ratios, ticker, industry),
      multiFactorStress: buildMultiFactorStress(risks, ratios, ticker, industry),
      earlyWarning: buildEarlyWarningIndicator(risks, ratios, profile.forecasts, industry),
    };
  }

  // ── Main: buildProfile ───────────────────────────────────────
  // ── Per-risk dollar exposure ────────────────────────────────
  // Allocates the Bear scenario's modeled revenue-at-risk (revenue_at_risk_m,
  // already computed in buildScenarios) across individual risks, weighted by
  // each risk's current score and velocity. This exists so Board/CFO persona
  // briefs (and the risk register itself) can cite a defensible $ figure per
  // risk instead of an AI inventing one — allocations sum exactly to the
  // Bear scenario's own total, so it's a proportional breakdown of an
  // existing model output, not an independent estimate.
  function allocateRiskDollarExposure(risks, scenarios) {
    const bear = (scenarios || []).find(s => s.id === 'bear');
    const total = bear?.revenue_at_risk_m;
    if (!risks?.length) return risks;
    if (total == null) {
      risks.forEach(r => { r.dollarExposureM = null; });
      return risks;
    }
    // velocity ranges -1..3 (see velOf) — modulates the score-based weight by
    // roughly -10% to +30% so a fast-worsening risk carries a larger share of
    // the allocation without letting velocity alone dominate over score.
    const weight = r => Math.max(r.score || 0.5, 0.5) * (1 + (r.velocity || 0) * 0.10);
    const weights = risks.map(weight);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    risks.forEach((r, i) => {
      r.dollarExposureM = totalWeight > 0 ? Math.round(total * (weights[i] / totalWeight)) : 0;
    });
    return risks;
  }

  // ── FAIR override application (post-hoc, optional) ──────────────────────
  // buildMAPs()'s reduction_pct is a template constant — a reasonable
  // industry-pattern default per risk type, same status as every other
  // TEMPLATES-sourced field. Once a MAP has a real FAIR control-ROI run
  // (fair_tool.control_roi's ale_reduction_pct — see project/agentic-tools/
  // fair_endpoints.py POST /fair/control-roi, run from the Risk
  // Quantification screen), that real, computed number should win over the
  // template guess.
  //
  // Deliberately a separate, optional, PURE post-processing step rather
  // than an async FAIR fetch threaded into buildMAPs/buildProfile:
  // buildProfile's entire pipeline is synchronous by design (it runs
  // against already-fetched financial data in one pass), and a FAIR run is
  // a deliberate, on-demand action a reviewer takes, not something that
  // should block or silently re-run a MAP's construction. Call this after
  // buildProfile() once you have FAIR data, same as allocateRiskDollarExposure
  // is applied as a second pass over buildScenarios' output today.
  //
  // fairByRisk: { [linked_risk_id]: { reduction_pct } } — look these up via
  // MCP.fairAleSummary()/MCP.fairControlRoi() (resource_type "risk",
  // resource_ref matching a MAP's linked_risk) and pass in whatever's been
  // computed so far; a risk with no entry keeps its template default
  // untouched, and the function no-ops entirely when nothing was found.
  function applyFairOverridesToMaps(maps, fairByRisk) {
    if (!fairByRisk || !Object.keys(fairByRisk).length) return maps;
    return maps.map(m => {
      const o = fairByRisk[m.linked_risk];
      if (!o || o.reduction_pct == null) return m;
      return { ...m, reduction_pct: o.reduction_pct, reduction_pct_source: 'fair' };
    });
  }

  function buildProfile(ticker, fin, sic, industryHint) {
    const industryLabel = industryHint || sic2industry(sic) || 'Generic';
    const industry = normalizeIndustry(industryLabel);
    const ratios   = computeRatios(fin);
    const { risks, notAssessed } = buildRisks(ratios);
    const objectives = buildObjectives(risks, industry);
    const maps     = buildMAPs(risks, objectives);
    const scenarios  = buildScenarios(risks, ratios, ticker, industry);
    allocateRiskDollarExposure(risks, scenarios);
    const greySwan   = buildGreySwan(risks, ratios, ticker, industry);
    const reverseStress      = buildReverseStressTest(risks, ratios, ticker, industry);
    const historicalAnalogs  = buildHistoricalAnalogs(ratios, ticker, industry);
    const governanceScenario = buildGovernanceScenario(risks, ratios, ticker, industry);
    const personas   = buildPersonas(risks, ticker);
    const forecasts  = buildForecasts(ratios, ticker, industry, fin);
    const signals    = buildSignals(ratios, ticker, industry);
    const closure    = buildClosure(risks);
    const loop       = buildLoop(risks);
    const entity     = buildEntity(ticker, fin, industryLabel);
    const eventTemplates = window.MOCK?.eventTemplates || [];
    const varCvar          = buildVarCvar(ratios, forecasts, ticker);
    const sensitivity       = buildSensitivity(ratios, ticker, industry);
    const multiFactorStress = buildMultiFactorStress(risks, ratios, ticker, industry);
    const liquidityRunway   = buildLiquidityRunway(ratios, ticker);
    const earlyWarning      = buildEarlyWarningIndicator(risks, ratios, forecasts, industry);
    return { entity, signals, risks, notAssessed, objectives, maps, closure, loop,
             eventTemplates, forecasts, scenarios, greySwan, ratios,
             reverseStress, historicalAnalogs, governanceScenario,
             riskFlow: buildRiskFlow(risks, industry, maps),
             personas, fred:forecasts.fred,
             varCvar, sensitivity, multiFactorStress, liquidityRunway, earlyWarning };
  }

  return { buildProfile, buildLoop, computeRatios, sic2industry, normalizeIndustry, quarterBoundaries: _quarterBoundaries,
           buildVarCvar, buildSensitivity, buildMultiFactorStress, buildLiquidityRunway, buildEarlyWarningIndicator,
           buildGreySwan, mergeCrisisReplay, gsPrecedentFor, buildScenarios, allocateRiskDollarExposure, applyFairOverridesToMaps,
           buildObjectives, buildMAPs,
           // evidence-scored taxonomy
           CATALOG, CATALOG_BY_ID, scoreRow, scoreTaxonomy, ratioEvidence, peerEvidence, buildRisks, ev, narrativeFromEvidence,
           BASE_LIKELIHOOD, CATEGORY_IMPACT, ragOf, RAG_RED, RAG_AMBER, refreshForRisks };

})();
