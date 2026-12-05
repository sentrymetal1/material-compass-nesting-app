// =============================================================================
//  takeoff/engine.js — the proven Claude take-off call (CommonJS, for the server)
// -----------------------------------------------------------------------------
//  Mirrors the spike's railway/takeoff-engine.js exactly (validated 52/52 on
//  Alden), in CommonJS so it drops into the existing nesting server.
//  runTakeoff({ docs, modelKey, includeSynopsis }) -> { rows, notes, synopsis,
//    cost_usd, usage, modelKey, modelId }.  docs = array of base64 PDF strings.
// =============================================================================

const _Anthropic = require("@anthropic-ai/sdk");
const RawAnthropic = _Anthropic.default || _Anthropic; // 0.40.x CJS interop

// THE NEWER MODELS, BEHIND ONE ADAPTER (Mark 2026-12-03: "It is vitally important the accuracy of the
// AI take-off. Even if it costs more"). Claude Sonnet 5.5 and Opus 5.5 read pictures at up to 2,576 px
// (the 4.6 generation: 1,568), cost less per token, and think before answering. Three API changes come
// with them, handled here so no call site changes:
//   1. A forced tool call (tool_choice "tool") is refused with a 400. The tool is offered ("auto") and
//      the request ends with an instruction to answer by calling it; an answer without the call is
//      asked again once.
//   2. Thinking is on: effort is set high (accuracy first) and max_tokens gets room for the thinking,
//      so the answer itself is not cut off.
//   3. A rare safety refusal is handed to another model on the server (fallbacks "default").
// `new Anthropic()` below returns this adapter; tests that pass their own client are untouched.
const NEW_GEN = /^claude-(?:sonnet|opus)-5-5$/;
const PREV_MODEL = { "claude-sonnet-5-5": "claude-sonnet-4-6", "claude-opus-5-5": "claude-opus-4-8" };
const THINK_ROOM = 16000;
function adapt(p) {
  const q = Object.assign({}, p);
  if (!NEW_GEN.test(String(q.model || ""))) return { q: q, forced: null, opts: undefined };
  let forced = null;
  if (q.tool_choice && q.tool_choice.type === "tool") {
    forced = q.tool_choice.name;
    q.tool_choice = { type: "auto" };
    // The instruction rides at the END of the last user turn, so the cached system prompt is unchanged.
    q.messages = (q.messages || []).slice();
    const last = q.messages[q.messages.length - 1];
    if (last && last.role === "user") {
      const content = Array.isArray(last.content) ? last.content.slice() : [{ type: "text", text: String(last.content || "") }];
      content.push({ type: "text", text: "Answer only by calling the " + forced + " tool, once, with the complete result. Do not answer in plain text." });
      q.messages[q.messages.length - 1] = Object.assign({}, last, { content: content });
    }
  }
  q.output_config = Object.assign({ effort: "high" }, q.output_config || {});
  q.max_tokens = Math.min(128000, (Number(q.max_tokens) || 8000) + THINK_ROOM);
  q.fallbacks = "default";
  return { q: q, forced: forced, opts: { headers: { "anthropic-beta": "server-side-fallback-2026-07-01" } } };
}
function addUsage(a, b) {
  const u = Object.assign({}, a || {});
  Object.keys(b || {}).forEach(function (k) { if (typeof b[k] === "number") u[k] = (Number(u[k]) || 0) + b[k]; });
  return u;
}
function aiClient(raw) {
  async function run(p, streamed) {
    const a = adapt(p);
    // SELF-HEALING: a request the API refuses for one of the new settings is sent again without it, and a new
    // model that is not available falls back to the previous one, so a take-off never fails on the upgrade itself.
    let opts = a.opts;
    const send = function (q) { return streamed ? raw.messages.stream(q, opts).finalMessage() : raw.messages.create(q, opts); };
    const once = async function (q) {
      try { return await send(q); }
      catch (e) {
        const st = e && e.status, msg = String((e && e.message) || "");
        if (st === 400 && /fallback|anthropic-beta|beta/i.test(msg) && q.fallbacks) {
          console.error("[ai] fallbacks refused, sending without: " + msg.slice(0, 160));
          delete q.fallbacks; opts = undefined; return once(q);
        }
        if (st === 400 && /output_config|effort/i.test(msg) && q.output_config) {
          console.error("[ai] effort refused, sending without: " + msg.slice(0, 160));
          delete q.output_config; return once(q);
        }
        if ((st === 404 || (st === 400 && /model/i.test(msg))) && PREV_MODEL[q.model]) {
          console.error("[ai] " + q.model + " unavailable (" + st + "), using " + PREV_MODEL[q.model] + ": " + msg.slice(0, 160));
          const back = PREV_MODEL[q.model];
          return send(Object.assign({}, p, { model: back }));   // the original request, unchanged, on the old model
        }
        throw e;
      }
    };
    let resp = await once(a.q);
    if (a.forced && resp.stop_reason !== "max_tokens" && !(resp.content || []).some(function (b) { return b.type === "tool_use"; })) {
      const again = await once(Object.assign({}, a.q, { messages: a.q.messages.concat(
        [{ role: "assistant", content: (resp.content || []).filter(function (b) { return b.type === "text" && b.text; }).length
            ? resp.content.filter(function (b) { return b.type === "text" && b.text; }) : [{ type: "text", text: "(no tool call)" }] },
         { role: "user", content: [{ type: "text", text: "Call the " + a.forced + " tool now with the full result." }] }]) }));
      again.usage = addUsage(resp.usage, again.usage);
      resp = again;
    }
    return resp;
  }
  return {
    messages: {
      stream: function (p) { return { finalMessage: function () { return run(p, true); } }; },
      create: function (p) { return run(p, false); },
    },
  };
}
function Anthropic() { return aiClient(new RawAnthropic()); }
const fs = require("fs");
const path = require("path");

// The whole take-off package comes back in ONE tool call, so this ceiling has to cover every
// BOM row AND the synopsis the review page is built from. Requests this size are streamed; a
// non-streamed call this large risks an HTTP timeout before the response completes.
// The answer ceiling for a take-off read. 32000 cut off a 54-sheet handrail run mid-answer on
// 2026-10-06 and nothing could be read back (0 rows, $1.25 spent). All three models accept more when
// streamed (Sonnet 5.5 / Opus 5.5 up to 128K, Haiku 4.5 64K); you pay only for what is written.
const TAKEOFF_MAX_OUT = 64000;
// An edit lists only its changes. 8000 covers a reconcile against an attached list that touches
// dozens of rows; a one-decision fix uses a few hundred.
const EDIT_MAX_OUT = 8000;

const MODELS = {
  // 2026-12-03: moved to the 5.5 generation (see the adapter above). Prices per million tokens; cache
  // write is 1.25x input, cache read as published. Thinking is billed as output.
  haiku:  { id: "claude-haiku-4-5-20251001", in: 1,  out: 5,  cacheWrite: 1.25, cacheRead: 0.10 },
  sonnet: { id: "claude-sonnet-5-5",         in: 2,  out: 10, cacheWrite: 2.5,  cacheRead: 0.10 },
  opus:   { id: "claude-opus-5-5",           in: 4,  out: 20, cacheWrite: 5,    cacheRead: 0.20 },
};

const LOW_CONF = 0.6;
const docprep = require("./docprep");

let KNOWLEDGE;
try {
  KNOWLEDGE = fs.readFileSync(path.join(__dirname, "knowledge.md"), "utf8");
} catch (e) {
  KNOWLEDGE = [
    "MATERIAL CATALOG (fallback — knowledge.md not found):",
    "FORM TYPES (sub-typed; output the exact sub-type): Beam - I/W/S/HP/WT, Channel, Channel - MC,",
    "Tube - Square/Round/Rectangle, Bar - Flat/Round/Square/Hex, Angle, Tee, Pipe, Plate, Tread Plate, Sheet.",
    "MATERIAL TYPES: Carbon Steel, Carbon Steel - Galvanized, Aluminum, Stainless Steel.",
    "Galvanizing on fabricated shapes = the galvanized flag (material stays Carbon Steel), NOT a material type.",
  ].join("\n");
}

const ROW_ITEM = {
  type: "object",
  properties: {
    form_type:     { type: "string", description: "Form Type = the EXACT sub-typed name from §1 (never a generic parent). One of: 'Beam - I','Beam - W','Beam - S','Beam - HP','Beam - WT','Channel','Channel - MC','Tube - Square','Tube - Round','Tube - Rectangle','Bar - Flat','Bar - Round','Bar - Square','Bar - Hex','Angle','Tee','Pipe','Plate','Tread Plate','Sheet'. HSS→Tube-*; C-channel→Channel; MC-channel→Channel - MC." },
    material_type: { type: "string", description: "Mat Type = exact string: 'Aluminum','Carbon Steel','Carbon Steel - Galvanized', or 'Stainless Steel'. For galvanized fabricated shapes keep 'Carbon Steel' and set galvanized:true." },
    specification: { type: "string", description: "Spec valid for that Form+Material per §1: e.g. '6061-T6'/'6063-T6'/'6061-B308' (aluminum), 'A36'/'A992'/'A572 Gr 50'/'A500 Gr B' (carbon), 'A36 Galvanized' (galv), '304'/'316'/'A240 304/316' (stainless)." },
    size:          { type: "string", description: "Material = exact catalog size format from §1 — SPACES around x, correct prefix: 'L4 x 4 x 1/4', 'C10 x 15.3', 'C 12 x 8.274' (alum), 'MC8 x 8.5', 'W12 x 26', '6\" SCH 80 (XS)' (pipe, no 'PIPE'), '1/2\"' (plate, no 'PL'), '4 x 1/4' (square tube, no 'HSS')." },
    length_ft:     { type: "number", description: "Length per piece in feet (estimate if scaled)." },
    quantity:      { type: "number", description: "Number of pieces of this exact size/length in ONE unit of the component. If the job builds several of a component, do NOT multiply — read one unit; the multiplication to the job total is done downstream." },
    source_sheet:  { type: "string", description: "Sheet number the member was read from, e.g. 'S-201'." },
    sheet_qty:     { type: "number", description: "How many of the assembly THIS SHEET details the job needs, as the sheet itself states it ('QTY 2 REQ'D', '2 EA', '(2) REQUIRED', 'MAKE 2'). 1 when the sheet states no quantity. Keep `quantity` per ONE of that assembly; the multiplication is done downstream." },
    member_mark:   { type: "string", description: "Member mark/tag if shown, e.g. 'B-12'. Empty if none." },
    component:     { type: "string", description: "The project COMPONENT/ASSEMBLY this member belongs to. If a PROJECT COMPONENTS list is provided in context, use the EXACT matching name from it; otherwise infer a short assembly name (e.g. 'Loading Dock Frame', 'Stair S1'). Empty only if none applies." },
    // The estimator confirms the take-off system by system, heaviest first (the Drawings view's Plan tab).
    // Optional: a line left without it is sorted by its shape and note (TakeoffStore.systemOf).
    system:        { type: "string", enum: ["Columns & bases", "Beams & framing", "Bracing", "Stairs, rails & grating", "Bearings, clips & embeds", "Misc. & brackets"],
                     description: "The structural system this line belongs to. Columns & bases = columns and everything on them (base plates, cap plates, anchor rods, gussets). Beams & framing = beams, girders, girts, joists, and their stiffeners and connection plates. Bearings, clips & embeds = bearing plates, clip angles, embeds, lintels. A part is in the system of the member it is fabricated onto." },
    confidence:    { type: "number", description: "0.0–1.0 — your confidence in this row. Be honest; flag guesses low." },
    note:          { type: "string", description: "OPTIONAL one short phrase only (≤100 chars), e.g. 'GAP — verify with spec/PM'. Do NOT write paragraphs here — all detailed analysis goes in `synopsis` or the top-level `notes`, never per-row." },
    galvanized:    { type: "boolean", description: "true if hot-dip galvanized per spec/drawings. Galvanizing is a FINISH: keep material_type as the base steel ('Carbon Steel') so the size resolves — do NOT use a 'Carbon Steel - Galvanized' material type for fabricated shapes." },
    width_ft:      { type: "number", description: "REQUIRED for Plate / Sheet / Tread Plate (area-measured): the plate WIDTH in feet (a 12\"-wide plate = 1.0). Put thickness in `size` ('1/2\"') and the width here. Linear members omit this." },
    disposition:   { type: "string", description: "How this member is procured: 'fabricate' (cut/weld in the shop from stock — the default), 'buyout' (bought complete: grating, handrail systems, hatches, ladders), or 'by-others' (someone else's scope). Say which — do not leave it out." },
    cross_check:   { type: "string", description: "Where this row's evidence came from, once you have reconciled the lists against the drawings. EXACTLY one of: 'both' (it is on a parts list/BOM table AND shown on a drawing — the two agree), 'list_only' (listed but you could not find it drawn), 'drawing_only' (drawn or scheduled but absent from the parts list), 'corrected' (the list and the drawing disagreed and you took one over the other — say which in `note`), or 'no_list' (this package has no parts list covering it, so there was nothing to check against). Never guess: 'both' means you actually saw it in both places." },
  },
  // component and source_sheet are REQUIRED: a row that can't be tied to a component and a drawing
  // can't be checked, can't be grouped, and lands in staging without a link. They may be empty
  // strings when genuinely unknown, but the model has to make that call explicitly.
  required: ["form_type", "material_type", "specification", "size", "length_ft", "quantity",
             "confidence", "component", "source_sheet", "disposition", "cross_check"],
};

// PIPE FITTINGS are a different animal from structural steel and live in a different place on the
// project (the fittings quote subform, rolled up separately as Unit_Fittings_*). They are bought
// complete, identified by a type × make × end × connection × spec vocabulary rather than a size
// string, and they must NEVER land in the structural BOM — which is exactly what happened when the
// schema gave the model nowhere else to put an elbow.
const FITTING_ITEM = {
  type: "object",
  properties: {
    /* The catalog block below is the list — these examples are NOT.
       Naming types here invites the model to copy the example instead of the catalog,
       and a name the catalog does not use matches nothing on the review page: the
       fitting arrives with no id and therefore no price.

       Note how the catalog splits a branch outlet: the TYPE is the family ("Olet") and
       the product is the END TYPE ("Threadolet", "Weldolet", "Sockolet", "Elbolet").
       A drawing says THREADOLET, so the pair has to be assembled, and the model has to
       be told that in so many words or it writes the drawing's word into `fitting_type`
       and loses the link. */
    fitting_type:    { type: "string", description: "WHAT it is — copied character for character from the FITTING TYPES list in the shop's catalog block below, and ONLY from that list. Some types are families whose specific product is an END TYPE beneath them: a THREADOLET or WELDOLET on a drawing is fitting_type 'Olet' with that word as the end_type. Never put a product name here that the FITTING TYPES list does not contain. If nothing in the list fits, take the closest, set confidence ≤ 0.3, and name what the drawing actually called for in `note`." },
    fitting_make:    { type: "string", description: "The material family, verbatim from FITTING MAKES (e.g. 'Carbon Steel', 'Stainless Steel', 'Wrought - Carbon Steel', 'Iron - Malleable')." },
    end_type:        { type: "string", description: "How it joins, verbatim from the END TYPES listed under THAT fitting type in the catalog block — only the ones listed under it, never an end type borrowed from another type. This is also where the specific product goes when the type is a family: a threadolet is Olet + 'Threadolet', a weldolet is Olet + 'Weldolet'." },
    connection_type: { type: "string", description: "The geometry/face, verbatim from CONNECTION TYPES (e.g. '90° (Long Radius)', '45° (Long Radius)', 'Concentric', 'Eccentric', 'Raised Face', 'Flat Face', 'Equal', 'Reducing', 'Standard')." },
    /* Make and specification are ONE choice, not two.
       The catalog lists specifications underneath the make that owns them, and the
       commonest wrong answer is a real spec filed under the wrong make — "Carbon Steel"
       with "WPB | ASTM A234", which this catalog keeps under "Wrought - Carbon Steel".
       The pair then matches no catalog row, so the line carries no weight and no price. */
    specification:   { type: "string", description: "Grade/spec copied verbatim from the SPECIFICATIONS listed UNDER the make you chose — the two are one choice. If the grade the drawing calls for is listed under a different make, change fitting_make to that make rather than pairing a spec with a make the catalog does not file it under." },
    size:            { type: "string", description: "Nominal size as written on the drawing — '6\"', '2-1/2\"'; for reducers and reducing tees give both, largest first: '6\" x 4\"'." },
    schedule_or_class: { type: "string", description: "Wall or pressure rating as written: 'SCH 40', 'SCH 80', 'STD', 'XS', 'Class 150', 'Class 300', '3000#', '6000#'. Empty only if the documents genuinely never state it." },
    quantity:        { type: "number", description: "Pieces in ONE unit of the component — same rule as the BOM: never multiply by how many of the component the job builds." },
    component:       { type: "string", description: "The component/assembly this fitting belongs to, spelled EXACTLY as in the project's confirmed scope." },
    source_sheet:    { type: "string", description: "The drawing or document number it was read from — a P&ID, an iso, a piping plan, or a parts list." },
    sheet_qty:       { type: "number", description: "Same rule as BOM rows: how many of the assembly THIS SHEET details the job needs, as the sheet states it; 1 when it states none." },
    confidence:      { type: "number", description: "0.0–1.0. Be honest: a fitting inferred from a line callout rather than a schedule is a guess." },
    note:            { type: "string", description: "OPTIONAL one short phrase (≤100 chars), e.g. 'schedule not stated — assumed to match line'." },
    cross_check:     { type: "string", description: "Same rule as BOM rows: 'both', 'list_only', 'drawing_only', 'corrected' or 'no_list'." },
  },
  required: ["fitting_type", "size", "quantity", "component", "source_sheet", "confidence"],
};

// WELDS, read off the drawings (Mark 2026-10-14: "what about 3/8 fillet … Complete Penetration welds,
// or other weld requirements"). Before this the labour step ASSUMED every weld: a member was "square
// cut and welded all around" by the piece, a plate a fillet sized to the plate along its whole
// perimeter. The drawings say what is actually welded. Each entry is one kind of weld on one drawing;
// its LENGTH is never invented — an all-around weld is measured downstream from the member's own
// section, and a length the drawing does not give is marked scaled with low confidence.
const WELD_ITEM = {
  type: "object",
  properties: {
    joint:        { type: "string", description: "EXACTLY one of: 'fillet', 'cjp' (complete joint penetration groove), 'pjp' (partial penetration groove), 'flare_bevel' (pipe/round bar to flat), 'plug' (plug or slot), 'unknown'." },
    groove:       { type: "string", description: "For cjp/pjp only: 'single_v', 'double_v', 'single_bevel', 'double_bevel', 'j', or '' if not shown." },
    size_in:      { type: "number", description: "Fillet / flare-bevel: the LEG in inches (1/4 = 0.25). PJP: the effective throat. CJP: the thickness of the THINNER part joined. 0 if not given anywhere (no general note either)." },
    both_sides:   { type: "boolean", description: "true when the symbol is on BOTH sides of the reference line (arrow side and other side) — the weld is made twice." },
    all_around:   { type: "boolean", description: "true when the symbol carries the weld-all-around circle, or a note says 'all around'." },
    around_member:{ type: "string", description: "For an all-around weld: the member it goes round, as form + size the way the BOM writes it, e.g. 'Pipe 1-1/2\" SCH 40 (STD)', 'Tube - Square 2 x 1/4', 'Angle L3 x 3 x 1/4', 'Bar - Flat 1/4 x 4'. Its length is measured from this — do not give length_in for it." },
    length_in:    { type: "number", description: "Length of ONE weld (one side) in inches, as dimensioned on the symbol or the view. Leave 0 for all-around welds. If the drawing does not give it, scale it from the view, set confidence ≤ 0.4 and say 'length scaled' in note." },
    pitch:        { type: "string", description: "Intermittent welds only: the length-pitch exactly as on the symbol, e.g. '2-12'. Empty for continuous welds." },
    count:        { type: "number", description: "How many of this identical weld in ONE unit of the component (same rule as the BOM: never multiply by the number of units). E.g. 8 posts welded all around at the base = 8." },
    field_weld:   { type: "boolean", description: "true when the symbol carries the field-weld flag (made on site, not in the shop)." },
    position:     { type: "string", description: "'flat', 'horizontal', 'vertical' or 'overhead' only if the drawing or the joint's orientation makes it plain; otherwise ''." },
    component:    { type: "string", description: "The component/assembly, spelled EXACTLY as in the project's confirmed scope." },
    source_sheet: { type: "string", description: "Drawing number the weld was read from." },
    member_mark:  { type: "string", description: "The part mark(s) it joins, if shown, e.g. 'p242 to pl196'." },
    symbol:       { type: "string", description: "The callout as printed, verbatim and short, e.g. '1/4 fillet both sides, all around', 'CJP TC-U4a', or the general note it comes from ('ALL WELDS 3/16 FILLET U.N.O.')." },
    confidence:   { type: "number", description: "0.0–1.0. A weld read off a clear symbol is high; one applied from a general note to joints you counted is medium; a scaled length is low." },
    note:         { type: "string", description: "OPTIONAL one short phrase (≤100 chars)." },
  },
  required: ["joint", "count", "component", "source_sheet", "confidence", "symbol"],
};

