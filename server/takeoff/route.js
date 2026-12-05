// =============================================================================
//  takeoff/route.js (CommonJS) — POST /api/takeoff handler (stateless).
// -----------------------------------------------------------------------------
//  PDFs in → { rows, synopsis, import_csv, verify_csv, counts, cost } out.
//  Holds the Anthropic key (server env), runs the proven engine, builds the
//  CSVs. Does NOT touch Zoho — the widget does the Zoho write under the tenant's
//  own session. Mount in server/index.js:
//
//    const { takeoffHandler } = require("./takeoff/route");
//    app.use("/api/takeoff", express.json({ limit: "60mb" }));  // BEFORE the global 10mb json
//    app.post("/api/takeoff", (req, res) => takeoffHandler(req, res, {}));
//
//  Request : { project_id, manufacturer_id, pdfs:["<b64>",...] | pdf_base64, model?, tier?, include_synopsis? }
//  Response: { ok, count, gap_count, low_confidence, rows, notes, synopsis,
//              cost_usd, import_csv, verify_csv, credits_left, free_left }
// =============================================================================

const { runTakeoff, reviseTakeoff, chatTakeoff, readSheetIndex, askDocuments, LOW_CONF , MODELS } = require("./engine");
const { buildImportCsv, buildVerifyList } = require("./csv-feed");
const { checkEntitlement, consumeTakeoff } = require("./entitlement");
const { snapRows, snapFittings } = require("./snap");
const { extractPartsList, applyPartsList } = require("./partsList");
const { extractText, inspect } = require("../pdfkind");
const docprep = require("./docprep");
const { fixMetric, dedupeSheets } = require("./metricfix");
const SK = require("./public/sizekeys");

// Steel sizes printed on each drawing, by sheet: { "S101": { "W|8|18": 23, … } } (sheetText.js reads
// the CAD text; sizekeys.js counts the tags). The drawings page compares each take-off line with it
// (takeoff-store senseFlags): Erie S-101 printed W8X18 23 times and the take-off had 17.
function printedSizes(plan) {
  const out = {};
  ((plan && plan.batches) || []).forEach(function (b) {
    (b.parts || []).forEach(function (p) {
      (p.pageTexts || []).forEach(function (pg) {
        if (!pg || !pg.sheet || !pg.tags) return;
        const o = out[SK.sheetKey(pg.sheet)] = out[SK.sheetKey(pg.sheet)] || {};
        // The same drawing twice (a reissue in the set): the larger count, not the sum.
        Object.keys(pg.tags).forEach(function (t) { o[t] = Math.max(o[t] || 0, pg.tags[t]); });
      });
    });
  });
  return out;
}
// The rest of what the drawing files' text proves, by sheet (exact text only, never OCR):
//  info:  how a size's pieces were counted where a multiplier raised them ("X4 LOCATONS ×2")
//  dims:  every feet-and-inches dimension printed (the length check, sizekeys.lengthFit)
function printedExtras(plan) {
  const info = {}, dims = {};
  ((plan && plan.batches) || []).forEach(function (b) {
    (b.parts || []).forEach(function (p) {
      (p.pageTexts || []).forEach(function (pg) {
        if (!pg || !pg.sheet || pg.ocr) return;
        const s = SK.sheetKey(pg.sheet);
        if (pg.tag_info && Object.keys(pg.tag_info).length) info[s] = Object.assign(info[s] || {}, pg.tag_info);
        if (Array.isArray(pg.dims) && pg.dims.length) dims[s] = (dims[s] || []).concat(pg.dims).filter(function (d, i, a) { return a.indexOf(d) === i; }).sort(function (x, y) { return x - y; });
      });
    });
  });
  return { info: info, dims: dims };
}
// PART MARKS (Mark 2026-12-05). For each take-off line with a part mark (AB-1, B12, BP-3), how often its drawing prints
// that mark, and the pieces with the counts written in front ("(2) B12", "4 - AB-1"): { sheet: { MARK: {n, pieces} } }.
// A sheet's entry exists only when its text was read, so 0 means "read, and not printed here".
const MARK_RE = /^[A-Z]{1,4}-?\d{1,4}[A-Z]?$/;
function printedMarks(rows, plan) {
  const text = {};
  ((plan && plan.batches) || []).forEach(function (b) {
    (b.parts || []).forEach(function (p) {
      (p.pageTexts || []).forEach(function (pg) { if (pg && pg.sheet && !pg.ocr && pg.full) text[SK.sheetKey(pg.sheet)] = (text[SK.sheetKey(pg.sheet)] || "") + "\n" + pg.full; });
    });
  });
  const out = {};
  (rows || []).forEach(function (r) {
    const mk = String((r && r.member_mark) || "").trim().toUpperCase(), s = SK.sheetKey(r && r.source_sheet);
    if (!MARK_RE.test(mk) || !text[s]) return;
    const o = out[s] = out[s] || {};
    if (o[mk]) return;
    const esc = mk.replace(/[-]/g, "\\-");
    const re = new RegExp("(?:\\((\\d{1,3})\\) ?|(\\d{1,3}) ?- ?)?(?:^|(?<=[^A-Z0-9-]))" + esc + "(?![A-Z0-9])", "g");
    let m, n = 0, pieces = 0;
    const t = text[s].replace(/\s+/g, " ");
    while ((m = re.exec(t))) { n++; pieces += Number(m[1] || m[2]) || 1; }
    o[mk] = { n: n, pieces: pieces };
  });
  return out;
}
// The lines short of what their drawing prints, for the server log: [{sheet, size, printed, counted}].
function printedShort(rows, printed) {
  const sum = {};
  (rows || []).forEach(function (r) {
    const k = SK.rowKey(r), s = SK.sheetKey(r.source_sheet);
    if (!k || !s || !printed[s] || !printed[s][k]) return;
    sum[s + " " + k] = (sum[s + " " + k] || 0) + (Number(r.quantity) || 0);
  });
  const out = [];
  Object.keys(sum).forEach(function (sk) {
    const p = sk.split(" "), n = printed[p[0]][p[1]];
    if (n > sum[sk]) out.push({ sheet: p[0], size: SK.label(p[1]), printed: n, counted: sum[sk] });
  });
  return out;
}
const ledger = require("../costLedger");
const costMetaOf = function (body) { body = body || {}; return { project_id: body.project_id || "", manufacturer_id: body.manufacturer_id || "" }; };

// ---- RUNNING A PACKAGE TOO BIG FOR ONE REQUEST ---------------------------------
// Each batch gets its own drawings plus every text document (they're small once read as text, and
// each batch needs the spec and the parts list to read its drawings properly). The parts list is
// the one thing that could be counted twice — every batch would raise its list-only items — so
// only the FIRST batch may raise rows that come from the list alone.
function batchNote(plan, b) {
  const n = plan.batches.length;
  const here = plan.batches[b].parts.map(docprep.partLabel);
  const elsewhere = [];
  plan.batches.forEach(function (x, k) { if (k !== b) x.parts.forEach(function (p) { elsewhere.push(docprep.partLabel(p)); }); });
  return "THIS PACKAGE IS TOO LARGE FOR ONE READ, so it is being taken off in " + n + " parts. This is part " + (b + 1) + " of " + n + ".\n" +
    "Drawings attached to THIS part: " + here.join(", ") + ".\n" +
    "Drawings taken off in the OTHER parts (not attached here — do not take off anything from them): " + elsewhere.join(", ") + ".\n" +
    "Take off ONLY the members shown on the drawings attached to this part. Text documents (specs, parts lists) are attached to every part for reference." +
    (b === 0
      ? " If a parts list has items that appear on NO drawing in the whole package (this part or the others listed above), raise them here as list_only."
      : " Do NOT raise rows that come only from a parts list (list_only) — part 1 handles those. Use the list here to check and correct the members you find on these drawings.") +
    " Your synopsis should cover THIS part only; the parts are combined afterwards." +
    " The drawings in the other parts ARE being taken off: never list them as gaps, missing, 'not attached' or 'in another part'," +
    " and never mention parts or 'Part N of N' in the project summary — the reader sees one combined take-off.";
}

// After the parts are combined: drop what only made sense inside one part. Amrize (2026-10-11): five
// gaps like "Drawings 10060–10066 not attached to this part" and a summary saying "This is Part 1 of 3"
// reached the quote clarifications as exclusions, though every one of those drawings WAS taken off.
const PART_TALK = /\b(other[\s-]+parts?|this part|in part \d|parts? \d+\s*(of|and|or|\/|&)\s*\d+|not attached to this part|taken off in (the )?other|remaining drawings are taken off)\b/i;
function scrubPartTalk(syn) {
  if (!syn || typeof syn !== "object") return syn;
  const dropped = [];
  ["gaps", "conflicts", "decisions", "compliance"].forEach(function (k) {
    if (!Array.isArray(syn[k])) return;
    syn[k] = syn[k].filter(function (it) {
      const t = typeof it === "string" ? it : JSON.stringify(it || {});
      if (PART_TALK.test(t)) { dropped.push(k + ": " + (it && (it.item || it.gap || it.question || it.title) || t).toString().slice(0, 80)); return false; }
      return true;
    });
  });
  if (syn.project && typeof syn.project.summary === "string") {
    syn.project.summary = syn.project.summary.split(/(?<=[.!?])\s+/).filter(function (s) { return !PART_TALK.test(s) && !/\bpart \d+ of \d+\b/i.test(s); }).join(" ");
  }
  if (dropped.length) console.log("[takeoff] dropped " + dropped.length + " part-batching note(s): " + dropped.join(" | "));
  return syn;
}

