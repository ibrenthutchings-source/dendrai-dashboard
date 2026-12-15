/* ============================================================
   Report visuals — the Risk Loop's gauges, heat map / risk plane, charts and
   risk register, re-presented for the Loop Report and the Audit Evidence Pack.

   These are the SAME components the loop screens render (MScoreGauge,
   ZScoreGauge, SeverityMatrix, Heatmap, ForecastChart, Sparkline, RAGChip,
   VelocityPill); this file only arranges them for a printed / exported page so
   the report reads the same as what the reviewer saw on screen.

   Exposed on window (like the other modules): ReportRiskGauges,
   ReportHeatMaps, ReportForecastCharts, ReportRegisterTable,
   riskFromEvidencePackRow.
   ============================================================ */

const _rvClamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Evidence-pack rows come from the database, which stores score/rag/velocity/evidence but not the
 *  impact × likelihood the plane needs. Score = impact × likelihood and likelihood = 1 + Σ evidence
 *  points (clamped 0.5–5), so both are recovered exactly for evidence-scored runs. Older rows with no
 *  evidence can't be placed honestly and are left off the heat map (impact/likelihood stay undefined). */
function riskFromEvidencePackRow(r) {
  const pts = (r.evidence || []).map(e => Number(e.points)).filter(Number.isFinite);
  const out = {
    ...r,
    id: r.risk_ref || r.id,
    rag: (r.rag || r.rag_status || "G").toString()[0].toUpperCase(),
    ce: r.control_env || r.ce || "ADEQUATE",
    velocity: r.velocity ?? 0,
  };
  if (r.score != null && pts.length) {
    const lik = _rvClamp(1 + pts.reduce((a, b) => a + b, 0), 0.5, 5);
    out.likelihood = +lik.toFixed(2);
    out.impact = +_rvClamp(r.score / lik, 1, 5).toFixed(2);
  }
  return out;
}

function _RvSub({ children }) {
  return <div style={{ fontWeight: 600, fontSize: 12, color: "var(--ink)", margin: "6px 0 7px" }}>{children}</div>;
}

function _RvBlock({ title, note, children }) {
  return (
    <div className="rep-section">
      <h3>{title}</h3>
      {note && <div style={{ fontSize: 11.5, color: "var(--ink-3)", lineHeight: 1.55, marginBottom: 10 }}>{note}</div>}
      {children}
    </div>
  );
}

/** Beneish M-Score and Altman Z''-Score gauges, exactly as the Fraud & Distress panel draws them. */
function ReportRiskGauges({ mscore, zscore, peers = [], ticker = "" }) {
  const MSG = window.MScoreGauge, ZSG = window.ZScoreGauge;
  const m = mscore?.m ?? mscore?.m_score, z = zscore?.z ?? zscore?.z_score;
  const haveM = MSG && Number.isFinite(m), haveZ = ZSG && Number.isFinite(z);
  if (!haveM && !haveZ) return null;
  const chip = (text, tone) => (
    <span className="mono" style={{ padding: "1px 7px", borderRadius: 4, fontSize: 10,
      background: `var(--${tone}-soft)`, color: `var(--${tone}-ink)` }}>{text}</span>
  );
  return (
    <_RvBlock title="Risk Gauges"
      note="Earnings-manipulation (Beneish M) and solvency (Altman Z″) — the same gauges shown on the Risk Loop's Fraud & Distress panel.">
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16 }}>
        {haveM && (
          <div style={{ breakInside: "avoid" }}>
            <_RvSub>Earnings Manipulation Risk — Beneish M-Score</_RvSub>
            <MSG m={m} peers={peers} ticker={ticker || undefined} />
            <div style={{ display: "flex", gap: 10, marginTop: 6, fontSize: 11 }}>
              <span className="mono" style={{ color: "var(--ink-4)" }}>{ticker || "M"} = {m.toFixed(2)}</span>
              {m > -1.78 ? chip("ELEVATED", "red") : m > -2.22 ? chip("GRAY ZONE", "amber") : chip("NORMAL", "green")}
            </div>
            {mscore?.key_driver && <div style={{ fontSize: 11, color: "var(--ink-3)", marginTop: 4 }}>Key driver: {mscore.key_driver}</div>}
          </div>
        )}
        {haveZ && (
          <div style={{ breakInside: "avoid" }}>
            <_RvSub>Solvency Risk — Altman Z″-Score</_RvSub>
            <ZSG z={z} peers={peers} ticker={ticker || undefined} />
            <div style={{ display: "flex", gap: 10, marginTop: 6, fontSize: 11 }}>
              <span className="mono" style={{ color: "var(--ink-4)" }}>{ticker || "Z″"} = {z.toFixed(2)}</span>
              {z <= 1.1 ? chip("DISTRESS", "red") : z <= 2.6 ? chip("GRAY ZONE", "amber") : chip("SAFE", "green")}
            </div>
            {zscore?.key_driver && <div style={{ fontSize: 11, color: "var(--ink-3)", marginTop: 4 }}>Key driver: {zscore.key_driver}</div>}
          </div>
        )}
      </div>
    </_RvBlock>
  );
}