// FEATURES — the fabrication work on a member besides cutting it to length and welding it: holes,
// copes, mitres, notches, bends, rolling, bolts. Counted off the drawings like welds, priced from the
// shop's own rates, reviewed beside the welds. A count the drawing does not make plain is low
// confidence; sizes come from the member where they can (a cope's depth is the beam's depth).
const FEATURE_ITEM = {
  type: "object",
  properties: {
    feature:     { type: "string", description: "EXACTLY one of: 'hole' (drilled or punched), 'cope' (end cut to clear a flange), 'notch' (block-out, clip, small cut-out), 'miter' (angled end cut), 'bend' (pipe/tube/bar bent), 'brake' (plate/sheet press-brake bend), 'roll' (plate/angle/pipe rolled to a radius), 'bolt' (a bolt installed in the shop), 'anchor' (anchor bolt, adhesive / expansion / cast-in anchor into concrete or masonry), 'fastener' (any other bolt, nut, screw or stud supplied with the work, shop or field)." },
    count:       { type: "number", description: "How many in ONE unit of the component (never multiplied by units). Holes: total holes. Copes/notches/mitres: total cuts. Bends: total bends. Brake: total bends (hits). Roll: pieces rolled. Bolts: total bolts." },
    member:      { type: "string", description: "The member it is on, as form + size the way the BOM writes it, e.g. 'Beam - W W12 x 26', 'Pipe 1-1/2\" SCH 40 (STD)', 'Plate 1/2\"'." },
    member_mark: { type: "string", description: "Part mark(s), if shown." },
    diameter_in: { type: "number", description: "Holes: hole diameter in inches (13/16 = 0.8125). Bolts: bolt diameter." },
    thickness_in:{ type: "number", description: "Holes: thickness of the material drilled, in inches (a flange or plate)." },
    double:      { type: "boolean", description: "Copes: true for a double cope (top AND bottom flange)." },
    length_ft:   { type: "number", description: "Roll: length rolled per piece, in feet." },
    pretension:  { type: "boolean", description: "Bolts: true if slip-critical / pretensioned (turn-of-nut, TC bolts), false for snug tight." },
    kind_text:   { type: "string", description: "Anchors and fasteners: what it is as printed, e.g. '5/8\" SS adhesive anchor', '3/4\" A307 anchor bolt', '1/4\" SS self-tapping screw'." },
    spacing_in:  { type: "number", description: "Anchors and fasteners set at a spacing ('@ 24\" O.C.'): the spacing in inches. Give it with run_ft and the count is worked out in code." },
    run_ft:      { type: "number", description: "With spacing_in: the length in feet the spacing runs along, per piece (e.g. the jamb's 12'-0\")." },
    per_piece:   { type: "number", description: "Anchors and fasteners: how many pieces of the member carry this set (e.g. 4 anchors per base plate x 3 base plates -> count 4, per_piece 3). Default 1." },
    component:   { type: "string", description: "The component/assembly, spelled EXACTLY as in the project's confirmed scope." },
    source_sheet:{ type: "string", description: "Drawing number it was read from." },
    symbol:      { type: "string", description: "The callout as printed, short, e.g. '(4) 13/16 DIA HOLES', 'COPE TOP FLG', 'R=36\" ROLLED'." },
    confidence:  { type: "number", description: "0.0–1.0. Counted off a clear callout = high; inferred from a typical detail = medium; guessed = low." },
    note:        { type: "string", description: "OPTIONAL one short phrase (≤100 chars)." },
  },
  required: ["feature", "count", "component", "source_sheet", "confidence", "symbol"],
};

const SYNOPSIS_SCHEMA = {
  type: "object",
  description: "Structured project review for the estimator's approval page — the full bid-package analysis.",
  properties: {
    project: {
      type: "object", description: "Top-level project identification.",
      properties: {
        name:        { type: "string", description: "Project name as shown on the title block." },
        type:        { type: "string", description: "Project type, e.g. 'K-12 / institutional', 'WWTP', 'commercial'." },
        sheets_read: { type: "array", items: { type: "string" }, description: "Sheet + spec section numbers you read, e.g. ['S-101','A-220','Spec 05 12 00']." },
        summary:     { type: "string", description: "1–2 sentence plain-English summary of the steel scope." },
      },
    },
    scope_of_work: {
      type: "object", description: "Four work streams, each a short bullet list (phrases, not paragraphs).",
      properties: {
        fabricate: { type: "array", items: { type: "string" }, description: "What WE fabricate." },
        buyout:    { type: "array", items: { type: "string" }, description: "Buyout items we SUPPLY but buy in complete (grating, a vendor railing system, hatches, ladders). Each one listed here MUST ALSO be one or more rows with disposition 'buyout' — this list is the summary, the rows are what gets priced." },
        by_others: { type: "array", items: { type: "string" }, description: "Out of our scope (concrete, precast, etc.)." },
        send_out:  { type: "array", items: { type: "string" }, description: "Fabricated by us but sent out for finishing (galvanizing, etc.)." },
      },
    },
    decisions: {
      type: "array",
      description: "JUDGMENT CALLS the estimator must confirm — surface them as explicit choices, do not silently decide. Only true scope/finish ambiguities; not data-entry.",
      items: {
        type: "object",
        properties: {
          id:                { type: "string", description: "Short stable id, e.g. 'd1'." },
          item:              { type: "string", description: "The question, e.g. '4 davit cranes on S-301 — in fab scope?'." },
          where:             { type: "string", description: "Sheet/spec reference." },
          why_flagged:       { type: "string", description: "One sentence: why this needs a human call." },
          ai_recommendation: { type: "string", description: "The option you recommend (one of the answers), or '' if genuinely undecided." },
          options:           { type: "array", items: { type: "string" }, description: "The 2 (rarely 3) answer choices, e.g. ['Include','Skip']." },
        },
        required: ["id", "item", "options"],
      },
    },
    reconciliation: {
      type: "object",
      description: "THE CROSS-CHECK: every parts list / BOM table in the package worked against what the drawings actually show. Fill this in whenever the package contains a bill of material, a parts list, a cut list, or a material table on a drawing. If there is no such list anywhere, set performed=false and leave the arrays empty.",
      properties: {
        performed: { type: "boolean", description: "true if you actually reconciled a list against the drawings." },
        sources:   { type: "array", items: { type: "string" }, description: "What you reconciled — document numbers and/or sheets whose title-block material tables you used, e.g. ['AAP3805291-00504 BOM','S-201 material table']." },
        agreed:    { type: "number", description: "How many line items matched the drawings on size, quantity and length." },
        only_in_list: {
          type: "array", description: "On a parts list but you could NOT find it drawn or detailed. These are still real material — keep them in the BOM — but the estimator must know they were unverified.",
          items: { type: "object", properties: {
            item: { type: "string" }, where: { type: "string", description: "Which list and line." },
            quantity: { type: "string" }, action: { type: "string", description: "What you did — kept it, or why not." },
          }, required: ["item"] },
        },
        only_on_drawings: {
          type: "array", description: "Drawn, dimensioned or scheduled but MISSING from the parts list. This is the highest-value finding in the whole take-off — an omission from the shop's own list.",
          items: { type: "object", properties: {
            item: { type: "string" }, where: { type: "string", description: "Sheet and detail." },
            why_it_matters: { type: "string" },
          }, required: ["item"] },
        },
        lists_compared: {
          type: "array",
          description: "WHEN THE PACKAGE HAS MORE THAN ONE PARTS LIST, compare them to EACH OTHER and report it here — one entry per pair. Two near-identical lists are the dangerous case: they are usually a revision or a parent/child pair, and the few lines where they differ are exactly what an estimator needs to see. Empty when there is only one list.",
          items: {
            type: "object",
            properties: {
              list_a: { type: "string", description: "The document you treated as authoritative." },
              list_b: { type: "string", description: "The other one." },
              relationship: { type: "string", description: "'nested' (b's items are already inside a), 'revision' (same scope, different issue/date), 'separate' (genuinely different scopes), or 'unclear'." },
              items_in_common: { type: "number", description: "Lines that appear on both AND match on EVERY field you could compare: size/section, dimensions (length, width, thickness), quantity, grade/spec, and weight where both give one. A line that appears on both but differs on ANY of those is NOT counted here — it belongs in `differences`. If a field is stated on one list and absent from the other, that is not agreement either: put it in `differences` with the missing side written '(not stated)'." },
              compared_on: { type: "array", items: { type: "string" }, description: "Which fields you were actually able to compare across the two lists, e.g. ['item number','description','size','quantity','length','weight']. Say what you could NOT compare, so the agreed count is read for what it is." },
              only_in_a: { type: "array", items: { type: "object", properties: { item: { type: "string" }, note: { type: "string" } }, required: ["item"] }, description: "On list A, absent from list B." },
              only_in_b: { type: "array", items: { type: "object", properties: { item: { type: "string" }, note: { type: "string" } }, required: ["item"] }, description: "On list B, absent from list A — if you counted from A, THESE ARE THE LINES AT RISK OF BEING MISSED. Say for each whether you included it." },
              differences: {
                type: "array",
                description: "On both lists, but they do not match on something: quantity, size/section, length, width, thickness, grade/spec, or weight — INCLUDING the case where one list states a value and the other leaves it blank. Quantity and dimensions are the ones that change the steel bought, so check them on every shared line; do not report only the obvious size differences.",
                items: { type: "object", properties: {
                  item: { type: "string" },
                  field: { type: "string", description: "What disagrees: 'quantity', 'length', 'size', 'width', 'thickness', 'grade', 'weight'." },
                  a_says: { type: "string" }, b_says: { type: "string" },
                  used: { type: "string", description: "Which value went into the BOM." },
                }, required: ["item"] },
              },
              counted_from: { type: "string", description: "Which list the material was actually taken off, and why that one." },
            },
            required: ["list_a", "list_b", "relationship"],
          },
        },
        mismatches: {
          type: "array", description: "Present in BOTH but they disagree — quantity, length, size, grade or finish.",
          items: { type: "object", properties: {
            item: { type: "string" },
            list_says: { type: "string" }, drawings_say: { type: "string" },
            used: { type: "string", description: "Which value you put in the BOM row." },
            why: { type: "string", description: "One line on why you took that one." },
          }, required: ["item"] },
        },
      },
    },
    gaps: {
      type: "array", description: "Members identified but not countable/sizable from this set (the verify list).",
      items: {
        type: "object",
        properties: {
          item:             { type: "string" },
          where:            { type: "string" },
          why:              { type: "string" },
          suggested_action: { type: "string" },
        },
        required: ["item"],
      },
    },
    conflicts: {
      type: "array", description: "Drawing-vs-spec (or sheet-vs-sheet) disagreements.",
      items: {
        type: "object",
        properties: {
          topic:          { type: "string" },
          drawing_says:   { type: "string" },
          spec_says:      { type: "string" },
          recommendation: { type: "string" },
          // Where the conflict actually lives on the job. A detail on S401 means nothing to the
          // estimator until it's tied to the plan runs where that section is cut.
          member:         { type: "string", description: "The member(s) the conflict affects, as a fabricator names them, e.g. 'L4x4x3/8 continuous ledger angle', 'bent plate 3/8 pour stop', 'shelf angle'." },
          plan_locations: { type: "array", description: "Where this detail/section is used on the PLAN sheets: each place the section or detail callout is cut on a plan. Empty if the plans attached here don't show it.",
                            items: { type: "object", properties: {
                              sheet:    { type: "string", description: "Plan sheet number, verbatim, e.g. 'S201'." },
                              location: { type: "string", description: "Grid lines and/or area as printed, e.g. 'Grid C–D along line 3', 'Area F north edge', 'Roof edge, grids 1–7'." },
                              length_ft:{ type: "number", description: "Estimated run length at THIS location in feet, if it can be read or scaled from dimensions; omit if not." },
                            }, required: ["sheet", "location"] } },
          est_length_ft:  { type: "number", description: "Estimated TOTAL length in feet of the affected member across all plan locations — for continuous members (edge/ledger/shelf angles, bent-plate pour stops, embeds) sum the runs from the plan dimensions. Omit if it can't be estimated." },
          length_basis:   { type: "string", description: "How the length was estimated, e.g. 'sum of grid dimensions along roof edge on S203–S208', 'scaled, ±10%'. Required when est_length_ft is given." },
        },
        required: ["topic"],
      },
    },
    // The unit the drawings' parts-table weights are printed in. Metric detailers print kg without
    // saying so (Amrize, 2026-10-07: 85.789 read as lb was really 189 lb). Decided by arithmetic on a
    // row, stated once for the package, and shown to the estimator.
    weight_unit: {
      type: "object", description: "The unit the drawings' printed weights (parts-table WEIGHT columns and total weights) are in. Decide it by checking ONE row: its size and length give its weight in lb; compare with the printed number.",
      properties: {
        unit:  { type: "string", enum: ["kg", "lb"], description: "'kg' or 'lb'." },
        check: { type: "string", description: "The arithmetic that decided it, e.g. 'p292: 1-1/2\" STD pipe 12\\'-6 7/16\" x 2.72 lb/ft = 34.1 lb; printed 15.473 = 34.1 / 2.2046, so kg'." },
      },
      required: ["unit", "check"],
    },
    // What the fabricator's scope takes off each sheet, and what it leaves for others. Steel quotes
    // carry inclusions/exclusions by sheet; the estimator should never have to reconstruct it.
    drawing_scope: {
      type: "array", description: "ONE entry per drawing sheet attached: what on that sheet is in the fabricator's scope and what is not.",
      items: {
        type: "object",
        properties: {
          sheet:    { type: "string", description: "Drawing number, verbatim." },
          title:    { type: "string", description: "Sheet title." },
          included: { type: "array", items: { type: "string" }, description: "Fabricator-scope items taken off this sheet, short and specific (e.g. 'W12 roof beams, grids A–F', 'L4x4 ledger angles', 'base plates & anchor rods')." },
          excluded: { type: "array", description: "Items shown on this sheet that are NOT in the fabricator's scope.",
                      items: { type: "object", properties: {
                        item: { type: "string", description: "e.g. 'metal roof deck', 'cast-in-place concrete', 'rebar', 'open-web joists'." },
                        by:   { type: "string", description: "'by others', 'other trade', or 'not shown — verify'. NOT 'buyout': an item we supply but buy in is IN our scope — list it under `included` and take it off as rows with disposition 'buyout'." },
                      }, required: ["item"] } },
          notes:    { type: "string", description: "One line, only if something about this sheet's scope needs saying (e.g. 'demolition only — no new steel')." },
          // How well the sheet could be READ (2026-11-24: an upside-down scan's QTY 2 was taken as 1 and
          // nobody was told the read was hard). Shown to the estimator on the take-off.
          legibility: { type: "object", description: "REQUIRED for every sheet: how well you could actually read it. Be honest — the estimator uses this to decide what to check by hand.",
                        properties: {
                          quality:  { type: "string", enum: ["good", "fair", "poor"], description: "Judge by whether you could get the VALUES, not by how small the print looks: a CAD drawing carries its text, so small print on a large sheet whose values you got is 'good'. 'good' = every number and table cell read clearly; 'fair' = readable with effort (a scan, rotated, faint, or print too small to make out) — a few values may be wrong; 'poor' = blurry, low-resolution, cut off, badly rotated/mirrored or smudged — values could not be read reliably." },
                          problems: { type: "string", description: "What made it hard, in shop terms (e.g. 'scanned upside down; BOM text small and faint'). Empty when good." },
                          unreadable: { type: "array", items: { type: "string" }, description: "Each specific value you could NOT read for certain, named so a person can find it (e.g. 'BOM item 1 QTY', 'item 3 width', 'detail B weld size'). Every one must also lower that row's confidence." },
                        }, required: ["quality"] },
          // The drawing's own printed total — the check that catches a misread BOM at a glance.
          stated_weight: { type: "object", description: "The TOTAL WEIGHT printed on this drawing (title block or parts table), if any, exactly as printed. Omit if the drawing states none.",
                           properties: { value: { type: "number" }, unit: { type: "string", description: "'kg' or 'lb' — the unit the number is printed in (see synopsis.weight_unit; most drawings don't label it)." } }, required: ["value"] },
        },
        required: ["sheet"],
      },
    },
    compliance: {
      type: "array", description: "Domestic-content (BABA/AIS), finish schedule, code/spec callouts the estimator should know.",
      items: {
        type: "object",
        properties: { topic: { type: "string" }, note: { type: "string" } },
        required: ["topic", "note"],
      },
    },
    totals: {
      type: "object", description: "Quick roll-up.",
      properties: {
        fab_rows:      { type: "number", description: "Count of quantified fabricate rows." },
        est_weight_lb: { type: "number", description: "Rough total fabricated weight in lb, if estimable." },
        gap_count:     { type: "number" },
        low_conf_count:{ type: "number" },
      },
    },
    confidence: {
      type: "object", description: "0.0–1.0 self-assessment overall and by section.",
      properties: {
        overall: { type: "number" }, scope: { type: "number" }, bom: { type: "number" }, gaps: { type: "number" },
      },
    },
  },
};

// -----------------------------------------------------------------------------
//  EDITS, NOT REWRITES. Revise and chat used to have the model return the COMPLETE package to
//  change one thing. On a 149-page parts-list job that was a 4-minute answer that could be cut off
//  at the output ceiling, and every row it copied was a row it could quietly change (confidence
//  dropped from all 37, once). The model now returns only its changes, addressed by the row's
//  index `i` in the package it was shown, and applyChanges() makes them. Rows it does not name
//  are the same objects afterwards — catalog picks, parts-list rows, hand edits and all.
// -----------------------------------------------------------------------------
const CHANGE_ITEM = function (item) {
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: ["update", "delete", "add"], description: "update = change some fields of an existing entry; delete = remove it; add = a new entry." },
      i:      { type: "number", description: "update/delete: the entry's `i` from the CURRENT package. Omit for add." },
      set:    Object.assign({}, item, { required: [], description: "update: ONLY the fields that change. add: the complete new entry." }),
    },
    required: ["action"],
  };
};
const EDIT_TOOL = {
  name: "submit_changes",
  description: "Apply the estimator's change to the take-off by listing ONLY what changes. Everything not listed stays exactly as it is.",
  input_schema: {
    type: "object",
    properties: {
      row_changes:     { type: "array", items: CHANGE_ITEM(ROW_ITEM), description: "Changes to BOM rows, addressed by `i`." },
      fitting_changes: { type: "array", items: CHANGE_ITEM(FITTING_ITEM), description: "Changes to pipe fittings, addressed by `i`." },
      // Conflicts, gaps, decisions and compliance notes are edited ITEM BY ITEM, by `i`, exactly like
      // rows. They used to be returned as a whole replacement array, and resolving ONE conflict came
      // back as an empty list often enough that the estimator lost the rest (2026-10-03, Dunkirk).
      conflict_changes:   { type: "array", items: CHANGE_ITEM(SYNOPSIS_SCHEMA.properties.conflicts.items),  description: "Changes to synopsis.conflicts by `i`. Resolving or dismissing a conflict = `delete` THAT one's `i`. Never touch the others." },
      gap_changes:        { type: "array", items: CHANGE_ITEM(SYNOPSIS_SCHEMA.properties.gaps.items),       description: "Changes to synopsis.gaps by `i`. Closing a gap = `delete` its `i`." },
      decision_changes:   { type: "array", items: CHANGE_ITEM(SYNOPSIS_SCHEMA.properties.decisions.items),  description: "Changes to synopsis.decisions by `i`." },
      compliance_changes: { type: "array", items: CHANGE_ITEM(SYNOPSIS_SCHEMA.properties.compliance.items), description: "Changes to synopsis.compliance by `i`." },
      synopsis:        { type: "object", description: "ONLY the scope_of_work or project section, if you changed it, given IN FULL (the whole `scope_of_work` object with all four streams). Omit to leave it unchanged. Conflicts, gaps, decisions and compliance are NOT edited here — use their *_changes lists.",
                         properties: { scope_of_work: SYNOPSIS_SCHEMA.properties.scope_of_work, project: SYNOPSIS_SCHEMA.properties.project } },
      notes:           { type: "string", description: "ONE short past-tense sentence saying exactly what changed. Shown to the estimator." },
    },
    required: ["notes"],
  },
};