// BOM weight per drawing vs the drawing's printed total (synopsis.drawing_scope[].stated_weight).
// Uses the catalog weight (per ft, or per sq ft when the row has a width); rows it can't weigh are
// counted so a low BOM figure isn't mistaken for a match.
function drawingWeightCheck(rows, synopsis, weights) {
  const ds = (synopsis && Array.isArray(synopsis.drawing_scope)) ? synopsis.drawing_scope : [];
  if (!weights || !ds.length) return [];
  const nk = function (s) { return String(s == null ? "" : s).toLowerCase().replace(/\s+/g, ""); };
  const idx = {};
  Object.keys(weights).forEach(function (k) { const p = k.split("|"); idx[nk(p[0]) + "|" + nk(p[1]) + "|" + nk(p.slice(2).join("|"))] = weights[k]; idx[nk(p[0]) + "||" + nk(p.slice(2).join("|"))] = idx[nk(p[0]) + "||" + nk(p.slice(2).join("|"))] || weights[k]; });
  const sk = function (s) { return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); };
  const out = [];
  ds.forEach(function (d) {
    const sw = d && d.stated_weight; if (!sw || !(Number(sw.value) > 0)) return;
    const pkgUnit = synopsis && synopsis.weight_unit && synopsis.weight_unit.unit;
    const unit = /kg/i.test(String(sw.unit || pkgUnit || "")) ? "kg" : "lb";
    const statedLb = unit === "kg" ? Number(sw.value) * 2.20462 : Number(sw.value);
    let lb = 0, unweighed = 0;
    rows.forEach(function (r) {
      const a = sk(r.source_sheet), b = sk(d.sheet);
      if (!a || !b || !(a === b || a.endsWith(b) || b.endsWith(a)) || r.deleted) return;
      const w = idx[nk(r.form_type) + "|" + nk(r.material_type) + "|" + nk(r.size)] || idx[nk(r.form_type) + "||" + nk(r.size)];
      const L = Number(r.length_ft) || 0, q = (Number(r.quantity) || 0) * Math.max(1, Math.round(Number(r.units) || 1));
      if (!(w > 0) || !(L > 0)) { unweighed++; return; }
      lb += w * L * (Number(r.width_ft) > 0 ? Number(r.width_ft) : 1) * q;
    });
    out.push({ sheet: d.sheet, stated: sw.value + " " + unit, stated_lb: Math.round(statedLb), bom_lb: Math.round(lb),
               diff_pct: statedLb ? Math.round((lb - statedLb) / statedLb * 100) : 0, unweighed: unweighed });
  });
  return out;
}

function uniq(arr) {
  const seen = {};
  return arr.filter(function (v) {
    const k = typeof v === "string" ? "s:" + v.trim().toLowerCase() : "o:" + JSON.stringify(v);
    if (seen[k]) return false; seen[k] = 1; return true;
  });
}

// Lists are joined, counts and weights added, confidence averaged, text kept from the first part
// that had any. Exported for the tests.
function mergeSynopsis(list) {
  list = list.filter(function (s) { return s && typeof s === "object"; });
  if (!list.length) return null;
  const out = JSON.parse(JSON.stringify(list[0]));
  const seen = { confidence: 1 };
  list.slice(1).forEach(function (s) {
    Object.keys(s).forEach(function (k) {
      const a = out[k], b = s[k];
      if (Array.isArray(b)) { out[k] = uniq((Array.isArray(a) ? a : []).concat(b)); return; }
      if (b && typeof b === "object") {
        if (!a || typeof a !== "object" || Array.isArray(a)) { out[k] = JSON.parse(JSON.stringify(b)); return; }
        Object.keys(b).forEach(function (k2) {
          const x = a[k2], y = b[k2];
          if (Array.isArray(y)) a[k2] = uniq((Array.isArray(x) ? x : []).concat(y));
          else if (typeof y === "number" && typeof x === "number") {
            if (k === "confidence") { seen[k2] = (seen[k2] || 1) + 1; a[k2] = x + (y - x) / seen[k2]; }
            else a[k2] = x + y;
          }
          else if (typeof y === "boolean") a[k2] = !!x || y;
          else if (y != null && (x == null || x === "")) a[k2] = y;
        });
        return;
      }
      if (typeof b === "number" && typeof a === "number" && k === "confidence") {
        seen.__top = (seen.__top || 1) + 1; out[k] = a + (b - a) / seen.__top; return;
      }
      if (a == null || a === "") out[k] = b;
    });
  });
  return out;
}

async function runBatches(prepared, plan, engineOpts) {
  const texts = prepared.filter(function (it) { return it.kind === "text"; }).map(docprep.textBlock);
  const batches = (plan.batches.length ? plan.batches : [{ parts: [] }]).slice();
  const live = { batches: batches };   // the part list can grow when a part is split below
  const outs = [];
  let failed = null, wasted = 0;
  for (let b = 0; b < batches.length; b++) {
    const blocks = [].concat.apply([], batches[b].parts.map(docprep.partBlocks)).concat(texts);   // each drawing with its printed text
    const opts = Object.assign({}, engineOpts, { blocks: blocks, batchNote: batches.length > 1 ? batchNote(live, b) : "",
      cacheTtl: batches.length > 1 ? "1h" : undefined });   // parts are minutes apart: keep the catalog cached between them
    console.log("[takeoff] part " + (b + 1) + "/" + batches.length + ": " + batches[b].parts.length + " drawing file(s), " +
      (batches[b].pages || 0) + " pages, " + texts.length + " text document(s)");
    try {
      const o = await runTakeoff(opts);
      ledger.record("takeoff part", o.cost_usd, Object.assign({}, engineOpts.costMeta || {}, { detail: (b + 1) + "/" + batches.length +
        ", in " + ((o.usage && o.usage.input_tokens) || 0) + ", cache-write " + ((o.usage && o.usage.cache_creation_input_tokens) || 0) +
        ", cache-read " + ((o.usage && o.usage.cache_read_input_tokens) || 0) + ", out " + ((o.usage && o.usage.output_tokens) || 0) }));
      // An answer cut off at the length limit is unreadable past the cut — on 2026-10-06 that was the
      // whole package (0 rows). Halve the part and read both halves rather than hand back nothing.
      if (o.truncated && batches[b].parts.length > 1) {
        wasted += Number(o.cost_usd) || 0;
        const ps = batches[b].parts, mid = Math.ceil(ps.length / 2);
        const half = function (list) { return { parts: list, pages: list.reduce(function (s, p) { return s + (p.pages || 1); }, 0) }; };
        batches.splice(b, 1, half(ps.slice(0, mid)), half(ps.slice(mid)));
        console.log("[takeoff] part " + (b + 1) + " was cut off at the answer limit — splitting its " + ps.length + " files in two and reading again");
        b--;
        continue;
      }
      outs.push(o);
    } catch (e) {
      // A part that fails after earlier parts finished must not throw them away — they're paid
      // for. On 2026-10-03 part 2 hit an empty credit balance and the finished part 1 was lost,
      // so the estimator paid for it twice. Keep what came back and say what's missing.
      if (!outs.length) throw e;
      failed = { part: b + 1, error: e, missing: [] };
      for (let k = b; k < batches.length; k++) batches[k].parts.forEach(function (p) { failed.missing.push(docprep.partLabel(p)); });
      console.error("[takeoff] part " + (b + 1) + " failed — keeping the " + outs.length + " finished part(s):", e.message || e);
      break;
    }
  }
  if (outs.length === 1 && !failed && !wasted) return outs[0];
  const sum = function (f) { return outs.reduce(function (s, o) { return s + (Number(f(o)) || 0); }, 0); };
  return {
    rows: [].concat.apply([], outs.map(function (o) { return o.rows || []; })),
    fittings: [].concat.apply([], outs.map(function (o) { return o.fittings || []; })),
    welds: [].concat.apply([], outs.map(function (o) { return o.welds || []; })),
    features: [].concat.apply([], outs.map(function (o) { return o.features || []; })),
    notes: (failed
      ? "⚠ INCOMPLETE: part " + failed.part + " of " + batches.length + " failed (" + outward(failed.error) + "), so these drawings were NOT taken off: " +
        failed.missing.join(", ") + ". Add them from this page with ➕ Add drawings.\n\n" : "") +
      outs.map(function (o, i) { return o.notes ? "Part " + (i + 1) + " of " + batches.length + ": " + o.notes : ""; })
      .filter(Boolean).join("\n\n"),
    incomplete: failed ? { part: failed.part, of: batches.length, missing: failed.missing } : null,
    truncated: outs.some(function (o) { return o.truncated; }),
    synopsis: outs.length > 1 ? scrubPartTalk(mergeSynopsis(outs.map(function (o) { return o.synopsis; }))) : mergeSynopsis(outs.map(function (o) { return o.synopsis; })),
    // Includes any part that was cut off and re-read in halves: that read was paid for too.
    cost_usd: Number((sum(function (o) { return o.cost_usd; }) + wasted).toFixed(4)),
    usage: { input_tokens: sum(function (o) { return o.usage && o.usage.input_tokens; }),
             output_tokens: sum(function (o) { return o.usage && o.usage.output_tokens; }) },
    modelKey: outs[0].modelKey,
    modelId: outs[0].modelId,
    parts: outs.length,
  };
}

