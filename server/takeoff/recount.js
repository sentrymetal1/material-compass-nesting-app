// =============================================================================
//  takeoff/recount.js — the recount: a size the take-off has fewer of than its drawing prints.
// -----------------------------------------------------------------------------
//  Mark 2026-12-05: accuracy first. Two take-offs of the same Erie set disagreed: one had W8X18 17
//  (printed 23), the next had W24X62 4 (printed 18). The count of printed tags is exact (sizekeys.js);
//  what it cannot tell is whether a tag marks a piece or only names a section or detail. So for each
//  size that comes up short, the AI is shown the sheet with every tag's place (from the drawing
//  file's own text) and classifies each one. Members it finds beyond the take-off's count are added
//  as ONE NEW LINE, copied from the size's line on that sheet and marked to verify, so nothing is
//  silently changed and the person sees exactly what the recount added. Every result is kept in
//  R.recount, which the drawings page uses to explain (or quiet) the count flag.
// =============================================================================

const SK = require("./public/sizekeys");
const sheetText = require("./sheetText");
const { pagesBySheet, renderJpeg } = require("./zoomcheck");

const MAX_SIZES = 12;
const CONCURRENCY = 4;
const BUDGET_MS = 4 * 60 * 1000;
const MODEL = "opus";

// Every printed tag of a size on a page: [{x, y, text, ctx}] (centres, fractions of the page).
async function tagsOn(page, key) {
  const pw = await sheetText.pageWords(page), out = [];
  const near = function (cx, cy) {
    return pw.flat.filter(function (w) { const x = w[1] + w[3] / 2, y = w[2] + w[4] / 2; return Math.abs(x - cx) < 0.05 && Math.abs(y - cy) < 0.015; })
      .sort(function (a, b) { return (a[2] - b[2]) || (a[1] - b[1]); }).map(function (w) { return w[0]; }).join(" ").slice(0, 160);
  };
  pw.flat.forEach(function (w) {
    const n = SK.countTags(w[0])[key] || 0;
    for (let i = 0; i < n; i++) { const cx = w[1] + w[3] / 2, cy = w[2] + w[4] / 2; out.push({ x: cx, y: cy, text: w[0], ctx: near(cx, cy) }); }
  });
  pw.vert.forEach(function (w) {
    const n = SK.countTags(w[0])[key] || 0;
    for (let i = 0; i < n; i++) out.push({ x: w[1], y: w[2], text: w[0], ctx: w[0] + " (written sideways)" });
  });
  return out;
}