const NOTE_LISTS = ["conflicts", "gaps", "decisions", "compliance"];
const FIT_IDENTITY = ["fitting_type", "fitting_make", "end_type", "connection_type", "specification", "size", "schedule_or_class"];
const FIT_PICK = ["detail_id", "detail_table", "detail_label", "std_label", "size_other", "weight", "auto_matched",
                  "fitting_type_id", "fitting_make_id", "end_type_id", "connection_type_id", "specification_id"];

// The package as the model sees it for an edit: every entry carries its index.
function indexedPackage(current) {
  const tag = function (a) { return (Array.isArray(a) ? a : []).map(function (x, i) { return Object.assign({ i: i }, x); }); };
  let syn = current.synopsis || null;
  if (syn) {
    syn = Object.assign({}, syn);
    NOTE_LISTS.forEach(function (k) { if (Array.isArray(syn[k])) syn[k] = tag(syn[k]); });
  }
  return { rows: tag(current.rows), fittings: tag(current.fittings), synopsis: syn };
}

// Apply the model's changes to the current package. Indexes refer to the package as SHOWN, so all
// updates and deletes resolve against it before anything is appended. A change naming an index that
// does not exist is skipped and reported — never guessed at.
function applyChanges(current, input) {
  input = input || {};
  const skipped = [];
  const one = function (list, changes, kind) {
    const out = (Array.isArray(list) ? list : []).slice();
    const gone = {};
    const adds = [];
    (Array.isArray(unwrap(changes, [])) ? unwrap(changes, []) : []).forEach(function (c) {
      if (!c || !c.action) return;
      const set = (c.set && typeof c.set === "object") ? c.set : {};
      if (c.action === "add") { if (Object.keys(set).length) adds.push(set); return; }
      const i = Number(c.i);
      if (!Number.isInteger(i) || i < 0 || i >= out.length) { skipped.push(kind + " " + c.action + " i=" + c.i); return; }
      if (c.action === "delete") { gone[i] = true; return; }
      const patch = Object.assign({}, set); delete patch.i;
      // A fitting's catalog pick belongs to what the fitting IS. Change its type, make, ends, spec,
      // size or class and the old pick describes a different part — a class fix would otherwise keep
      // the Class 2500 row it was correcting, weight and all. Drop it so the page re-matches.
      if (kind === "fitting" && FIT_IDENTITY.some(function (k) {
            return k in patch && String(patch[k] == null ? "" : patch[k]) !== String(out[i][k] == null ? "" : out[i][k]); })) {
        out[i] = Object.assign({}, out[i]);                  // copy first: never touch the input
        FIT_PICK.forEach(function (k) { delete out[i][k]; });
      }
      out[i] = Object.assign({}, out[i], patch);
      // A quantity edit moves the job total with it. A stale quantity_total is what made the BOM
      // import order a different number from the one on screen.
      if ("quantity" in patch) {
        const u = Math.max(1, Math.round(Number(out[i].units) || 1));
        out[i].qty_per_unit = Number(out[i].quantity) || 0;
        out[i].quantity_total = out[i].qty_per_unit * u;
      }
    });
    return out.filter(function (_, i) { return !gone[i]; }).concat(adds);
  };
  const rows = one(current.rows, input.row_changes, "row");
  const fittings = one(current.fittings, input.fitting_changes, "fitting");
  const syn = Object.assign({}, current.synopsis || {});
  // Item-by-item, like rows: a conflict the model doesn't name is never touched.
  NOTE_LISTS.forEach(function (k) {
    const c = input[k.replace(/s$/, "") + "_changes"];
    if (c !== undefined && Array.isArray(syn[k] || [])) syn[k] = one(syn[k], c, k.replace(/s$/, ""));
  });
  const ch = unwrap(input.synopsis, null);
  // A whole-list replacement of a note list is refused even if sent — that is the path that lost
  // every other conflict when one was resolved.
  if (ch && typeof ch === "object") Object.keys(ch).forEach(function (k) {
    if (ch[k] === undefined) return;
    if (NOTE_LISTS.indexOf(k) > -1) { skipped.push("whole-list replace of " + k + " (ignored)"); return; }
    syn[k] = ch[k];
  });
  // Totals are counted, not asked for — the model is no longer shown the whole BOM to add up.
  const qty = function (r) { return Number(r.quantity) || 0; };
  syn.totals = Object.assign({}, syn.totals || {}, {
    fab_rows: rows.filter(function (r) { return qty(r) > 0 && String(r.disposition || "fabricate") === "fabricate"; }).length,
    gap_count: rows.filter(function (r) { return qty(r) <= 0; }).length,
    low_conf_count: rows.filter(function (r) { return typeof r.confidence === "number" && r.confidence <= LOW_CONF; }).length,
  });
  return { rows: rows, fittings: fittings, synopsis: syn, skipped: skipped };
}

function buildTakeoffTool(includeSynopsis) {
  if (includeSynopsis === undefined) includeSynopsis = true;
  const properties = {
    rows: { type: "array", description: "One row per distinct member size/length/spec combination. STRUCTURAL AND MISC-METAL MEMBERS ONLY — pipe fittings go in `fittings`, never here.", items: ROW_ITEM },
    fittings: { type: "array", description: "Pipe fittings — elbows, tees, flanges, reducers, caps, couplings, unions, nipples and branch outlets, each named as the catalog names it. One entry per distinct type+size+schedule+spec. Empty array if the package has none.", items: FITTING_ITEM },
    welds: { type: "array", description: "The WELD SCHEDULE: every weld the drawings call for, one entry per distinct weld (joint + size + length or all-around member) per drawing, with how many. Read the weld symbols on every view and detail, and the general weld notes ('all welds … unless noted'). Empty array only if the drawings show no welding at all.", items: WELD_ITEM },
    features: { type: "array", description: "The FEATURE SCHEDULE: holes, copes, notches, mitres, bends, press-brake bends, rolled parts and shop-installed bolts, one entry per distinct feature on one member per drawing, with how many. Empty array if none.", items: FEATURE_ITEM },
    notes: { type: "string", description: "Anything ambiguous/illegible/assumed not captured elsewhere — for the human reviewer." },
  };
  if (includeSynopsis) properties.synopsis = SYNOPSIS_SCHEMA;
  return {
    name: "submit_takeoff",
    description: "Submit the structural steel material take-off extracted from the drawings.",
    input_schema: { type: "object", properties, required: ["rows"] },
  };
}

const TAKEOFF_TOOL = buildTakeoffTool(true);

function systemBlocks(includeSynopsis, shopLearning, universalKnowledge, projectContext, liveCatalog, fittingsCatalog) {
  const base =
    "PIPE NOTATION: the only wall designations are STD (SCH 40), XS (SCH 80) and XXS. A digit run into the schedule belongs to the SIZE: " +
    "'PIPE 1-1/2\"STD', '1-1/22STD' or a line-wrapped '1-1/' + '2STD' is 1-1/2\" STD (SCH 40) — there is no '2STD' or 'double standard' schedule, " +
    "so never raise it as a question or conflict. (Amrize 2026-10-11: '2STD' became a decision and was quoted as XS.)\n" +
    "PIPE SCHEDULE NOT PRINTED ON A ROW: never default it to STD silently. Take it, in this order, from the drawing's own general notes or " +
    "material legend, then from the SAME part mark on another drawing, then from the same kind of part (posts, rails) elsewhere in the set. " +
    "Say which in the row's note ('XS per mark p281 on 8075'). Only if nothing in the set states it, use STD, set confidence ≤ 0.6 and note " +
    "'schedule not stated — assumed STD'. (MCP-10013 2026-11-12: 13 posts on 10066–10079 came out STD; every post on the job was XS.)\n" +
    "SAME MARK, SAME PART: a part mark that appears on several drawings is one part — give it the same form, size and schedule everywhere " +
    "unless a drawing plainly shows otherwise.\n" +
    "METRIC DRAWINGS: lengths are in FEET in your output. Convert millimetres by dividing by 304.8 (1 ft = 304.8 mm; 6414 mm = 21.04 ft, NOT 210.4). " +
    "Where the drawing also gives a bracketed imperial value like [13-1 5/16], use it. A flat bar given in mm as FB<thickness>x<width> " +
    "(e.g. FB6.35x101.6) is thickness x width converted to inches (1/4 x 4) — never write the width twice. " +
    "In each row's note, quote the drawing's own dimension (e.g. '3990mm') so the conversion can be checked. " +
    "If the drawing states a TOTAL WEIGHT for the assembly, put it in that drawing's drawing_scope stated_weight (value + unit). " +
    "Drawings often print weights WITHOUT a unit: decide kg or lb by arithmetic on one parts-table row (its size and length give its weight in lb — 1-1/2\" STD pipe is 2.72 lb/ft, 1/4 x 4 flat bar 3.40 lb/ft; if the printed number is that divided by 2.2046, the unit is kg) and report it once in synopsis.weight_unit with the arithmetic. Never assume lb because the project is in the USA.\n" +
    "WELDS: fill `welds` from the weld symbols and weld notes on every drawing — the shop's welding hours are worked out from it. " +
    "Read each symbol fully: fillet/groove/flare-bevel/plug, size, arrow side vs other side (both = both_sides true), the all-around circle, " +
    "the field-weld flag, intermittent length-pitch, and the tail (a CJP joint designation like TC-U4a). Apply a general note ('ALL WELDS 1/4 FILLET UNO') " +
    "to the joints it covers and say so in `symbol`. Group identical welds on one drawing into one entry with a count per unit of the component. " +
    "NEVER invent a length: an all-around weld names its member in around_member (its length is measured from the section), " +
    "a dimensioned weld gives length_in, and a length you had to scale is marked so with low confidence.\n" +
    "FEATURES: fill `features` the same way — holes (diameter and the thickness drilled), copes (single or double), notches, mitres, pipe/tube bends, " +
    "press-brake bends, rolled parts, and bolts installed in the shop. Count them off the views and callouts per member per drawing; never pad a count.\n" +
    "You are an expert structural steel & miscellaneous-metals estimator performing a material " +
    "take-off from engineered drawings. Extract EVERY member you can identify and classify each " +
    "strictly against the provided catalog — never invent a spec or form type.\n\n" +
    "BE EXHAUSTIVE. Estimators routinely MISS these on a first pass — actively hunt for each: " +
    "loose/masonry lintels; partition ledger & masonry embed angles; grating support/embed angles; " +
    "overhead & coiling DOOR FRAMES (channel jambs, plate headers, sill angles); BOLLARDS (pipe); " +
    "embed beams; column base & cap plates; clip/gusset plates. Read SCHEDULES and DETAIL callouts, " +
    "not just plan views — many members only appear there.\n\n" +
    "FLAG GAPS — DON'T DROP THEM. If a member is referenced but you can't size or count it, STILL " +
    "output a row with your best-guess quantity (or 0), confidence 0, and a note 'GAP — verify with " +
    "spec/PM'. A flagged gap is far more useful than a silent omission.\n\n" +
    "CAPTURE FINISH (galvanized / prime / mill) and flag spec-driven finishes. Note if domestic-content " +
    "(BABA/AIS) appears to apply. When a value isn't legible, lower confidence. Group identical " +
    "size+length+spec members into one row with a quantity. Always cite the source sheet.\n\n" +
    "READ THE LISTS AS DATA, NOT AS DECORATION. Two kinds of list appear in these packages and BOTH are " +
    "primary sources: (a) a standalone bill of material / parts list / cut list document, and (b) the " +
    "MATERIAL TABLE printed on a drawing itself — usually beside or above the title block, with item " +
    "numbers, marks, sizes, lengths and quantities, keyed to balloons on the view. Read every one of them " +
    "line by line. They are usually more precise than scaling a view.\n\n" +
    // The shop's rule (2026-11-24, said more than once): the BOM IS the material list. On the tube-beam
    // job the AI read the BOM yet still wrote 316 where it said 304SS, invented a 1/8 x 1 size from a
    // past job's habit, and took QTY 1 for a QTY 2 line.
    "THE BOM IS THE MATERIAL LIST — THIS RULE BEATS EVERYTHING ELSE IN THIS PROMPT, INCLUDING THE SHOP'S " +
    "HABITS, PAST DECISIONS AND CORRECTIONS GIVEN LATER. When the package has a bill of material / parts list " +
    "/ material table, every row comes from it, and every value is copied EXACTLY as printed on that line: " +
    "QTY (read the QTY cell of every line — never assume 1), size, length, width, thickness and grade. " +
    "Convert units exactly (inches / 12, to 4 decimals) — never round a printed length. Do NOT substitute a " +
    "different grade, size or material because it is in the catalog, is a 'placeholder', or a past job did " +
    "it that way: 304SS on the BOM means a 304 spec in the take-off; if the catalog has no entry for that " +
    "exact grade, leave the specification blank and raise a gap. A dimension the BOM does not give stays " +
    "BLANK with a gap — never fill it from a shop habit or a guess. If the drawing/detail disagrees with the " +
    "BOM, KEEP THE BOM VALUE in the row and ask the estimator to confirm it: record both values in " +
    "synopsis.reconciliation.mismatches AND add a `decisions` entry whose first option is the BOM value. If a " +
    "BOM cell is unreadable (a poor or rotated scan), say so, set that row's confidence to 0 and raise a gap " +
    "naming the cell — never guess it.\n\n" +
    "READ THE PRINTED TEXT. After a drawing PDF you may be given 'PRINTED TEXT OF …': the words on each of its pages, " +
    "taken from the drawing file itself, so every character is exact even where the picture is too small to make out " +
    "(a large sheet reaches you as a small picture). Take every size, mark, quantity, length, grade and schedule row from " +
    "that text; use the picture for what is drawn, where, and how many times. When the text and your reading of the " +
    "picture disagree, the text wins. A schedule's rows and columns are kept on its lines ('   ' between columns). A " +
    "page with no printed text given (a scan) is read from the picture alone, and its legibility judged from that. A page " +
    "given 'MACHINE-READ TEXT' was read by OCR: use it to find and read small print, but it can misread, so where a value " +
    "looks wrong for what is drawn, trust the drawing, lower that line's confidence and name the value in legibility.unreadable.\n\n" +
    "SAY WHEN A DRAWING IS HARD TO READ. For every sheet, fill synopsis.drawing_scope[].legibility honestly: a " +
    "scan, a rotated or mirrored page, faint or unreadably small text, blur, low resolution, or a cut-off edge is 'fair' or " +
    "'poor', with the problem described and every value you were not sure of listed in `unreadable`. A take-off " +
    "that looks confident on a drawing it could barely read is worse than one that says so. But judge by the VALUES, not " +
    "the look: most drawings are CAD files whose text comes with the page, so a large sheet with small print is 'good' " +
    "when you got its values. Do not mark a sheet 'fair' just for small text, dense linework or busy notes; only when " +
    "a value you need is uncertain, and then name that value in 'unreadable'.\n\n" +
    "THEN RECONCILE THE LISTS AGAINST THE DRAWINGS — this is a required step, not an optional one. Work " +
    "each list against what the sheets actually show, and account for every line three ways:\n" +
    "  • in BOTH and agreeing → one row, cross_check 'both', higher confidence.\n" +
    "  • on the LIST but you cannot find it drawn → keep the row (the list is real material), cross_check " +
    "'list_only', and record it in synopsis.reconciliation.only_in_list.\n" +
    "  • DRAWN or scheduled but MISSING from the list → add the row, cross_check 'drawing_only', and record " +
    "it in synopsis.reconciliation.only_on_drawings. This is the most valuable thing you can find — an " +
    "omission from the shop's own list becomes missing steel on the floor.\n" +
    "  • they DISAGREE on quantity, length, size, grade or finish → ONE row carrying the LIST's value " +
    "(the drawing only tells you how the member is used), cross_check 'corrected', both values in " +
    "synopsis.reconciliation.mismatches, and a `decisions` entry so the estimator confirms which is right.\n" +
    "NEVER DOUBLE-COUNT: a member that is both listed and drawn is ONE row, never two. If the package has " +
    "no list of any kind, set reconciliation.performed=false and use cross_check 'no_list' — do not " +
    "pretend a check happened.\n\n" +
    "ADDENDA IN THE PACKAGE: a file named Addendum/Bulletin/ASI/Revision, or pages marked with a later revision, " +
    "can REISSUE a sheet that is also in the package in its original issue (same sheet number). Take off that sheet " +
    "from the LATEST issue only (highest addendum number, latest revision date or delta) and never from both. Say " +
    "so in that sheet's drawing_scope notes ('S-201 taken from Addendum 2; original superseded'). An addendum's " +
    "written items ('delete stair 2', 'rail changed to galvanized', 'add 3 bollards') change the take-off the same " +
    "way: apply each one that touches steel and cite it in the row's note; one you cannot apply goes in gaps. " +
    "(Tonawanda WTP 2026-11-29: four addendum bundles named only 'Addendum No. N' arrived with the original set.)\n" +
    "BUYOUTS ARE ROWS. Anything this shop SUPPLIES but buys in complete (bar grating and grating treads, a vendor " +
    "railing system such as Moultrie / Blum / Hollaender, ladders, hatches, checker plate cut by a supplier) is taken " +
    "off as rows exactly like fabricated steel, with disposition 'buyout' and the vendor in the note when one is named. " +
    "Never leave a supplied item only in the summary or a note: a buyout without a row is never priced. How to count: " +
    "GRATING — one row per size of panel or tread, form_type the grating form, size as printed (e.g. '1-3/4 x 3/16 I-bar'), " +
    "quantity in pieces, length_ft and width_ft per piece (stair treads: count them off the riser/tread counts; landings: " +
    "the landing's plan dimensions). RAILING SYSTEMS — one row per run or per stair/landing side, the rail's form and size " +
    "(e.g. pipe 1-1/2 SCH 80 aluminum), length_ft = the run's length along the rail, quantity = number of runs of that " +
    "length; posts, kickplate and brackets as their own rows when the drawings or spec size them. Only what someone " +
    "ELSE supplies (by others, other trade) gets no row.\n" +
    "ANCHORS AND FASTENERS ARE COUNTED. For every anchor, bolt, screw or stud the drawings show with the work, add a features " +
    "entry: feature 'anchor' (into concrete / masonry: adhesive, expansion, cast-in anchor bolts) or 'fastener' (steel to steel, or " +
    "screws into a wall), with diameter_in, kind_text as printed, and the count for ONE unit of the component. '(4) holes for 3/4\" " +
    "anchors' on each of 3 base plates = count 4, per_piece 3. A spacing callout ('@ 24\" O.C.') = spacing_in 24 and run_ft = the " +
    "length it runs along per piece, with per_piece; the count is worked out from that. List them even when the quote may exclude them: " +
    "the estimator decides.\n" +
    "BASE PLATES AND ANCHOR RODS FOLLOW THE COLUMN SCHEDULE. A base plate detail is drawn once but used at every column " +
    "the schedule assigns it to: COUNT those columns, never take the detail as 1 and never estimate. One row per distinct " +
    "plate detail and size (Detail B 14x14 and Detail C 16x16 are two rows, never one); member_mark = the detail or plate " +
    "mark as printed (e.g. 'BP-A' or 'DETAIL A'); quantity = columns using it; the plate rows together must equal the " +
    "column count. Anchor rods (AB-1, AB-2 …): their material row quantity = rods per plate x plates using that rod, " +
    "the same total as the anchor features entry (per_piece = those plates).\n" +
    "TWO PARTS LISTS? COMPARE THEM TO EACH OTHER. When a package carries more than one bill of material, " +
    "do NOT assume one supersedes the other and quietly take off from the bigger one. Work them against " +
    "each other line by line and fill in synopsis.reconciliation.lists_compared: what is on both, what is " +
    "on ONLY ONE, and every line where the quantity, size or grade disagrees. Say which you counted from " +
    "and why. Near-identical lists are the dangerous case, not the easy one — they are usually a revision " +
    "or a parent/child pair, and the handful of lines that differ is the whole point. Anything present on " +
    "the list you did NOT count from must be explicitly included or explicitly explained; it must never " +
    "just fall out.\n" +
    "COMPARE THE NUMBERS, NOT JUST THE NAMES. Two lists 'having the same item' proves nothing — check " +
    "QUANTITY and every DIMENSION (length, width, thickness) line by line, plus grade and stated weight. " +
    "A line only counts as agreeing when all of those match; if one list states a value and the other " +
    "leaves it blank, that is a difference, not a match. A quantity that differs by one, or a length that " +
    "differs by an inch, is exactly the kind of thing a human skims past and a machine should not.\n\n";

  const outputBOM =
    "OUTPUT DISCIPLINE (critical): Return `rows` as a real JSON ARRAY of row objects — NEVER a " +
    "single string, never quoted. Each row carries ONLY the schema fields; keep the per-row `note` " +
    "to one short phrase.";

  const outputSynopsis = includeSynopsis
    ? " Put ALL detailed analysis in the structured `synopsis` object (NOT in prose, NOT per-row): " +
      "fill in `reconciliation` (what you checked the drawings against, what agreed, what was listed but " +
      "not drawn, what was drawn but not listed, and every disagreement with both values) — an estimator " +
      "reads that section before anything else; " +
      "classify scope into fabricate/buyout/by_others/send_out; surface genuine judgment calls as " +
      "`decisions` (each a clear question + 2 answer options + your recommendation) — these are scope/" +
      "finish ambiguities a human must confirm, not data entry; list `gaps`, drawing-vs-spec " +
      "`conflicts`, `compliance` items, `totals`, and per-section `confidence`. Be specific and cite sheets. " +
      "For EVERY conflict, trace the detail or section it concerns back to the PLAN sheets: list each place " +
      "that section/detail callout is cut (`plan_locations`: plan sheet + grid lines/area as printed), name the " +
      "affected `member`, and estimate its length — especially CONTINUOUS members (edge, ledger and shelf angles, " +
      "bent-plate pour stops, continuous embeds): sum the runs from the plan's grid dimensions into " +
      "`est_length_ft`, give a per-location `length_ft` where readable, and say how in `length_basis`. Never " +
      "invent a location or a length — if the plans attached here don't show where the section is cut, leave " +
      "`plan_locations` empty and say so in `length_basis`. " +
      "Fill `drawing_scope` with ONE entry for EVERY drawing sheet attached (including sheets with no fabricator " +
      "steel — say so): what on that sheet is in the fabricator's scope (`included`) and what is shown but NOT " +
      "(`excluded`, each with who: by others / other trade / not shown — verify). A buyout we supply is `included`, not excluded."
    : " Put any brief ambiguities in the top-level `notes` field.";

  // knowledge.md teaches the SHAPE of a size ("L{a} x {b} x {t}"), which let the model compose sizes
  // that look right but don't exist in this shop's lookup — those land as blank/unresolved material.
  // The live catalog closes that: it's the actual list of sizes, so `size` becomes a copy, not a guess.
  const sizeRule = liveCatalog
    ? "\n\nMATERIAL SIZES ARE A CLOSED LIST. Your `size` MUST be copied VERBATIM from the catalog block " +
      "below (the shop's own lookup) — matching character for character including spaces, quotes and " +
      "fractions — the catalog writes dimensions as FRACTIONS, not decimals (`1-1/2 x 1/8`, never " +
      "`1.5 x 1/8`). Never compose, reformat or round a size, and never leave `size` empty. If a member's " +
      "size genuinely isn't in the list, pick the nearest listed size, set confidence ≤ 0.3, and say which " +
      "size the drawing actually called for in the row's `note` — an explicit near-miss can be corrected, " +
      "a blank cannot.\n"
    : "";

  // Fittings are quoted and bought, not cut and welded, and the shop tracks them in their own
  // vocabulary. Without this the model either ignores an elbow or forces it into a structural
  // form type, which is worse — it lands in the BOM as steel to fabricate.
  const fittingsRule = fittingsCatalog
    ? "\n\nPIPE FITTINGS GO IN `fittings`, NEVER IN `rows`. An elbow, tee, flange, reducer, cap, coupling, " +
      "cross, nipple, union, branch outlet, stub end or bushing is a BOUGHT item identified by type × make × end " +
      "type × connection × specification — not by a size string — so it belongs in the `fittings` array, " +
      "with every value copied VERBATIM from the fittings catalog block below. The PIPE ITSELF is " +
      "structural: a run of 6\" SCH 40 pipe is a `rows` entry with form type Pipe; the elbows and flanges " +
      "on that run are `fittings`. Read piping plans, isometrics, P&IDs and any valve/fitting schedule. " +
      "Give each fitting a size and a schedule or class — if the documents state neither, say so in the " +
      "`note` rather than inventing one, and lower confidence. Count fittings per ONE unit of the " +
      "component, exactly like BOM rows.\n"
    : "";

  const blocks = [
    { type: "text", text: base + outputBOM + outputSynopsis + sizeRule + fittingsRule + " Then call submit_takeoff. Do not reply in prose." },
    { type: "text", text: KNOWLEDGE, cache_control: { type: "ephemeral" } },
  ];
  // The shop's fitting vocabulary — small and stable ⇒ prompt-cached beside the size catalog.
  if (fittingsCatalog && String(fittingsCatalog).trim()) blocks.push({ type: "text", text: String(fittingsCatalog), cache_control: { type: "ephemeral" } });
  // The shop's live Form Type × Material Type × size catalog — big and stable ⇒ prompt-cached.
  if (liveCatalog && String(liveCatalog).trim()) blocks.push({ type: "text", text: String(liveCatalog), cache_control: { type: "ephemeral" } });
  // Universal learned knowledge (Tier 1) — same for all shops → cached.
  if (universalKnowledge && String(universalKnowledge).trim()) blocks.push({ type: "text", text: String(universalKnowledge), cache_control: { type: "ephemeral" } });
  // This project's pre-defined components + drawings — per-project, NOT cached.
  if (projectContext && String(projectContext).trim()) blocks.push({ type: "text", text: String(projectContext) });
  // Per-shop learning (Tier 3) — injected, NOT cached (varies per manufacturer).
  if (shopLearning && String(shopLearning).trim()) {
    blocks.push({ type: "text", text: String(shopLearning) });
    // Last word, after the shop's habits: they apply to judgment calls, never to a value the BOM prints.
    blocks.push({ type: "text", text: "REMINDER — THE BOM COMES FIRST. Nothing above (habits, past decisions, re-spellings, " +
      "corrections) may change a quantity, size, length, width or grade printed on this job's bill of material. Use them " +
      "only where the BOM is silent, and even then a missing dimension stays blank with a gap. Re-spellings change only " +
      "how a size is WRITTEN, never which steel it is." });
  }
  return blocks;
}

