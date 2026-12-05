// =============================================================================
//  takeoff/zoomcheck.js — the AI zoom check, run during the take-off.
// -----------------------------------------------------------------------------
//  Mark 2026-12-04: "It is vitally important the accuracy of the AI take-off. Even if it costs
//  more …". The take-off names values it could not read on a drawing (synopsis.drawing_scope[].
//  legibility.unreadable). The drawings page checks each one when that drawing is opened (find it
//  on a sharp picture of the whole sheet, then read a full-resolution close-up with the exact
//  printed text). Here the same two steps run on the server before the take-off is returned, so
//  every named value is checked, whether or not anyone opens that drawing, and the answers are
//  waiting when they do: legibility_items[sheet][value].ai, the shape drawings.html writes.
//
//  It informs; only a person closes an item. A value not reached (time or item cap) is left for
//  the page's own check. Costs go to the ledger as "zoom check", like the page's.
// =============================================================================

const SK = require("./public/sizekeys");
const sheetText = require("./sheetText");

const MAX_ITEMS = 40;           // per take-off
const CONCURRENCY = 4;
const BUDGET_MS = 6 * 60 * 1000;  // stop starting new checks after this
const PAGE_SIDE = 2400;          // the whole-sheet picture, as the page sends it
const CROP_SIDE = 2000;          // the close-up, as the page's regionImage
const MODEL = "opus";
const VERIFY = function (t) {
  return "VERIFY THIS VALUE FOR THE TAKE-OFF: " + t + ". Read it exactly from this close-up (and the printed text, when given). " +
    "Put the value, as printed, in answer; set answer_sure only if you read it directly; and say whether the take-off lines agree.";
};

// The same rule as takeoff-store.js legCounts: poor, or a value named; not a sheet missing from the package.
const LEG_ABSENT = /not (?:included|provided|attached|found|in (?:the|this) (?:attached |document )?package)|missing from|was not (?:read|supplied)/i;
function hardSheets(synopsis) {
  const ds = synopsis && Array.isArray(synopsis.drawing_scope) ? synopsis.drawing_scope : [];
  return ds.filter(function (d) {
    if (!d || !d.legibility) return false;
    const q = String(d.legibility.quality || "").toLowerCase();
    if (!/^(fair|poor)$/.test(q) || LEG_ABSENT.test(String(d.legibility.problems || ""))) return false;
    return Array.isArray(d.legibility.unreadable) && d.legibility.unreadable.some(function (t) { return String(t || "").trim(); });
  });
}

// Box around what was found: the page's padBox, so the close-up has the value's surroundings.
function padBox(b) {
  const w = b.x1 - b.x0, h = b.y1 - b.y0, px = Math.max(w * 0.3, (0.14 - w) / 2, 0), py = Math.max(h * 0.3, (0.14 - h) / 2, 0);
  return { x0: Math.max(0, b.x0 - px), y0: Math.max(0, b.y0 - py), x1: Math.min(1, b.x1 + px), y1: Math.min(1, b.y1 + py) };
}

async function renderJpeg(page, box) {
  const { createCanvas } = require("@napi-rs/canvas");
  const v1 = page.getViewport({ scale: 1 });
  let vp, w, h;
  if (!box) {
    const scale = PAGE_SIDE / Math.max(v1.width, v1.height);
    vp = page.getViewport({ scale: scale }); w = Math.round(vp.width); h = Math.round(vp.height);
  } else {
    const wPt = (box.x1 - box.x0) * v1.width, hPt = (box.y1 - box.y0) * v1.height;
    const scale = Math.max(1, Math.min(8, CROP_SIDE / Math.max(wPt, hPt)));
    vp = page.getViewport({ scale: scale, offsetX: -box.x0 * v1.width * scale, offsetY: -box.y0 * v1.height * scale });
    w = Math.max(1, Math.round(wPt * scale)); h = Math.max(1, Math.round(hPt * scale));
  }
  const canvas = createCanvas(w, h), ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
  await page.render({ canvasContext: ctx, viewport: vp, canvas: canvas }).promise;
  return (await canvas.encode("jpeg", 90)).toString("base64");
}

// Where each drawing is: { sheetKey: { part, page } } from the title blocks sheetText read.
function pagesBySheet(plan) {
  const out = {};
  ((plan && plan.batches) || []).forEach(function (b) {
    (b.parts || []).forEach(function (p) {
      (p.pageTexts || []).forEach(function (pg) {
        const k = pg && pg.sheet ? SK.sheetKey(pg.sheet) : "";
        if (k && !out[k]) out[k] = { part: p, page: pg.page, text: pg.text || "" };
      });
    });
  });
  return out;
}
function findPage(map, sheet) {
  const k = SK.sheetKey(sheet);
  if (!k) return null;
  if (map[k]) return map[k];
  const hit = Object.keys(map).find(function (m) { return m.endsWith(k) || k.endsWith(m); });
  return hit ? map[hit] : null;
}

