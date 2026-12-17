/* ============================================================
   Dendrai Intelligenza — main App
   Orchestrates: run-loop animation, HITL gates, CEM, modals,
   data mode (mock/live), tweaks.
   ============================================================ */

import { lazyGlobal } from './src/lazy-screen.js';

// Screens reachable only through the activeScreen switch below are
// code-split: each chunk is fetched on first navigation, not at startup.
// (code-screens.jsx backs "policycode" and "riskcode";
// sox-scope.jsx needs sox-hitl.jsx loaded alongside it since it renders
// SoxGate1Review/SoxGate2Review/SoxGateBanner unguarded. cem.jsx and
// risk-register-review.jsx are NOT split, despite backing their own
// screens too — see the note in src/main.jsx for why.)
const ConfigScreenLazy = lazyGlobal(() => import('./config-screen.jsx'), 'ConfigScreen');
const UboConfigScreenLazy = lazyGlobal(() => import('./ubo-config.jsx'), 'UboConfigScreen');
const UserConfigScreenLazy = lazyGlobal(() => import('./user-config.jsx'), 'UserConfigScreen');
const TokenUsageScreenLazy = lazyGlobal(() => import('./token-usage.jsx'), 'TokenUsageScreen');
const ModelHealthScreenLazy = lazyGlobal(() => import('./model-health.jsx'), 'ModelHealthScreen');
const ContinuousMonitoringScreenLazy = lazyGlobal(() => import('./continuous-monitoring.jsx'), 'ContinuousMonitoringScreen');
const RiskQuantificationScreenLazy = lazyGlobal(() => import('./fair-quantification.jsx'), 'RiskQuantificationScreen');
const ExceptionsScreenLazy = lazyGlobal(() => import('./exceptions.jsx'), 'ExceptionsScreen');
const InfrastructureMonitoringScreenLazy = lazyGlobal(() => import('./infrastructure-monitoring.jsx'), 'InfrastructureMonitoringScreen');
const AiInventoryScreenLazy = lazyGlobal(() => import('./ai-inventory.jsx'), 'AiInventoryScreen');
const AiGovernanceScreenLazy = lazyGlobal(() => import('./ai-governance.jsx'), 'AiGovernanceScreen');
const EvidenceQualityScreenLazy = lazyGlobal(() => import('./evidence-quality.jsx'), 'EvidenceQualityScreen');
const ReportBuilderScreenLazy = lazyGlobal(() => import('./report-builder.jsx'), 'ReportBuilderScreen');
const TieOutScreenLazy = lazyGlobal(() => import('./tie-out.jsx'), 'TieOutScreen');
const PbcRequestsScreenLazy = lazyGlobal(() => import('./pbc-requests.jsx'), 'PbcRequestsScreen');
const FlowPanelLazy = lazyGlobal(() => import('./flow.jsx'), 'FlowPanel');
const AuditScopeScreenLazy = lazyGlobal(() => import('./audit-scope.jsx'), 'AuditScopeScreen');
const ApprovalInboxScreenLazy = lazyGlobal(() => import('./approval-inbox.jsx'), 'ApprovalInboxScreen');
const ConceptLinkReviewScreenLazy = lazyGlobal(() => import('./concept-link-review.jsx'), 'ConceptLinkReviewScreen');
const ExceptionsReportScreenLazy = lazyGlobal(() => import('./exceptions-report.jsx'), 'ExceptionsReportScreen');
const RiskAsCodeScreenLazy = lazyGlobal(() => import('./code-screens.jsx'), 'RiskAsCodeScreen');
const PolicyAsCodeScreenLazy = lazyGlobal(() => import('./code-screens.jsx'), 'PolicyAsCodeScreen');
const RegulatoryChangeScreenLazy = lazyGlobal(() => import('./regulatory-change.jsx'), 'RegulatoryChangeScreen');
const ScenariosPanelLazy = lazyGlobal(() => import('./scenarios.jsx'), 'ScenariosPanel');
const ScenarioAnalysisScreenLazy = lazyGlobal(() => import('./scenario-analysis.jsx'), 'ScenarioAnalysisScreen');
const SoxScopePanelLazy = lazyGlobal(() => Promise.all([import('./sox-scope.jsx'), import('./sox-hitl.jsx')]), 'SoxScopePanel');
const GovernanceViewLazy = lazyGlobal(() => import('./governance.jsx'), 'GovernanceView');
const PostureTrendScreenLazy = lazyGlobal(() => import('./posture-trend.jsx'), 'PostureTrendPanel');
const HelpScreenLazy = lazyGlobal(() => import('./help.jsx'), 'HelpScreen');
const BoardConsolidatedReportScreenLazy = lazyGlobal(() => import('./board-consolidated-report.jsx'), 'BoardConsolidatedReportScreen');
const OpsEfficiencyScreenLazy = lazyGlobal(() => import('./ops-efficiency.jsx'), 'OpsEfficiencyScreen');
const SlaTrackerScreenLazy = lazyGlobal(() => import('./sla-tracker.jsx'), 'SlaTrackerScreen');
const DevOpsHealthScreenLazy = lazyGlobal(() => import('./devops-health.jsx'), 'DevOpsHealthScreen');
const ControlCostScreenLazy = lazyGlobal(() => import('./control-cost.jsx'), 'ControlCostScreen');

class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (this.state.err) {
      return (
        <div style={{padding: 40, fontFamily: "system-ui, sans-serif", color: "var(--ink, #111)"}}>
          <div style={{fontSize: 13, fontWeight: 600, marginBottom: 8}}>Something went wrong rendering this section.</div>
          <div style={{fontSize: 11, color: "var(--ink-3, #888)", marginBottom: 16, fontFamily: "monospace"}}>
            {this.state.err?.message || "Unknown error"}
          </div>
          <button style={{fontSize: 11, padding: "5px 14px", borderRadius: 6, border: "1px solid var(--line, #ddd)", cursor: "pointer", background: "var(--surface, #fff)"}}
            onClick={() => this.setState({ err: null })}>
            Dismiss and retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const DEFAULT_TWEAKS = /*EDITMODE-BEGIN*/{
  "accent": "emerald",
  "density": "comfortable",
  "runSpeed": 1.0,
  "autoExpand": true,
  "persona": "Chief Audit Executive",
  "colorScheme": "system",
  "digestFrequency": "off"
} /*EDITMODE-END*/;

const APPETITE_THRESHOLDS = { GREEN: 12.0, AMBER: 18.0, RED: 23.0 };

// Likelihood points a live signal contributes to a category (see
// RISK_ENGINE: likelihood = 1.0 + sum of evidence points). Constants, so the
// Stage 2 trace text is generated from the same numbers the scorer uses.
const SIGNAL_EVIDENCE = {
  RSS_PER_VELOCITY: 0.15,   // per RSS signal, x its velocity
  RSS_CAP_PER_RISK: 1.0,    // total RSS points one category can receive
  FRED_PER_CONTRACTIONARY: 0.2,
  FRED_CAP: 0.8,
};

// Signals -> {taxonomyId: [evidence]}. 8-K events are NOT handled here: they
// are routed server-side (event_risk_map.py) and arrive already as evidence.
function buildSignalEvidence(allSigs, rssSigs) {
  const evidence = {};
  const push = (id, item) => { (evidence[id] = evidence[id] || []).push(item); };
  const used = {};
  let rssLinked = 0;
  for (const s of rssSigs || []) {
    if (s.src === "FRED Macro") continue;
    const ids = s.affectedRisks || [];
    if (!ids.length) continue;
    rssLinked++;
    const want = (s.velocity || 0) * SIGNAL_EVIDENCE.RSS_PER_VELOCITY;
    if (want <= 0) continue;
    for (const id of ids) {
      const room = SIGNAL_EVIDENCE.RSS_CAP_PER_RISK - (used[id] || 0);
      if (room <= 0) continue;
      const pts = Math.min(want, room);
      used[id] = (used[id] || 0) + pts;
      push(id, RISK_ENGINE.ev("Industry RSS",
        `${s.feedName || "RSS"}: ${String(s.label || s.title || "").slice(0, 90)} (velocity ${s.velocity})`,
        pts, { trend: true, observed: { velocity: s.velocity } }));
    }
  }
  const fred = (allSigs || []).filter(s => s.src === "FRED Macro");
  let fredContr = 0;
  if (fred.length) {
    fredContr = fred.filter(s => s.delta === "contractionary").length;
    const pts = Math.min(SIGNAL_EVIDENCE.FRED_CAP, fredContr * SIGNAL_EVIDENCE.FRED_PER_CONTRACTIONARY);
    push("TX-MAC", RISK_ENGINE.ev("FRED",
      `${fredContr} of ${fred.length} macro leading indicators contractionary`, pts, { trend: true, observed: { contractionary: fredContr, total: fred.length } }));
  }
  return { evidence, rssLinked, fredContr, fredTotal: fred.length };
}

// Wait (bounded) for the DEF 14A and SEC comment-letter fetches and fold their
// evidence in. A timeout or failure is recorded as an evidence gap — the
// affected categories then stay "Not assessed" rather than getting a default.
async function awaitGovernanceEvidence(proxyP, commentP, rfP, peerP, subject, gaps, sink = {}, timeoutMs = 90000, onSource = null, allegP = null, mktP = null, regP = null) {
  // Each source is folded in THE MOMENT it settles (onSource fires per source, so the
  // intake panel and progress bar update live) and evidence that arrived before the
  // deadline is kept — a slow source no longer discards the ones that finished.
  const maps = [];
  const finished = new Set();
  let closed = false;   // set at the deadline: a straggler must not alter a register already scored
  const note = (key, ok, detail, map) => {
    if (closed) return;
    finished.add(key);
    if (map && Object.keys(map).length) maps.push(map);
    try { onSource && onSource(key, { ok, detail, map: map && Object.keys(map).length ? map : null }); } catch { /* UI callback must never break the run */ }
  };
  const track = (key, p, handle) => {
    if (!p) { finished.add(key); return Promise.resolve(); }
    return p.then(
      (value) => handle({ ok: true, value }),
      (reason) => handle({ ok: false, reason }),
    );
  };
  const jobs = [
    track("proxy", proxyP, (r) => {
      if (!r.ok) { gaps.push(`DEF 14A unavailable: ${r.reason?.message || "error"}`); return note("proxy", false, r.reason?.message || "error"); }
      const ev = r.value?.governance?.evidence;
      sink.governanceKris = r.value?.governance?.kris || null;
      if (!(ev && Object.keys(ev).length)) gaps.push("DEF 14A retrieved but too few directors could be parsed to score board tenure (needs ≥3) — governance rests on other evidence only");
      note("proxy", true, ev && Object.keys(ev).length ? "board rotation scored" : "too few directors parsed", ev);
    }),
    track("comment", commentP, (r) => {
      if (!r.ok) { gaps.push(`SEC comment letters unavailable: ${r.reason?.message || "error"}`); return note("comment", false, r.reason?.message || "error"); }
      const ev = r.value?.evidence;
      if (!(ev && Object.keys(ev).length)) gaps.push("No SEC comment-letter activity on file for this filer in the last 36 months — no regulatory-comment evidence either way");
      note("comment", true, ev && Object.keys(ev).length ? "comment-letter activity scored" : "no activity on file", ev);
    }),
    track("rf", rfP, (r) => {
      if (!r.ok) { gaps.push(`10-K Item 1A comparison unavailable: ${r.reason?.message || "error"}`); return note("rf", false, r.reason?.message || "error"); }
      sink.riskFactorChanges = r.value || null;
      if (r.value && r.value.status !== "ok") gaps.push(`10-K Item 1A: ${r.value.message || r.value.status}`);
      note("rf", !!r.value && r.value.status === "ok", r.value?.status === "ok" ? "year-over-year changes scored" : (r.value?.message || r.value?.status || "no result"), r.value?.evidence);
    }),
    // Allegations / investigations / enforcement (allegation_intel.py): NT 10-Q, 10-Q / 10-K notes, 8-K 8.01,
    // company news and primary-source items. Each item states its status, reliability and per-risk impact.
    track("alleg", allegP, (r) => {
      if (!r.ok) { gaps.push(`Allegations & enforcement unavailable: ${r.reason?.message || "error"}`); return note("alleg", false, r.reason?.message || "error"); }
      const v = r.value || {};
      sink.allegations = v;
      (v.gaps || []).forEach(g => gaps.push(`Allegations & enforcement: ${g}`));
      const n = (v.items || []).length;
      note("alleg", true, n ? `${n} item(s); ${(v.review || []).length} awaiting corroboration` : "none found", v.evidence);
    }),
    // Form 4 insider trades + Schedule 13D activism (market_signals_intel.py). Small trend items; benign activity emits nothing.
    track("mkt", mktP, (r) => {
      if (!r.ok) { gaps.push(`Insider trades & 13D unavailable: ${r.reason?.message || "error"}`); return note("mkt", false, r.reason?.message || "error"); }
      const v = r.value || {};
      sink.marketSignals = v;
      (v.gaps || []).forEach(g => gaps.push(`Insider trades & 13D: ${g}`));
      if ((v.not_covered || []).length) gaps.push(`Market signals not covered: ${v.not_covered.join("; ")}`);
      const n = Object.values(v.evidence || {}).reduce((a, x) => a + x.length, 0);
      note("mkt", true, n ? `${n} item(s) scored` : `${v.form4?.filings_read ?? 0} Form 4 read, nothing notable`, v.evidence);
    }),
    // The tenant's own vendor (SOC 2) and AI-system registers. Opt-in per run ("Vendor & AI registers" signal) because the
    // registers carry no ticker and describe only the audited company. A register the user cannot read comes back as a gap.
    track("reg", regP, (r) => {
      if (!r.ok) { gaps.push(`Internal registers unavailable: ${r.reason?.message || "error"}`); return note("reg", false, r.reason?.message || "error"); }
      const v = r.value || {};
      sink.internalRegisters = v;
      (v.gaps || []).forEach(g => gaps.push(`Internal registers: ${g}`));
      const n = Object.values(v.evidence || {}).reduce((a, x) => a + x.length, 0);
      note("reg", true, n ? `${n} item(s) scored` : `${v.summary?.vendors ?? 0} vendor(s), ${v.summary?.ai_systems ?? 0} AI system(s) — nothing adverse`, v.evidence);
    }),
    track("peers", peerP, (r) => {
      if (!r.ok) { gaps.push(`SIC peer comparison unavailable: ${r.reason?.message || "error"}`); return note("peers", false, r.reason?.message || "error"); }
      const pc = RISK_ENGINE.peerEvidence(subject, r.value?.peers, `SIC ${r.value?.sic || ""} peers`.replace("  ", " "));
      sink.peerComparison = { ...pc, source: r.value?.peer_source || "SIC peers" };
      if (!Object.keys(pc.evidence).length) gaps.push(`SIC peer comparison: ${r.value?.peers?.length || 0} peer(s) with data — need at least 3 per metric, so no industry comparison was scored`);
      note("peers", true, Object.keys(pc.evidence).length ? `${r.value?.peers?.length || 0} peers compared` : `${r.value?.peers?.length || 0} peer(s) — need ≥3`, pc.evidence);
    }),
  ];
  const timeout = new Promise(r => setTimeout(() => r("timeout"), timeoutMs));
  const outcome = await Promise.race([Promise.all(jobs).then(() => "done"), timeout]);
  if (outcome === "timeout") {
    closed = true;
    const late = ["proxy", "comment", "rf", "peers", "alleg", "mkt", "reg"].filter(k => !finished.has(k));
    if (late.length) {
      gaps.push(`${late.join(" / ")} did not finish within ${timeoutMs / 1000}s — the register rests on the sources that did; late results are not scored`);
      late.forEach(k => { try { onSource && onSource(k, { ok: false, detail: "timed out", map: null }); } catch { /* ignore */ } });
    }
  }
  // A company that has withdrawn its own ICFR conclusion must not also carry the stale
  // benign "ICFR concluded effective" evidence from the 10-K it withdrew.
  const sup = (sink.allegations?.supersedes || []).map(s => String(s.match || "").toLowerCase()).filter(Boolean);
  if (sup.length) {
    for (const m of maps) for (const tx of Object.keys(m)) {
      m[tx] = (m[tx] || []).filter(e => !(e && sup.some(s => String(e.label || "").toLowerCase().includes(s))));
    }
  }
  return maps;
}

// API key sent on all mutating requests. Set VITE_API_KEY at build time (same
// value as DENDRAI_API_KEY on the server) to authenticate write endpoints.
const _API_KEY = import.meta.env.VITE_API_KEY || "";
const _authHeaders = (extra = {}) => ({
  "Content-Type": "application/json",
  ...(_API_KEY ? { "X-API-Key": _API_KEY } : {}),
  ...extra,
});

// Guards the Pipeline/Assess Risk autosave effects below (dendrai.config,
// dendrai.lastLoop:<ticker>) against "Converting circular structure to JSON"
// crashes. Those payloads carry large, largely-external object graphs
// (profile, output, narrativeResult) built up over a run; if any field ever
// ends up holding a live DOM/Window reference (a chart lib's internal ref, a
// stray event, etc.) instead of plain data, a raw JSON.stringify throws and
// takes the whole autosave — and the screen using it — down with it. This
// drops any BOM object (Window/Document/Node) and de-dupes an already-seen
// object (breaking a genuine reference cycle) instead of throwing, so a
// stray non-serializable reference degrades to a dropped field, not a crash.
// Does not fix the root cause — see the call sites' comments — just keeps
// autosave from being fatal while that's tracked down.
function _safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (key, v) => {
      if (v !== null && typeof v === "object") {
        if ((typeof Window !== "undefined" && v instanceof Window) ||
            (typeof Node !== "undefined" && v instanceof Node)) {
          return undefined;
        }
        if (seen.has(v)) return undefined;
        seen.add(v);
      }
      return v;
    });
  } catch (e) {
    console.warn("_safeStringify: falling back to {} — payload still not serializable:", e);
    return "{}";
  }
}

// A run restored from a stale/corrupted dendrai.lastLoop:<ticker> blob (DB or
// localStorage) can carry a null entry in s2.risks/s3.objectives/s4.maps —
// several write paths across the app (Risk Register conversion, MAP
// generation) build these arrays with a `.filter(Boolean)`-shaped contract
// that a bad edit can silently violate. Every `.find(x => x.id === ...)` over
// these arrays (e.g. the always-mounted AdjustRiskModal/AdjustObjectiveModal
// props below) then throws "Cannot read properties of null" on ANY render,
// not just when that modal opens. Strip nulls once, here, on restore, rather
// than null-guarding every read site across the app.
function _sanitizeRunOutput(output) {
  if (!output || typeof output !== "object") return output;
  const clean = { ...output };
  if (Array.isArray(clean.s2?.risks)) clean.s2 = { ...clean.s2, risks: clean.s2.risks.filter(Boolean) };
  if (Array.isArray(clean.s3?.objectives)) clean.s3 = { ...clean.s3, objectives: clean.s3.objectives.filter(Boolean) };
  if (Array.isArray(clean.s4?.maps)) clean.s4 = { ...clean.s4, maps: clean.s4.maps.filter(Boolean) };
  return clean;
}