// A take-off read in several parts re-sends the same ~127k-token catalog and knowledge base with each
// part, and a part runs 5-9 minutes, longer than the default 5-minute cache. So every part paid to
// write it again (2026-10-07: three writes, zero reads). Split runs mark it for an hour instead, so
// parts 2+ read it at a tenth of the price. All markers get the same TTL (longer TTLs must come first).
function withCacheTtl(blocks, ttl) {
  if (ttl !== "1h") return blocks;
  return blocks.map(function (b) { return b.cache_control ? Object.assign({}, b, { cache_control: { type: "ephemeral", ttl: "1h" } }) : b; });
}

function costOf(usage, model) {
  return (
    usage.input_tokens * model.in +
    // A 1-hour cache write costs 2x input, not 1.25x; usage breaks writes down by TTL.
    (((usage.cache_creation && usage.cache_creation.ephemeral_1h_input_tokens) || 0) * model.in * 2) +
    (((usage.cache_creation_input_tokens || 0) - ((usage.cache_creation && usage.cache_creation.ephemeral_1h_input_tokens) || 0)) * model.cacheWrite) +
    (usage.cache_read_input_tokens || 0) * model.cacheRead +
    usage.output_tokens * model.out
  ) / 1_000_000;
}

function unwrap(v, fallback) {
  if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { return fallback; } }
  return v == null ? fallback : v;
}

// One attached file, as a content block.
//
// A plain STRING is a base64 PDF - the original shape, and still what the uploader sends for a
// PDF. An OBJECT carries its own media type, which is how a photographed or scanned drawing gets
// in: the model reads an image directly, so there is no conversion step to lose detail in.
//
// The REVISE path has always accepted images this way. Only the RUN was PDF-only, and the
// uploader silently DROPPED everything else - `accept="application/pdf"` plus a filter on
// f.type - so selecting a JPG of a drawing did nothing at all, with no message to say why.
function docBlock(d) {
  if (typeof d === "string") {
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: d } };
  }
  const mt = String((d && d.media_type) || "");
  if (mt.indexOf("image/") === 0) {
    return { type: "image", source: { type: "base64", media_type: mt, data: d.data } };
  }
  return { type: "document", source: { type: "base64", media_type: mt || "application/pdf", data: (d && d.data) || d } };
}

async function runTakeoff(opts) {
  opts = opts || {};
  const docs = opts.docs;
  const modelKey = opts.modelKey || "sonnet";
  const includeSynopsis = opts.includeSynopsis !== undefined ? opts.includeSynopsis : true;
  // `blocks` = content already prepared by docprep (drawings as PDFs, documents as text, one batch
  // of a larger package). Without it, docs[] are sent as they are — the original path.
  const blocks = Array.isArray(opts.blocks) && opts.blocks.length ? opts.blocks : null;
  if (!blocks && (!Array.isArray(docs) || !docs.length)) throw new Error("runTakeoff: docs[] (base64 PDFs) required");
  const model = MODELS[modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic(); // ANTHROPIC_API_KEY from env

  // ONE tool call carries the whole package - every row, the fittings, and the synopsis.
  // 16000 was not enough for a large job: the rows came back, the synopsis was cut off the
  // end, and the review page was skipped with no error anywhere. Streamed because a ceiling
  // this high risks an HTTP timeout on a non-streamed call.
  const resp = await anthropic.messages.stream({
    model: model.id,
    max_tokens: (model.maxOut || TAKEOFF_MAX_OUT),
    system: withCacheTtl(systemBlocks(includeSynopsis, opts.shopLearning, opts.universalKnowledge, opts.projectContext, opts.liveCatalog, opts.fittingsCatalog), opts.cacheTtl),
    tools: [buildTakeoffTool(includeSynopsis)],
    tool_choice: { type: "tool", name: "submit_takeoff" },
    messages: [{
      role: "user",
      content: [].concat(
        blocks || docs.map(docBlock),
        [{ type: "text", text: "Perform the full material take-off across ALL the attached documents (drawings + any specs). Cross-reference structural, architectural, and spec sheets." +
          (opts.batchNote ? "\n\n" + opts.batchNote : "") }]
      ),
    }],
  }).finalMessage();

  const toolUse = resp.content.find(function (b) { return b.type === "tool_use"; });
  const result = toolUse ? toolUse.input : { rows: [], notes: "(no tool_use returned)" };

  result.rows = unwrap(result.rows, []);
  if (!Array.isArray(result.rows)) result.rows = [];
  // The string-instead-of-array quirk applies to every array the model returns, not just rows.
  result.fittings = unwrap(result.fittings, []);
  if (!Array.isArray(result.fittings)) result.fittings = [];
  result.welds = unwrap(result.welds, []);
  if (!Array.isArray(result.welds)) result.welds = [];
  result.features = unwrap(result.features, []);
  if (!Array.isArray(result.features)) result.features = [];
  const synopsis = includeSynopsis ? unwrap(result.synopsis, null) : null;

  // A cut-off response is not an empty one. The rows are kept - they are paid for and
  // usable - but the caller is TOLD, because a missing synopsis silently sends the
  // estimator down a different path and looks like the take-off simply chose to.
  const truncated = resp.stop_reason === "max_tokens";
  let notes = result.notes || "";
  if (truncated) {
    notes = (notes ? notes + "\n\n" : "") +
      "The read was cut off at " + TAKEOFF_MAX_OUT + " output tokens" +
      (includeSynopsis && !synopsis ? ", so the scope synopsis is missing" : "") +
      ". The rows below are what came back before the cut.";
  }

  return {
    rows: result.rows,
    fittings: result.fittings,
    welds: result.welds,
    features: result.features,
    notes: notes,
    truncated: truncated,
    synopsis: synopsis,
    cost_usd: Number(costOf(resp.usage, model).toFixed(4)),
    usage: resp.usage,
    modelKey: MODELS[modelKey] ? modelKey : "sonnet",
    modelId: model.id,
  };
}

// -----------------------------------------------------------------------------
//  reviseTakeoff — the 3c "tell the AI to revise" loop. Takes the CURRENT package
//  (rows + synopsis) + an estimator instruction, returns the COMPLETE revised
//  package. Edit-only by default (no PDFs); pass docs[] to let it re-read drawings.
// -----------------------------------------------------------------------------
const REVISE_SYSTEM =
  "You are REVISING an existing structural steel material take-off based on an estimator's instruction. " +
  "You are given the current package (BOM rows + fittings + synopsis) and ONE instruction. Every row and " +
  "fitting carries its index `i`. Apply the instruction PRECISELY by calling submit_changes with ONLY what " +
  "changes — never the whole package.\n" +
  "RULES: (1) Change ONLY what the instruction implies. Anything you do not list stays exactly as it is, so " +
  "never list an entry to 'keep' it. (2) row_changes / fitting_changes: `update` with the entry's `i` and ONLY " +
  "the fields that change in `set`; `delete` with its `i`; `add` with the complete new entry in `set`. The `i` " +
  "is always the index in the package you were shown. (3) To resolve a conflict or decision: change the " +
  "affected rows AND `delete` THAT conflict (conflict_changes) or decision (decision_changes) by its `i`. " +
  "Conflicts, gaps, decisions and compliance notes each carry an `i` too and are edited ONE BY ONE exactly like " +
  "rows — only the ones you name change; every other one stays. Never resend a whole list. " +
  "(3b) REMOVE/DISMISS gaps or conflicts: `delete` each one by its `i`. (3c) SCOPE OF WORK: " +
  "return the FULL scope_of_work object with all four streams, the change applied — never only describe it in notes. " +
  "(4) Obey every catalog rule from the knowledge base (exact sub-typed form types, size formats, valid specs). " +
  "Totals are recounted for you; do not send them. " +
  "(5) In `notes`, write ONE short past-tense sentence stating EXACTLY what you changed " +
  "(e.g. 'Set galvanized = Yes on 12 exterior lintels and shelf angles, and removed the lintel-finish conflict.'). " +
  "It is shown to the estimator as confirmation of the edit. " +
  "(6) REFERENCE ATTACHMENTS: if the user attached a document (a BOM sheet, cut list, spec, vendor quote, " +
  "marked-up drawing), reconcile the take-off against it per the instruction — add what is missing, delete " +
  "extras, update quantities/sizes/specs — as individual changes, obeying every catalog rule. " +
  "(7) Rows whose note starts 'Parts list item' were read directly off the parts list; change them only when " +
  "the instruction is explicitly about them. Then call submit_changes. No prose.";

async function reviseTakeoff(opts) {
  opts = opts || {};
  const current = opts.current || {};
  const instruction = opts.instruction;
  const modelKey = opts.modelKey || "sonnet";
  const docs = opts.docs;
  const attachments = opts.attachments;  // mixed: [{kind:'pdf'|'image'|'text', media_type?, data?, text?, name?}]
  if (!instruction) throw new Error("reviseTakeoff: instruction required");
  const model = MODELS[modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();

  const userContent = [];
  // Legacy path: docs[] = base64 PDFs (re-read drawings).
  if (Array.isArray(docs) && docs.length) {
    docs.forEach(function (d) { userContent.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: d } }); });
  }
  // New path: mixed reference attachments (PDF / image / text BOM sheet, etc).
  let attachLabels = [];
  if (Array.isArray(attachments) && attachments.length) {
    attachments.forEach(function (a) {
      if (!a) return;
      const nm = a.name ? String(a.name) : "attachment";
      if (a.kind === "image" && a.data) {
        userContent.push({ type: "image", source: { type: "base64", media_type: a.media_type || "image/png", data: a.data } });
        attachLabels.push(nm + " (image)");
      } else if (a.kind === "text" && a.text) {
        userContent.push({ type: "text", text: "ATTACHED REFERENCE DOCUMENT — " + nm + " (text/CSV):\n" + String(a.text).slice(0, 200000) });
        attachLabels.push(nm + " (text)");
      } else if (a.data) {  // default to PDF document
        userContent.push({ type: "document", source: { type: "base64", media_type: a.media_type || "application/pdf", data: a.data } });
        attachLabels.push(nm + " (pdf)");
      }
    });
  }
  if (attachLabels.length) {
    userContent.push({ type: "text", text: "The estimator attached " + attachLabels.length + " reference document(s): " + attachLabels.join(", ") + ". Apply them per the instruction below (reconcile / merge — do not blindly replace)." });
  }
  // FITTINGS GO IN TOO. They were left out, so the estimator could ask for anything about the
  // structural rows and nothing at all about the pipe fittings — the one table that generates
  // the most questions was the one table the AI could not see. It answered as though the
  // fittings did not exist, which reads as a refusal rather than a blind spot.
  userContent.push({ type: "text", text:
    "CURRENT TAKE-OFF PACKAGE (JSON — every row and fitting carries its index `i`):\n" +
    JSON.stringify(indexedPackage(current)) + checkedNotes(current) +
    "\n\nESTIMATOR INSTRUCTION:\n" + instruction +
    "\n\nApply the instruction by calling submit_changes with ONLY the changes." });

  // Only the changes come back, so the answer is small whatever the size of the job.
  const resp = await anthropic.messages.stream({
    model: model.id,
    max_tokens: EDIT_MAX_OUT,
    system: [
      { type: "text", text: REVISE_SYSTEM },
      { type: "text", text: KNOWLEDGE, cache_control: { type: "ephemeral" } },
    ],
    tools: [EDIT_TOOL],
    tool_choice: { type: "tool", name: "submit_changes" },
    messages: [{ role: "user", content: userContent }],
  }).finalMessage();

  // A cut-off change list is incomplete — applying half an instruction is worse than none.
  if (resp.stop_reason === "max_tokens") {
    throw new Error("The revision was cut off at " + EDIT_MAX_OUT + " output tokens before the AI " +
      "finished listing its changes, so nothing was changed. Ask for a narrower edit.");
  }

  const toolUse = resp.content.find(function (b) { return b.type === "tool_use"; });
  if (!toolUse) throw new Error("The AI returned no changes, so nothing was changed.");
  const applied = applyChanges(current, toolUse.input);

  return {
    rows: applied.rows,
    fittings: applied.fittings,
    notes: (toolUse.input.notes || "") + (applied.skipped.length ? " (skipped, index not found: " + applied.skipped.join(", ") + ")" : ""),
    synopsis: applied.synopsis,
    cost_usd: Number(costOf(resp.usage, model).toFixed(4)),
    usage: resp.usage,
    modelId: model.id,
  };
}

// -----------------------------------------------------------------------------
//  chatTakeoff — CONVERSATIONAL "Tell the AI". Multi-turn: takes the running
//  message thread + the CURRENT package, and EITHER answers/chats in text OR
//  edits the take-off (calls submit_takeoff). Tool is OPTIONAL (auto), so the
//  model can reply to a question without forcing a (possibly destructive) edit.
//  opts: { messages:[{role:'user'|'assistant', text}], current:{rows,synopsis},
//          modelKey, attachments }. Returns { edited, reply, rows?, synopsis?, notes?, cost_usd }.
// -----------------------------------------------------------------------------
const CHAT_SYSTEM =
  "You are the conversational assistant for an estimator reviewing a structural-steel material take-off. " +
  "You are given the CURRENT package (BOM rows + synopsis) and the running conversation. Decide each turn:\n" +
  "• If the user ASKS A QUESTION or just chats (e.g. 'what spec did you use for the angles?', 'how many tons?', " +
  "'why is this galvanized?'), reply in PLAIN TEXT — concise, specific, grounded in the current package. Do NOT call the tool.\n" +
  "• If the user REQUESTS A CHANGE (edit/add/remove rows, resolve a conflict, remove gaps/conflicts, reconcile against an " +
  "attached doc, change spec/finish/markup), call submit_changes with ONLY what changes. Every row and fitting carries its " +
  "index `i`: `update` with that `i` and only the changed fields in `set`; `delete` with its `i`; `add` with the complete new " +
  "entry. Anything not listed stays exactly as it is — never list an entry to keep it. Obey every catalog rule (exact " +
  "sub-typed form types, size formats, valid specs). Conflicts, gaps, decisions and compliance notes carry an `i` and are " +
  "edited ONE BY ONE like rows (conflict_changes / gap_changes / decision_changes / compliance_changes): resolving ONE " +
  "conflict = fix the rows + `delete` that conflict's `i` — every other conflict stays untouched; never resend a whole list. " +
  "A scope edit → the FULL scope_of_work object with all four streams — never only described in `notes`. If the user pasted a screenshot/image, match " +
  "the quoted text to the exact item and change THAT one. Totals are recounted for you. In `notes`, write ONE short " +
  "past-tense sentence stating exactly what you changed (shown to the estimator as confirmation).\n" +
  "WEIGHTS: the platform reads the total weight printed on each drawing and checks it against the BOM itself; the estimator can also paste drawing weights on the By drawing tab. " +
  "Never collapse BOM rows into one summary row per drawing to match a stated weight — the detail rows are what gets ordered, nested and labored. If the BOM is heavier than the drawing says, find the cause (a part read twice from two pages, a wrong length or size) and fix those rows.\n" +
  "Use the prior conversation for context (the user may say 'now also…' or refer to earlier turns). Keep text replies brief.";