/** Impact × Likelihood: the 5×5 Severity Matrix and the continuous Risk Plane, side by side. */
function ReportHeatMaps({ risks, note }) {
  const SM = window.SeverityMatrix, HM = window.Heatmap;
  const placed = (risks || []).filter(r => Number.isFinite(r.impact) && Number.isFinite(r.likelihood));
  if (!SM || !HM || !placed.length) return null;
  const skipped = (risks || []).length - placed.length;
  const noop = () => {};
  return (
    <_RvBlock title="Heat Map · Impact × Likelihood"
      note={note || "Cells and bubbles use the register's thresholds (≥15 High, 9–14 Medium, <9 Low). The Risk Plane's dashed circles show each risk's projected Q4 position."}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 16, alignItems: "start" }}>
        <div style={{ breakInside: "avoid" }}>
          <_RvSub>Severity Matrix</_RvSub>
          <div className="heat-wrap"><SM risks={placed} activeQ="Now" onSelect={noop} selectedId={null} /></div>
        </div>
        <div style={{ breakInside: "avoid" }}>
          <_RvSub>Risk Plane</_RvSub>
          <div className="heat-wrap"><HM risks={placed} activeQ="Now" onSelect={noop} selectedId={null} /></div>
        </div>
      </div>
      <div className="heat-legend" style={{ marginTop: 8 }}>
        <span className="lg"><span className="rag-dot R" /> High (≥15)</span>
        <span className="lg"><span className="rag-dot A" /> Medium (9–14)</span>
        <span className="lg"><span className="rag-dot G" /> Low (&lt;9)</span>
      </div>
      {skipped > 0 && (
        <div className="mono" style={{ fontSize: 10, color: "var(--ink-4)", marginTop: 6 }}>
          {skipped} risk{skipped > 1 ? "s" : ""} not plotted — no impact/likelihood recorded (run predates the evidence-scored model).
        </div>
      )}
    </_RvBlock>
  );
}

/** The Risk Loop's forecast charts for the headline KPIs (revenue, margin, EPS) when the run produced them. */
function ReportForecastCharts({ forecasts }) {
  const FC = window.ForecastChart;
  if (!FC || !forecasts) return null;
  const defs = [
    { k: "revenue", t: "Revenue", unit: "$M", color: "var(--acc)", dec: 2 },
    { k: "margin", t: "Gross margin", unit: "%", color: "var(--violet)" },
    { k: "eps", t: "EPS", unit: "$", color: "var(--acc)" },
  ].filter(d => forecasts[d.k]?.history?.length && forecasts[d.k]?.forecast?.length);
  if (!defs.length) return null;
  return (
    <_RvBlock title="Forecast Charts" note="Historical series with the model forecast and confidence band, as shown on the Risk Loop's Forecasts panel.">
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 16 }}>
        {defs.map(d => (
          <div key={d.k} style={{ breakInside: "avoid" }}>
            <_RvSub>{d.t}</_RvSub>
            <FC history={forecasts[d.k].history.slice(-8)} forecast={forecasts[d.k].forecast}
                unit={d.unit} color={d.color} decimals={d.dec} />
          </div>
        ))}
      </div>
    </_RvBlock>
  );
}

/** The Risk Loop's register presentation: RAG dot, name + category, score, velocity, trend line, control
 *  environment — plus the four-quarter projection when asked. */
function ReportRegisterTable({ risks, projections = true, title = "Risk Register" }) {
  if (!risks?.length) return null;
  const hist = risks.flatMap(r => r.hist || []);
  const hMin = hist.length ? Math.min(...hist) : 0, hMax = hist.length ? Math.max(...hist) : 1;
  return (
    <_RvBlock title={title + (projections ? " · 4-Quarter Projections" : "")}>
      <table className="rep-table">
        <thead>
          <tr>
            <th style={{ width: 10 }}></th><th>Risk</th><th>Now</th><th>Vel</th><th>Trend</th>
            {projections && <><th>Q1</th><th>Q2</th><th>Q3</th><th>Q4</th></>}
            <th>Control</th>
          </tr>
        </thead>
        <tbody>
          {risks.map(r => {
            const qs = projections ? projectQuarters(r) : [];
            return (
              <tr key={r.id}>
                <td><span className={`rag-dot ${r.rag}`} /></td>
                <td><b style={{ fontWeight: 500 }}>{r.name}</b><div className="muted" style={{ fontSize: 10 }}>{r.id} · {r.category}</div></td>
                <td className="mono" style={{ color: scoreColorInk(r.score) }}>{r.score != null ? fmt2(r.score) : "—"}</td>
                <td><VelocityPill v={r.velocity} /></td>
                <td title={r.histSource === "runs" ? `Score over the last ${r.histRuns} run(s) plus this one` : "No prior run for this risk"}>
                  {r.hist?.length > 1
                    ? <Sparkline data={r.hist} w={54} h={16} color={scoreColor(r.score)} min={hMin} max={hMax} />
                    : <span className="muted" style={{ fontSize: 10 }}>—</span>}
                </td>
                {qs.map((q, i) => <td key={i} className="mono" style={{ color: scoreColorInk(q) }}>{fmt2(q)}</td>)}
                <td className="mono muted" style={{ fontSize: 10 }}>{r.ce}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </_RvBlock>
  );
}

Object.assign(window, { ReportRiskGauges, ReportHeatMaps, ReportForecastCharts, ReportRegisterTable, riskFromEvidencePackRow });
