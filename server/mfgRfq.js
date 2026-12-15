// =============================================================================
//  mfgRfq.js — the manufacturer sends a material quote (RFQ) to suppliers, off Zoho.
// -----------------------------------------------------------------------------
//  The screen replaces the Zoho Quote Form's UI only. The send itself is ONE addRecord
//  to Quote_Form with its two line subforms nested, so Zoho's own submit workflows run
//  exactly as they do for a human submit: "Assign Quote Number" (MMQ- number, one quote
//  per project), QuoteVerifyInfoBeforeSend, and "Execute Matching and Send Emails"
//  (supplier stock matching, RFQs_Sent / RFQs_Sent_Fittings rows, the emails). The same
//  pattern as the supplier's /quote-submit into Supplier_Verify_Form.
//
//  The lines are built here the way the Quote Form's "Add Material From Project" button
//  (workflow "Populate JeffCalcs Subform") builds them — a field-for-field copy of that
//  Deluge, so the matching engine sees the rows it always has. User-input workflows
//  never fire on an API add, which is why that copy has to happen here.
// =============================================================================

const filestore = require('./filestore');
const rfqFiles = require('./rfqFiles');

const PURCHASE_REPORT = 'Project_Material_Allocated_Detail_Form_Report';
const FITTING_REPORT = 'Project_Allocate_Quote_Form_Report';

// Quote_Form.Quote_Requirements — same choice list the supplier side confirms against.
const QUOTE_REQUIREMENTS = [
  'AIS - Made & Melted in USA', 'API Q1', 'API Q2', 'ASME', 'DFARS 252.225-7009',
  'ISO 14000', 'ISO 14001', 'ISO 17025', 'ISO 22000', 'ISO 45001', 'ISO 50001',
  'ISO 9000', 'ISO 9001', 'MIL-STD-129', 'MTRs Required',
];

// Item Requirements a quote line can ask for. Only values the live form is known to take.
const ITEM_REQUIREMENTS = ['Stock Size', 'Cut To Size'];

// Columns the copy needs that the API only returns when the report shows them. A missing
// Material_Source would let On Hand material be RFQ'd, so the send refuses without it.
const REQUIRED_PURCHASE_COLUMNS = ['Material_Source'];

const lkid = v => (v && typeof v === 'object' ? String(v.ID || '') : (v != null ? String(v) : ''));
const disp = v => (v && typeof v === 'object' ? String(v.zc_display_value != null ? v.zc_display_value : (v.Description || '')) : (v != null ? String(v) : ''));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const truthy = v => v === true || v === 'true';
// A multi-select lookup as IDs. The project reports don't return the *_Multi_Select fields,
// so fall back to the single lookup, the same way the PO populate workflows fill them.
const multi = (v, single) => {
  const ids = (Array.isArray(v) ? v : (v ? [v] : [])).map(lkid).filter(Boolean);
  if (ids.length) return ids;
  const one = lkid(single);
  return one ? [one] : [];
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = n => String(n).padStart(2, '0');
function toZohoDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? MONTHS[Number(m[2]) - 1] + ' ' + m[3] + ',' + m[1] : '';
}
function zohoToday() { const d = new Date(); return MONTHS[d.getMonth()] + ' ' + p2(d.getDate()) + ',' + d.getFullYear(); }
function zohoNow() { const d = new Date(); return zohoToday() + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()); }
// Drop blanks: an empty string sent to a lookup, number or choice field can be rejected.
function clean(o) {
  const out = {};
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v === '' || v == null || (Array.isArray(v) && !v.length)) continue;
    out[k] = v;
  }
  return out;
}

// One structural line, as "Populate JeffCalcs Subform" card 1 builds it.
// ctx.meta[<purchase row id>] = { req, part, note } chosen on the send screen (note already
// carries the "See: <file>" references).
function jeffCalcsRow(s, n, ctx) {
  const lengthFt = num(s.Feet_Length), lengthInchResult = num(s.Length_INCH_Result);
  const m = (ctx.meta && ctx.meta[String(s.ID)]) || {};
  const autoReq = /cut\s*to\s*size/i.test(String(s.Item_QTY_and_Description || '') + ' ' + String(s.Item_Description || '')) ? 'Cut To Size' : 'Stock Size';
  return clean({
    Project_ID: ctx.projectId,
    Project_ID_Number: ctx.projectId,
    Form_Types: lkid(s.Form_Type),
    Material_Types: lkid(s.Material_Type),
    Material_Form_Detail: lkid(s.Specification),
    Form_Type_ID: lkid(s.Form_Type),
    Dim1_Result: s.Dim1_Result,
    Length_INCH: lkid(s.Length_INCH),
    Width_FT: lkid(s.Width_FT),
    Width_INCH: lkid(s.Width_INCH),
    Material: lkid(s.Material),
    Material_ID: lkid(s.Material),
    Project_Material_Allocated_Detail_Form: String(s.ID),
    Weight_Per_FT: s.Weight_Per_FT,
    Width_Full_Text: disp(s.Width_FT) + '-' + disp(s.Width_INCH),
    Dim2_Result: s.Dim2_Result,
    Dim3_Result: s.Dim3_Result,
    Form_Types_Counter: s.Form_Types_Counter,
    Form_Types_String: s.Form_Types_String || disp(s.Form_Type),
    Material_Types_String: s.Material_Types_String || disp(s.Material_Type),
    Total_Plate_Width: s.Total_Plate_Width,
    Full_Item_Description_String: s.Item_Description,   // card 1 sets it twice; the last write wins
    Length_FT: s.Feet_Length,
    Form_Type_Multi_Select: multi(s.Form_Type_Multi_Select, s.Form_Type),
    Material_Type_Multi_Select: multi(s.Material_Type_Multi_Select, s.Material_Type),
    Specification_Multi_Select: multi(s.Specification_Multi_Select, s.Specification),
    Material_Multi_Select: multi(s.Material_Multi_Select, s.Material),
    Length_INCH_Result: s.Length_INCH_Result,
    Quantity: s.QTY,
    Area: s.Area,
    Unit_Weight: s.Unit_Weight,
    CalcWeight: s.CalcWeight,
    Customer_LU: ctx.mfg,
    Quote_Line_Item: n,
    Account_Type: ctx.accountType,
    Full_Description_and_Dimension: s.Item_QTY_and_Description,
    Full_Item_Description_and_Dimension: s.Item_QTY_and_Description,
    Total_Length: Math.round((lengthFt + lengthInchResult / 12) * 10000) / 10000,
    Populate: ['YES'],
    // Field defaults a form submit fills and an API insert does not (every live line carries them).
    // A cut-to-size purchase line asks for Cut To Size, not Stock Size (Mark 2026-11-07).
    // The screen can override either default.
    Item_Requirements: [ITEM_REQUIREMENTS.includes(m.req) ? m.req : autoReq],
    Part_Number: String(m.part || '').trim().slice(0, 100) || 'N/A',
    // The MFG's per-line note to suppliers; the supplier app and RFQ email read it back.
    Supplier_Notes: m.note || '',
    New_Material_Needed: false,
    Revise_by_Manufacture: false,
    Item_Timestamp: ctx.now,
  });
}