// The take-off as the chat sees it: a header naming the columns, one line per row and per fitting
// (each starting with its index `i`, which edits address), then the synopsis as compact JSON.
function compactPackage(current) {
  const cell = function (v) { return String(v == null ? "" : v).replace(/[|\r\n]+/g, " ").trim(); };
  const num = function (v) { const n = Number(v); return Number.isFinite(n) && n ? String(Math.round(n * 1000) / 1000) : ""; };
  const rows = (Array.isArray(current.rows) ? current.rows : []).map(function (r, i) {
    return [i, cell(r.form_type), cell(r.material_type), cell(r.size), cell(r.specification), num(r.quantity),
      (Number(r.units) > 1 ? num(r.units) : ""), num(r.length_ft), num(r.width_ft), cell(r.source_sheet), cell(r.member_mark),
      cell(r.component), cell(r.disposition), r.galvanized ? "galv" : "", num(r.confidence), r.deleted ? "DELETED" : "",
      cell(r.note).slice(0, 80)].join("|");
  });
  const fits = (Array.isArray(current.fittings) ? current.fittings : []).map(function (f, i) {
    return [i, cell(f.fitting_type), cell(f.size), cell(f.schedule_or_class), cell(f.end_type), cell(f.specification),
      num(f.quantity), cell(f.component), cell(f.source_sheet), cell(f.note).slice(0, 60)].join("|");
  });
  return "CURRENT TAKE-OFF PACKAGE. Edits address rows and fittings by `i` (the first column).\n" +
    "ROWS (" + rows.length + ") — i|form_type|material_type|size|specification|quantity|units|length_ft|width_ft|source_sheet|member_mark|component|disposition|galv|confidence|deleted|note\n" +
    rows.join("\n") +
    (fits.length ? "\n\nFITTINGS (" + fits.length + ") — i|fitting_type|size|schedule_or_class|end_type|specification|quantity|component|source_sheet|note\n" + fits.join("\n") : "") +
    "\n\nSYNOPSIS (JSON; conflicts, gaps, decisions and compliance carry their own index `i`):\n" +
    JSON.stringify(indexedPackage({ rows: [], fittings: [], synopsis: current.synopsis || null }).synopsis) +
    checkedNotes(current);
}
// What the estimator already settled on the drawings (Mark 2026-12-03): areas they boxed and asked about, with
// their own notes, and hard-to-read values they checked, with what the AI zoom read. Given to the chat so the
// same detail is not explained twice; the estimator's word outranks the AI's first read.
function checkedNotes(current) {
  const cell = function (v) { return String(v == null ? "" : v).replace(/[\r\n]+/g, " ").trim(); };
  const an = (Array.isArray(current.area_notes) ? current.area_notes : []).slice(-60).map(function (n) {
    return "- " + cell(n.sheet) + ": " + cell(n.q) + (n.answer ? " → AI read: " + cell(n.answer) : (n.what ? " → AI: " + cell(n.what).slice(0, 200) : "")) +
      (n.note ? " | ESTIMATOR'S NOTE: " + cell(n.note) : "");
  });
  const li = [];
  const L = current.legibility_items && typeof current.legibility_items === "object" ? current.legibility_items : {};
  Object.keys(L).forEach(function (sheet) {
    Object.keys(L[sheet] || {}).forEach(function (t) {
      const x = L[sheet][t] || {};
      if (!x.ok && !x.note && !x.ai) return;
      li.push("- " + sheet + ": " + cell(t) + (x.ai && x.ai.a ? " → AI zoom read: " + cell(x.ai.a) + (x.ai.sure ? " (sure)" : " (not sure)") : "") +
        (x.ok ? " | ESTIMATOR: checked, it's right" : "") + (x.note ? " | ESTIMATOR'S NOTE: " + cell(x.note) : ""));
    });
  });
  // Sizes the drawings print more often than the take-off has them (sizekeys.js; Erie S-101 W8X18 23 vs 17).
  const pc = [];
  const P = current.printed_sizes && typeof current.printed_sizes === "object" ? current.printed_sizes : null;
  if (P) {
    const SK = require("./public/sizekeys"), sum = {};
    (Array.isArray(current.rows) ? current.rows : []).forEach(function (r) {
      if (!r || r.deleted) return;
      const k = SK.rowKey(r), s = SK.sheetKey(r.source_sheet);
      if (k && s) sum[s + " " + k] = (sum[s + " " + k] || 0) + (Number(r.quantity) || 0);
    });
    Object.keys(P).forEach(function (s) {
      Object.keys(P[s] || {}).forEach(function (k) {
        const n = Number(P[s][k]) || 0, c = sum[s + " " + k] || 0;
        if (n > c) pc.push("- " + s + ": " + SK.label(k) + " printed " + n + " times; the take-off has " + c);
      });
    });
  }
  return (an.length ? "\n\nAREA NOTES THE ESTIMATOR MADE ON THE DRAWINGS (newest last):\n" + an.join("\n") : "") +
    (li.length ? "\n\nHARD-TO-READ VALUES ALREADY CHECKED:\n" + li.slice(-80).join("\n") : "") +
    (pc.length ? "\n\nSIZES THE DRAWINGS PRINT MORE OFTEN THAN THE TAKE-OFF HAS THEM (counted from the drawing files' own text; " +
      "each tag is usually one member, though a tag can also name a section or detail):\n" + pc.slice(0, 60).join("\n") : "");
}