// opts: { synopsis, plan, rows, engine, record(cost, detail), log }. Returns { items, cost_usd, checked, left }.
async function zoomCheck(opts) {
  const t0 = Date.now(), engine = opts.engine || require("./engine");
  const record = opts.record || function () {};
  const log = opts.log || function () {};
  const map = pagesBySheet(opts.plan), rows = Array.isArray(opts.rows) ? opts.rows : [];
  const comps = [];
  rows.forEach(function (r) { const c = String((r && r.component) || "").trim(); if (c && comps.indexOf(c) < 0) comps.push(c); });

  // The work: each named value on each hard drawing whose page is known.
  const jobs = [];
  let unplaced = 0;
  hardSheets(opts.synopsis).forEach(function (d) {
    const at = findPage(map, d.sheet);
    const items = d.legibility.unreadable.map(function (t) { return String(t || ""); }).filter(function (t) { return t.trim(); });
    if (!at) { unplaced += items.length; return; }
    items.forEach(function (t) { jobs.push({ sheet: String(d.sheet), title: String(d.title || ""), t: t, at: at }); });
  });
  const todo = jobs.slice(0, MAX_ITEMS);
  const items = {};
  let cost = 0, checked = 0;
  if (!todo.length) return { items: items, cost_usd: 0, checked: 0, left: jobs.length + unplaced };

  // One open PDF per part, one whole-sheet picture per drawing.
  const docs = new Map(), pics = new Map();
  const pj = await sheetText.lib();
  const docOf = function (part) {
    if (!docs.has(part)) docs.set(part, pj.getDocument({ data: new Uint8Array(Buffer.from(String(part.b64), "base64")), verbosity: 0, isEvalSupported: false }).promise);
    return docs.get(part);
  };
  const picOf = function (at) {
    const k = at.part, key = at.page;
    if (!pics.has(k)) pics.set(k, new Map());
    const m = pics.get(k);
    if (!m.has(key)) m.set(key, docOf(at.part).then(function (doc) { return doc.getPage(at.page); }).then(function (page) {
      return renderJpeg(page).then(function (img) { return { page: page, img: img }; }); }));
    return m.get(key);
  };

  async function one(j) {
    const pic = await picOf(j.at);
    const loc = await engine.locateItem({ image: pic.img, media_type: "image/jpeg", sheet: j.sheet, item: j.t, printed: j.at.text, modelKey: MODEL });
    cost += Number(loc.cost_usd) || 0; record(loc.cost_usd, "find " + j.sheet);
    let ai;
    if (!loc.found || !loc.box) {
      ai = { a: "Could not find it on this drawing" + (loc.where ? " (looked for: " + loc.where + ")" : "") + ". Box it yourself and ask.", sure: false, match: "", where: loc.where || "" };
    } else {
      const b = padBox(loc.box);
      const crop = await renderJpeg(pic.page, b);
      const bt = await sheetText.boxText(pic.page, b);
      const lines = rows.map(function (r, i) { return { i: i, r: r }; })
        .filter(function (x) { return x.r && !x.r.deleted && SK.sheetKey(x.r.source_sheet) === SK.sheetKey(j.sheet); })
        .map(function (x) { const r = x.r;
          return { i: x.i, text: [r.component, r.form_type, r.size, (Number(r.quantity) || 0) + " x " + (Number(r.length_ft) || 0) + " ft",
            r.member_mark ? "mark " + r.member_mark : "", r.disposition].filter(Boolean).join(" | ") }; });
      const d = await engine.askRegion({ image: crop, media_type: "image/jpeg", sheet: j.sheet, title: j.title,
        components: comps.map(function (c) { return { name: c }; }), lines: lines, note: VERIFY(j.t),
        printed: bt, printed_src: bt ? "file" : "", modelKey: MODEL });
      cost += Number(d.cost_usd) || 0; record(d.cost_usd, j.sheet);
      ai = { a: d.answer || d.what || "", sure: !!d.answer_sure, match: d.matches_takeoff || "", where: loc.where || "",
        box: { x0: +b.x0.toFixed(4), y0: +b.y0.toFixed(4), x1: +b.x1.toFixed(4), y1: +b.y1.toFixed(4) },
        q: (Array.isArray(d.questions) ? d.questions : []).slice(0, 3).join(" / ") };
    }
    ai.by = "take-off";
    const k = SK.sheetKey(j.sheet);
    (items[k] = items[k] || {})[j.t] = { ai: ai, at: new Date().toISOString() };
    checked++;
  }

  let next = 0;
  async function worker() {
    while (next < todo.length && Date.now() - t0 < BUDGET_MS) {
      const j = todo[next++];
      try { await one(j); } catch (e) { log("[zoom check] " + j.sheet + " \"" + j.t.slice(0, 60) + "\": " + String((e && e.message) || e).slice(0, 160)); }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
  } finally {
    for (const p of docs.values()) { try { (await p).destroy(); } catch (e) {} }
  }
  return { items: items, cost_usd: Math.round(cost * 10000) / 10000, checked: checked, left: jobs.length + unplaced - checked };
}

module.exports = { zoomCheck, hardSheets, pagesBySheet, padBox, renderJpeg, MAX_ITEMS };
