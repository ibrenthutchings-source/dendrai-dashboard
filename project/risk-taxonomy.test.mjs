// Run: node risk-taxonomy.test.mjs
// Parity of risk-engine.js's evidence scorer with agentic-tools/risk_taxonomy.py,
// plus the 8-K -> CEM mapping in mcp-data.js. Loads the IIFE modules into a
// window shim, so no build is needed.
import fs from "node:fs";
import assert from "node:assert/strict";

globalThis.window = globalThis;
for (const f of ["risk-engine.js", "mcp-data.js"]) (0, eval)(fs.readFileSync(new URL(`./${f}`, import.meta.url), "utf8"));
const R = window.RISK_ENGINE, M = window.MCP;

// ── Parity with Python (expected values produced by risk_taxonomy.score_taxonomy
//    for the same inputs — see test_risk_taxonomy.py) ──────────────────────
const ratios = {
  tata: 0.08, dsri: 1.3, cashRatio: 0.03, fcfMargin: -0.2, revGrowth: -0.07,
  grossMargin: 0.30, grossMarginPrev: 0.35, niMargin: -0.02, sgi: 1.6,
  wcToAssets: -0.1, equityToLiabilities: 0.2, lvgi: 1.3, mscoreVal: -1.5, zscoreVal: 0.9,
};
const { risks, notAssessed } = R.buildRisks(ratios);
const got = Object.fromEntries(risks.map(r => [r.id, [r.score, r.base, r.velocity, r.rag]]));
const want = {
  "TX-FRQ": [8.0, 4.0, 3, "G"], "TX-LIQ": [25.0, 25.0, 0, "R"], "TX-PRF": [13.6, 8.8, 3, "A"],
  "TX-REV": [11.2, 4.0, 3, "A"], "TX-CAP": [10.4, 7.2, 2, "A"],
};
assert.deepEqual(got, want, "JS scorer must match the Python scorer");
assert.equal(notAssessed.length, R.CATALOG.length - risks.length);

// ── no evidence -> Not assessed, never a default score ─────────────────────
const empty = R.buildRisks({});
assert.equal(empty.risks.length, 0);
assert.equal(empty.notAssessed.length, R.CATALOG.length);

// ── floor:'R' evidence forces Red ──────────────────────────────────────────
{
  const e = R.ev("SEC 8-K", "bankruptcy", 0.1, { trend: true });
  e.floor = "R";
  const sc = R.scoreTaxonomy([{ "TX-LIQ": [e] }]);
  assert.equal(sc.risks[0].score, 15);
  assert.equal(sc.risks[0].rag, "R");
}

// ── every catalog category has a real impact + audit-response text ─────────
for (const c of R.CATALOG) {
  assert(R.CATEGORY_IMPACT[c.category], `${c.id}: category ${c.category} needs an impact`);
  for (const k of ["obj", "controls", "mapFinding", "mapAction", "mapOwner", "mapSuccessCriteria"]) assert(c[k], `${c.id}.${k}`);
}

// ── profile derived from the final risk set ────────────────────────────────
{
  const base = R.buildProfile("T", null, null, "Generic");
  assert.equal(base.risks.length, 0);
  const p = R.refreshForRisks(base, risks, "T", "Generic");
  assert.equal(p.risks.length, 5);
  assert(p.objectives.length > 0 && p.maps.length === p.objectives.length);
  assert.equal(p.objectives[0].linked_risk, "TX-LIQ");
}

