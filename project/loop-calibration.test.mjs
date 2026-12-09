// Run: node loop-calibration.test.mjs
// Stage 6 (buildLoop) must be measured against prior runs, not constants.
import fs from "node:fs";
import assert from "node:assert/strict";
globalThis.window = globalThis;
(0, eval)(fs.readFileSync(new URL("./risk-engine.js", import.meta.url), "utf8"));
const R = window.RISK_ENGINE;

const mk = (id, score, rag, velocity = 0) => ({ id, name: `${id} — name`, score, rag, velocity });
const series = (...v) => v.map((score, i) => ({ score, run_at: `2026-0${i + 1}-01` }));

// first run: nothing to compare, nothing invented
const first = R.buildLoop([mk("A", 18, "R", 3), mk("B", 10, "A")], null);
assert.equal(first.risk_reduction_pct, null);
assert.equal(first.vs_prior.has_prior, false);
assert.match(first.calibration_basis, /first run/);
assert.equal(first.next_trigger_days, 7, "a Red velocity-3 risk shortens the cycle");

// second run: reduction is measured, signed, and responds to the data
const better = R.buildLoop([mk("A", 12, "A"), mk("B", 6, "G")], { risks: { A: series(18), B: series(10) } });
assert.equal(better.risk_reduction_pct, Math.round((28 - 18) / 28 * 100));
assert.equal(better.vs_prior.improved, 2);
assert.equal(better.next_trigger_days, 30);
assert.ok(better.lessons_learned.some(l => /fell 18 → 12/.test(l) && /R → A/.test(l)));

const worse = R.buildLoop([mk("A", 20, "R"), mk("B", 10, "A")], { risks: { A: series(12), B: series(10) } });
assert.ok(worse.risk_reduction_pct < 0, "a deteriorating register shows a negative reduction");
assert.equal(worse.next_trigger_days, 7, "a worsening band crossing shortens the cycle");
assert.equal(worse.vs_prior.worsened, 1);
assert.match(worse.next_cycle_focus, /A/);

// two loops with different data must not produce the same calibration
assert.notDeepEqual(better.lessons_learned, worse.lessons_learned);
assert.notEqual(better.risk_reduction_pct, worse.risk_reduction_pct);

// new + dropped risks are reported, not silently ignored
const mix = R.buildLoop([mk("A", 12, "A"), mk("C", 9, "A")], { risks: { A: series(12), B: series(8) } });
assert.equal(mix.vs_prior.new_risks, 1);
assert.equal(mix.vs_prior.no_longer_assessed, 1);
assert.equal(mix.risk_reduction_pct, 0, "zero is a real measurement, distinct from null");

// all green -> long cycle
assert.equal(R.buildLoop([mk("A", 3, "G")], null).next_trigger_days, 90);
console.log("loop-calibration: ok");