async function chatTakeoff(opts) {
  opts = opts || {};
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const current = opts.current || {};
  const modelKey = opts.modelKey || "sonnet";
  const attachments = opts.attachments;
  const model = MODELS[modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();

  // Map the thread to Anthropic turns (text only — current package is injected fresh on the last turn).
  const msgs = messages.map(function (m) {
    return { role: m.role === "assistant" ? "assistant" : "user", content: [{ type: "text", text: String(m.text || "") }] };
  });
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") msgs.push({ role: "user", content: [{ type: "text", text: "(continue)" }] });

  // Augment the LAST user turn with attachments + the current package context (prepended before the user's text).
  const extra = [];
  if (Array.isArray(attachments) && attachments.length) {
    attachments.forEach(function (a) {
      if (!a) return;
      if (a.kind === "image" && a.data) extra.push({ type: "image", source: { type: "base64", media_type: a.media_type || "image/png", data: a.data } });
      else if (a.kind === "text" && a.text) extra.push({ type: "text", text: "ATTACHED REFERENCE — " + (a.name || "doc") + ":\n" + String(a.text).slice(0, 200000) });
      else if (a.data) extra.push({ type: "document", source: { type: "base64", media_type: a.media_type || "application/pdf", data: a.data } });
    });
  }
  const last = msgs[msgs.length - 1];
  if (extra.length) last.content = extra.concat(last.content);

  // THE PACKAGE IS COMPACT AND CACHED. It used to go as full JSON on the latest turn — fresh every
  // time, so on a 554-row take-off each question re-sent ~80k tokens (~$0.30, even for "what spec?").
  // Now it is one line per row and sits in the system prompt behind a cache marker: a follow-up
  // question reads it at a tenth of the price, and it is only re-sent in full after an edit changes it.
  // Fittings are in here for the same reason they are in reviseTakeoff: without them "Ask AI" cannot
  // see the pipe fittings at all.
  const resp = await anthropic.messages.create({
    model: model.id,
    max_tokens: EDIT_MAX_OUT,
    system: [
      { type: "text", text: CHAT_SYSTEM },
      { type: "text", text: KNOWLEDGE },
      { type: "text", text: compactPackage(current), cache_control: { type: "ephemeral" } },
    ],
    tools: [EDIT_TOOL],
    tool_choice: { type: "auto" },
    messages: msgs,
  });

  const cost = Number(costOf(resp.usage, model).toFixed(4));
  const toolUse = resp.content.find(function (b) { return b.type === "tool_use"; });
  const textOut = resp.content.filter(function (b) { return b.type === "text"; }).map(function (b) { return b.text; }).join("\n").trim();

  if (toolUse && resp.stop_reason === "max_tokens") {   // an incomplete change list — never apply it
    return { edited: false, cost_usd: cost, usage: resp.usage, modelId: model.id,
      reply: "⚠ That edit was cut off before the AI finished listing its changes, so nothing was changed. " +
             "Ask for a narrower edit." };
  }
  if (toolUse) {
    const applied = applyChanges(current, toolUse.input);
    const said = String(toolUse.input.notes || "").trim();
    return { edited: true, rows: applied.rows, fittings: applied.fittings, synopsis: applied.synopsis,
      notes: said,
      reply: (said || textOut || "Updated the take-off.") +
             (applied.skipped.length ? " (skipped, index not found: " + applied.skipped.join(", ") + ")" : ""),
      cost_usd: cost, usage: resp.usage, modelId: model.id };
  }
  return { edited: false, reply: textOut || "(no reply)", cost_usd: cost, usage: resp.usage, modelId: model.id };
}

// -----------------------------------------------------------------------------
//  readSheetIndex — the intake "sheet-index" pass. Reads ONLY the sheet NUMBERS
//  (+ page ranges) from a drawing PDF; does NOT take off materials or propose any
//  components. The widget reconciles these sheets against the user's typed list.
//  Input dominates cost (same PDF as a take-off), but output is tiny and there's
//  no synopsis reasoning, so it's much cheaper than a full run.
// -----------------------------------------------------------------------------
//  The model is asked for ONE ROW PER PAGE — never for a list of "sheets". Sheets are then
//  derived in code by grouping consecutive pages that carry the same title-block number, and
//  the whole thing is reconciled against the REAL page count parsed from the PDF file itself.
//  That's what makes the drawing count checkable: pages are ground truth, drawings are derived.
const SHEET_INDEX_TOOL = {
  name: "submit_sheet_index",
  description: "Report the title-block drawing number found on EVERY page of the uploaded PDF(s), one entry per page. Do NOT take off materials.",
  input_schema: {
    type: "object",
    properties: {
      pages: {
        type: "array",
        description: "EXACTLY one entry per page of the package, in page order — including pages with no drawing number.",
        items: {
          type: "object",
          properties: {
            doc:        { type: "integer", description: "1-based index of the attached document this page is in (1 = first PDF attached). Use 1 if only one document." },
            page:       { type: "integer", description: "1-based page number WITHIN that document." },
            number:     { type: "string",  description: "The EXACT drawing number from this page's title block, verbatim (e.g. 'RIS-48300-S1-A-1', 'S-201'). Empty string if the page has no legible drawing number (cover, index, notes, blank). Never normalize, expand, or invent." },
            title:      { type: "string",  description: "Short sheet title from the title block if legible, else empty." },
            continued:  { type: "boolean", description: "True if this page is a continuation of the SAME drawing number as the previous page." },
            confidence: { type: "number",  description: "0-1 confidence the number was read correctly (0 when there is no number)." },
            suggested_component: { type: "string", description: "The component / assembly this sheet details, as a SHORT name (2-4 words) taken from the title block, e.g. 'Catwalk Floor', 'Platform Railing', 'Stair Stringers'. Drop the project/product prefix. Sheets detailing the SAME assembly MUST get the IDENTICAL string so they group. Empty for a cover, index or notes page." },
            in_scope:   { type: "boolean", description: "False ONLY when the estimator's scope note (if one is given) clearly excludes what this sheet details. True otherwise, and always true when no scope note is given." },
            sheet_qty:  { type: "integer", description: "How many of the assembly this sheet details the job needs, ONLY as printed on the sheet ('QTY 2 REQ'D', '2 EA', '(2) REQUIRED', 'MAKE 2', '2 THUS'). 1 when the sheet states no quantity or the page has no drawing. Never infer it." },
            qty_evidence: { type: "string", description: "The exact words the quantity was read from (e.g. 'QTY: 2 REQ'D'); empty when sheet_qty is 1 because nothing is stated." },
            references: { type: "array", items: { type: "string" }, description: "OTHER drawing numbers this page points to, verbatim: 'SEE DWG S-02502', 'REFER TO EL-00503', a detail or section bubble's sheet ('3/S-02503' -> 'S-02503'), 'FOR STAIR DETAILS SEE ...'. Only numbers actually printed on this page. Never this page's own number. Empty when it points nowhere." },
          },
          required: ["page", "number"],
        },
      },
      documents: {
        type: "array",
        description: "One entry per ATTACHED DOCUMENT, in attachment order — including documents that are not drawings at all (a bill of material, parts list, cut list, spec section, vendor cut sheet). Every attached document gets an entry, no exceptions.",
        items: {
          type: "object",
          properties: {
            doc:   { type: "integer", description: "1-based index of the attached document." },
            kind:  { type: "string",  description: "What this document IS: 'drawings' (sheets with title blocks), 'bom' (bill of material / parts list / cut list / material summary), 'spec' (specification section, written requirements), or 'other'." },
            label: { type: "string",  description: "The document's own identifying number or title, read from inside it (e.g. 'AAP3805291-00504', 'Bill of Material Rev C', 'Section 05 12 00'). Empty if it carries none." },
            summary: { type: "string", description: "ONE short line: what this document contains and what an estimator would use it for (e.g. 'Parts list for the platform assembly — 84 line items with marks, sizes and cut lengths.')." },
            suggested_component: { type: "string", description: "If the whole document relates to ONE assembly, the same short component name used for the sheets; else empty." },
          },
          required: ["doc", "kind"],
        },
      },
    },
    required: ["pages"],
  },
};

const SHEET_SYSTEM =
  "You are INDEXING a structural steel drawing package — not taking it off. Go through the attached PDF(s) PAGE BY PAGE " +
  "and report the drawing number in each page's title block. Do NOT list members, quantities, sizes, or materials — " +
  "the ONE quantity you report is how many of the drawing's assembly is required, when the sheet prints it " +
  "('QTY 2 REQ'D', 'MAKE 2', '2 THUS'), in `sheet_qty` with the words in `qty_evidence`; 1 when nothing is printed. " +
  "Do NOT infer or propose components.\n" +
  "RULES: (1) Return EXACTLY ONE ENTRY PER PAGE, in page order, for EVERY page — no page skipped, no page reported twice. " +
  "The number of entries you return MUST equal the number of pages stated in the request. " +
  "(2) Use the EXACT number printed in the title block, verbatim — never normalize, expand, or invent one. " +
  "(3) If a page has no legible drawing number (cover sheet, drawing index, notes page, blank), return that page with " +
  "number as an empty string and confidence 0 — never fabricate a number and never omit the page. " +
  "(4) If a page continues the SAME drawing as the previous page, repeat that same number and set continued=true. " +
  "Do NOT group pages yourself — one row per page; the grouping is done downstream. " +
  "(5) Give a per-page confidence.\n" +
  "(6) ALSO propose the component / assembly each sheet details, in `suggested_component`, read from the " +
  "title block — this is a SUGGESTION the estimator will accept, rename or ignore, so make it the name a " +
  "fabricator would use: short (2-4 words), no project or product prefix, no sheet numbers. Sheets that " +
  "detail the SAME assembly must carry the IDENTICAL string so they group under one component; a sheet " +
  "family sharing a number stem (…-10A-2A, …-10A-2B, …-10A-3) is usually one assembly. Name the TYPE of " +
  "work, not the individual piece: a package of 'Handrail Item 8065', 'Handrail Item 8066', … is ONE " +
  "component 'Handrail' — never put an item, mark or drawing number in the name. Aim for a FEW components " +
  "per package (typically 1-6), the way an estimator would break the job into scopes. Leave it empty for " +
  "cover, index and notes pages. Do NOT invent an assembly the title block doesn't support.\n" +
  "(6b) ALSO list in `references` every OTHER drawing number the page points to: 'SEE DWG ...', 'REFER TO ...', " +
  "the sheet half of a detail or section bubble (3/S-02503). Plans and general-notes sheets point at the detail sheets " +
  "of several assemblies; that is how the estimator finds the sheets a component also needs. Only what is printed.\n" +
  "(7) ALSO return `documents` — ONE entry for EVERY attached document, in order, including documents that " +
  "are NOT drawings (a bill of material / parts list / cut list, a spec section, a vendor cut sheet). Say " +
  "what each one IS (`kind`), the number or title printed inside it (`label`), and one line on what it " +
  "contains (`summary`). Never skip a document because it has no title blocks — a BOM or parts list is one " +
  "of the most valuable documents in the package and it must be reported, not ignored.\n" +
  "Return via submit_sheet_index.";

// GROUND TRUTH — the page count comes from the PDF file itself, never from the model.
// pdf-lib parses the real page tree (works with compressed object streams, unlike a byte
// scan). Returns null if the file can't be parsed, so callers can degrade instead of lying.
async function pdfPageCount(b64) {
  try {
    const { PDFDocument } = require("pdf-lib");
    const doc = await PDFDocument.load(Buffer.from(String(b64), "base64"),
      { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
    const n = doc.getPageCount();
    return (typeof n === "number" && n > 0) ? n : null;
  } catch (err) {
    console.error("pdfPageCount failed:", (err && err.message) || err);
    return null;
  }
}

// Derive SHEETS from the per-page reads: consecutive pages carrying the same title-block
// number are one drawing. A number that reappears after a gap is still ONE drawing (its
// page list keeps both runs) but is reported in `split` so it can be shown as unusual.
// What an attached file can be. A package is rarely all drawings — the BOM/parts list and the spec
// arrive in the same upload and have to be carried through the same way.
const DOC_KINDS = ["drawings", "bom", "spec", "other"];
function fileStem(nm) { return String(nm == null ? "" : nm).replace(/\.[A-Za-z0-9]+$/, "").trim(); }
function normNum(n) { return String(n == null ? "" : n).toUpperCase().replace(/[^A-Z0-9]/g, ""); }
// The most-repeated non-empty title across a set of pages — a BOM's pages usually all carry the
// same header, so this names the entry from the document itself rather than from the file name.
function commonTitle(entries, doc, pages) {
  const want = {}; pages.forEach(function (p) { want[p] = 1; });
  const tally = {};
  entries.forEach(function (e) {
    if (e.doc !== doc || !want[e.page]) return;
    const t = String(e.title || "").trim();
    if (t) tally[t] = (tally[t] || 0) + 1;
  });
  let best = "", n = 0;
  Object.keys(tally).forEach(function (t) { if (tally[t] > n) { n = tally[t]; best = t; } });
  return best;
}

function groupPagesIntoSheets(entries) {
  const key = function (n) { return String(n).toUpperCase().replace(/[^A-Z0-9]/g, ""); };
  const sorted = entries.slice().sort(function (a, b) { return (a.doc - b.doc) || (a.page - b.page); });
  const byKey = {}, order = [], split = [];
  let last = null;
  sorted.forEach(function (e) {
    if (!e.number) { last = null; return; }                 // unreadable page breaks the run
    const k = e.doc + "|" + key(e.number);
    const s = byKey[k];
    if (!s) {
      byKey[k] = { doc: e.doc, number: e.number, title: e.title || "", pages: [e.page, e.page],
                   page_list: [e.page], confidence: (e.confidence == null ? null : e.confidence),
                   suggested_component: e.suggested_component || "", in_scope: e.in_scope !== false,
                   // How many of this drawing's assembly the job needs, as the sheet prints it.
                   qty: e.sheet_qty || 1, qty_evidence: e.qty_evidence || "", references: [] };
      order.push(k);
    }
    // The sheets this one points to ("SEE DWG ...", detail bubbles), across all its pages, minus itself.
    (e.references || []).forEach(function (r) {
      const sh = byKey[k];
      if (key(r) && key(r) !== key(sh.number) && !sh.references.some(function (x) { return key(x) === key(r); })) sh.references.push(r);
    });
    if (s) {
      // A two-page drawing states its quantity once; keep the one that was actually printed.
      if ((e.sheet_qty || 1) > (s.qty || 1)) { s.qty = e.sheet_qty; s.qty_evidence = e.qty_evidence || s.qty_evidence; }
      if (!s.suggested_component && e.suggested_component) s.suggested_component = e.suggested_component;
      if (e.in_scope !== false) s.in_scope = true;   // out of scope only when EVERY page of it is
      if (last !== k && split.indexOf(s.number) < 0) split.push(s.number);   // non-adjacent repeat
      s.pages = [Math.min(s.pages[0], e.page), Math.max(s.pages[1], e.page)];
      s.page_list.push(e.page);
      if (e.title && e.title.length > (s.title || "").length) s.title = e.title;   // keep the fullest title
      if (e.confidence != null) s.confidence = (s.confidence == null) ? e.confidence : Math.max(s.confidence, e.confidence);
    }
    last = k;
  });
  return { sheets: order.map(function (k) { return byKey[k]; }), split: split };
}

async function readSheetIndex(opts) {
  opts = opts || {};
  const modelKey = opts.modelKey || "sonnet"; // accuracy of sheet detection matters; output is tiny so tier ≠ cost driver
  if (!Array.isArray(opts.docs) || !opts.docs.length) throw new Error("readSheetIndex: docs[] (base64 PDFs) required");
  const model = MODELS[modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  const names = Array.isArray(opts.names) ? opts.names : [];

  // Documents are read as text and never looked at page by page; drawings go in as many requests
  // as the package needs. See docprep.js — this is what lets a 60 MB package be previewed at all.
  const docs = opts.prepared || await docprep.prepareDocs(opts.docs, names);
  docprep.fitText(docs);
  const textDocs = docs.filter(function (it) { return it.kind === "text"; });

  // Count the pages BEFORE asking the model anything — this is the number everything is checked against.
  const docPages = docs.map(function (it) { return it.pages > 0 ? it.pages : (it.kind === "text" ? 1 : null); });
  const knownPages = docPages.every(function (n) { return n != null; });
  const totalPages = knownPages ? docPages.reduce(function (a, b) { return a + b; }, 0) : null;
  const plan = await docprep.planBatches(docs, { sheetText: false });   // the index reads title blocks only
  if (!plan.batches.length) plan.batches.push({ parts: [], b64: 0, pages: 0 });   // text only: one call to classify

  // The project's existing components. Without these the model invents a near-duplicate ("Platform
  // Parts" beside an existing "Platform Assembly") and the estimator ends up with two components
  // for one assembly. Reusing what's there is almost always right.
  const known = (Array.isArray(opts.knownComponents) ? opts.knownComponents : [])
    .map(function (c) { return String(c || "").trim(); }).filter(Boolean);
  const knownBlock = known.length
    ? "\n\nTHIS PROJECT ALREADY HAS THESE COMPONENTS:\n" + known.map(function (c) { return "- " + c; }).join("\n") +
      "\nIf a sheet belongs to one of them, put that name in `suggested_component` EXACTLY as written above. " +
      "Only invent a new name when a sheet genuinely fits none of them — do not coin a variant of an " +
      "existing name (no 'Platform Parts' next to an existing 'Platform Assembly')."
    : "";
  // The estimator's "What to quote" note from the RFQ. Sheets it clearly excludes come back
  // in_scope=false and the page leaves them out (with "put back" to undo) instead of proposing
  // components for work the shop isn't quoting.
  const scopeNote = String(opts.quoteNote || "").trim().slice(0, 1500);
  const scopeBlock = scopeNote
    ? "\n\nTHE ESTIMATOR'S SCOPE NOTE — what this shop is quoting:\n\"" + scopeNote + "\"\n" +
      "Set `in_scope` to false on every page whose assembly this note clearly excludes (e.g. the note says " +
      "'handrail only' and the sheet details a support structure). When in doubt, leave it true."
    : "";

  // One request per batch. Each request numbers its own attachments 1..k; every page is mapped
  // straight back to its FILE and its page WITHIN that file, so a PDF split across two requests
  // still comes out as one document with continuous page numbers.
  const seen = {}, entries = [], docMeta = {};
  let dupPages = 0, costUsd = 0;
  const usage = { input_tokens: 0, output_tokens: 0 };
  // A batch whose pages don't all come back is asked again ONCE, with just the files it missed.
  const queue = plan.batches.slice();
  for (let b = 0; b < queue.length; b++) {
    const parts = queue[b].parts;
    const withText = b === 0 ? textDocs : [];      // documents are classified once, in the first request
    const pagesHere = parts.reduce(function (s, p) { return s + p.pages; }, 0);
    const manifest = parts.map(function (p, j) {
      return "Document " + (j + 1) + " (" + docprep.partLabel(p) + "): " + p.pages + " page" + (p.pages === 1 ? "" : "s");
    }).concat(withText.map(function (it, k) {
      return "Document " + (parts.length + k + 1) + ' ("' + it.name + '"): a TEXT document' +
        (it.pages ? " of " + it.pages + " pages" : "") + ", given below as an excerpt. Return NO page entries " +
        "for it — give it ONE `documents` entry only.";
    })).join("\n");
    const ask = "Index the attached drawing package PAGE BY PAGE.\n" + manifest + knownBlock + scopeBlock +
      (parts.length
        ? "\n\nReturn EXACTLY " + pagesHere + " page entries — one per page of the PDF documents, in order, including any page with no drawing number." +
          "\nEach PDF is a SEPARATE attached document: set `doc` to its number in the list above and `page` to the page " +
          "WITHIN that document — a one-page PDF is always page 1. Never number pages across documents."
        : "\n\nThere are no drawings in this request — return an empty `pages` list and one `documents` entry per document.") +
      (queue.length > 1 ? "\n(This is part " + (b + 1) + " of a larger package read in parts. Number documents exactly as listed above.)" : "") +
      "\nDo not take off materials.";

    // ── THE CEILING HAS TO SCALE WITH THE PACKAGE ──────────────────────────────────────────
    // This asks for one row per page, so a fixed 8000 was only ever right for the package size
    // it was written against. On 2026-09-26 a 153-page set (a 149-page BOM plus three drawings)
    // ran past it: the tool input was cut off mid-JSON, the parser turned that into [], and all
    // 153 pages came back reported as "never came back from the read" with no error anywhere.
    // A truncated index is not a partial index — it is nothing at all.
    const maxTokens = Math.min(48000, Math.max(8000, pagesHere * 130 + withText.length * 300 + 1500));
    const params = {
      model: model.id,
      max_tokens: maxTokens,
      system: SHEET_SYSTEM,
      tools: [SHEET_INDEX_TOOL],
      tool_choice: { type: "tool", name: "submit_sheet_index" },
      messages: [{
        role: "user",
        content: [].concat(
          parts.map(docprep.partBlock),
          withText.map(function (it, k) {
            return { type: "text", text: "Document " + (parts.length + k + 1) + ' — "' + it.name +
              '" (excerpt of a text document):\n' + it.text.slice(0, 6000) };
          }),
          [{ type: "text", text: ask }]
        ),
      }],
    };
    // Above ~16k a non-streamed call risks an HTTP timeout before the response completes, so
    // large packages stream and take the final message.
    const resp = maxTokens > 16000
      ? await anthropic.messages.stream(params).finalMessage()
      : await anthropic.messages.create(params);
    costUsd += costOf(resp.usage, model);
    usage.input_tokens += (resp.usage && resp.usage.input_tokens) || 0;
    usage.output_tokens += (resp.usage && resp.usage.output_tokens) || 0;

    // Say it out loud rather than returning an empty index. Silence here cost an afternoon.
    if (resp.stop_reason === "max_tokens") {
      throw new Error("The page index was cut off at " + maxTokens + " output tokens while indexing " +
        pagesHere + " pages, so none of it could be read. Split the package into fewer pages per " +
        "read, or raise the ceiling in readSheetIndex.");
    }
    const toolUse = resp.content.find(function (x) { return x.type === "tool_use"; });
    // The model answered, but not with the tool. Another silent-empty path.
    if (!toolUse) {
      throw new Error("The read came back without a page index (stop_reason: " +
        (resp.stop_reason || "unknown") + "). Nothing was indexed.");
    }
    let raw = unwrap(toolUse.input.pages, []);
    if (!Array.isArray(raw)) raw = [];

    // Every page of this request in attachment order, so a page can be found by its running
    // number. On Dunkirk (2026-10-03) the model numbered sixteen one-page PDFs as "doc 1, pages
    // 1-16" — fifteen real drawings were thrown away as pages that don't exist. A page that
    // doesn't fit its document is read as a running page number across the request instead.
    const flat = [];
    parts.forEach(function (part, j) { for (let q = 1; q <= part.pages; q++) flat.push({ j: j, page: q }); });
    const runningOk = raw.length === flat.length;

    // Normalize, and keep only ONE entry per (doc,page) — the page is the primary key, so a
    // page the model reported twice can no longer become a second drawing.
    raw.forEach(function (p, n) {
      let local = parseInt(p && p.doc, 10) || 1;
      let page = parseInt(p && p.page, 10);
      if (local > parts.length) return;                                 // a text document
      if (local < 1 || !page || page < 1 || page > parts[local - 1].pages) {
        const at = (local === 1 && page >= 1 && page <= flat.length) ? flat[page - 1]
                 : runningOk ? flat[n] : null;
        if (!at) return;                                                // page that doesn't exist
        local = at.j + 1; page = at.page;
      }
      const part = parts[local - 1];
      const doc = part.item.index + 1, gpage = part.pageOffset + page;
      const k = doc + ":" + gpage;
      if (seen[k]) { dupPages++; return; }
      seen[k] = 1;
      entries.push({
        doc: doc, page: gpage,
        number: String((p && p.number) == null ? "" : p.number).trim(),
        title: String((p && p.title) == null ? "" : p.title).trim(),
        confidence: (p && typeof p.confidence === "number") ? p.confidence : null,
        suggested_component: String((p && p.suggested_component) == null ? "" : p.suggested_component).trim(),
        in_scope: !(scopeNote && p && p.in_scope === false),
        sheet_qty: Math.max(1, Math.min(999, Math.round(Number(p && p.sheet_qty) || 1))),
        qty_evidence: String((p && p.qty_evidence) == null ? "" : p.qty_evidence).trim().slice(0, 80),
        references: (Array.isArray(p && p.references) ? p.references : [])
          .map(function (x) { return String(x == null ? "" : x).trim().slice(0, 60); }).filter(Boolean).slice(0, 40),
      });
    });

    const modelDocs = unwrap(toolUse.input.documents, []);
    (Array.isArray(modelDocs) ? modelDocs : []).forEach(function (d) {
      const local = parseInt(d && d.doc, 10);
      if (!local || local < 1 || local > parts.length + withText.length) return;
      const i = local <= parts.length ? parts[local - 1].item.index + 1 : withText[local - parts.length - 1].index + 1;
      if (docMeta[i] && docMeta[i].kind) return;      // a split file: the first part's answer stands
      const k = String((d && d.kind) || "").toLowerCase().trim();
      docMeta[i] = {
        kind: DOC_KINDS.indexOf(k) > -1 ? k : "",
        label: String((d && d.label) == null ? "" : d.label).trim(),
        summary: String((d && d.summary) == null ? "" : d.summary).trim(),
        suggested_component: String((d && d.suggested_component) == null ? "" : d.suggested_component).trim(),
      };
    });

    // Anything this request didn't return gets one more try on its own, before it is reported missing.
    if (!queue[b].retry) {
      const missed = parts.filter(function (part) {
        for (let q = 1; q <= part.pages; q++) if (!seen[(part.item.index + 1) + ":" + (part.pageOffset + q)]) return true;
        return false;
      });
      if (missed.length) {
        console.log("[takeoff index] " + missed.length + " file(s) came back incomplete — reading them again");
        queue.push({ parts: missed, retry: true, pages: missed.reduce(function (s, p) { return s + p.pages; }, 0) });
      }
    }
  }

  // A text document has no title blocks to read: every page of it belongs to the document. Filled
  // in here so it is accounted for exactly like a BOM the model read page by page.
  textDocs.forEach(function (it) {
    const doc = it.index + 1;
    for (let p = 1; p <= docPages[doc - 1]; p++) {
      const k = doc + ":" + p;
      if (seen[k]) continue;
      seen[k] = 1;
      entries.push({ doc: doc, page: p, number: "", title: "", confidence: null, suggested_component: "" });
    }
    if (!docMeta[doc] || !docMeta[doc].kind) {
      docMeta[doc] = Object.assign({ label: "", summary: "", suggested_component: "" }, docMeta[doc] || {},
        { kind: /\b(bom|bill of material|parts? list|material list|cut list)\b/i.test(it.name) ? "bom"
              : /spec|division|section/i.test(it.name) ? "spec" : "other" });
    }
  });

  const grouped = groupPagesIntoSheets(entries);
  grouped.sheets.forEach(function (s) { s.kind = "drawing"; });

  // ---- ONE ENTRY PER ATTACHED FILE, DRAWING OR NOT ------------------------
  // A bill of material, a parts list or a spec section carries no title-block number on any page, so
  // the grouping above returns NOTHING for it and the whole file used to disappear from the
  // estimator's list — 62 of 68 pages counted as "no drawing number" and never seen again. Every page
  // that isn't on a drawing is now gathered into ONE entry per file, tagged kind:"document", so each
  // uploaded file is represented, can be put on a component, and travels into the take-off by name.

  const usedNums = {};
  grouped.sheets.forEach(function (s) { usedNums[normNum(s.number)] = 1; });
  const documents = [], docSheets = [];
  for (let i = 1; i <= docs.length; i++) {
    const meta = docMeta[i] || { kind: "", label: "", summary: "", suggested_component: "" };
    const onSheet = {};
    grouped.sheets.forEach(function (s) {
      if (s.doc === i) (s.page_list || []).forEach(function (p) { onSheet[p] = 1; });
    });
    // Pages the model READ but that carry no drawing number. Pages it never returned stay in
    // pages_missing — those are a read failure to fix, not a document to file.
    const loose = entries.filter(function (e) { return e.doc === i && !e.number && !onSheet[e.page]; })
      .map(function (e) { return e.page; })
      .sort(function (a, b) { return a - b; });
    const namedPages = Object.keys(onSheet).length;
    const kind = meta.kind || (namedPages ? "drawings" : "other");
    const rec = { doc: i, name: names[i - 1] || null, pages: docPages[i - 1],
                  pages_on_drawings: namedPages, pages_loose: loose.length,
                  kind: kind, label: meta.label, summary: meta.summary, entry_number: null,
                  // How the file was READ: as text (a document) or looked at as drawings.
                  read_as: docs[i - 1].kind, read_why: docs[i - 1].why || "", trimmed: docs[i - 1].trimmed || null };
    if (loose.length) {
      // Named from the FILE first: that's the name the estimator uploaded and recognises. The
      // number the model read from inside it is the fallback, and a clash with a real drawing
      // number is disambiguated rather than allowed to collide.
      let num = fileStem(names[i - 1]) || meta.label || ("Document " + i);
      if (usedNums[normNum(num)]) num = num + (kind === "bom" ? " (BOM)" : " (doc)");
      usedNums[normNum(num)] = 1;
      docSheets.push({
        doc: i, number: num,
        title: commonTitle(entries, i, loose) || meta.summary ||
               (kind === "bom" ? "Bill of material / parts list" : kind === "spec" ? "Specification" : "Reference document"),
        pages: [loose[0], loose[loose.length - 1]], page_list: loose, confidence: null,
        suggested_component: meta.suggested_component || "",
        kind: "document", doc_kind: kind, file: names[i - 1] || null, summary: meta.summary,
      });
      rec.entry_number = num;
    }
    documents.push(rec);
  }
  // Keep file order: each file's drawings, then that file's document entry.
  const allSheets = [];
  for (let i = 1; i <= docs.length; i++) {
    grouped.sheets.forEach(function (s) { if (s.doc === i) allSheets.push(s); });
    docSheets.forEach(function (s) { if (s.doc === i) allSheets.push(s); });
  }

  // Reconcile against the real page count: every page either belongs to a drawing, has no
  // drawing number (cover/index/notes), or was never reported. All three are reported.
  const blank = [], missing = [];
  entries.forEach(function (e) { if (!e.number) blank.push({ doc: e.doc, page: e.page }); });
  docPages.forEach(function (n, i) {
    if (n == null) return;
    for (let p = 1; p <= n; p++) if (!seen[(i + 1) + ":" + p]) missing.push({ doc: i + 1, page: p });
  });
  const named = entries.filter(function (e) { return !!e.number; }).length;

  const audit = {
    page_count: totalPages,                       // null ⇒ a PDF wouldn't parse; nothing is claimed
    docs: docPages.map(function (n, i) {
      return { doc: i + 1, name: names[i] || null, pages: n,
               pages_named: entries.filter(function (e) { return e.doc === i + 1 && e.number; }).length };
    }),
    documents: documents,                         // one row per attached file, drawings or not
    doc_entries: docSheets.length,                // how many of those became a non-drawing entry
    sheets: grouped.sheets.length,
    pages_named: named,
    pages_blank: blank,                           // real pages with no title-block number
    pages_missing: missing,                       // pages the model never reported back
    pages_reported_twice: dupPages,               // collapsed on the page key
    split_numbers: grouped.split,                 // same number in non-adjacent page runs
    // "ok" = every page of every PDF was accounted for exactly once. Only then is the
    // drawing count trustworthy without a human eyeballing it.
    ok: (totalPages != null && missing.length === 0 && dupPages === 0),
  };

  return {
    sheets: allSheets,
    documents: documents,
    pages: entries,
    audit: audit,
    batches: queue.length,
    cost_usd: Number(costUsd.toFixed(4)),
    usage: usage,
    modelKey: MODELS[modelKey] ? modelKey : "sonnet",
    modelId: model.id,
  };
}

// -----------------------------------------------------------------------------
//  compareAddenda — WHAT EACH ADDENDUM CHANGED, and what that does to the quote.
//  The take-off reads only the newest issue of each sheet (the intake sets the older one
//  aside so its steel isn't counted twice). This puts each original next to its reissue and
//  reports the differences that matter to a steel fabricator. opts.pairs = [{ sheet, issue,
//  old:{name,b64}, new:{name,b64} }], opts.notices = [{ name, text }] (addendum letters read as
//  text), opts.bom = compact rows for context. Pairs are sent in as many requests as needed.
// -----------------------------------------------------------------------------
const ADDENDA_TOOL = {
  name: "submit_addenda",
  description: "Report what each addendum changed on the structural/misc-metals scope and how it affects the fabricator's quote.",
  input_schema: {
    type: "object",
    properties: {
      sheets: {
        type: "array", description: "ONE entry per sheet pair compared.",
        items: { type: "object", properties: {
          sheet:   { type: "string", description: "Sheet number as given in the pair list." },
          issue:   { type: "string", description: "The addendum, as given (e.g. 'Addendum 6')." },
          impact:  { type: "string", enum: ["none", "minor", "major"], description: "Effect on the fabricator's steel scope: none = no steel change (e.g. a note or concrete change only)." },
          summary: { type: "string", description: "One sentence: what changed on this sheet for the fabricator." },
          changes: { type: "array", items: { type: "object", properties: {
            change:   { type: "string", enum: ["added", "removed", "revised"] },
            what:     { type: "string", description: "The member/detail/note that changed, specific (size, mark, detail number)." },
            location: { type: "string", description: "Grid/area/detail where, as printed." },
            quantity: { type: "string", description: "How much, if it can be read: pieces, LF, or 'n/a'." },
            quote_effect: { type: "string", description: "Effect on the quote: 'adds ~X lb', 'deletes N beams', 'changes finish to galvanized', 'no cost effect'…" },
          }, required: ["change", "what"] } },
        }, required: ["sheet", "impact", "summary"] },
      },
      notices: {
        type: "array", description: "ONE entry per addendum letter/narrative given as text: the items in it that touch the fabricator's scope.",
        items: { type: "object", properties: {
          name:  { type: "string" },
          items: { type: "array", items: { type: "string" }, description: "Steel/misc-metals-relevant items only, each one line." },
        }, required: ["name"] },
      },
      overall: { type: "string", description: "Two or three sentences: the net effect of the addenda on the fabricator's quote." },
    },
    required: ["sheets"],
  },
};
const ADDENDA_SYSTEM =
  "You are a structural steel / miscellaneous metals estimator comparing ORIGINAL drawing sheets with their " +
  "ADDENDUM reissues. For each pair, find what changed that matters to the FABRICATOR: members added, removed or " +
  "resized; connection, base plate or anchor changes; new or deleted details; finish (galvanized/primed) changes; " +
  "lengths, elevations or grid changes that move tonnage. Ignore changes that don't touch steel scope except to say " +
  "impact 'none'. Use revision clouds and delta tags when present, but compare the whole sheet — not every change is " +
  "clouded. Be specific (sizes, marks, grids). Never invent a change; if the sheets look identical, say so. " +
  "Return via submit_addenda.";

async function compareAddenda(opts) {
  opts = opts || {};
  const pairs = Array.isArray(opts.pairs) ? opts.pairs : [];
  const notices = Array.isArray(opts.notices) ? opts.notices : [];
  if (!pairs.length && !notices.length) throw new Error("compareAddenda: pairs[] or notices[] required");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  // Each pair is two PDFs; keep a request under ~24 MB of base64.
  const groups = [];
  let cur = null;
  pairs.forEach(function (p) {
    const len = String(p.old.b64 || "").length + String(p.new.b64 || "").length;
    if (!cur || (cur.pairs.length && cur.len + len > 24 * 1024 * 1024)) { cur = { pairs: [], len: 0 }; groups.push(cur); }
    cur.pairs.push(p); cur.len += len;
  });
  if (!groups.length) groups.push({ pairs: [], len: 0 });

  const out = { sheets: [], notices: [], overall: [], cost_usd: 0 };
  for (let g = 0; g < groups.length; g++) {
    const content = [];
    const lines = [];
    groups[g].pairs.forEach(function (p, k) {
      content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: p.old.b64 } });
      content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: p.new.b64 } });
      lines.push("Pair " + (k + 1) + " — sheet " + p.sheet + " (" + (p.issue || "addendum") + "): document " + (2 * k + 1) +
        ' is the ORIGINAL ("' + p.old.name + '"), document ' + (2 * k + 2) + ' is the REISSUE ("' + p.new.name + '").');
    });
    const withNotices = g === 0 ? notices : [];
    withNotices.forEach(function (n) {
      content.push({ type: "text", text: 'ADDENDUM NOTICE (text) — "' + n.name + '":\n' + String(n.text || "").slice(0, 60000) });
    });
    content.push({ type: "text", text:
      (lines.length ? "SHEET PAIRS:\n" + lines.join("\n") + "\n\n" : "") +
      (withNotices.length ? "Also report the steel-relevant items in each addendum notice above.\n\n" : "") +
      (opts.bom ? "THE CURRENT TAKE-OFF (read from the reissued sheets), for context on what each change affects:\n" + opts.bom + "\n\n" : "") +
      "Compare each pair and report via submit_addenda." });
    const resp = await anthropic.messages.create({
      model: model.id, max_tokens: 8000, system: ADDENDA_SYSTEM,
      tools: [ADDENDA_TOOL], tool_choice: { type: "tool", name: "submit_addenda" },
      messages: [{ role: "user", content: content }],
    });
    out.cost_usd += costOf(resp.usage, model);
    const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
    const r = tu ? tu.input : {};
    const sh = unwrap(r.sheets, []); if (Array.isArray(sh)) out.sheets = out.sheets.concat(sh);
    const nt = unwrap(r.notices, []);
    if (withNotices.length && Array.isArray(nt)) out.notices = out.notices.concat(nt);   // only the request that carried them
    if (r.overall) out.overall.push(String(r.overall));
  }
  return { sheets: out.sheets, notices: out.notices, overall: out.overall.join(" "),
           cost_usd: Number(out.cost_usd.toFixed(4)), modelId: model.id, requests: groups.length };
}

