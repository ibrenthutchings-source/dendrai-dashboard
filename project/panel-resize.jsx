/* ============================================================
   Resizable panels
   - PANEL_LIMITS / panelDefaults: the allowed range and default of each panel
   - PaneResizer: a drag handle (mouse, touch, keyboard) for one panel edge
   Sizes are kept by app.jsx, saved to localStorage straight away and to the
   user's account (auth.users.preferences.panelSizes) so they follow the user.
   A size of null means "use the default" (the top panel's default is "fit the content").
   ============================================================ */

const PANEL_LIMITS = {
  navW:  { min: 180, max: 420 },   // left navigation width
  railW: { min: 280, max: 760 },   // right panel (register / heatmap / loop) width
  chatW: { min: 300, max: 760 },   // AI chat slide-out width
  topH:  { min: 36,  max: 420 },   // top panel (workflow strip + next actions) height
};

function panelDefaults(density) {
  const compact = density === "compact";
  return { navW: compact ? 208 : 232, railW: compact ? 372 : 408, chatW: 380, topH: null };
}

function clampPanel(key, v) {
  const l = PANEL_LIMITS[key];
  if (!l || !Number.isFinite(v)) return null;
  return Math.round(Math.min(l.max, Math.max(l.min, v)));
}

// Accepts whatever came from storage or the server and returns only valid sizes.
function cleanPanelSizes(raw) {
  const out = {};
  if (raw && typeof raw === "object") {
    Object.keys(PANEL_LIMITS).forEach(k => { const v = clampPanel(k, Number(raw[k])); if (v != null && raw[k] != null) out[k] = v; });
  }
  return out;
}

/**
 * Drag handle for one panel edge.
 *  - orientation "vertical": a thin vertical bar, dragged left/right (panel widths)
 *  - orientation "horizontal": a thin horizontal bar, dragged up/down (panel height)
 *  - sign: +1 if dragging towards the right/bottom makes the panel bigger, -1 if it makes it smaller
 *  - getStart(): the panel's current size in px when a drag begins
 *  - onChange(px) while dragging; onCommit(px) when released; onReset() on double-click
 */
function PaneResizer({ label, orientation = "vertical", sign = 1, limitKey, getStart, value, onChange, onCommit, onReset, style, className = "" }) {
  const drag = React.useRef(null);
  const vertical = orientation === "vertical";
  const lim = PANEL_LIMITS[limitKey];

  const onPointerDown = e => {
    if (e.button != null && e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { start: getStart(), from: vertical ? e.clientX : e.clientY, last: null };
    document.body.classList.add("pane-resizing", vertical ? "pane-resizing-x" : "pane-resizing-y");
  };
  const onPointerMove = e => {
    const d = drag.current; if (!d) return;
    const delta = ((vertical ? e.clientX : e.clientY) - d.from) * sign;
    d.last = clampPanel(limitKey, d.start + delta);
    if (d.last != null) onChange(d.last);
  };
  const end = e => {
    const d = drag.current; if (!d) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    document.body.classList.remove("pane-resizing", "pane-resizing-x", "pane-resizing-y");
    if (d.last != null) onCommit(d.last);
  };
  const onKeyDown = e => {
    const grow = vertical ? (sign > 0 ? "ArrowRight" : "ArrowLeft") : (sign > 0 ? "ArrowDown" : "ArrowUp");
    const shrink = vertical ? (sign > 0 ? "ArrowLeft" : "ArrowRight") : (sign > 0 ? "ArrowUp" : "ArrowDown");
    const step = e.shiftKey ? 48 : 16;
    let next = null;
    if (e.key === grow) next = getStart() + step;
    else if (e.key === shrink) next = getStart() - step;
    else if (e.key === "Home") next = lim.min;
    else if (e.key === "End") next = lim.max;
    else if (e.key === "Enter" || e.key === "Escape") { if (e.key === "Enter") onReset(); return; }
    else return;
    e.preventDefault();
    const v = clampPanel(limitKey, next);
    if (v != null) { onChange(v); onCommit(v); }
  };

  return (
    <div
      role="separator" aria-orientation={vertical ? "vertical" : "horizontal"} aria-label={label}
      aria-valuemin={lim.min} aria-valuemax={lim.max} aria-valuenow={value != null ? Math.round(value) : undefined}
      tabIndex={0}
      title={`${label}: drag to resize, double-click to reset`}
      className={`pane-resizer ${vertical ? "pane-resizer-v" : "pane-resizer-h"} ${className}`}
      style={style}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end}
      onDoubleClick={onReset} onKeyDown={onKeyDown}
    >
      <span className="pane-resizer-grip" aria-hidden="true"/>
    </div>
  );
}

Object.assign(window, { PaneResizer, PANEL_LIMITS, panelDefaults, clampPanel, cleanPanelSizes });