// ── 8-K -> CEM: mapped / review shown, ignored hidden, P1 never capped out ──
{
  const mk = (acc, date, status, severity, routes, extra = {}) => ({
    accession_number: acc, date, item_descriptions: { "4.01": "Changes in Registrant's Certifying Accountant" },
    risk_routing: { status, severity, routes, weight: 1, flags: [], ignored: [], review: [], ...extra },
  });
  const events = [
    mk("A-1", "2026-11-01", "mapped", "P1", [{ item: "4.01", tx: "TX-AUD", points: 3.0, rationale: "Auditor change with adverse indicator(s): resigned" }]),
    mk("A-2", "2026-10-01", "ignored", null, [], { ignored: [{ item: "7.01", reason: "Regulation FD disclosure — informational" }] }),
    mk("A-3", "2026-09-01", "review", null, [], { review: [{ item: "8.01", reason: "Other Events — reviewer to confirm" }] }),
  ];
  const cem = M.map8kToCemEvents({ events });
  assert.deepEqual(cem.map(e => e.mappingStatus).sort(), ["mapped", "review"]);
  const m = cem.find(e => e.mappingStatus === "mapped");
  assert.equal(m.severity, "P1");
  assert.equal(m.routing[0].name, "Audit Oversight & Internal Control");
  assert(cem.find(e => e.mappingStatus === "review").needsReview);

  // 30 P3 filings must not push the lone P1 out of the 20-event display cap
  const many = Array.from({ length: 30 }, (_, i) =>
    mk(`B-${i}`, `2026-0${1 + (i % 9)}-15`, "mapped", "P3", [{ item: "1.01", tx: "TX-STR", points: 0.3, rationale: "New material agreement" }]));
  const capped = M.map8kToCemEvents({ events: [...many, events[0]] });
  assert(capped.length <= 20 && capped.some(e => e.severity === "P1"));
}

// ── taxonomy evidence from the backend: matched by id, not by array index ──
{
  const ev = M.taxonomyEvidenceFromMcp({ risks: [
    { id: "TX-LIQ", assessed: true, evidence: [{ source: "XBRL", label: "x", points: 1, trend: false }] },
    { id: "TX-FRQ", assessed: false, evidence: [] },
    { id: "R-01", assessed: true, evidence: [{ source: "x", label: "legacy", points: 9 }] },
  ] });
  assert.deepEqual(Object.keys(ev), ["TX-LIQ"]);
}

// ── trend lines: real run history when it exists, evidence line otherwise ───
{
  const risk = { id: "TX-LIQ", score: 20, hist: [10, 15, 20] };
  const withRuns = M.withRunHistory(risk, [{ score: 8 }, { score: 12 }, { score: 16 }]);
  assert.deepEqual(withRuns.hist, [8, 12, 16, 20]);
  assert.equal(withRuns.histSource, "runs");
  assert.equal(withRuns.histRuns, 3);
  const none = M.withRunHistory(risk, undefined);
  assert.deepEqual(none.hist, [10, 15, 20]);
  assert.equal(none.histSource, "evidence");
  assert.equal(M.withRunHistory(risk, Array.from({ length: 9 }, (_, i) => ({ score: i + 1 }))).hist.length, 6);
}

console.log("risk-taxonomy tests passed");

// ── SIC-peer comparison evidence ─────────────────────────────────────────────
{
  const peers = [
    { gross_margin: 0.50, revenue_growth: 0.30, m_score: -2.6, z_score: 2.1 },
    { gross_margin: 0.35, revenue_growth: 0.00, m_score: -2.7, z_score: 1.7 },
    { gross_margin: 0.68, revenue_growth: 0.24, m_score: -2.6, z_score: 1.7 },
    { gross_margin: 0.45, revenue_growth: 0.10, m_score: -2.5, z_score: 1.9 },
  ];
  const strong = R.peerEvidence({ grossMargin: 0.71, revGrowth: 0.65, mscore: -1.15, zscore: 12.85 }, peers);
  assert.equal(strong.n, 4);
  const pts = (id) => strong.evidence[id][0].points;
  assert.equal(pts("TX-PRF"), -0.2);      // gross margin well above the peer median
  assert.equal(pts("TX-REV"), -0.2);      // growth well above the peer median
  assert.equal(pts("TX-FRQ"), 0);         // M-score is display-only (not scored) since 2026-12-16
  assert.equal(pts("TX-LIQ"), -0.2);      // Z'' far above peers
  assert(strong.evidence["TX-PRF"][0].label.includes("SIC peers median"));

  const weak = R.peerEvidence({ grossMargin: 0.30, revGrowth: -0.12, mscore: -2.6, zscore: 0.2 }, peers);
  assert.equal(weak.evidence["TX-PRF"][0].points, 0.8);
  assert.equal(weak.evidence["TX-REV"][0].points, 0.8);
  assert.equal(weak.evidence["TX-LIQ"][0].points, 0.5);
  assert.equal(weak.evidence["TX-FRQ"][0].points, 0.0);

  // fewer than 3 peers with a metric -> no comparison for it (never a default)
  assert.deepEqual(R.peerEvidence({ grossMargin: 0.3 }, peers.slice(0, 2)).evidence, {});
  assert.deepEqual(R.peerEvidence({}, peers).evidence, {});
  assert.deepEqual(R.peerEvidence({ grossMargin: 0.3 }, null).evidence, {});
}
console.log("peer-evidence tests passed");