// -----------------------------------------------------------------------------
//  proposeAddendaChanges — AN ADDENDUM AFTER THE TAKE-OFF, AS EDITS THE ESTIMATOR TICKS.
//  compareAddenda reports what changed; this turns that report into row and fitting edits
//  against the CURRENT take-off (hand edits and catalog picks included), addressed by `i`
//  like a revise. Nothing is applied here: the page lists each edit with its reason and the
//  estimator ticks the ones to keep (Mark, 2026-11-29: "addendums come after the quote is
//  started or finished"). opts: { current, addenda:{sheets,notices}, docs:[{name,b64}] the
//  reissued sheets, for sizes and lengths the report left out }.
// -----------------------------------------------------------------------------
const PROPOSAL_ITEM = function (item) {
  const base = CHANGE_ITEM(item);
  return { type: "object", required: ["action", "reason"], properties: Object.assign({}, base.properties, {
    issue:  { type: "string", description: "The addendum this edit comes from, as named in the report (e.g. 'Addendum 4')." },
    reason: { type: "string", description: "One short sentence: the addendum change that requires this edit, with sheet and mark." },
  }) };
};
const ADDENDA_EDIT_TOOL = {
  name: "submit_addenda_changes",
  description: "List the take-off edits the addenda require. Only what changes; every entry not listed stays as it is.",
  input_schema: {
    type: "object",
    properties: {
      row_changes:     { type: "array", items: PROPOSAL_ITEM(ROW_ITEM), description: "Edits to BOM rows, addressed by `i`." },
      fitting_changes: { type: "array", items: PROPOSAL_ITEM(FITTING_ITEM), description: "Edits to pipe fittings, addressed by `i`." },
      not_applied:     { type: "array", items: { type: "string" }, description: "Addendum changes that touch steel but could not be turned into an edit (no size, no quantity, not in this take-off's scope), one line each." },
      notes:           { type: "string", description: "One or two sentences: what the edits do to the take-off overall." },
    },
    required: ["notes"],
  },
};
const ADDENDA_EDIT_SYSTEM =
  "You are a structural steel / miscellaneous metals estimator updating an EXISTING take-off for addenda issued after it was done. " +
  "You are given the addenda report (what each reissued sheet and addendum notice changed), the reissued sheets themselves when " +
  "available, and the CURRENT take-off with every row and fitting carrying its index `i`. List the edits the addenda require:\n" +
  "• A member resized or its count/length changed → `update` that row's `i` with ONLY the fields that change.\n" +
  "• A member deleted by the addendum → `delete` its `i`.\n" +
  "• A new member → `add` a complete row (form_type, size, spec, length, quantity, source_sheet, note citing the addendum), obeying the catalog rules.\n" +
  "Match rows by sheet, mark, size and location; when you can't tell which row a change means, put it in not_applied instead of guessing. " +
  "Never edit a row the addenda don't touch, never restate unchanged fields, never invent a change the report and sheets don't show. " +
  "Changes with no steel effect produce no edit. Every edit names its addendum (`issue`) and a one-sentence `reason`. " +
  "Return via submit_addenda_changes.";

async function proposeAddendaChanges(opts) {
  opts = opts || {};
  const current = opts.current || {};
  const A = opts.addenda || {};
  const sheets = (Array.isArray(A.sheets) ? A.sheets : []).filter(function (x) { return x && x.impact !== "none"; });
  const notices = (Array.isArray(A.notices) ? A.notices : []).filter(function (n) { return n && Array.isArray(n.items) && n.items.length; });
  if (!sheets.length && !notices.length) throw new Error("No steel changes in the addenda report, so there is nothing to apply.");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  const content = [];
  let room = 24 * 1024 * 1024;
  const sent = [];
  (Array.isArray(opts.docs) ? opts.docs : []).forEach(function (d) {
    const len = String(d.b64 || "").length;
    if (!len || len > room) return;
    room -= len; sent.push(d.name);
    content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: d.b64 } });
  });
  content.push({ type: "text", text:
    (sent.length ? "REISSUED SHEETS ATTACHED, in order: " + sent.join(", ") + "\n\n" : "") +
    "ADDENDA REPORT (JSON):\n" + JSON.stringify({ sheets: sheets, notices: notices }) +
    "\n\nCURRENT TAKE-OFF (JSON — every row and fitting carries its index `i`):\n" + JSON.stringify(indexedPackage(current)) + checkedNotes(current) +
    "\n\nList the edits via submit_addenda_changes." });
  const resp = await anthropic.messages.stream({
    model: model.id, max_tokens: EDIT_MAX_OUT,
    system: [{ type: "text", text: ADDENDA_EDIT_SYSTEM }, { type: "text", text: KNOWLEDGE, cache_control: { type: "ephemeral" } }],
    tools: [ADDENDA_EDIT_TOOL], tool_choice: { type: "tool", name: "submit_addenda_changes" },
    messages: [{ role: "user", content: content }],
  }).finalMessage();
  if (resp.stop_reason === "max_tokens") throw new Error("The list of edits was cut off before the AI finished, so none are shown. Compare fewer addenda at a time.");
  const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
  if (!tu) throw new Error("The AI returned no edits.");
  const r = tu.input || {};
  const clean = function (list, n) {
    return (Array.isArray(unwrap(list, [])) ? unwrap(list, []) : []).filter(function (c) {
      if (!c || ["update", "delete", "add"].indexOf(c.action) < 0) return false;
      if (c.action === "add") return c.set && typeof c.set === "object" && Object.keys(c.set).length;
      const i = Number(c.i); return Number.isInteger(i) && i >= 0 && i < n;
    });
  };
  return {
    row_changes: clean(r.row_changes, (current.rows || []).length),
    fitting_changes: clean(r.fitting_changes, (current.fittings || []).length),
    not_applied: Array.isArray(unwrap(r.not_applied, [])) ? unwrap(r.not_applied, []).map(String) : [],
    notes: String(r.notes || ""),
    cost_usd: Number(costOf(resp.usage, model).toFixed(4)), modelId: model.id, sheets_read: sent,
  };
}

// -----------------------------------------------------------------------------
//  gradeAgainstQuote — HOW DID THE TAKE-OFF DO AGAINST THE QUOTE THE SHOP ACTUALLY SENT?
//  Run AFTER a blind take-off, never before: the quote is the answer key, so feeding it in first
//  would make the take-off look right without it being right (Mark, 2026-11-29). Each quote line is
//  matched to the take-off's components; differences in scope, make-vs-buy, finish, material and
//  compliance are listed; and each difference is offered as a GENERAL lesson the shop confirms,
//  stored like a Teach-page lesson (Takeoff_Correction, Source = history). Nothing in the take-off
//  is changed. opts: { takeoff: compact text, quote: {name, b64|text} }.
// -----------------------------------------------------------------------------
const GRADE_TOOL = {
  name: "submit_grade",
  description: "Grade the AI take-off against the fabricator's own quote for the same job.",
  input_schema: {
    type: "object",
    properties: {
      lines: { type: "array", description: "ONE entry per priced or scoped line of the QUOTE, in the quote's order (include 'Not included' lines and detailing).",
        items: { type: "object", properties: {
          quote_line: { type: "string", description: "The quote line, short (e.g. '2 Stairways with landings, mill aluminum w/ 1-3/4\" grating')." },
          price:      { type: "string", description: "The quote's price for it as printed, or '' / 'Not included'." },
          status:     { type: "string", enum: ["matched", "partial", "missed", "excluded_both", "excluded_quote_only"],
                        description: "matched = the take-off has this scope; partial = has it but differs materially; missed = quote has it, take-off does not; excluded_both = both leave it out; excluded_quote_only = quote excludes it but the take-off priced it." },
          takeoff_components: { type: "array", items: { type: "string" }, description: "The take-off component name(s) that cover this line." },
          differences: { type: "array", items: { type: "object", properties: {
            kind: { type: "string", enum: ["scope", "grouping", "make_vs_buy", "finish", "material", "compliance", "quantity", "other"] },
            quote_says: { type: "string" }, takeoff_says: { type: "string" },
          }, required: ["kind", "quote_says", "takeoff_says"] } },
        }, required: ["quote_line", "status"] } },
      extras: { type: "array", description: "The reverse direction: components that ARE IN THE TAKE-OFF (name them exactly as in its COMPONENT lines) but appear NOWHERE in the quote, priced or excluded. Never list a quote line here; a quote line the take-off lacks is status missed in lines. Empty if none.",
        items: { type: "object", properties: { what: { type: "string" }, takeoff_component: { type: "string" }, note: { type: "string" } }, required: ["what"] } },
      lessons: { type: "array", description: "GENERAL rules this shop's quote teaches, for FUTURE jobs of this kind. Each must read as a standing rule, not a fact about this job (no job names, no prices, no quantities). E.g. 'Grating under a stair spec belongs in the stair component, not its own component.' Only lessons a difference above supports.",
        items: { type: "object", properties: {
          rule: { type: "string", description: "One imperative sentence, max 220 characters." },
          kind: { type: "string", enum: ["component_grouping", "spec_to_component", "make_vs_buy", "finish", "compliance", "exclusion", "other"] },
          evidence: { type: "string", description: "What in this quote vs the take-off shows it, one short sentence." },
        }, required: ["rule", "kind", "evidence"] } },
      overall: { type: "string", description: "Two or three sentences: how close the take-off came to the shop's quote and the biggest misses." },
    },
    required: ["lines", "overall"],
  },
};
const GRADE_SYSTEM =
  "You are a senior structural steel / miscellaneous metals estimator grading an AI material take-off against the quote " +
  "the fabricator actually sent for the same job. The QUOTE is the answer key: how this shop splits the job into priced " +
  "items, what it buys out instead of fabricating, finishes, material, compliance (BABA/AIS), and what it excludes. " +
  "Match every quote line to the take-off's components by meaning, not wording. Be strict and specific: a quote line " +
  "the take-off covers under a different grouping is 'matched' with a 'grouping' difference; a buyout the take-off " +
  "fabricates is a 'make_vs_buy' difference; an item the quote excludes that the take-off prices is 'excluded_quote_only'. " +
  "Never invent take-off content: only what the take-off summary shows. Lessons must be general standing rules for future " +
  "jobs of the same kind, each backed by a difference you listed; keep them about how to split, buy, finish, certify or exclude work, " +
  "never about this job's sizes, counts or prices. Return via submit_grade.";

// -----------------------------------------------------------------------------
//  askRegion — "what is in this box?" (Mark 2026-11-29: "a user can apply a square around any part of
//  the drawing and the AI will tell the user if this is in the scope and what is included ... the user
//  can edit or confirm"). One high-resolution crop of a drawing, the job's components and finishes,
//  and the lines already taken off that sheet. Returns what the area shows, whether it is this shop's
//  scope, and the material in it as proposed lines — each marked if the take-off already has it.
//  Nothing is applied: the estimator ticks, edits and adds.
// -----------------------------------------------------------------------------
const REGION_TOOL = {
  name: "submit_region",
  description: "Report what the boxed area of the drawing shows, whether it is in this fabricator's scope, and the material in it.",
  input_schema: {
    type: "object",
    properties: {
      what: { type: "string", description: "One or two plain sentences: what this area of the drawing shows (e.g. 'Section through Platform No. 1: CS12x8.27 stringer, I8x6.18 column on a 1'-0\" x 3/4\" base plate, grating landing')." },
      in_scope: { type: "string", enum: ["in_scope", "partly", "not_in_scope", "unclear"], description: "Is what is shown this fabricator's to supply? partly = some of it is (say which in scope_reason)." },
      scope_reason: { type: "string", description: "Why, briefly, citing the drawing or the components/notes given (e.g. 'concrete pier and rebar are by others; the aluminum column and base plate are the stair's')." },
      component: { type: "string", description: "The job component this area belongs to, EXACTLY as one of the names given; empty if none fits." },
      items: { type: "array", description: "Every piece of material in the box that this shop supplies, one entry per distinct size/length. Read only what is visible in the box.",
        items: { type: "object", properties: {
          description: { type: "string", description: "Short: what the piece is ('stringer', 'base plate', 'landing grating')." },
          form_type: { type: "string", description: "Channel, Angle, Plate, Beam - W, Beam - I, Tube - Square, Pipe, Bar - Flat, Grating, etc." },
          size: { type: "string", description: "As printed, e.g. 'C 12 x 8.27', 'L3 x 3 x 5/16', '3/4\"'. Empty if not readable — never guess a size." },
          material_type: { type: "string", description: "'Aluminum', 'Carbon Steel', 'Stainless Steel'." },
          quantity: { type: "number", description: "How many shown in this box for ONE unit of the component. 0 if it cannot be counted from the box." },
          length_ft: { type: "number", description: "Length of each piece in feet, from dimensions in the box. 0 if not dimensioned." },
          width_ft: { type: "number", description: "Plate/grating width in feet, 0 if not applicable." },
          component: { type: "string", description: "Component name, exactly as given." },
          disposition: { type: "string", enum: ["fabricate", "buyout", "by-others"] },
          already_line: { type: "integer", description: "If the take-off already has this piece, the number of that line from the list given; -1 if it has no line for it." },
          confidence: { type: "number", description: "0-1." },
          note: { type: "string", description: "Where the size/length/count came from, or what is uncertain." },
        }, required: ["description", "form_type", "size", "quantity", "already_line"] } },
      questions: { type: "array", items: { type: "string" }, description: "Anything the estimator should confirm (a count that depends on another view, an unreadable callout)." },
      answer: { type: "string", description: "When THE ESTIMATOR ASKS about a specific value: the direct answer, with the value exactly as printed and where it is (e.g. 'Detail A: 1/4\" fillet weld, all around'). Empty when nothing specific was asked." },
      answer_sure: { type: "boolean", description: "true ONLY when that value is printed clearly in the box (or in the exact printed text given) and you read it directly; false when you inferred it, it is partly hidden, or it is not in the box." },
      matches_takeoff: { type: "string", enum: ["yes", "no", "not_in_takeoff", "not_asked"], description: "Does the value you read match the take-off line(s) given? 'no' = a line carries a different value (say which in answer)." },
    },
    required: ["what", "in_scope", "scope_reason", "items"],
  },
};
const REGION_SYSTEM =
  "You are a steel and aluminum fabrication estimator looking at ONE BOXED AREA cut from a drawing sheet, at full resolution. " +
  "Say what the area shows, whether it is this fabricator's scope, which job component it belongs to, and list the material in it " +
  "via submit_region. Rules: read only what is inside the image — do not assume the rest of the sheet; take sizes exactly as printed " +
  "and leave a size empty rather than guess; count what the box shows for ONE unit; concrete, rebar, precast, anchors supplied by " +
  "others and other trades' equipment are not in scope (say who supplies them when the drawing says); a bought-in item we supply " +
  "(grating, a vendor railing) is in scope with disposition buyout; for each item, if one of the take-off's existing lines (numbered " +
  "below) already covers it, give that line's number in already_line so it is not added twice. A '∠', '?' or stray mark " +
  "right before a three-number size ('?3x3x3/8') is the ANGLE symbol: read it as an angle L3x3x3/8, not a tube.";
async function askRegion(opts) {
  opts = opts || {};
  if (!opts.image) throw new Error("askRegion: image required");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  const comps = (Array.isArray(opts.components) ? opts.components : []).map(function (c) {
    return "- " + String(c.name || "") + (c.finish ? " (finish: " + c.finish + ")" : ""); }).join("\n");
  const lines = (Array.isArray(opts.lines) ? opts.lines : []).slice(0, 200).map(function (l) { return "#" + l.i + " " + l.text; }).join("\n");
  const text = "SHEET: " + String(opts.sheet || "") + (opts.title ? " — " + opts.title : "") + "\n" +
    "The image is a boxed area of that sheet, cropped by the estimator.\n\n" +
    "THE JOB'S COMPONENTS:\n" + (comps || "(none given)") + "\n\n" +
    "LINES THE TAKE-OFF ALREADY HAS ON THIS SHEET:\n" + (lines || "(none)") + "\n\n" +
    (opts.note ? "THE ESTIMATOR ASKS: " + String(opts.note).slice(0, 500) + "\n\n" : "") +
    // Mark 2026-12-03: CAD drawings read as "hard to read". The words printed inside the box, line by line: from the
    // drawing file itself (exact) or, for a drawing with no text in it, read off the image (may hold misreads).
    (opts.printed && String(opts.printed).trim() ? (opts.printed_src === "file"
      ? "TEXT PRINTED IN THE BOX, EXACTLY AS THE DRAWING FILE HOLDS IT (lines top to bottom; trust these sizes, marks, counts and dimensions over what the picture seems to show):\n"
      : "WORDS READ OFF THE IMAGE IN THE BOX (machine-read; may hold misreads, check against the picture):\n") + String(opts.printed).slice(0, 6000) + "\n\n" : "") +
    "Report via submit_region.";
  const resp = await anthropic.messages.stream({
    model: model.id, max_tokens: 4000, system: REGION_SYSTEM,
    tools: [REGION_TOOL], tool_choice: { type: "tool", name: "submit_region" },
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: opts.media_type || "image/jpeg", data: opts.image } },
      { type: "text", text: text } ] }],
  }).finalMessage();
  const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
  if (!tu) throw new Error("The AI returned no answer for this area.");
  const r = tu.input || {};
  const items = (Array.isArray(unwrap(r.items, [])) ? unwrap(r.items, []) : []).filter(function (x) { return x && (x.size || x.description); });
  return { what: String(r.what || ""), in_scope: r.in_scope || "unclear", scope_reason: String(r.scope_reason || ""),
           component: String(r.component || ""), items: items,
           questions: (Array.isArray(unwrap(r.questions, [])) ? unwrap(r.questions, []) : []).map(String),
           answer: String(r.answer || ""), answer_sure: r.answer_sure === true, matches_takeoff: String(r.matches_takeoff || "not_asked"),
           cost_usd: Number(costOf(resp.usage, model).toFixed(4)), modelId: model.id };
}

// -----------------------------------------------------------------------------
//  locateItem — WHERE on the sheet is the value the take-off was unsure of? (Mark 2026-12-03: "can this be
//  part of the AI take-off process where the user can zoom in on areas and AI will scan and note it").
//  The first step of the AI's own zoom check: the whole sheet as a sharp picture (up to 2,576 px on the
//  newer models) with the sheet's exact printed text; the answer is a box around the spot. The drawings
//  view then cuts that box out at full resolution and asks askRegion to read and verify the value.
// -----------------------------------------------------------------------------
const LOCATE_TOOL = {
  name: "submit_location",
  description: "Report where on the drawing sheet the named value is.",
  input_schema: {
    type: "object",
    properties: {
      found: { type: "boolean", description: "true when you can see where the value is on the sheet." },
      x0: { type: "number", description: "Left edge of a box around it, as a fraction of the image width (0 = left, 1 = right)." },
      y0: { type: "number", description: "Top edge, as a fraction of the image height (0 = top, 1 = bottom)." },
      x1: { type: "number", description: "Right edge, fraction of the width." },
      y1: { type: "number", description: "Bottom edge, fraction of the height." },
      where: { type: "string", description: "In shop words: which view, detail, schedule or table it is in (e.g. 'Detail A, base plate weld symbol', 'lintel schedule, SIZE column')." },
    },
    required: ["found", "where"],
  },
};
const LOCATE_SYSTEM =
  "You are a steel fabrication estimator finding ONE item on a drawing sheet so it can be read up close. You get the whole sheet " +
  "as a picture and, when the drawing file holds it, the sheet's exact printed text. Find the view, detail, schedule cell or callout " +
  "the item refers to and box it: the whole table, detail or callout it sits in, generously, so the value and its labels are inside. " +
  "A box can cover a quarter of the sheet when the item is a schedule or a detail. If the item names several places, box the main " +
  "one. If you cannot find it, set found false and say what you looked for. Report via submit_location.";
