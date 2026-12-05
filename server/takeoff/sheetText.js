// =============================================================================
//  takeoff/sheetText.js — the words printed on each drawing page, read from the file.
// -----------------------------------------------------------------------------
//  Mark 2026-12-03: "It is vitally important the accuracy of the AI take-off … One error may
//  cost thousands of dollars on a quote." The AI is shown each PDF page as a picture capped
//  at about 1.2 megapixels for every model: a 42x30 sheet arrives near 1,300 x 930 px, so
//  3/32" print is 3-4 px tall (Erie County: 21 of 46 crisp CAD sheets called "hard to read").
//  The API also passes the page's text, but as one run with no layout, so a schedule loses
//  its rows. A CAD PDF holds every word WITH its place: read here, put back into lines (top to
//  bottom, left to right, wide gaps kept as column breaks), and sent beside the page.
//
//  A page with little or no text in it (a scan, or letters plotted as strokes) gets nothing:
//  the picture is all there is. Vertical text (dimension strings along a wall, rotated
//  labels) is listed after the lines, so it is not lost and does not scramble the rows.
// =============================================================================

const SK = require("./public/sizekeys.js");
let pdfjs = null;
const MIN_ITEMS = 20;              // fewer words than this: not a CAD text layer
const MAX_PAGE_CHARS = 14000;      // a very dense sheet is cut here, and says so

async function lib() {
  if (!pdfjs) pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjs;
}

// Words of one page as [text, x, y, w, h] in fractions of the page (top-left origin), plus
// the vertical ones separately.
async function pageWords(page) {
  const v = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const flat = [], vert = [];
  tc.items.forEach(function (it) {
    const t = String(it.str || "").replace(/\s+/g, " ").trim();
    if (!t || !it.transform) return;
    const m = it.transform;
    const h = Math.hypot(m[2], m[3]) || it.height || 6;
    const p = v.convertToViewportPoint(m[4], m[5]);
    // Text running along the page as shown (after the page's own rotation) is "flat".
    const dir = v.convertToViewportPoint(m[4] + m[0], m[5] + m[1]);
    const dx = dir[0] - p[0], dy = dir[1] - p[1];
    if (Math.abs(dy) > Math.abs(dx) * 0.3) {
      // Sideways: kept by the MIDDLE of the word, so labels of different lengths in one row line up.
      const len = Math.abs(it.width || 0) * (Math.hypot(dx, dy) / Math.max(1e-6, Math.hypot(m[0], m[1])));
      vert.push([t, p[0] / v.width, (p[1] + (dy > 0 ? 1 : -1) * len / 2) / v.height]);
      return;
    }
    const w = Math.abs(it.width || 0) * (Math.hypot(dx, dy) / Math.max(1e-6, Math.hypot(m[0], m[1])));
    const x0 = dx >= 0 ? p[0] : p[0] - w;
    flat.push([t, x0 / v.width, (p[1] - h) / v.height, w / v.width, h / v.height]);
  });
  return { flat: flat, vert: vert };
}

// Lines top to bottom; words left to right; a gap wider than ~2 letters becomes "   " so
// table columns stay apart, and "   ||   " marks two separate areas of the sheet on one line.
function toLines(words) {
  const ws = words.slice().sort(function (a, b) { return (a[2] + a[4] / 2) - (b[2] + b[4] / 2); });
  const lines = [];
  ws.forEach(function (w) {
    const cy = w[2] + w[4] / 2;
    const L = lines.find(function (l) { return Math.abs(l.cy - cy) < Math.max(l.h, w[4]) * 0.55; });
    if (L) { L.ws.push(w); } else lines.push({ cy: cy, h: w[4], ws: [w] });
  });
  return lines.map(function (l) {
    const s = l.ws.sort(function (a, b) { return a[1] - b[1]; });
    let out = "", end = null;
    s.forEach(function (w) {
      // a wide gap is a column break; a very wide one (5% of the sheet) is another drawing area
      if (end != null) out += (w[1] - end > 0.05) ? "   ||   " : (w[1] - end > l.h * 1.6) ? "   " : " ";
      out += w[0]; end = w[1] + w[3];
    });
    return out;
  });
}

// The drawing number in the title block: the LARGEST sheet-number-shaped word in the bottom-right
// corner (Erie: "S-101" at 17-20 thousandths of the page high; callouts like "3/S-501" are 4-5).
const SHEET_NO = /^[A-Z]{1,3}[-.]?\d{1,4}(?:\.\d{1,2})?[A-Z]?$/;
function sheetNumber(pw) {
  let best = null;
  (pw && pw.flat || []).forEach(function (w) {
    if (!SHEET_NO.test(w[0]) || w[1] + w[3] / 2 < 0.7 || w[2] < 0.6) return;
    if (!best || w[4] > best[4]) best = w;
  });
  return best ? best[0] : "";
}