// ── replayApi: a scheduled run's snapshot answers the loop's collection calls ──
{
  const snap = { payloads: { full_analysis: { _db_id: 7, ticker: "NVDA" }, eight_k: { events: [] }, peers: { peers: [] } },
                 errors: [{ source: "proxy", message: "EDGAR timed out" }] };
  window.MCP = { ...window.MCP };   // replayApi spreads the live MCP object
  const api = M.replayApi(snap);
  assert.equal((await api.fetchFullAnalysis("NVDA"))._db_id, 7, "full analysis answered from the snapshot");
  assert.deepEqual(await api.fetch8kEvents("NVDA"), { events: [] });
  await assert.rejects(api.fetchProxyData("NVDA"), /DEF 14A was not collected.*EDGAR timed out/, "a failed source rejects with its recorded reason");
  await assert.rejects(api.fetchCommentLetters("NVDA"), /SEC comment letters was not collected/, "an absent source rejects too");
  assert.equal(typeof api.mapRssSignals, "function", "non-collection helpers (mappers, history) stay real");
  assert.equal(typeof api.fetchRiskHistory, "function");
  console.log("replayApi tests passed");
}

// ── Grey Swan: the tail event is chosen from the evidence, deterministically ───────
{
  const ev = (points, label = "test evidence") => ({ source: "test", label, points, trend: false });
  const gs = (maps, industry = "Generic") => R.buildGreySwan(R.scoreTaxonomy([maps]).risks, { rev: 5e9 }, "TST", industry);

  const cyber = gs({ "TX-CYB": [ev(1.2, "Item 1C incident"), ev(0.8)], "TX-OPS": [ev(0.4)], "TX-LIQ": [ev(0.1)] });
  assert.match(cyber.name, /ransomware/i, "cyber evidence selects the ransomware event");
  assert.equal(cyber.risk_id, "TX-CYB", "anchor is the highest-scoring risk the event hits");
  assert.equal(cyber.selection.basis, "evidence");
  assert.ok(cyber.selection.drivers.some(d => d.label === "Item 1C incident"), "the driving evidence is cited");

  const trade = gs({ "TX-TRD": [ev(1.5, "Export controls")], "TX-REG": [ev(0.6)], "TX-CYB": [ev(0.2)] }, "Semiconductors");
  assert.match(trade.name, /export controls/i, "trade evidence selects the export-control event for a semiconductor issuer");

  const fin = gs({ "TX-FRQ": [ev(1.4)], "TX-AUD": [ev(1.0)], "TX-GOV": [ev(0.5)] }, "Retail & Consumer");
  assert.match(fin.name, /restatement/i);

  // deterministic and independent of the anchor's id
  const maps = { "TX-LIQ": [ev(1.0)], "TX-CAP": [ev(0.7)] };
  assert.equal(gs(maps).name, gs(maps).name);
  assert.match(gs(maps).name, /funding-market freeze/i);

  // no adverse evidence anywhere -> documented default, not a random pick
  const none = gs({ "TX-PRF": [ev(0)] });
  assert.equal(none.selection.basis, "default");
  assert.ok(none.name && none.risk_id, "still returns a usable scenario");
  assert.ok(!/R-0\d/.test(JSON.stringify(R.buildGreySwan(R.scoreTaxonomy([{ "TX-TRD": [ev(1)] }]).risks, { rev: 1e9 }, "T", "Semiconductors"))), "no stale R-0x ids in the prose");
  // Loop context: live news / regulatory signals, economic readings and company ratios move the choice and the size
  const gsx = (maps, ratios, ctx, industry = 'Generic') => R.buildGreySwan(R.scoreTaxonomy([maps]).risks, { rev: 5e9, ...ratios }, 'TST', industry, ctx);
  const sig = (title, relevance = 'company', velocity = 3) => ({ src: 'Compliance RSS', title, relevance, velocity, feedName: 'BIS' });
  const news = gsx({ 'TX-PRF': [ev(0)] }, {}, { signals: [sig('BIS adds Chinese chip firms to entity list, new export licence rules'), sig('Export restrictions on China tighten')] }, 'Semiconductors');
  assert.match(news.name, /export controls/i, 'regulatory news alone can select the event');
  assert.equal(news.selection.basis, 'evidence');
  assert.ok(news.selection.factors.some(g => g.kind === 'Regulatory & news'), 'the news that drove it is cited');
  const ambient = gsx({ 'TX-PRF': [ev(0)] }, {}, { signals: [{ ...sig('export controls china'), relevance: 'ambient' }] }, 'Semiconductors');
  assert.equal(ambient.selection.basis, 'default', 'ambient news carries no weight');
  const weakBooks = gsx({ 'TX-PRF': [ev(0)] }, { mscore: -1.0 }, null, 'Retail & Consumer');
  assert.match(weakBooks.name, /restatement/i, 'an elevated earnings-manipulation score points to the reporting event');
  assert.ok(weakBooks.selection.factors.some(g => g.kind === 'Company'));
  const fred = (dir, n) => Array.from({ length: n }, () => ({ src: 'FRED Macro', title: 'x', delta: dir, velocity: 2 }));
  const slow = gsx({ 'TX-REV': [ev(0.8)], 'TX-MAC': [ev(0.5)] }, { revGrowth: -0.05 }, { signals: fred('contractionary', 4) });
  const calm = gsx({ 'TX-REV': [ev(0.8)], 'TX-MAC': [ev(0.5)] }, { revGrowth: 0.1 }, { signals: fred('expansionary', 4) });
  assert.match(slow.name, /recession/i);
  assert.ok(-slow.revenue_impact_pct > -calm.revenue_impact_pct, 'a weaker company in a weaker economy gets the larger hit');
  assert.ok(slow.ending_score >= calm.ending_score && slow.timeline[3].likelihood >= calm.timeline[3].likelihood);
  assert.ok(-slow.revenue_impact_pct > 18, 'always larger than the Bear case');
  assert.ok(slow.timeline[1].score >= slow.timeline[0].score && slow.timeline[2].score >= slow.timeline[1].score && slow.timeline[3].score >= slow.timeline[2].score, 'arc never falls');
  assert.equal(slow.timeline[3].rag, 'R', 'every scenario ends red at the peak');
  // Speed: each event has its own curve. A recession builds slowly and is still rising at day 90; a restatement notice
  // does its damage within weeks and then plateaus. The same company, different speeds.
  assert.equal(slow.speed.still_rising, true); assert.equal(slow.speed.plateau_day, null);
  assert.ok(slow.speed.rise_30d > 0 && slow.curve.length === 19 && slow.curve[0].score === 4.5 && slow.curve[18].score === slow.ending_score, 'curve runs day 0 to 90');
  const rest = R.buildGreySwan(R.scoreTaxonomy([{ 'TX-AUD': [ev(2)], 'TX-FRQ': [ev(2)] }]).risks, { rev: 5e9, mscore: -1.0 }, 'TST', 'Generic', null, { eventName: 'Restatement and auditor resignation destroy trust in our reports' });
  assert.equal(rest.speed.plateau_day, 25); assert.equal(rest.speed.band, 'fast');
  assert.ok(rest.speed.rise_30d > slow.speed.rise_30d, 'a restatement climbs faster than a recession');
  assert.ok(rest.speed.days_to_red < slow.speed.days_to_red, 'and turns red sooner');
  assert.equal(rest.timeline[3].score, rest.timeline[2].score, 'a plateaued event does not keep rising');
  assert.ok(rest.timeline[1].impact_$m >= rest.timeline[3].impact_$m * 0.99, 'a fast event has all its loss by day 30');
  // Probabilities: Bear/Base/Bull add to 100 and rise with stress; the Grey Swan has a low 12-month chance
  const sc = (maps) => R.refreshForRisks({ ratios: { rev: 5e9 } }, R.scoreTaxonomy([maps]).risks, 'T', 'Generic').scenarios;
  const calmS = sc({ 'TX-PRF': [ev(0.2)] }), hotS = sc({ 'TX-REG': [ev(2.5)], 'TX-TRD': [ev(2.5)], 'TX-CYB': [ev(2.5)] });
  for (const set of [calmS, hotS]) assert.equal(set.reduce((t, x) => t + x.probability_pct, 0), 100);
  assert.ok(hotS[0].probability_pct >= calmS[0].probability_pct && hotS[2].probability_pct <= calmS[2].probability_pct, 'more stress: bear up, bull down');
  assert.ok(cyber.probability_pct >= 2 && cyber.probability_pct <= 12 && /12 months/.test(cyber.probability));
  assert.ok(cyber.timeline[0].likelihood === 1 && cyber.timeline[3].likelihood < cyber.timeline[1].likelihood, 'stage chances fall as it escalates');
  // Fitted probabilities from the backend replace the judgement numbers; an unfitted result keeps them, labelled
  const fit = { fitted: true, n_quarters: 44, last_quarter_end: '2026-03-31', expected_growth_pct: 12.5, growth_range_pct: { p10: 4, p50: 12, p90: 21 },
    thresholds: { bear_shortfall_pct: 18, bull_beat_pct: 8 }, backtest: { n: 25, coverage_80: 0.76 },
    probabilities: { bear: { pct: 2, lo: 1, hi: 4 }, base: { pct: 70, lo: 64, hi: 75 }, bull: { pct: 28, lo: 22, hi: 33 } } };
  const rr = ctx => R.refreshForRisks({ ratios: { rev: 5e9 } }, R.scoreTaxonomy([{ 'TX-REG': [ev(1)] }]).risks, 'T', 'Generic', ctx).scenarios;
  const fitted = rr({ fitted: fit });
  assert.deepEqual(fitted.map(x => x.probability_pct), [2, 70, 28]);
  assert.ok(fitted.every(x => x.probability_method === 'fitted' && x.probability_range.length === 2 && /44 quarters/.test(x.probability_basis)));
  const unfit = rr({ fitted: { fitted: false, reason: 'only 9 unbroken quarters' } });
  assert.ok(unfit.every(x => x.probability_method === 'judgement' && /only 9 unbroken/.test(x.probability_fit_note)));
  assert.equal(unfit.reduce((t, x) => t + x.probability_pct, 0), 100);
  // Fitted event chances replace the Grey Swan's judgement number only when its event is one the model covers
  const evs = { fitted: true, as_of_report: '2026-01-31', model: { company_years: 9000, companies: 900, data_through: '2026-12-01' },
    events: { restatement: { label: 'r', pct: 3.4, lo: 2.1, hi: 5.2, typical_pct: 1.6, auc: 0.71, events_in_training: 140 },
              cyber: { label: 'c', pct: 4.0, lo: 3, hi: 5, typical_pct: 4.0, base_rate_only: true, events_in_training: 40 } } };
  const gsRows = (maps, ctx) => R.refreshForRisks({ ratios: { rev: 5e9 } }, R.scoreTaxonomy([maps]).risks, 'T', 'Generic', ctx).greySwan;
  const restated = gsRows({ 'TX-FRQ': [ev(1.4)], 'TX-AUD': [ev(1.0)] }, { events: evs });
  assert.match(restated.name, /restatement/i);
  assert.equal(restated.probability_pct, 3.4); assert.equal(restated.probability_method, 'fitted'); assert.deepEqual(restated.probability_range, [2.1, 5.2]);
  assert.match(restated.probability_basis, /9000 company-years/);
  const funding = gsRows({ 'TX-LIQ': [ev(1.0)], 'TX-CAP': [ev(0.7)] }, { events: evs });
  assert.notEqual(funding.probability_method, 'fitted', 'an event the model does not cover keeps its judgement estimate');
  assert.equal(gsRows({ 'TX-FRQ': [ev(1.4)], 'TX-AUD': [ev(1.0)] }, { events: { fitted: false } }).probability_method, undefined);
  console.log("grey swan tests passed");
}