function App() {
  // ---- Tweaks ----
  const [tweaks, setTweak] = useTweaks(DEFAULT_TWEAKS);

  // Apply accent, density, and theme at body level
  useEffect(() => {
    document.body.dataset.accent = tweaks.accent;
    document.body.dataset.density = tweaks.density;
    const scheme = tweaks.colorScheme || (tweaks.dark ? "dark" : "light");
    if (scheme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const apply = () => { document.body.dataset.theme = mq.matches ? "dark" : ""; };
      apply();
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    } else {
      document.body.dataset.theme = scheme === "dark" ? "dark" : "";
    }
  }, [tweaks.accent, tweaks.density, tweaks.colorScheme, tweaks.dark]);

  // ---- Background-prefetch lazy screen chunks ----
  // Every screen reachable through nav.jsx/the workflow stepper other than
  // the ones eagerly bundled in src/main.jsx is code-split (React.lazy, see
  // src/lazy-screen.js) — the first navigation to any of them pays for a
  // fresh network fetch + parse of its chunk before it can render. That's
  // the "lag on first open" this warms away. Dynamic import() is idempotent
  // and cached per specifier by the browser/Vite, so calling it here ahead
  // of time just primes that cache; the same lazyGlobal() call the actual
  // screen navigation triggers later resolves instantly from it. Fires once
  // after first paint via requestIdleCallback, one chunk per idle slot, so
  // it never competes with the landing screen's own data fetches or with
  // interaction responsiveness — falls back to a short setTimeout chain on
  // browsers without requestIdleCallback (Safari).
  useEffect(() => {
    const loaders = [
      () => import('./config-screen.jsx'),
      () => import('./ubo-config.jsx'),
      () => import('./user-config.jsx'),
      () => import('./token-usage.jsx'),
      () => import('./model-health.jsx'),
      () => import('./continuous-monitoring.jsx'),
      () => import('./infrastructure-monitoring.jsx'),
      () => import('./ai-inventory.jsx'),
      () => import('./ai-governance.jsx'),
      () => import('./evidence-quality.jsx'),
      () => import('./report-builder.jsx'),
      () => import('./tie-out.jsx'),
      () => import('./pbc-requests.jsx'),
      () => import('./flow.jsx'),
      () => import('./audit-scope.jsx'),
      () => import('./approval-inbox.jsx'),
      () => import('./code-screens.jsx'), // backs both RiskAsCode and PolicyAsCode
      () => import('./scenarios.jsx'),
      () => import('./scenario-analysis.jsx'),
      () => Promise.all([import('./sox-scope.jsx'), import('./sox-hitl.jsx')]),
      () => import('./governance.jsx'),
      () => import('./posture-trend.jsx'),
      () => import('./help.jsx'),
    ];
    let cancelled = false;
    let i = 0;
    const schedule = window.requestIdleCallback
      ? (fn) => window.requestIdleCallback(fn, { timeout: 2000 })
      : (fn) => setTimeout(fn, 300);
    function prefetchNext() {
      if (cancelled || i >= loaders.length) return;
      const loader = loaders[i++];
      // A failed prefetch (offline, flaky connection) just means the real
      // navigation fetches it fresh later — never surface this to the user.
      loader().catch(() => {});
      schedule(prefetchNext);
    }
    schedule(prefetchNext);
    return () => { cancelled = true; };
  }, []);

  // ---- Sidebar config ----
  const [cfg, setCfg] = useState({
    ticker: "ON",
    industry: "Semiconductors",
    focus: ["Revenue Recognition"],
    periodBegin: `Q1 ${new Date().getFullYear()}`,
    periodEnd: `Q4 ${new Date().getFullYear()}`,
    appetiteLevel: "AMBER",
  });
  const [signalSet, setSignalSet] = useState(new Set(["edgar", "peers", "industry", "internal", "fred", "incidents"]));
  const [velocity, setVelocity] = useState(3);
  const [hitl, setHitl] = useState({ risk: true, scope: true, map: false });
  const [rssEnabledFeeds, setRssEnabledFeeds] = useState(() => RSS_ENGINE.FEEDS.map(f => f.id));

  // ---- AI Chat (declared here so it's before the persistence effects that include it) ----
  const [aiChatCfg, setAiChatCfg] = useState({ provider: "claude", buttonLabel: "Ask Claude" });
  const [chatOpen, setChatOpen] = useState(false);
  const [chatSeedQuestion, setChatSeedQuestion] = useState(null);

  // ---- Config persistence (DB primary, localStorage fallback) ----
  const [lastSaved, setLastSaved] = useState(null);
  const cfgLoadedRef = useRef(false);
  // Toast only on the transition into a failing streak, not once per
  // keystroke-triggered autosave while the backend stays down.
  const configSaveFailingRef = useRef(false);
  const loopSaveFailingRef = useRef(false);
  useEffect(() => {
    (async () => {
      const applyConfig = (s) => {
        if (s.cfg) setCfg(c => ({ ...c, ...s.cfg }));
        if (Array.isArray(s.signals)) setSignalSet(new Set(s.signals));
        if (typeof s.velocity === "number") setVelocity(s.velocity);
        if (s.hitl) setHitl(s.hitl);
        const feeds = s.rssEnabledFeeds || s.rss_enabled_feeds;
        if (Array.isArray(feeds)) setRssEnabledFeeds(feeds);
        const chatCfg = s.aiChatCfg || s.ai_chat_cfg;
        if (chatCfg) setAiChatCfg(c => ({ ...c, ...chatCfg }));
        const ts = s.savedAt || s.saved_at;
        if (ts) setLastSaved(ts);
      };
      try {
        const res = await fetch("/api/mcp/config/pipeline");
        if (res.ok) {
          applyConfig(await res.json());
          cfgLoadedRef.current = true;
          return;
        }
      } catch {}
      // Fallback to localStorage when API is unavailable
      try {
        const raw = localStorage.getItem("dendrai.config");
        if (raw) applyConfig(JSON.parse(raw));
      } catch {}
      cfgLoadedRef.current = true;
    })();
  }, []);
  useEffect(() => {
    if (!cfgLoadedRef.current) return;
    const savedAt = Date.now();
    const payload = { cfg, signals: [...signalSet], velocity, hitl, rssEnabledFeeds, aiChatCfg, savedAt };
    // Write-through: localStorage for instant offline access, DB for cross-device persistence
    try { localStorage.setItem("dendrai.config", _safeStringify(payload)); } catch {}
    setLastSaved(savedAt);
    fetch("/api/mcp/config/pipeline", {
      method: "PUT",
      headers: _authHeaders(),
      body: _safeStringify(payload),
    }).then(res => {
      if (res.ok) { configSaveFailingRef.current = false; return; }
      throw new Error(`HTTP ${res.status}`);
    }).catch(() => {
      // Still saved to localStorage above, so no data is lost — this is
      // purely "your config isn't syncing to the server right now."
      if (!configSaveFailingRef.current) {
        configSaveFailingRef.current = true;
        window.showToast?.("Couldn't sync your configuration to the server — saved locally, will retry.", { tone: "warn" });
      }
    });
  }, [cfg, signalSet, velocity, hitl, rssEnabledFeeds, aiChatCfg]);

  // ---- Data modes: mock / live (JS) / mcp (Python servers) ----
  const [liveMode, setLiveMode] = useState(false);
  const [mcpMode, setMcpMode] = useState(true);
  // useDb: when mcpMode=true, use PostgreSQL cache instead of fetching live from EDGAR/FRED
  const [useDb, setUseDb] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const [livefacts, setLivefacts] = useState(null);
  const [fredLive, setFredLive] = useState(null);

  // ---- Pipeline run state ----
  const [running, setRunning] = useState(false);
  // Mirrors `running` for the mount-time restore effect below, which needs
  // the CURRENT value inside a stale closure captured once at mount (a
  // `[]`-dep effect's `running` reference is permanently `false`, its value
  // when the effect was created — reading state directly there can never
  // see a run that started after mount, which is exactly the race this
  // exists to catch).
  const viewTickerRef = useRef(null);     // ticker whose saved run the loop views are showing (when no run is live)
  const restoreDoneRef = useRef(false);
  const cfgTickerRef = useRef("");
  const hasRunRef = useRef(false);
  const pendingReplayRef = useRef(null);
  const _normTicker = (t) => String(t || "").trim().toUpperCase();
  const runningRef = useRef(false);
  useEffect(() => { runningRef.current = running; }, [running]);
  const [hasRun, setHasRun] = useState(false);
  const [stageState, setStageState] = useState({}); // id -> idle/running/done/waiting
  const [gateState, setGateState] = useState({ g1: null, g2: null }); // null / "pending" / "approved" / "overridden"
  const [output, setOutput] = useState({}); // per-stage payload
  const [loopLog, setLoopLog] = useState([]);
  // Overview Hub focus: null = hub overview, else a node id ("s1".."s6" |
  // "g1" | "g2"). Auto-follows the active stage while a run is in progress
  // (runStage below) unless the user manually navigated away — hubPinnedRef
  // tracks that without triggering a re-render. A pending gate always wins
  // focus regardless of pinned, since showGate() awaits a promise the user
  // must resolve before the run can continue — the screen can never be
  // showing something else while that's true.
  const [hubFocus, setHubFocus] = useState(null);
  const hubPinnedRef = useRef(false);
  const goToHub = useCallback(() => { hubPinnedRef.current = running; setHubFocus(null); }, [running]);
  const goToNode = useCallback((id) => { hubPinnedRef.current = running; setHubFocus(id); }, [running]);

  // Pending gate promise resolvers (so the run sequence can await user action)
  const gateResRef = useRef({});
  const runIdRef = useRef(null);
  const loopLogRef = useRef([]);
  const registerSnapshotRef = useRef(null);   // what the internal registers said when this run scored them
  const manualAuditsRef = useRef([]);

  // Auto-generated Risk-as-Code YAML after each loop completion
  const [autoCodeYaml, setAutoCodeYaml] = useState(null);

  // ---- Tabs ----
  // Default landing screen is the Intelligenza Workflow guide; config|pipeline|
  // register|controls|flow|maps|notifs|scope|riskcode|policycode|gov
  //
  // Restored from localStorage so a refresh keeps you where you were. It used
  // to reset to "help" unconditionally, which made refreshing to check whether
  // something had actually saved genuinely misleading: you'd land back on the
  // workflow guide, navigate somewhere, and be unsure what you were looking
  // at. Validated against the nav so a stale or renamed id can't leave the
  // app rendering an empty shell.
  const [activeScreen, setActiveScreen] = useState(() => {
    try {
      const saved = window.localStorage.getItem("dendrai.activeScreen");
      const valid = (window.NAV_SECTIONS || [])
        .flatMap(s => (s.items || []).map(i => i.id));
      return saved && (valid.length === 0 || valid.includes(saved)) ? saved : "help";
    } catch {
      return "help";   // private mode / storage disabled
    }
  });
  useEffect(() => {
    try { window.localStorage.setItem("dendrai.activeScreen", activeScreen); } catch {}
  }, [activeScreen]);

  // Session-only screen-visit tally, for the anticipatory help nudge (see
  // HelpNudge below) — watches activeScreen directly rather than instrumenting
  // every individual onNavigate callsite (nav rail, WorkflowStrip,
  // navigateToScreen, NextActionRail all change activeScreen independently),
  // so no navigation path can silently go untracked.
  const [screenVisitCounts, setScreenVisitCounts] = useState({});
  useEffect(() => {
    setScreenVisitCounts(prev => ({ ...prev, [activeScreen]: (prev[activeScreen] || 0) + 1 }));
  }, [activeScreen]);
  // ---- Command palette (Cmd/Ctrl+K) ----
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    function onKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(o => !o);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  // Same navigation side-effects LeftNav's onNavigate triggers (clear the
  // per-screen deep-link seeds so a stale filter/tab from a previous
  // navigation doesn't leak into an unrelated screen) — shared so the
  // command palette lands exactly like a normal nav click, not a shortcut
  // with different behavior.
  const handleLeftNavigate = useCallback((screen, govTab) => {
    setActiveScreen(screen);
    if (govTab) setActiveGovTab(govTab);
    if (screen === "controls") setUnreadCEM(0);
    setCemInitialTab(null);
    setCemInitialFilter(null);
    setPacInitialProcess(null);
  }, []);

  const [activePipeTab, setActivePipeTab] = useState("stages"); // stages | rss (forecasts/scenarios moved to the rail)
  const [activeRailTab, setActiveRailTab] = useState("rr"); // Risk Register sub-tab: rr | hm | loop (also nudged by the run)
  const [personaOpen, setPersonaOpen] = useState(false);
  const [activeQuarter, setActiveQuarter] = useState("Now");
  const [selectedRiskId, setSelectedRiskId] = useState(null);
  const [selectedPersona, setSelectedPersona] = useState(tweaks.persona);

  // Keep persona pick in sync with tweaks
  useEffect(() => {setSelectedPersona(tweaks.persona);}, [tweaks.persona]);

  // ---- RSS ingestion signals ----
  const [rssSignals, setRssSignals] = useState([]);
  const [rssLastUpdated, setRssLastUpdated] = useState(null);
  const [rssRefreshing, setRssRefreshing] = useState(false);
  // { msg: string, feedsDone: string[] } | null — tracks per-feed progress during pipeline run
  const [rssRunProgress, setRssRunProgress] = useState(null);
  // Run Loop progress: one entry per data-source milestone (stage / gate milestones are
  // derived from stageState / gateState in LoopProgress), plus the live draft register
  // built from whatever evidence has arrived so far (shown in Signal Intake).
  const [loopProgress, setLoopProgress] = useState(null);
  const [intake, setIntake] = useState(null);
  // The recurring schedule now lives on the server (see LoopScheduleControl); this app only
  // REPLAYS the snapshot a scheduled run collected when a reviewer opens it.
  const runLoopRef = useRef(null);
  const replayRef = useRef(null);
  const scheduledReviewIdRef = useRef(null);   // review to close when Gate 1 is decided                 // snapshot being replayed by the current run, if any
  const [pendingReplay, setPendingReplay] = useState(null);
  const [perRiskAppetite, setPerRiskAppetite] = useState({});

  // ---- Narrative analysis results (from S1 AI extract, fed to Gate 1 context) ----
  const [narrativeResult, setNarrativeResult] = useState(null);

  // Periodic RSS refresh while pipeline is running
  useEffect(() => {
    if (!running) return;
    const doRefresh = async () => {
      if (!signalSet.has("industry")) return;
      setRssRefreshing(true);
      try {
        const ingestResult = await RSS_ENGINE.ingestAll({
          enabledFeedIds: rssEnabledFeeds, ticker: cfg.ticker,
          companyName: profileRef.current?.entity?.name || cfg.ticker,
        });
        const freshSigs = RSS_ENGINE.toSignals(ingestResult);
        setRssSignals(freshSigs);
        setRssLastUpdated(Date.now());
      } catch(e) { /* silent */ }
      setRssRefreshing(false);
    };
    const interval = setInterval(doRefresh, 6 * 60 * 60 * 1000); // 6 hours
    return () => clearInterval(interval);
  }, [running, liveMode]);

  // ---- CEM state ----
  const [events, setEvents] = useState([]);
  const [cemFilter, setCemFilter] = useState("all");
  const [cemExpanded, setCemExpanded] = useState(new Set());
  const [notifLog, setNotifLog] = useState([]);
  const [unreadCEM, setUnreadCEM] = useState(0);
  // Approval Inbox badge — combines gate items routed to this user, the
  // broadcast UBO™ telemetry human-review queue, and the AI narrative
  // review queue (persona_brief/audit_report awaiting their pre-delivery
  // check — MODEL_CARD.md known limitation #3), all visible to everyone,
  // first reviewer resolves each for all. Polls independently of which
  // screen is open, unlike Control Tower's own 5s poll which only runs
  // while that screen is mounted — this is the point of a nav badge.
  const [approvalInboxCount, setApprovalInboxCount] = useState(0);
  // Split out from the combined badge above so the workflow strip can show
  // a live "needs you" count per stage (Risk Intelligence = pending gate
  // approvals, Monitoring Intelligence = UBO™ telemetry human-review) —
  // same poll, no new endpoint. aiCount (persona-brief/audit-report review)
  // doesn't map cleanly to one stage, so it stays folded into
  // approvalInboxCount only.
  const [riskGateCount, setRiskGateCount] = useState(0);
  const [monitoringReviewCount, setMonitoringReviewCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function pollApprovals() {
      try {
        const [gateRes, telRes, aiRes] = await Promise.all([
          fetch("/approvals/inbox", { credentials: "include" }),
          fetch(`${window.MCP_API_BASE || "/api/mcp"}/observability/telemetry/human-review`, { credentials: "include" }),
          fetch(`${window.MCP_API_BASE || "/api/mcp"}/ai/review-queue`, { credentials: "include" }),
        ]);
        const gateCount = gateRes.ok ? ((await gateRes.json()).items || []).length : 0;
        const telCount  = telRes.ok  ? ((await telRes.json()).count ?? 0) : 0;
        const aiCount   = aiRes.ok   ? ((await aiRes.json()).count ?? 0) : 0;
        if (!cancelled) {
          setApprovalInboxCount(gateCount + telCount + aiCount);
          setRiskGateCount(gateCount);
          setMonitoringReviewCount(telCount);
        }
      } catch { /* best-effort — badge just stays at its last known value */ }
    }
    pollApprovals();
    const t = setInterval(pollApprovals, 30_000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);
  // Scheduled digest notifications (Feature 5) — same lazy-poll shape as the
  // approvals badge above. check-due is a no-op server-side unless the
  // user's digestFrequency preference interval has elapsed and a new
  // completed run exists for the current ticker, so this is cheap to poll.
  const [digests, setDigests] = useState([]);
  const [unreadDigestCount, setUnreadDigestCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function pollDigests() {
      if (!cfg.ticker) return;
      try {
        const res = await fetch("/api/digests/check-due", {
          method: "POST", credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticker: cfg.ticker }),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        setUnreadDigestCount(data.unread_count || 0);
        if (data.generated && data.digest) setDigests(prev => [data.digest, ...prev]);
      } catch { /* best-effort — badge just stays at its last known value */ }
    }
    pollDigests();
    const t = setInterval(pollDigests, 30_000);
    return () => { cancelled = true; clearInterval(t); };
  }, [cfg.ticker]);
  // Full digest history — fetched lazily on opening the Notifications screen,
  // same fetch-on-tab-select pattern as the Coverage tab (code-screens.jsx).
  useEffect(() => {
    if (activeScreen !== "notifs") return;
    fetch("/api/digests", { credentials: "include" })
      .then(r => r.ok ? r.json() : null)
      .then(data => { if (data) { setDigests(data.digests || []); setUnreadDigestCount(data.unread_count || 0); } })
      .catch(() => {});
  }, [activeScreen]);
  function markDigestRead(id) {
    setDigests(prev => prev.map(d => d.id === id ? { ...d, read_at: new Date().toISOString() } : d));
    setUnreadDigestCount(c => Math.max(0, c - 1));
    fetch(`/api/digests/${id}/read`, { method: "POST", credentials: "include" }).catch(() => {});
  }
  // Deep-link targets for click-through from Continuous Monitoring — only
  // read as each target screen's *initial* tab/process on mount, so a
  // stale value can't stick around: the plain left-nav onNavigate below
  // always clears both, and only navigateToScreen (used by Continuous
  // Monitoring's click-throughs) sets them.
  const [cemInitialTab, setCemInitialTab] = useState(null);
  const [cemInitialFilter, setCemInitialFilter] = useState(null);
  const [pacInitialProcess, setPacInitialProcess] = useState(null);
  const navigateToScreen = useCallback((screen, opts = {}) => {
    if (opts.cemTab) setCemInitialTab(opts.cemTab);
    if (opts.cemFilter) setCemInitialFilter(opts.cemFilter);
    if (opts.pacProcess) setPacInitialProcess(opts.pacProcess);
    if (screen === "ubogov") setUnreadCEM(0);
    // pipelineFocus (a stage id like "s2" or a gate id like "g1") jumps
    // straight into that stage/gate's canvas — without this, navigating to
    // "pipeline" while already on it is a no-op (setActiveScreen bails on an
    // unchanged value), so a NextActionRail cta like "Review risks" did
    // nothing when the user was already on the Risk Intelligence screen.
    if (opts.pipelineFocus) goToNode(opts.pipelineFocus);
    setActiveScreen(screen);
  }, [goToNode]);

  // ---- Governance Intelligence pane ----
  const [govData, setGovData] = useState(null);     // proxy data from DEF 14A
  const [govPeerData, setGovPeerData] = useState(null);
  const [govLoading, setGovLoading] = useState(false);
  const [govFetchError, setGovFetchError] = useState(null);
  // Separate from govFetchError — proxy and peer fetches run independently
  // (Promise.allSettled) and a peer-only failure was previously silent: no
  // error state was ever set for it, so the Peer Benchmarking tab looked
  // identical whether the fetch was never attempted or attempted and failed.
  const [govPeerError, setGovPeerError] = useState(null);
  const [govLastRefresh, setGovLastRefresh] = useState(null);
  const [activeGovTab, setActiveGovTab] = useState("overview");

  // ---- Pipeline screen: peer overlay for the KPI charts + gauges ----
  // The pick list itself is govPeerData.peers (10-K named competitors, falling
  // back to same-SIC peers — see PeerComparePicker in pipeline.jsx); this state
  // is which ones are currently selected (up to MAX_PEER_COMPARE, else the
  // charts get unreadable) and their fetched comparison data. Mirrored in
  // pipeline.jsx's own MAX_PEER_COMPARE for the picker's "at capacity" UI —
  // keep the two in sync if this changes.
  const MAX_PEER_COMPARE = 4;
  const [peerCompareList, setPeerCompareList] = useState([]); // [{ticker, companyName, forecasts, zscore, mscore}]
  const [peerCompareLoading, setPeerCompareLoading] = useState(false);
  const [peerCompareError, setPeerCompareError] = useState(null);

  const addPeerCompare = useCallback(async (rawTicker) => {
    const t = (rawTicker || "").trim().toUpperCase();
    if (!t || peerCompareList.some(p => p.ticker === t)) return;
    if (peerCompareList.length >= MAX_PEER_COMPARE) {
      setPeerCompareError(`Up to ${MAX_PEER_COMPARE} peers at a time — remove one first.`);
      return;
    }
    setPeerCompareLoading(true);
    setPeerCompareError(null);
    try {
      const res = await MCP.fetchFullAnalysis(t, { includeRss: false, includeFred: false });
      const peer = {
        ticker: res.ticker || t,
        companyName: res.company_name || t,
        forecasts: _peerForecastBundle(res),
        zscore: res.altman_zscore?.z_score,
        mscore: res.beneish_mscore?.m_score,
      };
      setPeerCompareList(list => list.some(p => p.ticker === peer.ticker) ? list : [...list, peer]);
    } catch (e) {
      setPeerCompareError(e.message || "Peer fetch failed");
    } finally {
      setPeerCompareLoading(false);
    }
  }, [peerCompareList]);

  const removePeerCompare = useCallback((ticker) => {
    setPeerCompareList(list => list.filter(p => p.ticker !== ticker));
    setPeerCompareError(null);
  }, []);

  const clearPeerCompare = useCallback(() => {
    setPeerCompareList([]);
    setPeerCompareError(null);
  }, []);

  // ---- Audit Scope: DB-backed fallback when Assess Enterprise Risk hasn't
  // been run in this session ----
  const [savedAuditScope, setSavedAuditScope] = useState(null); // { run_id, run_at, objectives }
  const [savedAuditScopeLoading, setSavedAuditScopeLoading] = useState(false);

  // Load-on-demand: land on Audit Scope with no live run in memory (page
  // reload, or navigating here without rerunning the pipeline this session)
  // — pull the last completed run's saved objectives from the DB instead of
  // showing the generic industry-template mock. Cleared whenever a live run
  // exists so the freshly-computed objectives always take priority.
  useEffect(() => {
    if (activeScreen !== "scope" || savedAuditScopeLoading || !cfg.ticker) return;
    if (output.s3?.objectives?.length || savedAuditScope) return;
    setSavedAuditScopeLoading(true);
    MCP.fetchSavedAuditScope(cfg.ticker)
      .then(saved => { if (saved) setSavedAuditScope(saved); })
      .catch(() => {})
      .finally(() => setSavedAuditScopeLoading(false));
  }, [activeScreen, cfg.ticker, output.s3?.objectives, savedAuditScope]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load-on-demand: if you land on Governance Intelligence, or the Pipeline
  // screen's Beneish M-Score gauge needs peer data for benchmarking, without
  // govData/govPeerData in memory (page reload, navigating here without
  // rerunning the pipeline, or the live peer fetch failed while the proxy
  // fetch succeeded) — pull whichever piece is still missing from the DB for
  // this ticker instead of requiring a fresh live EDGAR fetch. govData and
  // govPeerData are checked independently so one succeeding doesn't block
  // retrying the other.
  useEffect(() => {
    if ((activeScreen !== "gov" && activeScreen !== "pipeline") || govLoading || !cfg.ticker) return;
    // Check ticker match, not just truthiness — cfg.ticker resolves asynchronously
    // (the separate config-restore effect above), so this can fire once with the
    // default ticker before the real saved ticker loads. A pure truthiness guard
    // would then treat that first ticker's data as "already loaded" forever and
    // never re-fetch for the real ticker once cfg.ticker updates (same class of
    // bug fixed for last_loop_state — see that effect's comment).
    const tickerU     = cfg.ticker.toUpperCase();
    const proxyStale  = !govData || govData.ticker !== tickerU;
    const peersStale  = !govPeerData || govPeerData.ticker !== tickerU;
    if (!proxyStale && !peersStale) return;
    setGovLoading(true);
    Promise.allSettled([
      proxyStale ? MCP.fetchSavedProxyData(cfg.ticker) : Promise.resolve(null),
      peersStale ? MCP.fetchSavedPeerBenchmarks(cfg.ticker) : Promise.resolve(null),
    ]).then(([proxyRes, peerRes]) => {
      if (proxyStale && proxyRes.status === "fulfilled" && proxyRes.value) setGovData(proxyRes.value);
      if (peersStale && peerRes.status  === "fulfilled") {
        if (peerRes.value) { setGovPeerData(peerRes.value); setGovPeerError(null); }
      } else if (peersStale && peerRes.status === "rejected") {
        setGovPeerError(peerRes.reason?.message || "Saved peer data fetch failed");
      }
      setGovLastRefresh(new Date());
      setGovLoading(false);
    });
  }, [activeScreen, cfg.ticker, govData, govPeerData]); // eslint-disable-line react-hooks/exhaustive-deps

  // Manual refresh for the Board Intelligence screen's RefreshBadge — re-pulls
  // the saved (DB) proxy/peer data unconditionally, bypassing the staleness
  // guard above (which only fires once per ticker match). A full live EDGAR
  // re-pull already happens whenever the Risk Loop itself is re-run; this is
  // just "did anything change in the DB since I loaded this screen."
  const refreshGovData = useCallback(() => {
    if (!cfg.ticker || govLoading) return;
    setGovLoading(true);
    Promise.allSettled([
      MCP.fetchSavedProxyData(cfg.ticker),
      MCP.fetchSavedPeerBenchmarks(cfg.ticker),
    ]).then(([proxyRes, peerRes]) => {
      if (proxyRes.status === "fulfilled" && proxyRes.value) setGovData(proxyRes.value);
      if (peerRes.status  === "fulfilled") {
        if (peerRes.value) { setGovPeerData(peerRes.value); setGovPeerError(null); }
      } else {
        setGovPeerError(peerRes.reason?.message || "Saved peer data fetch failed");
      }
      setGovLastRefresh(new Date());
      setGovLoading(false);
    });
  }, [cfg.ticker, govLoading]);

  // ---- Modals ----
  const [reportOpen, setReportOpen] = useState(false);
  const [evidencePackOpen, setEvidencePackOpen] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideGateNum, setOverrideGateNum] = useState(null);

  // ---- Per-risk approval state (Gate 1) ----
  // { [riskId]: { status: 'pending'|'approved'|'adjusted'|'signed', adjustments?, rationale?, signoffs? } }
  const [riskApprovals, setRiskApprovals] = useState({});
  // Latest approvals for async code (the run closure captures stale state); Stage 6 reads this.
  const riskApprovalsRef = useRef({});
  riskApprovalsRef.current = riskApprovals;
  // Prior-run score history for this ticker, kept so Stage 6 (and re-runs) calibrate against it.
  const riskHistRef = useRef(null);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustingRiskId, setAdjustingRiskId] = useState(null);

  // ---- Per-objective scope approval state (Gate 2) ----
  // { [objId]: { status: 'pending'|'approved'|'adjusted'|'signed', adjustments?, rationale?, signoffs? } }
  const [scopeApprovals, setScopeApprovals] = useState({});
  const [adjustObjOpen, setAdjustObjOpen] = useState(false);
  const [adjustingObjId, setAdjustingObjId] = useState(null);

  // ---- Company profile — built from EDGAR + FRED + RISK_ENGINE during run ----
  // Declared here (ahead of its usual spot below) because the persistence
  // effect's dependency array references it, and dependency arrays are
  // evaluated synchronously during render — a `const` referenced there
  // before its declaration line throws a TDZ ReferenceError, unlike a plain
  // usage inside an effect *callback* body (which only runs after render).
  const [profile, setProfile] = useState(() => RISK_ENGINE.buildProfile("ON", null, "3674", "Semiconductors"));
  const profileRef = useRef(profile);

  // ---- Manual audit plan entries ----
  // Same TDZ reason as `profile` above: also declared here, ahead of its
  // usual spot near addManualAudit/removeManualAudit below, because the
  // persistence effect's dependency array (and payload) reference it. This
  // was the actual cause of the post-login "Cannot access '<var>' before
  // initialization" crash — a real bug in this file, not a Vite/Rollup
  // chunk-splitting issue (confirmed by decoding a production sourcemap:
  // the throw site mapped directly to the dependency array below, at the
  // point it read `manualAudits` — declared, at the time, ~100 lines further
  // down in this same function body). manualAuditsRef itself was already
  // declared early (see above near loopLogRef) — only this useState call
  // was misplaced.
  const [manualAudits, setManualAudits] = useState([]);

  cfgTickerRef.current = cfg.ticker;
  hasRunRef.current = hasRun;
  pendingReplayRef.current = typeof pendingReplay !== "undefined" ? pendingReplay : null;
  // Show a saved run (per-ticker snapshot) in the loop views. Only touches setters and refs, so the
  // mount-time restore and the ticker-change restore below can both use it.
  const applyLoop = (s) => {
    if (s.output)                                    setOutput(_sanitizeRunOutput(s.output));
    const ss = s.stageState || s.stage_state;
    if (ss)                                          setStageState(ss);
    const gs = s.gateState || s.gate_state;
    if (gs)                                          setGateState(gs);
    const ll = s.loopLog || s.loop_log;
    if (ll)                                          { setLoopLog(ll); loopLogRef.current = ll; }
    if (s.hasRun || s.has_run)                       setHasRun(true);
    if (s.livefacts)                                 setLivefacts(s.livefacts);
    const pra = s.perRiskAppetite || s.per_risk_appetite;
    if (pra)                                         setPerRiskAppetite(pra);
    const ra = s.riskApprovals || s.risk_approvals;
    if (ra)                                          setRiskApprovals(ra);
    const sa = s.scopeApprovals || s.scope_approvals;
    if (sa)                                          setScopeApprovals(sa);
    const ma = s.manualAudits || s.manual_audits;
    if (ma)                                          { setManualAudits(ma); manualAuditsRef.current = ma; }
    const nr = s.narrativeResult || s.narrative_result;
    if (nr)                                          setNarrativeResult(nr);
    const hf = s.hubFocus ?? s.hub_focus;
    if (hf !== undefined)                            setHubFocus(hf);
    // profile holds the actual chart data (forecasts.revenue/margin/eps/...)
    // rendered by pipeline.jsx — without restoring it, stage/gate state comes
    // back as "complete" but the charts silently show the hardcoded mock
    // default profile instead of the last real run's data.
    if (s.profile)                                   setProfile(s.profile);
    // runId is a ref (not state) because it's mutated mid-run without
    // needing a re-render — but that also means it was never part of the
    // restore, so every runId-scoped fetch (SOX scope, approval status,
    // etc.) silently got null on a fresh page load even though the rest
    // of the run looked "restored". Mutating it here is safe before the
    // setters above trigger their re-render — same pattern already used
    // for loopLogRef/manualAuditsRef alongside their setState calls.
    const rid = s.runId || s.run_id;
    if (rid)                                          runIdRef.current = rid;
  };

  // ---- Last loop persistence — DB primary, localStorage fallback ----
  useEffect(() => {
    (async () => {
      // Last-run state is saved per-ticker (see api_server.py's _loop_state_key)
      // so restoring shows the last run for the ticker actually configured,
      // not whichever ticker anyone last ran the loop for. The config-restore
      // effect above sets React state asynchronously, so cfg.ticker isn't
      // reliably readable here yet — resolve the ticker independently instead
      // of racing that effect (this GET is cheap and idempotent).
      let ticker = cfg.ticker;
      try {
        const cfgRes = await fetch("/api/mcp/config/pipeline");
        if (cfgRes.ok) {
          const cfgBody = await cfgRes.json();
          ticker = cfgBody?.cfg?.ticker || ticker;
        }
      } catch {}
      try {
        const res = await fetch(`/api/mcp/loop/last-state?ticker=${encodeURIComponent(ticker)}`);
        if (res.ok) {
          const body = await res.json();
          // A live run (runLoop()/rerunFromS3()) can start and reach a gate
          // — setting e.g. gateState.g1 = "pending" — before this mount-time
          // fetch resolves, especially on a slow connection or a user who
          // clicks Run immediately on page load. Applying a stale snapshot
          // at that point clobbers the live gate state right back to
          // whatever was last saved (often null, or an already-resolved
          // gate from a prior run), which silently swaps Gate 1's per-risk
          // review table for the plain "not pending" banner with no way to
          // confirm — looking exactly like the loop is "stuck" post-Gate-1
          // with nothing left to click. If a run is already live by the
          // time this resolves, its own state is authoritative — skip.
          if (runningRef.current) return;
          viewTickerRef.current = _normTicker(ticker);
          applyLoop(body);
          return;
        }
      } catch {}
      // Fallback to localStorage when API is unavailable
      try {
        if (runningRef.current) return;
        const raw = localStorage.getItem(`dendrai.lastLoop:${ticker}`);
        if (raw) { viewTickerRef.current = _normTicker(ticker); applyLoop(JSON.parse(raw)); }
      } catch {}
    })().finally(() => { if (!viewTickerRef.current) viewTickerRef.current = _normTicker(cfgTickerRef.current); restoreDoneRef.current = true; });
  }, []);

  // ---- Switching the company in Mission Control: show THAT company's last run ----
  // The restore above runs once at page load, so changing the ticker used to leave the previous company's
  // run on screen. Once the ticker settles (debounced, so typing "NV" on the way to "NVDA" loads nothing),
  // load that ticker's saved run, or clear the loop views when it has none. Nothing is deleted: the old
  // company's run stays saved and comes back when you switch back.
  useEffect(() => {
    if (!restoreDoneRef.current) return;
    const want = _normTicker(cfg.ticker);
    if (!want) return;
    const timer = setTimeout(async () => {
      if (runningRef.current || pendingReplayRef.current) return;
      const onScreen = hasRunRef.current ? _normTicker(profileRef.current?.entity?.ticker) : viewTickerRef.current;
      if (want === onScreen) return;
      let saved = null;
      try {
        const res = await fetch(`/api/mcp/loop/last-state?ticker=${encodeURIComponent(want)}`);
        if (res.ok) saved = await res.json();
      } catch {}
      if (!saved) {
        try { const raw = localStorage.getItem(`dendrai.lastLoop:${want}`); if (raw) saved = JSON.parse(raw); } catch {}
      }
      // The ticker may have changed again, or a run started, while we were fetching.
      if (runningRef.current || _normTicker(cfgTickerRef.current) !== want) return;
      clearLoopView();
      viewTickerRef.current = want;
      if (saved) { applyLoop(saved); log(`Showing the last saved run for ${want}`); }
    }, 700);
    return () => clearTimeout(timer);
  }, [cfg.ticker]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!hasRun) return;
    const payload = {
      output,
      stageState,
      gateState,
      loopLog,
      hasRun,
      livefacts,
      perRiskAppetite,
      riskApprovals,
      scopeApprovals,
      manualAudits,
      narrativeResult,
      hubFocus,
      profile,
      runId: runIdRef.current,
      savedAt: Date.now(),
    };
    // Keyed by the ticker this profile/run actually belongs to (profile is
    // built by RISK_ENGINE.buildProfile, which always stamps entity.ticker) —
    // deliberately NOT cfg.ticker, the live config-field input. cfg.ticker was
    // in this effect's deps until it was found to cause data loss: editing the
    // ticker field after a run (e.g. typing a new ticker to configure the next
    // analysis) changes cfg.ticker on every keystroke without re-running the
    // loop, re-firing this effect each time and overwriting that new, not-yet-
    // run ticker's last-saved state with this stale profile. Confirmed live in
    // the production DB — app_config held last_loop_state:S / :SW / :SWK /
    // :SWKS entries, one per keystroke, each clobbering the previous ticker's
    // real (zscore-bearing) run with someone else's stale data.
    const runTicker = profile?.entity?.ticker || cfg.ticker;
    // Write-through: localStorage for instant offline access, DB for persistence.
    try { localStorage.setItem(`dendrai.lastLoop:${runTicker}`, _safeStringify(payload)); } catch {}
    fetch(`/api/mcp/loop/last-state?ticker=${encodeURIComponent(runTicker)}`, {
      method: "PUT",
      headers: _authHeaders(),
      body: _safeStringify(payload),
    }).then(res => {
      if (res.ok) { loopSaveFailingRef.current = false; return; }
      throw new Error(`HTTP ${res.status}`);
    }).catch(() => {
      if (!loopSaveFailingRef.current) {
        loopSaveFailingRef.current = true;
        window.showToast?.("Couldn't sync this run's state to the server — saved locally, will retry.", { tone: "warn" });
      }
    });
    // Every field the payload above actually reads must be a dependency —
    // otherwise a change to e.g. gateState/stageState alone (opening Gate 1,
    // dispositioning a risk row) never re-fires this effect, and the
    // persisted snapshot silently falls behind until output/profile/hasRun
    // next change for an unrelated reason. A page refresh (or a fresh /
    // second browser tab loading the same ticker) in that window restores
    // the STALE snapshot — e.g. gateState still {g1:null} even though the
    // live session already has Gate 1 open and pending — which looks
    // exactly like "the gate never triggered" with no banner to click,
    // even though the run genuinely is sitting at that gate. cfg.ticker is
    // the one deliberate omission (see the runTicker comment above); every
    // other field in `payload` needs to be here.
  }, [hasRun, output, profile, stageState, gateState, loopLog, livefacts,
      perRiskAppetite, riskApprovals, scopeApprovals, manualAudits, narrativeResult, hubFocus]);

  const auth = window.useAuth ? window.useAuth() : null;
  const auditorName = auth?.user?.display_name || auth?.user?.username || "Auditor";

  // Development-environment gate for dev-only nav items (currently just
  // Exception Management) — see deploy_env.py. Backend independently 404s
  // the underlying endpoints outside Development, so this is purely a nav
  // visibility concern, not the enforcement boundary.
  const [isDevEnv, setIsDevEnv] = React.useState(false);
  React.useEffect(() => {
    window.MCP.fetchEnvironment().then(e => setIsDevEnv(e.isDev)).catch(() => {});
  }, []);

  // ---- Appearance persistence (accent/density/colorScheme, per-user via
  // auth.users.preferences — follows the account across browsers/machines,
  // not just this one). Hydrate once the user is known, then start saving
  // on change; the ref guard stops the initial DEFAULT_TWEAKS render from
  // overwriting whatever's already saved server-side before hydration runs. ----
  const prefsHydratedRef = useRef(false);
  useEffect(() => {
    if (auth?.user === undefined) return; // still loading session
    if (auth?.user?.preferences && Object.keys(auth.user.preferences).length) {
      setTweak(auth.user.preferences);
    }
    prefsHydratedRef.current = true;
  }, [auth?.user]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!prefsHydratedRef.current || !auth?.user) return;
    fetch("/auth/users/me/preferences", {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accent: tweaks.accent, density: tweaks.density, colorScheme: tweaks.colorScheme,
        digestFrequency: tweaks.digestFrequency,
      }),
    }).catch(() => {});
  }, [tweaks.accent, tweaks.density, tweaks.colorScheme, tweaks.digestFrequency]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Resizable panels: left navigation, right panel, AI chat, top band.
  // Kept in localStorage straight away (works signed-out / without a database) and saved to the
  // account (auth.users.preferences.panelSizes) so sizes follow the user across browsers. ----
  const [panelSizes, setPanelSizes] = useState(() => {
    try { return window.cleanPanelSizes(JSON.parse(localStorage.getItem("dendrai.panelSizes") || "null")); } catch { return {}; }
  });
  const panelSizesRef = useRef(panelSizes);
  panelSizesRef.current = panelSizes;
  const panelSaveTimer = useRef(null);
  useEffect(() => {
    if (auth?.user === undefined) return;
    const saved = window.cleanPanelSizes(auth?.user?.preferences?.panelSizes);
    if (Object.keys(saved).length) {
      setPanelSizes(saved);
      try { localStorage.setItem("dendrai.panelSizes", JSON.stringify(saved)); } catch {}
    }
  }, [auth?.user]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelLive = useCallback((key, v) => setPanelSizes(s => ({ ...s, [key]: v })), []);
  const panelCommit = useCallback((key, v) => {
    const next = { ...panelSizesRef.current };
    if (v == null) delete next[key]; else next[key] = v;
    setPanelSizes(next);
    try { localStorage.setItem("dendrai.panelSizes", JSON.stringify(next)); } catch {}
    if (!auth?.user) return;
    clearTimeout(panelSaveTimer.current);
    panelSaveTimer.current = setTimeout(() => {
      fetch("/auth/users/me/preferences", {
        method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ panelSizes: next }),
      }).catch(() => {});
    }, 400);
  }, [auth?.user]);
  // ---- Collapsible side panes (left navigation, right Live Register rail). Same storage path as
  // the sizes: localStorage for instant paint, account preference (panelCollapsed) for every browser. ----
  const cleanCollapsed = (raw) => {
    const out = {};
    if (raw && typeof raw === "object") for (const k of ["nav", "rail"]) if (typeof raw[k] === "boolean") out[k] = raw[k];
    return out;
  };
  const [panelCollapsed, setPanelCollapsed] = useState(() => {
    try { return cleanCollapsed(JSON.parse(localStorage.getItem("dendrai.panelCollapsed") || "null")); } catch { return {}; }
  });
  const panelCollapsedRef = useRef(panelCollapsed);
  panelCollapsedRef.current = panelCollapsed;
  const collapseSaveTimer = useRef(null);
  useEffect(() => {
    if (auth?.user === undefined) return;
    const saved = cleanCollapsed(auth?.user?.preferences?.panelCollapsed);
    if (Object.keys(saved).length) {
      setPanelCollapsed(saved);
      try { localStorage.setItem("dendrai.panelCollapsed", JSON.stringify(saved)); } catch {}
    }
  }, [auth?.user]); // eslint-disable-line react-hooks/exhaustive-deps
  const togglePane = useCallback((key) => {
    const next = { ...panelCollapsedRef.current, [key]: !panelCollapsedRef.current[key] };
    setPanelCollapsed(next);
    try { localStorage.setItem("dendrai.panelCollapsed", JSON.stringify(next)); } catch {}
    if (!auth?.user) return;
    clearTimeout(collapseSaveTimer.current);
    collapseSaveTimer.current = setTimeout(() => {
      fetch("/auth/users/me/preferences", {
        method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ panelCollapsed: next }),
      }).catch(() => {});
    }, 300);
  }, [auth?.user]);
  const PANE_STRIP = 34;
  const navOff = !!panelCollapsed.nav;
  const railOff = !!panelCollapsed.rail;
  const panelDef = window.panelDefaults(tweaks.density);
  const navW  = panelSizes.navW  ?? panelDef.navW;
  const railW = panelSizes.railW ?? panelDef.railW;
  const chatW = panelSizes.chatW ?? panelDef.chatW;
  const topH  = panelSizes.topH ?? null;
  const topRef = useRef(null);

  // ---- Logging helper ----
  const log = useCallback((msg) => {
    const entry = { ts: new Date().toISOString(), msg };
    loopLogRef.current = [...loopLogRef.current, entry];
    setLoopLog(loopLogRef.current);
  }, []);

  const addManualAudit = useCallback((audit) => {
    setManualAudits(prev => {
      const next = [...prev, audit];
      manualAuditsRef.current = next;
      return next;
    });
    log(`Manual audit added: ${audit.title} · ${audit.when} · linked to ${audit.riskId}`);
  }, [log]);
  const removeManualAudit = useCallback((id) => {
    setManualAudits(prev => {
      const next = prev.filter(a => a.id !== id);
      manualAuditsRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => { profileRef.current = profile; }, [profile]);

  // TEMPORARY (redact-mode.js): tell the screen-recording redactor which
  // company to hide and which screen is showing — it stays off on Setup
  // ("config"), where the real company has to be selectable.
  useEffect(() => {
    window.DENDRAI_REDACT?.update({
      tickers: [cfg.ticker],
      names: [profile?.entity?.name],
      screen: activeScreen,
    });
  }, [cfg.ticker, profile?.entity?.name, activeScreen]);

  // ---- HITL gates ----
  const showGate = (n) => new Promise((res) => {
    gateResRef.current[n] = res;
    // A pending gate always wins focus, overriding a manual pin — this
    // promise can't resolve until the user acts on it, so the hub can never
    // be showing something else while it's outstanding.
    hubPinnedRef.current = false;
    setHubFocus(`g${n}`);
    setGateState((prev) => ({ ...prev, [`g${n}`]: "pending" }));
    if (n === 1) {
      const risksNow = (output.s2?.risks) || profileRef.current?.risks || [];
      const init = {};
      risksNow.forEach(r => { init[r.id] = { status: "pending" }; });
      setRiskApprovals(init);
      setPerRiskAppetite(prev => {
        const next = {};
        risksNow.forEach(r => { next[r.id] = prev[r.id] || cfg.appetiteLevel || "AMBER"; });
        return { ...prev, ...next };
      });
    }
    if (n === 2) {
      const objsNow = (output.s3?.objectives) || profileRef.current?.objectives || [];
      const init = {};
      objsNow.forEach(o => { init[o.id] = { status: "pending" }; });
      setScopeApprovals(init);
    }
  });

  // ---- Real approval workflow: submit a preparer disposition, get back the
  // resolved status (submitted-to-manager, or auto-approved if no manager) ----
  const submitApprovalTask = useCallback(async (gateType, itemRef, itemLabel, disposition, adjustments, rationale, aiSuggested) => {
    if (!mcpMode || !runIdRef.current) return null;
    try {
      const result = await MCP.prepareApprovalTask({
        runId: runIdRef.current, gateType, itemRef, itemLabel, disposition, adjustments, rationale, aiSuggested,
      });
      return result.task;
    } catch (e) {
      log(`Approval submission failed: ${e.message}`);
      return null;
    }
  }, [mcpMode, log]);

  // ---- Per-risk HITL handlers ----
  const approveRisk = useCallback((riskId) => {
    const risk = (output.s2?.risks || []).find(r => r.id === riskId);
    setRiskApprovals(prev => ({ ...prev, [riskId]: { ...(prev[riskId]||{}), status: "approved" } }));
    log(`Risk ${riskId}: APPROVED as scored by ${auditorName}`);
    submitApprovalTask("risk", riskId, risk?.name, "approved", null, null);
  }, [auditorName, log, output.s2?.risks, submitApprovalTask]);

  const openAdjustRisk = useCallback((riskId) => {
    setAdjustingRiskId(riskId);
    setAdjustOpen(true);
  }, []);

  const submitAdjustment = useCallback(async (payload) => {
    const id = adjustingRiskId;
    if (!id) return;
    const risk = (output.s2?.risks || []).find(r => r.id === id);
    const adjustments = { name: payload.name, category: payload.category, rag: payload.rag, score: payload.score, velocity: payload.velocity, ce: payload.ce, _isNew: false };
    const task = await submitApprovalTask("risk", id, payload.name || risk?.name, "adjusted", adjustments, payload.rationale, payload.ai_suggested);
    setRiskApprovals(prev => ({
      ...prev,
      [id]: {
        status: task?.status || "submitted",
        adjustments,
        rationale: payload.rationale,
        adjustedBy: auditorName,
        adjustedAt: Date.now(),
        managerName: task?.manager_name || null,
      }
    }));
    log(task?.status === "approved"
      ? `Risk ${id}: ADJUSTED by ${auditorName} — auto-approved (no manager configured)`
      : `Risk ${id}: ADJUSTED by ${auditorName} — routed to ${task?.manager_name || "your manager"} for review`);
    setAdjustOpen(false);
    setAdjustingRiskId(null);
  }, [adjustingRiskId, auditorName, log, output.s2?.risks, submitApprovalTask]);

  const approveAllRemainingRisks = useCallback(() => {
    // Newly-added risks (_isNew) are excluded — they still require individual
    // assessment via Adjust before they can be approved, same as the per-row gate.
    const risksNow = output.s2?.risks || [];
    const newRiskIds = new Set(risksNow.filter(r => r._isNew).map(r => r.id));
    setRiskApprovals(prev => {
      const next = { ...prev };
      Object.keys(next).forEach(id => {
        if (next[id].status === "pending" && !newRiskIds.has(id)) {
          next[id] = { ...next[id], status: "approved" };
          const risk = risksNow.find(r => r.id === id);
          submitApprovalTask("risk", id, risk?.name, "approved", null, null);
        }
      });
      return next;
    });
    log(`Bulk-approve: all remaining pending risks accepted by ${auditorName}`);
  }, [auditorName, log, output.s2?.risks, submitApprovalTask]);

  // ---- Per-objective HITL handlers (Gate 2) ----
  const approveObjective = useCallback((objId) => {
    const obj = (output.s3?.objectives || []).find(o => o.id === objId);
    setScopeApprovals(prev => ({ ...prev, [objId]: { ...(prev[objId]||{}), status: "approved" } }));
    log(`Objective ${objId}: APPROVED as scoped by ${auditorName}`);
    submitApprovalTask("objective", objId, obj?.objective, "approved", null, null);
  }, [auditorName, log, output.s3?.objectives, submitApprovalTask]);

  const openAdjustObjective = useCallback((objId) => {
    setAdjustingObjId(objId);
    setAdjustObjOpen(true);
  }, []);

  const submitObjAdjustment = useCallback(async (payload) => {
    const id = adjustingObjId;
    if (!id) return;
    const adjustments = {
      objective: payload.objective,
      priority: payload.priority,
      sprint: payload.sprint,
      hours: payload.hours,
      linked_risks: payload.linked_risks,
      controls: payload.controls,
      residualRiskReduction: payload.residualRiskReduction,
      _isNew: false,
    };
    const task = await submitApprovalTask("objective", id, payload.objective, "adjusted", adjustments, payload.rationale, payload.ai_suggested);
    setScopeApprovals(prev => ({
      ...prev,
      [id]: {
        status: task?.status || "submitted",
        adjustments,
        rationale: payload.rationale,
        adjustedBy: auditorName,
        adjustedAt: Date.now(),
        managerName: task?.manager_name || null,
      }
    }));
    log(task?.status === "approved"
      ? `Objective ${id}: ADJUSTED by ${auditorName} — auto-approved (no manager configured)`
      : `Objective ${id}: ADJUSTED by ${auditorName} — routed to ${task?.manager_name || "your manager"} for review`);
    setAdjustObjOpen(false);
    setAdjustingObjId(null);
  }, [adjustingObjId, auditorName, log, submitApprovalTask]);

  const approveAllRemainingObjectives = useCallback(() => {
    const objsNow = output.s3?.objectives || [];
    setScopeApprovals(prev => {
      const next = { ...prev };
      Object.keys(next).forEach(id => {
        if (!next[id] || next[id].status === "pending") {
          next[id] = { status: "approved" };
          const obj = objsNow.find(o => o.id === id);
          submitApprovalTask("objective", id, obj?.objective, "approved", null, null);
        }
      });
      return next;
    });
    log(`Bulk-approve: all remaining objectives accepted by ${auditorName}`);
  }, [auditorName, log, output.s3?.objectives, submitApprovalTask]);

  // prefillText/linkedRiskRefs let a caller (e.g. an Auditor Takeaway "Add to
  // scope" button on the M-Score/Z-Score gauges) seed a real starting point
  // instead of the generic placeholder — the user still reviews/edits via the
  // same AdjustObjectiveModal that opens immediately after either way.
  const addObjective = useCallback((prefillText, linkedRiskRefs = []) => {
    const newId = `OBJ-${String((output.s3?.objectives?.length || 0) + 1).padStart(2, "0")}`;
    const newObj = {
      id: newId,
      objective: prefillText || "New audit objective — click Edit to define scope",
      priority: "P2",
      linked_risks: linkedRiskRefs,
      controls: [],
      hours: 40,
      sprint: 1,
      _isNew: true,
    };
    setOutput(prev => ({
      ...prev,
      s3: { ...(prev.s3 || {}), objectives: [...(prev.s3?.objectives || []), newObj] },
    }));
    setScopeApprovals(prev => ({ ...prev, [newId]: { status: "pending" } }));
    log(`Added new objective ${newId}`);
    setAdjustingObjId(newId);
    setAdjustObjOpen(true);
  }, [output.s3?.objectives?.length, log]);

  const addRisk = useCallback(() => {
    const risksNow = output.s2?.risks || [];
    const newId = `R-${String(risksNow.length + 1).padStart(2, "0")}`;
    const newRisk = {
      id: newId,
      name: "New risk — click Assess to score",
      category: "Operational",
      score: 1,
      velocity: 0,
      ce: "ADEQUATE",
      rag: "G",
      _isNew: true,
    };
    setOutput(prev => ({
      ...prev,
      s2: { ...(prev.s2 || {}), risks: [...(prev.s2?.risks || []), newRisk] },
    }));
    setRiskApprovals(prev => ({ ...prev, [newId]: { status: "pending" } }));
    log(`Added new risk ${newId}`);
    setAdjustingRiskId(newId);
    setAdjustOpen(true);
  }, [output.s2?.risks, log]);

  // Grey Swan event that is not on the register: add its risk category as a draft and send it through
  // Gate 1. It is a draft (_isNew), so it is never bulk-approved: a reviewer has to score it and a
  // manager approves the adjustment, like any other new risk.
  const addGreySwanRisk = useCallback((event, txId) => {
    const cat = RISK_ENGINE.CATALOG_BY_ID && RISK_ENGINE.CATALOG_BY_ID[txId];
    const risksNow = output.s2?.risks || [];
    if (!cat || risksNow.some(r => r.id === txId)) return;
    const newRisk = {
      id: txId, name: cat.name, category: cat.category,
      score: event.starting_score ?? 4.5, velocity: 0, ce: "ADEQUATE", rag: event.starting_rag || "G",
      evidence: [{ label: `Added from Grey Swan scenario: ${event.name}`, points: 0, source: "Grey Swan" }],
      _isNew: true, _source: "grey_swan", _origin: event.name,
    };
    setOutput(prev => ({ ...prev, s2: { ...(prev.s2 || {}), risks: [...(prev.s2?.risks || []), newRisk] } }));
    setRiskApprovals(prev => ({ ...prev, [txId]: { status: "pending" } }));
    setGateState(prev => ({ ...prev, g1: "pending" }));
    log(`Grey Swan "${event.name}" added to the risk loop as ${cat.name}; sent to Gate 1 for review`);
  }, [output.s2?.risks, log]);

  // Each item's disposition is already persisted individually as it's actioned
  // (submitApprovalTask, above) — confirming the gate just unblocks the pipeline
  // and folds any adjustments into output.sN so downstream stages see them.
  // Manager review happens asynchronously afterward via the Approval Inbox and
  // does not block pipeline progression.
  // Reviewer acknowledgement of a flagged 8-K at Gate 1 (stored on the Stage 2
  // payload so it travels with the run into reports and saved sessions).
  const ackGateFlag = useCallback((accession) => {
    setOutput(prev => {
      const r = prev.s2?.routing;
      if (!r) return prev;
      const acks = { ...(r.acks || {}), [accession]: { by: auditorName, at: Date.now() } };
      return { ...prev, s2: { ...prev.s2, routing: { ...r, acks, blockMsg: null } } };
    });
    log(`Gate 1: 8-K ${accession} acknowledged by ${auditorName}`);
  }, [auditorName, log]);

  const approveGate = (n) => {
    if (n === 1) {
      const routing = output.s2?.routing;
      const unacked = (routing?.gateFlags || []).filter(f => f.flag === "forces_gate_signoff" && !(routing.acks || {})[f.accession]);
      const noData = routing?.dataQuality?.status === "unavailable";
      const msg = unacked.length
        ? `Approval blocked: acknowledge ${unacked.length} flagged 8-K event(s) (bankruptcy / receivership) first.`
        : noData ? "Approval blocked: no usable data was retrieved, so nothing was assessed. Use Override and record a reason."
        : null;
      if (msg) {
        setOutput(prev => prev.s2?.routing ? { ...prev, s2: { ...prev.s2, routing: { ...prev.s2.routing, blockMsg: msg } } } : prev);
        log(msg);
        return;
      }
    }
    const isResolved = (a) => a?.status === "approved" || a?.status === "submitted" || a?.status === "manager_approved";
    if (n === 1) {
      setOutput(prev => {
        const orig = prev.s2?.risks || [];
        const merged = orig.map(r => {
          const a = riskApprovals[r.id];
          if (a && isResolved(a) && a.status !== "approved" && a.adjustments) {
            return { ...r, ...a.adjustments };
          }
          return r;
        });
        return { ...prev, s2: { ...(prev.s2||{}), risks: merged } };
      });
      const adjusted = Object.values(riskApprovals).filter(a => a.status !== "approved" && isResolved(a)).length;
      log(`Gate ${n} review: CONFIRMED — ${Object.values(riskApprovals).filter(a=>a.status==="approved").length} accepted, ${adjusted} adjusted and routed for review`);
    } else if (n === 2) {
      setOutput(prev => {
        const orig = prev.s3?.objectives || [];
        const merged = orig.map(o => {
          const a = scopeApprovals[o.id];
          if (a && isResolved(a) && a.status !== "approved" && a.adjustments) {
            return { ...o, ...a.adjustments };
          }
          return o;
        });
        return { ...prev, s3: { ...(prev.s3||{}), objectives: merged } };
      });
      const adjObjs = Object.values(scopeApprovals).filter(a => a.status !== "approved" && isResolved(a)).length;
      log(`Gate 2 review: CONFIRMED — ${Object.values(scopeApprovals).filter(a=>a.status==="approved").length} objectives accepted, ${adjObjs} adjusted and routed for review`);
    } else {
      log(`Gate ${n} review: APPROVED`);
    }
    setGateState((prev) => ({ ...prev, [`g${n}`]: "approved" }));
    if (n === 1) closeScheduledReview("approved");
    const res = gateResRef.current[n];
    if (res) {res({ ok: true });delete gateResRef.current[n];}
  };
  const requestOverride = (n) => {
    setOverrideGateNum(n);
    setOverrideOpen(true);
  };
  // Gate 1 decided on a scheduled run's snapshot: close that review so the owner and manager
  // stop being reminded. Best-effort — the gate decision itself must never depend on it.
  const closeScheduledReview = (resolution) => {
    const id = scheduledReviewIdRef.current;
    if (!id) return;
    scheduledReviewIdRef.current = null;
    MCP.resolveScheduledReview(id, resolution).catch(e => log(`Could not close scheduled review ${id}: ${e.message}`));
  };
  const confirmOverride = (reason) => {
    const n = overrideGateNum;
    log(`Gate ${n} review: OVERRIDDEN — ${reason}`);
    setGateState((prev) => ({ ...prev, [`g${n}`]: "overridden" }));
    if (n === 1) closeScheduledReview("overridden");
    setOverrideOpen(false);
    const res = gateResRef.current[n];
    if (res) {res({ ok: false, reason });delete gateResRef.current[n];}
  };

  // ---- Open a scheduled run's review ----
  // A scheduled run (server side) collected every input and is waiting at Gate 1. Opening it
  // loads that snapshot, applies the run's options, then replays it through the normal loop —
  // same scorer, same stages, same gate — so the reviewer sees exactly the data of that moment.
  async function openScheduledReview(reviewId) {
    try {
      const rv = await MCP.fetchScheduledReview(reviewId);
      const snap = rv.snapshot;
      if (!snap?.payloads?.full_analysis) throw new Error("the snapshot has no financial analysis");
      const o = snap.options || {};
      setActiveScreen("pipeline");
      if (Array.isArray(o.signals) && o.signals.length) setSignalSet(new Set(o.signals));
      if (Array.isArray(o.rssEnabledFeeds)) setRssEnabledFeeds(o.rssEnabledFeeds);
      setCfg(c => ({ ...c, ticker: rv.ticker, ...(o.industry ? { industry: o.industry } : {}), ...(o.appetiteLevel ? { appetiteLevel: o.appetiteLevel } : {}) }));
      setPendingReplay({ reviewId, ticker: rv.ticker, snapshot: snap, collectedAt: snap.collected_at });
    } catch (e) {
      log(`Could not open scheduled review ${reviewId}: ${e.message}`);
      alert(`Could not open that review: ${e.message}`);
    }
  }
  // Start the replay only once cfg.ticker has actually changed (runLoop reads it from this render).
  useEffect(() => {
    if (!pendingReplay || running || cfg.ticker !== pendingReplay.ticker) return;
    const pr = pendingReplay;
    setPendingReplay(null);
    runLoopRef.current && runLoopRef.current({ replay: pr.snapshot, reviewId: pr.reviewId });
  }, [pendingReplay, cfg.ticker, running]);
  // Notification bell → "Open review", and a ?review=<id> deep link from a Slack / Teams message.
  useEffect(() => {
    const onOpen = (e) => e.detail?.id && openScheduledReview(e.detail.id);
    window.addEventListener("dendrai:open-review", onOpen);
    try {
      const id = new URLSearchParams(window.location.search).get("review");
      if (id && /^\d+$/.test(id)) {
        openScheduledReview(Number(id));
        window.history.replaceState({}, "", window.location.pathname);   // don't re-open on reload
      }
    } catch { /* no URL access — the bell still works */ }
    return () => window.removeEventListener("dendrai:open-review", onOpen);
  }, []);

  // ---- Run loop ----
  const speed = tweaks.runSpeed || 1;
  const t = (ms) => new Promise((res) => setTimeout(res, ms / speed));

  function buildTrace({ assumptions = [], decisions = [], obstacles = [], conclusion = "" }) {
    return { assumptions, decisions, obstacles, conclusion };
  }

  async function runStage(id, payload, durationMs = 1400) {
    setStageState((prev) => ({ ...prev, [id]: "running" }));
    if (tweaks.autoExpand && !hubPinnedRef.current) {
      setHubFocus(id);
    }
    log(`Stage ${id.toUpperCase()} starting`);
    await t(durationMs);
    // Stamp when each risk was assessed — the Disclosure Risk layer
    // (disclosure-risk.js) needs this to flag stale assessments. A risk that
    // already carries assessedAt (e.g. carried over from a restored session)
    // keeps its original date rather than being refreshed by a re-render.
    if (id === "s2" && Array.isArray(payload?.risks)) {
      const now = new Date().toISOString();
      payload = { ...payload, risks: payload.risks.map(r => r && !r.assessedAt ? { ...r, assessedAt: now } : r) };
    }
    setOutput((prev) => ({ ...prev, [id]: payload }));
    setStageState((prev) => ({ ...prev, [id]: "done" }));
    log(`Stage ${id.toUpperCase()} complete`);
  }

  // ---- Run progress + live intake ----
  const mile = (id, status, note) => setLoopProgress(p => p
    ? { ...p, items: p.items.map(i => i.id === id ? { ...i, status, note: note ?? i.note } : i) } : p);
  // Anything still pending/active when ingestion ends did not run in this mode.
  const settleMilestones = () => setLoopProgress(p => p
    ? { ...p, items: p.items.map(i => i.status === "pending" || i.status === "active" ? { ...i, status: "skipped", note: i.note || "not run" } : i) } : p);
  // Same deterministic scorer Stage 2 uses, run over the evidence that has arrived so far.
  const publishIntake = (maps, sigs) => {
    try {
      const sig = buildSignalEvidence(sigs || [], sigs || []);
      const sc = RISK_ENGINE.scoreTaxonomy([...(maps || []), sig.evidence]);
      setIntake({ risks: sc.risks, notAssessed: sc.notAssessed, sources: [...(maps || []), ...(Object.keys(sig.evidence).length ? [sig.evidence] : [])], updatedAt: Date.now() });
    } catch { /* the draft is a convenience — never let it break the run */ }
  };

  async function runLoop(opts) {
    // onClick passes the click event as `opts`; only an explicit {replay} means a replay.
    replayRef.current = opts && opts.replay ? opts.replay : null;
    const replayReviewId = opts && opts.replay ? opts.reviewId : null;
    scheduledReviewIdRef.current = replayReviewId || null;
    setRunning(true);
    setIntake(null);
    setLoopProgress({
      startedAt: Date.now(),
      items: INTAKE_MILESTONES.map(m => {
        const off = (m.id === "rss" && !signalSet.has("industry"))
          || (m.id === "comp" && (!signalSet.has("industry") || rssEnabledFeeds.length === 0))
          || (m.id === "fred" && !signalSet.has("fred"))
          || (["rf", "k8", "proxy", "comment", "rfc", "peers", "alleg", "mkt"].includes(m.id) && (cfg.isPrivate || /^PVT-/i.test(cfg.ticker || "")))
          || (m.id === "reg" && !signalSet.has("registers"))
          || (m.id === "rf" && !signalSet.has("edgar"));
        return { ...m, status: off ? "skipped" : "pending", note: off ? "not applicable / switched off" : undefined };
      }),
    });
    setHasRun(false);
    setLoopLog([]);
    runIdRef.current = null;
    loopLogRef.current = [];
    registerSnapshotRef.current = null;
    manualAuditsRef.current = [];
    setStageState({});
    setOutput({});
    setGateState({ g1: null, g2: null });
    setEvents([]);
    setNotifLog([]);
    hubPinnedRef.current = false;
    setHubFocus(tweaks.autoExpand ? "s1" : null);
    setSelectedRiskId(null);
    setRiskApprovals({});
    // livefacts is only ever written by the Live-mode branch below
    // (setLivefacts(extracted)/setLivefacts(null) on failure) — MCP mode
    // (the default) never touches it at all, so without this reset it
    // silently carries over whatever ticker's data was last fetched in Live
    // mode, displayed as if it belonged to the ticker running right now
    // (e.g. "Revenue (FY)" showing a previous company's figure). Reset here
    // so every run starts from a clean slate regardless of which mode ran
    // last, not just on an explicit Reset click.
    setLivefacts(null);
    log(replayRef.current
      ? `Replaying the scheduled run collected ${replayRef.current.collected_at || ""} (no new data is fetched; scoring happens now)`
      : "Loop started");
    if (replayReviewId) log(`Scheduled review ${replayReviewId} opened for Gate 1`);
    try { await _runLoopBody(); } catch (err) {
      log(`Run error: ${err?.message || err}`);
      setRunning(false);
    }
  }

  runLoopRef.current = runLoop;

  async function _runLoopBody() {

    // --- Data ingestion: MCP (Python servers) OR Live JS OR Mock ---
    let currentRssSignals = [...rssSignals];
    let _capturedCemEvents = [];
    // Evidence trail for the taxonomy scorer + HITL transparency. Every source
    // contributes {taxonomyId: [evidence]}; scoring happens once, in
    // RISK_ENGINE.scoreTaxonomy, so no source can double-count another.
    let _eventRouting = { gateFlags: [], unrouted: [] };
    let _factorsResult = null;
    let _proxyPromise = null, _commentPromise = null, _rfPromise = null, _peerP = null, _allegPromise = null, _mktPromise = null;
    const _evidenceGaps = [];

    // Private companies (synthetic PVT-<SLUG> ticker, see PrivateCompanyForm /
    // POST /company/private) have no SEC filings — every EDGAR-only call below
    // (risk factors, 8-K events, proxy, peers, direct XBRL fetch) would just
    // 404/error for one, so skip them rather than let each fail individually.
    // The financial ratios themselves still come through: MCP mode's
    // run_full_analysis branches on this internally (see build_company_xbrl).
    const isPrivateTicker = cfg.isPrivate || /^PVT-/i.test(cfg.ticker || "");

    // A replay answers every collection call from the stored snapshot; a live run hits the network.
    const API = replayRef.current ? MCP.replayApi(replayRef.current) : MCP;
    // Opt-in: the registers describe the audited company only, so they never ride along on an arbitrary ticker.
    const _regPromise = (mcpMode && signalSet.has("registers")) ? API.fetchInternalRegisters() : null;
    if (_regPromise) _regPromise.catch(() => {});

    if (mcpMode) {
      // ── MCP mode: delegate all ingestion to Python predictive analytics server ──
      setLiveStatus("Calling Python MCP servers…");
      log("MCP: Starting full analysis…");
      try {
        mile("fa", "active", "ratios, scores, forecasts");
        const mcpResult = await API.fetchFullAnalysis(cfg.ticker, {
          industry:      cfg.industry,
          includeRss:   signalSet.has("industry"),
          includeFred:  signalSet.has("fred"),
          useDb,
          periodBegin:   cfg.periodBegin,
          periodEnd:     cfg.periodEnd,
          persona:       selectedPersona,
          appetiteLevel: cfg.appetiteLevel,
        });

        if (mcpResult._db_id) runIdRef.current = mcpResult._db_id;
        mile("fa", "done", `${mcpResult.risk_scores?.risks?.length || 0} categories from ratios`);

        const industry = mcpResult.industry || cfg.industry || RISK_ENGINE.sic2industry(mcpResult.sic);
        setLiveStatus(`MCP OK · ${mcpResult.company_name} · ${industry}`);
        log(`MCP: ${mcpResult.ticker} · ${industry} · ${mcpResult.risk_scores?.risks?.length || 0} risks scored`);

        // Build template profile for narrative text (objectives, MAPs, controls)
        const templateProfile = RISK_ENGINE.buildProfile(cfg.ticker, null, mcpResult.sic, industry);

        // Override synthetic forecast history with real EDGAR quarterly series from MCP
        const _mcpForecast = mcpResult.forecast;
        if (_mcpForecast) {
          const _toQL = (d) => { if (!d) return null; const [y,m] = d.slice(0,7).split('-').map(Number); return `Q${Math.ceil(m/3)}-${String(y).slice(-2)}`; };
          const { fcLabels } = RISK_ENGINE.quarterBoundaries();

          const revHist = (_mcpForecast.history || []).slice(-20).map(p => ({
            q: _toQL(p.quarter_end) || p.quarter_end,
            v: +(p.value / 1e6).toFixed(0),
          }));
          if (revHist.length >= 4) {
            templateProfile.forecasts.revenue.history = revHist;
            // Replace simple trend-based forecast with MCP ensemble forecast points
            if (_mcpForecast.forecasts?.length) {
              templateProfile.forecasts.revenue.forecast = _mcpForecast.forecasts.map((f, i) => ({
                q:    fcLabels[i] || `H${i + 1}`,
                base: +(f.point / 1e6).toFixed(0),
                lo:   +(f.ci_lower / 1e6).toFixed(0),
                hi:   +(f.ci_upper / 1e6).toFixed(0),
              }));
            }
          }

          const mgHist = (_mcpForecast.margin_history || []).slice(-20).map(p => ({
            q: _toQL(p.quarter_end) || p.quarter_end,
            v: +p.value.toFixed(1),
          }));
          if (mgHist.length >= 4) {
            templateProfile.forecasts.margin.history = mgHist;
            // Use ensemble forecast from Python if available; fall back to trend extrapolation
            if (_mcpForecast.margin_forecast?.forecasts?.length) {
              templateProfile.forecasts.margin.forecast = _mcpForecast.margin_forecast.forecasts.map((f, i) => ({
                q:    fcLabels[i] || `H${i + 1}`,
                base: +f.point.toFixed(1),
                lo:   +f.ci_lower.toFixed(1),
                hi:   +f.ci_upper.toFixed(1),
              }));
            } else {
              // Trend extrapolation: use average of last 4Q change, not a fixed constant
              const lastMG = mgHist[mgHist.length - 1].v;
              const n = Math.min(4, mgHist.length - 1);
              const step = n > 0 ? (lastMG - mgHist[mgHist.length - 1 - n].v) / n * 0.5 : 0;
              templateProfile.forecasts.margin.forecast = fcLabels.map((q, i) => ({
                q,
                base: +(lastMG + step * (i + 1)).toFixed(1),
                lo:   +(lastMG + step * (i + 1) - 2.5).toFixed(1),
                hi:   +(lastMG + step * (i + 1) + 2.5).toFixed(1),
              }));
            }
          }
        }

        // Override synthetic analyst KPI series with real EDGAR data from MCP
        const _as = mcpResult.analyst_series;
        if (_as) {
          const { fcLabels: fcL } = RISK_ENGINE.quarterBoundaries();
          const _toQL2 = (d) => { if (!d) return null; const [y,m] = d.slice(0,7).split('-').map(Number); return `Q${Math.ceil(m/3)}-${String(y).slice(-2)}`; };
          const _mapQ  = (series, scale, digits) =>
            (series || []).slice(-20).map(p => ({ q: _toQL2(p.quarter_end) || p.quarter_end, v: +(p.value / scale).toFixed(digits) }));
          const _linFc = (hist, labels, digits) => {
            if (!hist?.length) return null;
            const last = hist[hist.length - 1].v;
            const step = hist.length >= 2 ? (last - hist[hist.length - 2].v) * 0.5 : 0;
            return labels.map((q, i) => {
              const b = +(last + step * (i + 1)).toFixed(digits);
              return { q, base: b, lo: +(b - Math.abs(last) * 0.10).toFixed(digits), hi: +(b + Math.abs(last) * 0.10).toFixed(digits) };
            });
          };

          if (_as.eps?.length >= 4) {
            const h = _mapQ(_as.eps, 1, 2);
            templateProfile.forecasts.eps.history  = h;
            templateProfile.forecasts.eps.forecast = _as.eps_forecast?.forecasts?.length
              ? _as.eps_forecast.forecasts.map((f, i) => ({ q: fcL[i] || `H${i+1}`, base: +f.point.toFixed(2), lo: +f.ci_lower.toFixed(2), hi: +f.ci_upper.toFixed(2) }))
              : _linFc(h, fcL, 2) ?? templateProfile.forecasts.eps.forecast;
          }
          if (_as.op_margin?.length >= 4) {
            const h = _mapQ(_as.op_margin, 1, 1);
            templateProfile.forecasts.opMargin.history  = h;
            templateProfile.forecasts.opMargin.forecast = _as.op_margin_forecast?.forecasts?.length
              ? _as.op_margin_forecast.forecasts.map((f, i) => ({ q: fcL[i] || `H${i+1}`, base: +f.point.toFixed(1), lo: +f.ci_lower.toFixed(1), hi: +f.ci_upper.toFixed(1) }))
              : _linFc(h, fcL, 1) ?? templateProfile.forecasts.opMargin.forecast;
          }
          if (_as.net_income?.length >= 4) {
            const h = _mapQ(_as.net_income, 1e6, 0);
            templateProfile.forecasts.netIncome.history  = h;
            templateProfile.forecasts.netIncome.forecast = _linFc(h, fcL, 0) ?? templateProfile.forecasts.netIncome.forecast;
          }
          if (_as.fcf?.length >= 4) {
            const h = _mapQ(_as.fcf, 1e6, 0);
            templateProfile.forecasts.fcf.history  = h;
            templateProfile.forecasts.fcf.forecast = _linFc(h, fcL, 0) ?? templateProfile.forecasts.fcf.forecast;
          }
          if (_as.ebitda?.length >= 4) {
            const h = _mapQ(_as.ebitda, 1e6, 0);
            templateProfile.forecasts.ebitda.history  = h;
            templateProfile.forecasts.ebitda.forecast = _linFc(h, fcL, 0) ?? templateProfile.forecasts.ebitda.forecast;
          }
        }

        // Override placeholder M-Score/Z''-Score with real values computed
        // server-side from live EDGAR data (buildProfile was called with
        // fin=null above, so ratios.mscore/zscore are neutral placeholders
        // until overridden here).
        const _bm = mcpResult.beneish_mscore;
        if (_bm?.m_score != null) {
          templateProfile.forecasts.mscore = {
            m: _bm.m_score,
            band: _bm.rag_status === "Red" ? "ELEVATED" : _bm.rag_status === "Amber" ? "GRAY ZONE" : "NORMAL",
            key_driver: _bm.inputs?.dsri > 1.15 ? "DSRI (receivables quality)" : _bm.inputs?.tata > 0.04 ? "TATA (accrual quality)" : "SGI (sales growth)",
            thresholds: { red: -1.78, amber: -2.22 },
            // Backend reports which indices it couldn't compute (neutral 1.0 used).
            defaulted: _bm.defaulted ?? ["AQI", "DEPI", "SGAI", "LVGI"],
            vars: { DSRI: _bm.inputs?.dsri ?? 1.0, GMI: _bm.inputs?.gmi ?? 1.0, AQI: _bm.inputs?.aqi ?? 1.0, SGI: _bm.inputs?.sgi ?? 1.0, DEPI: _bm.inputs?.depi ?? 1.0, SGAI: _bm.inputs?.sgai ?? 1.0, LVGI: _bm.inputs?.lvgi ?? 1.0, TATA: _bm.inputs?.tata ?? 0.0 },
          };
        }
        const _az = mcpResult.altman_zscore;
        if (_az?.z_score != null) {
          templateProfile.forecasts.zscore = {
            z: _az.z_score,
            band: _az.rag_status === "Red" ? "DISTRESS" : _az.rag_status === "Amber" ? "GRAY ZONE" : "SAFE",
            key_driver: _az.inputs?.x1 < 0 ? "X1 (working capital deficit)" : _az.inputs?.x4 < 0.3 ? "X4 (negative book equity)" : "X3 (operating profitability)",
            thresholds: { distress: 1.1, grey: 2.6 },
          };
        }
        // Financial Risk Pipeline: JE velocity / liquidity shift / inventory
        // divergence — passed straight through, same shape
        // check_financial_risk_pipeline() returns server-side.
        if (mcpResult.financial_risk_pipeline) {
          templateProfile.forecasts.financialRiskPipeline = mcpResult.financial_risk_pipeline;
        }

        // Dynamically-detected material accounts — industry-template
        // (manufacturing/financial_services/saas) + materiality-ratio based,
        // see material_accounts_tool.py — beyond the fixed revenue/margin/
        // eps/etc. set built above. Best-effort and never fatal to the run:
        // everything above has already succeeded by this point.
        try {
          mile("mat", "active");
          const matResult = await API.fetchMaterialAccounts(cfg.ticker);
          const materialAccts = (matResult?.accounts || []).filter(a => a.is_material);
          if (materialAccts.length) {
            const fcResult = await API.forecastMaterialAccounts(cfg.ticker);
            const bundles = fcResult?.forecasts || {};
            const { fcLabels: fcLabelsMA } = RISK_ENGINE.quarterBoundaries();
            const _toQLma = (d) => { if (!d) return null; const [y,m] = d.slice(0,7).split('-').map(Number); return `Q${Math.ceil(m/3)}-${String(y).slice(-2)}`; };
            templateProfile.forecasts.materialAccounts = materialAccts.map(acc => {
              const bundle = bundles[acc.metric]?.forecast;
              const history = (bundle?.history || []).slice(-20).map(p => ({
                q: _toQLma(p.quarter_end) || p.quarter_end,
                v: +(p.value / 1e6).toFixed(2),
              }));
              const forecast = bundle?.forecasts?.length
                ? bundle.forecasts.map((f, i) => ({
                    q:    fcLabelsMA[i] || `H${i + 1}`,
                    base: +(f.point / 1e6).toFixed(2),
                    lo:   +(f.ci_lower / 1e6).toFixed(2),
                    hi:   +(f.ci_upper / 1e6).toFixed(2),
                  }))
                : [];
              return {
                metric: acc.metric, label: acc.label, parent: acc.parent,
                ratio: acc.ratio, industryGroup: acc.industry_group, source: acc.source,
                baseMetric: acc.base_metric, unit: "$M", history, forecast,
              };
            })
            // An account with fewer than 8 quarters of history (or none at
            // all) comes back with an empty history/forecast from
            // run_forecast_backtest — dropped here rather than shown as an
            // empty chart.
            .filter(a => a.history.length > 0);
          }
          mile("mat", "done", `${materialAccts.length} material`);
        } catch (matErr) {
          mile("mat", "failed", matErr.message);
          log(`Material-account detection skipped: ${matErr.message}`);
        }

        // Same placeholder problem as mscore/zscore above — templateProfile.ratios
        // is {} (buildProfile was called with fin=null), which silently breaks any
        // consumer keyed on it (e.g. Coverage Gap Analysis's quant-model-gap check).
        // Map the backend's snake_case financial_ratios onto risk-engine.js's
        // camelCase field names.
        const _fr = mcpResult.financial_ratios;
        if (_fr) {
          templateProfile.ratios = {
            ...templateProfile.ratios,
            // Absolute dollars (annual, from XBRL). Without these every dollar figure
            // downstream (grey swan, scenarios, stress tests) had no revenue to scale
            // from and silently used a made-up $1-2B fallback.
            rev:          _fr.revenue_now,
            revP:         _fr.revenue_prev,
            cash:         _fr.liquid_now ?? _fr.cash_now,
            assets:       _fr.assets_now,
            revGrowth:    _fr.revenue_growth,
            grossMargin:  _fr.gross_margin,
            rdIntensity:  _fr.rd_intensity,
            sgaIntensity: _fr.sga_intensity,
            niMargin:     _fr.net_margin,
            assetGrowth:  _fr.asset_growth,
            cashRatio:    _fr.cash_ratio,
            fcfMargin:    _fr.fcf_margin,
            tata:         _fr.tata,
            dsri:         _fr.dsri,
            sgi:          _fr.sgi,
          };
        }

        // Evidence-scored taxonomy: the backend ships per-category evidence; the
        // score is derived below from ALL sources together. `catalogRows` lets
        // RSS signals attach to a category even before it has any score.
        const evidenceMaps = [MCP.taxonomyEvidenceFromMcp(mcpResult.risk_scores)];
        const catalogRows = RISK_ENGINE.CATALOG.map(c => ({ id: c.id, name: c.name, category: c.category }));
        publishIntake(evidenceMaps, currentRssSignals);
        if (signalSet.has("industry")) mile("rss", "active");

        // MCP RSS signals → Loop signal format (industry feeds from predictive analytics)
        if (mcpResult.rss_signals && signalSet.has("industry")) {
          const rssSigs = MCP.mapRssSignals(mcpResult, catalogRows);
          currentRssSignals = rssSigs;
          setRssSignals(currentRssSignals);
          setRssLastUpdated(Date.now());
          mile("rss", "done", `${rssSigs.length} signals, ${rssSigs.filter(s => (s.velocity || 0) > 0).length} weighted`);
          publishIntake(evidenceMaps, currentRssSignals);
          log(`MCP RSS industry: ${rssSigs.length} signals (${rssSigs.filter(s => (s.velocity || 0) > 0).length} relevant to this entity)`);
        }

        if (signalSet.has("industry") && !(mcpResult.rss_signals)) mile("rss", "failed", "no RSS section returned");

        // Compliance RSS (BIS/CISA/SEC/Fed/EPA) — server-side cached, supplement industry signals
        if (signalSet.has("industry") && rssEnabledFeeds.length > 0) {
          try {
            mile("comp", "active");
            const rssFeeds = RSS_ENGINE.FEEDS.filter(f => rssEnabledFeeds.includes(f.id));
            setRssRunProgress({ msg: "Fetching compliance feeds via MCP…", feedsDone: [] });
            const complianceResult = await API.ingestRssFeeds(rssEnabledFeeds, { ticker: cfg.ticker });
            // Mark all feeds that came back ok as done for the progress display
            const doneFeedIds = complianceResult.feeds
              .filter(r => r.fetchStatus === "ok")
              .map(r => r.feed.id);
            setRssRunProgress({ msg: "Compliance feeds complete", feedsDone: doneFeedIds });
            const complianceSigs = complianceResult.feeds.flatMap(r =>
              r.articles.filter(a => a.velocity > 0)
            );
            currentRssSignals = [...currentRssSignals, ...complianceSigs];
            setRssSignals(currentRssSignals);
            setRssLastUpdated(Date.now());
            mile("comp", "done", `${complianceSigs.length} signals`);
            publishIntake(evidenceMaps, currentRssSignals);
            log(`MCP compliance RSS: ${complianceSigs.length} signals · ${complianceResult.live_feeds} live · ${complianceResult.feeds.filter(r => r.cached).length} cached`);
            setRssRunProgress(null);
          } catch(e) {
            setRssRunProgress(null);
            mile("comp", "failed", e.message || "fetch failed");
            log(`MCP compliance RSS: ${e.message || "fetch failed"}`);
          }
        }

        if (signalSet.has("fred") && !mcpResult.macro_leading_indicators) mile("fred", "failed", "no indicators returned");
        // MCP FRED indicators → Loop signal format (appended to RSS)
        if (mcpResult.macro_leading_indicators && signalSet.has("fred")) {
          const fredSigs = MCP.mapFredSignals(mcpResult);
          currentRssSignals = [...currentRssSignals, ...fredSigs];
          setFredLive(mcpResult.macro_leading_indicators);
          mile("fred", "done", `${fredSigs.length} indicators`);
          publishIntake(evidenceMaps, currentRssSignals);
          log(`MCP FRED: ${fredSigs.length} macro indicators`);
        }

        // Expose financial ratios in the same shape live-data.js uses
        setLivefacts({
          entity: mcpResult.company_name,
          ticker: mcpResult.ticker,
          cik:    mcpResult.cik,
          ...mcpResult.financial_ratios,
        });

        // Item 1A risk factors → enrich risk narratives with filing snippets
        if (signalSet.has("edgar") && !isPrivateTicker) {
          try {
            mile("rf", "active");
            const factors = await API.fetchRiskFactors(cfg.ticker);
            _factorsResult = factors;   // snippets are attached after scoring
            mile("rf", "done", `${factors.filings?.length || 0} filings parsed`);
            log(`MCP Risk Factors: ${factors.filings?.length || 0} filings parsed, snippets matched`);
          } catch(e) { mile("rf", "failed", e.message); log(`MCP Risk Factors unavailable: ${e.message}`); }
        }

        // 8-K material events → seed CEM with real events
        if (!isPrivateTicker) try {
          mile("k8", "active");
          const eightK = await API.fetch8kEvents(cfg.ticker);
          const cemEvs = MCP.map8kToCemEvents(eightK);
          {
            const rs = MCP.eightKRoutingSummary(eightK);
            evidenceMaps.push(rs.evidence);
            publishIntake(evidenceMaps, currentRssSignals);
            _eventRouting = { gateFlags: rs.gateFlags, unrouted: rs.unrouted, boardRotation: rs.boardRotation, sayOnPay: rs.sayOnPay };
            const nMapped = cemEvs.filter(e => e.mappingStatus === "mapped").length;
            const nReview = cemEvs.filter(e => e.mappingStatus === "review").length;
            log(`MCP 8-K routing: ${nMapped} mapped to risk categories, ${nReview} need review, ${rs.unrouted.length} not scored (ignored / stale)`);
            rs.gateFlags.forEach(f => log(`⚠ 8-K flag ${f.flag} — filing ${f.accession} (${f.date}) needs reviewer attention at Gate 1`));
          }
          if (cemEvs.length) {
            _capturedCemEvents = cemEvs;
            setEvents(cemEvs);
            cemEvs.forEach(ev => {
              TIERS.filter(t => t.sevs.includes(ev.severity)).forEach(tier => {
                const msg = notifMsgFor(tier, ev);
                const sentAt = Date.now();
                setEvents(prev => prev.map(e => e.id === ev.id
                  ? { ...e, notifs: [...(e.notifs||[]), { tid: tier.id, tier: tier.label, msg, sentAt, status: "sent", ackAt: null }] }
                  : e));
                setNotifLog(prev => [{ tier: tier.label, control: ev.control, msg, status: "sent", sentAt }, ...prev]);
              });
            });
            log(`MCP 8-K Events: ${cemEvs.length} material events loaded into CEM`);
            setUnreadCEM(u => u + cemEvs.length);
          }
          mile("k8", "done", `${cemEvs.length} filing(s) routed`);
        } catch(e) { mile("k8", "failed", e.message); log(`MCP 8-K Events unavailable: ${e.message}`); }

        // Proxy data + peer benchmarks → Governance pane (fire and forget, non-blocking).
        // Neither applies to a private company — no proxy filings, and SIC-peer
        // benchmarking needs a resolved SIC/CIK the private path doesn't have.
        if (isPrivateTicker) {
          log("Governance/Peers: skipped — no SEC filings for a private company");
        } else
        {
        setGovLoading(true);
        setGovFetchError(null);
        setGovPeerError(null);
        ["proxy", "comment", "rfc", "peers", ...(signalSet.has("registers") ? ["reg"] : [])].forEach(k => mile(k, "active"));
        const _peerPromise = (_peerP = API.fetchPeerBenchmarks(cfg.ticker));
        _proxyPromise = API.fetchProxyData(cfg.ticker);
        _commentPromise = API.fetchCommentLetters(cfg.ticker);
        // Sequenced after the proxy fetch: both parse multi-MB filings server-side, and
        // running them concurrently is what the heavy-endpoint limiter exists to prevent.
        _rfPromise = Promise.allSettled([_proxyPromise]).then(() => API.fetchRiskFactorChanges(cfg.ticker, { operating_income: mcpResult.financial_ratios?.operating_income_now, equity: mcpResult.financial_ratios?.equity_now }));
        // Also multi-MB filing reads server-side (NT 10-Q, 10-Q, 10-K, 8-Ks): sequenced after the 10-K diff.
        _allegPromise = Promise.allSettled([_rfPromise]).then(() => API.fetchAllegations(cfg.ticker));
        // Form 4 XML + 13D reads: sequenced last so the heavy 10-K / 10-Q reads above finish first.
        _mktPromise = Promise.allSettled([_allegPromise]).then(() => API.fetchMarketSignals(cfg.ticker));
        Promise.allSettled([_proxyPromise, _peerPromise]).then(([proxyRes, peerRes]) => {
          if (proxyRes.status === "fulfilled") { setGovData(proxyRes.value); setGovFetchError(null); }
          if (peerRes.status  === "fulfilled") { setGovPeerData(peerRes.value); setGovPeerError(null); }
          setGovLastRefresh(new Date());
          if (proxyRes.status === "rejected" && peerRes.status === "rejected") {
            setGovFetchError(proxyRes.reason?.message || "MCP server unreachable — ensure api_server.py is running");
            log(`MCP Governance: server unreachable — ${proxyRes.reason?.message || "connection refused"}`);
          } else if (peerRes.status === "rejected") {
            // Peer fetch alone can fail (10-K competitor extraction + per-peer XBRL
            // enrichment is slow) without tripping the "both failed" branch above —
            // log it AND surface it on the Peer Benchmarking tab itself (govPeerError)
            // — previously this was only ever visible in the loop log, so the tab
            // looked identical whether the fetch was never attempted or attempted
            // and failed, which is what actually reads as "nothing happens."
            const peerErrMsg = peerRes.reason?.message || "unknown error";
            log(`MCP Peers: fetch failed — ${peerErrMsg}`);
            setGovPeerError(peerErrMsg);
          }
          setGovLoading(false);
          if (proxyRes.status === "fulfilled") log(`MCP Governance: proxy data loaded`);
          if (peerRes.status  === "fulfilled") log(`MCP Peers: ${peerRes.value?.peers?.length || 0} peers with data (${peerRes.value?.peer_source || "SIC peers"})`);
        });
        }

        // DEF 14A board KRIs + SEC comment letters. Awaited (bounded) so governance
        // and regulatory evidence can move scores in Stage 2 — previously these
        // were fire-and-forget and never reached the register at all.
        if (!isPrivateTicker) {
          setLiveStatus("Waiting for DEF 14A / SEC comment letters…");
          // Each source is folded into the register (and checked off) the moment it lands.
          const _govMile = { proxy: "proxy", comment: "comment", rf: "rfc", peers: "peers", alleg: "alleg", mkt: "mkt", reg: "reg" };
          await awaitGovernanceEvidence(_proxyPromise, _commentPromise, _rfPromise, _peerP,
            { grossMargin: mcpResult.financial_ratios?.gross_margin, revGrowth: mcpResult.financial_ratios?.revenue_growth,
              mscore: mcpResult.beneish_mscore?.m_score, zscore: mcpResult.altman_zscore?.z_score },
            _evidenceGaps, _eventRouting, 90000, (key, r) => {
              if (r.map) { evidenceMaps.push(r.map); publishIntake(evidenceMaps, currentRssSignals); }
              mile(_govMile[key], r.ok ? "done" : "failed", r.detail);
            }, _allegPromise, _mktPromise, _regPromise);
        } else {
          _evidenceGaps.push("Private company: no SEC filings, proxy or comment letters — filing-based categories are Not assessed");
          // The internal registers do not depend on SEC filings, so they still apply to a private audited company.
          if (_regPromise) {
            mile("reg", "active");
            await awaitGovernanceEvidence(null, null, null, null, {}, _evidenceGaps, _eventRouting, 90000, (key, r) => {
              if (r.map) { evidenceMaps.push(r.map); publishIntake(evidenceMaps, currentRssSignals); }
              mile("reg", r.ok ? "done" : "failed", r.detail);
            }, null, null, _regPromise);
          }
        }
        if (mcpResult.predecessor) {
          _evidenceGaps.push(`Successor registrant: ${cfg.ticker} now trades under a new holding company with no filing history of its own — financials and 10-K evidence come from the predecessor ${mcpResult.predecessor.name} (CIK ${mcpResult.predecessor.cik}), identified from its ${mcpResult.predecessor.via}`);
        }
        registerSnapshotRef.current = _eventRouting.internalRegisters || null;
        _evidenceGaps.forEach(g => log(`Evidence gap: ${g}`));

        // Segment/geography-specific risks (segment_risk_tool.py, Coverage Cube
        // Phase 3) — real Concentration/Decline/Divergence risk from the
        // entity's own filed segment data. Concatenated onto the taxonomy:
        // they are additional, company-specific risks (the "hybrid" half of the
        // model), competing for audit-scope slots on their real scores.
        const scored = RISK_ENGINE.scoreTaxonomy(evidenceMaps);
        let enrichedRisks = scored.risks;
        if (_factorsResult) enrichedRisks = MCP.enrichRisksFromFactors(enrichedRisks, _factorsResult);
        const segmentRisks = MCP.mapSegmentRisks(mcpResult);
        if (segmentRisks.length) log(`MCP Segment Risks: ${segmentRisks.length} segment-tagged risk(s)`);
        const allRisks = [...enrichedRisks, ...segmentRisks];

        // Everything derived from the risk set (objectives, MAPs, scenarios,
        // grey swan, risk flow, personas, loop view) is rebuilt from the FINAL
        // register — buildProfile() ran before any evidence existed.
        const dataQuality = {
          status: scored.risks.length === 0 ? "unavailable" : _evidenceGaps.length ? "partial" : "complete",
          assessed: scored.risks.length, notAssessed: scored.notAssessed.length, gaps: _evidenceGaps,
        };
        profileRef.current = {
          ...RISK_ENGINE.refreshForRisks(templateProfile, allRisks, cfg.ticker, industry,
            // News, regulatory-feed and economic-indicator signals from this run steer which Grey Swan is chosen and how big it is
            { fitted: mcpResult.scenario_probabilities || null, events: mcpResult.event_probabilities || null, signals: currentRssSignals.map(x => ({ src: x.src, title: x.title, label: x.label, snippet: x.snippet, feedName: x.feedName, relevance: x.relevance, velocity: x.velocity, delta: x.delta, rag: x.rag })) }),
          notAssessed: scored.notAssessed, evidenceMaps, factorsResult: _factorsResult,
          eventRouting: _eventRouting, dataQuality,
        };
        setProfile(profileRef.current);
        // Forecasts/ratios/riskFlow are already fully computed at this point —
        // flip hasRun here (not at loop end) so Stage 1 charts and HITL 1
        // (which fires after Stage 2, long before the loop finishes) actually
        // have data to show instead of rendering blank until Stage 6 completes.
        setHasRun(true);
        log(`Profile: ${templateProfile.entity.name} · ${industry} · ${allRisks.length} risks (MCP-scored)`);

      } catch (e) {
        mile("fa", "failed", e.message);
        log(`MCP error: ${e.message} · no analysis data available`);
        setLiveStatus(`MCP unavailable: ${e.message}`);
        // There is no placeholder register: with no data
        // every category is "Not assessed". Say so loudly (Gate 1 banner,
        // Approve disabled — Override with a reason is the only way through)
        // instead of letting an empty or placeholder register look like a result.
        const fallback = RISK_ENGINE.buildProfile(cfg.ticker, null, null, cfg.industry);
        fallback.evidenceMaps = [];
        fallback.eventRouting = _eventRouting;
        fallback.dataQuality = { status: "unavailable", assessed: 0, notAssessed: fallback.notAssessed.length,
          gaps: [`Analysis service unavailable: ${e.message}`] };
        profileRef.current = fallback;
        setProfile(fallback);
        setHasRun(true);
      }

    } else {
      // ── Live JS mode or Mock mode ─────────────────────────────────────────────

      // RSS ingest — live fetch only, no simulation fallback
      if (signalSet.has("industry")) {
        try {
          log("Fetching live RSS signals…");
          const feedsDoneRef = [];
          setRssRunProgress({ msg: "Starting…", feedsDone: [] });
          const ingestResult = await RSS_ENGINE.ingestAll({
            enabledFeedIds: rssEnabledFeeds,
            ticker: cfg.ticker,
            companyName: profileRef.current?.entity?.name || cfg.ticker,
            onProgress: (msg, feedId, done) => {
              if (done && feedId) feedsDoneRef.push(feedId);
              setRssRunProgress({ msg, feedsDone: [...feedsDoneRef] });
            },
          });
          setRssRunProgress(null);
          const freshSigs = RSS_ENGINE.toSignals(ingestResult);
          currentRssSignals = freshSigs;
          setRssSignals(freshSigs);
          setRssLastUpdated(Date.now());
          mile("rss", "done", `${freshSigs.length} signals`);
          log(`RSS: ${freshSigs.length} signals graded from ${ingestResult.filter(r => r.fetchStatus === "ok").length} live feeds`);
        } catch(e) {
          setRssRunProgress(null);
          log(`RSS ingest: ${e.message || "using prior signals"}`);
        }
      }

      // FRED bundled snapshot
      if (signalSet.has("fred")) {
        try {
          log("Fetching FRED snapshot…");
          const fred = await LIVE.loadFred();
          setFredLive(fred.series);
          log(`FRED: ${Object.keys(fred.series || {}).length} series loaded`);
        } catch(e) {
          log(`FRED snapshot: ${e.message || "using mock"}`);
        }
      }

      // EDGAR direct fetch — private companies have no CIK/filings to fetch,
      // and Live JS mode has no client-side path to manual financials (those
      // only exist via the Python bridge, see MCP mode above), so it falls
      // back to the industry template same as an EDGAR lookup failure would.
      let edgarFin = null;
      let edgarSic = null;
      if (isPrivateTicker) {
        setLiveStatus("Private company · no SEC data (switch to MCP mode for manually-uploaded financials)");
        log("EDGAR: skipped — private company has no SEC filings");
      } else {
        setLiveStatus("Fetching EDGAR companyfacts…");
        try {
          const facts = await LIVE.fetchEdgarFacts(cfg.ticker);
          const extracted = LIVE.extractFinancials(facts);
          extracted.ticker = cfg.ticker; // extractFinancials doesn't echo the ticker itself — needed so the header can verify livefacts still belongs to the active ticker
          edgarFin = extracted;
          edgarSic = facts?.sic ?? null;
          setLivefacts(extracted);
          setLiveStatus(`EDGAR OK · ${extracted.entity} · CIK ${extracted.cik}`);
          log(`EDGAR: ${cfg.ticker}`);
        } catch(e) {
          edgarFin = null;
          setLivefacts(null);
          setLiveStatus(`EDGAR unavailable: ${e.message}`);
          log(`EDGAR unavailable: ${e.message}`);
        }
      }

      // Build company risk profile from EDGAR + industry template
      {
        const industry = cfg.industry || RISK_ENGINE.sic2industry(edgarSic);
        const builtProfile = RISK_ENGINE.buildProfile(cfg.ticker, edgarFin, edgarSic, industry);
        builtProfile.evidenceMaps = [RISK_ENGINE.ratioEvidence(builtProfile.ratios)];
        builtProfile.eventRouting = _eventRouting;
        builtProfile.dataQuality = { status: builtProfile.risks.length ? "partial" : "unavailable",
          assessed: builtProfile.risks.length, notAssessed: builtProfile.notAssessed.length,
          gaps: builtProfile.risks.length ? [] : ["No financial data retrieved — every category is Not assessed"] };
        profileRef.current = builtProfile;
        setProfile(builtProfile);
        setHasRun(true); // see MCP-mode comment above — data's ready well before loop end
        log(`Profile: ${builtProfile.entity.name} · ${industry} · ${builtProfile.risks.length} risks derived`);
      }

      // 8-K material events via MCP bridge (Live mode — opportunistic)
      if (liveMode && !isPrivateTicker) {
        // Same evidence sources as MCP mode, best-effort (they need the bridge).
        const _liveProxyP = MCP.fetchProxyData(cfg.ticker);
        const _liveCommentP = MCP.fetchCommentLetters(cfg.ticker);
        const _liveRfP = Promise.allSettled([_liveProxyP]).then(() => MCP.fetchRiskFactorChanges(cfg.ticker));
        const _liveAllegP = Promise.allSettled([_liveRfP]).then(() => MCP.fetchAllegations(cfg.ticker));
        const _liveMktP = Promise.allSettled([_liveAllegP]).then(() => MCP.fetchMarketSignals(cfg.ticker));
        _liveProxyP.catch(() => {}); _liveCommentP.catch(() => {});
        const _liveMaps = [...(profileRef.current.evidenceMaps || [])];
        try {
          const eightK = await MCP.fetch8kEvents(cfg.ticker);
          const cemEvs = MCP.map8kToCemEvents(eightK);
          {
            const rs = MCP.eightKRoutingSummary(eightK);
            _liveMaps.push(rs.evidence);
            _eventRouting = { gateFlags: rs.gateFlags, unrouted: rs.unrouted, boardRotation: rs.boardRotation, sayOnPay: rs.sayOnPay };
            rs.gateFlags.forEach(f => log(`⚠ 8-K flag ${f.flag} — filing ${f.accession} (${f.date}) needs reviewer attention at Gate 1`));
          }
          if (cemEvs.length) {
            _capturedCemEvents = cemEvs;
            setEvents(cemEvs);
            cemEvs.forEach(ev => {
              TIERS.filter(t => t.sevs.includes(ev.severity)).forEach(tier => {
                const msg = notifMsgFor(tier, ev);
                const sentAt = Date.now();
                setEvents(prev => prev.map(e => e.id === ev.id
                  ? { ...e, notifs: [...(e.notifs||[]), { tid: tier.id, tier: tier.label, msg, sentAt, status: "sent", ackAt: null }] }
                  : e));
                setNotifLog(prev => [{ tier: tier.label, control: ev.control, msg, status: "sent", sentAt }, ...prev]);
              });
            });
            log(`8-K Events: ${cemEvs.length} material events loaded into CEM`);
            setUnreadCEM(u => u + cemEvs.length);
          }
        } catch(e) { /* 8-K fetch optional in Live mode — requires MCP bridge */ }

        _liveMaps.push(...await awaitGovernanceEvidence(_liveProxyP, _liveCommentP, _liveRfP, null, null, _evidenceGaps, _eventRouting, 90000, null, _liveAllegP, _liveMktP));
        {
          const sc = RISK_ENGINE.scoreTaxonomy(_liveMaps);
          const segKeep = (profileRef.current.risks || []).filter(r => r.segment_name);
          profileRef.current = {
            ...RISK_ENGINE.refreshForRisks(profileRef.current, [...sc.risks, ...segKeep], cfg.ticker, cfg.industry || RISK_ENGINE.sic2industry(edgarSic)),
            notAssessed: sc.notAssessed, evidenceMaps: _liveMaps, eventRouting: _eventRouting,
            dataQuality: { status: sc.risks.length ? (_evidenceGaps.length ? "partial" : "complete") : "unavailable",
              assessed: sc.risks.length, notAssessed: sc.notAssessed.length, gaps: _evidenceGaps },
          };
          setProfile(profileRef.current);
        }

        // Peer benchmarks via MCP bridge (Live mode — opportunistic). This is
        // the only source of the peer comparison shown on the M-Score/Z-Score
        // gauges — 10-K named-competitor extraction and SIC-peer resolution
        // are Python-backend-only (no client-side equivalent), so without
        // this call govPeerData only ever gets populated by a prior MCP-mode
        // run's saved DB entry (or stays empty, showing zero peer ticks).
        try {
          const peerBench = await MCP.fetchPeerBenchmarks(cfg.ticker);
          setGovPeerData(peerBench);
          log(`Peers: ${peerBench?.peers?.length || 0} peers with data (${peerBench?.peer_source || "SIC peers"})`);
        } catch(e) { /* peer benchmarks optional in Live mode — requires MCP bridge */ }
      }
    }

    // STAGE 1 — Signal Intake
    settleMilestones();
    publishIntake(profileRef.current?.evidenceMaps || [], currentRssSignals);
    const mockSigs = profileRef.current.signals.filter((s) =>
      s.src === "EDGAR 10-K" && signalSet.has("edgar") ||
      s.src === "Peer 10-K" && signalSet.has("peers") ||
      s.src === "Industry RSS" && signalSet.has("industry") ||
      s.src === "Internal KRI" && signalSet.has("internal") ||
      s.src === "FRED Macro" && signalSet.has("fred") ||
      s.src === "Incident" && signalSet.has("incidents")
    );
    const rssSigsFiltered = signalSet.has("industry") ? currentRssSignals : [];
    const eightKSigs = _capturedCemEvents.map(ev => ({
      src: "SEC 8-K",
      label: `${ev.control} (${ev.filingDate || "recent"})`,
      velocity: ev.severity === "P1" ? 3 : ev.severity === "P2" ? 2 : 1,
      category: ev.category || "",
      area: ev.area || "",
      severity: ev.severity,
      filingDate: ev.filingDate,
      delta: "adverse",
    }));
    const sigsList = [...mockSigs, ...rssSigsFiltered, ...eightKSigs];
    const stage1Trace = buildTrace({
      assumptions: [
        `Ingest signals from ${signalSet.has("edgar") ? "EDGAR" : "no EDGAR"} / ${signalSet.has("industry") ? "industry RSS" : "no RSS"} / ${signalSet.has("fred") ? "FRED" : "no FRED"} / ${signalSet.has("internal") ? "internal KRIs" : "no internal KRIs"}.`,
        "Signal relevance is mapped to risk templates using industry domain keywords and risk category matching.",
      ],
      decisions: [
        `Collected ${sigsList.length} signals from ${signalSet.size} source(s).`,
        `${currentRssSignals.length} industry RSS signal(s) included in the risk feed.`,
      ],
      obstacles: [
        !liveMode && signalSet.has("edgar") ? "EDGAR live data disabled; using cached or mock financial signals." : null,
      ].filter(Boolean),
      conclusion: `${sigsList.length} signals ingested; ${sigsList.filter(s => s.velocity >= 3).length} high-velocity signal(s) identified.`,
    });
    await runStage("s1", { signals: sigsList, sourceCount: signalSet.size, trace: stage1Trace }, 1200);

    // STAGE 2 — Risk assessment: every taxonomy category re-scored from ALL of
    // its evidence (ratios, 8-K routing, DEF 14A / comment letters, RSS, FRED).
    // There is no baseline score to adjust — a category with no evidence stays
    // "Not assessed" and is withheld from the register.
    const _p2 = profileRef.current;
    const _sig = buildSignalEvidence(sigsList, currentRssSignals);
    const _sc = RISK_ENGINE.scoreTaxonomy([...(_p2.evidenceMaps || []), _sig.evidence]);
    let adjustedRisks = _sc.risks;
    if (_p2.factorsResult) adjustedRisks = MCP.enrichRisksFromFactors(adjustedRisks, _p2.factorsResult);
    // Segment-tagged risks are company-specific additions, scored by their own tool.
    adjustedRisks = [...adjustedRisks, ...(_p2.risks || []).filter(r => r.segment_name)];
    // Trend lines: real per-run history when prior runs exist for this ticker.
    try {
      const _h = await Promise.race([MCP.fetchRiskHistory(cfg.ticker), new Promise(r => setTimeout(() => r(null), 8000))]);
      riskHistRef.current = _h || null;
      adjustedRisks = adjustedRisks.map(r => MCP.withRunHistory(r, _h?.risks?.[r.id]));
    } catch { riskHistRef.current = null; adjustedRisks = adjustedRisks.map(r => MCP.withRunHistory(r, null)); }
    const notAssessed = _sc.notAssessed;
    const threshold = APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0;
    const breachingIds = adjustedRisks.filter(r => r.score >= threshold).map(r => r.id);
    const riskAppetiteResult = {
      threshold,
      level: cfg.appetiteLevel || "AMBER",
      breaching: breachingIds,
      status: breachingIds.length > 0 ? "BREACHED" : "WITHIN APPETITE",
    };
    const counts = adjustedRisks.reduce((acc, r) => { acc[r.rag] = (acc[r.rag] || 0) + 1; return acc; }, {});
    const _routing = _p2.eventRouting || { gateFlags: [], unrouted: [] };
    const _dq = _p2.dataQuality || { status: "complete", gaps: [] };
    // What reviewers and reports see: exactly where each 8-K landed, and every
    // filing that was NOT scored with the reason.
    const routingPayload = {
      events: (_capturedCemEvents || []).map(e => ({
        id: e.id, filingDate: e.filingDate, items: e.items, control: e.control, severity: e.severity,
        mappingStatus: e.mappingStatus, routing: e.routing, flags: e.routingFlags,
        details: e.itemDetails, unscoredItems: e.unscoredItems, needsReview: e.needsReview,
      })),
      unrouted: _routing.unrouted || [],
      gateFlags: _routing.gateFlags || [],
      acks: {},
      blockMsg: null,
      dataQuality: _dq,
      // Board rotation / say-on-pay context for the Gate 1 governance card.
      governance: { kris: _routing.governanceKris || null, boardRotation: _routing.boardRotation || null, sayOnPay: _routing.sayOnPay || null, riskFactors: _routing.riskFactorChanges || null, allegations: _routing.allegations || null, peers: _routing.peerComparison || null },
    };
    const forcedFlags = routingPayload.gateFlags.filter(f => f.flag === "forces_gate_signoff");
    const stage2Trace = buildTrace({
      assumptions: [
        `Each category is scored only from this entity's own evidence: likelihood = ${RISK_ENGINE.BASE_LIKELIHOOD} + Σ evidence points (clamped 0.5–5.0); score = category impact × likelihood (0–25).`,
        `RAG thresholds are RED ≥ ${RISK_ENGINE.RAG_RED}, AMBER ≥ ${RISK_ENGINE.RAG_AMBER}, GREEN below. There are no industry baselines.`,
        `Industry RSS signals add ${SIGNAL_EVIDENCE.RSS_PER_VELOCITY} likelihood points × velocity to each linked category (cap ${SIGNAL_EVIDENCE.RSS_CAP_PER_RISK} per category).`,
        `FRED: each contractionary indicator adds ${SIGNAL_EVIDENCE.FRED_PER_CONTRACTIONARY} to Macro & Market Conditions (cap ${SIGNAL_EVIDENCE.FRED_CAP}).`,
        "SEC 8-Ks are routed to categories server-side (event_risk_map.py) with recency weighting (≤90d ×1.0, ≤180d ×0.75, ≤1y ×0.5, ≤2y ×0.2); routine / non-applicable items are recorded as not scored.",
        "A category with no evidence is Not assessed — withheld from RAG counts, appetite and audit scope, and listed for the reviewer as a coverage gap.",
      ],
      decisions: [
        `Scored ${adjustedRisks.length} categor${adjustedRisks.length === 1 ? "y" : "ies"} from evidence; ${notAssessed.length} Not assessed.`,
        `${_sig.rssLinked} RSS signal(s) linked to categories; ${_sig.fredTotal} FRED indicator(s) reviewed (${_sig.fredContr} contractionary).`,
        `8-K: ${routingPayload.events.filter(e => e.mappingStatus === "mapped").length} filing(s) mapped, ${routingPayload.events.filter(e => e.needsReview).length} need review, ${routingPayload.unrouted.length} not scored.`,
        `Risk appetite threshold set to ${threshold} (${cfg.appetiteLevel}).`,
      ],
      obstacles: [
        breachingIds.length > 0 ? `Risk appetite breached by ${breachingIds.length} risk(s).` : null,
        _dq.status === "unavailable" ? "No usable data was retrieved — nothing could be assessed. Approve is disabled at Gate 1; Override with a reason is required." : null,
        ...(_dq.gaps || []).map(g => `Evidence gap: ${g}`),
        ...forcedFlags.map(f => `8-K ${f.items} (${f.date}) requires explicit reviewer sign-off at Gate 1.`),
        sigsList.length === 0 && adjustedRisks.length === 0 ? "No signals or financial data were available." : null,
      ].filter(Boolean),
      conclusion: `${counts.R || 0} RED, ${counts.A || 0} AMBER, ${counts.G || 0} GREEN; ${notAssessed.length} Not assessed.`,
    });
    await runStage("s2", { risks: adjustedRisks, notAssessed, routing: routingPayload, riskAppetite: riskAppetiteResult, trace: stage2Trace }, 1500);
    setActiveRailTab("rr");

    // Rebuild everything derived from the final register (objectives, MAPs,
    // scenarios, grey swan, risk flow, personas, loop) so Stage 3 onward
    // describes the register on screen, not the pre-evidence one.
    {
      // Mutates adjustedRisks in place with dollarExposureM — same array
      // reference used for output.s2.risks (Stage 2's payload above), so the
      // per-risk $ figure the Persona brief and Live Register rail read stays
      // in sync with the scores shown.
      profileRef.current = {
        ...RISK_ENGINE.refreshForRisks(profileRef.current, adjustedRisks, cfg.ticker, cfg.industry),
        notAssessed,
      };
      setProfile(profileRef.current);

      // Re-sync risk_scores with these evidence-derived values — without this,
      // risk_scores stays frozen at the initial backend snapshot (ratio
      // evidence only) and anything reading it directly (Posture Trend's RAG
      // counts) shows the wrong distribution once 8-K / proxy / signal
      // evidence has moved scores. Retried once and logged on final failure.
      if (runIdRef.current) {
        const _syncRunId = runIdRef.current;
        const _postSync = () => fetch(`/api/mcp/risk-scores/${_syncRunId}/sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ risks: adjustedRisks }),
        });
        _postSync()
          .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); })
          .catch(() => _postSync().then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
          }))
          .catch(err => console.warn(
            `[risk-scores/sync] Failed to sync evidence-scored risks for run ${_syncRunId} — ` +
            `Posture Trend and any other direct reader of risk_scores will show this run's ` +
            `initial (ratio-only) snapshot instead:`, err
          ));
      }
    }

    // GATE 1 — Risk assessment
    if (hitl.risk || forcedFlags.length) {
      if (!hitl.risk) log("Gate 1 forced: an 8-K event (bankruptcy / receivership) requires explicit reviewer sign-off regardless of the HITL setting");
      setStageState((prev) => ({ ...prev, s3: "waiting", s4: "waiting", s5: "waiting", s6: "waiting" }));
      const gres = await showGate(1);
      log(gres.ok ? "Gate 1 passed" : `Gate 1 overridden: ${gres.reason}`);
    }
    setStageState((prev) => ({ ...prev, s3: "idle" }));

    // STAGE 3 — Audit scope
    const stage3Objectives = profileRef.current.objectives || [];
    const stage3Hours = stage3Objectives.reduce((sum, o) => sum + (o.hours || 0), 0);
    const stage3Trace = buildTrace({
      assumptions: [
        "Audit objectives are derived from the risk register and template control gaps.",
        "Priority labels indicate estimated effort and risk mitigation urgency.",
      ],
      decisions: [
        `Generated ${stage3Objectives.length} objectives with ${stage3Objectives.filter(o => o.priority === "P1").length} P1 items.`,
        `Planned ${stage3Hours} total audit hours for the scope package.`,
      ],
      obstacles: [
        stage3Objectives.length === 0 ? "No audit objectives generated; review risk template coverage." : null,
      ].filter(Boolean),
      conclusion: `${stage3Objectives.length} objectives ready for scope review; ${stage3Hours} audit hours planned.`,
    });
    await runStage("s3", { objectives: stage3Objectives, trace: stage3Trace }, 1500);

    // GATE 2 — Audit scope
    if (hitl.scope) {
      setStageState((prev) => ({ ...prev, s4: "waiting", s5: "waiting", s6: "waiting" }));
      const gres = await showGate(2);
      log(gres.ok ? "Gate 2 passed" : `Gate 2 overridden: ${gres.reason}`);
    }
    setStageState((prev) => ({ ...prev, s4: "idle" }));

    // STAGE 4 — MAPs
    const stage4Maps = profileRef.current.maps || [];
    const stage4Trace = buildTrace({
      assumptions: [
        "Management action plans target findings linked to high-risk areas.",
        "Projected reduction percentages are estimated from the underlying risk template model.",
      ],
      decisions: [
        `Generated ${stage4Maps.length} MAPs based on identified objectives and risk controls.`,
      ],
      conclusion: `${stage4Maps.length} action plans created.`,
    });
    await runStage("s4", { maps: stage4Maps, trace: stage4Trace }, 1400);

    // STAGE 5 — Closure
    const stage5Closure = profileRef.current.closure || {};
    const stage5Trace = buildTrace({
      assumptions: [
        "Closure evaluates risk reduction using MAP completion and residual risk counts.",
      ],
      decisions: [
        `Projected ${stage5Closure.projected_total_risk_reduction_pct || 0}% total risk reduction.`,
      ],
      conclusion: `${stage5Closure.risks_closed || 0} risks closed and ${stage5Closure.risks_reduced || 0} reduced.`,
    });
    await runStage("s5", { closure: stage5Closure, trace: stage5Trace }, 1200);

    // STAGE 6 — Loop calibration
    // Calibrate on the register the reviewer actually signed off (Gate 1 adjustments applied),
    // measured against this ticker's prior completed runs.
    const _isResolved = (a) => a?.status === "approved" || a?.status === "submitted" || a?.status === "manager_approved";
    const _approvals = riskApprovalsRef.current || {};
    const stage6Risks = adjustedRisks.map(r => {
      const a = _approvals[r.id];
      return a && _isResolved(a) && a.status !== "approved" && a.adjustments ? { ...r, ...a.adjustments } : r;
    });
    const _decided = Object.values(_approvals).filter(_isResolved);
    const stage6Loop = {
      ...RISK_ENGINE.buildLoop(stage6Risks, riskHistRef.current),
      hitl_total_count: _decided.length,
      hitl_override_count: _decided.filter(a => a.status !== "approved" && a.adjustments).length,
    };
    const stage6Trace = buildTrace({
      assumptions: [
        "Loop health is calibrated from RAG counts, risk velocity, and control environment effectiveness.",
      ],
      decisions: [
        `Set next trigger to ${stage6Loop.next_trigger_days || 0} days (${stage6Loop.next_trigger_reason}) and captured ${stage6Loop.lessons_learned?.length || 0} lessons learned.`,
        `Calibration basis: ${stage6Loop.calibration_basis}.`,
      ],
      conclusion: `Loop health ${stage6Loop.loop_health || "—"}; next focus: ${stage6Loop.next_cycle_focus || "re-run risk loop"}.`,
    });
    await runStage("s6", { loop: stage6Loop, trace: stage6Trace }, 1200);
    setActiveRailTab("loop");

    log("Loop complete");

    // Auto-convert pipeline risks to Risk-as-Code on every loop completion.
    // Baselines wording in DB when runId is available (MCP mode), then generates YAML.
    if (mcpMode) {
      const _autoPayload = adjustedRisks.map(r => ({
        ...r,
        included: true,
        current_wording: r.name,
      }));
      if (runIdRef.current) {
        fetch('/api/risk-register/apply-wording', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            run_id: runIdRef.current,
            risks: _autoPayload.map(r => ({ risk_ref: r.id || r.risk_ref || '', current_wording: r.name || '' })),
          }),
        }).catch(() => {});
      }
      fetch('/api/risk-register/convert-to-code', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          risks: _autoPayload,
          review_type: 'internal',
          framework: 'Internal Risk Register',
          include_controls: true,
        }),
      }).then(r => r.ok ? r.json() : null)
        .then(d => { if (d?.yaml) setAutoCodeYaml(d.yaml); })
        .catch(() => {});
    }

    if (mcpMode && runIdRef.current) {
      fetch('/api/mcp/loop/persist', {
        method: 'POST', headers: _authHeaders(),
        body: JSON.stringify({
          run_id: runIdRef.current,
          loop_log: loopLogRef.current,
          objectives: stage3Objectives,
          cem_events: _capturedCemEvents,
          manual_audits: manualAuditsRef.current,
          internal_registers: registerSnapshotRef.current,
        }),
      }).catch(() => {});

      // Auto-generate + persist OSCAL / COSO ERM Risks-as-Code artifacts so
      // they exist as soon as the loop completes, instead of only being
      // generated on-demand by visiting the Frameworks screen.
      fetch('/api/risks-as-code/generate', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          ticker:     cfg.ticker,
          run_id:     runIdRef.current,
          risks:      adjustedRisks,
          objectives: stage3Objectives,
          maps:       stage4Maps,
          ratios:     profileRef.current?.ratios || {},
          signals:    sigsList,
          industry:   cfg.industry,
          period:     cfg.periodEnd,
        }),
      }).catch(() => {});
    }

    setRunning(false);
    setHasRun(true);
    // Every gate the loop hit has resolved by this point (each was awaited),
    // so it's always safe to land back on the overview hub here.
    hubPinnedRef.current = false;
    setHubFocus(null);

    // Fire a synthetic CEM event so the Control Monitor tab has content too.
    setTimeout(() => fireSyntheticEvent(2), 1000 / speed);
  }

  async function rerunFromS3() {
    if (running) return;
    setRunning(true);
    hubPinnedRef.current = false;
    try {
      log("Re-run triggered from Stage 3");
      setStageState(prev => ({ ...prev, s3: "idle", s4: "idle", s5: "idle", s6: "idle" }));
      setOutput(prev => { const n = {...prev}; delete n.s3; delete n.s4; delete n.s5; delete n.s6; return n; });
      setGateState(prev => ({ ...prev, g2: null }));
      await t(300);
      await runStage("s3", { objectives: profileRef.current.objectives }, 1500);
      if (hitl.scope) {
        setStageState(prev => ({ ...prev, s4: "waiting", s5: "waiting", s6: "waiting" }));
        const gres = await showGate(2);
        log(gres.ok ? "Gate 2 passed" : `Gate 2 overridden: ${gres.reason}`);
      }
      setStageState(prev => ({ ...prev, s4: "idle" }));
      await runStage("s4", { maps: profileRef.current.maps }, 1400);
      await runStage("s5", { closure: profileRef.current.closure }, 1200);
      const rerunRisks = output.s2?.risks || profileRef.current.risks || [];
      await runStage("s6", { loop: { ...RISK_ENGINE.buildLoop(rerunRisks, riskHistRef.current),
        hitl_total_count: output.s6?.loop?.hitl_total_count, hitl_override_count: output.s6?.loop?.hitl_override_count } }, 1200);
      setActiveRailTab("loop");
      log("Re-run from Stage 3 complete");
      setHasRun(true);
      hubPinnedRef.current = false;
      setHubFocus(null);
    } catch (err) {
      log(`Re-run error: ${err?.message || err}`);
    }
    setRunning(false);
  }

  // Empty the loop views (no persistence touched). resetAll adds the deletion of the saved run on top.
  function clearLoopView() {
    setLoopProgress(null);
    setIntake(null);
    setStageState({});
    setOutput({});
    setGateState({ g1: null, g2: null });
    setEvents([]);
    setNotifLog([]);
    setLoopLog([]);
    setHasRun(false);
    hubPinnedRef.current = false;
    setHubFocus(null);
    setLivefacts(null);
    setFredLive(null);
    setLiveStatus("");
    setRiskApprovals({});
    setPerRiskAppetite({});
    setAdjustOpen(false);
    setAdjustingRiskId(null);
    setManualAudits([]);
    setNarrativeResult(null);
    runIdRef.current = null;
    loopLogRef.current = [];
    registerSnapshotRef.current = null;
    manualAuditsRef.current = [];
    setGovData(null);
    setGovPeerData(null);
    setGovLoading(false);
    setGovFetchError(null);
    setGovPeerError(null);
    setAutoCodeYaml(null);
  }

  function resetAll() {
    clearLoopView();
    // Clear the run this profile actually belongs to, not whatever's
    // currently typed in the ticker field — see the persist effect above for
    // why cfg.ticker can't be trusted here either.
    const runTicker = profile?.entity?.ticker || cfg.ticker;
    try { localStorage.removeItem(`dendrai.lastLoop:${runTicker}`); } catch {}
    // Clear the DB row too — otherwise the pre-reset run resurfaces on the
    // next login even though the UI looks freshly reset right now.
    fetch(`/api/mcp/loop/last-state?ticker=${encodeURIComponent(runTicker)}`, {
      method: "DELETE",
      headers: _authHeaders(),
    }).catch(() => {});
  }

  function downloadAutoYaml() {
    if (!autoCodeYaml) return;
    const blob = new Blob([autoCodeYaml], { type: 'application/x-yaml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dendrai_risk-as-code_${cfg.ticker || 'run'}_${new Date().toISOString().split('T')[0]}.yaml`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---- CEM event firing ----
  function fireSyntheticEvent(count = 1) {
    for (let i = 0; i < count; i++) {
      const tpl = MOCK.eventTemplates[Math.floor(Math.random() * MOCK.eventTemplates.length)];
      const ev = {
        ...tpl,
        id: `CEV-${Date.now().toString(36).toUpperCase()}-${i}`,
        ts: Date.now() - i * 7000,
        notifs: [],
        rcLoading: true,
        rc: null
      };
      setEvents((prev) => [ev, ...prev]);
      setCemExpanded((prev) => new Set([...prev, ev.id]));
      // Schedule notification cascade
      TIERS.forEach((tier) => {
        if (!tier.sevs.includes(ev.severity)) return;
        setTimeout(() => {
          const msg = notifMsgFor(tier, ev);
          const sentAt = Date.now();
          setEvents((prev) => prev.map((e) => e.id === ev.id ?
          { ...e, notifs: [...e.notifs, { tid: tier.id, tier: tier.label, msg, sentAt, status: "sent", ackAt: null }] } :
          e));
          setNotifLog((prev) => [{ tier: tier.label, control: ev.control, msg, status: "sent", sentAt }, ...prev]);
        }, tier.delay / speed);
      });
      // Schedule RC reveal
      setTimeout(() => {
        setEvents((prev) => prev.map((e) => e.id === ev.id ? { ...e, rcLoading: false, rc: tpl.rc } : e));
      }, 2200 / speed);
    }
    if (activeScreen !== "controls") setUnreadCEM((u) => u + count);
  }

  function ackNotif(eventId, tierId) {
    setEvents((prev) => prev.map((e) => {
      if (e.id !== eventId) return e;
      return {
        ...e,
        notifs: e.notifs.map((n) =>
        n.tid === tierId && n.status !== "ack" ?
        { ...n, status: "ack", ackAt: Date.now() } :
        n
        )
      };
    }));
    setNotifLog((prev) => prev.map((n) =>
    n.control === events.find((e) => e.id === eventId)?.control && !n.ackAt ?
    { ...n, status: "ack", ackAt: Date.now() } :
    n
    ));
  }

  // ---- Report payload ----
  const reportPayload = useMemo(() => {
    if (!hasRun) return null;
    const risksCur = output.s2?.risks || profile.risks;
    const top3 = [...risksCur].sort((a, b) => b.score - a.score).slice(0, 3).map((r) => r.name);
    const sigsList = output.s1?.signals || [];
    const fredContrCount = sigsList.filter(s => s.src === "FRED Macro" && s.delta === "contractionary").length;
    const rssHighVelCount = sigsList.filter(s => s.src === "Industry RSS" && (s.velocity || 0) >= 3).length;
    const rssLinkedCount = sigsList.filter(s => s.src === "Industry RSS" && (s.affectedRisks?.length || 0) > 0).length;
    const riskAppetiteResult = output.s2?.riskAppetite || (() => {
      const level = cfg.appetiteLevel || "AMBER"; const t = APPETITE_THRESHOLDS[level] ?? 18.0;
      const b = risksCur.filter(r => r.score >= t).map(r => r.id);
      return { threshold: t, level, breaching: b, status: b.length > 0 ? "BREACHED" : "WITHIN APPETITE" };
    })();
    const adjRiskCount = Object.values(riskApprovals).filter(a => a.adjustments && a.status !== "pending").length;
    const adjObjCount  = Object.values(scopeApprovals).filter(a => a.adjustments && a.status !== "pending").length;

    return {
      entity: `${profile.entity.name} (${cfg.ticker})`,
      ticker: cfg.ticker,
      runId: runIdRef.current,
      ts: new Date().toISOString(),
      cfg: {
        industry: cfg.industry,
        focus: Array.isArray(cfg.focus) ? cfg.focus : [cfg.focus].filter(Boolean),
        sigs: [...signalSet]
      },
      signals: { count: sigsList.length, highVel: sigsList.filter((s) => s.velocity >= 3).length },
      risks: risksCur,
      baseRisks: profile.risks,
      top3,
      riskAppetite: riskAppetiteResult,
      objectives: output.s3?.objectives || [],
      maps: output.s4?.maps || [],
      closure: output.s5?.closure || {},
      loop: output.s6?.loop || {},
      forecasts: profile.forecasts || null,
      scenarios: output.s7?.scenarios || profile.scenarios,
      greySwan: output.s7?.greySwan || profile.greySwan,
      personas: output.s7?.personas || profile.personas,
      log: loopLog,
      // Methodology data
      fredSeries: profile.fred || [],
      fredContrCount,
      rssHighVelCount,
      rssLinkedCount,
      liveMode,
      mcpMode,
      // HITL adjustments
      riskApprovals,
      scopeApprovals,
      stageState,
      stageOutput: output,
      assumptions: [
        `Quarterly score projections use a velocity-dampened linear model: base + (velocity × CE_mult × 1.0 × 0.85^(q−1)), capped at 25.0.`,
        `Control-effectiveness multipliers applied to velocity contribution: NONE=1.20×, WEAK=1.10×, ADEQUATE=0.95×, STRONG=0.80×.`,
        `FRED macro adjustment: each contractionary FRED signal adds +0.08 to macro-category risk scores (${fredContrCount} contractionary signal${fredContrCount !== 1 ? "s" : ""} in this run).`,
        `RSS signal adjustment: linked industry signals add (signal velocity × 0.08) to directly linked risks; risk velocity set to max of base velocity or linked signal velocity.`,
        `High-velocity industry signal adjustment: +0.05 per signal with velocity ≥ 3, capped at +0.20, applied uniformly to all risks (${rssHighVelCount} qualifying signal${rssHighVelCount !== 1 ? "s" : ""} in this run).`,
        `Macro ensemble forecasts use ARIMA + Prophet + Random Forest with FRED series as exogenous features; ensemble weights update iteratively by inverse MAPE from backtesting.`,
        `Random Forest features: lags 1–4, rolling mean and std, time index, quarter dummies, and current FRED series values.`,
        `Likelihood proxy from control effectiveness: NONE→9, WEAK→7, ADEQUATE→5, STRONG→3. Impact proxy from inherent_score field.`,
        `Risk appetite threshold: score ≥ 15 = RED, 9–14 = AMBER, < 9 = GREEN (configured: ${cfg.appetiteLevel || "AMBER"}).`,
        mcpMode
          ? `MCP mode active — EDGAR companyfacts and FRED series fetched live via the Python analytics backend.`
          : liveMode
          ? `Live mode active — EDGAR companyfacts fetched directly from data.sec.gov; FRED loaded from bundled snapshot.`
          : `Live mode inactive — all financial signals derived from mock dataset; EDGAR companyfacts not fetched.`,
        `Peer benchmark data sourced against ${cfg.industry}.`,
      ],
      obstacles: [
        ...risksCur.filter(r => (r.velocity || 0) >= 3).map(r =>
          `High-velocity risk: ${r.name} (${r.id}, v+${r.velocity}, ${r.rag}) — downstream audit scope expanded.`),
        ...(riskAppetiteResult?.status === "BREACHED"
          ? [`Risk appetite BREACHED: ${riskAppetiteResult.breaching?.length || 0} risk(s) exceed the ${cfg.appetiteLevel} threshold (≥${riskAppetiteResult.threshold}). Gate 1 mandatory review triggered.`]
          : []),
        ...(!liveMode && !mcpMode
          ? ["Live data mode disabled — EDGAR companyfacts unavailable; all EDGAR-sourced signals derived from mock register."]
          : []),
        ...(adjRiskCount > 0
          ? [`${adjRiskCount} risk${adjRiskCount !== 1 ? "s" : ""} adjusted through Gate 1 review — auditor-revised scores and RAG ratings applied to final register.`]
          : []),
        ...(adjObjCount > 0
          ? [`${adjObjCount} audit objective${adjObjCount !== 1 ? "s" : ""} adjusted through Gate 2 review — revised priorities and sprint allocations reflected in plan.`]
          : []),
      ],
    };
  }, [hasRun, output, loopLog, signalSet, cfg, velocity, liveMode, mcpMode, riskApprovals, scopeApprovals, profile]);

  // ---- Gate 2 residual risk reductions (for Sankey) ----
  const gate2Reductions = useMemo(() => {
    const map = {};
    (output.s3?.objectives || []).forEach(o => {
      const reduction = o.residualRiskReduction || 0;
      if (!reduction) return;
      const linkedRisks = o.linked_risks || (o.linked_risk ? [o.linked_risk] : []);
      linkedRisks.forEach(rid => { map[rid] = (map[rid] || 0) + reduction; });
    });
    return map;
  }, [output.s3?.objectives]);

  // ---- Governance tab navigation ----
  const selectGovTab = useCallback((tabId) => {
    setActiveGovTab(tabId);
    setActiveScreen("gov");
  }, []);

  // ---- Pipeline sub-tab definitions ----
  // RSS Signals, Forecasts, and MAPs now live inside their respective pipeline stages.
  const pipeTabs = [
    { id: "stages", l: "Pipeline" },
  ];

  const railRisks = output.s2?.risks || (hasRun ? profile.risks : null);
  const railMaps  = output.s4?.maps || null;

  // ---- RENDER ----
  return (
    <div className="app">
      <ErrorBoundary>
      <Header
        cfg={cfg}
        liveMode={liveMode} mcpMode={mcpMode} livefacts={livefacts}
        running={running} hasRun={hasRun}
        entityName={profile.entity.name}
        entityTicker={profile.entity.ticker}
        aiChatLabel={aiChatCfg.buttonLabel || "Ask Claude"}
        chatOpen={chatOpen}
        onOpenMissionControl={() => navigateToScreen("config")}
        onChatToggle={() => setChatOpen(v => !v)} />


      <div className={"app-body" + (activeScreen === "pipeline" && (hasRun || output.s2?.risks?.length > 0) ? " has-rail" : "") + (navOff ? " nav-off" : "") + (railOff ? " rail-off" : "")}
           style={{ "--nav-w": (navOff ? PANE_STRIP : navW) + "px", "--rail-w": (railOff ? PANE_STRIP : railW) + "px" }}>
        <button type="button" className={"pane-toggle pane-toggle-left" + (navOff ? " is-collapsed" : "")}
          style={{ left: navOff ? 5 : navW - 12 }} onClick={() => togglePane("nav")}
          aria-expanded={!navOff} aria-label={navOff ? "Expand left navigation" : "Collapse left navigation"}
          title={navOff ? "Expand navigation" : "Collapse navigation"}>{navOff ? "›" : "‹"}</button>
        {activeScreen === "pipeline" && (hasRun || output.s2?.risks?.length > 0) && (
          <button type="button" className={"pane-toggle pane-toggle-right" + (railOff ? " is-collapsed" : "")}
            style={{ right: railOff ? 5 : railW - 12 }} onClick={() => togglePane("rail")}
            aria-expanded={!railOff} aria-label={railOff ? "Expand right panel" : "Collapse right panel"}
            title={railOff ? "Expand right panel" : "Collapse right panel"}>{railOff ? "‹" : "›"}</button>
        )}
        {!navOff && <PaneResizer label="Resize left navigation" limitKey="navW" sign={1} value={navW}
          style={{ left: navW - 3 }} getStart={() => navW}
          onChange={v => panelLive("navW", v)} onCommit={v => panelCommit("navW", v)} onReset={() => panelCommit("navW", null)} />}
        {activeScreen === "pipeline" && (hasRun || output.s2?.risks?.length > 0) && !railOff && (
          <PaneResizer label="Resize right panel" limitKey="railW" sign={-1} value={railW}
            style={{ right: railW - 3 }} getStart={() => railW}
            onChange={v => panelLive("railW", v)} onCommit={v => panelCommit("railW", v)} onReset={() => panelCommit("railW", null)} />
        )}
        <LeftNav
          activeScreen={activeScreen}
          activeGovTab={activeGovTab}
          isAdmin={auth?.user?.role === "admin"}
          screenPerms={auth?.user?.screen_permissions}
          isDevEnv={isDevEnv}
          onNavigate={handleLeftNavigate}
          counts={{
            controls: events.length,
            controlsPulse: unreadCEM > 0,
            maps: output.s4?.maps?.length || 0,
            notifs: notifLog.length + unreadDigestCount,
            notifsPulse: (notifLog.length + unreadDigestCount) > 0,
            approvals: approvalInboxCount,
            approvalsPulse: approvalInboxCount > 0,
          }} />

        <main className="main" data-screen-label="Main canvas">
        <div ref={topRef} className={"main-top" + (topH != null ? " is-sized" : "")} style={topH != null ? { height: topH } : undefined}>
        <WorkflowStrip
          activeScreen={activeScreen}
          activeGovTab={activeGovTab}
          onNavigate={handleLeftNavigate}
          stageCounts={{ "Risk Intelligence": riskGateCount, "Monitoring Intelligence": monitoringReviewCount }} />
        <NextActionRail
          hasRun={hasRun} running={running} gateState={gateState} output={output}
          approvalInboxCount={approvalInboxCount} notifLog={notifLog}
          unreadDigestCount={unreadDigestCount} ticker={cfg.ticker}
          onNavigate={navigateToScreen} />
        {/* Help nudge only competes for attention when there's no actual work
            queued (NextActionRail empty) — an orientation offer shouldn't
            crowd out a pending approval or a breached appetite. */}
        {_computeNextActions({ hasRun, running, gateState, output, approvalInboxCount, notifLog, unreadDigestCount, ticker: cfg.ticker }).length === 0 && (
          <HelpNudge
            activeScreen={activeScreen}
            visitCount={screenVisitCounts[activeScreen] || 0}
            onNavigate={navigateToScreen}
            onAskChat={(question) => { setChatSeedQuestion(question); setChatOpen(true); }} />
        )}
        </div>
        <PaneResizer label="Resize top panel" orientation="horizontal" limitKey="topH" sign={1} value={topH}
          getStart={() => topRef.current ? topRef.current.getBoundingClientRect().height : 120}
          onChange={v => panelLive("topH", v)} onCommit={v => panelCommit("topH", v)} onReset={() => panelCommit("topH", null)} />
        <React.Suspense fallback={<ScreenLoadingFallback/>}>

          {/* ---- Configuration / Setup ---- */}
          {activeScreen === "config" && (
            <ScreenAccessGate screenId="config">
            <div className="panel active">
              <ConfigScreenLazy
                cfg={cfg} setCfg={setCfg}
                signalSet={signalSet} setSignalSet={setSignalSet}
                velocity={velocity} setVelocity={setVelocity}
                hitl={hitl} setHitl={setHitl}
                liveMode={liveMode} setLiveMode={setLiveMode}
                mcpMode={mcpMode} setMcpMode={setMcpMode}
                useDb={useDb} setUseDb={setUseDb}
                liveStatus={liveStatus}
                lastSaved={lastSaved}
                rssEnabledFeeds={rssEnabledFeeds}
                setRssEnabledFeeds={setRssEnabledFeeds}
                aiChatCfg={aiChatCfg}
                setAiChatCfg={setAiChatCfg}
                colorScheme={tweaks.colorScheme || "system"}
                setColorScheme={(v) => setTweak("colorScheme", v)}
                accent={tweaks.accent}
                setAccent={(v) => setTweak("accent", v)} />
            </div>
            </ScreenAccessGate>
          )}

          {/* ---- UBO Configuration ---- */}
          {activeScreen === "uboconfig" && (
            <ScreenAccessGate screenId="uboconfig">
            <div className="panel active">
              <UboConfigScreenLazy />
            </div>
            </ScreenAccessGate>
          )}

          {/* ---- User Configuration (add/change/remove local accounts + per-role screen access) ---- */}
          {activeScreen === "userconfig" && (
            <div className="panel active">
              <UserConfigScreenLazy />
            </div>
          )}

          {/* ---- Token Usage (LLM token/cost by user and by feature) ---- */}
          {activeScreen === "tokenusage" && (
          <ScreenAccessGate screenId="tokenusage">
            <div className="panel active">
              <TokenUsageScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Model Health (backtest accuracy trend + PSI drift) ---- */}
          {activeScreen === "modelhealth" && (
          <ScreenAccessGate screenId="modelhealth">
            <div className="panel active">
              <ModelHealthScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Continuous Monitoring (command center) ---- */}
          {activeScreen === "continuousmonitoring" && (
          <ScreenAccessGate screenId="continuousmonitoring">
            <div className="panel active">
              <ContinuousMonitoringScreenLazy onNavigate={navigateToScreen} />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Risk Quantification (FAIR Monte Carlo loss modeling) ---- */}
          {activeScreen === "riskquant" && (
          <ScreenAccessGate screenId="riskquant">
            <div className="panel active">
              <RiskQuantificationScreenLazy onNavigate={navigateToScreen} />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Exception Management (Continuous Control Monitoring triage — Development environment only) ---- */}
          {activeScreen === "exceptions" && isDevEnv && (
          <ScreenAccessGate screenId="exceptions">
            <div className="panel active">
              <ExceptionsScreenLazy onNavigate={navigateToScreen} />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Infrastructure Monitoring (Postgres CIS + Railway drift + connector hygiene) ---- */}
          {activeScreen === "infrastructuremonitoring" && (
          <ScreenAccessGate screenId="infrastructuremonitoring">
            <div className="panel active">
              <InfrastructureMonitoringScreenLazy onNavigate={navigateToScreen} isDevEnv={isDevEnv} />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- AI System Inventory ---- */}
          {activeScreen === "aiinventory" && (
          <ScreenAccessGate screenId="aiinventory">
            <div className="panel active">
              <AiInventoryScreenLazy onNavigate={navigateToScreen} />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- AI Governance (register + behavioural audit) ---- */}
          {/* Screen id, nav id, and _SCREEN_ID in ai_governance_endpoints.py
              are all "ai_governance" on purpose — see the note in nav.jsx.
              No longer Development-only — ScreenAccessGate + the backend's
              require_screen_permission are the real access boundary, same
              as every other non-dev-only screen. */}
          {activeScreen === "ai_governance" && (
          <ScreenAccessGate screenId="ai_governance">
            <div className="panel active">
              <AiGovernanceScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Pipeline (with action bar + sub-tabs) ---- */}
          {activeScreen === "pipeline" && (
          <ScreenAccessGate screenId="pipeline">
          <div className="panel active">
            {/* Action bar — primary verbs live with the pipeline they drive */}
            <div className="pipe-action-bar">
              <button className="btn btn-acc" disabled={running} onClick={runLoop}>
                {running ? <><span className="spin"/> Running loop…</> : <><Icon name="play" size={12}/> Run Loop</>}
              </button>
              <LoopScheduleControl ticker={cfg.ticker} runOptions={{
                industry: cfg.industry, signals: [...signalSet], rssEnabledFeeds, persona: selectedPersona,
                appetiteLevel: cfg.appetiteLevel, periodBegin: cfg.periodBegin, periodEnd: cfg.periodEnd,
                includeRss: signalSet.has("industry"), includeFred: signalSet.has("fred"), isPrivate: !!cfg.isPrivate,
              }} />
              <button className="btn" disabled={!hasRun} onClick={() => setReportOpen(true)}><Icon name="doc" size={11}/> Loop Report</button>
              <button className="btn" disabled={!hasRun || !runIdRef.current} onClick={() => setEvidencePackOpen(true)}
                title={hasRun && !runIdRef.current ? "Evidence Pack requires a DB-persisted run (MCP mode)" : ""}>
                <Icon name="shield" size={11}/> Evidence Pack
              </button>
              <button className="btn" disabled={!hasRun} onClick={() => setPersonaOpen(true)}><Icon name="user" size={11}/> Persona</button>
              {autoCodeYaml && (
                <button className="btn btn-acc" onClick={downloadAutoYaml} title="Download auto-generated Risk-as-Code YAML">
                  <Icon name="download" size={11}/> Risk-as-Code
                </button>
              )}
              <div style={{flex:1}} />
              {hasRun && <button className="btn btn-ghost" onClick={resetAll}><Icon name="reset" size={11}/> Reset</button>}
            </div>

            <div className="panel-head">
              <div>
                <div className="kicker">Risk → Audit closed loop</div>
                <div className="panel-title mt-8">Six-stage continuous governance chain</div>
                <div className="panel-sub">Each stage feeds structured output to the next, pausing at review gates for human sign-off.</div>
              </div>
              {hasRun &&
                <div className="mono" style={{ display: "flex", gap: 12, alignItems: "center", color: "var(--ink-3)", fontSize: 11 }}>
                  {output.s2?.riskAppetite?.status === "BREACHED" && (
                    <span style={{color:"var(--red-ink)", fontWeight:500}}>
                      Appetite <RAGChip rag={output.s2.riskAppetite.level?.charAt(0)}>{output.s2.riskAppetite.level}</RAGChip> BREACHED · {output.s2.riskAppetite.breaching?.length ?? 0} risk{(output.s2.riskAppetite.breaching?.length ?? 0) !== 1 ? "s" : ""} exceed tolerance
                    </span>
                  )}
                  <span><b style={{ color: "var(--ink)", fontWeight: 500 }}>{output.s2?.risks?.length || 0}</b> risks</span>
                  <span><b style={{ color: "var(--ink)", fontWeight: 500 }}>{output.s3?.objectives?.length || 0}</b> objectives</span>
                  <span><b style={{ color: "var(--ink)", fontWeight: 500 }}>{output.s4?.maps?.length || 0}</b> MAPs</span>
                </div>
              }
            </div>

            <LoopProgress progress={loopProgress} stageState={stageState} gateState={gateState} running={running} />

            <WhatChangedDigest ticker={cfg.ticker} hasRun={hasRun} />

            {/* Sub-tabs — hidden when only one tab exists */}
            {pipeTabs.length > 1 && (
              <div className="pipe-sub-tabs">
                {pipeTabs.map(t => (
                  <button key={t.id}
                    className={"pipe-sub-tab" + (activePipeTab === t.id ? " active" : "")}
                    onClick={() => setActivePipeTab(t.id)}>
                    {t.l}
                  </button>
                ))}
              </div>
            )}

            {activePipeTab === "stages" && (
              <Pipeline
                hubFocus={hubFocus}
                onFocusStage={goToNode}
                onFocusGate={goToNode}
                onGoHub={goToHub}
                stageState={stageState}
                output={output}
                hitl={hitl}
                gateState={gateState}
                onApprove={approveGate}
                onOverride={requestOverride}
                signals={output.s1?.signals || []}
                livefacts={livefacts}
                liveRssSignals={rssSignals}
                rssLastUpdated={rssLastUpdated}
                rssRefreshing={rssRefreshing}
                rssRunProgress={rssRunProgress}
                intake={intake}
                loopProgress={loopProgress}
                rssFeeds={RSS_ENGINE.FEEDS.filter(f => rssEnabledFeeds.includes(f.id))}
                appetiteLevel={cfg.appetiteLevel || "AMBER"}
                appetiteThreshold={APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0}
                perRiskAppetite={perRiskAppetite}
                setPerRiskAppetite={setPerRiskAppetite}
                allSignals={output.s1?.signals || []}
                onRerunFromS3={rerunFromS3}
                onOpenAdjustRisk={openAdjustRisk}
                riskApprovals={riskApprovals}
                onApproveRisk={approveRisk}
                onApproveAllRisks={approveAllRemainingRisks}
                onAddRisk={addRisk}
                onAckGateFlag={ackGateFlag}
                scopeApprovals={scopeApprovals}
                onApproveObjective={approveObjective}
                onOpenAdjustObjective={openAdjustObjective}
                onApproveAllObjectives={approveAllRemainingObjectives}
                onAddObjective={addObjective}
                manualAudits={manualAudits}
                onAddAudit={addManualAudit}
                onRemoveAudit={removeManualAudit}
                narrativeResult={narrativeResult}
                onNarrativeResult={setNarrativeResult}
                forecasts={hasRun ? profile.forecasts : null}
                ticker={cfg.ticker || ""}
                liveMode={liveMode}
                fredSeries={fredLive}
                industry={hasRun ? profile.entity?.industry : cfg.industry}
                enabledFeedIds={rssEnabledFeeds}
                onRssSignalsReady={(sigs) => {
                  setRssSignals(sigs);
                  log(`RSS ingestion complete — ${sigs.length} velocity signals graded`);
                }}
                flowMeta={hasRun ? profile.riskFlow : null}
                onOpenMainFlow={() => setActiveScreen("flow")}
                risks={output.s2?.risks || (hasRun ? profile?.risks : null) || []}
                companyName={hasRun ? (profile?.entity?.name || "") : ""}
                peerData={govPeerData}
                peerCompareList={peerCompareList}
                peerCompareLoading={peerCompareLoading}
                peerCompareError={peerCompareError}
                onAddPeerCompare={addPeerCompare}
                onRemovePeerCompare={removePeerCompare}
                onClearPeerCompare={clearPeerCompare}
                ratios={hasRun ? (profile?.ratios || {}) : {}}
                events={events} />
            )}
          </div>
          </ScreenAccessGate>
          )}

          {/* Risk Register, Risk Flow, Forecasts and Scenarios now live in the
              right-hand Live Register rail (rendered below, post-run). */}

          {/* ---- Controls Monitor ---- */}
          {activeScreen === "controls" && (
          <ScreenAccessGate screenId="controls">
          <div className="panel active">
            <CEMPanel
              events={events} setEvents={setEvents}
              filter={cemFilter} setFilter={setCemFilter}
              expanded={cemExpanded} setExpanded={setCemExpanded}
              onAckNotif={ackNotif}
              onInject={() => fireSyntheticEvent(1)}
              ticker={cfg.ticker} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Dendrai UBO Governance Brain ---- */}
          {activeScreen === "ubogov" && (
          <ScreenAccessGate screenId="ubogov">
          <div className="panel active">
            <UBOGovPanel initialTab={cemInitialTab} initialFilter={cemInitialFilter} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Risk Flow ---- */}
          {activeScreen === "flow" && (
          <div className="panel active">
            <FlowPanelLazy
              risks={output.s2?.risks || (hasRun ? profile.risks : null)}
              maps={output.s4?.maps || (hasRun ? profile.maps : null)}
              flowMeta={hasRun ? profile.riskFlow : null}
              objectives={output.s3?.objectives || []}
              gate2Reductions={gate2Reductions}
              selectedId={selectedRiskId} setSelectedId={setSelectedRiskId}
              liveMode={liveMode}
              rssSignals={rssSignals}
              fredData={profile.forecasts?.fred}
              appetiteThreshold={APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0} />
          </div>
          )}

          {/* ---- MAPs ---- */}
          {activeScreen === "maps" && (
          <ScreenAccessGate screenId="maps">
          <div className="panel active">
            <div className="panel-head">
              <div>
                <div className="kicker">Execution</div>
                <div className="panel-title mt-8">Management Action Plans</div>
                <div className="panel-sub">Findings, owners, due dates, and completion across the register.</div>
              </div>
            </div>
            <RecurringExceptionMaps />
            <MapsTab maps={railMaps}/>
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Notifications ---- */}
          {activeScreen === "notifs" && (
          <ScreenAccessGate screenId="notifs">
          <div className="panel active">
            <div className="panel-head">
              <div>
                <div className="kicker">Execution</div>
                <div className="panel-title mt-8">Notifications</div>
                <div className="panel-sub">Scheduled posture digests, plus the tiered stakeholder cascade from the Control Event Monitor.</div>
              </div>
            </div>
            <NotifTab log={notifLog} digests={digests} onMarkRead={markDigestRead}
              digestFreq={tweaks.digestFrequency || "off"} onSetDigestFreq={(v) => setTweak("digestFrequency", v)}/>
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Audit Scope ---- */}
          {activeScreen === "scope" && (
          <ScreenAccessGate screenId="scope">
          <div className="panel active">
            <AuditScopeScreenLazy
              objectives={output.s3?.objectives?.length ? output.s3.objectives
                : savedAuditScope?.objectives?.length ? savedAuditScope.objectives
                : (hasRun ? profile.objectives : [])}
              maps={railMaps}
              risks={railRisks}
              hasRun={hasRun}
              savedRunAt={!output.s3?.objectives?.length ? savedAuditScope?.run_at : null} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- PBC Evidence Log ---- */}
          {activeScreen === "evidencequality" && (
          <ScreenAccessGate screenId="evidencequality">
            <div className="panel active">
              <EvidenceQualityScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- PBC Requests ---- */}
          {activeScreen === "pbcrequests" && (
          <ScreenAccessGate screenId="evidencequality">
            <div className="panel active">
              <PbcRequestsScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Report Builder ---- */}
          {activeScreen === "reportbuilder" && (
          <ScreenAccessGate screenId="reporting">
            <div className="panel active">
              <ReportBuilderScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Tick & Tie ---- */}
          {activeScreen === "tieout" && (
          <ScreenAccessGate screenId="reporting">
            <div className="panel active">
              <TieOutScreenLazy />
            </div>
          </ScreenAccessGate>
          )}

          {/* ---- Approval Inbox ---- */}
          {activeScreen === "approvals" && (
          <ScreenAccessGate screenId="approvals">
          <div className="panel active">
            <ApprovalInboxScreenLazy />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Concept Link Review ---- */}
          {/* screenId is deliberately "approvals", not "conceptlinkreview" —
              the backend enforces require_screen_permission("approvals",
              edit=True) on both /ontology/links endpoints (concept_linking.py),
              the same permission Approval Inbox uses; there is no separate
              backend scope for this screen. */}
          {activeScreen === "conceptlinkreview" && (
          <ScreenAccessGate screenId="approvals">
          <div className="panel active">
            <ConceptLinkReviewScreenLazy />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Exception Report ---- */}
          {/* screenId "exceptions" — same backend permission Exception
              Management uses (require_screen_permission("exceptions") on
              exceptions_endpoints.py's router); no separate scope for this
              screen, see nav.jsx's permissionScreenId comment. */}
          {activeScreen === "exceptionsreport" && (
          <ScreenAccessGate screenId="exceptions">
          <div className="panel active">
            <ExceptionsReportScreenLazy />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Coverage Gap Analysis ---- */}
          {activeScreen === "coverage" && (
          <div className="panel active" style={{overflow:"auto"}}>
            <CoverageGapPanel
              risks={output.s2?.risks || (hasRun ? profile.risks : [])}
              objectives={output.s3?.objectives || (hasRun ? profile.objectives : [])}
              rssSignals={rssSignals}
              events={events}
              ratios={hasRun ? (profile.ratios || {}) : {}}
              industry={hasRun ? profile.entity?.industry : cfg.industry}
              ticker={cfg.ticker} />
          </div>
          )}

          {/* ---- Operational Efficiency (process mining, reframed for Ops) ---- */}
          {activeScreen === "opsefficiency" && (
          <ScreenAccessGate screenId="continuousmonitoring">
          <div className="panel active">
            <OpsEfficiencyScreenLazy onNavigate={navigateToScreen} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- SLA Tracker (ITSM ticket aging + reopen rate) ---- */}
          {activeScreen === "slatracker" && (
          <ScreenAccessGate screenId="slatracker">
          <div className="panel active">
            <SlaTrackerScreenLazy onNavigate={navigateToScreen} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- DevOps Health (DORA trend) ---- */}
          {activeScreen === "devopshealth" && (
          <ScreenAccessGate screenId="devopshealth">
          <div className="panel active">
            <DevOpsHealthScreenLazy onNavigate={navigateToScreen} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Control Cost Efficiency ---- */}
          {activeScreen === "controlcost" && (
          <ScreenAccessGate screenId="controlcost">
          <div className="panel active">
            <ControlCostScreenLazy
              risks={output.s2?.risks || (hasRun ? profile.risks : []) || []}
              objectives={output.s3?.objectives || (hasRun ? profile.objectives : []) || []}
              maps={railMaps}
              onNavigate={navigateToScreen} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Posture Trend ---- */}
          {activeScreen === "posturetrend" && (
          <ScreenAccessGate screenId="posturetrend">
            <PostureTrendScreenLazy ticker={cfg.ticker} />
          </ScreenAccessGate>
          )}

          {/* ---- Help ---- */}
          {activeScreen === "help" && (
          <div className="panel active">
            <HelpScreenLazy isDevEnv={isDevEnv} onNavigate={(screen, govTab) => { setActiveScreen(screen); if (govTab) setActiveGovTab(govTab); }} />
          </div>
          )}

          {/* ---- Risk-as-Code ---- */}
          {activeScreen === "riskcode" && (
          <div className="panel active">
            <RiskAsCodeScreenLazy
              risks={output.s2?.risks || (hasRun ? profile.risks : null)}
              baseRisks={profile.risks} />
          </div>
          )}

          {/* ---- Risk Register Review (Phases 2-4) ---- */}
          {activeScreen === "rrreview" && (
          <ScreenAccessGate screenId="rrreview">
          <div className="panel active">
            <RiskRegisterReviewScreen
              risks={output.s2?.risks || (hasRun ? profile.risks : null)}
              runId={runIdRef.current}
              ticker={cfg.ticker}
              onConverted={(updatedRisks) => {
                if (updatedRisks?.length) {
                  setOutput(prev => ({
                    ...prev,
                    s2: { ...(prev.s2 || {}), risks: updatedRisks.filter(Boolean) },
                  }));
                }
              }} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Policy-as-Code ---- */}
          {activeScreen === "policycode" && (
          <ScreenAccessGate screenId="policycode">
          <div className="panel active">
            <PolicyAsCodeScreenLazy
              events={events}
              maps={railMaps}
              risks={railRisks}
              appetiteThreshold={APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0}
              initialProcess={pacInitialProcess} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Regulatory Change Management ---- */}
          {activeScreen === "regchange" && (
          <ScreenAccessGate screenId="regchange">
          <div className="panel active">
            <RegulatoryChangeScreenLazy />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Grey Swan Scenarios ---- */}
          {activeScreen === "scenarios" && (
          <ScreenAccessGate screenId="scenarios">
          <div className="panel active">
            <ScenariosPanelLazy
              scenarios={hasRun ? profile.scenarios : null}
              greySwan={hasRun ? profile.greySwan : null}
              reverseStress={hasRun ? profile.reverseStress : null}
              historicalAnalogs={hasRun ? profile.historicalAnalogs : null}
              peerTickers={(govPeerData && govPeerData.ticker === String(cfg.ticker || "").toUpperCase() ? (govPeerData.peers || []) : []).map(p => p && p.ticker).filter(Boolean)}
              governanceScenario={hasRun ? profile.governanceScenario : null}
              onAddGreySwanRisk={addGreySwanRisk}
              onOpenGate1={() => navigateToScreen("pipeline", { pipelineFocus: "g1" })}
              eventProbabilities={hasRun ? profile.eventProbabilities : null}
              risks={output.s2?.risks || (hasRun ? profile.risks : null)}
              ticker={cfg.ticker || ""} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Scenario Analysis (VaR/CVaR, sensitivity, stress, liquidity, EWI) ---- */}
          {activeScreen === "scenarioanalysis" && (
          <ScreenAccessGate screenId="scenarioanalysis">
          <div className="panel active">
            <ScenarioAnalysisScreenLazy
              ticker={cfg.ticker}
              hasRun={hasRun}
              varCvar={hasRun ? profile.varCvar : null}
              sensitivity={hasRun ? profile.sensitivity : null}
              multiFactorStress={hasRun ? profile.multiFactorStress : null}
              liquidityRunway={hasRun ? profile.liquidityRunway : null}
              earlyWarning={hasRun ? profile.earlyWarning : null}
              risks={hasRun ? (profile.risks || []) : []}
              onAddAudit={addManualAudit} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- SOX Scope ---- */}
          {activeScreen === "sox" && (
          <ScreenAccessGate screenId="sox">
          <div className="panel active" style={{overflow: "auto"}}>
            <SoxScopePanelLazy
              ticker={cfg.ticker}
              runId={runIdRef.current}
              forecasts={hasRun ? profile.forecasts : null}
              risks={output.s2?.risks || (hasRun ? profile.risks : []) || []}
              ratios={hasRun ? (profile.ratios || {}) : {}}
              hasRun={hasRun} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Governance Intelligence ---- */}
          {activeScreen === "gov" && (
          <ScreenAccessGate screenId="gov">
          <div className="panel gov-panel active">
            <GovernanceViewLazy
              data={govData}
              peerData={govPeerData}
              ticker={cfg.ticker}
              loading={govLoading}
              activeTab={activeGovTab}
              onTabChange={setActiveGovTab}
              govFetchError={govFetchError}
              peerFetchError={govPeerError}
              lastRefresh={govLastRefresh}
              onRefresh={refreshGovData} />
          </div>
          </ScreenAccessGate>
          )}

          {/* ---- Board Intelligence — Consolidated Report ----
               riskAppetite/appetiteThreshold drive the "above threshold" read on
               the board risk profile: Stage 2's own appetite result when the run
               produced one, with the same APPETITE_THRESHOLDS value every other
               screen uses as the fallback for older runs.
               rssSignals/events/ratios/industry exist because the consolidated
               report embeds the Coverage Gap Analysis report — they mirror the
               standalone "coverage" screen's props above exactly, so both render
               the identical report. */}
          {activeScreen === "boardreport" && (
          <ScreenAccessGate screenId="boardreport">
          <div className="panel active">
            <BoardConsolidatedReportScreenLazy
              ticker={cfg.ticker}
              runId={runIdRef.current}
              hasRun={hasRun}
              objectives={output.s3?.objectives?.length ? output.s3.objectives
                : savedAuditScope?.objectives?.length ? savedAuditScope.objectives
                : (hasRun ? profile.objectives : [])}
              maps={railMaps}
              personas={hasRun ? profile.personas : null}
              risks={output.s2?.risks || (hasRun ? profile.risks : []) || []}
              loopStats={output.s6 || output.s6?.loop || {}}
              riskAppetite={output.s2?.riskAppetite || null}
              routing={output.s2?.routing || null}
              notAssessed={output.s2?.notAssessed || []}
              appetiteThreshold={APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0}
              rssSignals={rssSignals}
              events={events}
              ratios={hasRun ? (profile.ratios || {}) : {}}
              industry={hasRun ? profile.entity?.industry : cfg.industry}
              onOpenEvidencePack={() => setEvidencePackOpen(true)} />
          </div>
          </ScreenAccessGate>
          )}
        </React.Suspense>
        </main>

        {/* ---- Live Register rail — Pipeline screen, visible from Stage 2 onward ---- */}
        {activeScreen === "pipeline" && (hasRun || output.s2?.risks?.length > 0) && (
          <Rail
            activeTab={activeRailTab}
            setActiveTab={setActiveRailTab}
            output={output}
            risks={railRisks}
            maps={railMaps}
            loop={output.s6?.loop || null}
            notifLog={notifLog}
            forecasts={profile.forecasts}
            scenarios={profile.scenarios}
            greySwan={profile.greySwan}
            flowMeta={profile.riskFlow}
            activeQuarter={activeQuarter}
            setActiveQuarter={setActiveQuarter}
            selectedRiskId={selectedRiskId}
            setSelectedRiskId={setSelectedRiskId}
            selectedPersona={selectedPersona}
            setSelectedPersona={setSelectedPersona}
            personas={profile.personas}
            onOpenMainFlow={() => setActiveScreen("flow")}
            periodBegin={cfg.periodBegin}
            periodEnd={cfg.periodEnd}
            objectives={output.s3?.objectives || []}
            gate2Reductions={gate2Reductions}
            appetiteThreshold={APPETITE_THRESHOLDS[cfg.appetiteLevel] ?? 18.0}
            liveMode={liveMode}
            livefacts={livefacts}
            fredSeries={fredLive}
            rssSignals={rssSignals}
            industry={hasRun ? profile.entity?.industry : cfg.industry}
            ticker={cfg.ticker}
            loopStats={output.s6 || output.s6?.loop || {}}
            runId={runIdRef.current} />
        )}

      </div>

      {/* ---- AI disclaimer — persistent, present on every screen (outside the
           per-screen activeScreen tree, so no per-screen wiring needed) ---- */}
      <div className="ai-disclaimer">
        <Icon name="spark" size={11} />
        <span>
          Dendrai combines deterministic financial models with AI-generated analysis, recommendations, and drafted content (Claude).
          AI outputs may be inaccurate or incomplete — review before relying on them for decisions.
        </span>
      </div>

      {personaOpen && (
        <div className="pm-overlay" onClick={() => setPersonaOpen(false)}>
          <div className="pm-card" onClick={e => e.stopPropagation()}>
            <div className="pm-head">
              <div className="pm-title">Persona Report</div>
              <button className="btn btn-sm btn-ghost" onClick={() => setPersonaOpen(false)}><Icon name="x" size={12}/></button>
            </div>
            <div className="pm-body">
              <PersonaTab personas={hasRun ? profile.personas : null} selected={selectedPersona} setSelected={setSelectedPersona}
                ticker={cfg.ticker} risks={output.s2?.risks || profile.risks || []}
                loopStats={output.s6 || {}} runId={runIdRef.current}/>
            </div>
          </div>
        </div>
      )}

      <ReportModal open={reportOpen} onClose={() => setReportOpen(false)} payload={reportPayload} />
      <EvidencePackModal open={evidencePackOpen} onClose={() => setEvidencePackOpen(false)}
        runId={runIdRef.current} ticker={cfg.ticker || ""} />
      <OverrideModal open={overrideOpen} gateNum={overrideGateNum} onClose={() => setOverrideOpen(false)} onConfirm={confirmOverride} />
      <AdjustRiskModal
        open={adjustOpen}
        risk={(output.s2?.risks || []).find(r => r && r.id === adjustingRiskId)}
        risks={output.s2?.risks || []}
        ticker={cfg.ticker}
        runId={runIdRef.current}
        narrativeResult={narrativeResult}
        onClose={() => { setAdjustOpen(false); setAdjustingRiskId(null); }}
        onSubmit={submitAdjustment} />
      <AdjustObjectiveModal
        open={adjustObjOpen}
        obj={(output.s3?.objectives || profile.objectives || []).find(o => o && o.id === adjustingObjId)}
        risks={output.s2?.risks || []}
        ticker={cfg.ticker}
        runId={runIdRef.current}
        onClose={() => { setAdjustObjOpen(false); setAdjustingObjId(null); }}
        onSubmit={submitObjAdjustment} />

      <DendraiTweaks tweaks={tweaks} setTweak={setTweak}
        hitl={hitl} setHitl={setHitl}
        velocity={velocity} setVelocity={setVelocity} />

      <AiChatPanel
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        provider={aiChatCfg.provider || "claude"}
        buttonLabel={aiChatCfg.buttonLabel || "Ask Claude"}
        ticker={cfg.ticker}
        industry={cfg.industry}
        output={output}
        useDb={useDb} setUseDb={setUseDb}
        seedQuestion={chatSeedQuestion}
        width={chatW}
        onWidthChange={v => panelLive("chatW", v)}
        onWidthCommit={v => panelCommit("chatW", v)} />
      <ToastHost />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onNavigate={handleLeftNavigate} />
      </ErrorBoundary>
    </div>);

}

// ---- What Changed digest (Change Layer) ----
// "What changed since your last run" — see api_server.py's Change Layer
// section for the materiality rules. Fetches on ticker change and whenever
// a fresh run completes (hasRun flips), so a just-finished run's deltas
// show up immediately without a manual refresh. Renders nothing on a
// ticker's first-ever run (no prior to compare against) or while loading;
// a fetch failure is swallowed the same way govPeerError's siblings are —
// this is a nice-to-have callout, not something worth blocking the screen on.
function WhatChangedDigest({ ticker, hasRun }) {
  const [data, setData] = React.useState(null);
  const [dismissedFor, setDismissedFor] = React.useState(null);

  React.useEffect(() => {
    if (!ticker) { setData(null); return; }
    let cancelled = false;
    MCP.fetchChanges(ticker)
      .then(d => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setData(null); });
    return () => { cancelled = true; };
  }, [ticker, hasRun]);

  if (!data?.has_prior) return null;
  const dismissKey = data.to_run?.run_id;
  if (dismissKey != null && dismissedFor === dismissKey) return null;

  const changes = data.changes || [];
  const CHANGE_ICON = { risk_band: "alert", mscore_band: "flow", zscore_band: "trend" };

  function changeLine(c, i) {
    if (c.type === "risk_band") {
      return (
        <div key={i} className="wcd-row" style={{ "--i": i }}>
          <span className="wcd-row-icon"><Icon name={CHANGE_ICON.risk_band} size={12}/></span>
          <span className="wcd-row-text">
            <b>{c.name}</b> {c.from_band && c.to_band ? "moved" : "shifted"}{" "}
            {c.from_band && c.to_band && (
              <>from <RAGChip rag={c.from_band[0]}>{c.from_band}</RAGChip> to <RAGChip rag={c.to_band[0]}>{c.to_band}</RAGChip></>
            )}
            {" "}<span className="mono muted">({c.from_score?.toFixed(1)} → {c.to_score?.toFixed(1)}, {c.delta > 0 ? "+" : ""}{c.delta?.toFixed(1)})</span>
          </span>
        </div>
      );
    }
    if (c.type === "risk_added" || c.type === "risk_dropped") {
      return (
        <div key={i} className="wcd-row" style={{ "--i": i }}>
          <span className="wcd-row-icon"><Icon name="flow" size={12}/></span>
          <span className="wcd-row-text">
            <b>{c.name}</b> {c.type === "risk_added" ? "is newly assessed this run" : "is no longer assessed (no supporting evidence this run) — not counted as an improvement"}
          </span>
        </div>
      );
    }
    // Only the two score gauges are left; an unknown row type (or one missing its bands) is skipped
    // rather than allowed to crash the whole banner — it renders on every Risk Loop page.
    if ((c.type !== "mscore_band" && c.type !== "zscore_band") || !c.from_band || !c.to_band) return null;
    const label = c.type === "mscore_band" ? "Beneish M-Score" : "Altman Z''-Score";
    return (
      <div key={i} className="wcd-row" style={{ "--i": i }}>
        <span className="wcd-row-icon"><Icon name={CHANGE_ICON[c.type]} size={12}/></span>
        <span className="wcd-row-text">
          <b>{label}</b> crossed from <RAGChip rag={c.from_band[0]}>{c.from_band}</RAGChip> to <RAGChip rag={c.to_band[0]}>{c.to_band}</RAGChip>
          {" "}<span className="mono muted">({c.from_value?.toFixed(2)} → {c.to_value?.toFixed(2)})</span>
        </span>
      </div>
    );
  }

  // "info" rows (risks that appeared / disappeared) explain the comparison but are not themselves alerts.
  const hasMaterial = changes.some(c => c.materiality !== "info");
  return (
    <div className={"wcd" + (hasMaterial ? " wcd-material" : "")}>
      <div className="wcd-head">
        <Icon name={hasMaterial ? "alert" : "check"} size={13}/>
        <span className="wcd-headline">{data.headline}</span>
        <button type="button" className="wcd-dismiss" onClick={() => setDismissedFor(dismissKey)} title="Dismiss">
          <Icon name="x" size={11}/>
        </button>
      </div>
      {changes.length > 0 && <div className="wcd-rows">{changes.map(changeLine)}</div>}
    </div>
  );
}

// ---- Peer comparison chart series (Pipeline screen) ----
// Builds the same {history, forecast} shape used for the subject company's
// KPI charts (see the MCP-mode branch of _runLoopBody above), from a peer
// ticker's own /predictive/full-analysis result — so MultiSeriesForecastChart
// can overlay it directly. Deliberately mirrors rather than shares that
// logic: the subject-company path also drives Monte Carlo bands, gate state,
// and DB persistence, none of which a side comparison should touch.
function _peerForecastBundle(mcpResult) {
  const { fcLabels } = RISK_ENGINE.quarterBoundaries();
  const toQL = (d) => { if (!d) return null; const [y, m] = d.slice(0, 7).split('-').map(Number); return `Q${Math.ceil(m / 3)}-${String(y).slice(-2)}`; };
  const mapQ = (series, scale, digits) =>
    (series || []).slice(-20).map(p => ({ q: toQL(p.quarter_end) || p.quarter_end, v: +(p.value / scale).toFixed(digits) }));
  const linFc = (hist, digits) => {
    if (!hist?.length) return [];
    const last = hist[hist.length - 1].v;
    const step = hist.length >= 2 ? (last - hist[hist.length - 2].v) * 0.5 : 0;
    return fcLabels.map((q, i) => ({ q, base: +(last + step * (i + 1)).toFixed(digits) }));
  };
  const ensembleFc = (fc, digits, scale = 1) =>
    fc?.forecasts?.length
      ? fc.forecasts.map((f, i) => ({ q: fcLabels[i] || `H${i + 1}`, base: +(f.point / scale).toFixed(digits) }))
      : null;

  const bundle = {};
  const fc = mcpResult.forecast;
  if (fc?.history?.length) {
    const h = mapQ(fc.history, 1e6, 0);
    if (h.length >= 4) bundle.revenue = { history: h, forecast: ensembleFc(fc, 0, 1e6) ?? linFc(h, 0) };
  }
  if (fc?.margin_history?.length) {
    const h = mapQ(fc.margin_history, 1, 1);
    if (h.length >= 4) bundle.margin = { history: h, forecast: ensembleFc(fc.margin_forecast, 1) ?? linFc(h, 1) };
  }
  const as = mcpResult.analyst_series;
  if (as?.eps?.length >= 4) {
    const h = mapQ(as.eps, 1, 2);
    bundle.eps = { history: h, forecast: ensembleFc(as.eps_forecast, 2) ?? linFc(h, 2) };
  }
  if (as?.op_margin?.length >= 4) {
    const h = mapQ(as.op_margin, 1, 1);
    bundle.opMargin = { history: h, forecast: ensembleFc(as.op_margin_forecast, 1) ?? linFc(h, 1) };
  }
  if (as?.net_income?.length >= 4) {
    const h = mapQ(as.net_income, 1e6, 0);
    bundle.netIncome = { history: h, forecast: linFc(h, 0) };
  }
  if (as?.ebitda?.length >= 4) {
    const h = mapQ(as.ebitda, 1e6, 0);
    bundle.ebitda = { history: h, forecast: linFc(h, 0) };
  }
  if (as?.fcf?.length >= 4) {
    const h = mapQ(as.fcf, 1e6, 0);
    bundle.fcf = { history: h, forecast: linFc(h, 0) };
  }
  return bundle;
}

// ---- Next Best Action rail (quasi-facilitated navigation) ----
// A single always-current "what should I do next" prompt, computed from real
// app state (pending gates, breached appetite, approval-inbox depth, overdue
// MAPs, unread notifications) — not a generic tour. Deliberately has no
// permanent "seen it, never show again" flag: it's state-driven, so it goes
// quiet on its own once there's genuinely nothing to act on, and comes back
// the moment something new needs attention. Dismissing only clears it for
// the current session (resets on reload) since a queue this short doesn't
// warrant a persisted preference.
function _isMapOverdue(m) {
  if (!m || (m.completion_pct ?? 0) >= 100 || !m.due_date) return false;
  const match = /^(\d{4})-Q([1-4])$/.exec(m.due_date);
  if (!match) return false;
  const dueYear = +match[1], dueQ = +match[2];
  const now = new Date();
  const curYear = now.getFullYear(), curQ = Math.ceil((now.getMonth() + 1) / 3);
  return dueYear < curYear || (dueYear === curYear && dueQ < curQ);
}

function _computeNextActions({ hasRun, running, gateState, output, approvalInboxCount, notifLog, unreadDigestCount, ticker }) {
  const actions = [];
  if (!hasRun && !running) {
    actions.push({ id: "run", priority: 0, screen: "pipeline",
      text: `Run the risk loop for ${ticker || "this entity"} to generate your first assessment.`,
      cta: "Go to Risk Radar" });
  }
  if (hasRun && gateState?.g1 === "pending") {
    actions.push({ id: "gate1", priority: 1, screen: "pipeline", opts: { pipelineFocus: "g1" },
      text: "Gate 1 risk approval is waiting on your review.", cta: "Review Gate 1" });
  }
  if (hasRun && gateState?.g2 === "pending") {
    actions.push({ id: "gate2", priority: 1, screen: "pipeline", opts: { pipelineFocus: "g2" },
      text: "Gate 2 scope approval is waiting on your review.", cta: "Review Gate 2" });
  }
  if (output?.s2?.riskAppetite?.status === "BREACHED") {
    const n = output.s2.riskAppetite.breaching?.length || 0;
    actions.push({ id: "appetite", priority: 1, screen: "pipeline", opts: { pipelineFocus: "s2" },
      text: `Risk appetite breached — ${n} risk${n !== 1 ? "s" : ""} exceed tolerance.`, cta: "Review risks" });
  }
  if (approvalInboxCount > 0) {
    actions.push({ id: "approvals", priority: 2, screen: "approvals",
      text: `${approvalInboxCount} item${approvalInboxCount !== 1 ? "s" : ""} in your Approval Inbox need review.`,
      cta: "Open Approval Inbox" });
  }
  const overdueMaps = (output?.s4?.maps || []).filter(_isMapOverdue);
  if (overdueMaps.length > 0) {
    actions.push({ id: "maps", priority: 2, screen: "maps",
      text: `${overdueMaps.length} management action plan${overdueMaps.length !== 1 ? "s are" : " is"} past their due quarter.`,
      cta: "Open MAPs" });
  }
  const unread = (notifLog?.length || 0) + (unreadDigestCount || 0);
  if (unread > 0) {
    actions.push({ id: "notifs", priority: 3, screen: "notifs",
      text: `${unread} unread notification${unread !== 1 ? "s" : ""}.`, cta: "Open Notifications" });
  }
  return actions.sort((a, b) => a.priority - b.priority);
}

function NextActionRail({ hasRun, running, gateState, output, approvalInboxCount, notifLog, unreadDigestCount, ticker, onNavigate }) {
  const [dismissed, setDismissed] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);

  const actions = _computeNextActions({ hasRun, running, gateState, output, approvalInboxCount, notifLog, unreadDigestCount, ticker });
  // Re-arm the dismissal once the queue changes shape (new action appeared,
  // or the count shifted) — dismissing "review Gate 1" shouldn't also
  // silently swallow a brand-new appetite breach that shows up a minute later.
  const actionsKey = actions.map(a => a.id).join(",");
  const lastKeyRef = React.useRef(actionsKey);
  if (lastKeyRef.current !== actionsKey) {
    lastKeyRef.current = actionsKey;
    if (dismissed) setDismissed(false);
  }

  if (!actions.length || dismissed) return null;
  const top = actions[0];
  const rest = actions.slice(1);

  return (
    <div className="nba">
      <div className="nba-head">
        <span className="nba-icon"><Icon name="compass" size={13}/></span>
        <span className="nba-text">{top.text}</span>
        <button type="button" className="btn btn-sm nba-cta" onClick={() => onNavigate(top.screen, top.opts)}>
          {top.cta} <Icon name="chev-r" size={10}/>
        </button>
        {rest.length > 0 && (
          <button type="button" className="nba-more" onClick={() => setExpanded(v => !v)}>
            +{rest.length} more <Icon name={expanded ? "chev-u" : "chev-d"} size={10}/>
          </button>
        )}
        <button type="button" className="nba-dismiss" onClick={() => setDismissed(true)} title="Dismiss for this session">
          <Icon name="x" size={11}/>
        </button>
      </div>
      {expanded && rest.length > 0 && (
        <div className="nba-rows">
          {rest.map(a => (
            <div key={a.id} className="nba-row">
              <span className="nba-row-text">{a.text}</span>
              <button type="button" className="btn btn-sm" onClick={() => onNavigate(a.screen, a.opts)}>{a.cta}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- Anticipatory help nudge ----
// Reads one cheap, fully-client-side activity signal — how many times the
// current screen has been visited this session — and offers (never
// auto-injects) a way to get oriented: jump to that screen's entry in the
// Intelligenza Workflow guide, or ask the AI chat a seeded-but-not-sent
// question about it. Both offers only ever point at data/screens the user
// can already reach through the normal nav — this never fetches anything on
// its own or bypasses ScreenAccessGate, it just suggests a next click.
const _HELP_NUDGE_THRESHOLD = 3;

function HelpNudge({ activeScreen, visitCount, onNavigate, onAskChat }) {
  const [dismissed, setDismissed] = React.useState(() => new Set());

  if (activeScreen === "help" || visitCount < _HELP_NUDGE_THRESHOLD || dismissed.has(activeScreen)) {
    return null;
  }

  let label = activeScreen;
  for (const section of window.NAV_SECTIONS || []) {
    const item = section.items.find(it => it.id === activeScreen);
    if (item) { label = item.l; break; }
  }

  function dismiss() {
    setDismissed(prev => new Set(prev).add(activeScreen));
  }

  return (
    <div className="help-nudge">
      <span className="help-nudge-icon"><Icon name="compass" size={13}/></span>
      <span className="help-nudge-text">You've come back to {label} a few times this session — need a hand?</span>
      <button type="button" className="btn btn-sm" onClick={() => { dismiss(); onNavigate("help"); }}>
        Show workflow guide <Icon name="chev-r" size={10}/>
      </button>
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => { dismiss(); onAskChat(`What does the ${label} screen do and how should I use it?`); }}>
        Ask in chat
      </button>
      <button type="button" className="help-nudge-dismiss" onClick={dismiss} title="Dismiss for this session">
        <Icon name="x" size={11}/>
      </button>
    </div>
  );
}

// ---- Command palette (Cmd/Ctrl+K) ----
// v1 scope: fuzzy-search over the 33 nav screens (window.NAV_SECTIONS) plus
// the shared control library (window.MASTER_CONTROLS — same live reference
// HITL Gate 2 already reads, see risk-register-review.jsx). Deliberately
// does NOT search risks/MAPs across all runs — output.s2?.risks/s4?.maps
// are only populated for the currently-loaded run, not a standing cross-run
// index, so that would need a new backend endpoint rather than reusing
// existing data (see the UX audit's "worth building" writeup for this item).
function CommandPalette({ open, onClose, onNavigate }) {
  const inputRef = React.useRef(null);
  const [query, setQuery] = React.useState("");
  const [activeIdx, setActiveIdx] = React.useState(0);

  React.useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);
  useEscapeToClose(open, onClose);

  const items = React.useMemo(() => {
    const screens = [];
    (window.NAV_SECTIONS || []).forEach(section => {
      (section.items || []).forEach(item => {
        screens.push({
          key: `screen:${item.id}:${item.govTab || ""}`,
          label: item.l, section: section.label, kind: "Screen",
          go: () => onNavigate(item.id, item.govTab),
        });
      });
    });
    const controls = (window.MASTER_CONTROLS || []).map(c => ({
      key: `control:${c.ref}`,
      label: `${c.ref} — ${c.name}`, section: "Controls", kind: "Control", sub: c.desc,
      go: () => {
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(c.ref).catch(() => {});
        window.showToast?.(`Copied "${c.ref}" — opening Risk & Control Ledger, search for it there.`, { tone: "neutral" });
        onNavigate("rrreview");
      },
    }));
    return [...screens, ...controls];
  }, [onNavigate]);

  const results = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 8);
    return items
      .map(it => {
        const hay = `${it.label} ${it.section} ${it.sub || ""}`.toLowerCase();
        const idx = hay.indexOf(q);
        if (idx === -1) return null;
        const score = it.label.toLowerCase().startsWith(q) ? -1 : idx;
        return { it, score };
      })
      .filter(Boolean)
      .sort((a, b) => a.score - b.score)
      .slice(0, 20)
      .map(r => r.it);
  }, [items, query]);

  function select(it) {
    if (!it) return;
    it.go();
    onClose();
  }

  function onKeyDown(e) {
    if (e.key === "ArrowDown") { e.preventDefault(); setActiveIdx(i => Math.min(i + 1, results.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActiveIdx(i => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); select(results[activeIdx]); }
  }

  if (!open) return null;
  return (
    <div className="cmdk-overlay" role="presentation" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cmdk-box" role="dialog" aria-modal="true" aria-label="Command palette">
        <input ref={inputRef} className="cmdk-input" value={query}
          onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
          placeholder="Search screens and controls…" />
        <div className="cmdk-results">
          {results.length === 0 ? (
            <div className="cmdk-empty">No matches.</div>
          ) : results.map((it, i) => (
            <div key={it.key} className={"cmdk-item" + (i === activeIdx ? " active" : "")}
              onMouseEnter={() => setActiveIdx(i)} onClick={() => select(it)}>
              <span className="cmdk-item-label">{it.label}</span>
              <span className="cmdk-item-meta">{it.kind === "Control" ? "Control" : it.section}</span>
            </div>
          ))}
        </div>
        <div className="cmdk-foot">↑↓ navigate · ↵ select · esc close</div>
      </div>
    </div>
  );
}

// ---- Header ----
function Header({ cfg, liveMode, mcpMode, livefacts, running, hasRun, entityName, entityTicker,
                  aiChatLabel, chatOpen, onChatToggle, onOpenMissionControl }) {
  const auth = window.useAuth ? window.useAuth() : null;
  const DendraiMark = window.DendraiMark;
  const DendraiWordmark = window.DendraiWordmark;
  const [userMenuOpen, setUserMenuOpen] = React.useState(false);
  const [orgUsers, setOrgUsers] = React.useState([]);
  const [managerId, setManagerId] = React.useState(auth?.user?.manager_id ?? "");
  const [savingManager, setSavingManager] = React.useState(false);

  React.useEffect(() => {
    setManagerId(auth?.user?.manager_id ?? "");
  }, [auth?.user?.manager_id]);

  React.useEffect(() => {
    if (!userMenuOpen || orgUsers.length) return;
    fetch("/auth/users", { credentials: "include" })
      .then(r => r.ok ? r.json() : { users: [] })
      .then(d => setOrgUsers(d.users || []))
      .catch(() => {});
  }, [userMenuOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  async function saveManager(e) {
    const val = e.target.value;
    setManagerId(val);
    setSavingManager(true);
    try {
      await fetch("/auth/users/me/manager", {
        method: "PUT", credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manager_id: val ? Number(val) : null }),
      });
    } catch (_) {}
    setSavingManager(false);
  }

  return (
    <header className="hdr">
      <div className="hdr-brand">
        <div className="hdr-logo"><DendraiMark size={19}/></div>
        <div className="hdr-name"><DendraiWordmark size={14}/> <span className="hdr-subname">Intelligenza™</span></div>
      </div>
      <div className="hdr-sep" />
      <div className={"hdr-ctx" + (onOpenMissionControl ? " hdr-ctx-link" : "")}
           role={onOpenMissionControl ? "link" : undefined}
           tabIndex={onOpenMissionControl ? 0 : undefined}
           title={onOpenMissionControl ? "Open Mission Control to change the company or focus" : undefined}
           onClick={onOpenMissionControl}
           onKeyDown={onOpenMissionControl ? (e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpenMissionControl(); } }) : undefined}>
        <span className="hdr-ctx-tkr">{cfg.ticker}</span>
        <span className="muted">·</span>
        {(() => {
          // livefacts and profile.entity are only refreshed when a run
          // completes for the *currently typed* ticker — until then they
          // still hold whatever company was last run. Showing either one
          // next to cfg.ticker without checking its own ticker pairs the
          // new ticker with a stale company name (e.g. "ENTG · International
          // Business Machines Corp" after typing ENTG but before re-running).
          const tkr = (cfg.ticker || "").toUpperCase();
          const factsMatch  = livefacts?.ticker?.toUpperCase() === tkr;
          const entityMatch = entityTicker?.toUpperCase() === tkr;
          const name = factsMatch ? livefacts.entity : entityMatch ? entityName : null;
          return <span style={{ fontSize: 11.5 }}>{name || cfg.company || "—"}</span>;
        })()}
        {(() => {
          const focusList = Array.isArray(cfg.focus) ? cfg.focus : [cfg.focus].filter(Boolean);
          if (!focusList.length) return null;
          if (focusList.length === 1) return <span className="hdr-ctx-pill">{focusList[0]}</span>;
          return (
            <span className="hdr-ctx-pill" title={focusList.join(" · ")}>
              {focusList[0]} <span className="muted">· +{focusList.length - 1}</span>
            </span>
          );
        })()}
      </div>
      <div className="hdr-spacer" />
      {window.NotificationBell && <window.NotificationBell />}
      <div className="hdr-meta">
        <div className="item">
          <span className={"live-dot" + (running || hasRun ? " on" : "")} />
          <span>{running ? "Running" : hasRun ? "Idle · last run live" : "Ready"}</span>
        </div>
        <div className="item">
          <Icon name={mcpMode ? "gear" : liveMode ? "wifi" : "satellite"} size={12} className="muted" />
          <span className="val">{mcpMode ? "MCP" : liveMode ? "LIVE" : "MOCK"}</span>
        </div>
      </div>
      <button
        className={"hdr-ai-btn" + (chatOpen ? " active" : "")}
        onClick={onChatToggle}
        title={chatOpen ? "Close AI chat" : "Open AI chat"}
      >
        <Icon name="spark" size={11} />
        {aiChatLabel || "Ask Claude"}
      </button>
      {auth?.user && (
        <div style={{ position: "relative" }}>
          <button
            className="hdr-user-btn"
            onClick={() => setUserMenuOpen(o => !o)}
            title={`Signed in as ${auth.user.username}`}
          >
            <Icon name="user" size={11} />
            <span className="hdr-user-name">{auth.user.username}</span>
            <Icon name={userMenuOpen ? "chev-u" : "chev-d"} size={10} />
          </button>
          {userMenuOpen && (
            <>
              <div style={{ position: "fixed", inset: 0, zIndex: 49 }} />
              <div style={{
                position: "absolute", top: "100%", right: 0, marginTop: 6, zIndex: 50,
                background: "var(--surface)", border: "1px solid var(--line)", borderRadius: 8,
                padding: "12px 14px", minWidth: 230, boxShadow: "0 8px 24px rgba(0,0,0,0.14)",
              }}>
                <div style={{ fontSize: 11.5, color: "var(--ink-3)", marginBottom: 10 }}>
                  Signed in as <b style={{ color: "var(--ink)" }}>{auth.user.username}</b>
                </div>
                <label className="mono" style={{ display: "block", fontSize: 9.5, color: "var(--ink-4)", letterSpacing: "0.06em", marginBottom: 4 }}>
                  MY MANAGER
                </label>
                <select value={managerId} onChange={saveManager} disabled={savingManager}
                  className="fi-input" style={{ width: "100%", fontSize: 11.5, marginBottom: 8, boxSizing: "border-box" }}>
                  <option value="">— none set —</option>
                  {orgUsers.filter(u => u.id !== auth.user.id).map(u => (
                    <option key={u.id} value={u.id}>{u.display_name || u.username}</option>
                  ))}
                </select>
                <div style={{ fontSize: 9.5, color: "var(--ink-4)", marginBottom: 12, lineHeight: 1.4 }}>
                  Adjustments you submit for Enterprise Risk and SOX gates route to this person for review.
                </div>
                <button className="btn btn-sm" style={{ width: "100%" }} onClick={auth.logout}>
                  <Icon name="logout" size={11} /> Sign out
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </header>);

}

// Expose Header to window for JSX usage
window.Header = Header;

export default App;