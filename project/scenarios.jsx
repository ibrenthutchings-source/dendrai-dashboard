/* ============================================================
   Scenarios panel — Bear / Base / Bull stress test
   ============================================================ */

// Risk codes like TX-FRQ mean nothing to a reader. Build a code → plain-name lookup from the
// run's risk list and use it to rewrite codes in scenario text (also fixes older saved runs).
function riskNameLookup(risks) {
  const m = {};
  (risks || []).forEach(r => { if (r && r.id) m[String(r.id).toUpperCase()] = String(r.name || r.id).split("—")[0].trim(); });
  return m;
}
function plainRiskText(text, lookup) {
  if (typeof text !== "string" || !text) return text;
  // Find a parenthesised run of codes, e.g. "(TX-FRQ, TX-GOV, SGB01C, SGG01C)", and swap in names.
  return text.replace(/\(([^()]*)\)/g, (whole, inner) => {
    const parts = inner.split(/\s*,\s*|\s+and\s+/).map(s => s.trim()).filter(Boolean);
    if (!parts.length || !parts.every(p => /^[A-Z]{2,4}-?[A-Z0-9]{2,5}$/.test(p))) return whole;
    const known = [...new Set(parts.map(p => lookup[p]).filter(Boolean))];
    const unknown = parts.filter(p => !lookup[p]).length;
    const all = known.concat(unknown ? [`${unknown} other${unknown > 1 ? "s" : ""}`] : []);
    return all.length > 1 ? `(${all.slice(0, -1).join(", ")} and ${all[all.length - 1]})` : `(${all[0]})`;
  });
}

function ScenariosPanel({ scenarios, greySwan, reverseStress, historicalAnalogs, governanceScenario, eventProbabilities, ticker, risks, peerTickers, onAddGreySwanRisk, onOpenGate1 }) {
  const [off, setOff] = React.useState({}); // scenarios the user has un-ticked for print / download
  const nameOf = React.useMemo(() => riskNameLookup(risks), [risks]);
  const plainName = k => nameOf[String(k).toUpperCase()] || k;
  // The AI-oversight scenario is shown only when it is one of the events on the Grey Swan list above it.
  const gsListed = greySwan ? [greySwan, ...(Array.isArray(greySwan.alternatives) ? greySwan.alternatives : [])] : [];
  const showAiOversight = !!(governanceScenario && gsListed.some(g => g.id === governanceScenario.id || g.name === governanceScenario.name));
  if (!scenarios) return <Empty>Run the risk loop to fill in these scenarios. Once the most likely case is set, the Bear (worse) and Bull (better) cases are built automatically from economic indicators.</Empty>;
  const exportItems = [
    ...scenarios.map(sc => ({ id: sc.id, label: { bear: "Bear", base: "Base", bull: "Bull" }[sc.id] || String(sc.id).toUpperCase() })),
    greySwan && { id: "grey-swan", label: "Grey Swan" },
    showAiOversight && { id: "ai-oversight", label: "AI oversight" },
    reverseStress && { id: "breaking-point", label: "Breaking point" },
    historicalAnalogs && historicalAnalogs.length > 0 && { id: "past-crises", label: "Past crises" },
  ].filter(Boolean);
  return (
    <div data-screen-label="Scenarios">
      <div className="panel-head">
        <div>
          <div className="kicker">What-if scenarios</div>
          <div className="panel-title mt-8">Bear · Base · Bull · Grey Swan · Breaking Point · Past Crises Replayed{showAiOversight ? " · AI Oversight" : ""}</div>
          <div className="panel-sub">Three worked-out futures: Bear (things go badly), Base (most likely) and Bull (things go well). Each shows what happens to sales, margins and the risk scores. A Grey Swan is an unlikely but believable event that is not on the risk register today, followed through 90 days to show how it could snowball. The sections below add a "breaking point" check (how much would have to go wrong before the business is in serious trouble), replays of real past crises, and an AI-oversight scenario.</div>
        </div>
      </div>

      <ScenarioOdds scenarios={scenarios}/>
      <EventOdds data={eventProbabilities}/>
      <ScenarioExportBar items={exportItems} off={off} setOff={setOff} ticker={ticker}/>

      <div className="scen-grid">
        {scenarios.map(sc => (
          <div key={sc.id} data-scen-id={sc.id} className={`scen-card ${sc.id}`}>
            <div className="head">
              <span className="tag">{sc.id.toUpperCase()}</span>
              <span className="mono" style={{fontSize: 10, color: "var(--ink-3)"}}>
                {sc.probability_pct != null ? `${gsPct(sc.probability_pct)} chance${sc.probability_range ? ` (${gsPct(sc.probability_range[0])}–${gsPct(sc.probability_range[1])})` : ""}` : `${sc.probability} chance`}
              </span>
            </div>
            <div className="scen-name">{sc.name}</div>
            <div className="scen-desc">{plainRiskText(sc.description, nameOf)}</div>

            <div className="scen-metrics">
              <ScenM l="Sales change"     v={`${sc.revenue_impact_pct > 0 ? "+" : ""}${sc.revenue_impact_pct}%`}/>
              <ScenM l="Margin change"      v={`${sc.gross_margin_impact_bps > 0 ? "+" : ""}${(sc.gross_margin_impact_bps / 100).toFixed(1)} pts`}/>
              <ScenM l="Sales at risk" v={sc.revenue_at_risk_m == null ? "—" : window.fmtMoneyM(sc.revenue_at_risk_m)}/>
              <ScenM l="Cash lasts"        v={`${sc.runway_days} days`}/>
            </div>

            <div className="scen-section">
              <div className="lbl">What we assumed</div>
              <div className="scen-pills">
                {Object.entries(sc.assumptions || {}).map(([label, val]) => (
                  <span key={label} className="scen-pill">{label} {String(val)}</span>
                ))}
              </div>
            </div>

            <div className="scen-section">
              <div className="lbl">Risks that would reach the highest level</div>
              <div className="scen-pills">
                {(sc.red_risks || sc.kris_red).length === 0
                  ? <span className="scen-pill">None — no risk reaches the highest level</span>
                  : (sc.red_risks || sc.kris_red).map(k => <span key={k} className="scen-pill red" title={nameOf[String(k).toUpperCase()] ? `Risk code ${k}` : undefined}>{plainName(k)}</span>)}
              </div>
            </div>

            <div className="scen-section">
              <div className="lbl">What auditors should look at</div>
              <ul className="scen-list">
                {sc.audit_focus.map((a, i) => <li key={i}>{a}</li>)}
              </ul>
            </div>

            <div className="scen-section">
              <div className="lbl">Cash position and time to recover</div>
              <div style={{display:"flex", gap: 6, marginTop: 4}}>
                <Pill tone={sc.liquidity === "SUFFICIENT" ? "ok" : "warn"}>{sc.liquidity}</Pill>
                <span className="scen-pill">{sc.recovery.replace(/_/g, " ").toLowerCase()}</span>
              </div>
            </div>

            <div className="scen-section">
              <div className="lbl">Compared with similar companies</div>
              <div style={{fontSize: 11.5, color: "var(--ink-2)", lineHeight: 1.5}}>{sc.vs_peers}</div>
            </div>
          </div>
        ))}
      </div>

      {greySwan && <div data-scen-id="grey-swan"><GreySwanWatchlist key={`${ticker}-${greySwan.as_of}`} data={greySwan} ticker={ticker} risks={risks} onAddRisk={onAddGreySwanRisk} onOpenGate1={onOpenGate1}/></div>}
      {showAiOversight && <div data-scen-id="ai-oversight"><GreySwanCard data={governanceScenario} risks={risks} onAddRisk={onAddGreySwanRisk} onOpenGate1={onOpenGate1}/></div>}
      {reverseStress && <div data-scen-id="breaking-point"><ReverseStressCard data={reverseStress}/></div>}
      {historicalAnalogs && historicalAnalogs.length > 0 && <div data-scen-id="past-crises"><HistoricalAnalogsGrid data={historicalAnalogs} ticker={ticker} peerTickers={peerTickers} greySwan={greySwan}/></div>}
    </div>
  );
}