// One page's layout text, or "" when the page carries no usable text. pw: its words, if already read.
async function pageText(page, pw) {
  return (await pageRead(page, pw)).text;
}
// The text, before any cut: the size count reads all of it.
async function pageRead(page, pw) {
  pw = pw || await pageWords(page);
  if (pw.flat.length + pw.vert.length < MIN_ITEMS) return { text: "", full: "" };
  let txt = toLines(pw.flat).join("\n");
  // Sideways text in rows of its own (Erie S-003: the column schedule prints every column size sideways, one per
  // column). Words that start at the same height form a row, read left to right, so each sits in step with the
  // column labels above or below it.
  if (pw.vert.length) {
    // A schedule staggers its sideways labels, so a row is a CHAIN: labels side by side (within 3% of the sheet's
    // width) and roughly level (within 4% of its height) are one row.
    const V = pw.vert, parent = V.map(function (_, i) { return i; });
    const find = function (i) { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    if (V.length <= 4000) for (let i = 0; i < V.length; i++) for (let j = i + 1; j < V.length; j++)   // pairs: a huge sheet keeps one word per row
      if (Math.abs(V[i][1] - V[j][1]) < 0.03 && Math.abs(V[i][2] - V[j][2]) < 0.04) parent[find(i)] = find(j);
    const groups = {};
    V.forEach(function (w, i) { const k = find(i); (groups[k] = groups[k] || []).push(w); });
    const rows = Object.keys(groups).map(function (k) { const ws = groups[k];
      return { y: ws.reduce(function (s, w) { return s + w[2]; }, 0) / ws.length, x: Math.min.apply(null, ws.map(function (w) { return w[1]; })), ws: ws }; })
      .sort(function (a, b) { return a.y - b.y || a.x - b.x; });
    const vl = rows.map(function (r) {
      const s = r.ws.sort(function (a, b) { return a[1] - b[1]; });
      let out = "", px = null;
      s.forEach(function (w) { if (px != null) out += (w[1] - px > 0.05) ? "   ||   " : "   "; out += w[0]; px = w[1]; });
      return out;
    });
    txt += "\n[SIDEWAYS TEXT, in rows, each row left to right]\n" + vl.join("\n");
  }
  const full = txt;
  if (txt.length > MAX_PAGE_CHARS) txt = txt.slice(0, MAX_PAGE_CHARS) + "\n[… the rest of this page's text was cut; read it from the picture]";
  return { text: txt, full: full };
}

// PIECES PER SIZE, with the drawing's multipliers (sizekeys tagsIn / suffixMult). counts: the plain tag count from the
// page text. A LOWER BOUND, so a flag never asks for more than the drawing proves: the larger of the tags summed with
// the count in front of each ("(2) L2X2X1/4" = 2) and the largest single callout ("… X4 LOCATIONS" under a tag = 4;
// two such callouts may be the same four places drawn twice, so they are not added).
// Returns { pieces: {key: n}, info: {key: {tags, pieces, why}} } — info only where pieces > tags.
function tagPieces(pw, counts) {
  const acc = {};
  const flat = pw.flat || [], isTag = flat.map(function (w) { return SK.tagsIn(w[0]).length > 0; });
  const bump = function (k) { return acc[k] = acc[k] || { n: 0, pre: 0, suf: 0, why: {} }; };
  flat.forEach(function (w, wi) {
    const ts = SK.tagsIn(w[0]); if (!ts.length) return;
    ts.forEach(function (t, i) {
      const a = bump(t.key);
      a.n++; a.pre += t.pre;
      if (t.pre > 1) a.why["(" + t.pre + ") at a tag"] = (a.why["(" + t.pre + ") at a tag"] || 0) + 1;
      let m = SK.suffixMult(t.after), near = t.after;
      if (!m && i === ts.length - 1) {
        // words right of it on its line and on the two lines under it, that are not tags themselves
        const h = w[4] || 0.004;
        near = flat.filter(function (o, oi) { return oi !== wi && !isTag[oi] && o[1] >= w[1] - 0.02 && o[1] <= w[1] + w[3] + 0.12 && o[2] >= w[2] - h * 0.5 && o[2] <= w[2] + h * 3.2; })
          .sort(function (x, y) { return (x[2] - y[2]) || (x[1] - y[1]); }).map(function (o) { return o[0]; }).join(" ");
        m = SK.suffixMult(near);
      }
      if (m) {
        a.suf = Math.max(a.suf, m * t.pre);
        const ph = (String(near).toUpperCase().match(/X ?\d{1,3} ?[A-Z]+|(?:TYP\.? ?)?\d{1,3} ?(?:LOCATIONS?|LOCATONS?|PLACES|PLCS)/) || [String(m) + " places"])[0];
        a.why[ph] = (a.why[ph] || 0) + 1;
      }
    });
  });
  (pw.vert || []).forEach(function (w) {
    SK.tagsIn(w[0]).forEach(function (t) { const a = bump(t.key); a.n++; a.pre += t.pre; if (t.pre > 1) a.why["(" + t.pre + ") at a tag"] = (a.why["(" + t.pre + ") at a tag"] || 0) + 1; });
  });
  const pieces = {}, info = {};
  Object.keys(counts || {}).forEach(function (k) {
    const c = counts[k], a = acc[k];
    const p = a ? Math.max(c, a.pre + Math.max(0, c - a.n), a.suf) : c;
    pieces[k] = p;
    if (p > c) info[k] = { tags: c, pieces: p, why: Object.keys(a.why).map(function (x) { return a.why[x] > 1 ? x + " ×" + a.why[x] : x; }).join(", ") };
  });
  return { pieces: pieces, info: info };
}

// Every page of a PDF (base64): [{page (1-based), text, sheet, tags}] — text "" for a page with none;
// sheet: the title block's drawing number ("" if none found); tags: steel sizes printed on the page,
// counted (sizekeys.js), or null for a page with no text.
async function pdfPages(b64) {
  const pj = await lib();
  const doc = await pj.getDocument({ data: new Uint8Array(Buffer.from(String(b64), "base64")), verbosity: 0, isEvalSupported: false }).promise;
  try {
    const out = [];
    for (let n = 1; n <= doc.numPages; n++) {
      let text = "", sheet = "", tags = null, info = null, dims = null, full = "";
      try {
        const pg = await doc.getPage(n), pw = await pageWords(pg), rd = await pageRead(pg, pw);
        text = rd.text; sheet = sheetNumber(pw);
        if (rd.full) { const tp = tagPieces(pw, SK.countTags(rd.full)); tags = tp.pieces; info = tp.info; dims = SK.dimsIn(rd.full); full = rd.full; }
      } catch (e) { text = ""; }
      out.push({ page: n, text: text, sheet: sheet, tags: tags, tag_info: info, dims: dims, full: full });
    }
    return out;
  } finally { try { await doc.destroy(); } catch (e) {} }
}

// Pages with no text of their own (a scan, or letters plotted as strokes) read by OCR (markIndex.ocrPage), so
// the AI has their small print as words too. Marked ocr: true: the text is MACHINE-READ and can hold misreads,
// so it is labelled so for the AI, and it is never counted for the count check (tags stay null).
// budget: { pages, until } shared across a take-off's parts; each page read takes one page off it.
async function ocrBlank(b64, pages, budget) {
  const todo = (pages || []).filter(function (p) { return p && !p.text; });
  if (!todo.length || !budget || budget.pages <= 0 || Date.now() > budget.until) return pages;
  const { ocrPage } = require("./markIndex");
  const pj = await lib();
  const doc = await pj.getDocument({ data: new Uint8Array(Buffer.from(String(b64), "base64")), verbosity: 0, isEvalSupported: false }).promise;
  try {
    for (const p of todo) {
      if (budget.pages <= 0 || Date.now() > budget.until) break;
      budget.pages--;
      try {
        const words = await ocrPage(await doc.getPage(p.page));
        if (words.length < MIN_ITEMS) continue;
        let txt = toLines(words.map(function (w) { return w.slice(0, 5); })).join("\n");
        if (txt.length > MAX_PAGE_CHARS) txt = txt.slice(0, MAX_PAGE_CHARS) + "\n[… the rest of this page's text was cut; read it from the picture]";
        p.text = txt; p.ocr = true;
        if (!p.sheet) p.sheet = sheetNumber({ flat: words });
        budget.read = (budget.read || 0) + 1;
      } catch (e) { console.error("[sheetText] OCR of page " + p.page + " failed: " + String((e && e.message) || e).slice(0, 160)); }
    }
  } finally { try { await doc.destroy(); } catch (e) {} }
  return pages;
}

// The words inside a box on one page (fractions of the page), as lines. For the zoom check.
async function boxText(page, b) {
  const pw = await pageWords(page);
  const inB = pw.flat.filter(function (w) {
    const cx = w[1] + w[3] / 2, cy = w[2] + w[4] / 2;
    return cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1;
  });
  return inB.length ? toLines(inB).join("\n").slice(0, 6000) : "";
}

module.exports = { tagPieces, pdfPages, ocrBlank, pageText, pageWords, toLines, boxText, sheetNumber, lib, MIN_ITEMS };
