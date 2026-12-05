/* takeoff-store.js — the take-off's working copy and its save to the project, for pages other than
   the review page (today: drawings.html). It uses the SAME browser keys and the SAME project save as
   review.html (lsKey "mc_takeoff_<project>", saved-signature "mc_takeoff_saved_sig_<project>",
   POST /api/takeoff/save), so the two pages share one take-off:
     - every change is written to this browser's copy at once, then to the project 15 s later
       (or straight away when the tab is hidden / closed), skipped when nothing changed;
     - after each change the other page is told {type:"changed", from:<page>} on the channel
       "mc-drawings-<project>" and re-reads the browser copy.
   Edits always start from the newest browser copy, so a change made on the other page a moment
   ago is never overwritten.
   PACKAGE FIELDS: keep PKG_FIELDS in step with doZohoSave() in review.html. */
(function () {
  "use strict";
  const MC_HOST = "https://material-compass-nesting-app-production.up.railway.app";
  const API = /(^|\.)up\.railway\.app$|^localhost$/.test(location.hostname) ? "" : MC_HOST;
  const DELAY = 15000;
  const PKG_FIELDS = { rows: null, fittings: null, synopsis: null, notes: null, cost_usd: null, drawing_files: [], labor: null, quote_notes: [],
    superseded: [], addendum_notices: [], addenda: null, out_of_scope: [], check: null, checked_v1: false,
    fittings_written: [], welds: [], features: [], labor_extras: null, weld_rules: [], drawing_counts: {}, labels_at: null,
    labor_methods: null, cost_summary: null, material_confirm: null, plan: null, scales: null, work: null,
    addenda_status: null, addenda_found_at: null, addenda_applied: [], addenda_proposal: null, quote_grade: null, parts_ok: null, legibility_ok: null, legibility_items: null, ai_questions: null, area_notes: null, printed_sizes: null, printed_ok: null, recount: null, printed_info: null, printed_dims: null, printed_marks: null };
  const arr = (a) => (Array.isArray(a) ? a : []);

  function pkgOf(R) {
    const p = {};
    for (const k in PKG_FIELDS) {
      const d = PKG_FIELDS[k];
      p[k] = R[k] == null ? (Array.isArray(d) ? [] : d && typeof d === "object" ? {} : d) : R[k];
    }
    p.checked_v1 = !!R.checked_v1;
    return p;
  }
  function sig(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return s.length + ":" + h; }

  function create(projectId, opts) {
    opts = opts || {};
    const from = opts.from || "page";
    const lsKey = "mc_takeoff_" + projectId, sigKey = "mc_takeoff_saved_sig_" + projectId;
    let timer = null, status = "idle", listeners = [];
    let ch = null;
    try { if ("BroadcastChannel" in window && projectId) ch = new BroadcastChannel("mc-drawings-" + projectId); } catch (e) {}

    const setStatus = (s, detail) => { status = s; listeners.forEach((f) => { try { f(s, detail); } catch (e) {} }); };
    function read() {
      try { const s = localStorage.getItem(lsKey); if (s) { const R = JSON.parse(s); if (R && arr(R.rows).length) return R; } } catch (e) {}
      return null;
    }
    async function load() {
      const R = read();
      if (R) return R;
      const r = await fetch(API + "/api/takeoff/saved/" + encodeURIComponent(projectId));
      const d = await r.json();
      if (d && d.ok === false) throw new Error(d.error || "The saved take-off could not be read.");
      if (!(d && d.ok && d.found && d.package)) return null;
      const P = d.package; P.__project = String(projectId);
      try { localStorage.setItem(lsKey, JSON.stringify(P)); } catch (e) {}
      return P;
    }
    function keep(R) {
      R.__project = String(projectId);
      R.__w = { by: from, at: Date.now() };   // the review page re-reads the copy when it sees a newer write from here
      try { localStorage.setItem(lsKey, JSON.stringify(R)); }
      catch (e) { setStatus("full", "This browser couldn't keep a copy. Wait for “Saved” before closing."); }
    }
    async function saveNow() {
      if (timer) { clearTimeout(timer); timer = null; }
      const R = read(); if (!R) return;
      const body = JSON.stringify({ project_id: projectId, package: pkgOf(R) });
      const sg = sig(body);
      let last = null; try { last = localStorage.getItem(sigKey); } catch (e) {}
      if (last === sg) { setStatus("saved"); return; }
      setStatus("saving");
      try {
        const r = await fetch(API + "/api/takeoff/save", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: body.length < 60000 });
        const d = await r.json();
        if (d.ok) { try { localStorage.setItem(sigKey, sg); localStorage.setItem(sigKey + "_at", new Date().toISOString()); } catch (e) {} setStatus("saved"); }
        else setStatus("failed", d.error || "");
      } catch (e) { setStatus("failed", String(e.message || e)); }
    }
    // Apply fn to the newest copy, keep it, tell the other page, save to the project shortly.
    function change(fn) {
      const R = read(); if (!R) throw new Error("No take-off is open for this project.");
      const out = fn(R);
      if (out === false) return R;
      keep(R);
      if (ch) { try { ch.postMessage({ type: "changed", from }); } catch (e) {} }
      if (timer) clearTimeout(timer);
      timer = setTimeout(saveNow, DELAY);
      setStatus("pending");
      return R;
    }
    const flush = () => { if (timer) saveNow(); };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
    window.addEventListener("pagehide", flush);
    // Is the browser copy ahead of what the project holds? (the Save chip on the Assistant)
    function dirty() { const R = read(); if (!R) return false; let last = null; try { last = localStorage.getItem(sigKey); } catch (e) {}
      return last !== sig(JSON.stringify({ project_id: projectId, package: pkgOf(R) })); }
    return { load, read, change, saveNow, flush, dirty, channel: ch, onStatus: (f) => listeners.push(f), get status() { return status; },
      savedAt: () => { try { return localStorage.getItem(sigKey + "_at"); } catch (e) { return null; } } };
  }

  /* ---- the line fixes, the same as review.html makes them (its drawings-edit handler,
     wcFixLength, wcKeepLength, editQty). Each takes the take-off R and returns an error text or "". */
  const fp = (r) => [r.member_mark, r.source_sheet, r.size, r.quantity, r.length_ft].map((x) => String(x == null ? "" : x)).join("|");
  const sk = (s) => String(s == null ? "" : s).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const sameSheet = (a, b) => { a = sk(a); b = sk(b); return !!a && !!b && (a === b || a.endsWith(b) || b.endsWith(a)); };
  function noteMm(r) {
    const note = String((r && r.note) || ""), L = Number(r && r.length_ft) || 0; if (!(L > 0) || r.mm_ok) return null;
    if (/plate|sheet/i.test(String(r.form_type || ""))) return null;
    const mm = []; note.replace(/(\d{2,5}(?:\.\d+)?)\s*mm\b/gi, (_, n) => { if (Number(n) >= 150) mm.push(Number(n)); return _; });
    if (!mm.length) return null; const inL = L * 12;
    if (mm.some((n) => Math.abs(n / 25.4 - inL) <= Math.max(0.25, inL * 0.02))) return null;
    return { mm: mm[0], note_in: mm[0] / 25.4, row_in: inL };
  }
  const isDouble = (r) => r && !r.deleted && Number(r.quantity) > 0 && !r.dbl_ok && Math.round(Number(r.units) || 1) > 1 &&
    /\(\s*\d+\s*assy|\d+\s*assy\b|assemblies\)|x\s*\d+\s*assy/i.test(String(r.note || ""));
  const units = (r) => Math.max(1, Math.round(Number(r.units) || 1));
  // The note quotes a length in inches ("209.6 LG", "211\"") a hair off the row: a conversion slip
  // (2026-11-24: 209.6" stored as 17.417 ft, not 17.467). Within 1% only; the server makes the same
  // repair on new take-offs (metricfix.js rule 4) — this catches take-offs saved before it.
  function noteIn(r) {
    const note = String((r && r.note) || ""), L = Number(r && r.length_ft) || 0; if (!(L > 0) || r.in_ok || /\d\s*mm\b/i.test(note)) return null;
    const ins = []; note.replace(/(\d{1,4}(?:\.\d+)?)\s*(?:"|″|in\.?(?![a-z])|LG\b|LONG\b)/gi, (_, n) => { if (Number(n) >= 6) ins.push(Number(n)); return _; });
    if (!ins.length || ins.some((v) => Math.abs(L - v / 12) <= 0.011)) return null;
    let best = null; ins.forEach((v) => { const d = Math.abs(L - v / 12) / (v / 12); if (d < 0.01 && (!best || d < best.d)) best = { v, d }; });
    return best ? { note_in: best.v, row_in: L * 12 } : null;
  }
  // The drawing says one stainless grade (304SS) and the line carries another (316/316L).
  function gradeMismatch(r) {
    if (!r || r.grade_ok || !/stainless/i.test(String(r.material_type || ""))) return null;
    const n = (String(r.note || "").match(/\b(304|316|321|410|430|2205)\s*L?\s*(?:SS|S\/S|STAINLESS)\b/i) || [])[1];
    const sp = (String(r.specification || "").match(/\b(304|316|321|410|430|2205)\b/) || [])[1];
    return n && sp && n !== sp ? { drawing: n, line: String(r.specification || "") } : null;
  }
  // HOW WELL THE AI COULD READ A DRAWING (Mark 11-24: "if AI is having issues reading a drawing it should
  // say so"). The take-off reports it per sheet in synopsis.drawing_scope[].legibility; only fair/poor count.
  // HARD-TO-READ, ITEM BY ITEM (Mark 2026-12-02: "for the hard to read sections, can the user go to each area and
  // zoom in so AI can capture it and ask any questions, or the user can just confirm it?"). Each thing the AI
  // was not sure of on a drawing is answered on its own: "it's right", a note, or asked about with the box tool.
  // R.legibility_items = {<sheet key>: {<item text>: {ok, note, asked, at}}}. A drawing stops counting as hard to
  // read when every item is answered (ok or a note), or when the whole drawing is ticked (legibility_ok).
  const legKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  // WHICH DRAWINGS COUNT AS HARD TO READ (Mark 2026-12-03: "some of the pdf files which are from cad files say they
  // are hard to read"). Erie County: 21 of 46 crisp CAD sheets came back "fair" for "small text" or "dense plan" —
  // a 42x30 sheet is seen as a picture ~1,500 px wide, so its print LOOKS small to the AI, though every value is in the
  // file. A drawing is listed only when it is poor, or the AI names a value it could not read. "Fair" with nothing
  // named is not a check anyone can do. A sheet that was not in the package is not hard to read either.
  function legCounts(d) {
    if (!d || !d.legibility) return false;
    const q = String(d.legibility.quality || "").toLowerCase();
    if (!/^(fair|poor)$/.test(q) || LEG_ABSENT.test(String(d.legibility.problems || ""))) return false;
    return q === "poor" || arr(d.legibility.unreadable).some((t) => String(t || "").trim());
  }
  // Every drawing that counts, checked or not (the take-off page shows "N of M checked").
  function legSheets(R) { return arr(R && R.synopsis && R.synopsis.drawing_scope).filter(legCounts); }
  const LEG_ABSENT = /not (?:included|provided|attached|found|in (?:the|this) (?:attached |document )?package)|missing from|was not (?:read|supplied)/i;
  function legState(R, sheet) {
    const d = legSheets(R).find((x) => sameSheet(x.sheet, sheet));
    if (!d) return null;
    const k = legKey(d.sheet), st = ((R.legibility_items || {})[k]) || {};
    const items = arr(d.legibility.unreadable).map(String).map((t) => Object.assign({ t }, st[t] || {}));
    const whole = !!((R.legibility_ok || {})[k]);
    return { sheet: String(d.sheet || ""), quality: String(d.legibility.quality).toLowerCase(), problems: String(d.legibility.problems || ""),
      unreadable: items.map((x) => x.t), items, whole, done: whole || (items.length > 0 && items.every((x) => x.ok || x.note)) };
  }
  function legSet(R, sheet, text, patch) {
    if (!legState(R, sheet)) return "That drawing is no longer listed as hard to read.";
    R.legibility_items = R.legibility_items && typeof R.legibility_items === "object" ? R.legibility_items : {};
    const k = legKey(sheet), m = R.legibility_items[k] = R.legibility_items[k] || {};
    const n = Object.assign({}, m[text] || {}, patch, { at: new Date().toISOString() });
    if (n.note != null) { n.note = String(n.note).trim().slice(0, 500); if (!n.note) delete n.note; }
    if (!n.ok) delete n.ok;
    // n.ai = the AI zoom check (drawings view): {a, sure, match, where, box, pk}. It informs; only a person closes an item.
    if (!n.ok && !n.note && !n.asked && !n.ai) delete m[text]; else m[text] = n;
    return "";
  }
  // WHAT THE ESTIMATOR ASKS THE AI (Mark 2026-12-03: "can you see what the PM is asking AI questions about"). The chat
  // lived only in that person's browser. Each question is kept with the take-off: when, where it was asked (chat or
  // a box on a drawing), the sheet, the question, and a short answer. The newest 300.
  function logQuestion(R, q) {
    if (!R || !q || !String(q.q || "").trim()) return;
    R.ai_questions = arr(R.ai_questions);
    R.ai_questions.push({ at: new Date().toISOString(), where: String(q.where || "chat"), sheet: String(q.sheet || "").slice(0, 60),
      q: String(q.q).trim().slice(0, 600), a: String(q.a || "").trim().slice(0, 400) });
    if (R.ai_questions.length > 300) R.ai_questions = R.ai_questions.slice(-300);
  }
  // AREA NOTES (Mark 2026-12-03: "the user can zoom in on areas and AI will scan and note it"). Every area of a drawing
  // the estimator boxed and asked the AI about is kept: the sheet, the page and box, the question, what the AI read,
  // and the estimator's own note. Drawn on the drawing and given to the take-off chat, so a detail is explained once.
  function areaNoteAdd(R, n) {
    if (!R || !n || !n.box) return null;
    R.area_notes = arr(R.area_notes);
    const id = "an" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    R.area_notes.push({ id: id, sheet: String(n.sheet || "").slice(0, 60), pk: String(n.pk || ""), box: n.box,
      q: String(n.q || "").slice(0, 600), what: String(n.what || "").slice(0, 600), answer: String(n.answer || "").slice(0, 400),
      note: String(n.note || "").slice(0, 500), at: new Date().toISOString() });
    if (R.area_notes.length > 500) R.area_notes = R.area_notes.slice(-500);
    return id;
  }
  function areaNoteSet(R, id, patch) {
    const n = arr(R && R.area_notes).find((x) => x && x.id === id);
    if (!n) return "That note is gone. Reload the page.";
    if (patch && patch.remove) { R.area_notes = R.area_notes.filter((x) => x !== n); return ""; }
    if (patch && patch.note != null) n.note = String(patch.note).trim().slice(0, 500);
    n.at = new Date().toISOString();
    return "";
  }
  function hardSheets(R) {
    // A sheet the run did not have (left out, not our scope) is not "hard to read": the AI sometimes marks
    // it poor with "not included in the package" (Tonawanda S-02501, 2026-11-29), and it can't be opened.
    const ok = (R && R.legibility_ok && typeof R.legibility_ok === "object") ? R.legibility_ok : {};
    return legSheets(R).filter((d) => !ok[legKey(d.sheet)] && !(legState(R, d.sheet) || {}).done)
      .map((d) => ({ sheet: String(d.sheet || ""), quality: String(d.legibility.quality).toLowerCase(), problems: String(d.legibility.problems || ""),
        unreadable: arr(d.legibility.unreadable).map(String) }));
  }
  // ITEM NUMBERS BY COMPONENT (Mark 2026-11-29: "can you use a standard item number sequence? To allow
  // organization" -> by component). Component N, its lines N.01, N.02 ... Kept on the line (item_no), so a
  // number never moves: a removed line keeps its number (a gap), a new line takes the next one in its
  // component, a line moved to another component is renumbered there. Lines with no component are 0.xx.
  // Returns true when it numbered anything.
  function numberItems(R) {
    const rows = arr(R && R.rows); if (!rows.length) return false;
    const ck = (r) => String((r && r.component) || "").trim().toLowerCase();
    // Each component's number = the one most of its lines carry; two components never share one.
    const votes = {};
    rows.forEach((r) => { const m = r && String(r.item_no || "").match(/^(\d+)\.(\d+)$/); if (!m) return;
      const c = ck(r); (votes[c] = votes[c] || {})[m[1]] = ((votes[c] || {})[m[1]] || 0) + 1; });
    const compNo = {}, taken = {}, maxLine = {}, renamed = {}; let maxComp = 0, changed = false;
    Object.keys(votes).sort((x, y) => Math.max(...Object.values(votes[y])) - Math.max(...Object.values(votes[x]))).forEach((c) => {
      const best = Object.keys(votes[c]).sort((x, y) => votes[c][y] - votes[c][x]).find((n) => !taken[n] && (c ? +n > 0 : +n === 0));
      if (best != null) { compNo[c] = +best; taken[best] = 1; }
    });
    Object.keys(compNo).forEach((c) => { maxComp = Math.max(maxComp, compNo[c]); });
    // Components not numbered yet take the next numbers in A→Z order — the order of the Setup cards.
    Array.from(new Set(rows.map(ck))).filter((c) => c && compNo[c] == null)
      .sort((x, y) => x.localeCompare(y, undefined, { numeric: true })).forEach((c) => { compNo[c] = ++maxComp; });
    rows.forEach((r) => { const m = r && String(r.item_no || "").match(/^(\d+)\.(\d+)$/); if (m && compNo[ck(r)] === +m[1]) maxLine[ck(r)] = Math.max(maxLine[ck(r)] || 0, +m[2]); });
    rows.forEach((r) => {
      if (!r) return;
      const c = ck(r);
      const m = String(r.item_no || "").match(/^(\d+)\.(\d+)$/);
      if (m && compNo[c] === +m[1]) return;                      // numbered, and still in its component
      if (compNo[c] == null) compNo[c] = c ? ++maxComp : 0;
      maxLine[c] = (maxLine[c] || 0) + 1;
      const was = r.item_no;
      r.item_no = compNo[c] + "." + String(maxLine[c]).padStart(2, "0"); changed = true;
      if (was) renamed[was] = r.item_no;
    });
    // Parts follow their member to its new number.
    rows.forEach((r) => { if (r && r.parent && renamed[r.parent]) r.parent = renamed[r.parent]; });
    return changed;
  }
  // SENSE CHECKS ON ONE LINE (PM 2026-12-01, checking the AI against his own manual take-off: "a red flag for
  // something that does not make sense"). Worked out from the take-off itself, never from the AI's say-so:
  //   red   = the line doesn't add up: its count against the columns its note names, the base plates on a
  //           sheet against its columns, one line covering two details, plate size against the size in its note;
  //   amber = the AI says it estimated or assumed it.
  // A line the estimator has ticked (line_ok) shows none: he has checked it as it stands.
  const orderQty = (r) => (Number(r && r.quantity) || 0) * units(r);
  const pairDims = (s) => { const m = String(s || "").replace(/[×X]/g, "x").match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/); return m ? (+m[1]) + "x" + (+m[2]) : ""; };
  const DIM = "(?<![\\d/.])(?:(\\d+)\\s*'\\s*-?\\s*)?(\\d+(?:\\.\\d+)?)\\s*(?:\"|”|″|in\\b)";
  function senseFlags(R, r) {
    if (!r || r.deleted || r.line_ok || !(Number(r.quantity) > 0)) return [];
    const out = [], note = String(r.note || ""), sheetRows = arr(R && R.rows).filter((x) => x && !x.deleted && Number(x.quantity) > 0 && sameSheet(x.source_sheet, r.source_sheet));
    const isPlate = /plate|sheet/i.test(String(r.form_type || ""));
    const cols = sheetRows.filter((x) => x !== r && /column/i.test(String(x.note || "")) && /tube|beam|pipe|hss/i.test(String(x.form_type || "")));
    const isBase = isPlate && /base\s*plate/i.test(note);
    const isRod = !isPlate && /anchor|AB-?\d/i.test(String(r.member_mark || "") + " " + note);
    // 1. A base plate or anchor line whose note names the columns it serves ("for HSS6×6 & HSS9×7 columns",
    //    "4 per column"): its count against those columns on the same drawing.
    if ((isBase || isRod) && cols.length) {
      const named = [];
      note.replace(/HSS\s*(\d+(?:\.\d+)?)\s*[x×X]\s*(\d+(?:\.\d+)?)/gi, (_, a, b) => { const k = (+a) + "x" + (+b); if (named.indexOf(k) < 0) named.push(k); return _; });
      if (named.length && named.every((k) => cols.some((x) => pairDims(x.size) === k))) {
        const n = cols.filter((x) => named.indexOf(pairDims(x.size)) > -1).reduce((t, x) => t + orderQty(x), 0);
        const per = isBase ? 1 : Number((note.match(/(\d+)\s*(?:per|each|\/)\s*(?:column|col\b|base|plate)/i) || [])[1]) || 0;
        if (per > 0 && n > 0 && orderQty(r) !== n * per)
          out.push({ lvl: "red", t: "Count: its note ties it to the " + named.map((k) => "HSS" + k.replace("x", "×")).join(", ") + " columns, " + n + " on " + r.source_sheet +
            (per > 1 ? " × " + per + " each = " + n * per : "") + "; this line has " + orderQty(r) });
      }
    }
    // 2. Base plates on a drawing against its columns (one plate per column).
    if (isBase && cols.length) {
      const bp = sheetRows.filter((x) => /plate|sheet/i.test(String(x.form_type || "")) && /base\s*plate/i.test(String(x.note || ""))).reduce((t, x) => t + orderQty(x), 0);
      const cn = cols.reduce((t, x) => t + orderQty(x), 0);
      if (bp !== cn) out.push({ lvl: "red", t: "Base plates on " + r.source_sheet + " add up to " + bp + "; the columns add up to " + cn });
    }
    // 3. One line, two details ("Detail B … Detail C"): two sizes under one size.
    const det = []; note.replace(/\bdetail\s+([A-Z0-9]{1,3})\b/gi, (_, d) => { d = d.toUpperCase(); if (det.indexOf(d) < 0) det.push(d); return _; });
    if (det.length > 1) out.push({ lvl: "red", t: "One line covers Detail " + det.join(" and ") + ": if they are different sizes, they need a line each" });
    // 4. A plate whose note gives its size ("10\"×7\"", "1'-4\"×1'-4\"") and the line's length × width is neither.
    if (isPlate && Number(r.length_ft) > 0) {
      const L = Number(r.length_ft) * 12, W = (Number(r.width_ft) || 0) * 12, pairs = [];
      const re = new RegExp(DIM + "\\s*[x×X]\\s*" + DIM, "g"); let m;
      while ((m = re.exec(note))) pairs.push({ a: (+(m[1] || 0)) * 12 + (+m[2]), b: (+(m[3] || 0)) * 12 + (+m[4]), txt: m[0] });
      const near = (x, y) => Math.abs(x - y) <= 0.13;
      if (pairs.length && !pairs.some((p) => (near(p.a, L) && near(p.b, W)) || (near(p.a, W) && near(p.b, L))))
        out.push({ lvl: "red", t: "Size " + (Math.round(L * 16) / 16) + "\" × " + (Math.round(W * 16) / 16) + "\" but its note says " + pairs.map((p) => p.txt).join(", ") });
    }
    // 4b. Fewer pieces than its drawing prints the size (sizekeys.js; R.printed_sizes from the take-off,
    //     or counted by drawings.html for an older one). Erie S-101: W8X18 printed 23 times, 17 taken off.
    const pc = printedCount(R, r);
    if (pc && pc.printed > pc.counted) {
      // The recount (recount.js) looked at every tag: when the take-off now holds every member it found and none
      // were unsure, the rest are references, so this is a note, not a flag.
      const rc = arr(R.recount).find((x) => x && x.sheet === sk(r.source_sheet) && x.key === pc.key);
      if (rc && pc.counted >= rc.found && !rc.unsure)
        out.push({ lvl: "amber", t: pc.label + " is printed " + pc.printed + " times on " + r.source_sheet + "; the recount found " + rc.found +
          " members and " + rc.refs + " references (sections, details, notes). The take-off has " + pc.counted });
      else {
        const inf = R.printed_info && R.printed_info[sk(r.source_sheet)] && R.printed_info[sk(r.source_sheet)][pc.key];
        const said = inf ? "The drawing calls for at least " + pc.printed + " " + pc.label + " on " + r.source_sheet + " (" + inf.tags + " tag" + (inf.tags === 1 ? "" : "s") + "; " + inf.why + ")"
                         : pc.label + " is printed " + pc.printed + " times on " + r.source_sheet;
        out.push({ lvl: "red", t: said + "; the take-off has " + pc.counted +
          " there." + (rc ? " The recount found " + rc.found + " members, " + rc.refs + " references" + (rc.unsure ? ", " + rc.unsure + " it could not tell" : "") + "."
            : inf ? "" : " Each tag is usually one member: look for the " + (pc.printed - pc.counted) + " not counted (a tag can also name a section or detail)") });
      }
    }
    // 4c. A length that fits no dimension printed on its drawing (sizekeys.lengthFit): beams, girts, angles, channels.
    //     Not columns (their length is elevations plus the cut-off) and not short pieces (clips, connection material).
    const SKw = typeof window !== "undefined" && window.SizeKeys;
    if (SKw && R.printed_dims && SKw.rowKey(r) && Number(r.length_ft) >= 3 && !/column|\bcol\b|post/i.test(String(r.note || "") + " " + String(r.member_mark || ""))) {
      const ds = R.printed_dims[sk(r.source_sheet)], near = ds && SKw.lengthFit(r.length_ft, ds);
      if (near) out.push({ lvl: "amber", t: "Length " + SKw.ftIn(r.length_ft) + " fits no dimension printed on " + r.source_sheet + " (nearest: " + near.map(SKw.ftIn).join(", ") +
        "), nor two bays together. Check it against the drawing (a length from another sheet is fine)" });
    }
    // 4d. Part marks: a mark its drawing never prints, or prints more often than the take-off has it.
    const mk = String(r.member_mark || "").trim().toUpperCase(), PM = R.printed_marks && R.printed_marks[sk(r.source_sheet)];
    if (PM && PM[mk]) {
      const m = PM[mk];
      if (m.n === 0) out.push({ lvl: "amber", t: "Mark " + mk + " isn't printed on " + r.source_sheet + ": check this line's drawing and mark" });
      else if (m.n >= 3) {
        const have = arr(R.rows).filter((x) => x && !x.deleted && sk(x.source_sheet) === sk(r.source_sheet) && String(x.member_mark || "").trim().toUpperCase() === mk).reduce((t, x) => t + (Number(x.quantity) || 0), 0);
        if (m.pieces > have) out.push({ lvl: "amber", t: "Mark " + mk + " is printed " + m.n + " times on " + r.source_sheet + (m.pieces > m.n ? " (" + m.pieces + " with the counts written at it)" : "") +
          "; the take-off has " + have + ". Check whether each is a piece" });
      }
    }
    // 4e. One plate longer than any plate is sold (Erie: a continuous 5/8" truss bearing plate came out as 1 × 690 ft).
    if (isPlate && Number(r.length_ft) > 40)
      out.push({ lvl: "red", t: "One plate " + Math.round(Number(r.length_ft)) + " ft long: plate is cut and bought in pieces. If the drawing calls it continuous, " +
        "enter the run as pieces of a stock length, and check the total run against the drawing" });
    // 5. The AI's own doubt. A line the recount added says so in its own words.
    if (r.recount_added) { out.push({ lvl: "amber", t: "Added by the recount: pieces of this size the first read missed. Check them against the drawing (its note lists where)" }); return out; }
    const est = note.match(/\b(estimat\w*|approx\w*|assum\w*|TBD|verify|placeholder|scaled)\b|~\s*\d|\(\s*\?\s*\)|\d\s*"?\s*\?/i);
    if (est) out.push({ lvl: "amber", t: "The AI " + (/assum/i.test(est[0]) ? "assumed" : /verify|TBD|\?/i.test(est[0]) ? "wasn't sure of" : "estimated") + " this line (“" + est[0].trim() + "” in its note)" });
    else if (r.confidence != null && r.confidence !== "" && Number(r.confidence) < 0.6) out.push({ lvl: "amber", t: "The AI wasn't sure of this line (confidence " + Math.round(Number(r.confidence) * 100) + "%)" });
    return out;
  }
  // How many times a line's size is printed on its drawing, and how many the take-off has there:
  // { label, printed, counted } or null (not a tagged shape, or the drawing's text not read).
  function printedCount(R, r) {
    const SK = typeof window !== "undefined" && window.SizeKeys; if (!SK || !R || !R.printed_sizes) return null;
    const k = SK.rowKey(r), s = sk(r && r.source_sheet), P = k && s && R.printed_sizes[s];
    if (!P || !P[k]) return null;
    const counted = arr(R.rows).filter((x) => x && !x.deleted && sk(x.source_sheet) === s && SK.rowKey(x) === k).reduce((t, x) => t + (Number(x.quantity) || 0), 0);
    return { key: k, label: SK.label(k), printed: P[k], counted: counted };
  }
  // Sizes printed on a drawing that no line of the take-off has, anywhere: [{ key, label, n }].
  // A deleted line of that size on this drawing is a decision, so it is not listed; nor is one set aside (printed_ok).
  function printedMissing(R, sheet) {
    const SK = typeof window !== "undefined" && window.SizeKeys; if (!SK || !R || !R.printed_sizes) return [];
    const s = sk(sheet), P = R.printed_sizes[s]; if (!P) return [];
    const have = new Set(), ok = arr(R.printed_ok && R.printed_ok[s]);
    arr(R.rows).forEach((x) => { if (!x) return; if (!x.deleted || sk(x.source_sheet) === s) { const k = SK.rowKey(x); if (k) have.add(k); } });
    return Object.keys(P).filter((k) => P[k] > 0 && !have.has(k) && ok.indexOf(k) < 0).map((k) => ({ key: k, label: SK.label(k), n: P[k] }));
  }
  function sheetLegibility(R, sheet) { return hardSheets(R).find((h) => sameSheet(h.sheet, sheet)) || null; }
  // A line to double-check because of that: every line on a POOR sheet, or a line the AI named as unsure.
  function readDoubt(R, r) {
    if (!r || r.read_ok) return null;
    const h = sheetLegibility(R, r.source_sheet); if (!h) return null;
    const mk = String(r.member_mark || "").trim().toLowerCase();
    const named = mk ? h.unreadable.filter((u) => { const t = u.toLowerCase(); let hit = false;
      t.replace(/\b(?:item|mark|no\.?|#|line)\s*([a-z0-9-]+)/g, (_, n) => { if (n === mk) hit = true; return _; });
      return hit; }) : [];
    if (!named.length && h.quality !== "poor") return null;
    return { quality: h.quality, problems: h.problems, what: named };
  }
  // RENAME A COMPONENT EVERYWHERE IN THE TAKE-OFF (Mark 2026-11-30: "I changed the component name, but it
  // did not change throughout the project"). The project's component record is renamed by its id; the
  // take-off holds the NAME as text on lines, labor, finishes, Subcontractor choices, outside-cost
  // splits and the quote by component. Matched trimmed and case-insensitive. Returns how many changed.
  function renameComponent(R, from, to) {
    const k0 = String(from == null ? "" : from).trim().toLowerCase(), nn = String(to == null ? "" : to).trim();
    if (!R || !k0 || !nn || k0 === nn.toLowerCase() && String(from).trim() === nn) return 0;
    const k1 = nn.toLowerCase(), same = (v) => String(v == null ? "" : v).trim().toLowerCase() === k0;
    let n = 0;
    const field = (list, f) => arr(list).forEach((x) => { if (x && typeof x === "object" && same(x[f])) { x[f] = nn; n++; } });
    const rekey = (o, from1, to1) => { if (!o || typeof o !== "object") return;
      Object.keys(o).forEach((k) => { if (k === from1 || k.indexOf(from1 + "|") === 0) { const nk = to1 + k.slice(from1.length); if (!(nk in o)) { o[nk] = o[k]; delete o[k]; n++; } } }); };
    const rekeyName = (o) => { if (!o || typeof o !== "object") return;
      Object.keys(o).forEach((k) => { if (same(k) && k !== nn) { if (!(nn in o)) o[nn] = o[k]; delete o[k]; n++; } }); };
    field(R.rows, "component"); field(R.fittings, "component"); field(R.features, "component");
    if (R.labor) { field(R.labor.components, "name"); n += 0 * mergeLaborDupes(R); }
    rekey(R.labor_methods, k0, k1); rekey(R.work, k0, k1);
    const syn = R.synopsis || {};
    field(syn.component_finish, "component"); field(syn.components, "name"); field(syn.components, "component");
    const cs = R.cost_summary;
    if (cs && typeof cs === "object") {
      if (cs.lines) {
        rekey(cs.lines, "w:" + k0, "w:" + k1);
        Object.keys(cs.lines).forEach((k) => { const l = cs.lines[k]; if (!l || typeof l !== "object") return;
          if (Array.isArray(l.comps)) l.comps = l.comps.map((c) => { if (same(c)) { n++; return nn; } return c; });
          rekeyName(l.split_pct); });
      }
      const q = cs.quote_comp;
      if (q && typeof q === "object") {
        rekeyName(q.price); rekeyName(q.desc); rekeyName(q.note);
        if (Array.isArray(q.order)) q.order = q.order.map((c) => { if (same(c)) { n++; return nn; } return c; });
      }
    }
    return n;
  }
  // A COMPONENT'S UNIT COUNT CHANGED (Mark 2026-11-30: "will this update the material and alert a labor hours
  // revised estimate?"). Lines hold the quantity for ONE unit; the total is quantity × units. Changing the
  // units here makes the labor basis differ, so the Labor tab asks to Recalculate. Returns lines changed.
  // TWO LABOR COMPONENTS WITH ONE NAME (Mark 2026-11-30: a rename onto a name that already had hours left
  // "2ea. Stairways with Landings" twice on the Subcontractors tab). They become one: lines, parked lines and
  // "not estimated" notes together; Hold if either was held. Returns how many were merged away.
  function mergeLaborDupes(R) {
    const L = R && R.labor; if (!L || !Array.isArray(L.components)) return 0;
    const by = {}, out = []; let n = 0;
    L.components.forEach((c) => { if (!c) return; const k = String(c.name || "").trim().toLowerCase();
      const a = by[k]; if (!a) { by[k] = c; out.push(c); return; }
      // the one with more hours leads, so its name, tons and learning stay
      const hrs = (x) => arr(x.items).reduce((t, i) => t + (Number(i && i.hours) || 0), 0);
      const lead = hrs(c) > hrs(a) ? c : a, tail = lead === c ? a : c;
      lead.items = arr(lead.items).concat(arr(tail.items));
      if (tail.parked || lead.parked) lead.parked = arr(lead.parked).concat(arr(tail.parked));
      lead.missing = arr(lead.missing).concat(arr(tail.missing));
      if (Array.isArray(tail.op_order)) lead.op_order = arr(lead.op_order).concat(tail.op_order.filter((o) => arr(lead.op_order).indexOf(o) < 0));
      lead.held = !!(lead.held || tail.held); lead.units = Math.max(Number(lead.units) || 1, Number(tail.units) || 1);
      if (!(Number(lead.tons) > 0)) lead.tons = tail.tons;
      if (lead !== a) out[out.indexOf(a)] = lead; by[k] = lead; n++; });
    if (n) L.components = out;
    return n;
  }
  function setComponentUnits(R, name, u) {
    const k = String(name == null ? "" : name).trim().toLowerCase(), n0 = Math.max(1, Math.round(Number(u) || 1));
    if (!R || !k) return 0;
    let n = 0;
    const one = (x) => { if (!x || x.deleted || String(x.component || "").trim().toLowerCase() !== k) return;
      x.units = n0; const q = Number(x.quantity); if (Number.isFinite(q)) x.quantity_total = Math.round(q * n0 * 10000) / 10000; n++; };
    arr(R.rows).forEach(one); arr(R.fittings).forEach(one);
    return n;
  }
  function unitsOfComponent(R, name) {
    const k = String(name == null ? "" : name).trim().toLowerCase(); let u = 0, n = 0;
    arr(R && R.rows).forEach((x) => { if (x && !x.deleted && String(x.component || "").trim().toLowerCase() === k) { n++; u = Math.max(u, Math.round(Number(x.units) || 1)); } });
    return { lines: n, units: u || 1 };
  }
  // CHECK BY SYSTEM (Mark 2026-12-02: "confirm the larger fabrication items first … then go drawing to drawing").
  // Every line belongs to one system; the Plan lists them heaviest first. The AI may tag a line (r.system);
  // otherwise it is sorted here from its shape and note, and the estimator can move it (op "sys").
  const SYSTEMS = ["Columns & bases", "Beams & framing", "Bracing", "Stairs, rails & grating", "Bearings, clips & embeds", "Misc. & brackets"];
  // THE PROJECT'S OWN BREAKDOWN (Mark 2026-12-02: "custom per project … the user can edit the headings, build it,
  // 1 item or 100, whatever way they want to organize how they quote"). Until the estimator edits it, the
  // sections are SYSTEMS and each line is sorted by autoSystem. The first edit fixes it: R.plan.sections
  // becomes the list (in order) and every line gets its section in r.system, so renames and new sections
  // stay put. A line whose section is gone, or a new line the AI sorted into a section this project
  // doesn't have, shows under UNSORTED until it is moved.
  const UNSORTED = "Not sorted yet";
  function planSections(R) { const p = R && R.plan; return p && Array.isArray(p.sections) && p.sections.length ? p.sections.slice() : SYSTEMS.slice(); }
  function systemOf(r, R) {
    const secs = planSections(R);
    if (r && r.system === UNSORTED) return UNSORTED;
    if (r && r.system && secs.indexOf(r.system) > -1) return r.system;
    const a = autoSystem(r);
    return secs.indexOf(a) > -1 ? a : UNSORTED;
  }
  const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 60);
  // m: {op: "rename", from, to} | {op: "add", name} | {op: "remove", name} | {op: "order", names}.
  // `shown` = the sections in the order the page shows them, so the first edit keeps that order.
  function planEdit(R, m, shown) {
    R.plan = R.plan && typeof R.plan === "object" ? R.plan : {};
    const p = R.plan; p.done = p.done && typeof p.done === "object" ? p.done : {};
    if (!Array.isArray(p.sections) || !p.sections.length) {
      const names = arr(shown).filter((n) => n && n !== UNSORTED);
      arr(R.rows).forEach((r) => { if (r && !r.deleted && !r.system) { const s = systemOf(r, R); if (s !== UNSORTED) r.system = s; } });
      p.sections = names.length ? names : SYSTEMS.slice();
      delete p.order;
    }
    const has = (n) => p.sections.some((x) => x.toLowerCase() === n.toLowerCase());
    if (m.op === "add") {
      const n = cleanName(m.name); if (!n) return "Type a name for the section.";
      if (n === UNSORTED || has(n)) return "There is already a section called " + n + ".";
      p.sections.push(n);
    } else if (m.op === "rename") {
      const from = String(m.from || ""), to = cleanName(m.to), k = p.sections.indexOf(from);
      if (k < 0) return "That section is gone. It has been refreshed.";
      if (!to) return "Type a name for the section.";
      if (to !== from && (to === UNSORTED || (to.toLowerCase() !== from.toLowerCase() && has(to)))) return "There is already a section called " + to + ".";
      p.sections[k] = to;
      arr(R.rows).forEach((r) => { if (r && r.system === from) r.system = to; });
      if (p.done[from]) { p.done[to] = p.done[from]; delete p.done[from]; }
    } else if (m.op === "remove") {
      const n = String(m.name || ""), k = p.sections.indexOf(n);
      if (k < 0) return "That section is gone. It has been refreshed.";
      p.sections.splice(k, 1);
      arr(R.rows).forEach((r) => { if (r && r.system === n) r.system = UNSORTED; });
      delete p.done[n];
    } else if (m.op === "order") {
      const names = arr(m.names).filter((n) => p.sections.indexOf(n) > -1);
      if (names.length !== p.sections.length) return "The sections changed a moment ago. They have been refreshed.";
      p.sections = names;
    } else return "Unknown change.";
    return "";
  }
  function autoSystem(r) {
    if (!r) return SYSTEMS[5];
    const f = String(r.form_type || "").toLowerCase(), nt = String(r.note || "").toLowerCase();
    const t = [r.form_type, r.size, r.member_mark, r.note, r.component].join(" ").toLowerCase();
    // "between columns", "per column bay" place a part; they don't make it a column part.
    const near = /\b(between|at|to|from|per|each|by|beside|near|along|over)\s+(the\s+)?(each\s+)?columns?(\s+(bays?|lines?|grids?))?\b|\bcolumn\s+(bays?|lines?|grids?)\b/g;
    const tc = t.replace(near, " "), nc = nt.replace(near, " ");
    if (/stair|ladder|rail|guard|stringer|\btreads?\b|landing|grating|toe ?plate|kick ?plate/.test(t)) return SYSTEMS[3];
    if (/bracket/.test(t)) return SYSTEMS[5];
    if (/\bbrac(e|es|ed|ing)\b|x-brace|kicker/.test(t)) return SYSTEMS[2];
    if (/beam|channel|joist/.test(f)) return /\bcolumns?\b/.test(nc) && !/beam|girder|header|lintel/.test(nt) ? SYSTEMS[0] : SYSTEMS[1];
    if (/stiffener|\bon w\d|w-beam/.test(t)) return SYSTEMS[1];
    if (/\bcolumns?\b|base ?plate|cap ?plate|anchor ?(rod|bolt)|\bab-?\d|leveling plate/.test(tc)) return SYSTEMS[0];
    if (/bearing|embed|\bclips?\b|lintel|uplift|masonry|mounting plate|\bsill/.test(t)) return SYSTEMS[4];
    if (/beam|girder|joist|\bgirts?\b|purlin|header|framing|track|transfer/.test(t)) return SYSTEMS[1];
    return SYSTEMS[5];
  }

  function applyEdit(R, m) {
    const rows = arr(R.rows), i = Number(m.i), r = rows[i];
    if (m.op !== "add" && m.op !== "new" && (!r || fp(r) !== m.fp)) return "That line changed a moment ago. It has been refreshed; try again.";
    if (m.op === "qty") {
      const v = Number(m.value); if (!(v >= 0)) return "Not a quantity.";
      if (r.qty_was == null) r.qty_was = r.quantity;
      r.quantity = Math.max(0, v); r.qty_per_unit = r.quantity; r.quantity_total = r.quantity * units(r);
    } else if (m.op === "length") {
      const v = Number(m.value); if (!(v > 0)) return "Not a length.";
      if (r.length_was_ft == null) r.length_was_ft = r.length_ft;
      r.length_ft = Math.round(v * 10000) / 10000; r.length_fixed = m.how || "set in the Drawings view";
    } else if (m.op === "width") {
      // Plate / sheet / grating is weighed by its area, so a width is part of the line.
      const v = Number(m.value); if (!(v > 0)) return "Not a width.";
      if (r.width_was_ft == null) r.width_was_ft = Number(r.width_ft) || 0;
      r.width_ft = Math.round(v * 10000) / 10000; r.width_fixed = m.how || "set in the Drawings view";
    } else if (m.op === "useMm") {
      const x = noteMm(r); if (!x) return "That line is no longer flagged.";
      r.length_was_ft = r.length_ft; r.length_ft = Math.round(x.mm / 304.8 * 10000) / 10000; r.length_fixed = "note " + x.mm + " mm";
    } else if (m.op === "keepMm") r.mm_ok = true;
    else if (m.op === "useIn") {
      const x = noteIn(r); if (!x) return "That line is no longer flagged.";
      r.length_was_ft = r.length_ft; r.length_ft = Math.round(x.note_in / 12 * 10000) / 10000; r.length_fixed = "note " + x.note_in + " in";
    } else if (m.op === "keepIn") r.in_ok = true;
    else if (m.op === "gradeOk") r.grade_ok = true;
    else if (m.op === "readOk") r.read_ok = true;
    // Ticked as checked against the estimator's own take-off; any later change to the line clears the tick.
    else if (m.op === "lineOk") r.line_ok = new Date().toISOString();
    else if (m.op === "lineUnok") delete r.line_ok;
    // THE WHOLE LINE (Mark 2026-12-02: "allow the user to fully change this item if needed, also a note if he
    // needs to reference something"). Mark, form, material, size and the estimator's own note (est_note,
    // kept apart from the AI's note). The first value of each is kept (*_was) so the change can be seen.
    else if (m.op === "fields") {
      const f = m.f || {}, txt = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
      if (f.size != null && !txt(f.size, 80)) return "Type the size.";
      if (f.form_type != null && !txt(f.form_type, 80)) return "Choose the form.";
      let shape = false;
      [["member_mark", 40], ["form_type", 80], ["material_type", 80], ["specification", 80], ["size", 80]].forEach(([k, n]) => {
        if (f[k] == null) return; const v = txt(f[k], n); if (v === String(r[k] || "")) return;
        if (r[k + "_was"] == null) r[k + "_was"] = r[k] == null ? "" : r[k];
        r[k] = v; if (k !== "member_mark") shape = true;
      });
      if (f.est_note != null) { const v = String(f.est_note).trim().slice(0, 1000); if (v) r.est_note = v; else delete r.est_note; }
      // Holes per piece: how many and their size, for the fabricator to confirm (and drilling labor later).
      if (f.holes != null) { const h = Math.round(Number(f.holes)); if (h > 0) r.holes = Math.min(h, 9999); else delete r.holes; }
      if (f.hole_dia != null) { const v = String(f.hole_dia).trim().slice(0, 20); if (v) r.hole_dia = v; else delete r.hole_dia; }
      if (shape) { delete r.line_ok; r.fields_fixed = "set in the Drawings view"; }
    }
    // PARTS OF A MEMBER (Mark 2026-12-02: "for a beam, it may include gussets or connection plates, number of
    // holes … tie all parts to a member … without making it more confusing"). A part names its member by item
    // number (r.parent) and how many go on each (r.per_parent); its quantity is per × the member's, and follows
    // the member's count. One level only: a member can't be a part, a part can't have parts.
    else if (m.op === "parent") {
      const pid = String(m.value || "").trim();
      if (!pid) { delete r.parent; delete r.per_parent; }
      else {
        const p = rows.find((x) => x && !x.deleted && x !== r && String(x.item_no) === pid);
        if (!p) return "That member isn't in the take-off any more.";
        if (p.parent) return "That line is itself a part of " + p.parent + ". Choose the member.";
        if (rows.some((x) => x && !x.deleted && x.parent === r.item_no)) return "This line has its own parts, so it can't be a part.";
        const per = Number(m.per); if (!(per > 0)) return "How many on each member? 1 or more.";
        if (r.qty_was == null) r.qty_was = r.quantity;
        r.parent = pid; r.per_parent = Math.round(per * 1000) / 1000;
        r.quantity = r.per_parent * (Number(p.quantity) || 0); r.qty_per_unit = r.quantity; r.quantity_total = r.quantity * units(r);
      }
      delete r.line_ok;
    }
    else if (m.op === "per") {
      const p = r.parent && rows.find((x) => x && !x.deleted && String(x.item_no) === r.parent);
      if (!p) return "This line isn't a part of a member.";
      const per = Number(m.value); if (!(per > 0)) return "How many on each member? 1 or more.";
      if (r.qty_was == null) r.qty_was = r.quantity;
      r.per_parent = Math.round(per * 1000) / 1000;
      r.quantity = r.per_parent * (Number(p.quantity) || 0); r.qty_per_unit = r.quantity; r.quantity_total = r.quantity * units(r);
      delete r.line_ok;
    }
    else if (m.op === "sys") { if (planSections(R).indexOf(m.value) < 0) return "Choose a section."; r.system = m.value; }
    else if (m.op === "dblFix") {
      if (!isDouble(r)) return "That line is no longer flagged.";
      const u = units(r); r.qty_was = r.quantity; r.quantity = Math.max(1, Math.round(Number(r.quantity) / u));
      r.qty_per_unit = r.quantity; r.quantity_total = r.quantity * u; r.dbl_ok = true;
    } else if (m.op === "dblKeep") r.dbl_ok = true;
    // Remove / restore a line, and move it to another component (Mark 2026-11-29: "before I thought you
    // could edit a line? Qty, delete, restore, other options"). A removed line is kept, flagged, so it
    // can be brought back; it is out of the BOM and the weights while removed.
    else if (m.op === "del") { r.deleted = true; r.deleted_by = "drawings view"; }
    else if (m.op === "undel") { delete r.deleted; delete r.deleted_by; }
    else if (m.op === "comp") {
      const c = String(m.value || "").trim(); if (!c) return "Choose a component.";
      const o = rows.find((y) => y && y !== r && !y.deleted && String(y.component || "").trim().toLowerCase() === c.toLowerCase());
      r.component = c; r.units = (o && o.units) || Math.max(1, Math.round(Number(m.units) || 1));
      r.qty_per_unit = r.quantity; r.quantity_total = r.quantity * units(r);
    }
    else if (m.op === "add") {
      const t = rows[Number(m.from)]; if (!t || fp(t) !== m.fp) return "That line changed a moment ago. It has been refreshed; try again.";
      const q = Math.round(Number(m.value) || 0); if (!(q > 0)) return "Type the quantity first.";
      const same = rows.filter((x) => x && !x.deleted && sameSheet(x.source_sheet, m.sheet)), base = same[0] || {};
      const nr = { form_type: t.form_type, material_type: t.material_type, specification: t.specification, size: t.size, length_ft: t.length_ft,
        width_ft: t.width_ft, member_mark: t.member_mark, galvanized: t.galvanized, disposition: t.disposition || "fabricate",
        component: base.component || t.component, units: base.units || 1, sheet_qty: base.sheet_qty, source_sheet: String(m.sheet),
        quantity: q, confidence: null, added_from: "drawings view",
        note: "Added in the Drawings view: " + (t.member_mark || "part") + " is printed on " + m.sheet + " with no take-off line; size and length copied from " + (t.source_sheet || "another drawing") + "." };
      nr.qty_per_unit = nr.quantity; nr.quantity_total = nr.quantity * units(nr);
      const at = same.length ? rows.lastIndexOf(same[same.length - 1]) + 1 : rows.length;
      rows.splice(at, 0, nr);
    } else if (m.op === "new") {
      // A line the take-off missed, typed in by hand on its drawing (Mark 11-23: "how does someone
      // manually add a line item"). Component and units come from the drawing's other lines.
      const x = m.row || {}, q = Math.round(Number(x.quantity) || 0), L = Number(x.length_ft) || 0;
      if (!String(x.size || "").trim()) return "Type the size.";
      if (!(q > 0)) return "Type the quantity.";
      if (!(L > 0)) return "Type the length.";
      const same = rows.filter((y) => y && !y.deleted && sameSheet(y.source_sheet, m.sheet)), base = same[0] || {};
      const nr = { form_type: String(x.form_type || "").trim(), material_type: String(x.material_type || "").trim() || base.material_type,
        specification: base.specification, size: String(x.size).trim(), length_ft: Math.round(L * 10000) / 10000,
        width_ft: Number(x.width_ft) > 0 ? Math.round(Number(x.width_ft) * 10000) / 10000 : undefined,
        member_mark: String(x.member_mark || "").trim(), galvanized: base.galvanized,
        disposition: /^(fabricate|buyout|by-others)$/.test(String(x.disposition || "")) ? x.disposition : "fabricate",
        // A line from "ask AI about this area" names its own component; units follow that component.
        component: String(x.component || "").trim() || base.component,
        units: (function () { const c = String(x.component || "").trim().toLowerCase(); if (!c) return base.units || 1;
          const o = rows.find((y) => y && !y.deleted && String(y.component || "").trim().toLowerCase() === c); return (o && o.units) || 1; })(),
        sheet_qty: base.sheet_qty, source_sheet: String(m.sheet),
        quantity: q, confidence: null, added_from: String(x.added_from || "drawings view (by hand)"),
        // Where it was boxed on the drawing: {pk: "<file>:<page>", x, y, w, h} as page fractions.
        box: x.box && typeof x.box === "object" && x.box.pk ? { pk: String(x.box.pk), x: +x.box.x || 0, y: +x.box.y || 0, w: +x.box.w || 0, h: +x.box.h || 0 } : undefined,
        note: String(x.note || "").trim() || "Added by hand in the Drawings view: the take-off had no line for it." };
      nr.qty_per_unit = nr.quantity; nr.quantity_total = nr.quantity * units(nr);
      const at = same.length ? rows.lastIndexOf(same[same.length - 1]) + 1 : rows.length;
      rows.splice(at, 0, nr);
    } else return "Unknown change.";
    if (r && /^(qty|length|width|useMm|useIn|dblFix|comp|del)$/.test(m.op)) delete r.line_ok;   // changed: check it again
    // A member's count changed: its parts follow (per × count). A part's own count typed in: its per follows.
    if (r && (m.op === "qty" || m.op === "dblFix") && r.item_no) {
      if (r.parent) { const p = rows.find((x) => x && !x.deleted && String(x.item_no) === r.parent); if (p && Number(p.quantity) > 0) r.per_parent = Math.round(r.quantity / Number(p.quantity) * 1000) / 1000; }
      rows.forEach((c) => { if (!c || c.deleted || c === r || c.parent !== r.item_no || !(Number(c.per_parent) > 0)) return;
        const q = c.per_parent * (Number(r.quantity) || 0); if (q === Number(c.quantity)) return;
        if (c.qty_was == null) c.qty_was = c.quantity;
        c.quantity = q; c.qty_per_unit = q; c.quantity_total = q * units(c); delete c.line_ok; });
    }
    numberItems(R);   // a new line, or one moved to another component, gets its number now
    return "";
  }

  window.TakeoffStore = { create, applyEdit, renameComponent, mergeLaborDupes, setComponentUnits, unitsOfComponent, fp, noteMm, noteIn, gradeMismatch, hardSheets, sheetLegibility, legState, legSet, legSheets, legCounts, logQuestion, areaNoteAdd, areaNoteSet, numberItems, readDoubt, isDouble, senseFlags, printedCount, printedMissing, sameSheet, SYSTEMS, UNSORTED, systemOf, autoSystem, planSections, planEdit, PKG_FIELDS: Object.keys(PKG_FIELDS) };
})();
