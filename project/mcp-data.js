/* ============================================================
   Dendrai Intelligenza — Python MCP server client
   Calls the FastAPI bridge (api_server.py) via /api/mcp/ proxy.

   Start the bridge before running the Vite dev server:
     python project/agentic-tools/api_server.py

   Exposes window.MCP with:
     checkHealth()              — confirm bridge is reachable
     fetchFullAnalysis()        — all 10 analytics models in one call
     taxonomyEvidenceFromMcp()  — backend evidence-scored taxonomy -> evidence maps
     mapRssSignals()            — convert MCP RSS feed results → Loop signals
     mapFredSignals()           — convert FRED correlations → Loop signals
   ============================================================ */

window.MCP = (function () {
  'use strict';

  const BASE = '/api/mcp';
  const TIMEOUT_MS = 120_000; // 2 min — full analysis can take 30-90s
  const AI_TIMEOUT_MS = 300_000; // 5 min — adaptive-thinking agent runs can be long

  async function _post(path, body, timeoutMs = TIMEOUT_MS) {
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  function _postAi(path, body) { return _post(path, body, AI_TIMEOUT_MS); }

  /**
   * Long Claude calls: submit as a background job, then poll its status.
   * Polling reads one database row on the server and never calls Claude, so it
   * costs no tokens. Identical submissions while one is running attach to the same
   * job (no double spend from a double-click or a second tab). Falls back to the
   * old single blocking request when the server has no job support (404) or no
   * database (503), so nothing breaks against an older backend.
   */
  async function _runAiJob(kind, body, syncPath) {
    let sub;
    try {
      sub = await _post('/ai/jobs/' + kind, body, TIMEOUT_MS);
    } catch (e) {
      if (/ — (404|503)\b/.test(String(e.message))) return _postAi(syncPath, body);
      throw e;
    }
    const deadline = Date.now() + 20 * 60_000;
    let delay = 2000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 1.4, 6000);        // 2s, 2.8s, ... capped at 6s
      const job = await _get('/ai/jobs/' + sub.job_id);
      if (job.status === 'done') return job.result;
      if (job.status === 'error') {
        throw new Error(`MCP ${syncPath}: ${job.error_status || 500} — ${job.error || 'job failed'}`);
      }
    }
    throw new Error(`MCP ${syncPath}: timed out waiting for the background job (still running on the server — reopen to see the result)`);
  }

  async function _put(path, body, timeoutMs = TIMEOUT_MS) {
    const res = await fetch(BASE + path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  // 5s was too aggressive for every _get caller sharing one budget — some
  // endpoints do real work server-side (e.g. exceptionsDriftSummary's live
  // PSI computation across every system_source x metric pair), and under
  // any real network/DB latency that surfaced to the user as a bare
  // "TimeoutError: signal timed out" with no indication of which call or
  // why. Default raised to a more realistic budget; slow callers can still
  // pass a longer one explicitly, same override pattern _post already has.
  async function _get(path, timeoutMs = 20_000) {
    const res = await fetch(BASE + path, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  // No Content-Type header here — the browser sets the multipart boundary
  // itself when the body is a FormData instance (setting it manually breaks
  // the boundary and the server fails to parse the upload).
  async function _postForm(path, formData, timeoutMs = TIMEOUT_MS) {
    const res = await fetch(BASE + path, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  // ── Health ──────────────────────────────────────────────────────────────────

  async function checkHealth() {
    try {
      const r = await _get('/health');
      return r.status === 'ok';
    } catch {
      return false;
    }
  }

  /** Deployment environment name + dev-gating flag: isDev covers Exception Management's
   *  nav gating (Development, or sandbox/uat opted in via EXCEPTION_MGMT_LOCAL_DEV). */
  async function fetchEnvironment() {
    try {
      const r = await _get('/health');
      return { environment: r.environment || 'production', isDev: !!r.environment_is_dev };
    } catch {
      return { environment: 'unknown', isDev: false };
    }
  }

  // ── Full analysis ───────────────────────────────────────────────────────────

  /**
   * Run all 10 predictive analytics models via the Python MCP server.
   * @param {string} ticker  NYSE/NASDAQ ticker
   * @param {object} opts
   *   industry, fredApiKey, forecastHorizon, forecastMetric,
   *   includeRss (bool), includeFred (bool)
   * @returns {Promise<object>} Full analysis result
   */
  // A gateway error (502/503/504) usually means the service was restarting or
  // briefly saturated, not that the analysis itself failed — retry a couple of
  // times with backoff before giving up. Other errors are not retried.
  async function _retryTransient(fn, delaysMs = [4000, 10000]) {
    for (let i = 0; ; i++) {
      try { return await fn(); }
      catch (e) {
        if (i >= delaysMs.length || !/: (502|503|504) /.test(String(e && e.message))) throw e;
        await new Promise(r => setTimeout(r, delaysMs[i]));
      }
    }
  }

  async function fetchFullAnalysis(ticker, opts = {}) {
    return _retryTransient(() => _post('/predictive/full-analysis', {
      ticker,
      industry:         opts.industry        || '',
      fred_api_key:     opts.fredApiKey      || '',
      forecast_horizon: opts.forecastHorizon || 4,
      forecast_metric:  opts.forecastMetric  || 'Revenue',
      include_rss:      opts.includeRss      !== false,
      include_fred:     opts.includeFred     !== false,
      use_db:           opts.useDb           || false,
      period_begin:     opts.periodBegin     || '',
      period_end:       opts.periodEnd       || '',
      persona:          opts.persona         || '',
      appetite_level:   opts.appetiteLevel   || '',
    }));
  }

  // ── Risk score mapping ──────────────────────────────────────────────────────

  // "Red" | "Amber" | "Green"  →  "R" | "A" | "G"
  function _ragChar(ragStatus) {
    if (ragStatus === 'Red')   return 'R';
    if (ragStatus === 'Amber') return 'A';
    return 'G';
  }

  // Build a 6-point history arc from base → score
  function _mkHist(base, score) {
    return Array.from({ length: 6 }, (_, k) => {
      const frac = k / 5;
      return +Math.max(1, Math.min(25, base + (score - base) * frac)).toFixed(1);
    });
  }

  /**
   * Segment/geography-specific risks (segment_risk_tool.py, Risk Coverage
   * Cube Phase 3) — real Concentration/Decline/Divergence risk scored from
   * a segment's own filed revenue, distinct from every templateRisk
   * (there's no per-segment template — see that module's docstring for
   * why). The taxonomy scorer only knows the fixed categories, so it never
   * produces these;
   * this ADAPTS them into the same risk-object shape the rest of
   * the app expects (id/name/category/score/rag/velocity/narrative/hist)
   * so they can be concatenated onto the merged array as real additional
   * risks, not merged into an existing one.
   *
   * Fields a segment risk has no basis for are left honestly absent rather
   * than guessed: no impact/likelihood decomposition (the score isn't an
   * impact x likelihood product here), no inferred control effectiveness
   * (ce: null — no basis to infer one), no peer benchmark.
   *
   * @param {object} mcpResult  Full analysis result (may carry a
   *                            `segment_risks` key — only present when the
   *                            backend actually extracted segment data)
   * @returns {object[]} Risk-shaped objects ready to concatenate onto the
   *                      merged consolidated risk array
   */
  function mapSegmentRisks(mcpResult) {
    return (mcpResult?.segment_risks || []).map(r => {
      const score = r.score != null ? +r.score.toFixed(1) : 0;
      const base  = r.base_score != null ? +r.base_score.toFixed(1) : score;
      return {
        id: r.risk_ref, name: r.name, category: r.category,
        impact: null, likelihood: null,
        score, base, rag: r.rag_status || 'G',
        velocity: r.velocity ?? 0, ce: null,
        inherent: score, residual: score, peer: 'in-line',
        hist: _mkHist(base, score),
        narrative: r.narrative || '',
        segment_type: r.segment_type || null,
        segment_name: r.segment_name || null,
      };
    });
  }

  /**
   * Backend evidence-scored taxonomy (predictive_analytics_tool.compute_risk_scores
   * -> risk_taxonomy.py) -> evidence maps for RISK_ENGINE.scoreTaxonomy().
   *
   * The backend ships, per category, the evidence list its score rests on. The
   * front end re-derives the score from that SAME evidence with the SAME
   * formula (RISK_ENGINE.scoreRow), so MCP mode and Live-JS mode are
   * guaranteed to agree and later stages can append evidence (8-K events,
   * proxy KRIs, comment letters, RSS / FRED) and re-score — rather than
   * overlaying numbers onto a template by array index, which silently paired
   * the wrong score with the wrong risk whenever the two lists differed.
   *
   * Matching is by taxonomy id only. A category the backend returns as
   * assessed:false contributes nothing here.
   *
   * @param {object} mcpRiskScores  risk_scores section of the full analysis
   * @returns {{[txId:string]: object[]}} evidence map
   */
  function taxonomyEvidenceFromMcp(mcpRiskScores) {
    const known = new Set((window.RISK_ENGINE?.CATALOG || []).map(c => c.id));
    const out = {};
    for (const r of (mcpRiskScores?.risks || [])) {
      const id = r.taxonomy_id || r.id;
      if (!known.has(id) || !r.assessed || !Array.isArray(r.evidence)) continue;
      out[id] = r.evidence;
    }
    return out;
  }

  // ── Signal mapping ──────────────────────────────────────────────────────────

  function _domainsToRiskIds(domains, risks) {
    // Use the backend-loaded DOMAIN_RISK_CATS from RSS_ENGINE (single source of truth).
    const mapping = window.RSS_ENGINE?.DOMAIN_RISK_CATS || {};
    const affected = [];
    for (const domain of (domains || [])) {
      const fragments = mapping[domain] || [];
      for (const r of risks) {
        const searchable = ((r.category || '') + ' ' + (r.name || '')).toLowerCase();
        if (fragments.some(f => searchable.includes(f)) && !affected.includes(r.id)) {
          affected.push(r.id);
        }
      }
    }
    return affected.slice(0, 3);
  }

  function _velocityToDelta(v) {
    if (v >= 2)  return 'negative';
    if (v <= -1) return 'positive';
    return 'neutral';
  }

  /**
   * Convert MCP rss_signals section into Intelligenza signal objects.
   *
   * @param {object}   mcpResult      Full analysis result
   * @param {object[]} templateRisks  Template risks (with ids) for affectedRisks mapping
   * @returns {object[]} Signal array
   */
  function mapRssSignals(mcpResult, templateRisks = []) {
    const feedResults = mcpResult?.rss_signals?.feed_results || [];
    const signals = [];
    let idx = 0;

    for (const feed of feedResults) {
      if (!Array.isArray(feed.signals)) continue;
      const feedDomains = feed.domains || [];

      for (const sig of feed.signals) {
        idx++;
        const v = sig.velocity ?? 0;
        const allDomains = [...feedDomains, ...(sig.domains_triggered || [])];
        signals.push({
          id:           `MCP-RSS-${String(idx).padStart(3, '0')}`,
          src:          'Industry RSS',
          title:        sig.title || '',
          label:        sig.title || '',
          feedName:     sig.feed_name || sig.feedName || feed.feed || 'RSS',
          snippet:      sig.title || '',
          velocity:     v,
          delta:        _velocityToDelta(v),
          rag:          _ragChar(sig.rag_status || 'Green'),
          affectedRisks: (window.RSS_ENGINE?.routeAudit
            ? window.RSS_ENGINE.routeAudit(_domainsToRiskIds(allDomains, templateRisks), sig.title || '', templateRisks)
            : _domainsToRiskIds(allDomains, templateRisks)),
          published:    sig.date || '',
          // company | industry | macro | ambient — set server-side; ambient carries no weight
          relevance:    sig.relevance_to_entity || '',
          companyMentioned: !!sig.company_mentioned,
        });
      }
    }
    return signals;
  }

  /**
   * Convert MCP macro_leading_indicators section into FRED-type signals.
   *
   * @param {object} mcpResult  Full analysis result
   * @returns {object[]} Signal array
   */
  function mapFredSignals(mcpResult) {
    const indicators = mcpResult?.macro_leading_indicators?.indicators || [];
    return indicators.map((ind, i) => {
      const r = ind.pearson_r ?? 0;
      const title = ind.name || ind.series_id || '';
      return {
        id:      `MCP-FRED-${String(i + 1).padStart(3, '0')}`,
        src:     'FRED Macro',
        title,
        label:   title,
        snippet: `${title} · ${ind.optimal_lag_quarters}Q lead · r=${r.toFixed(2)}`,
        velocity: Math.abs(r) > 0.9 ? 3 : 2,
        delta:   r < 0 ? 'contractionary' : 'expansionary',
        affectedRisks: [],
      };
    });
  }

  // ── New data fetchers ───────────────────────────────────────────────────────

  async function fetchRiskFactors(ticker) {
    return _post('/edgar/risk-factors', { ticker, max_filings: 2 });
  }

  async function fetch8kEvents(ticker) {
    return _post('/edgar/8k-events', { ticker });
  }

  async function fetchProxyData(ticker) {
    return _post('/edgar/proxy', { ticker, max_filings: 2 });
  }

  /** SEC staff comment letters (UPLOAD) / company responses (CORRESP) + taxonomy evidence. */
  async function fetchCommentLetters(ticker) {
    return _post('/edgar/comment-letters', { ticker });
  }

  /** Form 4 insider trades + Schedule 13D activism (market_signals_intel.py). */
  async function fetchMarketSignals(ticker) {
    return _post('/edgar/market-signals', { ticker });
  }

  /** Tenant's own vendor (SOC 2) + AI-system registers as taxonomy evidence (internal_register_intel.py). Opt-in per run. */
  async function fetchInternalRegisters() {
    return _post('/internal/register-evidence', {});
  }

  /** Allegations / investigations / enforcement with stated impact per risk (allegation_intel.py). */
  async function fetchAllegations(ticker) {
    return _post('/edgar/allegations', { ticker });
  }

  /** Deterministic 10-K Item 1A year-over-year diff (risk_factor_intel.py). */
  async function fetchRiskFactorChanges(ticker, ctx = {}) {
    // operating_income (annual, dollars) scales the Item 7A market-risk sensitivity.
    return _post('/edgar/risk-factor-changes', { ticker, operating_income: ctx.operating_income ?? null, equity: ctx.equity ?? null });
  }

  // ── Server-side recurring Run Loop ─────────────────────────────────────────
  async function _del(path) {
    const res = await fetch(BASE + path, { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }
  const _tk = (t) => encodeURIComponent(t);
  async function fetchLoopSchedule(ticker)           { return _get(`/loop-schedule/${_tk(ticker)}`); }
  async function saveLoopSchedule(ticker, body)      { return _put(`/loop-schedule/${_tk(ticker)}`, body); }
  async function deleteLoopSchedule(ticker)          { return _del(`/loop-schedule/${_tk(ticker)}`); }
  async function runLoopScheduleNow(ticker)          { return _post(`/loop-schedule/${_tk(ticker)}/run-now`, {}); }
  async function fetchMyScheduledReviews(all = false){ return _get(`/loop-schedule/reviews/mine${all ? '?all_pending=true' : ''}`); }
  async function fetchScheduledReview(id)            { return _get(`/loop-schedule/reviews/${id}/snapshot`, 60_000); }
  async function resolveScheduledReview(id, resolution) { return _post(`/loop-schedule/reviews/${id}/resolve`, { resolution }); }
  async function fetchNotifications(unreadOnly = false) { return _get(`/notifications${unreadOnly ? '?unread_only=true' : ''}`); }
  async function markNotificationsRead(ids = null)   { return _post('/notifications/read', { ids }); }

  /**
   * An API object for replaying a scheduled run's snapshot through the SAME loop code a live
   * run uses: every collection call answers from the stored payload instead of the network,
   * everything else (mappers, history, persistence) is the real thing. A source the scheduled
   * run could not collect rejects with its recorded reason, so the loop reports the gap exactly
   * as it would for a live failure. Scoring therefore stays in one place — the browser engine.
   */
  function replayApi(snapshot) {
    const payloads = snapshot?.payloads || {};
    const errs = Object.fromEntries((snapshot?.errors || []).map(e => [e.source, e.message]));
    const answer = (key, label) => async () => {
      if (payloads[key] != null) return payloads[key];
      throw new Error(`${label} was not collected by the scheduled run${errs[key] ? ` (${errs[key]})` : ''}`);
    };
    return Object.assign({}, window.MCP, {
      fetchFullAnalysis:        answer('full_analysis', 'Financial analysis'),
      fetchMaterialAccounts:    answer('material_accounts', 'Material accounts'),
      forecastMaterialAccounts: answer('material_forecasts', 'Material-account forecasts'),
      fetchRiskFactors:         answer('risk_factors', '10-K risk factors'),
      fetch8kEvents:            answer('eight_k', '8-K events'),
      fetchProxyData:           answer('proxy', 'DEF 14A'),
      fetchCommentLetters:      answer('comments', 'SEC comment letters'),
      fetchRiskFactorChanges:   answer('rf_changes', '10-K Item 1A changes'),
      fetchAllegations:         answer('allegations', 'Allegations & enforcement'),
      fetchMarketSignals:       answer('market_signals', 'Insider trades & 13D activism'),
      fetchInternalRegisters:   answer('internal_registers', 'Internal vendor & AI registers'),
      fetchPeerBenchmarks:      answer('peers', 'SIC peers'),
      ingestRssFeeds:           answer('compliance_rss', 'Compliance RSS feeds'),
    });
  }

  /** Grey swan 12-month likelihood from each recorded run, newest first: { history: [{event_name, probability_pct, range_lo, range_hi, method, as_of}] }. */
  async function fetchGreySwanHistory(ticker) {
    return _get(`/history/grey-swan-probability/${encodeURIComponent(ticker)}`);
  }

  /** What actually happened to the company (and named peers) in the 2008, 2020 and 2022 shocks, from its own SEC filings: { windows: [{id, company, peers, vs_peers}] }. */
  async function fetchCrisisReplay(ticker, peers) {
    const q = peers && peers.length ? `?peers=${encodeURIComponent(peers.join(","))}` : "";
    return _get(`/edgar/crisis-replay/${encodeURIComponent(ticker)}${q}`);
  }

  /** Altman Z'' / Beneish M recomputed from filings (oldest first): { history: [fiscal years], quarterly: [trailing-four-quarter points] }, each {period, z_score, m_score, m_defaulted}. */
  async function fetchScoreHistory(ticker) {
    return _get(`/edgar/score-history/${encodeURIComponent(ticker)}`);
  }

  /** The same for several companies at once (the peers on the trend chart): { results: {TICKER: {...}}, errors: {TICKER: msg} }. */
  async function fetchScoreHistoryMulti(tickers) {
    return _get(`/edgar/score-history-multi?tickers=${encodeURIComponent((tickers || []).join(","))}`);
  }

  /** Past Beneish M / Altman Z'' values (oldest first): { history: [{run_id, run_at, m_score, z_score}] }. */
  async function fetchFraudDistressHistory(ticker) {
    return _get(`/history/runs/${encodeURIComponent(ticker)}/fraud-distress-trend`);
  }

  /** Per-risk score history over prior completed runs: { risks: {risk_ref: [{score,run_at}]} }. */
  async function fetchRiskHistory(ticker) {
    return _get(`/history/runs/${encodeURIComponent(ticker)}/risk-trend?limit=5`);
  }

  /**
   * Trend line for one risk. With >=1 prior run it is REAL history: the prior
   * runs' scores for this risk followed by the current score. Without one
   * (first run, risk newly assessed, DB off) it falls back to the evidence-
   * derived line (structural base -> current score) and says so via histSource.
   * Nothing is interpolated between runs.
   */
  function withRunHistory(risk, series) {
    const prior = (series || []).map(p => p.score).filter(Number.isFinite).slice(-5);
    if (!prior.length) return { ...risk, histSource: 'evidence', histRuns: 0 };
    return { ...risk, hist: [...prior, risk.score], histSource: 'runs', histRuns: prior.length };
  }

  async function fetchPeerBenchmarks(ticker) {
    return _post('/edgar/peers', { ticker });
  }

  /**
   * Dynamically-detected material accounts for this filer — industry-
   * template (manufacturing/financial_services/saas) plus a materiality-
   * ratio cutoff, see material_accounts_tool.py — rather than the fixed
   * revenue/margin/eps/etc. set every ticker gets today.
   * Returns { ticker, sic, accounts: [{metric, label, ratio, is_material,
   * parent, source, ...}] }.
   */
  async function fetchMaterialAccounts(ticker) {
    return _get(`/material-accounts/${encodeURIComponent(ticker)}`);
  }

  /**
   * Forecast every detected material account, capped server-side (see
   * material_accounts_tool.py's _MAX_FORECAST_ACCOUNTS) — same generic
   * ensemble engine every other KPI forecast already uses. Returns
   * { ticker, accounts, forecasts: { [metric]: { forecast: {history,
   * forecasts,...}, backtest? } } } — each per-metric bundle is the same
   * shape as fetchFullAnalysis()'s own `.forecast`, so the same adapter
   * logic (see app.jsx's revenue/margin handling) applies to any metric.
   */
  async function forecastMaterialAccounts(ticker, opts = {}) {
    return _post(`/material-accounts/${encodeURIComponent(ticker)}/forecast`, {
      horizon: opts.horizon ?? 4,
      macro_info: opts.macroInfo ?? null,
    });
  }

  // ── Manual financials — private companies + monthly/quarterly supplements ──

  /**
   * Create a company with no SEC ticker/CIK. Returns { ticker, company_name,
   * is_private } — the returned synthetic ticker (PVT-<SLUG>) should be set
   * as cfg.ticker so the rest of the app treats it like any other entity.
   */
  async function createPrivateCompany(name, industry = '', fiscalYearEnd = '') {
    return _post('/company/private', { name, industry, fiscal_year_end: fiscalYearEnd });
  }

  /**
   * Upload a financial statement (.xlsx/.xls/.csv/.pdf) for parsing. Returns
   * { line_items, format_detected, unmapped_labels, filename } for review —
   * nothing is persisted until commitFinancials() is called with the
   * (possibly user-edited) line items.
   */
  async function uploadFinancials(ticker, file) {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('ticker', ticker);
    return _postForm('/financials/upload', fd);
  }

  /**
   * Persist a reviewed set of line items for `ticker`. Each item needs
   * metric/period_end/value/granularity at minimum — rows still missing a
   * metric (unmapped in review) are skipped server-side, not guessed.
   */
  async function commitFinancials(ticker, lineItems) {
    return _post('/financials/commit', { ticker, line_items: lineItems });
  }

  // ── Governance Intelligence — load from DB without a live pipeline run ──────
  // Both return null on 404 (nothing saved yet for this ticker) instead of throwing,
  // so callers can treat "no saved data" as a normal, non-error case.

  async function _getSavedOrNull(path) {
    const res = await fetch(BASE + path, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  async function fetchSavedProxyData(ticker) {
    return _getSavedOrNull(`/edgar/proxy/${encodeURIComponent(ticker)}`);
  }

  async function fetchSavedPeerBenchmarks(ticker) {
    return _getSavedOrNull(`/edgar/peers/${encodeURIComponent(ticker)}`);
  }

  async function fetchSavedAuditScope(ticker) {
    return _getSavedOrNull(`/audit-scope/${encodeURIComponent(ticker)}`);
  }

  // "What changed since the last run" — see api_server.py's Change Layer
  // section. Always {has_prior:false, changes:[]} rather than a 404 when
  // there's no prior run yet, so callers don't need special-case error handling.
  async function fetchChanges(ticker) {
    const res = await fetch(BASE + `/changes/${encodeURIComponent(ticker)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`MCP /changes: ${res.status}`);
    return res.json();
  }

  // ── Approval workflow (real 2-stage preparer -> manager HITL review) ────────
  // Session-cookie authenticated (proxied at /approvals/, not /api/mcp/) —
  // identity is always resolved server-side from the login session, never
  // sent by the client. See approvals_endpoints.py.

  async function prepareApprovalTask({ runId, gateType, itemRef, itemLabel, disposition, adjustments, rationale, aiSuggested }) {
    const res = await fetch('/approvals/prepare', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        run_id: runId, gate_type: gateType, item_ref: itemRef, item_label: itemLabel,
        disposition, adjustments, rationale, ai_suggested: aiSuggested || null,
      }),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json(); // { saved, task }
  }

  // ── Item 1A enrichment ──────────────────────────────────────────────────────

  // Category keywords used to match filing paragraphs to risk register entries.
  // Loaded from /api/mcp/scoring/config on startup; hardcoded object is the fallback.
  const _RISK_KW_DEFAULT = {
    'Financial Reporting': ['revenue recognition','accrual','restatement','gaap','icfr','material weakness','audit','financial statement'],
    'Supply Chain':        ['supply chain','supplier','component','inventory','procurement','lead time','single source'],
    'Cybersecurity':       ['cyber','information security','data breach','ransomware','it system','unauthorized access'],
    'Trade Compliance':    ['export control','tariff','sanction','trade restriction','itar','ear','embargo'],
    'Macro':               ['macro','interest rate','inflation','recession','economic','gdp','monetary'],
    'Operational':         ['operational','execution','talent','retention','key personnel','workforce'],
    'Regulatory':          ['regulatory','compliance','enforcement','epa','fda','sec','legal','litigation'],
    'ESG':                 ['esg','climate','emission','sustainability','environmental'],
    'R&D':                 ['research','r&d','technology','innovation','sic','silicon carbide','product development'],
    'Revenue':             ['revenue','customer concentration','end market','automotive','industrial','pricing'],
    'Gross Margin':        ['gross margin','margin','pricing pressure','average selling price','asp','competition'],
    'CapEx':               ['capital expenditure','capex','capacity','fab','manufacturing','facility'],
  };
  let _RISK_KW = null;
  fetch('/api/mcp/scoring/config', { signal: AbortSignal.timeout(5000) })
    .then(r => r.ok ? r.json() : null)
    .then(cfg => { if (cfg?.risk_kw) _RISK_KW = cfg.risk_kw; })
    .catch(() => {});
  function _getRiskKw() { return _RISK_KW || _RISK_KW_DEFAULT; }

  /**
   * Match Item 1A filing paragraphs to template risks and attach the most
   * relevant snippet as `filingSnippet` on each risk.
   */
  function enrichRisksFromFactors(risks, factorsResult) {
    const filings = factorsResult?.filings || [];
    if (!filings.length) return risks;

    // Collect all paragraphs across filings (newest first)
    const paragraphs = [];
    for (const f of filings) {
      const text = f.risk_factors || '';
      const paras = text.split(/\n{2,}/).filter(p => p.trim().length > 80);
      for (const p of paras) {
        paragraphs.push({ text: p.trim(), date: f.filing_date });
      }
    }

    return risks.map(r => {
      // Build keyword list from risk category + name
      const cat = (r.category || '').toLowerCase();
      const name = (r.name || '').toLowerCase();
      const kwSets = Object.entries(_getRiskKw()).filter(([k]) => {
        const kl = k.toLowerCase();
        return cat.includes(kl) || name.includes(kl) ||
               kl.split(/\s+/).some(w => cat.includes(w) || name.includes(w));
      });
      const kws = kwSets.flatMap(([, v]) => v);
      if (!kws.length) return r;

      // Score each paragraph by keyword hit density
      let best = null, bestScore = 0;
      for (const para of paragraphs) {
        const lc = para.text.toLowerCase();
        const hits = kws.filter(k => lc.includes(k)).length;
        if (hits > bestScore) { bestScore = hits; best = para; }
      }

      if (!best || bestScore === 0) return r;
      const snippet = best.text.slice(0, 300) + (best.text.length > 300 ? '…' : '');
      return { ...r, filingSnippet: snippet, filingDate: best.date };
    });
  }

  // ── 8-K → CEM event mapping ─────────────────────────────────────────────────
  // Routing (which risk categories an 8-K item moves, by how much, and why) is
  // decided once, server-side, in event_risk_map.py and arrives on every event
  // as `risk_routing`. This file only presents it — there is deliberately no
  // second item→category table here to drift out of step with the scorer.
  //
  // Each filing is one of: mapped (scored) · review (applicability unclear —
  // shown, NOT scored) · ignored (routine / not applicable — recorded with its
  // reason in the run's routing summary, kept out of CEM).

  function _catalogName(tx) {
    return window.RISK_ENGINE?.CATALOG_BY_ID?.[tx]?.name || tx;
  }
  function _catalogCategory(tx) {
    return window.RISK_ENGINE?.CATALOG_BY_ID?.[tx]?.category || '';
  }

  /**
   * Convert an `/edgar/8k-events` result into CEM event objects ready for setEvents().
   * Mapped filings and filings needing review are included; ignored filings are not.
   */
  function map8kToCemEvents(eightKResult) {
    const events = eightKResult?.events || [];
    const cemEvents = [];

    for (const ev of events) {
      const rr = ev.risk_routing;
      if (!rr || rr.status === 'ignored') continue;
      const items = Object.keys(ev.item_descriptions || {});
      const routes = (rr.routes || []).map(r => ({
        tx: r.tx, name: _catalogName(r.tx), item: r.item,
        points: +(r.points * (rr.weight ?? 1)).toFixed(2), rationale: r.rationale,
      }));
      const top = [...routes].sort((a, b) => b.points - a.points)[0];
      const topItem = top?.item || rr.review?.[0]?.item || items[0];
      const itemDesc = ev.item_descriptions?.[topItem] || '';
      const sev = rr.status === 'review' ? 'P3' : (rr.severity || 'P3');
      const exposure = sev === 'P1' ? 'Material — disclose to board' : 'Significant — management action required';
      const cats = [...new Set(routes.map(r => r.tx))];

      cemEvents.push({
        id:       `8K-${ev.accession_number?.replace(/[^A-Z0-9]/gi, '') || Date.now().toString(36).toUpperCase()}`,
        ts:       new Date(ev.date + 'T12:00:00Z').getTime(),
        source:   '8-K Filing',
        control:  `${itemDesc || 'Form 8-K'} (8-K ${topItem})`,
        area:     cats.length ? cats.map(_catalogName).join(' · ') : 'Needs review',
        category: top ? _catalogCategory(top.tx) : '',
        risk:     top ? top.rationale : (rr.review?.[0]?.reason || ''),
        severity: sev,
        exposure,
        rc:       `${top ? top.rationale + '. ' : ''}${rr.status === 'review' ? 'Applicability not determined — reviewer to confirm. ' : ''}Filing date: ${ev.date}.`,
        rcLoading: false,
        notifs:   [],
        filingDate: ev.date,
        items,
        // Transparency for HITL / reporting: exactly where this event landed.
        mappingStatus: rr.status,
        routing: routes,
        routingFlags: rr.flags || [],
        itemDetails: ev.item_details || {},
        unscoredItems: [...(rr.ignored || []), ...(rr.review || [])],
        needsReview: rr.status === 'review' || (rr.flags || []).includes('needs_review'),
      });
    }

    // Newest first; never let the 20-event display cap push out a P1.
    const sorted = cemEvents.sort((a, b) => b.ts - a.ts);
    const p1 = sorted.filter(e => e.severity === 'P1');
    const rest = sorted.filter(e => e.severity !== 'P1').slice(0, Math.max(0, 20 - p1.length));
    return [...p1, ...rest].sort((a, b) => b.ts - a.ts);
  }

  /**
   * Evidence + audit trail from an `/edgar/8k-events` result:
   *   evidence   {txId: [evidence items]}       -> RISK_ENGINE.scoreTaxonomy
   *   gateFlags  [{flag, accession, date, ...}] -> Gate 1 forced sign-off / banners
   *   unrouted   [{accession, date, status, reasons}] -> filings NOT scored, with why
   */
  function eightKRoutingSummary(eightKResult) {
    const rr = eightKResult?.risk_routing || {};
    return {
      evidence: rr.evidence || {}, gateFlags: rr.gate_flags || [], unrouted: rr.unrouted || [],
      boardRotation: rr.board_rotation || null, sayOnPay: rr.say_on_pay || null,
    };
  }

  // ── AI-augmented endpoints (recommendations #1–#4) ───────────────────────────
  // All return 503 if ANTHROPIC_API_KEY is not set on the bridge; callers should
  // treat a thrown error as "AI unavailable" and fall back to the manual flow.

  /** True when the bridge has a configured language model. */
  async function aiEnabled() {
    try { return !!(await _get('/health')).ai_enabled; } catch { return false; }
  }

  /** #2 — Per-risk HITL Gate 1 dispositions. Returns { recommendations: [...] }. */
  function aiGate1Recommend(ticker, risks, context = {}, runId = null) {
    return _postAi('/ai/gate1/recommend', { ticker, run_id: runId, risks, context });
  }

  /** #2 — Per-objective HITL Gate 2 scope drafts. Returns { recommendations: [...] }. */
  function aiGate2Recommend(ticker, objectives, risks, runId = null) {
    return _postAi('/ai/gate2/recommend', { ticker, run_id: runId, objectives, risks });
  }

  /** #2 — SOX Gate S1/S2 materiality/account/process drafts. kind: "materiality" | "account" | "process".
   *  Returns a single recommendation object (not wrapped in a list, unlike Gate 1/2 — SOX's Adjust
   *  modals review one item at a time). */
  function aiSoxRecommend(ticker, kind, item, context = {}, runId = null) {
    return _postAi('/ai/sox/recommend', { ticker, run_id: runId, kind, item, context });
  }

  /** #2b — AI-drafted approve/reject recommendation for a manager reviewing a
   *  submitted Approval Inbox item. Returns { recommendation, confidence, reasoning }. */
  function aiApprovalRecommend(taskId) {
    return _postAi('/ai/approval/recommend', { task_id: taskId });
  }

  /** #1b — Draft a Rego module from a plain-language policy narrative (e.g. one
   *  pulled in via the Policy-as-Code GitHub "Sync Now" button). Returns { rego_content }. */
  function aiDraftRego(process, narrative) {
    return _runAiJob('pac-draft-rego', { process, narrative }, '/ai/pac/draft-rego');
  }

  /** #3 — Item 1A / proxy narrative analysis. Returns emerging_risks, yoy_changes, summary. */
  function aiNarrative(ticker, runId = null, opts = {}) {
    return _postAi('/ai/narrative-analysis', {
      ticker, run_id: runId,
      max_filings: opts.maxFilings || 1,
      include_proxy: opts.includeProxy !== false,
    });
  }

  /** #4 — Role-tailored persona brief (CAE / CFO / COO). */
  function aiPersonaBrief(ticker, persona, risks, loopStats = {}, runId = null) {
    return _postAi('/ai/persona-brief', { ticker, run_id: runId, persona, risks, loop_stats: loopStats });
  }

  /** #4b — Same role-tailored brief mechanism as aiPersonaBrief, fed a period's
   *  Exception Report (exceptionsReport's own response shape passed straight
   *  through) instead of a risk-loop register. */
  function aiExceptionBrief(persona, dateFrom, dateTo, summary, byControl) {
    return _postAi('/ai/exception-brief', {
      persona, date_from: dateFrom, date_to: dateTo, summary, by_control: byControl,
    });
  }

  /** #4 — Full markdown audit report. Returns { markdown }. */
  function aiAuditReport(ticker, { risks = [], objectives = [], maps = [], loop = {} } = {}, runId = null) {
    return _runAiJob('audit-report', { ticker, run_id: runId, risks, objectives, maps, loop }, '/ai/audit-report');
  }

  /** #1 — Tool-use investigation agent. Returns { final_text, tool_calls, iterations }. */
  function agentInvestigate(ticker, focus = '', runId = null) {
    return _postAi('/agent/investigate', { ticker, run_id: runId, focus });
  }

  /**
   * #1b — Council investigation: financial / operational-cyber /
   * compliance-regulatory analysts run in parallel, then a synthesis pass.
   * Returns { ticker, perspectives: [{key, label, memo, tool_calls, iterations, stopped}, ...],
   *           synthesis: {headline, convergent_findings, divergent_findings} }.
   */
  function agentInvestigateCouncil(ticker, focus = '', runId = null) {
    return _runAiJob('investigate-council', { ticker, run_id: runId, focus }, '/agent/investigate/council');
  }

  /**
   * #1b — Streaming investigation agent via SSE.
   * Calls onEvent(event) for each SSE event:
   *   { type: "tool_call",   tool, input, iteration }
   *   { type: "tool_result", tool, result_preview, is_error, iteration }
   *   { type: "done",        final_text, iterations, stopped }
   *   { type: "error",       message }
   * Returns a Promise that resolves to the final { final_text, tool_calls, iterations } object.
   */
  async function agentInvestigateStream(ticker, focus = '', runId = null, onEvent = () => {}) {
    const res = await fetch(BASE + '/agent/investigate/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker, run_id: runId, focus }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP /agent/investigate/stream: ${res.status} — ${detail}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const toolCalls = [];
    let finalEvent = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop(); // keep incomplete line
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        try {
          const event = JSON.parse(line.slice(6));
          onEvent(event);
          if (event.type === 'tool_call') toolCalls.push({ tool: event.tool, input: event.input });
          if (event.type === 'done') finalEvent = event;
        } catch {}
      }
    }
    if (!finalEvent) throw new Error('Stream ended without a done event');
    return { final_text: finalEvent.final_text, tool_calls: toolCalls,
             iterations: finalEvent.iterations, stopped: finalEvent.stopped };
  }

  /** Read back persisted AI analyses for a run. */
  function fetchAiAnalyses(runId, kind = '') {
    return _get(`/history/runs/${runId}/ai-analyses${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`);
  }

  /** Aggregate token usage and estimated cost for all AI calls in a run. */
  function fetchRunTokenCost(runId) {
    return _get(`/history/runs/${runId}/token-cost`);
  }

  /** #4b — Loop calibration AI assist (Gate 3). */
  function aiLoopCalibrate(ticker, { loopStats = {}, risksFinal = [], risksInitial = [], hitlOverrideRate = 0, lessonsLearned = [] } = {}, runId = null) {
    return _postAi('/ai/loop-calibrate', {
      ticker, run_id: runId,
      loop_stats: loopStats,
      risks_final: risksFinal,
      risks_initial: risksInitial,
      hitl_override_rate: hitlOverrideRate,
      lessons_learned: lessonsLearned,
    });
  }

  /** Provision (or reuse) a Managed Agent + scheduled Deployment for a ticker. */
  function agentScheduleProvision(ticker, cron = '0 8 * * 1', mcpUrl = '') {
    return _postAi('/agent/schedule', { ticker, cron, mcp_url: mcpUrl });
  }

  /** Trigger an immediate run of the existing scheduled deployment. */
  function agentScheduleRunNow(ticker) {
    return _postAi('/agent/schedule/run-now', { ticker });
  }

  /** List recent scheduled runs for a ticker's deployment. */
  function agentScheduleStatus(ticker) {
    return _get(`/agent/schedule/status/${encodeURIComponent(ticker)}`);
  }

  // ── Compliance RSS ingest (server-side cached) ───────────────────────────────

  /**
   * Fetch and grade the compliance/regulatory RSS feeds via the MCP server.
   * Results are cached server-side (default 30-min TTL) so this is fast on
   * repeat calls within a session.
   *
   * Returns the same shape as RSS_ENGINE.ingestAll() on the frontend:
   *   { fetched_at, feeds: [{feed, articles, fetchStatus, cached}], total_articles, ... }
   *
   * @param {string[]} feedIds      Feed IDs to ingest (empty = all registered feeds)
   * @param {object}   opts
   *   forceRefresh  bool   — bypass cache (default false)
   *   ttlMinutes    int    — cache TTL in minutes (default 30)
   *   ticker        string — active ticker; enables peer-aware EDGAR feed
   */
  async function ingestRssFeeds(feedIds = [], opts = {}) {
    return _post('/rss/ingest', {
      feed_ids:      feedIds,
      force_refresh: opts.forceRefresh  || false,
      ttl_minutes:   opts.ttlMinutes    || 30,
      ticker:        opts.ticker        || null,
    });
  }

  /**
   * Return per-feed cache health for all registered compliance RSS feeds.
   * Shows last_fetched, article_count, fetch_status for each feed.
   */
  async function fetchRssFeedStatus() {
    return _get('/rss/feeds/status');
  }

  // ── Risk Quantification (FAIR) — fair_endpoints.py ────────────────────────────

  /**
   * Run a FAIR Monte Carlo loss quantification and (by default) persist it.
   * See fair_endpoints.QuantifyRequest for the full field list — only
   * resource_type/resource_ref are required; everything else lets the
   * caller either supply a number directly (sox_estimated_exposure,
   * risk_dollar_exposure_m — the frontend already has these) or leave it
   * to the backend to resolve from real data (control_id -> empirical fire
   * history; company_id -> SOX process lookup).
   */
  async function fairQuantify(req) {
    return _post('/fair/quantify', req);
  }

  /** Highest-ALE resources right now — the Risk Quantification screen's headline table. */
  async function fairAleSummary(days = 365) {
    return _get(`/fair/ale-summary?days=${days}`);
  }

  /** History of FAIR runs, optionally filtered to one resource_type. */
  async function fairQuantifications(opts = {}) {
    const params = new URLSearchParams();
    if (opts.resourceType) params.set('resource_type', opts.resourceType);
    if (opts.days) params.set('days', opts.days);
    if (opts.limit) params.set('limit', opts.limit);
    return _get(`/fair/quantifications?${params.toString()}`);
  }

  /** Most recent FAIR run for one resource, or { quantification: null } if never run. */
  async function fairLatestQuantification(resourceType, resourceRef) {
    return _get(`/fair/quantifications/latest?resource_type=${encodeURIComponent(resourceType)}&resource_ref=${encodeURIComponent(resourceRef)}`);
  }

  /** Risk-adjusted ROI of a control: two ALE figures (before/after) + its annual cost. */
  async function fairControlRoi(aleBefore, aleAfter, annualControlCost, controlId = null) {
    return _post('/fair/control-roi', {
      ale_before: aleBefore, ale_after: aleAfter,
      annual_control_cost: annualControlCost, control_id: controlId,
    });
  }

  /** The CEM-severity default (min, most-likely, max) $M PERT bands. */
  async function fairSeverityBands() {
    return _get('/fair/severity-bands');
  }

  /**
   * Real, pickable values for every FAIR resource type — CEM events,
   * CEM event templates, SOX processes, and controls — so the Risk
   * Quantification screen's "Resource reference" field can be a dropdown of
   * actual data instead of a raw id/ref the user has to already know.
   */
  async function fairLookups() {
    return _get('/fair/lookups');
  }

  // ── Exception Management — exceptions_endpoints.py (Development environment only) ──

  /** Events awaiting triage, risk_rating then uncertainty first. 404s outside the Development
   *  environment. opts.group=true collapses recurring (control_id, system_source) pairs into
   *  one row each (occurrence_count, worst_risk_rating, open-MAP badge) instead of one row per event. */
  async function exceptionsPending(opts = {}) {
    const params = new URLSearchParams();
    if (opts.limit) params.set('limit', opts.limit);
    if (opts.minUncertainty) params.set('min_uncertainty', opts.minUncertainty);
    if (opts.riskRating) params.set('risk_rating', opts.riskRating);
    if (opts.owner) params.set('owner', opts.owner);
    if (opts.group) params.set('group', 'true');
    return _get(`/exceptions/pending?${params.toString()}`);
  }

  /** Record an auditor's resolution for one pending exception. */
  async function submitExceptionTriage(eventId, resolutionLabel, justificationNotes) {
    return _post(`/exceptions/${eventId}/triage`, {
      resolution_label: resolutionLabel, justification_notes: justificationNotes || null,
    });
  }

  /** Resolve every currently-pending event for one (control_id, system_source) pair at once —
   *  the bulk-resolve action behind the grouped Triage Queue view. */
  async function exceptionsBulkTriage(controlId, systemSource, resolutionLabel, justificationNotes) {
    return _post('/exceptions/bulk-triage', {
      control_id: controlId, system_source: systemSource,
      resolution_label: resolutionLabel, justification_notes: justificationNotes || null,
    });
  }

  /** Headline counts: pending, resolution mix, pending-by-system/-owner/-risk_rating. */
  async function exceptionsSummary() {
    return _get('/exceptions/summary');
  }

  /** Resolved triage decisions, most recent first — Model Analytics tab. */
  async function exceptionsHistory(limit = 200) {
    return _get(`/exceptions/history?limit=${limit}`);
  }

  /** Live PSI per system_source x {anomaly_score, uncertainty_score} — Feature Drift tab. */
  async function exceptionsDriftSummary() {
    return _get('/exceptions/drift-summary');
  }

  /** Board/executive period report: every exception in [dateFrom, dateTo]
   *  grouped by control, with a $ impact per group (literal transaction
   *  amount where captured, else a FAIR estimate) and headline totals. */
  async function exceptionsReport(dateFrom, dateTo) {
    const params = new URLSearchParams({ date_from: dateFrom, date_to: dateTo });
    return _get(`/exceptions/report?${params.toString()}`);
  }

  /** Row-level drill-down for exceptionsReport — every occurrence in the
   *  period, optionally scoped to one control_id (a report row clicked into). */
  async function exceptionsReportDetail(dateFrom, dateTo, controlId) {
    const params = new URLSearchParams({ date_from: dateFrom, date_to: dateTo });
    if (controlId) params.set('control_id', controlId);
    return _get(`/exceptions/report/detail?${params.toString()}`);
  }

  // ── Process Mining — process_mining_endpoints.py ──────────────────────────────

  /** The known process templates (id, label, canonical step order). */
  async function pmListProcesses() {
    return _get('/process-mining/processes');
  }

  /** Headline tiles: case counts, conformance/rework rate, bottleneck per process. */
  async function pmSummary(days = 30) {
    return _get(`/process-mining/summary?days=${days}`);
  }

  /** Distinct step sequences observed, most frequent first. */
  async function pmVariants(days = 30, process = null) {
    return _get(`/process-mining/variants?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Conformance rate + deviating cases against the matched process template. */
  async function pmConformance(days = 30, process = null) {
    return _get(`/process-mining/conformance?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Per-edge duration stats + overall case duration + bottleneck. */
  async function pmCycleTimes(days = 30, process = null) {
    return _get(`/process-mining/cycle-times?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Cases that revisited an already-completed step. */
  async function pmRework(days = 30, process = null) {
    return _get(`/process-mining/rework?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Per-case detail: steps, duration, variant, conformance verdict. */
  async function pmCases(days = 30, process = null, limit = 200) {
    return _get(`/process-mining/cases?days=${days}&limit=${limit}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Value Stream Map: canonical (forward, template-order) vs. deviation
   * (rework/skip/off-template) hours from the same real edges cycle-times
   * computes, rolled into a process cycle efficiency ratio. */
  async function pmValueStreamMap(days = 30, process = null) {
    return _get(`/process-mining/value-stream-map?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Pareto ranking of deviation edges by total hours lost, with the 80/20
   * vital-few cutoff flagged. */
  async function pmPareto(days = 30, process = null) {
    return _get(`/process-mining/pareto?days=${days}${process ? `&process=${encodeURIComponent(process)}` : ''}`);
  }

  /** Case-duration control chart: trailing period means + center line/UCL/LCL. */
  async function pmControlChart(process = null, periodDays = 7, periods = 8) {
    const params = new URLSearchParams({ period_days: periodDays, periods });
    if (process) params.set('process', process);
    return _get(`/process-mining/control-chart?${params.toString()}`);
  }

  /** Draft a first-draft walkthrough narrative from an interview transcript
   * + real Case Flow/Variants/CaC/PaC evidence for the same process. Not
   * persisted by this call alone — review/edit, then submit it through the
   * same HITL gate every other Assess Risk item uses (prepareApprovalTask
   * with gateType: 'walkthrough_narrative'). */
  async function draftWalkthroughNarrative(process, transcript, days = 90) {
    return _post('/process-mining/walkthrough-narrative', { process, transcript, days });
  }

  /** HITL status of every walkthrough narrative submitted for one process
   * (gate_type='walkthrough_narrative', run_id always NULL — see
   * db.get_approval_tasks_by_item_ref), newest first. */
  async function getWalkthroughNarrativeHistory(process) {
    return _get(`/process-mining/walkthrough-narrative/history?process=${encodeURIComponent(process)}`);
  }

  /** #4c — Head of Operations brief over real process-mining statistics
   * (bottleneck/rework/variant drift), not the risk register. */
  function aiOpsEfficiencyBrief(days, process, summary, cycleTimes, rework, variants) {
    return _postAi('/ai/ops-efficiency-brief', {
      days, process, summary, cycle_times: cycleTimes, rework, variants,
    });
  }

  /** 5 Whys root-cause HYPOTHESIS over one real, already-computed
   * process-mining finding (a bottleneck or Pareto deviation edge) —
   * `finding` is {process, process_label, source, target, avg_hours, count,
   * basis}, never free text. Every why is schema-forced to self-label
   * "evidence" or "assumption"; see ai_endpoints.py's five_whys for the
   * full guardrail rationale. */
  function aiFiveWhys(finding, days = 30) {
    return _postAi('/ai/five-whys', { finding, days });
  }

  /** Fishbone (Ishikawa) root-cause HYPOTHESIS brainstorm over the same
   * kind of real finding as aiFiveWhys — same evidence/assumption
   * self-labeling guardrail, same "never embedded for semantic search"
   * isolation (see ai_endpoints.py's fishbone). */
  function aiFishbone(finding, days = 30) {
    return _postAi('/ai/fishbone', { finding, days });
  }

  // ── SLA Tracker (observability.itsm_tickets) ────────────────────────────

  /** Filtered ticket list — status/external_system/breached_only, same
   * filters db.list_itsm_tickets supports. */
  async function itsmListTickets({ status = null, externalSystem = null, breachedOnly = false, limit = 200 } = {}) {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (externalSystem) params.set('external_system', externalSystem);
    if (breachedOnly) params.set('breached_only', 'true');
    params.set('limit', String(limit));
    return _get(`/itsm/tickets?${params.toString()}`);
  }

  // ── DevOps Health (DORA metrics) ─────────────────────────────────────────

  /** Single trailing window — deployment frequency, change-failure rate, MTTR. */
  async function doraMetrics(windowDays = 30) {
    return _get(`/evidence/dora-metrics?window_days=${windowDays}`);
  }

  /** `periods` consecutive trailing windows of `periodDays` each, oldest
   * first, for a trend view a single window can't show. */
  async function doraMetricsTrend(periodDays = 7, periods = 8) {
    return _get(`/evidence/dora-metrics/trend?period_days=${periodDays}&periods=${periods}`);
  }

  // ── Control Cost Efficiency ──────────────────────────────────────────────

  /** All admin-entered control cost profiles on file. */
  async function controlCostListProfiles() {
    return _get('/control-cost/profiles');
  }

  /** Set/update one control's annual cost / hours-per-month / notes. */
  async function controlCostUpsertProfile(controlRef, { annualCostUsd = null, hoursPerMonth = null, notes = null } = {}) {
    return _put(`/control-cost/profiles/${encodeURIComponent(controlRef)}`, {
      annual_cost_usd: annualCostUsd, hours_per_month: hoursPerMonth, notes,
    });
  }

  // ── Journal Entry Testing — je_testing_endpoints.py ───────────────────────────

  /** Headline tiles: entries tested, findings by rule, top preparers. */
  async function jeTestingSummary() {
    return _get('/je-testing/summary');
  }

  /** Findings list, most recent first. opts: ruleId, systemSource, preparer, onlyPending, group, limit, offset.
   *  opts.group=true collapses recurring (rule_id, system_source) pairs into one row each — same
   *  shape as exceptionsPending's grouped view (occurrence_count, worst_risk_rating, owner). */
  async function jeTestingFindings(opts = {}) {
    const params = new URLSearchParams();
    if (opts.ruleId) params.set('rule_id', opts.ruleId);
    if (opts.systemSource) params.set('system_source', opts.systemSource);
    if (opts.preparer) params.set('preparer', opts.preparer);
    if (opts.onlyPending) params.set('only_pending', 'true');
    if (opts.group) params.set('group', 'true');
    params.set('limit', opts.limit || 100);
    params.set('offset', opts.offset || 0);
    return _get(`/je-testing/findings?${params.toString()}`);
  }

  /** Record an auditor's resolution for one JE finding — same 4-label vocabulary as Exception Management. */
  async function submitJeTestingDisposition(eventId, resolutionLabel, justificationNotes) {
    return _post(`/je-testing/findings/${eventId}/disposition`, {
      resolution_label: resolutionLabel, justification_notes: justificationNotes || null,
    });
  }

  /** Resolve every currently-pending finding for one (rule_id, system_source) pair at once —
   *  the bulk-resolve action behind the grouped JE Testing view. */
  async function jeTestingBulkDisposition(ruleId, systemSource, resolutionLabel, justificationNotes) {
    return _post('/je-testing/findings/bulk-disposition', {
      rule_id: ruleId, system_source: systemSource,
      resolution_label: resolutionLabel, justification_notes: justificationNotes || null,
    });
  }

  // ── Closed-loop remediation — remediation_endpoints.py ────────────────────────
  // /approvals/remediations* go through approvals_endpoints.py's own router,
  // which the Vite dev proxy forwards directly (see vite.config.js's
  // '/approvals/' entry) — called via raw fetch in approval-inbox.jsx, same
  // convention that file already uses for every other /approvals/* call.
  // remediation_endpoints.py has no such dedicated proxy entry, so it goes
  // through the same /api/mcp/ catch-all every other session-permission-gated
  // router here already does (exceptions_endpoints.py, process_mining_endpoints.py).

  /** Draft a GitHub issue for one finding (exception or JE Testing — same
   * underlying event_id) and submit it for manager approval. */
  async function proposeRemediation(eventId) {
    return _post(`/remediation/propose/${eventId}`, {});
  }

  /** Draft a real GitHub PR fixing one named file for a finding, and submit
   * it for manager approval. Unlike proposeRemediation (an issue needs no
   * file target), the caller must name the specific repo file this finding
   * maps to — there's no principled way to auto-detect that from an
   * arbitrary business-exception finding. Returns {task, diff}. */
  async function proposeRemediationPr(eventId, filePath, repo = null, baseBranch = 'main') {
    return _post(`/remediation/propose-pr/${eventId}`, { file_path: filePath, repo, base_branch: baseBranch });
  }

  // ── Regulatory Change Management — regulatory_change_endpoints.py ─────────────

  /** Fetch the horizon-scanning feeds, diff against the last snapshot, and
   * draft proposals for material changes. */
  async function regChangeScan() {
    return _post('/regulatory-change/scan', {});
  }

  /** Recent fetched snapshots, newest first. */
  async function regChangeVersions(feedId = null) {
    return _get(`/regulatory-change/versions${feedId ? `?feed_id=${encodeURIComponent(feedId)}` : ''}`);
  }

  /** Review queue — proposals awaiting a decision (or all, if status omitted). */
  async function regChangeProposals(status = null) {
    return _get(`/regulatory-change/proposals${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  }

  /** One proposal, full diff included. */
  async function regChangeProposal(id) {
    return _get(`/regulatory-change/proposals/${id}`);
  }

  /** approve | reject a proposal — approving applies proposed_edit to controls_library. */
  async function regChangeDecide(id, decision, reviewNotes) {
    return _post(`/regulatory-change/proposals/${id}/decision`, {
      decision, review_notes: reviewNotes || null,
    });
  }

  // ── Management Action Plans — map_endpoints.py ─────────────────────────────
  // Proposed by map_detection_sweep.py whenever a control keeps requiring
  // human review; a human reviews/adjusts/decides here, same propose ->
  // review -> approve shape Gate 1 applies to a risk rating.

  /** Filtered list, newest first (status: 'proposed'|'approved'|'rejected'|'in_progress'|'closed'). */
  async function listMaps(status = null) {
    return _get(`/maps${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  }

  /** One MAP, including its source event ids. */
  async function getMap(mapRef) {
    return _get(`/maps/${encodeURIComponent(mapRef)}`);
  }

  /** approve | reject a proposed MAP — adjustments may override any of the
   * AI-drafted fields (risk_rating/root_cause/action/owner/due_date/
   * success_criteria/reduction_pct) before approving. comment required on reject. */
  async function decideMap(mapRef, decision, comment, adjustments) {
    return _post(`/maps/${encodeURIComponent(mapRef)}/decision`, {
      decision, comment: comment || null, adjustments: adjustments || null,
    });
  }

  /** Execution tracking for an approved MAP — 100 closes it. Routed through
   * the same /api/mcp/ catch-all as every other call here (not a raw
   * root-relative fetch) — /maps/ has no dedicated vite dev-proxy entry the
   * way /approvals/ does. */
  async function _putMcp(path, body) {
    const res = await fetch(BASE + path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch {}
      throw new Error(`MCP ${path}: ${res.status} — ${detail}`);
    }
    return res.json();
  }

  async function updateMapProgress(mapRef, completionPct) {
    return _putMcp(`/maps/${encodeURIComponent(mapRef)}/progress`, { completion_pct: completionPct });
  }

  /** On-demand recurrence-detection pass (normally runs daily). */
  async function triggerMapDetection() {
    return _post('/maps/detect', {});
  }

  // ── PBC/Workpaper Evidence Quality — evidence_quality_endpoints.py ─────────
  // Deterministic stale/unsigned/period-mismatch checks, plus one advisory
  // LLM content-plausibility check when a control_description is supplied.

  /** Log one evidence item; runs both check kinds server-side and returns
   * the item with its computed quality_flags/content_check. */
  async function logEvidence(evidence) {
    return _post('/evidence-quality/items', evidence);
  }

  /** Filtered list, newest first. */
  async function listEvidenceQuality(controlId = null, flaggedOnly = false) {
    const params = new URLSearchParams();
    if (controlId) params.set('control_id', controlId);
    if (flaggedOnly) params.set('flagged_only', 'true');
    const qs = params.toString();
    return _get(`/evidence-quality/items${qs ? `?${qs}` : ''}`);
  }

  /** One evidence item. */
  async function getEvidenceQualityItem(id) {
    return _get(`/evidence-quality/items/${id}`);
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  return {
    checkHealth,
    fetchFullAnalysis,
    taxonomyEvidenceFromMcp,
    mapSegmentRisks,
    mapRssSignals,
    mapFredSignals,
    fetchRiskFactors,
    fetch8kEvents,
    fetchProxyData,
    fetchPeerBenchmarks,
    fetchMaterialAccounts,
    forecastMaterialAccounts,
    createPrivateCompany,
    uploadFinancials,
    commitFinancials,
    fetchSavedProxyData,
    fetchSavedPeerBenchmarks,
    fetchSavedAuditScope,
    fetchChanges,
    prepareApprovalTask,
    enrichRisksFromFactors,
    map8kToCemEvents,
    eightKRoutingSummary,
    fetchCommentLetters,
    fetchLoopSchedule, saveLoopSchedule, deleteLoopSchedule, runLoopScheduleNow,
    fetchMyScheduledReviews, fetchScheduledReview, resolveScheduledReview,
    fetchNotifications, markNotificationsRead, replayApi,
    fetchRiskHistory,
    fetchGreySwanHistory,
    fetchCrisisReplay,
    fetchFraudDistressHistory,
    fetchScoreHistory,
    fetchScoreHistoryMulti,
    withRunHistory,
    fetchRiskFactorChanges,
    fetchAllegations,
    fetchMarketSignals,
    fetchInternalRegisters,
    // AI-augmented (#1–#4b)
    aiEnabled,
    aiGate1Recommend,
    aiGate2Recommend,
    aiSoxRecommend,
    aiApprovalRecommend,
    aiDraftRego,
    aiNarrative,
    aiPersonaBrief,
    aiExceptionBrief,
    aiAuditReport,
    aiLoopCalibrate,
    agentInvestigate,
    agentInvestigateStream,
    agentInvestigateCouncil,
    fetchAiAnalyses,
    fetchRunTokenCost,
    // Scheduled Managed Agent (#2b)
    agentScheduleProvision,
    agentScheduleRunNow,
    agentScheduleStatus,
    // Compliance RSS ingest
    ingestRssFeeds,
    fetchRssFeedStatus,
    // Risk Quantification (FAIR)
    fairQuantify,
    fairAleSummary,
    fairQuantifications,
    fairLatestQuantification,
    fairControlRoi,
    fairSeverityBands,
    fairLookups,
    // Exception Management
    exceptionsPending,
    submitExceptionTriage,
    exceptionsBulkTriage,
    exceptionsSummary,
    exceptionsHistory,
    exceptionsDriftSummary,
    exceptionsReport,
    exceptionsReportDetail,
    fetchEnvironment,
    // Process Mining
    pmListProcesses,
    pmSummary,
    pmVariants,
    pmConformance,
    pmCycleTimes,
    pmRework,
    pmCases,
    pmValueStreamMap,
    pmPareto,
    pmControlChart,
    draftWalkthroughNarrative,
    getWalkthroughNarrativeHistory,
    aiOpsEfficiencyBrief,
    aiFiveWhys,
    aiFishbone,
    // SLA Tracker
    itsmListTickets,
    // DevOps Health (DORA)
    doraMetrics,
    doraMetricsTrend,
    // Control Cost Efficiency
    controlCostListProfiles,
    controlCostUpsertProfile,
    // Journal Entry Testing
    jeTestingSummary,
    jeTestingFindings,
    submitJeTestingDisposition,
    jeTestingBulkDisposition,
    // Closed-loop remediation
    proposeRemediation,
    proposeRemediationPr,
    // Regulatory Change Management
    regChangeScan,
    regChangeVersions,
    regChangeProposals,
    regChangeProposal,
    regChangeDecide,
    // Management Action Plans
    listMaps,
    getMap,
    decideMap,
    updateMapProgress,
    triggerMapDetection,
    // PBC/Workpaper Evidence Quality
    logEvidence,
    listEvidenceQuality,
    getEvidenceQualityItem,
  };
})();