// opts: { rows, printed (printed_sizes), plan, engine, record(cost, detail), log }.
// Adds lines to rows in place. Returns { results, added, cost_usd }.
async function recount(opts) {
  const t0 = Date.now(), engine = opts.engine || require("./engine");
  const record = opts.record || function () {}, log = opts.log || function () {};
  const rows = opts.rows, printed = opts.printed || {};
  const map = pagesBySheet(opts.plan);

  // The short sizes: sheet + key with printed > counted, where the take-off has a line of it there to copy.
  const groups = {};
  rows.forEach(function (r) {
    if (!r || r.deleted) return;
    const k = SK.rowKey(r), s = SK.sheetKey(r.source_sheet);
    if (!k || !s || !printed[s] || !printed[s][k]) return;
    const g = groups[s + " " + k] = groups[s + " " + k] || { s: s, k: k, sheet: String(r.source_sheet), rows: [], counted: 0 };
    g.rows.push(r); g.counted += Number(r.quantity) || 0;
  });
  const todo = Object.keys(groups).map(function (id) { return groups[id]; })
    // A size whose only line has no count yet is left to "Needs a count" on the drawings page.
    .filter(function (g) { return g.counted > 0 && printed[g.s][g.k] > g.counted && map[g.s]; })
    .sort(function (a, b) { return (printed[b.s][b.k] - b.counted) - (printed[a.s][a.k] - a.counted); })
    .slice(0, MAX_SIZES);
  const results = [], added = [];
  let cost = 0;
  if (!todo.length) return { results: results, added: added, cost_usd: 0 };

  const pj = await sheetText.lib();
  const docs = new Map(), pics = new Map();
  const docOf = function (part) {
    if (!docs.has(part)) docs.set(part, pj.getDocument({ data: new Uint8Array(Buffer.from(String(part.b64), "base64")), verbosity: 0, isEvalSupported: false }).promise);
    return docs.get(part);
  };
  const picOf = function (at) {
    if (!pics.has(at.part)) pics.set(at.part, new Map());
    const m = pics.get(at.part);
    if (!m.has(at.page)) m.set(at.page, docOf(at.part).then(function (d) { return d.getPage(at.page); })
      .then(function (page) { return renderJpeg(page).then(function (img) { return { page: page, img: img }; }); }));
    return m.get(at.page);
  };

  async function one(g) {
    const at = map[g.s], pic = await picOf(at);
    const tags = await tagsOn(pic.page, g.k);
    const label = SK.label(g.k), n = printed[g.s][g.k];
    if (!tags.length) return;
    const lines = g.rows.map(function (r) {
      return (Number(r.quantity) || 0) + " x " + (Number(r.length_ft) || 0) + " ft" + (r.member_mark ? " | mark " + r.member_mark : "") + (r.note ? " | " + String(r.note).slice(0, 120) : "");
    }).join("\n");
    const ans = await engine.recountSize({ image: pic.img, media_type: "image/jpeg", sheet: g.sheet, size: label, tags: tags,
      counted: g.counted, lines: lines, printed: at.text, modelKey: MODEL });
    cost += Number(ans.cost_usd) || 0; record(ans.cost_usd, label + " on " + g.sheet);
    let found = 0, unsure = 0, refs = 0;
    const where = [];
    ans.tags.forEach(function (t) {
      if (t.kind === "member") { found += t.pieces; if (t.where) where.push(t.where); }
      else if (t.kind === "unsure") unsure++;
      else refs++;
    });
    const res = { sheet: g.s, key: g.k, size: label, printed: n, counted: g.counted, found: found, unsure: unsure, refs: refs,
      added: 0, note: ans.note, where: where.slice(0, 30), at: new Date().toISOString() };
    if (found > g.counted) {
      const base = g.rows.slice().sort(function (a, b) { return (Number(b.quantity) || 0) - (Number(a.quantity) || 0); })[0];
      const add = found - g.counted, u = Number(base.units) > 0 ? Number(base.units) : 1;
      const nr = Object.assign({}, base, {
        quantity: add, qty_per_unit: add, quantity_total: add * u, confidence: 0.5, recount_added: true,
        note: "RECOUNT, verify: " + label + " is printed " + n + " times on " + g.sheet + "; the recount found " + found +
          " members (" + refs + " tags are references" + (unsure ? ", " + unsure + " unsure" : "") + ") and the take-off had " + g.counted +
          ", so this line adds " + add + ". Length copied from the line above; check each." + (where.length ? " Members at: " + where.slice(0, 12).join("; ") : ""),
      });
      delete nr.line_ok; delete nr.read_ok;
      rows.push(nr); added.push(nr); res.added = add;
    }
    results.push(res);
  }

  let next = 0;
  async function worker() {
    while (next < todo.length && Date.now() - t0 < BUDGET_MS) {
      const g = todo[next++];
      try { await one(g); } catch (e) { log("[recount] " + g.sheet + " " + SK.label(g.k) + ": " + String((e && e.message) || e).slice(0, 160)); }
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker)); }
  finally { for (const p of docs.values()) { try { (await p).destroy(); } catch (e) {} } }
  return { results: results, added: added, cost_usd: Math.round(cost * 10000) / 10000 };
}

module.exports = { recount, tagsOn, MAX_SIZES };