// One fitting line, as card 3 builds it. Fitting_Description is a dropdown the Deluge fills
// with ui.add — REST can't write an unlisted dropdown value — so only its _Text twin goes.
function fittingRow(f, n, ctx) {
  const d = k => disp(f[k]);
  return clean({
    MCP_Customer_Project_Form: ctx.projectId,
    Fitting: f.Fitting,
    Fitting_Type: lkid(f.Fitting_Type),
    Fitting_Type_Multi_Select: multi(f.Fitting_Type_Multi_Select, f.Fitting_Type),
    Fitting_Make_Multi_Select: multi(f.Fitting_Make_Multi_Select, f.Fitting_Make),
    Fitting_Specification_Multi_Select: multi(f.Fitting_Specification_Multi_Select, f.Fitting_Specification),
    End_Type_Multi_Select: multi(f.End_Type_Multi_Select, f.End_Type),
    Connection_Type_Multi_Select: multi(f.Connection_Type_Multi_Select, f.Connection_Type),
    Project_Allocate_Quote_Form: String(f.ID),
    Fitting_Type_Original: lkid(f.Fitting_Type_Original) || undefined,
    Fitting_Make_Original: lkid(f.Fitting_Make_Original) || undefined,
    Fitting_Specification_Original: lkid(f.Fitting_Specification_Original) || undefined,
    Fitting_End_Type_Original: lkid(f.Fitting_End_Type_Original) || undefined,
    Fitting_Connection_Type_Original: lkid(f.Fitting_Connection_Type_Original) || undefined,
    Fitting_Description_Text: f.Fitting_Description_Text,
    Fitting_ID: lkid(f.Fitting_ID),
    Fittings_Butt_Weld: lkid(f.Fittings_Butt_Weld),
    Fittings_Socket_Weld: lkid(f.Fittings_Socket_Weld),
    Fitting_Make: lkid(f.Fitting_Make),
    Fitting_Specification: lkid(f.Fitting_Specification),
    End_Type: lkid(f.End_Type),
    Connection_Type: lkid(f.Connection_Type),
    Fitting_Description_with_Item_and_Quantity: 'Item No. ' + (f.Line_Item_Fitting || '') + ' | QTY ' + (f.Quantity || '')
      + ' | ' + d('Fitting_Type') + ' | ' + d('Fitting_Make') + ' | ' + d('End_Type') + ' | ' + d('Connection_Type')
      + ' | ' + d('Fitting_Specification') + ' - ' + (f.Fitting_Description_Text || disp(f.Fitting_Description)),
    Quantity: f.Quantity,
    Total_Weight: f.Total_Weight,
    Weight: f.Weight,
    Line_Item_Fitting: n,
  });
}

// The send screen's per-line choices and drawings, turned into what the quote carries.
//   quotable: [{ id }] in send order (quote line n = index + 1); fittings: raw fitting rows
//   body: { line_meta: { <row id>: { note, req, part } },
//           files: [{ id, all, lines: [row id], fittings: [fitting row id] }], files_note }
//   stored: the project's stored files [{ id, name, size, media_type }]
// Returns { meta, files, note, missing }: meta for jeffCalcsRow, files for the manifest
// (refs as QUOTE line numbers), and the names of chosen files no longer on the project.
function planFiles(quotable, fittings, body, stored) {
  const b = body || {};
  const lineNo = new Map(quotable.map((l, i) => [String(l.id), i + 1]));
  const fitNo = new Map((fittings || []).map((f, i) => [String(f.ID), i + 1]));
  const byId = new Map((stored || []).map(f => [String(f.id), f]));
  const nums = (ids, map) => [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(id => map.has(id)).map(id => map.get(id)))].sort((x, y) => x - y);
  const files = [], missing = [], seen = new Set();
  for (const sel of (Array.isArray(b.files) ? b.files : [])) {
    const id = String((sel && sel.id) || '');
    if (seen.has(id)) continue;
    seen.add(id);
    const f = byId.get(id);
    if (!f) { missing.push(String((sel && sel.name) || 'a file')); continue; }
    // No lines picked at all = for the whole quote.
    const all = !!sel.all || (!(sel.lines || []).length && !(sel.fittings || []).length);
    files.push({ id: f.id, name: f.name, size: f.size, media_type: f.media_type, all,
      lines: all ? [] : nums(sel.lines, lineNo), fittings: all ? [] : nums(sel.fittings, fitNo) });
  }
  const lm = (b.line_meta && typeof b.line_meta === 'object') ? b.line_meta : {};
  const meta = {};
  for (const l of quotable) {
    const m = lm[String(l.id)] || {};
    const n = lineNo.get(String(l.id));
    const names = files.filter(f => !f.all && f.lines.includes(n)).map(f => f.name);
    meta[String(l.id)] = { req: String(m.req || ''), part: String(m.part || ''), note: rfqFiles.lineNote(m.note, names) };
  }
  return { meta, files, missing, note: String(b.files_note || '').trim().slice(0, 2000) };
}

// A quote in one of these states is finished; it can't be revised.
const NOT_REVISABLE = /^(Closed|Cancelled|Purchase Order Pending|Quote Revised)/i;