// Errors from the upstream model API are shown to the user verbatim, and they name the vendor and
// its model ids ("anthropic", "claude-sonnet-…"). The product is Material Compass AI, so rewrite
// them on the way out. The raw text still goes to the server log, where it's needed for debugging.
function outward(err) {
  return String((err && err.message) || err)
    .replace(/\bclaude[-\w.:\[\]]*/gi, "Material Compass AI")
    .replace(/\banthropic\b/gi, "Material Compass AI")
    .replace(/\bx-api-key\b/gi, "API key");
}

// res.json() goes through res.send(), which sets Content-Length and an ETag. After the
// keep-alive heartbeat has written its first space those headers are already out, and Express
// throws rather than sending - losing a run that had completed. Write the body directly in
// that case; the JSON is identical either way.
function sendJson(res, payload) {
  if (res.headersSent) return res.end(JSON.stringify(payload));
  return res.json(payload);
}

async function takeoffHandler(req, res, deps) {
  deps = deps || {};
  // Declared out here so the catch below can stop it - the try block owns the interval.
  let stopHeartbeatRef = null;
  const getManufacturer = deps.getManufacturer;
  const updateManufacturer = deps.updateManufacturer;
  const createLog = deps.createLog;
  const buyCreditsUrl = deps.buyCreditsUrl;
  try {
    const body = req.body || {};
    const project_id = body.project_id;
    const manufacturer_id = body.manufacturer_id;
    const modelKey = body.model || "sonnet";
    if (!project_id)      return res.status(400).json({ ok: false, error: "project_id required" });
    if (!manufacturer_id) return res.status(400).json({ ok: false, error: "manufacturer_id required" });

    const docs = (Array.isArray(body.pdfs) && body.pdfs.length) ? body.pdfs : (body.pdf_base64 ? [body.pdf_base64] : []);
    if (!docs.length) return res.status(400).json({ ok: false, error: "pdfs[] or pdf_base64 required" });


    // Premium (default) returns the synopsis; Basic = BOM only (cheaper).
    const includeSynopsis = body.include_synopsis != null ? !!body.include_synopsis : body.tier !== "basic";

    // 0. Credit gate (skipped entirely if entitlement deps aren't wired).
    const gated = typeof getManufacturer === "function";
    if (gated) {
      const ent = await checkEntitlement({ getManufacturer: getManufacturer }, manufacturer_id);
      if (!ent.allowed) {
        return res.status(402).json({
          ok: false, error: "out_of_credits", reason: ent.reason,
          credits: ent.credits, free: ent.free, buy_url: buyCreditsUrl || null,
          message: "You're out of AI take-offs. Buy more credits to continue.",
        });
      }
    }

    // The credit gate above still needs to answer 402 with a body, so the response is not
    // opened until it has passed. Past this point the run takes minutes, and Railway's edge drops a connection that has
    // sent nothing for about five of them. The browser then receives "upstream error", which
    // is not JSON and surfaces as a parse failure with the run already paid for.
    //
    // Whitespace is legal before a JSON document, so a space every 15s keeps the socket alive
    // and the body still parses. Headers go out now, so the error path below can no longer set
    // a status code - it writes ok:false instead, which is what the page branches on anyway.
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (res.flushHeaders) res.flushHeaders();
    const heartbeat = setInterval(function () { try { res.write(" "); } catch (e) {} }, 15000);
    const stopHeartbeat = function () { clearInterval(heartbeat); };
    stopHeartbeatRef = stopHeartbeat;
    res.on("close", stopHeartbeat);

    // 1. Proven engine — once for a package that fits one request, once per batch for one that
    // doesn't. Documents are read as text either way (docprep.js).
    const prepared = await docprep.prepareDocs(docs, Array.isArray(body.names) ? body.names : []);
    docprep.fitText(prepared);
    const plan = await docprep.planBatches(prepared, { maxPages: docprep.MAX_TAKEOFF_SHEETS, ocr: body.ocr !== false });
    {
      const pt = [].concat.apply([], plan.batches.map(function (b) { return [].concat.apply([], b.parts.map(function (p) { return p.pageTexts || []; })); }));
      const ocr = pt.filter(function (x) { return x.ocr; }).length, none = pt.filter(function (x) { return !x.text; }).length;
      if (pt.length) console.log("[takeoff] page text: " + (pt.length - ocr - none) + " from the file, " + ocr + " machine-read, " + none + " picture only");
    }
    const engineOpts = { modelKey: modelKey, includeSynopsis: includeSynopsis, shopLearning: deps.shopLearning, universalKnowledge: deps.universalKnowledge, projectContext: deps.projectContext, liveCatalog: deps.liveCatalog, fittingsCatalog: deps.fittingsCatalog };
    engineOpts.costMeta = { project_id: project_id, manufacturer_id: manufacturer_id };
    const out = await runBatches(prepared, plan, engineOpts);
    const rows = out.rows;
    // Pipe fittings come back in their own stream: bought complete, quoted separately, and kept OUT
    // of the BOM CSV on purpose — they belong to the project's fittings quote, not the BOM.
    const fittings = Array.isArray(out.fittings) ? out.fittings : [];

    // 1-0. A TEXT PARTS LIST IS READ, NOT INTERPRETED. Two runs over the same 149-page list
    // disagreed on the steel — one dropped all 21 pipe lines, the other read the main angles at
    // the wrong thickness. Where a document parses as an item/qty/unit list with raw stock on it,
    // its steel rows replace the model's for the forms it carries. Everything else (plates, other
    // components, drawings-only jobs) is left exactly as the model returned it.
    let partsList = null;
    try {
      const bomDocs = (Array.isArray(body.attached_documents) ? body.attached_documents : [])
        .filter(function (d) { return d && String(d.kind || "").toLowerCase() === "bom"; });
      const bomDoc = bomDocs.length === 1 ? bomDocs[0] : null;
      // The estimator marked the list reference-only: it is read for context and raises no rows.
      const refOnly = bomDocs.length > 0 && bomDocs.every(function (d) { return d.reference_only; });
      for (let i = 0; i < prepared.length && !partsList && !refOnly; i++) {
        const it = prepared[i];
        if (it.kind === "image") continue;
        const t = it.kind === "text" ? { text: it.fullText || it.text }
          : await extractText(it.b64).catch(function () { return null; });
        const list = t && t.text ? extractPartsList(t.text, deps.catalogGroups) : null;
        if (!list) continue;
        const scope = Array.isArray(body.scope_tree) ? body.scope_tree : [];
        const comp = String((bomDoc && bomDoc.component) || (scope.length === 1 && scope[0] && scope[0].component) || "").trim();
        const applied = applyPartsList(rows, list, { document: String((bomDoc && bomDoc.number) || "Parts list").trim(), component: comp });
        rows.splice(0, rows.length, ...applied.rows);
        partsList = applied.report;
        console.log("[takeoff] parts list " + partsList.document + ": " + partsList.rows_from_list + " steel rows (" +
          partsList.list_feet + " ft) replaced " + partsList.replaced.length + " model rows (" + partsList.ai_feet_replaced + " ft)");
      }
    } catch (e) { console.error("[takeoff] parts list read failed — model rows kept:", e.message || e); }
    if (partsList && out.synopsis && typeof out.synopsis === "object") out.synopsis.parts_list = partsList;

    // 1a. Fill in from the confirmed scope what the model left blank. The intake established which
    // component each drawing belongs to, so a row that cites a sheet never needs to go without a
    // component — and a blank component is a row that can't be grouped, checked, or linked on
    // import. Deterministic: it only ever copies the mapping the estimator already approved.
    // A sheet filed under SEVERAL components (a plan, general notes, a shared detail sheet) can't say
    // which one a member belongs to, so it fills nothing: the row stays blank and is flagged rather than
    // landing on whichever component happened to be listed last.
    const fill = { component: 0, sheet_unknown: [], shared_sheet: [] };
    const drawToComp = {};
    (Array.isArray(body.scope_tree) ? body.scope_tree : []).forEach(function (n) {
      const comp = String((n && n.component) || "").trim();
      (Array.isArray(n && n.drawings) ? n.drawings : []).forEach(function (d) {
        const k = String(d == null ? "" : d).toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (!k || !comp) return;
        if (drawToComp[k] && drawToComp[k] !== comp) drawToComp[k] = null;   // shared: ambiguous
        else if (drawToComp[k] !== null) drawToComp[k] = comp;
      });
    });
    rows.forEach(function (r) {
      if (String(r.component || "").trim()) return;
      const k = String(r.source_sheet || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (k && drawToComp[k]) { r.component = drawToComp[k]; fill.component++; }
      else if (k && drawToComp[k] === null) { if (fill.shared_sheet.indexOf(r.source_sheet) < 0) fill.shared_sheet.push(r.source_sheet); }
      else if (k && fill.sheet_unknown.indexOf(r.source_sheet) < 0) fill.sheet_unknown.push(r.source_sheet);
    });
    if (fill.component) console.log("[takeoff] filled component on " + fill.component + " rows from the confirmed scope");

    // 1a-00. ANCHORS / FASTENERS SET AT A SPACING: count = (run / spacing + 1) per piece, done here, not by the model.
    try {
      (Array.isArray(out.features) ? out.features : []).forEach(function (f) {
        if (!f || !/^(anchor|fastener|bolt)$/.test(String(f.feature || ""))) return;
        const sp = Number(f.spacing_in), run = Number(f.run_ft), per = Math.max(1, Math.round(Number(f.per_piece) || 1));
        if (sp > 0 && run > 0) { const each = Math.floor(run * 12 / sp) + 1; f.count = each * per; f.count_basis = each + " per piece (" + run + " ft @ " + sp + "\" O.C.) x " + per; }
        else if (per > 1 && Number(f.count) > 0 && !f.count_basis) { f.count_basis = f.count + " x " + per + " pieces"; f.count = Number(f.count) * per; }
      });
    } catch (e) { /* a count, never a failure */ }

    // 1a-00b. AN ANCHOR'S MATERIAL LINE CARRIES THE JOB COUNT. The features entry multiplies rods per plate by
    // plates (AB-1: 4 x 23 = 92), but the material line for the same mark kept the per-plate 4 (PM 2026-12-01:
    // "does not add the total fasteners AB-1 and AB-2"). A line whose mark matches and whose quantity is the
    // per-plate count takes the total.
    try {
      const mk = function (s) { return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); };
      (Array.isArray(out.features) ? out.features : []).forEach(function (f) {
        if (!f || !/^(anchor|fastener|bolt)$/.test(String(f.feature || ""))) return;
        const m = mk(f.member_mark), per = Math.max(1, Math.round(Number(f.per_piece) || 1)), tot = Number(f.count) || 0;
        if (!m || per < 2 || !(tot > 0)) return;
        rows.forEach(function (r) {
          if (mk(r.member_mark) !== m || r.deleted) return;
          const q = Number(r.quantity) || 0;
          if (q > 0 && q < tot && Math.abs(q * per - tot) < 0.5) {
            r.qty_was = q; r.quantity = tot; r.qty_per_unit = tot; r.quantity_total = tot * Math.max(1, Math.round(Number(r.units) || 1));
            r.note = (r.note ? r.note + "; " : "") + "qty " + q + " per plate x " + per + " = " + tot;
          }
        });
      });
    } catch (e) { /* a count, never a failure */ }

    // 1a-0. A BUYOUT NAMED BUT NOT TAKEN OFF. The summary lists what we buy in; every one of those has to
    // be priced, so one with no buyout row is a gap the estimator sees (Tonawanda 2026-11-29: grating and
    // the Moultrie railings were named as buyouts and never became rows).
    try {
      const syn = out.synopsis && typeof out.synopsis === "object" ? out.synopsis : null;
      const named = syn && syn.scope_of_work && Array.isArray(syn.scope_of_work.buyout) ? syn.scope_of_work.buyout : [];
      const buyRows = rows.filter(function (r) { return /buy/i.test(String(r.disposition || "")) && (Number(r.quantity) || 0) > 0; });
      const words = function (s) { return String(s || "").toLowerCase().match(/[a-z]{4,}/g) || []; };
      const STOP = { with: 1, from: 1, each: 1, supplied: 1, vendor: 1, system: 1, systems: 1, buyout: 1, items: 1, item: 1, aluminum: 1, steel: 1, stainless: 1, galvanized: 1 };
      const rowText = buyRows.map(function (r) { return [r.form_type, r.size, r.note, r.component, r.specification].join(" ").toLowerCase(); }).join(" | ");
      const missing = named.filter(function (b) {
        const w = words(b).filter(function (x) { return !STOP[x]; });
        return w.length && !w.some(function (x) { return rowText.indexOf(x.replace(/s$/, "")) > -1; });
      });
      // Parts of a batched run repeat the same buyout in other words: one gap per kind of item.
      const kindOf = function (b) { const t = String(b).toLowerCase();
        return /grat/.test(t) ? "grating" : /nosing/.test(t) ? "nosing" : /rail/.test(t) ? "railing" : /ladder|safety post/.test(t) ? "ladder" :
          /hatch/.test(t) ? "hatch" : /door/.test(t) ? "door" : (words(b).filter(function (x) { return !STOP[x]; })[0] || t); };
      const byKind = {};
      missing.forEach(function (b) { const k = kindOf(b); if (!byKind[k] || String(b).length > String(byKind[k]).length) byKind[k] = b; });
      missing.splice(0, missing.length, ...Object.keys(byKind).map(function (k) { return byKind[k]; }));
      if (missing.length && syn) {
        syn.gaps = Array.isArray(syn.gaps) ? syn.gaps : [];
        missing.forEach(function (b) {
          syn.gaps.push({ item: "Buyout with no line: " + String(b).slice(0, 160), where: "scope of work",
            why: "The take-off says this is bought in, but no buyout line was taken off for it, so it would not be priced.",
            suggested_action: "Add it as a buyout line (size, pieces or feet) on the Material list, or re-run." });
        });
        console.log("[takeoff] " + missing.length + " buyout(s) named with no buyout row — flagged as gaps");
      }
    } catch (e) { /* a check, never a failure */ }

    // 1a-i. FINISH PER COMPONENT, as the estimator set it on the intake cards. Galvanizing lives on the
    // row (it changes the Galv column and the galvanizer's weight), so a component set to galvanize marks
    // its carbon-steel rows, and one set to anything else clears a model guess. The set is kept in the
    // synopsis so the Outside costs price blast & paint / galvanizing on the right components' weight.
    const compFinish = {};
    (Array.isArray(body.scope_tree) ? body.scope_tree : []).forEach(function (n) {
      const nm = String((n && n.component) || "").trim();
      if (nm && (n.finish || n.finish_spec)) compFinish[nm.toLowerCase()] = { component: nm, type: String(n.finish || ""), spec: String(n.finish_spec || "").slice(0, 160) };
    });
    let galvSet = 0;
    rows.forEach(function (r) {
      const f = compFinish[String(r.component || "").trim().toLowerCase()];
      if (!f || !f.type) return;
      const steel = /carbon|steel/i.test(String(r.material_type || "")) && !/stainless/i.test(String(r.material_type || ""));
      const want = f.type === "galvanize" && steel;
      if (want && !r.galvanized) { r.galvanized = true; galvSet++; }   // a single member a drawing marks galvanized elsewhere is left alone
    });
    if (galvSet) console.log("[takeoff] galvanized flag set from the component finish on " + galvSet + " rows");
    if (Object.keys(compFinish).length && out.synopsis && typeof out.synopsis === "object") {
      out.synopsis.component_finish = Object.keys(compFinish).map(function (k) { return compFinish[k]; });
    }

    // 1a-ii. MULTIPLY UP BY THE COMPONENT'S UNIT COUNT. The model reads ONE unit — four identical
    // platforms are drawn once — so the job total is arithmetic done here, deterministically, where
    // it can be shown and undone. `quantity` stays PER UNIT (that's what the drawing says and what
    // the estimator checks); `quantity_total` is what gets ordered, and it's what the CSV writes,
    // because the project's own rollups divide BOM sums by Component.Quantity to get per-unit cost.
    const unitsOf = {};
    (Array.isArray(body.scope_tree) ? body.scope_tree : []).forEach(function (n) {
      const nm = String((n && n.component) || "").trim().toLowerCase();
      const u = Math.max(1, Math.round(Number(n && (n.units != null ? n.units : n.quantity)) || 1));
      if (nm) unitsOf[nm] = u;
    });
    // A component can also be several DIFFERENT drawings (one "Handrail" component over items
    // 8065..8080), each stating its own "QTY 2 REQ'D". Then one unit of the component is one of every
    // drawing at its own quantity, so a row multiplies by its sheet's quantity instead. Only when the
    // estimator left the component at x1: a component set to xN already carries the count, and using
    // both would double it.
    // The estimator confirms each drawing's quantity on the intake screen (read off the sheet at the
    // index step, editable on the drawing chip). A confirmed quantity beats what the run read, so a
    // misread "QTY 2 REQ'D" can't change the order. Same rule as before for which count applies.
    const confirmedQty = {};
    (Array.isArray(body.drawing_qty) ? body.drawing_qty : []).forEach(function (x) {
      const k = String((x && x.number) == null ? "" : x.number).toUpperCase().replace(/[^A-Z0-9]/g, "");
      const q = Math.round(Number(x && x.qty));
      if (k && q >= 1 && q <= 999) confirmedQty[k] = q;
    });
    let qtyApplied = 0;
    rows.concat(fittings).forEach(function (r) {
      const k = String((r && r.source_sheet) || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (k && confirmedQty[k] && Number(r.sheet_qty) !== confirmedQty[k]) { r.sheet_qty = confirmedQty[k]; qtyApplied++; }
    });
    if (qtyApplied) console.log("[takeoff] " + qtyApplied + " rows took the drawing quantity the estimator confirmed");
    const sheetQtyOf = function (r) { return Math.max(1, Math.round(Number(r && r.sheet_qty) || 1)); };
    let multiplied = 0, bySheet = 0;
    rows.forEach(function (r) {
      const cu = unitsOf[String(r.component || "").trim().toLowerCase()] || 1;
      const u = cu > 1 ? cu : sheetQtyOf(r);
      const per = Number(r.quantity) || 0;
      r.units = u;
      r.qty_per_unit = per;
      r.quantity_total = per * u;
      if (u > 1 && per > 0) { multiplied++; if (cu === 1) bySheet++; }
    });
    if (multiplied) console.log("[takeoff] multiplied " + multiplied + " rows up (" + bySheet + " by their drawing's own QTY REQ'D)");
    // Fittings are counted per unit too, so they get the same treatment — four skids means four
    // sets of elbows.
    fittings.forEach(function (f) {
      const cu = unitsOf[String(f.component || "").trim().toLowerCase()] || 1;
      const u = cu > 1 ? cu : sheetQtyOf(f);
      const per = Number(f.quantity) || 0;
      f.units = u; f.qty_per_unit = per; f.quantity_total = per * u;
    });

    // 1a-iii. Metric drawings: repair what the drawing's own millimetres prove (lengths off by 10x,
    // a flat bar written "FB6.35x101.6" read as 4 x 4) and flag the rest. See metricfix.js.
    const metric = fixMetric(rows);
    const dupRemoved = dedupeSheets(rows);
    if (metric.fixed.length || metric.flagged.length || dupRemoved.length) console.log("[takeoff check] metric: " + metric.fixed.length + " fixed, " + metric.flagged.length + " flagged; " + dupRemoved.length + " rows raised twice from two pages removed");

    // 1a-iv. Each drawing's BOM weight against the total printed on the drawing. Logged, so a misread
    // drawing shows up in the server log without anyone having to report it, and returned for the page.
    const printed = printedSizes(plan);
    // 1a-v. The recount (recount.js): sizes short of their printed tags get a second, closer look; members
    // found beyond the count are added as a line marked to verify. A failure never costs the take-off.
    let recounted = null;
    if (rows.length > 0 && body.recount !== false && Object.keys(printed).length) {
      try {
        recounted = await require("./recount").recount({ rows: rows, printed: printed, plan: plan,
          record: function (c, detail) { ledger.record("recount", c, Object.assign(costMetaOf(body), { detail: String(detail || "") })); },
          log: function (m) { console.log(m); } });
        recounted.results.forEach(function (x) {
          console.log("[takeoff] recount " + x.size + " on " + x.sheet + ": printed " + x.printed + ", had " + x.counted + ", found " + x.found +
            " members, " + x.refs + " references, " + x.unsure + " unsure" + (x.added ? "; added " + x.added : ""));
        });
      } catch (e) { console.error("[takeoff] recount failed (take-off still returned): " + String((e && e.message) || e).slice(0, 200)); recounted = null; }
    }
    const extras = printedExtras(plan), marks = printedMarks(rows, plan);
    printedShort(rows, printed).forEach(function (x) {
      console.log("[takeoff check] count: " + x.size + " printed " + x.printed + "x on " + x.sheet + ", take-off has " + x.counted);
    });
    const weightCheck = drawingWeightCheck(rows, out.synopsis, deps.catalogWeights);
    weightCheck.filter(function (w) { return Math.abs(w.diff_pct) > 15; }).forEach(function (w) {
      console.log("[takeoff check] " + w.sheet + ": BOM " + w.bom_lb + " lb vs drawing " + w.stated + " (" + w.stated_lb + " lb), " + (w.diff_pct > 0 ? "+" : "") + w.diff_pct + "%");
    });

    // 1b. Snap materials to the catalog's exact spelling BEFORE the CSV is built — the import
    // matches on the string, so "1.5 x 1/8" and "1-1/2 x 1/8" are not the same row to it.
    const snap = deps.catalogGroups ? snapRows(rows, deps.catalogGroups) : { snapped: [], unmatched: [] };
    if (snap.snapped.length) console.log("[takeoff] snapped " + snap.snapped.length + " materials to catalog spelling");

    // Same for the fitting names, and for the same reason: the review page resolves a type by
    // exact string, so a family name or a plural costs the fitting its id and its price.
    const fitSnap = snapFittings(fittings, deps.fittingTypes, deps.fittingEnds);
    if (fitSnap.snapped.length) {
      console.log("[takeoff] snapped fitting types: " +
        fitSnap.snapped.map(function (s) { return s.from + " -> " + s.to; }).join(", "));
    }
    if (fitSnap.unmatched.length) {
      console.log("[takeoff] fitting types not in the catalog: " +
        fitSnap.unmatched.map(function (u) { return u.type || "(blank)"; }).join(", "));
    }

    // 2. Build CSVs + counts.
    const import_csv = buildImportCsv(rows);
    const verify_csv = buildVerifyList(rows);
    const gap_count = rows.filter(function (r) { return (Number(r.quantity) || 0) <= 0; }).length;
    const count = rows.length - gap_count;
    const low_confidence = rows.filter(function (r) { return Number(r.confidence) <= LOW_CONF; }).length;

    // 2b. The AI zoom check on every value the take-off said it could not read (zoomcheck.js). Answers
    // are waiting on the drawings page; a failure here never costs the take-off.
    let zoom = null;
    if (rows.length > 0 && body.zoom !== false) {
      try {
        zoom = await require("./zoomcheck").zoomCheck({ synopsis: out.synopsis, plan: plan, rows: rows,
          record: function (c, detail) { ledger.record("zoom check", c, Object.assign(costMetaOf(body), { detail: String(detail || "") })); },
          log: function (m) { console.log(m); } });
        if (zoom.checked || zoom.left) console.log("[takeoff] zoom check: " + zoom.checked + " values checked, " + zoom.left + " left for the page, $" + zoom.cost_usd);
      } catch (e) { console.error("[takeoff] zoom check failed (take-off still returned): " + String((e && e.message) || e).slice(0, 200)); zoom = null; }
    }
    const zoomCost = (zoom ? zoom.cost_usd : 0) + (recounted ? recounted.cost_usd : 0);

    // 3. Consume one credit (best-effort, post-success).
    let balance = null;
    if (gated && rows.length > 0) {
      try {
        balance = await consumeTakeoff(
          { getManufacturer: getManufacturer, updateManufacturer: updateManufacturer, createLog: createLog },
          manufacturer_id,
          { Manufacturer: manufacturer_id, Project: project_id, Model: out.modelId, Cost_USD: Math.round(((Number(out.cost_usd) || 0) + zoomCost) * 10000) / 10000, Row_Count: rows.length }
        );
      } catch (e) { console.error("consume/log failed (rows still returned)", e); }
    }

    stopHeartbeat();
    return sendJson(res, {
      ok: true,
      count: count,
      gap_count: gap_count,
      low_confidence: low_confidence,
      rows: rows,
      fittings: fittings,
      fitting_count: fittings.length,
      // The weld schedule read off the drawings — the labour step prices welding from it.
      welds: Array.isArray(out.welds) ? out.welds : [],
      features: Array.isArray(out.features) ? out.features : [],
      notes: out.notes,
      synopsis: out.synopsis,
      // The model hit the output ceiling and the tail was lost. Carried through so the page can
      // say so: a missing synopsis quietly routes the estimator away from the review page, and
      // without this that reads as a deliberate choice rather than a cut-off response.
      truncated: !!out.truncated,
      // A part of a split run failed; the finished parts are here and these drawings are not.
      incomplete: out.incomplete || null,
      // Sheets an addendum replaced (set aside at intake) and addendum notices — the review page's
      // Addenda tab compares them on request.
      superseded: Array.isArray(body.superseded) ? body.superseded : [],
      addendum_notices: Array.isArray(body.addendum_notices) ? body.addendum_notices : [],
      // Sheets the estimator left out as not this shop's scope — quote exclusions on the review page.
      out_of_scope: Array.isArray(body.out_of_scope) ? body.out_of_scope : [],
      cost_usd: Math.round(((Number(out.cost_usd) || 0) + zoomCost) * 10000) / 10000,
      // The zoom check's answers, in the drawings page's shape (takeoff-store legSet): { sheet: { value: { ai } } }.
      legibility_items: zoom && Object.keys(zoom.items).length ? zoom.items : null,
      zoom_check: zoom ? { checked: zoom.checked, left: zoom.left, cost_usd: zoom.cost_usd } : null,
      // What the recount found for each size short of its printed tags (the drawings page explains its count flag with it).
      recount: recounted && recounted.results.length ? recounted.results : null,
      import_csv: import_csv,
      verify_csv: verify_csv,
      material_snapped: snap.snapped.length,
      metric_fixed: metric.fixed, metric_flagged: metric.flagged, dup_removed: dupRemoved, metric_checked: true,
      weight_check: weightCheck,
      printed_sizes: printed,
      printed_info: extras.info,
      printed_dims: extras.dims,
      printed_marks: marks,
      material_unmatched: snap.unmatched.length,
      // What the model left blank, so the review page can show it rather than the user finding out
      // in staging. blank_* counts are AFTER the scope backfill above.
      field_gaps: (function () {
        const empty = function (v) { return v === undefined || v === null || String(v).trim() === ""; };
        return {
          component: rows.filter(function (r) { return empty(r.component); }).length,
          source_sheet: rows.filter(function (r) { return empty(r.source_sheet); }).length,
          member_mark: rows.filter(function (r) { return empty(r.member_mark); }).length,
          size: rows.filter(function (r) { return empty(r.size); }).length,
          length_ft: rows.filter(function (r) { return !(Number(r.length_ft) > 0); }).length,
          width_needed: rows.filter(function (r) {
            return /plate|sheet/i.test(String(r.form_type || "")) && !(Number(r.width_ft) > 0);
          }).length,
          component_filled_from_scope: fill.component,
          unknown_sheets: fill.sheet_unknown.slice(0, 10),
          // Rows left without a component because their sheet serves several components.
          shared_sheets_left_blank: fill.shared_sheet.slice(0, 10),
        };
      })(),
      // How much of the BOM was actually corroborated against a parts list, rather than read off a
      // drawing alone. The review page leads with this — it's the difference between "the AI says so"
      // and "two independent sources say so".
      cross_check: (function () {
        const c = { both: 0, list_only: 0, drawing_only: 0, corrected: 0, no_list: 0, unset: 0 };
        rows.forEach(function (r) {
          const k = String(r.cross_check || "").toLowerCase().trim().replace(/[\s-]+/g, "_");
          if (c[k] === undefined) c.unset++; else c[k]++;
        });
        return c;
      })(),
      disposition: (function () {
        const c = { fabricate: 0, buyout: 0, "by-others": 0, unset: 0 };
        rows.forEach(function (r) {
          const d = String(r.disposition || "").toLowerCase().trim();
          if (c[d] === undefined) c.unset++; else c[d]++;
        });
        return c;
      })(),
      credits_left: balance ? balance.credits_left : null,
      free_left: balance ? balance.free_left : null,
      parts_list: partsList,
      // Sheets the AI says it could NOT read cleanly (scan, rotated, faint, blurry). The take-off shows
      // these at the top so the estimator checks those values by hand instead of trusting them.
      legibility: (function () {
        const ds = out.synopsis && Array.isArray(out.synopsis.drawing_scope) ? out.synopsis.drawing_scope : [];
        // Same rule as takeoff-store.js legCounts: poor, or a value named that could not be read.
        return ds.filter(function (d) { return d && d.legibility && (/^poor$/i.test(String(d.legibility.quality || ""))
            || (/^fair$/i.test(String(d.legibility.quality || "")) && Array.isArray(d.legibility.unreadable) && d.legibility.unreadable.some(function (t) { return String(t || "").trim(); }))); })
          .map(function (d) {
            return { sheet: String(d.sheet || ""), quality: String(d.legibility.quality).toLowerCase(),
              problems: String(d.legibility.problems || ""), unreadable: Array.isArray(d.legibility.unreadable) ? d.legibility.unreadable.map(String) : [] };
          });
      })(),
      // How each file was read (text or drawing, what was trimmed) and how many requests it took.
      reading: docprep.summary(prepared, plan),
    });
  } catch (err) {
    console.error("takeoff error", err);
    // The heartbeat may already have sent headers, so a status code is no longer available.
    // The page checks ok:false, not the status.
    if (typeof stopHeartbeatRef === "function") stopHeartbeatRef();
    if (res.headersSent) return res.end(JSON.stringify({ ok: false, error: outward(err) }));
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/revise — the 3c revise loop. Body: { instruction, current:{rows,synopsis},
// project_id?, manufacturer_id?, model?, pdfs? }. Returns the revised package (same shape).
async function reviseHandler(req, res, deps) {
  deps = deps || {};
  try {
    const body = req.body || {};
    const instruction = body.instruction;
    const current = body.current;
    const modelKey = body.model || "sonnet";
    if (!instruction || !String(instruction).trim()) return res.status(400).json({ ok: false, error: "instruction required" });
    if (!current || !Array.isArray(current.rows)) return res.status(400).json({ ok: false, error: "current package (rows[]) required" });

    const out = await reviseTakeoff({
      current: current,
      instruction: instruction,
      modelKey: modelKey,
      docs: (Array.isArray(body.pdfs) && body.pdfs.length) ? body.pdfs : undefined,
      attachments: (Array.isArray(body.attachments) && body.attachments.length) ? body.attachments : undefined,
    });
    const rows = out.rows;
    ledger.record("revise", out.cost_usd, costMetaOf(body));
    const gap_count = rows.filter(function (r) { return (Number(r.quantity) || 0) <= 0; }).length;
    const count = rows.length - gap_count;
    const low_confidence = rows.filter(function (r) { return Number(r.confidence) <= LOW_CONF; }).length;

    return res.json({
      ok: true,
      count: count,
      gap_count: gap_count,
      low_confidence: low_confidence,
      rows: rows,
      // Only when the model actually returned them. Sending `fittings: undefined` drops the key
      // from the JSON, which is what tells the page to keep the ones it has.
      fittings: out.fittings,
      welds: out.welds,
      features: out.features,
      notes: out.notes,
      synopsis: out.synopsis,
      // The model hit the output ceiling and the tail was lost. Carried through so the page can
      // say so: a missing synopsis quietly routes the estimator away from the review page, and
      // without this that reads as a deliberate choice rather than a cut-off response.
      truncated: !!out.truncated,
      cost_usd: out.cost_usd,
      import_csv: buildImportCsv(rows),
      verify_csv: buildVerifyList(rows),
    });
  } catch (err) {
    console.error("revise error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/chat — conversational "Tell the AI". Body: { messages:[{role,text}],
// current:{rows,synopsis}, model?, attachments? }. Returns either a text reply or an edited package.
async function chatHandler(req, res, deps) {
  deps = deps || {};
  try {
    const body = req.body || {};
    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ ok: false, error: "messages[] required" });
    const current = body.current || {};

    const out = await chatTakeoff({
      messages: messages,
      current: current,
      modelKey: body.model || "sonnet",
      attachments: (Array.isArray(body.attachments) && body.attachments.length) ? body.attachments : undefined,
    });

    ledger.record("chat", out.cost_usd, Object.assign(costMetaOf(body), { detail: out.usage ? "in " + (out.usage.input_tokens || 0) + ", cache-read " + (out.usage.cache_read_input_tokens || 0) + ", out " + (out.usage.output_tokens || 0) : "" }));
    if (out.edited) {
      const rows = out.rows;
      return res.json({
        ok: true, edited: true, reply: out.reply, notes: out.notes,
        rows: rows, fittings: out.fittings, synopsis: out.synopsis, cost_usd: out.cost_usd,
        import_csv: buildImportCsv(rows), verify_csv: buildVerifyList(rows),
        count: rows.filter(function (r) { return (Number(r.quantity) || 0) > 0; }).length,
      });
    }
    return res.json({ ok: true, edited: false, reply: out.reply, cost_usd: out.cost_usd });
  } catch (err) {
    console.error("chat error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/index — the intake sheet-index pass. Body: { pdfs[] | pdf_base64, names?, model? }.
// Returns { sheets:[{doc,number,title,pages:[start,end],page_list,confidence}], pages:[per-page reads],
// audit:{page_count,sheets,pages_blank,pages_missing,ok,...}, cost_usd, model }. The model reads one row
// PER PAGE; sheets are grouped in code and reconciled against the page count parsed from the PDF itself,
// so the drawing count is checkable rather than asserted. No take-off, no components.
// Not metered (like revise/chat) — it's a cheap setup step, not a billable take-off.
async function indexHandler(req, res) {
  try {
    const body = req.body || {};
    const docs = (Array.isArray(body.pdfs) && body.pdfs.length) ? body.pdfs : (body.pdf_base64 ? [body.pdf_base64] : []);
    if (!docs.length) return res.status(400).json({ ok: false, error: "pdfs[] or pdf_base64 required" });
    const out = await readSheetIndex({
      docs: docs,
      names: Array.isArray(body.names) ? body.names : [],
      knownComponents: Array.isArray(body.components) ? body.components : [],
      quoteNote: typeof body.quote_note === "string" ? body.quote_note : "",
      modelKey: body.model || "sonnet",
    });
    ledger.record("preview read", out.cost_usd, Object.assign(costMetaOf(body), { detail: (out.batches || 1) + " request(s)" }));
    return res.json({ ok: true, sheets: out.sheets, documents: out.documents, pages: out.pages,
                      audit: out.audit, cost_usd: out.cost_usd, model: out.modelId });
  } catch (err) {
    console.error("takeoff index error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/addenda — compare each sheet an addendum replaced with its original, and read
// any addendum notice. Body: { project_id, pairs:[{sheet, issue, old:{name,file_id}, new:{name,file_id}}],
// notices:[{name,file_id}], bom?: string, model? }. Files come from the project's store — the
// originals were set aside at intake, so the browser no longer holds them. Not metered (like ask).
async function addendaHandler(req, res) {
  try {
    const body = req.body || {};
    const pid = String(body.project_id || "");
    if (!/^\d+$/.test(pid)) return res.status(400).json({ ok: false, error: "project_id required" });
    const fstore = require("../filestore");
    const read = function (f) {
      if (!f || !f.file_id) return null;
      const r = fstore.readFile("project", pid, f.file_id);
      return r && r.buf ? r.buf.toString("base64") : null;
    };
    const pairs = [], missing = [];
    for (const p of (Array.isArray(body.pairs) ? body.pairs : [])) {
      const o = read(p && p.old);
      let n = read(p && p.new);
      // A reissue inside an addendum bundle: compare against just its pages, not the whole addendum.
      if (n && p.new && Array.isArray(p.new.pages) && p.new.pages.length) {
        const cut = await require("./docprep").pagesOnly(n, p.new.pages).catch(function () { return null; });
        if (cut) n = cut.b64;
      }
      if (o && n) pairs.push({ sheet: p.sheet, issue: p.issue, old: { name: p.old.name, b64: o }, new: { name: p.new.name, b64: n } });
      else missing.push(p && p.sheet);
    }
    const notices = [];
    for (const f of (Array.isArray(body.notices) ? body.notices : [])) {
      const b = read(f);
      if (!b) { missing.push(f && f.name); continue; }
      const t = await extractText(b).catch(function () { return null; });
      if (t && t.text) notices.push({ name: f.name, text: t.text });
    }
    if (!pairs.length && !notices.length) {
      return res.json({ ok: false, error: "None of the addendum files are in the project's file store" +
        (missing.length ? " (" + missing.filter(Boolean).join(", ") + ")" : "") + " — reopen the take-off screen once so they're saved, then try again." });
    }
    const out = await require("./engine").compareAddenda({ pairs: pairs, notices: notices,
      bom: body.bom ? String(body.bom).slice(0, 20000) : "", modelKey: body.model || "sonnet" });
    ledger.record("addenda", out.cost_usd, Object.assign(costMetaOf(body), { detail: pairs.length + " pairs, " + notices.length + " notices, " + out.requests + " request(s)" }));
    return res.json({ ok: true, sheets: out.sheets, notices: out.notices, overall: out.overall,
                      cost_usd: out.cost_usd, missing: missing.filter(Boolean), at: new Date().toISOString() });
  } catch (err) {
    console.error("takeoff addenda error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/addenda-propose — turn the Addenda report into take-off edits the estimator
// ticks. Body: { project_id, current:{rows,fittings,synopsis}, addenda:{sheets,notices},
// files:[{name,file_id}] (the reissued sheets, read from the project's store) }. Nothing applied.
async function addendaProposeHandler(req, res) {
  try {
    const body = req.body || {};
    const pid = String(body.project_id || "");
    if (!/^d+$/.test(pid)) return res.status(400).json({ ok: false, error: "project_id required" });
    const current = body.current;
    if (!current || !Array.isArray(current.rows)) return res.status(400).json({ ok: false, error: "current package (rows[]) required" });
    const fstore = require("../filestore");
    const seen = {}, docs = [];
    (Array.isArray(body.files) ? body.files : []).forEach(function (f) {
      if (!f || !f.file_id || seen[f.file_id]) return; seen[f.file_id] = 1;
      const r = fstore.readFile("project", pid, f.file_id);
      if (r && r.buf) docs.push({ name: f.name || "reissue", b64: r.buf.toString("base64") });
    });
    const out = await require("./engine").proposeAddendaChanges({ current: current, addenda: body.addenda || {}, docs: docs, modelKey: body.model || "sonnet" });
    ledger.record("addenda", out.cost_usd, Object.assign(costMetaOf(body), { detail: "proposed edits · " + docs.length + " sheet file(s)" }));
    return res.json({ ok: true, row_changes: out.row_changes, fitting_changes: out.fitting_changes, not_applied: out.not_applied,
                      notes: out.notes, cost_usd: out.cost_usd, sheets_read: out.sheets_read, at: new Date().toISOString() });
  } catch (err) {
    console.error("takeoff addenda-propose error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/addenda-apply — apply the edits the estimator ticked. No AI: the same
// applyChanges a revise uses, so untouched rows keep their picks and hand edits.
// Body: { current, row_changes, fitting_changes }.
function addendaApplyHandler(req, res) {
  try {
    const body = req.body || {};
    const current = body.current;
    if (!current || !Array.isArray(current.rows)) return res.status(400).json({ ok: false, error: "current package (rows[]) required" });
    const strip = function (list) { return (Array.isArray(list) ? list : []).map(function (c) { return { action: c.action, i: c.i, set: c.set }; }); };
    const applied = require("./engine").applyChanges(current, { row_changes: strip(body.row_changes), fitting_changes: strip(body.fitting_changes) });
    const rows = applied.rows;
    return res.json({ ok: true, rows: rows, fittings: applied.fittings, synopsis: applied.synopsis, skipped: applied.skipped,
                      import_csv: buildImportCsv(rows), verify_csv: buildVerifyList(rows) });
  } catch (err) {
    console.error("takeoff addenda-apply error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/grade-quote — grade a finished take-off against the quote the shop sent.
// Body: { project_id, takeoff: compact text, quote: { name, data (base64 PDF) } | { name, text } }.
// Changes nothing; the page shows the grade and offers lessons the shop confirms.
// POST /api/takeoff/region — what is in a boxed area of a drawing. Body: { project_id, sheet, title,
// image (base64), media_type, components:[{name,finish}], lines:[{i,text}], note?, model? }.
async function regionHandler(req, res) {
  try {
    const body = req.body || {};
    if (!body.image) return res.status(400).json({ ok: false, error: "image required" });
    const out = await require("./engine").askRegion({ image: String(body.image), media_type: body.media_type,
      sheet: body.sheet, title: body.title, components: body.components, lines: body.lines, note: body.note,
      printed: body.printed, printed_src: body.printed_src,
      modelKey: body.model || "sonnet" });
    ledger.record("area check", out.cost_usd, Object.assign(costMetaOf(body), { detail: String(body.sheet || "") }));
    return res.json(Object.assign({ ok: true }, out));
  } catch (err) {
    console.error("takeoff region error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/locate — where on a sheet a value the take-off was unsure of is. Body: { project_id, sheet,
// item, image (base64, the whole sheet), media_type, printed?, model? }. The first step of the AI zoom check.
async function locateHandler(req, res) {
  try {
    const body = req.body || {};
    if (!body.image) return res.status(400).json({ ok: false, error: "image required" });
    const out = await require("./engine").locateItem({ image: String(body.image), media_type: body.media_type, sheet: body.sheet,
      item: body.item, printed: body.printed, modelKey: body.model || "opus" });
    ledger.record("zoom check", out.cost_usd, Object.assign(costMetaOf(body), { detail: "find " + String(body.sheet || "") }));
    return res.json(Object.assign({ ok: true }, out));
  } catch (err) {
    console.error("takeoff locate error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/recount-test (ADMIN ONLY, index.js ADMIN_ROUTES) — run just the recount on a drawing PDF and a
// take-off's rows, so the live AI path can be checked without a whole take-off. Body: { b64, rows, project_id? }.
// Changes nothing stored; costs go to the ledger as "recount test".
async function recountTestHandler(req, res) {
  try {
    const body = req.body || {};
    if (!body.b64 || !Array.isArray(body.rows)) return res.status(400).json({ ok: false, error: "b64 and rows[] required" });
    const pageTexts = await require("./sheetText").pdfPages(body.b64);
    const plan = { batches: [{ parts: [{ b64: body.b64, pageTexts: pageTexts }] }] };
    const printed = printedSizes(plan), rows = body.rows.slice(), n0 = rows.length, t0 = Date.now();
    const out = await require("./recount").recount({ rows: rows, printed: printed, plan: plan,
      record: function (c, detail) { ledger.record("recount test", c, Object.assign(costMetaOf(body), { detail: String(detail || "") })); },
      log: function (m) { console.log(m); } });
    return res.json({ ok: true, ms: Date.now() - t0, results: out.results, added: rows.slice(n0), cost_usd: out.cost_usd, printed: printed });
  } catch (err) {
    console.error("takeoff recount-test error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

async function gradeQuoteHandler(req, res) {
  try {
    const body = req.body || {};
    const q = body.quote || {};
    if (!body.takeoff) return res.status(400).json({ ok: false, error: "takeoff summary required" });
    if (!q.data && !q.text) return res.status(400).json({ ok: false, error: "Choose your quote file (PDF) first." });
    const out = await require("./engine").gradeAgainstQuote({ takeoff: String(body.takeoff),
      quote: { name: q.name || "quote", b64: q.data || null, text: q.text || null }, modelKey: body.model || "sonnet" });
    ledger.record("grade", out.cost_usd, Object.assign(costMetaOf(body), { detail: "graded against " + (q.name || "quote") }));
    return res.json({ ok: true, lines: out.lines, extras: out.extras, lessons: out.lessons, overall: out.overall, score: out.score,
                      cost_usd: out.cost_usd, quote_name: q.name || "quote", at: new Date().toISOString() });
  } catch (err) {
    console.error("takeoff grade-quote error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/label-pieces — name each piece's job and count pipe-to-pipe joints per drawing,
// for typical-weld rules. Body: { project_id, pieces:[{source_sheet, member_mark, form_type, size,
// length_in, quantity}] }. Reads the project's stored PDFs; never edits a row. Not metered (like ask).
async function labelPiecesHandler(req, res) {
  try {
    const body = req.body || {};
    const pid = String(body.project_id || "");
    if (!/^\d+$/.test(pid)) return res.status(400).json({ ok: false, error: "project_id required" });
    const pieces = (Array.isArray(body.pieces) ? body.pieces : []).slice(0, 3000);
    if (!pieces.length) return res.status(400).json({ ok: false, error: "no pieces to label" });
    const fstore = require("../filestore");
    const files = fstore.listFiles("project", pid).filter(function (f) { return /pdf/i.test(f.media_type || "") || /\.pdf$/i.test(f.name || ""); });
    const docs = [], names = [];
    files.forEach(function (f) { const r = fstore.readFile("project", pid, f.id); if (r && r.buf) { docs.push(r.buf.toString("base64")); names.push(f.name); } });
    if (!docs.length) return res.json({ ok: false, error: "This project's drawings aren't in its file store — reopen the take-off screen once so they're saved, then try again." });
    const out = await require("./engine").labelPieces({ docs: docs, names: names, pieces: pieces, modelKey: body.model || "sonnet" });
    ledger.record("labels", out.cost_usd, Object.assign(costMetaOf(body), { detail: docs.length + " file(s), " + out.requests + " request(s)" }));
    return res.json({ ok: true, pieces: out.pieces, drawings: out.drawings, cost_usd: out.cost_usd, files: names, at: new Date().toISOString() });
  } catch (err) {
    console.error("takeoff label-pieces error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

// POST /api/takeoff/repair — the same metric + duplicate checks, for a take-off saved before they
// existed. Body: { rows }. No AI, no Zoho. Returns the repaired rows and every change made.
function repairHandler(req, res) {
  try {
    const rows = JSON.parse(JSON.stringify((req.body && req.body.rows) || []));
    const metric = fixMetric(rows), dup = dedupeSheets(rows);
    console.log("[takeoff check] repair: " + metric.fixed.length + " fixed, " + metric.flagged.length + " flagged, " + dup.length + " duplicates removed");
    return res.json({ ok: true, rows: rows, metric_fixed: metric.fixed, metric_flagged: metric.flagged, dup_removed: dup });
  } catch (err) { return res.status(500).json({ ok: false, error: outward(err) }); }
}

// POST /api/takeoff/inspect — is this file a DRAWING (looked at) or a DOCUMENT (read as text)?
// Body: { name, data (base64 PDF), want_text? }. Called once per file as it lands on the intake
// screen, with no model call and no size limit, so every file is tagged the moment it's added —
// the same check the quote intake makes. A document comes back with its text, so the page sends
// a few hundred KB of spec instead of 18 MB of PDF from then on.
async function inspectHandler(req, res) {
  try {
    const body = Object.assign({}, req.body || {});
    // A file already in the project's store (everything that came with the RFQ) is read from
    // there, so the browser doesn't upload 18 MB just to be told it's a spec.
    if (!body.data && body.project_id && body.file_id) {
      try {
        const f = require("../filestore").readFile("project", body.project_id, body.file_id);
        if (f && f.buf) body.data = f.buf.toString("base64");
      } catch (e) { /* fall through to the 400 */ }
    }
    if (!body.data) return res.status(400).json({ ok: false, error: "data (or project_id + file_id) required" });
    const r = await inspect(body.name, body.data);
    const out = { ok: true, name: body.name || "file", kind: r.kind, why: r.why, pages: r.pages,
                  chars: r.chars || 0, sheet_inches: r.sheetInches || 0, large_format: !!r.largeFormat };
    if (r.kind === "text" || body.want_text) {
      try {
        const t = await extractText(body.data);
        if (t.text && t.text.length >= 40) { out.text = t.text; out.pages = t.pages || out.pages; }
        else if (r.kind === "text") { out.kind = "drawing"; out.why = "no text in it (a scan?) — read as a drawing"; }
      } catch (e) {
        if (r.kind === "text") { out.kind = "drawing"; out.why = "the text would not come out — read as a drawing"; }
      }
    }
    return res.json(out);
  } catch (err) {
    // Never block a file on a failed check — a drawing is the path that always works.
    return res.json({ ok: true, name: (req.body && req.body.name) || "file", kind: "drawing", pages: 0,
                      why: "could not check it — read as a drawing" });
  }
}

// POST /api/takeoff/ask — questions about the UPLOADED DOCUMENTS at intake, before the run.
// Body: { pdfs[] | pdf_base64, names?, messages:[{role,text}], context?, model? } → { ok, reply, cost_usd }.
// Answers only: it never edits the scope or the project. Not metered — like index/chat/revise.
async function askHandler(req, res) {
  try {
    const body = req.body || {};
    const messages = body.messages;
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ ok: false, error: "messages[] required" });
    const docs = (Array.isArray(body.pdfs) && body.pdfs.length) ? body.pdfs : (body.pdf_base64 ? [body.pdf_base64] : []);
    const out = await askDocuments({
      docs: docs,
      names: Array.isArray(body.names) ? body.names : [],
      messages: messages,
      context: body.context ? String(body.context) : "",
      modelKey: body.model || "sonnet",
    });
    ledger.record("ask", out.cost_usd, costMetaOf(body));
    return res.json({ ok: true, reply: out.reply, cost_usd: out.cost_usd, model: out.modelId });
  } catch (err) {
    console.error("takeoff ask error", err);
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}


// GET /api/takeoff/pricing — what a run WOULD cost, per reading depth, before spending anything.
//
// The page quotes from this rather than carrying its own copy of the rates. That matters: the
// MODELS table had Opus at three times its real price and every Deep run was reported at 3x,
// because nothing ever compared the two.
//
// The estimate is deliberately simple and errs high:
//   input  = pages x TOKENS_PER_PAGE + PROMPT_OVERHEAD
//   output = OUTPUT_EST (what a full package with a synopsis typically runs to)
// PDFs reach the model as page IMAGES, which is where the money goes - measured at ~2,000
// tokens a page on a real 149-page bill of material (~298,000 tokens for the one file).
const TOKENS_PER_PAGE = 2000;   // a rendered PDF page, measured not guessed
const PROMPT_OVERHEAD = 25000;  // system + knowledge + catalogs + project context
const OUTPUT_EST      = 12000;  // a full package with a synopsis

function pricingHandler(req, res) {
  try {
    const pages = Math.max(0, parseInt(req.query.pages, 10) || 0);
    const inTok = pages * TOKENS_PER_PAGE + PROMPT_OVERHEAD;
    const tiers = [
      { key: "haiku",  label: "Quick",    blurb: "cheapest, try first" },
      { key: "sonnet", label: "Standard", blurb: "balanced (recommended)" },
      { key: "opus",   label: "Deep",     blurb: "most accurate" },
    ].map(function (t) {
      const m = MODELS[t.key];
      const cost = (inTok * m.in + OUTPUT_EST * m.out) / 1000000;
      return { key: t.key, label: t.label, blurb: t.blurb, model: m.id,
               in_rate: m.in, out_rate: m.out,
               est_cost_usd: Number(cost.toFixed(4)) };
    });
    return res.json({ ok: true, pages: pages, est_input_tokens: inTok, est_output_tokens: OUTPUT_EST,
                      tokens_per_page: TOKENS_PER_PAGE, tiers: tiers });
  } catch (err) {
    return res.status(500).json({ ok: false, error: outward(err) });
  }
}

module.exports = {
  printedSizes, printedShort, printedExtras, printedMarks, recountTestHandler, labelPiecesHandler, takeoffHandler, reviseHandler, chatHandler, indexHandler, askHandler, pricingHandler, inspectHandler, addendaHandler, addendaProposeHandler, addendaApplyHandler, gradeQuoteHandler, regionHandler, locateHandler, repairHandler, mergeSynopsis, runBatches };