// ── Grey Swan financial channels: each event carries its loss through profit, cash and equity ──
{
  const ratios = { rev: 5e9, grossMargin: 0.4, fcf: 2e8, cash: 6e8, assets: 8e9, liabilities: 5e9, stockholdersEquity: 3e9, operatingIncome: 6e8 };
  const e = (label) => ({ source: "x", label, points: 1, trend: false });
  const risks = R.scoreTaxonomy([{
    "TX-LIT": [e("Stated litigation reasonably-possible loss $900M = 30% of equity")],
    "TX-STR": [e("Largest customer is 22% of revenue/receivables")],
  }]).risks;
  const ev = (name, rt = ratios, ind = "Generic") => R.buildGreySwan(risks, rt, "T", ind, null, { eventName: name });
  const law = ev("A large lawsuit or product-liability ruling creates a huge liability").financial_impact;
  assert.equal(law.channel, "charge");
  assert.equal(law.filed_inputs.litigation_m, 900, "the 10-K's stated exposure replaces the judgement share");
  assert.equal(law.headline_m, 900);
  const cust = ev("A key customer or supplier fails or walks away");
  assert.equal(cust.revenue_impact_pct, -22, "sales loss is the filed largest-customer share");
  const frz = ev("Funding-market freeze leaves us unable to refinance");
  assert.equal(frz.financial_impact.channel, "liquidity");
  assert.equal(frz.revenue_impact_pct, 0, "a funding event is not a sales loss");
  assert.equal(frz.peak_impact_m, frz.financial_impact.headline_m);
  const m = (g, k) => g.financial_impact.metrics.find(x => x.key === k);
  for (const g of [law, frz.financial_impact]) {
    for (const row of g.metrics) assert.ok(row.mild != null || row.central != null || row.severe != null);
  }
  assert.ok(m(frz, "cash").severe < m(frz, "cash").mild, "severe case leaves less cash than the mild case");
  const wd = ev("New climate rules or a shift away from fossil fuels leave our assets worth far less", ratios, "Energy & Resources");
  assert.equal(wd.financial_impact.channel, "writedown");
  assert.equal(m(wd, "fcf").central, 200, "a non-cash write-down does not change free cash flow");
  assert.ok(m(wd, "equity").central < 3000);
  const rec = ev("A recession cuts customer spending across the whole economy");
  assert.equal(rec.financial_impact.channel, "demand");
  assert.equal(rec.peak_impact_m, rec.financial_impact.revenue_loss_m, "demand keeps the revenue wording and number");
  const none = ev("A recession cuts customer spending across the whole economy", { ...ratios, rev: null });
  assert.equal(none.financial_impact, null, "no revenue on file: no financial impact table");
  console.log("grey swan financial channel tests passed");
}