const gsPct = v => (v < 1 && Number.isInteger(v) ? "<1%" : (v < 10 && !Number.isInteger(v) ? v.toFixed(1) : Math.round(v)) + "%");

// ---------- How likely is each case? ----------
function ScenarioOdds({ scenarios }) {
  const order = ["bear", "base", "bull"];
  const cases = order.map(id => scenarios.find(s => s.id === id)).filter(s => s && s.probability_pct != null);
  if (cases.length < 3) return null;
  const col = { bear: "var(--red)", base: "var(--amber)", bull: "var(--green)" };
  const lab = { bear: "Bear", base: "Base", bull: "Bull" };
  const fit = cases[0].probability_fit;
  const fitted = cases[0].probability_method === "fitted";
  return (
    <div className="scen-odds">
      <div className="scen-odds-title">
        How likely is each case over the next 12 months?
        <span className={"scen-odds-badge" + (fitted ? " fitted" : "")}>{fitted ? "Statistically fitted" : "Judgement estimate"}</span>
        {fitted && fit?.reliability && fit.reliability !== "good" && (
          <span className="scen-odds-badge warn">{fit.reliability === "low" ? "Low reliability" : fit.reliability === "fair" ? "Fair reliability" : "Not back-tested"}</span>
        )}
      </div>
      <div className="scen-odds-bar" role="img" aria-label={cases.map(c => lab[c.id] + " " + c.probability_pct + "%").join(", ")}>
        {cases.map(c => (
          <div key={c.id} style={{width: Math.max(c.probability_pct, 0.6) + "%", background: col[c.id]}}>
            {c.probability_pct >= 8 ? lab[c.id] + " " + gsPct(c.probability_pct) : ""}
          </div>
        ))}
      </div>
      <div className="scen-odds-legend">
        {cases.map(c => (
          <span key={c.id}><i style={{background: col[c.id]}}/>{lab[c.id]} {gsPct(c.probability_pct)}{c.probability_range ? ` (range ${gsPct(c.probability_range[0])}–${gsPct(c.probability_range[1])})` : ""}</span>
        ))}
      </div>
      {fitted && fit && (
        <div className="scen-odds-fit">
          Expected sales growth over the next 12 months: <b>{fit.expected_growth_pct}%</b> (80% range {fit.growth_range_pct.p10}% to {fit.growth_range_pct.p90}%) · fitted to {fit.n_quarters} quarters of this company's revenue
        </div>
      )}
      {(fit?.warnings || []).map((w, i) => <div key={i} className="scen-odds-warn">⚠ {w}</div>)}
      {!fitted && cases[0].probability_fit_note && <div className="scen-odds-warn">{cases[0].probability_fit_note}</div>}
      <div className="scen-odds-note">{cases[0].probability_basis}</div>
    </div>
  );
}

// ---------- Fitted chances of filing events (restatement, auditor change, late report, cyber) ----------
function EventOdds({ data }) {
  if (!data) return null;
  if (!data.fitted) {
    return data.reason ? <div className="scen-odds"><div className="scen-odds-title">Chance of reporting problems <span className="scen-odds-badge">Not fitted</span></div><div className="scen-odds-note">{data.reason}</div></div> : null;
  }
  const rows = ["restatement", "auditor", "late_filing", "cyber"].map(k => ({ k, ...data.events[k] })).filter(r => r.label);
  const top = Math.max(...rows.map(r => Math.max(r.hi, r.typical_pct)), 1);
  const m = data.model || {};
  return (
    <div className="scen-odds">
      <div className="scen-odds-title">
        How likely is this company to report a problem in the next 12 months?
        <span className="scen-odds-badge fitted">Statistically fitted</span>
      </div>
      <div className="ev-table">
        <div className="ev-row ev-head"><span>Event</span><span>This company</span><span>Average company studied</span><span/></div>
        {rows.map(r => (
          <div key={r.k} className="ev-row">
            <span>{r.label}{r.base_rate_only ? <em> · base rate only</em> : null}</span>
            <span><b>{gsPct(r.pct)}</b> <em>({gsPct(r.lo)}–{gsPct(r.hi)})</em></span>
            <span>{gsPct(r.typical_pct)}</span>
            <span className="ev-bar"><i style={{width: (r.pct / top * 100) + "%"}}/><u style={{left: (r.typical_pct / top * 100) + "%"}}/></span>
          </div>
        ))}
      </div>
      {(data.warnings || []).map((w, i) => <div key={i} className="scen-odds-warn">⚠ {w}</div>)}
      <div className="scen-odds-note">
        Fitted on {m.company_years} company-years from {m.companies} SEC-listed companies (data through {m.data_through}), using the numbers in each annual report and the company's filing record. The range reflects uncertainty in the fit. Based on the report for the year ended {data.as_of_report}. Checked on later years the model had not seen; the cyber figure is a plain base rate because the SEC rule only began in December 2023. It does not see allegations or news.
      </div>
    </div>
  );
}

// ---------- PRINT / DOWNLOAD — pick one or more scenarios ----------
// Copies the on-screen cards (charts included) into a temporary host, so what you print or save is
// exactly what you see. Download writes a self-contained .html file that opens and prints anywhere.
function gsBuildHost(ids, labels, ticker) {
  const host = document.createElement("div");
  host.id = "scen-print-host";
  const head = document.createElement("div");
  head.className = "scen-print-head";
  const h = document.createElement("h1");
  h.textContent = (ticker ? ticker + " · " : "") + "Scenario report";
  const p = document.createElement("p");
  p.textContent = "Created " + new Date().toLocaleString() + " · " + labels.join(", ");
  head.appendChild(h); head.appendChild(p); host.appendChild(head);
  ids.forEach(id => {
    const n = document.querySelector('[data-scen-id="' + id + '"]');
    if (!n) return;
    const c = n.cloneNode(true);
    c.classList.add("scen-print-item");
    host.appendChild(c);
  });
  return host;
}

