/* conf-score.js — the take-off's confidence, worked out live from the take-off itself.
   Mark 2026-12-01: "as we confirmed material and built the quote the confidence would adjust".
   The AI's own read (synopsis.confidence.overall) is only the starting point.

   score(R) -> { pct, material, steps, stepsDone, checkedShare, ai, why }
   - Material (80%): each line's confidence weighted by its weight. A line on a drawing marked
     Checked counts as 100%; a line with no score takes the AI's overall read.
   - Quote (20%): labor worked out, $/lb entered for every material, fittings priced (when there
     are fittings), and a price on every component with lines.
   Used by drawings.html (status bar) and review.html (classic view header). */
(function () {
  var arr = function (a) { return Array.isArray(a) ? a : []; };
  var key = function (n) { return String(n || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); };
  var num = function (v) { var n = Number(v); return isFinite(n) ? n : 0; };

  function score(R) {
    if (!R || typeof R !== "object") return null;
    var syn = R.synopsis || {}, aiC = (syn.confidence || R.confidence || {}).overall;
    var ai = aiC != null && isFinite(Number(aiC)) ? Math.max(0, Math.min(1, Number(aiC))) : 0.7;
    var rows = arr(R.rows).filter(function (r) { return r && !r.deleted && num(r.quantity) > 0; });
    if (!rows.length) return null;
    var conf = R.material_confirm && typeof R.material_confirm === "object" ? R.material_confirm : {};
    var weights = rows.map(function (r) {
      var w = num(r.total_weight) || num(r.unit_weight) * (num(r.quantity_total) || num(r.quantity));
      return w > 0 ? w : 0;
    });
    var known = weights.filter(function (w) { return w > 0; });
    var avgW = known.length ? known.reduce(function (a, b) { return a + b; }, 0) / known.length : 1;
    var sw = 0, sc = 0, swChecked = 0;
    rows.forEach(function (r, i) {
      var w = weights[i] || avgW;
      var checked = !!conf[key(r.source_sheet)];
      var c = checked ? 1 : (r.confidence != null && r.confidence !== "" && isFinite(Number(r.confidence)) ? Math.max(0, Math.min(1, Number(r.confidence))) : ai);
      sw += w; sc += c * w; if (checked) swChecked += w;
    });
    var material = sw ? sc / sw : ai;

    var cs = R.cost_summary || {}, steps = [];
    steps.push(["Labor worked out", !!(R.labor && arr(R.labor.components).length)]);
    var mats = {}; rows.forEach(function (r) { if (r.material_type) mats[r.material_type] = 1; });
    var rate = cs.mat_rate || {};
    var mList = Object.keys(mats);
    if (mList.length) steps.push(["$/lb entered for " + mList.join(", "), mList.every(function (m) { return num(rate[m]) > 0; })]);
    var fits = arr(R.fittings).filter(function (f) { return f && !f.deleted && num(f.quantity) > 0; }).length;
    var fl = (cs.lines && cs.lines.fittings) || {};
    if (fits) steps.push(["Fittings priced", fl.status === "include" && num(fl.total) > 0]);
    var comps = {}; rows.forEach(function (r) { if (r.component) comps[r.component] = 1; });
    var price = (cs.quote_comp && cs.quote_comp.price) || {};
    var cList = Object.keys(comps);
    if (cList.length) steps.push(["A price on every component", cList.every(function (c) { return price[c] != null && price[c] !== ""; })]);
    var done = steps.filter(function (s) { return s[1]; }).length;
    var quote = steps.length ? done / steps.length : 1;

    var pct = Math.round(100 * (0.8 * material + 0.2 * quote));
    var why = "Material " + Math.round(material * 100) + "% (drawings checked cover " + Math.round(sw ? 100 * swChecked / sw : 0) +
      "% of the weight; unchecked lines keep the AI's score)\nQuote " + done + " of " + steps.length + " steps: " +
      steps.map(function (s) { return (s[1] ? "✓ " : "✗ ") + s[0]; }).join(", ") +
      "\nThe AI's own read at the start: " + Math.round(ai * 100) + "%";
    return { pct: pct, material: material, steps: steps, stepsDone: done, checkedShare: sw ? swChecked / sw : 0, ai: ai, why: why };
  }
  var band = function (p) { return p >= 80 ? "hi" : p >= 50 ? "md" : "lo"; };
  window.MCConfidence = { score: score, band: band };
})();