// ── Crisis replay: the company's own filed results replace the modelled figure ──
{
  const analogs = R.buildHistoricalAnalogs ? R.buildHistoricalAnalogs({ rev: 5e9 }, "T", "Generic") : null;
  const base = [{ id: "gfc-2008", name: "GFC", revenue_impact_pct: -20 }, { id: "covid-2020", name: "COVID", revenue_impact_pct: -17 }, { id: "rate-2022", name: "Rates", revenue_impact_pct: -11 }];
  const replay = { windows: [
    { id: "gfc-2008", company: { status: "no_history", reason: "none" }, peers: { n: 0 } },
    { id: "covid-2020", company: { status: "affected", revenue_change_pct: -18.4, gross_margin_change_pts: -2.3 }, peers: { n: 4, median_revenue_change_pct: -6 }, vs_peers: "12 points worse than the median peer" },
    { id: "rate-2022", company: { status: "resilient", revenue_change_pct: 15.9 }, peers: { n: 4 } },
  ] };
  const m = R.mergeCrisisReplay(base, replay);
  assert.deepEqual(m.map(x => x.id), ["covid-2020", "rate-2022", "gfc-2008"], "hit shocks first, then not affected, then no history");
  assert.equal(m[0].revenue_impact_pct, -18.4, "the company's own figure replaces the model");
  assert.equal(m[0].model_revenue_impact_pct, -17, "the model figure is kept for reference only");
  assert.equal(m[0].source, "company");
  assert.equal(m[2].status, "no_history");
  assert.equal(m[2].revenue_impact_pct, -20, "no history: the model figure is kept but never presented as the company's own");
  assert.deepEqual(R.mergeCrisisReplay(base, null).map(x => x.status), ["model", "model", "model"], "no replay data: labelled model estimates, original order");
  const two = R.buildGreySwan(R.scoreTaxonomy([{ "TX-LIQ": [R.ev("x", "y", 1)] }]).risks, { rev: 5e9 }, "T", "Financial Services", null, { eventName: "Depositors or funders pull money out much faster than planned" });
  assert.match(two.precedent.name, /Silicon Valley/);
  assert.equal(R.gsPrecedentFor("Taiwan conflict cuts off our chip manufacturers").when, "2021");
  assert.equal(R.gsPrecedentFor("Something with no precedent"), null);
  console.log("crisis replay tests passed");
}