function gsPrint(ids, labels, ticker) {
  const host = gsBuildHost(ids, labels, ticker);
  document.body.appendChild(host);
  document.body.classList.add("print-scen");
  const done = () => {
    document.body.classList.remove("print-scen");
    host.remove();
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
}

function gsDownload(ids, labels, ticker) {
  const host = gsBuildHost(ids, labels, ticker);
  let css = "";
  Array.from(document.styleSheets).forEach(ss => {
    try { css += Array.from(ss.cssRules).map(r => r.cssText).join("\n") + "\n"; } catch (e) { /* cross-origin sheet: skip */ }
  });
  const attrs = Array.from(document.documentElement.attributes).map(a => a.name + '="' + String(a.value).replace(/"/g, "&quot;") + '"').join(" ");
  const title = (ticker ? ticker + " " : "") + "scenario report";
  const html = "<!doctype html><html " + attrs + '><head><meta charset="utf-8"><title>' + title + "</title><style>" + css + "</style>" +
    "<style>html,body{height:auto!important;overflow:visible!important;background:#fff}body{margin:0;padding:24px;max-width:1100px;margin:0 auto;-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
    ".scen-print-head h1{font-size:20px;margin:0 0 4px}.scen-print-head p{font-size:11px;color:#666;margin:0 0 16px}.scen-print-item{margin-bottom:16px;break-inside:avoid}</style>" +
    '</head><body class="' + document.body.className.replace(/print-scen/g, "") + '">' + host.outerHTML + "</body></html>";
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = (ticker ? ticker + "-" : "") + "scenarios-" + new Date().toISOString().slice(0, 10) + ".html";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function ScenarioExportBar({ items, off, setOff, ticker }) {
  const chosen = items.filter(i => !off[i.id]);
  const ids = chosen.map(i => i.id), labels = chosen.map(i => i.label);
  const allOn = chosen.length === items.length;
  return (
    <div className="scen-export-bar">
      <span className="scen-export-lbl">Print or download:</span>
      <div className="scen-export-chips">
        {items.map(i => (
          <label key={i.id} className={"scen-export-chip" + (off[i.id] ? "" : " on")}>
            <input type="checkbox" checked={!off[i.id]} onChange={() => setOff(o => ({ ...o, [i.id]: !o[i.id] }))}/>
            {i.label}
          </label>
        ))}
        <button className="scen-export-link" onClick={() => setOff(allOn ? Object.fromEntries(items.map(i => [i.id, true])) : {})}>{allOn ? "Clear all" : "Select all"}</button>
      </div>
      <div className="scen-export-btns">
        <button className="btn btn-sm" disabled={!ids.length} onClick={() => gsPrint(ids, labels, ticker)}><Icon name="download" size={11}/> Print / PDF</button>
        <button className="btn btn-sm" disabled={!ids.length} onClick={() => gsDownload(ids, labels, ticker)}><Icon name="download" size={11}/> Download (.html)</button>
      </div>
    </div>
  );
}

// ---------- REVERSE STRESS TEST — backward-solved breakpoint ----------
function ReverseStressCard({ data }) {
  return (
    <div className="scen-card reverse-stress" style={{marginTop: 14}}>
      <div className="head">
        <span className="tag" style={{background: "var(--surface-2)", color: "var(--ink-2)"}}>BREAKING POINT CHECK</span>
        <span className="mono" style={{fontSize: 10, color: data.already_breached ? "var(--red-ink)" : "var(--ink-3)"}}>
          {data.already_breached ? "ALREADY BREACHED" : `${data.headroom_pts} points of room`}
        </span>
      </div>
      <div className="scen-name">{data.breakpoint.label}</div>
      <div className="scen-desc">{data.breakpoint.definition}</div>

      <div className="scen-metrics">
        <ScenM l="Cash generated today" v={`${data.current_fcf_margin_pct}%`}/>
        <ScenM l="Room before the limit" v={`${data.headroom_pts} points`}/>
        <ScenM l="Sales fall that would break it" v={`${data.required_shock.revenue_decline_pts}%`}/>
        <ScenM l="Margin squeeze that would break it" v={`${(data.required_shock.margin_compression_bps / 100).toFixed(1)} points`}/>
      </div>

      <div className="scen-section">
        <div className="lbl">In plain words</div>
        <div style={{fontSize: 11.5, color: "var(--ink-2)", lineHeight: 1.5}}>{data.narrative}</div>
      </div>

      <div className="scen-section">
        <div className="lbl">Risks that matter most · most likely route: {data.primary_vector === "revenue" ? "falling sales" : "shrinking margins"}</div>
        <div className="scen-pills">
          {data.contributing_risks.map(r => (
            <span key={r.id} className={`scen-pill${r.rag === "R" ? " red" : ""}`}>{r.id} {r.name} · {r.share}%</span>
          ))}
        </div>
      </div>

      <div className="scen-section">
        <div className="lbl">Warning signs to watch</div>
        <ul className="scen-list">
          {data.monitoring_kris.map((k, i) => <li key={i}>{k}</li>)}
        </ul>
      </div>

      <div className="scen-section">
        <div className="lbl">What auditors should look at</div>
        <ul className="scen-list">
          {data.audit_focus.map((a, i) => <li key={i}>{a}</li>)}
        </ul>
      </div>
    </div>
  );
}

// ---------- HISTORICAL ANALOGS — real macro shocks replayed against current ratios ----------
function HistoricalAnalogsGrid({ data, ticker, peerTickers, greySwan }) {
  const [replay, setReplay] = React.useState(null);            // null = loading | "error" | the /edgar/crisis-replay response
  const peerKey = (peerTickers || []).slice(0, 8).join(",");
  React.useEffect(() => {
    if (!ticker || !(window.MCP && window.MCP.fetchCrisisReplay)) { setReplay("error"); return; }
    let live = true;
    setReplay(null);
    window.MCP.fetchCrisisReplay(ticker, peerKey ? peerKey.split(",") : []).then(r => live && setReplay(r || "error")).catch(() => live && setReplay("error"));
    return () => { live = false; };
  }, [ticker, peerKey]);
  const cards = React.useMemo(() => window.RISK_ENGINE.mergeCrisisReplay(data, replay && replay !== "error" ? replay : null), [data, replay]);
  const pc = v => v == null ? "–" : `${v > 0 ? "+" : ""}${v}%`;
  const pts = v => v == null ? "–" : `${v > 0 ? "+" : ""}${v} pts`;
  const fy = d => d ? new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" }) : "";
  const prec = greySwan && greySwan.precedent;
  return (
    <div style={{marginTop: 14}}>
      <div className="kicker">Past crises: what actually happened to this company</div>
      <div className="panel-sub" style={{marginBottom: 10}}>
        {replay === null ? "Reading this company's own filings for each shock…"
          : replay === "error" ? "The company's filings could not be read, so these are industry-model estimates, not its own history."
          : "Each card shows the company's own reported results through the shock, next to its peers. Shocks that did not hurt it, or that no filing covers, are shown briefly and are not modelled."}
      </div>
      {prec && (
        <div className="scen-card analog" style={{marginBottom: 10}}>
          <div className="scen-name">Closest real precedent for the lead event: {prec.name} <span style={{fontWeight: 400, color: "var(--ink-3)"}}>({prec.when})</span></div>
          <div className="scen-desc">{prec.what}</div>
          <div style={{fontSize: 11, color: "var(--ink-2)"}}>{prec.lesson}</div>
          <div style={{fontSize: 10, color: "var(--ink-3)", marginTop: 4}}>Lead event: {greySwan.name}. Figures come from public reporting and are approximate. Confirm them before using them outside the company.</div>
        </div>
      )}
      <div className="scen-grid">
        {cards.map(h => {
          const c = h.company_actual;
          if (h.status === "resilient") return (
            <div key={h.id} className="scen-card analog" style={{opacity: 0.85}}>
              <div className="head"><span className="tag" style={{background: "var(--surface-2)", color: "var(--ink-2)"}}>{h.period}</span><span className="mono" style={{fontSize: 10, color: "var(--green-ink)"}}>Not materially affected</span></div>
              <div className="scen-name">{h.name}</div>
              <div className="scen-desc">Sales {pc(c.revenue_change_pct)}, gross margin {pts(c.gross_margin_change_pts)}, operating margin {pts(c.operating_margin_change_pts)} ({fy(c.baseline_fy)} to {fy(c.trough_fy)}).{h.vs_peers ? ` Revenue was ${h.vs_peers}.` : ""}</div>
            </div>
          );
          if (h.status === "no_history") return (
            <div key={h.id} className="scen-card analog" style={{opacity: 0.8}}>
              <div className="head"><span className="tag" style={{background: "var(--surface-2)", color: "var(--ink-2)"}}>{h.period}</span><span className="mono" style={{fontSize: 10, color: "var(--ink-3)"}}>No filings cover this</span></div>
              <div className="scen-name">{h.name}</div>
              <div className="scen-desc">{h.no_history_reason || "No annual filings in the data cover this period."} No company figure is shown. The industry-model estimate would be {h.revenue_impact_pct}% of sales, but it is not this company's history.</div>
            </div>
          );
          return (
            <div key={h.id} className="scen-card analog">
              <div className="head">
                <span className="tag" style={{background: "var(--surface-2)", color: "var(--ink-2)"}}>{h.period}</span>
                <span className="mono" style={{fontSize: 10, color: "var(--ink-3)"}} title={h.probability_basis}>{h.probability}</span>
              </div>
              <div className="scen-name">{h.name}</div>
              <div className="scen-desc">{h.parallel}</div>
              {c ? (
                <>
                  <div className="scen-metrics">
                    <ScenM l="Sales change" v={pc(c.revenue_change_pct)}/>
                    <ScenM l="Gross margin" v={pts(c.gross_margin_change_pts)}/>
                    <ScenM l="Operating margin" v={pts(c.operating_margin_change_pts)}/>
                    <ScenM l="Worst quarter, year on year" v={pc(c.worst_quarter_yoy_pct)}/>
                  </div>
                  <div style={{fontSize: 11, color: "var(--ink-2)", marginTop: 6}}>
                    Fiscal year ending {fy(c.baseline_fy)} compared with the year ending {fy(c.trough_fy)}, as filed.
                    {h.peers && h.peers.n > 0 ? ` Median of ${h.peers.n} peers: sales ${pc(h.peers.median_revenue_change_pct)} (middle half ${pc(h.peers.p25)} to ${pc(h.peers.p75)}).` : " No peer figures."}
                    {h.vs_peers ? ` This company was ${h.vs_peers}.` : ""}
                  </div>
                </>
              ) : (
                <div className="scen-metrics">
                  <ScenM l="Sales change (model)" v={`${h.revenue_impact_pct}%`}/>
                  <ScenM l="Sales at risk (model)" v={window.fmtMoneyM(h.revenue_at_risk_m)}/>
                </div>
              )}
              {h.model_label && <div className="scen-prob-note">{h.model_label}</div>}
              <div className="scen-section">
                <div className="lbl">What happened to the economy then</div>
                <div className="scen-pills">
                  {Object.entries(h.realized_deltas).map(([k, v]) => (
                    <span key={k} className="scen-pill">{k.replace(/_/g, " ")} {v > 0 ? "+" : ""}{v}</span>
                  ))}
                </div>
              </div>
              {h.probability_basis && <div style={{fontSize: 10.5, color: "var(--ink-3)", marginTop: 8}}>{h.probability_basis}</div>}
              {!c && h.sensitivity_basis && <div style={{fontSize: 10.5, color: "var(--ink-3)", marginTop: 4}}>{h.sensitivity_basis}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Shared look for the two Grey Swan charts. Fixed-ratio viewBox, so text never stretches.
const GS_DAY = t => (t === "T+0" ? "Today" : String(t).replace(/^T\+/, "Day "));
const GS_FONT = "Geist Mono, monospace";

function GsScoreChart({ ts, curve, speed, ragColor, ragInk }) {
  const W = 440, H = 230, padL = 46, padR = 34, padT = 26, padB = 30, maxScore = 25;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const useCurve = Array.isArray(curve) && curve.length > 2;
  const dayOf = t => (t.t === "T+0" ? 0 : parseInt(String(t.t).replace(/^T\+/, ""), 10) || 0);
  const xAt = d => padL + plotW * (d / 90);
  const y = s => padT + plotH - (Math.min(s, maxScore) / maxScore) * plotH;
  const series = useCurve ? curve.map(c => [c.d, c.score]) : ts.map(t => [dayOf(t), t.score]);
  const line = series.map(([d, sc]) => `${xAt(d)},${y(sc)}`).join(" ");
  const area = `${padL},${y(0)} ${line} ${xAt(90)},${y(0)}`;
  const plat = speed && speed.plateau_day;
  const peakScore = ts[ts.length - 1].score;
  return (
    <div className="gs-chart">
      <div className="gs-chart-title">How bad the risk score gets <span>(0 to 25){speed ? " · " + (plat ? `peaks on day ${plat}, then stays there` : "still rising on day 90") : ""}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={"Risk score over 90 days" + (plat ? `, peaking on day ${plat}` : ", still rising on day 90")}>
        <rect x={padL} y={y(25)} width={plotW} height={y(15) - y(25)} fill="var(--red)" opacity="0.10"/>
        <rect x={padL} y={y(15)} width={plotW} height={y(9) - y(15)} fill="var(--amber)" opacity="0.10"/>
        <rect x={padL} y={y(9)} width={plotW} height={y(0) - y(9)} fill="var(--green)" opacity="0.10"/>
        {[["High", 20, "var(--red-ink)"], ["Medium", 12, "var(--amber-ink)"], ["Low", 4.5, "var(--green-ink)"]].map(([l, v, c]) => (
          <text key={l} x={padL - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill={c} fontFamily={GS_FONT}>{l}</text>
        ))}
        <line x1={padL} x2={W - padR} y1={y(15)} y2={y(15)} stroke="var(--red)" strokeWidth="0.8" strokeDasharray="3 3" opacity="0.6"/>
        <line x1={padL} x2={W - padR} y1={y(9)} y2={y(9)} stroke="var(--amber)" strokeWidth="0.8" strokeDasharray="3 3" opacity="0.6"/>
        <polygon points={area} fill="var(--ink)" opacity="0.06"/>
        <polyline points={line} fill="none" stroke="var(--ink)" strokeWidth="2" strokeLinejoin="round"/>
        {plat ? (
          <g>
            <line x1={xAt(plat)} x2={xAt(plat)} y1={padT} y2={padT + plotH} stroke="var(--ink-3)" strokeWidth="0.8" strokeDasharray="2 3"/>
            <text x={xAt(plat)} y={padT - 8} textAnchor="middle" fontSize="10" fill="var(--ink-3)" fontFamily={GS_FONT}>peak · day {plat}</text>
            <circle cx={xAt(plat)} cy={y(peakScore)} r="4" fill="var(--ink)"/>
          </g>
        ) : null}
        {ts.map((t, i) => {
          const cx = xAt(dayOf(t)), cy = y(t.score);
          return (
            <g key={i}>
              <circle cx={cx} cy={cy} r="6" fill={ragColor[t.rag]} stroke="var(--surface)" strokeWidth="2"/>
              <text x={cx} y={Math.max(12, cy - 12)} textAnchor="middle" fontSize="12" fontWeight="600" fill={ragInk[t.rag]} fontFamily={GS_FONT}>{t.score.toFixed(1)}</text>
              <text x={cx} y={H - 10} textAnchor="middle" fontSize="11" fill="var(--ink-3)" fontFamily={GS_FONT}>{GS_DAY(t.t)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function GsExposureChart({ ts, ragColor }) {
  const haveMoney = ts.some(t => t.impact_$m > 0);
  const vals = ts.map(t => haveMoney ? t.impact_$m : t.likelihood * 100);
  const fmt = v => haveMoney ? window.fmtMoneyM(v) : `${Math.round(v)}%`;
  const W = 440, H = 230, padL = 14, padR = 14, padT = 26, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const max = Math.max(...vals, 1) * 1.1;
  const slot = plotW / ts.length, bw = Math.min(54, slot * 0.6);
  return (
    <div className="gs-chart">
      <div className="gs-chart-title">{haveMoney ? "Sales at risk" : "Chance it gets this far"} <span>{haveMoney ? "(cumulative, by that day)" : "(if the event starts; not the 12-month chance)"}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={haveMoney ? "Sales at risk by day" : "Chance by day"}>
        <line x1={padL} x2={W - padR} y1={padT + plotH} y2={padT + plotH} stroke="var(--line)" strokeWidth="1"/>
        {ts.map((t, i) => {
          const h = (vals[i] / max) * plotH, cx = padL + slot * (i + 0.5), top = padT + plotH - h;
          return (
            <g key={i}>
              {h > 0 && <rect x={cx - bw / 2} y={top} width={bw} height={h} rx="3" fill={ragColor[t.rag]} opacity="0.85"/>}
              <text x={cx} y={Math.max(12, top - 7)} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--ink-2)" fontFamily={GS_FONT}>{vals[i] > 0 ? fmt(vals[i]) : "—"}</text>
              <text x={cx} y={H - 10} textAnchor="middle" fontSize="11" fill="var(--ink-3)" fontFamily={GS_FONT}>{GS_DAY(t.t)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// "Why this scenario, and why this size" — every input that moved the choice, grouped by where it came from
function GsWhy({ sel, builtFrom }) {
  if (sel.basis !== "evidence") {
    return <div className="gs-why"><div className="gs-why-note">Nothing in this company's evidence, news or numbers points to any particular rare event yet, so the usual one for this industry is shown. It will change as the loop picks up new information.</div></div>;
  }
  return (
    <div className="gs-why">
      <div className="gs-why-title">Why this scenario was chosen for this company</div>
      {(sel.factors || []).map(g => (
        <div key={g.kind} className="gs-why-row">
          <span className="gs-why-kind">{g.kind}</span>
          <ul>{g.items.slice(0, 3).map((f, i) => <li key={i}>{f.text}</li>)}</ul>
        </div>
      ))}
      {sel.severity && (
        <div className="gs-why-row">
          <span className="gs-why-kind">Size</span>
          <ul>{sel.severity.why.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      )}
      <div className="gs-why-foot">
        Match score {sel.event_score}
        {sel.runner_up ? <> · next closest: {sel.runner_up.name} ({sel.runner_up.score})</> : null}
        {builtFrom && builtFrom.signals != null ? <> · {builtFrom.signals} news / regulatory / economic signals considered{builtFrom.live_economy ? "" : " (no live economic readings in this run)"}</> : null}
      </div>
    </div>
  );
}

// ---------- GREY SWAN — chance it happens in the next 12 months, with the trend across runs ----------
// Pure: compares this run's chance with the earlier recorded runs of the SAME event. A different event
// is never compared (a change in the chosen event is not a change in likelihood).
function gsTrend(data, history) {
  if (!Array.isArray(history)) return { kind: "unavailable" };
  const cur = data.probability_pct;
  const prior = history.filter(h => h.as_of !== data.as_of);          // history is newest-first
  if (!prior.length) return { kind: "first" };
  const same = prior.filter(h => h.event_name === data.name);
  if (!same.length) return { kind: "event_changed", last: prior[0] };
  const last = same[0];
  const delta = cur - last.probability_pct;
  const series = [...same.slice(0, 5).reverse().map(h => h.probability_pct), cur];
  return { kind: Math.abs(delta) < 0.5 ? "flat" : delta > 0 ? "up" : "down", delta, last, series };
}

function GsSpark({ series, color }) {
  const W = 88, H = 28, P = 3;
  const lo = Math.min(...series), hi = Math.max(...series), span = Math.max(hi - lo, 1);
  const pts = series.map((v, i) => [P + (i * (W - 2 * P)) / Math.max(series.length - 1, 1), H - P - ((v - lo) / span) * (H - 2 * P)]);
  const last = pts[pts.length - 1];
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={"Chance by run: " + series.map(v => gsPct(v)).join(", ")}>
      <polyline points={pts.map(p => p.join(",")).join(" ")} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round"/>
      <circle cx={last[0]} cy={last[1]} r="2.6" fill={color}/>
    </svg>
  );
}

function GsLikelihood({ data, ticker }) {
  const [history, setHistory] = React.useState(undefined);   // undefined = loading, null = unavailable
  React.useEffect(() => {
    if (!ticker || !data.as_of || !(window.MCP && window.MCP.fetchGreySwanHistory)) { setHistory(null); return; }
    let live = true;
    window.MCP.fetchGreySwanHistory(ticker).then(r => live && setHistory(r.history || [])).catch(() => live && setHistory(null));
    return () => { live = false; };
  }, [ticker, data.as_of, data.name]);

  const pct = data.probability_pct;
  const big = pct != null ? gsPct(pct) : String(data.probability || "—").split(" ")[0];
  const fitted = data.probability_method === "fitted";
  const t = history === undefined ? { kind: "loading" } : gsTrend(data, history || null);
  const rising = t.kind === "up", falling = t.kind === "down";
  const col = rising ? "var(--red-ink)" : falling ? "var(--green-ink)" : "var(--ink-2)";
  const fmtDelta = d => (d > 0 ? "+" : "") + d.toFixed(1).replace(/\.0$/, "") + " pts";
  const when = iso => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

  let trendLine = null, trendSub = null;
  if (t.kind === "up" || t.kind === "down") {
    trendLine = `${rising ? "▲" : "▼"} ${fmtDelta(t.delta)} since the last run`;
    trendSub = `was ${gsPct(t.last.probability_pct)} on ${when(t.last.as_of)}`;
  } else if (t.kind === "flat") {
    trendLine = "● Little changed since the last run";
    trendSub = `was ${gsPct(t.last.probability_pct)} on ${when(t.last.as_of)}`;
  } else if (t.kind === "first") {
    trendLine = "First run recorded";
    trendSub = "The trend appears after the next run.";
  } else if (t.kind === "event_changed") {
    trendLine = "Different event from the last run";
    trendSub = `Last run assessed “${t.last.event_name}” at ${gsPct(t.last.probability_pct)}, so the two are not compared.`;
  } else if (t.kind === "unavailable") {
    trendSub = ticker ? "Trend unavailable (no saved run history)." : "Trend is tracked for the lead event only.";
  }

  return (
    <div className="gs-lik">
      <div className="gs-lik-main">
        <div className="gs-lik-label">Chance this happens in the next 12 months</div>
        <div className="gs-lik-row">
          <span className="gs-lik-pct mono" title={data.probability_basis}>{big}</span>
          <span className="gs-lik-meta">
            {data.probability_range && <span className="mono">range {gsPct(data.probability_range[0])}–{gsPct(data.probability_range[1])}</span>}
            <span className={"scen-odds-badge" + (fitted ? " fitted" : "")}>{fitted ? "fitted" : "judgement"}</span>
          </span>
        </div>
      </div>
      {(trendLine || trendSub) && (
        <div className="gs-lik-trend">
          <div>
            {trendLine && <div className="gs-lik-trend-line" style={{ color: col }}>{trendLine}</div>}
            {trendSub && <div className="gs-lik-trend-sub">{trendSub}</div>}
          </div>
          {t.series && t.series.length > 1 && <GsSpark series={t.series} color={col === "var(--ink-2)" ? "var(--ink-3)" : col}/>}
        </div>
      )}
    </div>
  );
}

// Is this Grey Swan event already a risk on the register? The event names the risk categories it would hit
// (selection.categories, e.g. TX-CYB); a register risk in any of them covers it. Read from the live register
// the reviewer sees, so a risk added a moment ago shows up straight away.
const GS_RAG_WORD = { R: "HIGH", A: "MEDIUM", G: "LOW" };
function gsRegisterStatus(item, risks) {
  const cats = (item && item.selection && item.selection.categories) || [];
  const reg = Array.isArray(risks) ? risks : [];
  const matches = reg.filter(r => cats.includes(r.id)).sort((a, b) => (b.score || 0) - (a.score || 0));
  const best = matches[0] || null;
  const missing = cats.filter(c => !reg.some(r => r.id === c));
  return { cats, matches, best, missing, on: !!best, pending: !!(best && best._isNew), canAdd: !best && cats.length > 0 };
}
function GsRegisterChip({ st }) {
  if (!st.cats.length) return <span className="mono" style={{color: "var(--ink-3)"}}>n/a</span>;
  if (!st.on) return <span className="gs-reg-chip off">Not on register</span>;
  const rag = st.best.rag || "G";
  return <span className={"gs-reg-chip on " + rag} title={st.best.name}>{st.pending ? "Added · awaiting review" : `Already a risk · ${GS_RAG_WORD[rag] || rag} ${Number(st.best.score).toFixed(1)}`}</span>;
}

function GsRegisterBanner({ data, risks, onAddRisk, onOpenGate1 }) {
  const st = gsRegisterStatus(data, risks);
  if (!st.cats.length) return null;
  const catName = id => (window.RISK_ENGINE && window.RISK_ENGINE.CATALOG_BY_ID && window.RISK_ENGINE.CATALOG_BY_ID[id] || {}).name || id;
  if (st.on) {
    const b = st.best, rag = b.rag || "G";
    return (
      <div className={"gs-reg-banner on " + rag} role="status">
        <div>
          <strong>{st.pending ? "Added to the risk loop. Waiting for Gate 1 review." : "Already a risk on your register."}</strong>{" "}
          {b.name} is rated <strong>{GS_RAG_WORD[rag] || rag}</strong> ({Number(b.score).toFixed(1)} out of 25) today.
          {st.matches.length > 1 && <> Also covered by {st.matches.slice(1).map(m => m.name).join(", ")}.</>}
          {st.pending && <> It stays a draft until a reviewer scores and approves it.</>}
        </div>
        {st.pending && onOpenGate1 && <button type="button" className="btn btn-sm" onClick={onOpenGate1}>Open Gate 1 review</button>}
      </div>
    );
  }
  const target = st.missing[0];
  return (
    <div className="gs-reg-banner off" role="status">
      <div>
        <strong>Not on your risk register.</strong> No assessed risk covers {st.cats.map(catName).join(" or ")}. Add it to the risk loop and it goes to Gate 1 for a reviewer to score and approve before it counts.
      </div>
      {onAddRisk && <button type="button" className="btn btn-sm primary" onClick={() => onAddRisk(data, target)}>Add to risk loop</button>}
    </div>
  );
}

function GsFinancialPanel({ fi }) {
  const money = v => v == null ? "–" : (v < 0 ? "-" : "") + window.fmtMoneyM(Math.abs(Math.round(v)));
  const cell = (m, v) => v == null ? "–" : m.unit === "months" ? `${v.toFixed(0)} mo` : money(v);
  const flagInk = { R: "var(--red-ink)", A: "var(--amber-ink)" };
  return (
    <div className="scen-section" style={{marginTop: 12, width: "100%"}}>
      <div className="lbl">What this does to the company · {fi.channel_label}</div>
      <table style={{width: "100%", borderCollapse: "collapse", fontSize: 11.5, marginTop: 6}}>
        <thead>
          <tr style={{color: "var(--ink-3)", textAlign: "right"}}>
            <th style={{textAlign: "left", fontWeight: 500}}>Measure</th><th style={{fontWeight: 500}}>Mild</th><th style={{fontWeight: 500}}>Central</th><th style={{fontWeight: 500}}>Severe</th>
          </tr>
        </thead>
        <tbody>
          {fi.metrics.map(m => (
            <tr key={m.key} style={{borderTop: "1px solid var(--line, #e5e5e5)"}}>
              <td style={{padding: "3px 0"}}>{m.label}</td>
              <td className="mono" style={{textAlign: "right"}}>{cell(m, m.mild)}</td>
              <td className="mono" style={{textAlign: "right", fontWeight: 600}}>{cell(m, m.central)}</td>
              <td className="mono" style={{textAlign: "right"}}>{cell(m, m.severe)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {fi.flags.length > 0 && (
        <ul style={{margin: "8px 0 0", paddingLeft: 16, fontSize: 11.5}}>
          {fi.flags.map((f, i) => <li key={i} style={{color: flagInk[f.level] || "var(--ink-2)"}}>{f.text}</li>)}
        </ul>
      )}
      <div style={{fontSize: 10.5, color: "var(--ink-3)", marginTop: 8, lineHeight: 1.5}}>
        <div>{fi.recovery_note}.</div>
        <div>{fi.secondary_effects}</div>
        {fi.basis.map((b, i) => <div key={i}>{b}.</div>)}
        <div>{fi.range_note}</div>
        <div>Not in the data: {fi.data_gaps.join(" ")}</div>
      </div>
    </div>
  );
}

// ---------- GREY SWAN WATCHLIST: every event scored on loss, chance and speed, sortable, details for any of them ----------
const GS_SPEED_WORD = { fast: "Fast", steady: "Steady", slow: "Slow" };
const GS_SPEED_ARROWS = { fast: "▲▲▲", steady: "▲▲", slow: "▲" };
// Expected loss = chance of the trigger in 12 months x the loss if it happens (day 90). Null with no dollar figure.
const gsExpectedLossM = d => (d.peak_impact_m > 0 && d.probability_pct != null) ? d.peak_impact_m * d.probability_pct / 100 : null;
const GS_SORTS = [
  { id: "expected", label: "Expected loss", key: d => gsExpectedLossM(d) },
  { id: "loss",     label: "Loss if it happens", key: d => (d.peak_impact_m > 0 ? d.peak_impact_m : null) },
  { id: "chance",   label: "Chance", key: d => d.probability_pct },
  { id: "speed",    label: "Speed", key: d => (d.speed ? d.speed.rise_30d - (d.speed.days_to_red ?? 91) / 1000 : null) },
  { id: "evidence", label: "Evidence match", key: d => (d.selection ? d.selection.event_score : null) },
];
function GsSpeedSpark({ curve, plateau }) {
  if (!Array.isArray(curve) || curve.length < 3) return null;
  const W = 64, H = 22, mx = Math.max(...curve.map(c => c.score), 1), mn = Math.min(...curve.map(c => c.score));
  const x = d => 1 + (W - 2) * d / 90, y = s => H - 2 - (H - 4) * ((s - mn) / Math.max(mx - mn, 0.1));
  return (
    <svg className="gs-spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <polyline points={curve.map(c => `${x(c.d)},${y(c.score)}`).join(" ")} fill="none" stroke="var(--ink-2)" strokeWidth="1.6" strokeLinejoin="round"/>
      {plateau ? <circle cx={x(plateau)} cy={y(mx)} r="2.4" fill="var(--red)"/> : <circle cx={x(90)} cy={y(mx)} r="2.4" fill="var(--red)"/>}
    </svg>
  );
}
function GsSpeedCell({ d }) {
  const sp = d.speed;
  if (!sp) return <span className="muted">—</span>;
  return (
    <span className="gs-speed" title={`The score climbs at most ${sp.rise_30d} points in any 30 days${sp.days_to_red != null ? `, and turns red on day ${sp.days_to_red}` : ""}.`}>
      <GsSpeedSpark curve={d.curve} plateau={sp.plateau_day}/>
      <span className="gs-speed-txt">
        <b className={"gs-speed-" + sp.band}>{GS_SPEED_ARROWS[sp.band]} {GS_SPEED_WORD[sp.band]}</b>
        <span>{sp.plateau_day ? `peaks day ${sp.plateau_day}` : "rising at day 90"}</span>
      </span>
    </span>
  );
}
function GreySwanWatchlist({ data, ticker, risks, onAddRisk, onOpenGate1 }) {
  const alts = Array.isArray(data.alternatives) ? data.alternatives : [];
  const [sortId, setSortId] = React.useState("expected");
  const [selName, setSelName] = React.useState(data.name);
  const [open, setOpen] = React.useState(true);
  const sorter = GS_SORTS.find(x => x.id === sortId) || GS_SORTS[0];
  // Highest first; events with no value for the chosen measure go last; ties keep the evidence order.
  const items = React.useMemo(() => {
    const base = [data, ...alts];
    return base.map((it, i) => ({ it, i, k: sorter.key(it) }))
      .sort((a, b) => (a.k == null) - (b.k == null) || (b.k ?? 0) - (a.k ?? 0) || a.i - b.i).map(x => x.it);
  }, [data, alts, sorter]);
  const cur = items.find(x => x.name === selName) || items[0];
  const sales = d => d.peak_impact_m > 0 ? window.fmtMoneyM(d.peak_impact_m) : `~${Math.abs(d.revenue_impact_pct)}% of a year`;
  const pick = name => { if (name === cur.name) setOpen(o => !o); else { setSelName(name); setOpen(true); } };
  const ragWord = { R: "Red", A: "Amber", G: "Green" };
  return (
    <div>
      {items.length > 1 && (
        <div className="gs-watch">
          <div className="gs-watch-head">
            <span className="gs-watch-title">Other events that could cascade within 90 days</span>
            <span className="gs-watch-sub">Each event is scored on what it would cost, how likely the trigger is in the next 12 months, and how fast the loss arrives. Select any event to open or close its detail below.</span>
          </div>
          <div className="gs-sortbar" role="group" aria-label="Sort events by">
            <span>Sort by</span>
            {GS_SORTS.map(x => (
              <button key={x.id} type="button" className={"gs-sort" + (x.id === sortId ? " on" : "")} aria-pressed={x.id === sortId} onClick={() => setSortId(x.id)}>{x.label}</button>
            ))}
          </div>
          <div className="gs-watch-rows">
            <div className="gs-watch-row gs-watch-cols" aria-hidden="true">
              <span>Event</span><span>Chance in 12 months</span><span>Loss if it happens</span><span>Risk score at peak</span><span>Speed</span><span>On risk register?</span><span></span>
            </div>
            {items.map(it => {
              const st = gsRegisterStatus(it, risks);
              const isOpen = it.name === cur.name && open;
              const exp = gsExpectedLossM(it);
              return (
                <button key={it.name} type="button" aria-expanded={isOpen} className={"gs-watch-row" + (it.name === cur.name ? " on" : "")} onClick={() => pick(it.name)}>
                  <span className="gs-watch-name">{it.name === data.name && <span className="gs-watch-lead" title="The event this company's own evidence points to most strongly">Strongest evidence</span>}{it.name}</span>
                  <span className={"mono" + (sortId === "chance" ? " gs-key" : "")}>{gsPct(it.probability_pct)}
                    {exp != null ? <span className={"gs-sub" + (sortId === "expected" ? " gs-key" : "")}>≈ {window.fmtMoneyM(exp)} expected</span> : null}</span>
                  <span className={"mono" + (sortId === "loss" ? " gs-key" : "")} title={it.financial_impact ? it.financial_impact.headline_label : undefined}>{sales(it)}{it.financial_impact ? <span className="gs-sub">{it.financial_impact.channel_label}</span> : null}</span>
                  <span className="mono"><span className={"gs-score " + it.ending_rag}>{it.ending_score.toFixed(1)}</span><span className="gs-sub">{ragWord[it.ending_rag]}</span></span>
                  <span className={sortId === "speed" ? "gs-key" : ""}><GsSpeedCell d={it}/></span>
                  <GsRegisterChip st={st}/>
                  <span className="gs-watch-more">{isOpen ? "Hide details ▴" : "View details ▾"}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {(open || items.length === 1) && <GreySwanCard key={cur.name} data={cur} ticker={cur === data ? ticker : undefined} risks={risks} onAddRisk={onAddRisk} onOpenGate1={onOpenGate1}/>}
    </div>
  );
}

// ---------- GREY SWAN / AI GOVERNANCE — 90-day cascade timeline ----------
function GreySwanCard({ data, ticker, risks, onAddRisk, onOpenGate1 }) {
  const ragColor = { R: "var(--red)",       A: "var(--amber)",       G: "var(--green)" };
  const ragInk   = { R: "var(--red-ink)",   A: "var(--amber-ink)",   G: "var(--green-ink)" };
  const ragSoft  = { R: "var(--red-soft)",  A: "var(--amber-soft)",  G: "var(--green-soft)" };

  const ts = data.timeline;

  return (
    <div className="grey-swan">
      <GsRegisterBanner data={data} risks={risks} onAddRisk={onAddRisk} onOpenGate1={onOpenGate1}/>
      <div className="gs-head">
        <div className="gs-head-l">
          <div className="gs-tag">
            <span className="gs-dot" style={{background: ragColor[data.starting_rag]}}/>
            <span className="gs-arrow">→</span>
            <span className="gs-dot" style={{background: ragColor[data.ending_rag]}}/>
            <span className="mono" style={{fontSize: 10, color: "var(--ink-3)", marginLeft: 8, letterSpacing: ".05em"}}>{data.kind || "GREY SWAN"}</span>
          </div>
          <div className="gs-name">{data.name}</div>
        </div>
        <div className="gs-boxes">
          <GsLikelihood data={data} ticker={ticker}/>
          <div className="gs-arc">
            <div className="gs-arc-side">
              <div className="gs-cell-top"><span className="rag-chip" style={{background: ragSoft[data.starting_rag], color: ragInk[data.starting_rag]}}>
                {data.starting_rag === 'R' ? 'HIGH' : data.starting_rag === 'A' ? 'MEDIUM' : 'LOW'}
              </span></div>
              <div className="gs-arc-val mono">{data.starting_score.toFixed(1)}</div>
              <div className="gs-arc-lab">Today</div>
            </div>
            <Icon name="chev-r" size={20} className="muted"/>
            <div className="gs-arc-side">
              <div className="gs-cell-top"><span className="rag-chip" style={{background: ragSoft[data.ending_rag], color: ragInk[data.ending_rag]}}>
                {data.ending_rag === 'R' ? 'HIGH' : data.ending_rag === 'A' ? 'MEDIUM' : 'LOW'}
              </span></div>
              <div className="gs-arc-val mono" style={{color: ragInk[data.ending_rag]}}>{data.ending_score.toFixed(1)}</div>
              <div className="gs-arc-lab">{data.speed ? (data.speed.plateau_day ? `Peak by day ${data.speed.plateau_day} · projected` : "Day 90, still rising · projected") : "In 90 days · projected"}</div>
            </div>
          </div>
          {(data.peak_impact_m > 0 || data.revenue_impact_pct != null) && (
            <div className="gs-risk">
              <div className="gs-risk-cell">
                <div className="gs-cell-top">{data.financial_impact ? data.financial_impact.headline_label : "Sales at risk"} · day 90</div>
                <div className="gs-arc-val mono" style={{color: "var(--red-ink)"}}>
                  {data.peak_impact_m > 0
                    ? `~${data.peak_impact_m >= 1000 ? `$${(data.peak_impact_m / 1000).toFixed(1)}B` : `$${data.peak_impact_m}M`}`
                    : `~${Math.abs(data.revenue_impact_pct)}%`}
                </div>
                <div className="gs-arc-lab">
                  {data.financial_impact && data.financial_impact.channel !== "demand"
                    ? data.financial_impact.channel_label
                    : data.peak_impact_m > 0
                    ? `about ${Math.abs(data.revenue_impact_pct)}% of a year's sales`
                    : "of a year's sales · no $ figure on file"}
                </div>
              </div>
            </div>
          )}
          {data.speed && (
            <div className="gs-risk">
              <div className="gs-risk-cell">
                <div className="gs-cell-top">Speed</div>
                <div className="gs-arc-val mono"><span className={"gs-speed-" + data.speed.band}>{GS_SPEED_ARROWS[data.speed.band]} {GS_SPEED_WORD[data.speed.band]}</span></div>
                <div className="gs-arc-lab">
                  up to {data.speed.rise_30d} points in 30 days{data.speed.days_to_red != null ? `; red by day ${data.speed.days_to_red}` : ""}
                  {data.speed.plateau_day ? `; the loss stops growing on day ${data.speed.plateau_day}` : "; still growing on day 90"}
                </div>
              </div>
            </div>
          )}
          {data.financial_impact && <GsFinancialPanel fi={data.financial_impact}/>}
        </div>
        <div className="gs-head-l">
          <div className="gs-sub">
            <span style={{color: "var(--ink-2)"}}>{data.risk_id} · {data.risk_name}</span>
          </div>
          {data.as_of && (
            <div className="mono" style={{fontSize: 10.5, color: "var(--ink-3)", marginTop: 4}}>
              Built {new Date(data.as_of).toLocaleString()} from {data.built_from?.assessed_risks ?? "?"} assessed risks
              · refreshes only when a loop is re-run
            </div>
          )}
          {data.probability_basis && <div className="gs-prob-note">{data.probability_basis}</div>}
          <div className="gs-headline">{data.headline}</div>
          <div className="gs-desc">{data.description}</div>
          {data.selection && <GsWhy sel={data.selection} builtFrom={data.built_from}/>}
        </div>
      </div>

      {/* Two charts, drawn at their natural proportions (no stretching) */}
      <div className="gs-charts">
        <GsScoreChart ts={ts} curve={data.curve} speed={data.speed} ragColor={ragColor} ragInk={ragInk}/>
        <GsExposureChart ts={ts} ragColor={ragColor}/>
      </div>

      {/* Timeline detail row */}
      <div className="gs-timeline">
        {ts.map((t, i) => (
          <div key={i} className="gs-step" style={{borderTopColor: ragColor[t.rag]}}>
            <div className="gs-step-head">
              <div>
                <span className="gs-step-t mono">{t.t === "T+0" ? "Today" : String(t.t).replace(/^T\+/, "Day ")}</span>
                <span className="gs-step-lbl"> · {t.label}</span>
              </div>
              <span className="rag-chip" style={{background: ragSoft[t.rag], color: ragInk[t.rag]}}>{t.rag === "R" ? "HIGH" : t.rag === "A" ? "MED" : "LOW"}</span>
            </div>
            <div className="gs-step-metrics">
              <div className="scen-m">
                <div className="l">Risk score</div>
                <div className="v" style={{color: ragInk[t.rag]}}>{t.score.toFixed(1)}</div>
              </div>
              <div className="scen-m">
                <div className="l">{i === 0 ? "Starting point" : "If it starts, chance it gets this far"}</div>
                <div className="v">{i === 0 ? "Assumed" : (t.likelihood * 100).toFixed(0) + "%"}</div>
              </div>
              <div className="scen-m" style={{gridColumn: "span 2"}}>
                <div className="l">What happens</div>
                <div className="v">{t.impact}{t.impact_$m > 0 ? <span className="muted mono" style={{fontWeight: 400, marginLeft: 6, fontSize: 11}}>· {window.fmtMoneyM(t.impact_$m)}</span> : null}</div>
              </div>
            </div>
            <div className="gs-step-sig">
              {t.signals.map((s, j) => <div key={j} className="gs-sig-row"><span className="mono">·</span><span>{s}</span></div>)}
            </div>
            <div className="gs-step-action">
              <div className="gs-step-action-lbl">What the audit team should do</div>
              <div className="gs-step-action-v">{t.action}</div>
            </div>
          </div>
        ))}
      </div>

      {/* Side-by-side: early warnings + mitigations */}
      <div className="gs-foot">
        <div className="gs-foot-col">
          <div className="lbl"><Icon name="alert" size={11}/> Early warning signs — what to watch for in the first 30 days</div>
          <ul className="scen-list">
            {data.early_warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </div>
        <div className="gs-foot-col">
          <div className="lbl"><Icon name="check" size={11}/> Actions to prepare now — each starts when a warning sign appears, not on a date</div>
          <ul className="scen-list">
            {data.mitigations.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        </div>
        <div className="gs-foot-col">
          <div className="lbl"><Icon name="doc" size={11}/> What would start it, and how bad it gets by day 90</div>
          <div style={{display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, fontSize: 11.5, color: "var(--ink-2)", lineHeight: 1.5}}>
            <div>
              <div className="gs-foot-sublbl">What would set it off</div>
              <ul className="scen-list" style={{fontSize: 11}}>
                {data.catalysts.map((c, i) => <li key={i}>{c}</li>)}
              </ul>
            </div>
            <div>
              <div className="gs-foot-sublbl">How bad it could get</div>
              <ul className="scen-list" style={{fontSize: 11}}>
                {data.impacts_at_max.map((c, i) => <li key={i}>{c}</li>)}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ScenM({ l, v }) {
  return (
    <div className="scen-m">
      <div className="l">{l}</div>
      <div className="v">{v}</div>
    </div>
  );
}

window.ScenariosPanel = ScenariosPanel;