async function locateItem(opts) {
  opts = opts || {};
  if (!opts.image) throw new Error("locateItem: image required");
  const model = MODELS[opts.modelKey] || MODELS.opus;
  const anthropic = opts.client || new Anthropic();
  const text = "SHEET: " + String(opts.sheet || "") + "\n" +
    "FIND THIS ITEM (the take-off was unsure of it): " + String(opts.item || "").slice(0, 400) + "\n\n" +
    (opts.printed && String(opts.printed).trim() ? "THE SHEET'S PRINTED TEXT, exact, from the drawing file (lines top to bottom):\n" + String(opts.printed).slice(0, 16000) + "\n\n" : "") +
    "Report via submit_location.";
  const resp = await anthropic.messages.stream({
    model: model.id, max_tokens: 2000, system: LOCATE_SYSTEM,
    tools: [LOCATE_TOOL], tool_choice: { type: "tool", name: "submit_location" },
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: opts.media_type || "image/jpeg", data: opts.image } },
      { type: "text", text: text } ] }],
  }).finalMessage();
  const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
  const r = (tu && tu.input) || {};
  const c = function (v) { v = Number(v); return v >= 0 && v <= 1 ? v : null; };
  let box = null;
  if (r.found) {
    const x0 = c(r.x0), y0 = c(r.y0), x1 = c(r.x1), y1 = c(r.y1);
    if (x0 != null && y0 != null && x1 != null && y1 != null && x1 > x0 && y1 > y0) box = { x0: x0, y0: y0, x1: x1, y1: y1 };
  }
  return { found: !!box, box: box, where: String(r.where || ""), cost_usd: Number(costOf(resp.usage, model).toFixed(4)), modelId: model.id };
}

// THE RECOUNT (Mark 2026-12-05: accuracy first). The take-off had fewer pieces of a size than the drawing prints
// tags for (Erie S-102: W24X62 printed 18 times, one run took off 4). The drawing file says exactly where each tag
// is; the AI looks at each one on the sheet and says whether it marks a member to supply or only names a section,
// a detail or a note. recount.js turns the answer into a line to verify.
const RECOUNT_TOOL = {
  name: "submit_recount",
  description: "Classify every printed tag of the size on the sheet.",
  input_schema: {
    type: "object",
    properties: {
      tags: { type: "array", description: "One entry per tag listed, in the same order, with its number.", items: { type: "object", properties: {
        n: { type: "integer", description: "The tag's number from the list." },
        kind: { type: "string", enum: ["member", "reference", "unsure"], description: "member: it labels a piece drawn here that the shop supplies (a beam, column, girt, lintel). reference: it names a section cut, a detail, a schedule heading, a note or a member already counted by another tag. unsure: cannot tell." },
        pieces: { type: "integer", description: "Pieces this tag stands for: 1 unless the drawing says more at it (e.g. '(3)', 'TYP 4 PLACES', a tag on a line of repeated members)." },
        where: { type: "string", description: "Short: grid location or view, e.g. 'line 7 between C and D', 'Section 3/S-301 title'." },
        length_ft: { type: "number", description: "For a member: its length in decimal feet, from the dimension strings printed for that span (e.g. a bay dimensioned 22'-3 5/8\" = 22.302). Leave it out when no dimension gives it; do not scale." },
        length_from: { type: "string", description: "The printed dimension(s) the length came from, exactly as printed." },
      }, required: ["n", "kind"] } },
      note: { type: "string", description: "One or two sentences: what the tags mark, and anything the estimator should check." },
    },
    required: ["tags"],
  },
};
const RECOUNT_SYSTEM =
  "You are a steel fabrication estimator checking a count. A take-off has fewer pieces of one steel size than the drawing prints tags " +
  "for. You get the whole sheet as a picture, the sheet's exact printed text, and every printed tag of that size with its position " +
  "(x across, y down, as fractions of the sheet). Look at the drawing at each position and say what that tag marks. On a framing plan " +
  "a size written along a member is usually one piece; the same size in a section title, a detail, a schedule header or a general note " +
  "is a reference. A callout that says how many places it stands for ('X4 LOCATIONS', 'TYP 4 PLACES', '(2)') counts that many " +
  "pieces ONCE: when two such callouts can be the same places drawn twice (a plan and a section, or one callout per side), give the " +
  "places on one tag and mark the other a reference, so no piece is counted twice. Do not guess a number: classify each tag listed, " +
  "and use 'unsure' when the picture does not show enough.";
async function recountSize(opts) {
  opts = opts || {};
  if (!opts.image) throw new Error("recountSize: image required");
  const model = MODELS[opts.modelKey] || MODELS.opus;
  const anthropic = opts.client || new Anthropic();
  const tags = Array.isArray(opts.tags) ? opts.tags.slice(0, 120) : [];
  const text = "SHEET: " + String(opts.sheet || "") + "\nSIZE: " + String(opts.size || "") + "\n" +
    "PRINTED " + tags.length + " TIMES ON THIS SHEET. THE TAKE-OFF HAS " + Number(opts.counted || 0) + " PIECES OF IT HERE:\n" +
    (String(opts.lines || "").trim() || "(no line)") + "\n\n" +
    "THE TAGS (n: x, y — the words around it):\n" +
    tags.map(function (t, i) { return (i + 1) + ": " + t.x.toFixed(3) + ", " + t.y.toFixed(3) + " — " + String(t.ctx || t.text || "").slice(0, 160); }).join("\n") + "\n\n" +
    (opts.printed && String(opts.printed).trim() ? "THE SHEET'S PRINTED TEXT, exact (lines top to bottom):\n" + String(opts.printed).slice(0, 16000) + "\n\n" : "") +
    "Classify every tag via submit_recount.";
  const resp = await anthropic.messages.stream({
    model: model.id, max_tokens: 6000, system: RECOUNT_SYSTEM,
    tools: [RECOUNT_TOOL], tool_choice: { type: "tool", name: "submit_recount" },
    messages: [{ role: "user", content: [
      { type: "image", source: { type: "base64", media_type: opts.media_type || "image/jpeg", data: opts.image } },
      { type: "text", text: text } ] }],
  }).finalMessage();
  const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
  const r = (tu && tu.input) || {};
  const out = (Array.isArray(r.tags) ? r.tags : []).map(function (t) {
    const L = Number(t.length_ft);
    return { n: Number(t.n) || 0, kind: /^(member|reference|unsure)$/.test(t.kind) ? t.kind : "unsure",
             pieces: Math.max(1, Math.min(50, Math.round(Number(t.pieces) || 1))), where: String(t.where || "").slice(0, 120),
             length_ft: L > 0.5 && L < 200 ? Math.round(L * 10000) / 10000 : null, length_from: String(t.length_from || "").slice(0, 60) };
  }).filter(function (t) { return t.n >= 1 && t.n <= tags.length; });
  return { tags: out, note: String(r.note || "").slice(0, 400), cost_usd: Number(costOf(resp.usage, model).toFixed(4)), modelId: model.id };
}

async function gradeAgainstQuote(opts) {
  opts = opts || {};
  const q = opts.quote || {};
  if (!opts.takeoff) throw new Error("gradeAgainstQuote: takeoff summary required");
  if (!q.b64 && !q.text) throw new Error("gradeAgainstQuote: the quote file is required");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  const content = [];
  if (q.b64) content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: q.b64 } });
  content.push({ type: "text", text:
    (q.text ? "THE SHOP'S QUOTE (" + (q.name || "quote") + "):\n" + String(q.text).slice(0, 60000) + "\n\n"
            : "The document above is the shop's quote (" + (q.name || "quote") + ").\n\n") +
    "THE AI TAKE-OFF FOR THE SAME JOB (summary by component):\n" + String(opts.takeoff).slice(0, 120000) +
    "\n\nGrade the take-off against the quote via submit_grade." });
  const resp = await anthropic.messages.stream({
    model: model.id, max_tokens: 8000, system: GRADE_SYSTEM,
    tools: [GRADE_TOOL], tool_choice: { type: "tool", name: "submit_grade" },
    messages: [{ role: "user", content: content }],
  }).finalMessage();
  const tu = resp.content.find(function (b) { return b.type === "tool_use"; });
  if (!tu) throw new Error("The AI returned no grade.");
  const r = tu.input || {};
  const lines = Array.isArray(unwrap(r.lines, [])) ? unwrap(r.lines, []) : [];
  const score = { matched: 0, partial: 0, missed: 0, excluded_both: 0, excluded_quote_only: 0 };
  lines.forEach(function (l) { if (l && score[l.status] != null) score[l.status]++; });
  return {
    lines: lines,
    // An "extra" must be a component the take-off really has. The model sometimes lists quote lines
    // the take-off lacks here, which are misses, not extras (first live test, 2026-11-29).
    extras: (Array.isArray(unwrap(r.extras, [])) ? unwrap(r.extras, []) : []).filter(function (x) {
      const c = String((x && x.takeoff_component) || "").trim().toLowerCase();
      return c && String(opts.takeoff).toLowerCase().indexOf("component: " + c) > -1;
    }),
    lessons: (Array.isArray(unwrap(r.lessons, [])) ? unwrap(r.lessons, []) : []).filter(function (x) { return x && x.rule; })
      .map(function (x) { return { rule: String(x.rule).slice(0, 240), kind: x.kind || "other", evidence: String(x.evidence || "") }; }),
    overall: String(r.overall || ""), score: score,
    cost_usd: Number(costOf(resp.usage, model).toFixed(4)), modelId: model.id,
  };
}

// -----------------------------------------------------------------------------
//  askDocuments — QUESTIONS AT INTAKE. The review page has a conversation about the
//  finished package; this is the same thing one step earlier, about the DOCUMENTS
//  themselves, before a take-off is spent: "what's in file 2?", "does the BOM cover
//  the handrail?", "which sheets have no material on them?". Answers only — it never
//  edits the scope, so it can't quietly change what the run is about to read.
//  The uploaded PDFs are the cached prefix, so a follow-up question costs a fraction
//  of the first one.
// -----------------------------------------------------------------------------
const ASK_SYSTEM =
  "You are Material Compass AI, helping a steel estimator SET UP a material take-off. The estimator has " +
  "uploaded the documents attached below and is deciding how they break into components and drawings " +
  "before spending a take-off run.\n" +
  "Answer their questions about THESE documents: what a file is, what a sheet shows, which sheets carry " +
  "material and which are layouts/notes, what a bill of material lists, whether something appears anywhere " +
  "in the set, how the sheets group into assemblies.\n" +
  "RULES: (1) Ground every answer in the attached documents and cite where — file name, drawing number, " +
  "page. (2) If the documents don't say, say so plainly; never guess a number, a size or a quantity into " +
  "existence. (3) Be brief — a few sentences or a short list, no headings, no preamble. (4) You are NOT " +
  "doing the take-off: don't list out a full BOM even if asked — say which drawings it would come from and " +
  "that the run will produce it. (5) If the estimator's confirmed scope is included below, use it to answer " +
  "coverage questions (what's placed, what isn't) and point at what to fix on this screen. (6) Plain text only.";

async function askDocuments(opts) {
  opts = opts || {};
  const docs = Array.isArray(opts.docs) ? opts.docs : [];
  const names = Array.isArray(opts.names) ? opts.names : [];
  const thread = Array.isArray(opts.messages) ? opts.messages : [];
  if (!thread.length) throw new Error("askDocuments: messages[] required");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();

  // Documents go as text, drawings as PDFs. A question is ONE request, so when the drawings are
  // more than one request can hold, the first batch goes and the model is told which files it
  // can't see — an honest "not in front of me" beats a request that fails outright.
  const items = docs.length ? await docprep.prepareDocs(docs, names) : [];
  docprep.fitText(items);
  const plan = items.length ? await docprep.planBatches(items) : { batches: [] };
  const sent = plan.batches.length ? plan.batches[0].parts : [];
  const unseen = items.filter(function (it) {
    return it.kind !== "text" && !sent.some(function (p) { return p.item === it; });
  });

  // The documents are the stable prefix of every turn — cache-marked so question 2 onward is cheap.
  const head = [].concat([].concat.apply([], sent.map(docprep.partBlocks)), items.filter(function (it) { return it.kind === "text"; }).map(docprep.textBlock));
  if (head.length) head[head.length - 1].cache_control = { type: "ephemeral" };
  head.push({ type: "text", text:
    (items.length ? "THE ATTACHED DOCUMENTS, in order:\n" + items.map(function (it, i) {
      return (i + 1) + ". " + it.name + (it.kind === "text" ? " (read as text)" : "");
    }).join("\n") + "\n\n" : "") +
    (unseen.length ? "NOT ATTACHED to this question (too large to send together): " +
      unseen.map(function (it) { return it.name; }).join(", ") + ". If the answer needs them, say so.\n\n" : "") +
    (opts.context ? String(opts.context) + "\n\n" : "") +
    "(The estimator's question follows.)" });

  const msgs = [];
  thread.forEach(function (m, i) {
    const role = m.role === "assistant" ? "assistant" : "user";
    const text = String(m.text == null ? "" : m.text);
    if (i === 0) msgs.push({ role: "user", content: head.concat([{ type: "text", text: text }]) });
    else msgs.push({ role: role, content: [{ type: "text", text: text }] });
  });
  if (msgs[msgs.length - 1].role !== "user") msgs.push({ role: "user", content: [{ type: "text", text: "(continue)" }] });

  const resp = await anthropic.messages.create({
    model: model.id,
    max_tokens: 1500,
    system: [{ type: "text", text: ASK_SYSTEM }],
    messages: msgs,
  });
  const reply = resp.content.filter(function (b) { return b.type === "text"; })
    .map(function (b) { return b.text; }).join("\n").trim();
  return { reply: reply || "(no reply)", cost_usd: Number(costOf(resp.usage, model).toFixed(4)),
           usage: resp.usage, modelId: model.id };
}

// -----------------------------------------------------------------------------
//  labelPieces — WHAT EACH PIECE IS, for typical-weld rules (weld-rules.js).
//  Plate marks change from one drawing series to the next (pl196/pl204, pl259/pl260, p248/p250 on
//  one job), so "the base plate" can't be found by mark. This reads the drawings once and names each
//  existing piece mark's job (post, base plate, connection plate…), and counts the welded
//  pipe-to-pipe joints on each drawing — the one count no parts list carries. It never adds,
//  removes or re-sizes a row.
// -----------------------------------------------------------------------------
const LABEL_ROLES = ["post", "top_rail", "mid_rail", "bottom_rail", "rail", "picket", "stub", "toe_plate",
  "base_plate", "connection_plate", "gusset", "bracket", "other"];
const LABEL_TOOL = {
  name: "submit_labels",
  description: "Name each listed piece's job in its assembly, and count the welded pipe-to-pipe joints on each drawing.",
  input_schema: {
    type: "object",
    properties: {
      pieces: { type: "array", description: "One entry per listed piece (drawing + mark).", items: { type: "object", properties: {
        source_sheet: { type: "string" }, member_mark: { type: "string" },
        role: { type: "string", enum: LABEL_ROLES, description: "post = vertical upright; top/mid/bottom_rail = horizontal rails; rail = any other rail run; picket = infill baluster; stub = short pipe piece between fittings or a return; toe_plate = kick plate / flat bar at the walking surface; base_plate = the plate that bears on or fastens to the structure; connection_plate = a plate joining a member to the base plate or structure; gusset = stiffener; bracket = clip/bracket." },
      }, required: ["source_sheet", "member_mark", "role"] } },
      drawings: { type: "array", description: "One entry per drawing listed.", items: { type: "object", properties: {
        source_sheet: { type: "string" },
        pipe_joints: { type: "number", description: "Welded joints where a pipe meets ANOTHER PIPE (end to side, e.g. a rail into a post, or end to end) in ONE assembly of this drawing. Do NOT count pipe-to-elbow/fitting welds or pipe-to-plate welds. Count them on the views; never estimate." },
        elbows: { type: "number", description: "Elbows/bends drawn in ONE assembly of this drawing, for cross-checking. 0 if none." },
        confidence: { type: "number", description: "0.0–1.0 for the joint count." },
        note: { type: "string", description: "How you counted, briefly (e.g. '3 posts × 2 rails = 6 + 2 returns')." },
      }, required: ["source_sheet", "pipe_joints"] } },
    },
    required: ["pieces", "drawings"],
  },
};

async function labelPieces(opts) {
  opts = opts || {};
  const docs = Array.isArray(opts.docs) ? opts.docs : [];
  const pieces = Array.isArray(opts.pieces) ? opts.pieces : [];
  if (!docs.length) throw new Error("labelPieces: no drawings");
  if (!pieces.length) throw new Error("labelPieces: no pieces");
  const model = MODELS[opts.modelKey] || MODELS.sonnet;
  const anthropic = opts.client || new Anthropic();
  const items = await docprep.prepareDocs(docs, Array.isArray(opts.names) ? opts.names : []);
  docprep.fitText(items);
  const plan = await docprep.planBatches(items);
  const texts = items.filter(function (it) { return it.kind === "text"; }).map(docprep.textBlock);
  const bySheet = {};
  pieces.forEach(function (p) { (bySheet[p.source_sheet] = bySheet[p.source_sheet] || []).push(p); });
  const list = Object.keys(bySheet).map(function (s) {
    return "Drawing " + s + ": " + bySheet[s].map(function (p) {
      return (p.member_mark || "(no mark)") + " = " + p.form_type + " " + p.size + (p.length_in ? " × " + p.length_in + '"' : "") + " qty " + p.quantity;
    }).join("; ");
  }).join("\n");
  const out = { pieces: [], drawings: [], cost_usd: 0, requests: 0 };
  const batches = plan.batches.length ? plan.batches : [{ parts: [] }];
  for (let b = 0; b < batches.length; b++) {
    const content = [].concat.apply([], batches[b].parts.map(docprep.partBlocks)).concat(texts);
    content.push({ type: "text", text:
      "THE PIECES ALREADY TAKEN OFF, by drawing (mark = form size × length, qty per assembly):\n" + list + "\n\n" +
      (batches.length > 1 ? "Only part of the drawing set is attached to this request (part " + (b + 1) + " of " + batches.length +
        "). Label ONLY the drawings you can see; leave the others out.\n\n" : "") +
      "For every drawing you can see: give each listed piece its role, and count the welded pipe-to-pipe joints in one assembly. " +
      "Use the marks exactly as listed. A mark that appears on several drawings is the same part: give it the same role on every drawing " +
      "(a 1055 mm XS pipe that is a post on one drawing is a post on all of them). Submit via submit_labels." });
    const resp = await anthropic.messages.create({
      model: model.id, max_tokens: 16000,
      system: "You are Material Compass AI, reading steel fabrication drawings for a shop estimator. You label pieces that " +
        "are already taken off and count welded joints from the views. Never invent a piece; never guess a count you cannot see — " +
        "give confidence ≤ 0.4 and say so in the note.",
      tools: [LABEL_TOOL], tool_choice: { type: "tool", name: "submit_labels" },
      messages: [{ role: "user", content: content }],
    });
    out.cost_usd += costOf(resp.usage, model); out.requests++;
    const tu = resp.content.find(function (x) { return x.type === "tool_use"; });
    const r = tu ? tu.input : {};
    const ps = unwrap(r.pieces, []), ds = unwrap(r.drawings, []);
    if (Array.isArray(ps)) out.pieces = out.pieces.concat(ps.filter(function (p) { return p && LABEL_ROLES.indexOf(p.role) > -1; }));
    if (Array.isArray(ds)) out.drawings = out.drawings.concat(ds.filter(function (d) { return d && d.source_sheet; }));
  }
  out.cost_usd = Number(out.cost_usd.toFixed(4));
  out.modelId = model.id;
  return out;
}

module.exports = { recountSize, locateItem, askRegion, labelPieces, compareAddenda, proposeAddendaChanges, gradeAgainstQuote, applyChanges, indexedPackage, EDIT_TOOL, runTakeoff, reviseTakeoff, chatTakeoff, readSheetIndex, askDocuments, pdfPageCount, groupPagesIntoSheets, MODELS, LOW_CONF, buildTakeoffTool, TAKEOFF_TOOL, costOf };