// How the next revision of `current` (the project's newest quote) is filed. It mirrors the
// Zoho Quote Form's Revise: Original_Quote_Revised = the chain's first quote (which points
// at itself), Quote_To_Be_Revised = the revision being replaced, Revision_Number = next in
// the chain, description prefixed "Rev # n - ". Zoho's success engine reads those fields
// to void the earlier supplier requests and send the new ones.
function revisionPlan(current, quotes) {
  const rootId = lkid(current.Original_Quote_Revised) || String(current.ID);
  const chain = (quotes || []).filter(q => String(q.ID) === rootId || lkid(q.Original_Quote_Revised) === rootId);
  if (!chain.some(q => String(q.ID) === String(current.ID))) chain.push(current);
  const root = chain.find(q => String(q.ID) === rootId) || current;
  const number = Math.max(0, ...chain.map(q => num(q.Revision_Number))) + 1;
  const baseRef = String(root.Reference_Number || current.Reference_Number || '').replace(/\s*\|\s*Rev\s*#.*$/i, '').trim();
  const baseDesc = String(current.Quote_Description || '').replace(/^Rev\s*#\s*\d+\s*-\s*/i, '').trim();
  const status = String(current.Status || '');
  return {
    root_id: rootId,
    replaces_id: String(current.ID),
    replaces_number: current.Reference_Number || '',
    number,
    reference: baseRef,
    base_description: baseDesc,
    allowed: !NOT_REVISABLE.test(status),
    status,
  };
}

function registerMfgRfqRoutes(app, deps) {
  const { fetchAllZohoPages, cachedLookup, cacheBust, sendZohoAwareError, getAccessToken, creatorApiBase, zohoHeaders, axios } = deps;
  const enc = s => encodeURIComponent(s);
  const fail = (res, err) => {
    if (sendZohoAwareError) return sendZohoAwareError(res, err);
    res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  };

  // The shop this request is for. A valid token for another shop is refused even in warn mode.
  function mfgOf(req, res) {
    const q = req.query || {}, b = req.body || {};
    const mfg = String(q.manufacturer_id || b.manufacturer_id || '').trim();
    if (!/^\d+$/.test(mfg) || (req.tenant && req.tenant.kind === 'm' && String(req.tenant.id) !== mfg)) {
      res.status(400).json({ ok: false, error: 'Please reopen this page from Material Compass.' });
      return null;
    }
    return mfg;
  }

  const quotesOf = mfg => cachedLookup('rfq-quotes:' + mfg, 60 * 1000, () =>
    fetchAllZohoPages('/report/All_Quotes?criteria=' + enc('(Customer_Entry_Form==' + mfg + ')')));
  const projectsOf = mfg => cachedLookup('rfq-projects:' + mfg, 60 * 1000, () =>
    fetchAllZohoPages('/report/All_Projects?criteria=' + enc('(MANUFACTURE==' + mfg + ')')));

  // A project's quote, if it has one. The Quote Form allows ONE quote per project, ever;
  // changes go through Revise. (Same rule "Assign Quote Number" enforces at submit.)
  // The map holds the NEWEST record, i.e. the live revision.
  const quoteByProject = quotes => {
    const m = new Map();
    // Newest record wins, so a revised quote reports its current revision, not the original.
    for (const q of quotes) {
      const pid = lkid(q.Project_Number);
      if (pid && (!m.has(pid) || Number(q.ID) > Number(m.get(pid).ID))) m.set(pid, q);
    }
    return m;
  };

  // GET /api/mfg/rfq/projects — the shop's projects, with any quote already on them.
  app.get('/api/mfg/rfq/projects', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    try {
      const [projects, quotes] = await Promise.all([projectsOf(mfg), quotesOf(mfg)]);
      const byProject = quoteByProject(quotes);
      const out = projects.map(p => {
        const q = byProject.get(String(p.ID));
        return {
          id: String(p.ID),
          number: p.Project_Quote_Number || '',
          description: p.Project_Description || '',
          client: disp(p.MFG_Client_Form),
          status: p.Project_Quote_Status || '',
          quote_number: q ? (q.Reference_Number || '') : '',
          quote_status: q ? (q.Status || '') : '',
        };
      }).sort((a, b) => Number(b.id) - Number(a.id));
      res.json({ ok: true, projects: out });
    } catch (err) { fail(res, err); }
  });

  // Everything the screen and the send need for one project.
  async function loadProject(mfg, projectId) {
    const [projects, quotes, purchase, fittings, matches, reps, shop, locations] = await Promise.all([
      projectsOf(mfg),
      quotesOf(mfg),
      fetchAllZohoPages('/report/' + PURCHASE_REPORT + '?criteria=' + enc('(MCP_Customer_Project_Form==' + projectId + ')')),
      fetchAllZohoPages('/report/' + FITTING_REPORT + '?criteria=' + enc('(MCP_Customer_Project_Form==' + projectId + ')')).catch(() => []),
      cachedLookup('rfq-matches:' + mfg, 5 * 60 * 1000, () =>
        fetchAllZohoPages('/report/All_Supplier_Manufacture_Matches?criteria=' + enc('(MANUFACTURE==' + mfg + ')'))),
      cachedLookup('mfg-reps:' + mfg, 10 * 60 * 1000, () =>
        fetchAllZohoPages('/report/All_Company_Representatives?criteria=' + enc('(Manufacture==' + mfg + ')'))),
      cachedLookup('rfq-shop:' + mfg, 10 * 60 * 1000, () =>
        fetchAllZohoPages('/report/Customer_Entry_Report?criteria=' + enc('(ID==' + mfg + ')'))),
      locationsOf(mfg),
    ]);
    const project = projects.find(p => String(p.ID) === String(projectId));
    if (!project) return null;
    const existing = quoteByProject(quotes).get(String(projectId)) || null;
    const revision = existing ? revisionPlan(existing, quotes) : null;
    const missingColumns = purchase.length
      ? REQUIRED_PURCHASE_COLUMNS.filter(c => !purchase.some(r => Object.prototype.hasOwnProperty.call(r, c)))
      : [];
    const sorted = purchase.slice().sort((a, b) => num(a.Line_Item) - num(b.Line_Item));
    // Same selection as card 1: not already on a quote, and not On Hand (blank counts as purchase).
    const lines = sorted.map(s => ({
      raw: s,
      id: String(s.ID),
      line: s.Line_Item || '',
      description: s.Item_Description || s.Description || '',
      qty: num(s.QTY),
      weight: num(s.CalcWeight),
      // What jeffCalcsRow fills in when the screen leaves Item Requirements alone.
      req_default: /cut\s*to\s*size/i.test(String(s.Item_QTY_and_Description || '') + ' ' + String(s.Item_Description || '')) ? 'Cut To Size' : 'Stock Size',
      on_hand: s.Material_Source === 'On Hand',
      already_quoted: truthy(s.Material_Used_For_Original_Material_Quote),
    }));
    return {
      project, existing, revision, missingColumns, lines,
      fittings: fittings.slice().sort((a, b) => num(a.Line_Item_Fitting) - num(b.Line_Item_Fitting)),
      matches, reps, locations,
      accountType: (shop[0] && shop[0].Type_Of_Material_Needs) || '',
    };
  }

  // The shop's own locations (Add Outside Supplier needs one: "Your Location"). Rarely change.
  const locationsOf = mfg => cachedLookup('rfq-locs:' + mfg, 30 * 60 * 1000, () =>
    fetchAllZohoPages('/report/All_Company_Locations?criteria=' + enc('(Manaufacture==' + mfg + ')')).catch(() => []));

  // The supplier picker, from the shop's match rows.
  // Suppliers with no login (Register = "No"): they get RFQs by email only. Same cache key
  // and report as supplier.js's directory, so it's one shared call.
  const outsideIds = async () => {
    try {
      const rows = await cachedLookup('supplier-directory', 5 * 60 * 1000, () => fetchAllZohoPages('/report/Supplier_Entry_Report'));
      return new Set(rows.filter(r => /^no$/i.test(String(r.Register || '').trim())).map(r => String(r.ID)));
    } catch (e) { return new Set(); }
  };
  // A NO from either side = no RFQs to that pair (shop paused it on the Suppliers page, or the
  // supplier declined the shop). The send refuses them even if a stale page ticks them.
  const matchDeclined = m => /^NO/i.test(m.Supplier_Accept_Quotes_From_Manufacture || '') || /^NO/i.test(m.Manufacture_Accept_Quotes_From_Supplier || '');
  const declinedNames = (ids, byId) => ids.map(id => byId.get(id)).filter(m => m && matchDeclined(m))
    .map(m => (m.SUPPLIER && (m.SUPPLIER.Company_Name || m.SUPPLIER.zc_display_value)) || 'A supplier');
  const supplierList = (matches, outside) => matches
    .filter(m => lkid(m.SUPPLIER) && !truthy(m.Hide_Supplier_From_Matching))
    .map(m => ({
      match_id: String(m.ID),
      supplier_id: lkid(m.SUPPLIER),
      email_only: !!(outside && outside.has(lkid(m.SUPPLIER))),
      name: (m.SUPPLIER && (m.SUPPLIER.Company_Name || m.SUPPLIER.zc_display_value)) || 'Supplier',
      accepts: /^YES/i.test(m.Supplier_Accept_Quotes_From_Manufacture || ''),
      declined: matchDeclined(m),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // GET /api/mfg/rfq/project?project_id= — lines, fittings, suppliers and contacts.
  app.get('/api/mfg/rfq/project', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const projectId = String(req.query.project_id || '').trim();
    if (!/^\d+$/.test(projectId)) return res.status(400).json({ ok: false, error: 'Choose a project.' });
    try {
      const p = await loadProject(mfg, projectId);
      if (!p) return res.status(404).json({ ok: false, error: 'Project not found for this shop.' });
      const pr = p.project;
      // Add-suppliers mode (?add_to=<quote id>): which suppliers already have this quote.
      const addTo = String(req.query.add_to || '').trim();
      const adding = !!(addTo && p.existing && String(p.existing.ID) === addTo);
      const sent = adding ? await sentSupplierIds(addTo) : null;
      res.json({
        ok: true,
        add_mode: adding ? { quote_id: addTo, allowed: ADDABLE.test(p.existing.Status || ''), sent_supplier_ids: [...sent] } : null,
        add_to_stale: !!(addTo && !adding),
        project: {
          id: String(pr.ID), number: pr.Project_Quote_Number || '', description: pr.Project_Description || '',
          client: disp(pr.MFG_Client_Form), client_id: lkid(pr.MFG_Client_Form),
          status: pr.Project_Quote_Status || '', rep_id: lkid(pr.Manufacture_Representative),
        },
        existing_quote: p.existing ? {
          id: String(p.existing.ID), number: p.existing.Reference_Number || '', status: p.existing.Status || '',
          revision: p.revision.number, can_revise: p.revision.allowed, description: p.revision.base_description,
        } : null,
        missing_columns: p.missingColumns,
        lines: p.lines.map(({ raw, ...l }) => l),
        fittings: p.fittings.map(f => ({
          id: String(f.ID), line: f.Line_Item_Fitting || '', qty: num(f.Quantity), weight: num(f.Total_Weight),
          description: [disp(f.Fitting_Type), disp(f.Fitting_Make), disp(f.End_Type), disp(f.Connection_Type), disp(f.Fitting_Specification)]
            .filter(Boolean).join(' · ') + (f.Fitting_Description_Text ? '  ·  ' + f.Fitting_Description_Text : ''),
        })),
        suppliers: supplierList(p.matches, await outsideIds()),
        contacts: p.reps.map(r => ({ id: String(r.ID), name: disp(r.Name).trim() || r.Email || '',
          // Which of the shop's locations this rep works at (rep.Location is multi-select).
          location_ids: (Array.isArray(r.Location) ? r.Location : r.Location ? [r.Location] : []).map(x => String((x && x.ID) || x)).filter(Boolean) })),
        locations: p.locations.map(l => ({ id: String(l.ID), name: disp(l.Location_Name) || disp(l) || 'Location' })),
        requirements: QUOTE_REQUIREMENTS,
        item_requirements: ITEM_REQUIREMENTS,
        account_type: p.accountType,
        // Burn-out drawings added on this screen before (never the take-off drawings).
        files: projectFiles(projectId),
      });
    } catch (err) { fail(res, err); }
  });

  // ── Drawings to send with the quote ────────────────────────────────────────────────
  // Kept in the project's file store; the RFQ email attaches them and the supplier quote
  // page lists them. See rfqFiles.js.
  const shapeFile = f => ({ id: f.id, name: f.name, size: f.size, kind: f.kind, media_type: f.media_type, added: f.added });
  // Only files added on this screen (kind 'rfq'): burn-out details made for the supplier
  // (CAD / PDF). The project's take-off and intake drawings are never offered or sent.
  function projectFiles(projectId) {
    try { return filestore.listFiles('project', projectId).filter(f => f.kind === 'rfq').map(shapeFile); } catch (e) { return []; }
  }
  async function ownsProject(mfg, projectId) {
    const projects = await projectsOf(mfg);
    return projects.some(p => String(p.ID) === String(projectId));
  }

  // POST /api/mfg/rfq/files { project_id, files: [{ name, media_type, data (base64) }] }
  app.post('/api/mfg/rfq/files', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const b = req.body || {};
    const projectId = String(b.project_id || '').trim();
    if (!/^\d+$/.test(projectId)) return res.status(400).json({ ok: false, error: 'Choose a project.' });
    try {
      if (!(await ownsProject(mfg, projectId))) return res.status(404).json({ ok: false, error: 'Project not found for this shop.' });
      const incoming = (Array.isArray(b.files) ? b.files : []).map(f => ({ name: f.name, media_type: f.media_type, data: f.data, kind: 'rfq' }));
      if (!incoming.length) return res.status(400).json({ ok: false, error: 'No file was sent.' });
      const out = filestore.saveFiles('project', projectId, incoming);
      res.json({ ok: true, saved: out.saved.map(shapeFile), rejected: out.rejected, files: projectFiles(projectId) });
    } catch (err) { res.status(400).json({ ok: false, error: String((err && err.message) || err) }); }
  });

  // GET /api/mfg/rfq/file?project_id=&file_id= — open a drawing from the send screen.
  app.get('/api/mfg/rfq/file', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const projectId = String(req.query.project_id || '').trim(), fileId = String(req.query.file_id || '').trim();
    if (!/^\d+$/.test(projectId) || !/^[a-f0-9]{8,40}$/.test(fileId)) return res.status(400).send('Bad request.');
    try {
      if (!(await ownsProject(mfg, projectId))) return res.status(404).send('Not found.');
      const got = filestore.readFile('project', projectId, fileId);
      if (!got || got.rec.kind !== 'rfq') return res.status(404).send('Not found.');
      res.setHeader('Content-Type', got.rec.media_type);
      res.setHeader('Content-Disposition', 'inline; filename="' + got.rec.name.replace(/"/g, '') + '"');
      res.send(got.buf);
    } catch (err) { res.status(400).send(String((err && err.message) || err)); }
  });

  // POST /api/mfg/rfq/files/remove { project_id, file_id } — only files added on this
  // screen; drawings from intake or the take-off are left alone.
  app.post('/api/mfg/rfq/files/remove', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const b = req.body || {};
    const projectId = String(b.project_id || '').trim(), fileId = String(b.file_id || '').trim();
    if (!/^\d+$/.test(projectId) || !/^[a-f0-9]{8,40}$/.test(fileId)) return res.status(400).json({ ok: false, error: 'Bad request.' });
    try {
      if (!(await ownsProject(mfg, projectId))) return res.status(404).json({ ok: false, error: 'Project not found for this shop.' });
      const f = filestore.listFiles('project', projectId).find(x => x.id === fileId);
      if (!f || f.kind !== 'rfq') return res.json({ ok: true, files: projectFiles(projectId) });
      filestore.removeFile('project', projectId, fileId);
      res.json({ ok: true, files: projectFiles(projectId) });
    } catch (err) { res.status(400).json({ ok: false, error: String((err && err.message) || err) }); }
  });

  // ── Add suppliers to a quote already sent ──────────────────────────────────────────
  // The Zoho "Add Suppliers To Send" page only re-saves the Quote_Form with more suppliers
  // ticked; "Execute Matching and Send Emails" (Created or Edited) then creates RFQ lines and
  // emails for suppliers that don't have them yet. We do the same re-save over the API.
  // Only while the quote is still collecting responses: the re-save also sets
  // Status = "Submitted - Waiting Responses", which would undo a later status.
  const ADDABLE = /^(Open|Submitted)/i;
  // Suppliers this quote already went to (structural or fittings), as Supplier_Entry ids.
  const sentSupplierIds = quoteId => cachedLookup('rfq-sent-to:' + quoteId, 60 * 1000, async () => {
    const [rs, rf] = await Promise.all([
      fetchAllZohoPages('/report/All_RFQs_Sent_Report?criteria=' + enc('(Quote_LU==' + quoteId + ')')).catch(() => []),
      fetchAllZohoPages('/report/RFQs_Sent_Fittings_Report?criteria=' + enc('(Quote_LU==' + quoteId + ')')).catch(() => []),
    ]);
    return [...new Set([...rs, ...rf].map(r => lkid(r.Supplier_LU)).filter(Boolean))];
  }).then(a => new Set(a));

  // POST /api/mfg/rfq/add-suppliers { project_id, quote_id, supplier_match_ids }
  app.post('/api/mfg/rfq/add-suppliers', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const b = req.body || {};
    const projectId = String(b.project_id || '').trim(), quoteId = String(b.quote_id || '').trim();
    const matchIds = Array.isArray(b.supplier_match_ids) ? b.supplier_match_ids.map(String).filter(x => /^\d+$/.test(x)) : [];
    if (!/^\d+$/.test(projectId) || !/^\d+$/.test(quoteId)) return res.status(400).json({ ok: false, error: 'Please reopen this page from Material Compass.' });
    if (!matchIds.length) return res.status(400).json({ ok: false, error: 'Choose at least one supplier to add.' });
    try {
      const p = await loadProject(mfg, projectId);
      if (!p) return res.status(404).json({ ok: false, error: 'Project not found for this shop.' });
      if (!p.existing || String(p.existing.ID) !== quoteId) {
        return res.status(409).json({ ok: false, error: 'This quote has been revised since the page opened. Reload the page and try again. Nothing was sent.' });
      }
      if (!ADDABLE.test(p.existing.Status || '')) {
        return res.status(409).json({ ok: false, error: 'Quote ' + (p.existing.Reference_Number || '') + ' is ' + (p.existing.Status || 'closed') + ', so suppliers can\'t be added. Nothing was sent.' });
      }
      const byId = new Map(p.matches.map(m => [String(m.ID), m]));
      if (matchIds.some(id => !byId.has(id))) return res.status(400).json({ ok: false, error: 'One or more suppliers are not matched to your shop.' });
      const paused = declinedNames(matchIds, byId);
      if (paused.length) return res.status(400).json({ ok: false, error: paused.join(', ') + (paused.length > 1 ? ' are' : ' is') + ' paused (no RFQs). Turn them back on under Shop setup, Suppliers, or untick them. Nothing was sent.' });
      bust('rfq-sent-to:' + quoteId);
      const sent = await sentSupplierIds(quoteId);
      const fresh = matchIds.filter(id => !sent.has(lkid(byId.get(id).SUPPLIER)));
      if (!fresh.length) return res.status(400).json({ ok: false, error: 'Those suppliers already have this quote. Nothing was sent.' });
      // Keep everyone already on the quote ticked, plus the new ones. The engine skips
      // suppliers that already have their RFQ lines.
      const keep = p.matches.filter(m => sent.has(lkid(m.SUPPLIER))).map(m => String(m.ID));
      const choices = [...new Set([...keep, ...fresh])];
      // For the RFQ email Material Compass sends these suppliers (supplier.js rfq hook):
      // they're new to this quote (no "REVISED" wording) and get the date chosen here.
      const dueIso = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || '')) ? String(b.due_date) : '';
      const dueTxt = dueIso ? new Date(dueIso + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
      fresh.forEach(id => {
        try { require('./filestore').writeJson('rfqadd-' + quoteId + '-' + lkid(byId.get(id).SUPPLIER) + '.json', { due: dueTxt, at: new Date().toISOString() }); }
        catch (e) { console.error('[add-suppliers] note not saved', e.message); }
      });
      const token = await getAccessToken();
      let r;
      try {
        r = await axios.patch(creatorApiBase() + '/report/All_Quotes/' + quoteId, { data: { Structural_Match_Choices: choices } },
          { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
      } catch (e) {
        const d = e.response && e.response.data;
        return res.status(502).json({ ok: false, error: 'The quote could not be updated. Nothing was sent.', reasons: reasonsOf(d), detail: d || e.message });
      }
      if (!r.data || r.data.code !== 3000) {
        return res.status(502).json({ ok: false, error: 'The quote could not be updated. Nothing was sent.', reasons: reasonsOf(r.data), detail: r.data });
      }
      bust('rfq-sent-to:' + quoteId); bust('rfq-quotes:' + mfg); bust('mfg-sent-rfqs:' + mfg);
      res.json({ ok: true, quote_id: quoteId, quote_number: p.existing.Reference_Number || '', added: fresh.length,
        names: fresh.map(id => { const s = byId.get(id).SUPPLIER; return (s && (s.Company_Name || s.zc_display_value)) || 'Supplier'; }) });
    } catch (err) { fail(res, err); }
  });

  // POST /api/mfg/rfq/add-supplier — a supplier the shop works with that isn't on the
  // platform (or is, under another shop). Files an "Add Outside Supplier" record; its
  // "OS Create Supplier" success workflow does the rest: dedupe (company email, contact email,
  // rep email, domain) -> supplier (Register = No) -> location -> rep -> junction -> rep match.
  // Returns the refreshed picker and the match(es) that are new, so the screen can tick them.
  const OS_MATERIAL = ['Structural And Pipe', 'Fittings And Pipe', 'Structural Pipe And Fittings'];
  const OS_POSITION = ['Inside Sales', 'Outside Sales', 'Production Manager'];
  app.post('/api/mfg/rfq/add-supplier', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const b = req.body || {};
    const t = v => String(v == null ? '' : v).trim();
    const email = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t(v));
    const missing = [];
    if (!t(b.company)) missing.push('company name');
    const digits = t(b.phone).replace(/\D/g, '');
    if (digits.length < 10) missing.push('company phone');
    if (!t(b.address1) || !t(b.city) || !t(b.state) || !t(b.zip)) missing.push('address (street, city, state, ZIP)');
    if (!t(b.first_name) || !t(b.last_name)) missing.push('contact first and last name');
    if (!email(b.contact_email)) missing.push('a valid contact email');
    if (t(b.company_email) && !email(b.company_email)) missing.push('a valid company email (or leave it blank)');
    if (missing.length) return res.status(400).json({ ok: false, error: 'Please add ' + missing.join(', ') + '.' });
    try {
      const [matchesBefore, reps, locations] = await Promise.all([
        cachedLookup('rfq-matches:' + mfg, 5 * 60 * 1000, () =>
          fetchAllZohoPages('/report/All_Supplier_Manufacture_Matches?criteria=' + enc('(MANUFACTURE==' + mfg + ')'))),
        cachedLookup('mfg-reps:' + mfg, 10 * 60 * 1000, () =>
          fetchAllZohoPages('/report/All_Company_Representatives?criteria=' + enc('(Manufacture==' + mfg + ')'))),
        locationsOf(mfg),
      ]);
      // Your Location / Your Rep must be this shop's own.
      const locId = t(b.location_id) && locations.some(l => String(l.ID) === t(b.location_id)) ? t(b.location_id) : (locations[0] ? String(locations[0].ID) : '');
      // The rep must work at that location (a rep with no location set counts everywhere).
      const locsOf = r => (Array.isArray(r.Location) ? r.Location : r.Location ? [r.Location] : []).map(x => String((x && x.ID) || x)).filter(Boolean);
      const repsAt = reps.filter(r => { const l = locsOf(r); return !l.length || l.includes(locId); });
      const repId = t(b.rep_id) && repsAt.some(r => String(r.ID) === t(b.rep_id)) ? t(b.rep_id) : (repsAt[0] ? String(repsAt[0].ID) : '');
      if (!locId) return res.status(409).json({ ok: false, error: 'Your shop needs at least one location set up first.' });
      if (!repId) {
        const ln = disp((locations.find(l => String(l.ID) === locId) || {}).Location_Name) || 'that location';
        return res.status(409).json({ ok: false, error: 'No reps are assigned to ' + ln + '. Choose another location, or add a rep to it on your Manufacture Profile.' });
      }

      const data = clean({
        OS_Manufacturer: mfg,
        OS_MFG_Location: locId,
        OS_MFG_Rep: repId,
        OS_Company_Name: t(b.company),
        // The setup workflow needs a company email; fall back to the contact's.
        OS_Company_Email: t(b.company_email) || t(b.contact_email),
        OS_Phone: '+' + (digits.length === 10 ? '1' + digits : digits),
        OS_Address: { address_line_1: t(b.address1), address_line_2: t(b.address2), district_city: t(b.city), state_province: t(b.state), postal_code: t(b.zip), country: t(b.country) || 'United States' },
        OS_Material_Serviced: OS_MATERIAL.includes(t(b.material)) ? t(b.material) : '',
        OS_Contact_Name: { first_name: t(b.first_name), last_name: t(b.last_name) },
        OS_Contact_Email: t(b.contact_email),
        OS_Position: OS_POSITION.includes(t(b.position)) ? t(b.position) : '',
      });
      const token = await getAccessToken();
      let r;
      try {
        r = await axios.post(creatorApiBase() + '/form/Add_Outside_Supplier', { data }, { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
      } catch (e) {
        const d = e.response && e.response.data;
        return res.status(502).json({ ok: false, error: 'The supplier could not be added.', reasons: reasonsOf(d), detail: d || e.message });
      }
      if (!r.data || r.data.code !== 3000) {
        return res.status(502).json({ ok: false, error: 'The supplier could not be added.', reasons: reasonsOf(r.data), detail: r.data });
      }
      // The workflow has run by now. It writes the supplier it created OR reused
      // (dedupe by company email, contact email, rep email, then email domain) into
      // OS_Supplier. Read that back (1 call), then re-read the matches (1 call).
      const osId = r.data.data && r.data.data.ID;
      let osSupplierId = '', osSupplierName = '';
      if (osId) {
        try {
          const g = await axios.get(creatorApiBase() + '/report/Add_Outside_Supplier_Report?field_config=all&criteria=' + enc('(ID==' + osId + ')'), { headers: zohoHeaders(token) });
          const rec = g.data && g.data.data && g.data.data[0];
          const s = rec && rec.OS_Supplier;
          osSupplierId = s ? String(s.ID || '') : '';
          osSupplierName = s ? String(s.Company_Name || s.zc_display_value || '') : '';
          console.log('[add-supplier] OS', osId, 'result:', rec && rec.OS_Result);
        } catch (e) { console.error('[add-supplier] read-back failed', e.message); }
      }
      bust('rfq-matches:' + mfg);
      const matchesAfter = await cachedLookup('rfq-matches:' + mfg, 5 * 60 * 1000, () =>
        fetchAllZohoPages('/report/All_Supplier_Manufacture_Matches?criteria=' + enc('(MANUFACTURE==' + mfg + ')')));
      const before = new Set(matchesBefore.map(m => String(m.ID)));
      bust('supplier-directory');
      const suppliers = supplierList(matchesAfter, await outsideIds());
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const hit = osSupplierId
        ? suppliers.filter(s => s.supplier_id === osSupplierId)
        : suppliers.filter(s => !before.has(s.match_id) || norm(s.name) === norm(b.company));
      const isNew = hit.some(s => !before.has(s.match_id));
      const reusedOther = osSupplierName && norm(osSupplierName) !== norm(b.company);
      let message;
      if (!hit.length) message = 'The supplier details were saved, but the supplier could not be set up for quoting. Please let support know.';
      else if (isNew) message = 'Added ' + hit[0].name + '. They are ticked below and will get the quote by email.';
      else if (reusedOther) message = 'That contact email already belongs to ' + hit[0].name + ', so ' + hit[0].name + ' is ticked below instead of adding ' + t(b.company) + '. To add ' + t(b.company) + ' as a separate supplier, use an email that is only theirs.';
      else message = hit[0].name + ' was already in your suppliers, so it is ticked below.';
      res.json({
        ok: true, suppliers,
        added_match_ids: hit.map(s => s.match_id),
        already_matched: hit.length > 0 && !isNew,
        reused_other: !!(hit.length && !isNew && reusedOther),
        message,
      });
    } catch (err) { fail(res, err); }
  });

  // POST /api/mfg/rfq/send — create the Quote_Form; Zoho's submit workflows do the rest.
  app.post('/api/mfg/rfq/send', async (req, res) => {
    const mfg = mfgOf(req, res); if (!mfg) return;
    const b = req.body || {};
    const projectId = String(b.project_id || '').trim();
    const matchIds = Array.isArray(b.supplier_match_ids) ? b.supplier_match_ids.map(String).filter(x => /^\d+$/.test(x)) : [];
    if (!/^\d+$/.test(projectId)) return res.status(400).json({ ok: false, error: 'Choose a project.' });
    if (!matchIds.length) return res.status(400).json({ ok: false, error: 'Choose at least one supplier.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || ''))) return res.status(400).json({ ok: false, error: 'Choose the date responses are due.' });
    try {
      const p = await loadProject(mfg, projectId);
      if (!p) return res.status(404).json({ ok: false, error: 'Project not found for this shop.' });
      // A revise names the quote it replaces, so a stale screen can't revise the wrong one.
      const reviseId = String(b.revise_quote_id || '').trim();
      const rev = reviseId ? p.revision : null;
      if (reviseId) {
        if (!p.existing || String(p.existing.ID) !== reviseId) {
          return res.status(409).json({ ok: false, error: 'This quote was changed since the page opened. Reload the page and try again. Nothing was sent.' });
        }
        if (!rev.allowed) {
          return res.status(409).json({ ok: false, error: 'Quote ' + (p.existing.Reference_Number || '') + ' is ' + rev.status + ', so it can\'t be revised. Nothing was sent.' });
        }
      } else if (p.existing) {
        return res.status(409).json({ ok: false, error: 'This project already has quote ' + (p.existing.Reference_Number || '') + '. Revise that quote instead.' });
      }
      if (p.missingColumns.length) {
        return res.status(409).json({ ok: false, error: 'The project material report is missing column(s): ' + p.missingColumns.join(', ') + '. Without them On Hand material could be sent out, so nothing was sent.' });
      }
      // Only the shop's own matches can be sent to.
      const mine = new Set(p.matches.map(m => String(m.ID)));
      const bad = matchIds.filter(id => !mine.has(id));
      if (bad.length) return res.status(400).json({ ok: false, error: 'One or more suppliers are not matched to your shop.' });
      const paused = declinedNames(matchIds, new Map(p.matches.map(m => [String(m.ID), m])));
      if (paused.length) return res.status(400).json({ ok: false, error: paused.join(', ') + (paused.length > 1 ? ' are' : ' is') + ' paused (no RFQs). Turn them back on under Shop setup, Suppliers, or untick them. Nothing was sent.' });

      // A revision replaces the whole quote, so it re-sends every purchase line, including
      // the ones the earlier revision flagged as quoted. Fittings always come straight from
      // the project's fitting rows, so a revision can't lose them.
      const quotable = p.lines.filter(l => !l.on_hand && (rev || !l.already_quoted));
      const plan = planFiles(quotable, p.fittings, b, projectFiles(projectId));
      if (plan.missing.length) {
        return res.status(409).json({ ok: false, error: plan.missing.join(', ') + (plan.missing.length > 1 ? ' are' : ' is') + ' no longer on this project. Reload the page and choose the drawings again. Nothing was sent.' });
      }
      const ctx = { mfg, projectId, accountType: p.accountType, now: zohoNow(), meta: plan.meta };
      const jc = quotable.map((l, i) => jeffCalcsRow(l.raw, i + 1, ctx));
      const fit = p.fittings.map((f, i) => fittingRow(f, i + 1, ctx));
      if (!jc.length && !fit.length) return res.status(400).json({ ok: false, error: 'This project has no material or fittings to quote.' });
      const structWt = Math.round(quotable.reduce((s, l) => s + l.weight, 0) * 100) / 100;
      const fitWt = Math.round(p.fittings.reduce((s, f) => s + num(f.Total_Weight), 0) * 100) / 100;

      const pr = p.project;
      const contact = String(b.contact_id || '').trim() || lkid(pr.Manufacture_Representative);
      const reqs = Array.isArray(b.requirements) ? b.requirements.filter(r => QUOTE_REQUIREMENTS.includes(r)) : [];
      const desc = String(b.description || pr.Project_Description || '').trim().replace(/^Rev\s*#\s*\d+\s*-\s*/i, '');
      const data = clean({
        Customer_Entry_Form: mfg,
        MFG_Customer: lkid(pr.MFG_Client_Form),
        Project_Number: projectId,
        Contact_Name: /^\d+$/.test(contact) ? contact : '',
        Quote_Description: rev ? 'Rev # ' + rev.number + ' - ' + desc : desc,
        Date_field: zohoToday(),
        Requested_Responses_Due: toZohoDate(b.due_date),
        TimeStamp: zohoNow(),
        // "Assign Quote Number" (Created validation) issues the real MMQ- number for this
        // choice; Reference_Number is mandatory, so it needs a placeholder to get that far.
        // A revision keeps the chain's number (the validation skips numbering when Revise).
        Auto_Number_or_Enter_Quote_Number: 'Use Auto Number System for Quote Number',
        Reference_Number: rev ? (rev.reference || 'MMQ-PENDING') : 'MMQ-PENDING',
        Revise: !!rev,
        // The fields the Zoho Revise flow sets through its load and user-input workflows,
        // which never fire on an API add.
        Original_Quote_Revised: rev ? rev.root_id : '',
        Quote_To_Be_Revised: rev ? rev.replaces_id : '',
        Quote_Number_in_Revised_Lookup: rev ? rev.replaces_id : '',
        Revision_Number: rev ? rev.number : '',
        Structural_Match_Choices: matchIds,
        Quote_Requirements: reqs,
        Manufacture_Account_Type: p.accountType,
        Total_Structural_Weight: structWt,
        Total_Fittings_Weight: fitWt,
        Total_Weight: Math.round((structWt + fitWt) * 100) / 100,
        Quote_Total_Weight: Math.round((structWt + fitWt) * 100) / 100,
        JeffCals_SubForm: jc,
        Fitting_Subform: fit,
      });

      // The drawings for this send, written BEFORE the Quote_Form exists: Zoho's submit
      // workflow calls the RFQ email hook during the add below, and the hook finds the
      // files through the project (rfqFiles.manifestFor). Always written, even with no
      // files, so an earlier send's drawings can't ride along.
      const manifest = { project_id: projectId, at: new Date().toISOString(), note: plan.note, files: plan.files };
      const pendingName = 'rfqfiles-p' + projectId + '.json';
      try { filestore.writeJson(pendingName, manifest); }
      catch (e) { return res.status(500).json({ ok: false, error: 'The drawings could not be prepared. Nothing was sent.' }); }
      // A failed add must not leave the pending manifest for the next send to pick up.
      const dropPending = () => { try { filestore.writeJson(pendingName, { ...manifest, quote_id: 'not-sent' }); } catch (e) { /* stale after 15 min anyway */ } };

      const token = await getAccessToken();
      let r;
      try {
        r = await axios.post(creatorApiBase() + '/form/Quote_Form', { data }, { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
      } catch (e) {
        dropPending();
        const d = e.response && e.response.data;
        return res.status(502).json({ ok: false, error: 'The quote could not be saved. Nothing was sent.', reasons: reasonsOf(d), detail: d || e.message });
      }
      const code = r.data && r.data.code;
      if (code !== 3000) {
        dropPending();
        return res.status(502).json({ ok: false, error: 'The quote could not be saved. Nothing was sent.', reasons: reasonsOf(r.data), detail: r.data });
      }
      const quoteId = String((r.data.data && r.data.data.ID) || '');
      try {
        if (/^\d+$/.test(quoteId)) filestore.writeJson('rfqfiles-' + quoteId + '.json', { ...manifest, quote_id: quoteId });
        filestore.writeJson(pendingName, { ...manifest, quote_id: quoteId || 'sent' });
      } catch (e) { console.error('[mfg-rfq] drawings manifest not saved', quoteId, e.message); }
      bust('quote-files');
      bust('rfq-quotes:' + mfg); bust('rfq-projects:' + mfg); bust('mfg-sent-rfqs:' + mfg);
      // Read back the number Zoho issued (best-effort: the quote exists either way).
      let number = '';
      try {
        const back = await fetchAllZohoPages('/report/All_Quotes?criteria=' + enc('(ID==' + quoteId + ')'));
        number = (back[0] && back[0].Reference_Number) || '';
      } catch (e) { /* the send already happened */ }
      res.json({
        ok: true, quote_id: quoteId, quote_number: number, lines: jc.length, fittings: fit.length, suppliers: matchIds.length, files: plan.files.length,
        revision: rev ? rev.number : 0, replaced: rev ? rev.replaces_number : '',
      });
    } catch (err) { fail(res, err); }
  });

  function bust(k) { if (typeof cacheBust === 'function') cacheBust(k); }

  // Zoho's rejection, in words: per-field messages or workflow alerts.
  function reasonsOf(d) {
    const e = d && d.error;
    if (Array.isArray(e)) return e.map(x => [].concat(x.alert_message || []).join(' ') || x.message || '').filter(Boolean);
    // The messages only ("Enter a value for Contact Email"); internal field names stay in the logs.
    if (e && typeof e === 'object') return Object.values(e).map(String);
    return d && d.message ? [d.message] : [];
  }
}

module.exports = { registerMfgRfqRoutes, jeffCalcsRow, fittingRow, revisionPlan, planFiles };
