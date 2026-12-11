// =============================================================================
//  sourcing.js — the Sourcing & purchase page: pick a supplier quote per purchase line, or price
//  it by hand, and save every change in one batch.
// -----------------------------------------------------------------------------
//  GET  /api/project/:id/sourcing        everything the page shows, in one call
//  POST /api/project/:id/sourcing/save   the changed lines, written together
//
//  WHAT IT READS
//    purchase lines  Project_Material_Allocated_Detail_Form_Report   (structural, priced per lb)
//                    Project_Allocate_Quote_Form_Report               (fittings, priced per each)
//    supplier quotes Customer_New_RFQ_Acceptance_Detail_Report (CAD) — the rows the old sourcing
//                    widget (material-sourcing-widget) offers, one per supplier per line
//    history         this shop's past structural quotes, shared with Material Intelligence
//
//  JOINS — the same as the project's "Load Allocated Pricing" workflow
//  (MaterialCompass_Imports/Project_Load_Allocated_Pricing.txt):
//    structural  CAD.Project_Material_Allocated_Detail_Form == purchase row ID (close-out stamps it)
//    fittings    CAD.CustRFQAccept_Line_Item == the fitting row's line number, confirmed by the
//                fitting type and make both appearing in CAD_Material_Description
//
//  CHOOSING A QUOTE does what the old widget's "Confirm sourcing & save" does AND what Load
//  Allocated Pricing does, in one step, so the two tools never disagree:
//    PREFER = YES on the chosen CAD row, NO on that line's other suppliers
//    the purchase line takes the price, supplier, quote and expiry
//    each supplier's Allocation_Amount / _Percentage on its Supplier Verify record
//    the quote's Status -> "Purchase Order Pending" (only from an earlier, open status)
//  A price typed by hand changes only the purchase line; PREFER stays as it was.
//
//  CONFLICTS: the project form, the old widget and this page can all change these lines. Every
//  save re-reads them first; a line changed since the page loaded is not written (the page says
//  so and offers to reload), unless the user saves it again knowingly (force).
//
//  The project's own totals are rolled up by the project form's save workflows, so they refresh
//  when the project is next saved. The page says so after a save.
// =============================================================================

const { stats, industry } = require('./intel');

const STRUCT_REPORT = 'Project_Material_Allocated_Detail_Form_Report';
const FIT_REPORT = 'Project_Allocate_Quote_Form_Report';
const CAD_REPORT = 'Customer_New_RFQ_Acceptance_Detail_Report';
const SV_REPORT = 'Supplier_Verify_Form_Report';
const QUOTE_REPORT = 'All_Quotes';

const idOf = (v) => (v && typeof v === 'object') ? String(v.ID || '') : String(v == null ? '' : v).trim();
const txt = (v) => (v && typeof v === 'object') ? String(v.zc_display_value || '').trim() : String(v == null ? '' : v).trim();
const num = (v) => { const n = Number(String(v == null ? '' : (typeof v === 'object' ? (v.zc_display_value || '') : v)).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 10000) / 10000;
const enc = (s) => encodeURIComponent(s);
// Lookups come back as {ID, zc_display_value, <display field>}; the display field's own name is the
// readable value when zc_display_value is an id (Project_Bi_Directional_Lookup shows "4111…").
function lookupText(v, field) {
  if (!v || typeof v !== 'object') return String(v == null ? '' : v).trim();
  return String((field && v[field]) || v.zc_display_value || '').trim();
}

// Zoho's 19-digit ids compare as strings of equal length.
const newerId = (a, b) => (String(a).length - String(b).length) || (String(a) > String(b) ? 1 : String(a) < String(b) ? -1 : 0);

// ── CAD rows → quotes ───────────────────────────────────────────────────────────────────────
function normCad(c, svBySupplier) {
  const supplierId = idOf(c.CAD_Supplier_LU);
  const supplierName = String(c.CAD_Supplier_Name || lookupText(c.CAD_Supplier_LU, 'Company_Name') || '').trim();
  const quoteId = idOf(c.CAD_Quote_LU || c.Quote_LU);
  const sv = (svBySupplier[quoteId] || {})[supplierId] || (svBySupplier[quoteId] || {})['name:' + supplierName.toLowerCase()] || null;
  const lead = String(c['CAD_RFQs_Sent_ID.Lead_Time_Drop_Down1'] || (c.CAD_RFQs_Sent_ID && c.CAD_RFQs_Sent_ID.Lead_Time_Drop_Down1) ||
                      c.CAD_Lead_Time || (sv && sv.lead) || '').trim();
  return {
    cad_id: String(c.ID),
    fitting: c.CAD_Item_Type === 'Fitting',
    supplier_id: supplierId,
    supplier: supplierName || 'Supplier',
    per_lb: r4(num(c.CAD_Price_Per_Lb)),
    unit: r4(num(c.CAD_Unit_Price)),
    total: r2(num(c.CAD_Total_Price)),
    weight: num(c.CAD_Calc_Weight),
    lead: lead,
    quote_id: quoteId,
    quote_number: String(c.CAD_Quote_Reference_Number || txt(c.CAD_Quote_LU) || '').trim(),
    expires: String(c.Quote_Expiration_Date || (sv && sv.valid_until) || '').trim(),
    preferred: String(c.PREFER || '').toUpperCase() === 'YES',
    rfq_sent: idOf(c.CAD_RFQs_Sent_ID) || idOf(c.CAD_RFQs_Sent_Fittings),
    line_no: String(c.CustRFQAccept_Line_Item == null ? '' : c.CustRFQAccept_Line_Item).trim(),
    desc: String(c.CAD_Material_Description || '').trim(),
    struct_row: idOf(c.Project_Material_Allocated_Detail_Form),
  };
}
// One row per supplier per line: a supplier who quoted twice keeps their latest round (highest RFQ id),
// unless the older one is the PREFERRED row — that is the one sourcing chose, so it is the one shown.
function dedupBySupplier(quotes) {
  const by = {};
  quotes.forEach((q) => {
    const k = q.supplier_id || q.supplier.toLowerCase();
    const cur = by[k];
    if (!cur || (q.preferred && !cur.preferred) || (q.preferred === cur.preferred && newerId(q.rfq_sent, cur.rfq_sent) > 0)) by[k] = q;
  });
  return Object.values(by).sort((a, b) => (a.fitting ? a.total - b.total : a.per_lb - b.per_lb));
}

// ── Purchase rows ───────────────────────────────────────────────────────────────────────────
function normStruct(r) {
  return {
    kind: 's', id: String(r.ID),
    line: num(r.Line_Item) || 0,
    desc: String(r.Item_QTY_and_Description || r.Item_Description || r.Description || '').trim(),
    qty: num(r.QTY),
    unit_wt: num(r.Unit_Weight),
    total_wt: num(r.CalcWeight),
    per_lb: r4(num(r.Price_Per_LB)),
    unit: r4(num(r.Unit_Price)),
    total: r2(num(r.Unit_Total)),
    source: String(r.Material_Source || 'Purchase').trim() || 'Purchase',
    supplier: String(r.Supplier || lookupText(r.Supplier1, 'Company_Name') || '').trim(),
    supplier_id: idOf(r.Supplier1),
    quote_id: idOf(r.Quote_ID),
    quote_number: String(r.Quote_Number || '').trim(),
    expires: String(r.Quote_Expiration_Date || '').trim(),
    modified: String(r.Modified_Time || ''),
    material: idOf(r.Material), form: idOf(r.Form_Type), type: idOf(r.Material_Type), spec: idOf(r.Specification),
  };
}
function normFit(r) {
  const parts = [lookupText(r.Fitting_Type, 'Fitting_Type'), lookupText(r.Fitting_Make, 'Fitting_Make'), lookupText(r.End_Type, 'End_Type'),
    lookupText(r.Connection_Type, 'Connection_Type'), lookupText(r.Fitting_Specification, 'Fitting_Specification'),
    String(r.Fitting_Description_Text || txt(r.Fitting_Description) || '').trim()].filter(Boolean);
  return {
    kind: 'f', id: String(r.ID),
    line: num(r.Line_Item_Fitting != null ? r.Line_Item_Fitting : r.Line_Item) || 0,
    line_key: String(r.Line_Item_Fitting != null ? r.Line_Item_Fitting : (r.Line_Item == null ? '' : r.Line_Item)).trim(),
    desc: parts.join(' | ') || String(r.BOM_Item || '').trim(),
    f_type: lookupText(r.Fitting_Type, 'Fitting_Type'), f_make: lookupText(r.Fitting_Make, 'Fitting_Make'),
    qty: num(r.Quantity),
    unit_wt: num(r.Weight),
    total_wt: num(r.Total_Weight),
    unit: r4(num(r.Unit_Price)),
    total: r2(num(r.Total_Price)),
    qty_on_hand: num(r.Qty_On_Hand), qty_purchase: num(r.Qty_Purchase),
    supplier: lookupText(r.Supplier, 'Company_Name'),
    supplier_id: idOf(r.Supplier),
    quote_id: idOf(r.Quote_ID),
    quote_number: String(r.Quote_Number || '').trim(),
    expires: String(r.Quote_Expiration_Date || '').trim(),
    modified: String(r.Modified_Time || ''),
  };
}

// Which CAD rows belong to a purchase row — Load Allocated Pricing's joins.
function quotesForStruct(row, cads) { return dedupBySupplier(cads.filter((q) => !q.fitting && q.struct_row === row.id)); }
function quotesForFit(row, cads) {
  return dedupBySupplier(cads.filter((q) => q.fitting && q.line_no !== '' && q.line_no === row.line_key &&
    (!row.f_type || q.desc.indexOf(row.f_type) > -1) && (!row.f_make || q.desc.indexOf(row.f_make) > -1)));
}

// ── This shop's price history for one structural line ──────────────────────────────────────
function historyFor(row, mine, others, now) {
  let match = 'exact';
  let pick = row.material ? mine.filter((q) => q.material === row.material) : [];
  let pickO = row.material ? others.filter((q) => q.material === row.material) : [];
  if (!pick.length && row.form && row.type) {
    match = 'similar';
    const same = (q) => q.form === row.form && q.type === row.type && (!row.spec || !q.spec || q.spec === row.spec);
    pick = mine.filter(same); pickO = others.filter(same);
  }
  const s = stats(pick, { now, detail: true });
  const ind = industry(pickO, '__none__', now);
  if (!s && !ind.available) return null;
  return {
    match,
    quotes: s ? s.quotes : 0,
    avg: s ? s.avg : null, last: s ? s.last : null, last_date: s ? s.last_date : null,
    previous: s ? (s.previous || []).slice(0, 5) : [],
    industry: ind.available ? ind.avg : null,
  };
}

// ── "Add more of this line": a new purchase row copied from an existing one ─────────────────
// The BOM is the material list (Mark's rule), so new MATERIAL still comes from Edit BOM → Nest BOM.
// This only adds more of something already on the list. It copies the fields the nesting app writes
// when it creates the row (index.js generate-purchase-list), sets the new quantity and its weight
// and total, and links the row to the project the same three ways — without
// Project_Bi_Directional_Lookup the project's "Delete Project Records with no directional" workflow
// deletes the row on the next save. No supplier or quote is copied: the new row has no quote of its
// own, so its copied price shows as a manual price until it is quoted or chosen.
const COPY = {
  s: {
    lookups: ['Form_Type', 'Specification', 'Material', 'Material_Type', 'Length_INCH', 'Width_FT', 'Width_INCH'],
    numbers: ['Feet_Length', 'Weight_Per_FT', 'Unit_Weight', 'Area', 'Total_Length', 'Total_Plate_Width', 'Material_Size',
      'Price_Per_LB', 'Unit_Price', 'Density', 'Dim1_Result', 'Length_INCH_Result', 'Dim2_Result', 'Dim3_Result'],
    texts: ['Item_Description', 'Item_QTY_and_Description', 'Description', 'Input_of_Material', 'Material_Source'],
    essential: ['QTY', 'MCP_Customer_Project_Form', 'Project_Bi_Directional_Lookup', 'Material'],
  },
  f: {
    lookups: ['Fitting_Type', 'Fitting_Make', 'End_Type', 'Connection_Type', 'Fitting_Specification', 'Fitting_Description'],
    numbers: ['Weight', 'Unit_Price'],
    texts: ['Fitting_ID', 'BOM_Item', 'Fitting_Description_Text'],
    essential: ['Quantity', 'MCP_Customer_Project_Form', 'Project_Bi_Directional_Lookup'],
  },
};
function copyRow(kind, raw, qty, nextLine, pid) {
  const spec = COPY[kind];
  const out = {};
  spec.lookups.forEach((f) => { const v = idOf(raw[f]); if (v) out[f] = v; });
  spec.numbers.forEach((f) => { if (raw[f] != null && String(raw[f]).trim() !== '') out[f] = num(raw[f]); });
  spec.texts.forEach((f) => { const v = txt(raw[f]); if (v) out[f] = v; });
  out.MCP_Customer_Project_Form = pid;
  out.Project_Bi_Directional_Lookup = pid;
  out.Project_LU = pid;
  if (kind === 's') {
    out.Line_Item = nextLine;
    out.QTY = qty;
    out.CalcWeight = r2(num(raw.Unit_Weight) * qty);
    out.Unit_Total = r2(num(raw.Unit_Price) * qty);
  } else {
    out.Line_Item = nextLine;
    out.Line_Item_Fitting = nextLine;
    out.Quantity = qty;
    out.Total_Weight = Math.round(num(raw.Weight) * qty * 1000) / 1000;
    out.Total_Price = r2(num(raw.Unit_Price) * qty);
  }
  return out;
}

function registerSourcing(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders, fetchAllZohoPages, projectHeader, axios } = deps;
  const quotesHistory = deps.structuralQuotes || (async () => []);

  // The project, checked against the shop the token was minted for. Warn mode (no token) still serves,
  // as every other tenant route does; a token for ANOTHER shop never does.
  async function ownProject(req, res) {
    const pid = String(req.params.id || '').trim();
    if (!/^\d{6,25}$/.test(pid)) { res.status(400).json({ ok: false, error: 'project id required' }); return null; }
    const project = await projectHeader(pid);
    if (!project) { res.status(404).json({ ok: false, error: 'Project not found' }); return null; }
    if (req.tenant && req.tenant.kind === 'm' && project.manufacture && String(req.tenant.id) !== String(project.manufacture)) {
      res.status(403).json({ ok: false, error: 'This project belongs to another company.' }); return null;
    }
    return project;
  }

  const byProject = (report, field, pid) => fetchAllZohoPages('/report/' + report + '?criteria=' + enc('(' + field + '==' + pid + ')'));

  // Supplier Verify rows for the quotes the CAD rows name: lead time and "valid until" per supplier.
  async function svFor(quoteIds) {
    const out = {};
    for (const q of quoteIds) {
      const rows = await fetchAllZohoPages('/report/' + SV_REPORT + '?criteria=' + enc('(SV_Quote_Form==' + q + ')')).catch(() => []);
      const m = out[q] = {};
      rows.sort((a, b) => newerId(b.ID, a.ID)).forEach((r) => {
        const s = r.SV_Supplier_Entry_Form;
        const sid = idOf(s), sname = lookupText(s, 'Company_Name').toLowerCase();
        const v = { sv_id: String(r.ID), lead: String(r.Lead_Time_For_Ship_Complete || '').trim(),
          valid_until: String(r.Valid_Until_Date || '').trim(), quoted: num(r.Total_Amount_Currency), supplier_id: sid };
        if (sid && !m[sid]) m[sid] = v;
        if (sname && !m['name:' + sname]) m['name:' + sname] = v;
      });
    }
    return out;
  }

  async function readAll(pid, withSv) {
    const [srows, frows, crows] = await Promise.all([
      byProject(STRUCT_REPORT, 'MCP_Customer_Project_Form', pid),
      byProject(FIT_REPORT, 'MCP_Customer_Project_Form', pid),
      byProject(CAD_REPORT, 'Project_LU', pid),
    ]);
    const quoteIds = Array.from(new Set(crows.map((c) => idOf(c.CAD_Quote_LU || c.Quote_LU)).filter(Boolean)));
    const sv = withSv ? await svFor(quoteIds) : {};
    return { srows, frows, crows, sv, quoteIds };
  }

  app.get('/api/project/:id/sourcing', async (req, res) => {
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const pid = project.id;
      const [{ srows, frows, crows, sv }, hist] = await Promise.all([readAll(pid, true), quotesHistory().catch(() => [])]);
      const cads = crows.map((c) => normCad(c, sv));
      const myMfg = String(project.manufacture || '');
      const mine = (hist || []).filter((q) => q.price > 0 && q.mfg === myMfg);
      const others = (hist || []).filter((q) => q.price > 0 && q.mfg && q.mfg !== myMfg);
      const now = Date.now();
      const structural = srows.map(normStruct).sort((a, b) => a.line - b.line).map((r) => {
        const out = Object.assign({}, r, { quotes: quotesForStruct(r, cads), history: historyFor(r, mine, others, now) });
        delete out.material; delete out.form; delete out.type; delete out.spec;
        return out;
      });
      const fittings = frows.map(normFit).sort((a, b) => a.line - b.line).map((r) => Object.assign({}, r, { quotes: quotesForFit(r, cads) }));
      res.json({ ok: true, project, structural, fittings,
        quote_rows: cads.length, history_quotes: mine.length,
        // Quote rows that land on no purchase line (the line was deleted or renumbered since close-out).
        unmatched_quotes: cads.filter((q) => q.fitting ? !fittings.some((f) => f.line_key !== '' && f.line_key === q.line_no) : !structural.some((s) => s.id === q.struct_row)).length });
    } catch (e) {
      console.error('[sourcing] read failed:', e.response?.data || e.message);
      const quota = e.zohoCode === 4000 || (e.response && e.response.data && e.response.data.code === 4000);
      res.status(quota ? 503 : 500).json({ ok: false, error: quota ? 'Material Compass has reached its daily data limit. It resets overnight.' : 'Could not load this project\'s purchase lines.' });
    }
  });

  // ── ADD MORE OF A LINE / DELETE A LINE ──────────────────────────────────────────────────
  // body {action:'add'|'delete', kind:'s'|'f', id, qty?}. Acts at once (not part of the batch save).
  app.post('/api/project/:id/sourcing/line', async (req, res) => {
    const warnings = [];
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const pid = project.id;
      const b = req.body || {};
      const kind = b.kind === 'f' ? 'f' : 's';
      const report = kind === 'f' ? FIT_REPORT : STRUCT_REPORT;
      const rows = await byProject(report, 'MCP_Customer_Project_Form', pid);
      const raw = rows.find((r) => String(r.ID) === String(b.id));
      if (!raw) return res.status(404).json({ ok: false, error: 'That line is no longer on this project. Reload the page.' });
      const token = await getAccessToken();
      const base = creatorApiBase();
      const H = Object.assign({}, zohoHeaders(token), { 'Content-Type': 'application/json' });
      const codeOf = (d) => { const r0 = Array.isArray(d.result) ? d.result[0] : d; return { r0, code: (r0 && r0.code) || d.code }; };

      if (b.action === 'delete') {
        let resp;
        try { resp = await axios.delete(base + '/report/' + report + '/' + raw.ID, { headers: zohoHeaders(token) }); }
        catch (e) { resp = e.response || { data: { message: e.message } }; }
        const d = resp.data || {};
        const { code } = codeOf(d);
        if (code === 4000) throw Object.assign(new Error('quota'), { zohoCode: 4000 });
        if (code !== 3000) return res.status(502).json({ ok: false, error: 'The line was not deleted (' + (d.message || 'code ' + code) + ').' });
        console.log('[sourcing] project ' + pid + ': deleted ' + kind + ' line ' + raw.ID);
        return res.json({ ok: true, deleted: String(raw.ID) });
      }

      if (b.action !== 'add') return res.status(400).json({ ok: false, error: 'Unknown action.' });
      const qty = Math.round(Number(b.qty));
      if (!(qty > 0) || qty > 100000) return res.status(400).json({ ok: false, error: 'Enter a quantity of 1 or more.' });
      const lineOf = (r) => kind === 'f' ? num(r.Line_Item_Fitting != null ? r.Line_Item_Fitting : r.Line_Item) : num(r.Line_Item);
      const nextLine = rows.reduce((m, r) => Math.max(m, lineOf(r)), 0) + 1;
      let data = copyRow(kind, raw, qty, nextLine, pid);
      const essential = COPY[kind].essential;
      for (let attempt = 0; attempt < 6; attempt++) {
        let resp;
        try { resp = await axios.post(base + '/form/' + (kind === 'f' ? 'Project_Allocate_Quote_Form' : 'Project_Material_Allocated_Detail_Form'), { data }, { headers: H }); }
        catch (e) { resp = e.response || { data: { message: e.message } }; }
        const d = resp.data || {};
        const { r0, code } = codeOf(d);
        if (code === 3000 || (r0 && r0.data && r0.data.ID)) {
          console.log('[sourcing] project ' + pid + ': added ' + kind + ' line ' + nextLine + ' (copy of ' + raw.ID + ')');
          return res.json({ ok: true, id: String((r0.data && r0.data.ID) || ''), line: nextLine, warnings });
        }
        if (code === 4000) throw Object.assign(new Error('quota'), { zohoCode: 4000 });
        const bad = Object.keys((r0 && r0.error) || d.error || {}).filter((f) => Object.prototype.hasOwnProperty.call(data, f));
        const drop = bad.filter((f) => !essential.includes(f));
        if (code === 3001 && drop.length && drop.length === bad.length) {
          data = Object.assign({}, data); drop.forEach((f) => delete data[f]);
          warnings.push('Not copied: ' + drop.join(', '));
          continue;
        }
        return res.status(502).json({ ok: false, error: 'The line was not added (' + (d.message || (r0 && r0.message) || 'code ' + code) + (bad.length ? ': ' + bad.join(', ') : '') + ').' });
      }
      res.status(502).json({ ok: false, error: 'The line was not added.' });
    } catch (e) {
      console.error('[sourcing] line change failed:', e.response?.data || e.message);
      const quota = e.zohoCode === 4000 || (e.response && e.response.data && e.response.data.code === 4000);
      res.status(quota ? 503 : 500).json({ ok: false, warnings, error: quota ? 'Material Compass has reached its daily data limit. It resets overnight.' : 'Could not change the line.' });
    }
  });

  // ── SAVE ────────────────────────────────────────────────────────────────────────────────
  app.post('/api/project/:id/sourcing/save', async (req, res) => {
    const warnings = [];
    let calls = 0;
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const pid = project.id;
      const edits = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
      if (!edits.length) return res.json({ ok: true, saved: 0, conflicts: [], warnings: [] });
      if (edits.length > 400) return res.status(400).json({ ok: false, error: 'Too many lines in one save.' });

      // Re-read what is there NOW: the project form or the old sourcing tool may have changed it.
      const { srows, frows, crows } = await readAll(pid, false);
      calls += 3;
      const structById = new Map(srows.map((r) => [String(r.ID), normStruct(r)]));
      const fitById = new Map(frows.map((r) => [String(r.ID), normFit(r)]));
      const cads = crows.map((c) => normCad(c, {}));

      const token = await getAccessToken();
      const base = creatorApiBase();
      const H = Object.assign({}, zohoHeaders(token), { 'Content-Type': 'application/json' });

      // One record PATCH. A rejected optional field (a lookup pointing somewhere else, a value with more
      // decimals than the field holds) is dropped and the rest retried, so a price is never lost to it.
      async function patch(report, id, data, optional, label) {
        let body = Object.assign({}, data);
        for (let attempt = 0; attempt < 3; attempt++) {
          calls++;
          let resp;
          try { resp = await axios.patch(base + '/report/' + report + '/' + id, { data: body }, { headers: H }); }
          catch (e) { resp = e.response || { data: { code: 0, message: e.message } }; }
          const d = resp.data || {};
          const res0 = Array.isArray(d.result) ? d.result[0] : d;
          const code = (res0 && res0.code) || d.code;
          if (code === 3000) return true;
          if (code === 4000) { const err = new Error('quota'); err.zohoCode = 4000; throw err; }
          const bad = Object.keys((res0 && res0.error) || d.error || {});
          const drop = bad.filter((f) => Object.prototype.hasOwnProperty.call(body, f));
          if (code === 3001 && drop.length) {
            const money = drop.filter((f) => /Price|Total|Per_LB/i.test(f) && typeof body[f] === 'number' && r2(body[f]) !== body[f]);
            if (money.length) { money.forEach((f) => { body[f] = r2(body[f]); }); continue; }   // field holds 2 decimals
            const opt = drop.filter((f) => optional.includes(f));
            if (opt.length && opt.length === drop.length) {
              opt.forEach((f) => delete body[f]);
              warnings.push(label + ': ' + opt.join(', ') + ' not saved (the field did not accept the value)');
              continue;
            }
          }
          warnings.push(label + ': not saved (' + (d.message || (res0 && res0.message) || 'code ' + code) + (bad.length ? ' — ' + bad.join(', ') : '') + ')');
          return false;
        }
        return false;
      }

      const conflicts = [];
      const preferChanges = new Map();   // cad id -> 'YES' | 'NO'
      let saved = 0;
      const touchedQuotes = new Set();

      for (const e of edits) {
        const kind = e.kind === 'f' ? 'f' : 's';
        const cur = kind === 'f' ? fitById.get(String(e.id)) : structById.get(String(e.id));
        const label = (kind === 'f' ? 'Fitting line ' : 'Line ') + (cur ? cur.line : e.line || '?');
        if (!cur) { warnings.push(label + ': no longer on this project (deleted elsewhere), not saved'); continue; }
        if (!e.force && e.modified && cur.modified && e.modified !== cur.modified) {
          conflicts.push({ kind, id: cur.id, line: cur.line, desc: cur.desc }); continue;
        }
        const data = {};
        const optional = ['Supplier', 'Supplier1', 'Quote_ID', 'Quote_Number', 'Quote_Expiration_Date'];
        let chosen = null;
        if (e.choose) {
          const q = cads.find((c) => c.cad_id === String(e.choose));
          const lineQuotes = kind === 'f' ? quotesForFit(cur, cads) : quotesForStruct(cur, cads);
          if (!q || !lineQuotes.some((x) => x.cad_id === q.cad_id)) { warnings.push(label + ': that supplier quote is no longer on this line, not saved'); continue; }
          chosen = q;
          // PREFER: YES on the chosen row, NO on this line's other rows (every round, not just the shown one).
          const allForLine = kind === 'f'
            ? cads.filter((c) => c.fitting && c.line_no === cur.line_key && (!cur.f_type || c.desc.indexOf(cur.f_type) > -1) && (!cur.f_make || c.desc.indexOf(cur.f_make) > -1))
            : cads.filter((c) => !c.fitting && c.struct_row === cur.id);
          allForLine.forEach((c) => { const want = c.cad_id === q.cad_id ? 'YES' : 'NO'; if ((c.preferred ? 'YES' : 'NO') !== want) preferChanges.set(c.cad_id, want); if (c.quote_id) touchedQuotes.add(c.quote_id); });
          if (kind === 's') { data.Supplier = q.supplier; if (q.supplier_id) data.Supplier1 = q.supplier_id; }
          else if (q.supplier_id) data.Supplier = q.supplier_id;
          if (q.quote_id) data.Quote_ID = q.quote_id;
          if (q.quote_number) data.Quote_Number = q.quote_number;
          if (q.expires) data.Quote_Expiration_Date = q.expires;
        }
        if (kind === 's') {
          if (e.per_lb != null && Number.isFinite(Number(e.per_lb))) data.Price_Per_LB = r4(Number(e.per_lb));
          if (e.unit != null && Number.isFinite(Number(e.unit))) data.Unit_Price = r2(Number(e.unit));
          if (e.total != null && Number.isFinite(Number(e.total))) data.Unit_Total = r2(Number(e.total));
          if (e.source === 'Purchase' || e.source === 'On Hand') data.Material_Source = e.source;
        } else {
          if (e.unit != null && Number.isFinite(Number(e.unit))) data.Unit_Price = r4(Number(e.unit));
          if (e.total != null && Number.isFinite(Number(e.total))) data.Total_Price = r2(Number(e.total));
        }
        if (!Object.keys(data).length) continue;
        const ok = await patch(kind === 'f' ? FIT_REPORT : STRUCT_REPORT, cur.id, data, optional, label);
        if (ok) saved++;
        else if (chosen) {   // the line kept its old price, so its supplier pick must not go through either
          Array.from(preferChanges.keys()).forEach((k) => { const c = cads.find((x) => x.cad_id === k); if (c && (kind === 'f' ? c.line_no === cur.line_key : c.struct_row === cur.id)) preferChanges.delete(k); });
        }
      }

      // PREFER, then what the old widget writes after it: allocation per supplier and the quote status.
      let preferSaved = 0;
      for (const [cadId, want] of preferChanges) {
        if (await patch(CAD_REPORT, cadId, { PREFER: want }, [], 'Supplier selection')) {
          preferSaved++;
          const c = cads.find((x) => x.cad_id === cadId); if (c) c.preferred = want === 'YES';
        }
      }
      if (preferSaved) {
        for (const qid of touchedQuotes) {
          // Allocation = the total of this supplier's PREFERRED rows on the quote, across every project line.
          const rowsQ = cads.filter((c) => c.quote_id === qid);
          const bySup = {};
          rowsQ.forEach((c) => { const k = c.supplier_id || 'name:' + c.supplier.toLowerCase(); bySup[k] = bySup[k] || { name: c.supplier, total: 0 }; if (c.preferred) bySup[k].total += c.total; });
          const svRows = await fetchAllZohoPages('/report/' + SV_REPORT + '?criteria=' + enc('(SV_Quote_Form==' + qid + ')')).catch(() => []);
          calls++;
          const seen = new Set();
          for (const r of svRows.sort((a, b) => newerId(b.ID, a.ID))) {
            const sid = idOf(r.SV_Supplier_Entry_Form), sname = lookupText(r.SV_Supplier_Entry_Form, 'Company_Name').toLowerCase();
            const key = bySup[sid] ? sid : (bySup['name:' + sname] ? 'name:' + sname : null);
            if (!key || seen.has(key)) continue;   // newest response per supplier only
            seen.add(key);
            const amt = r2(bySup[key].total);
            const quoted = num(r.Total_Amount_Currency);
            const pct = quoted > 0 ? Math.min(100, Math.max(0, Math.round(amt / quoted * 100))) : 0;
            await patch(SV_REPORT, r.ID, { Allocation_Amount: amt, Allocation_Percentage: pct }, [], 'Allocation for ' + bySup[key].name);
          }
          // Status: only forward from an open status, never back from an awarded or closed quote.
          try {
            calls++;
            const qr = await axios.get(base + '/report/' + QUOTE_REPORT + '?criteria=' + enc('(ID==' + qid + ')') + '&limit=1', { headers: zohoHeaders(token) });
            const st = String(((qr.data && qr.data.data) || [])[0]?.Status || '');
            if (st && st !== 'Purchase Order Pending' && /submitted|waiting|review|compar|response/i.test(st)) {
              await patch(QUOTE_REPORT, qid, { Status: 'Purchase Order Pending' }, [], 'Quote status');
            }
          } catch (e) { warnings.push('Quote status not checked (' + (e.message || 'error') + ')'); }
        }
      }

      console.log('[sourcing] project ' + pid + ': ' + saved + ' line(s), ' + preferSaved + ' selection(s), ' + conflicts.length + ' conflict(s), ' + calls + ' calls');
      res.json({ ok: true, saved, selections: preferSaved, conflicts, warnings, calls });
    } catch (e) {
      console.error('[sourcing] save failed:', e.response?.data || e.message);
      const quota = e.zohoCode === 4000 || (e.response && e.response.data && e.response.data.code === 4000);
      res.status(quota ? 503 : 500).json({ ok: false, warnings,
        error: quota ? 'Material Compass has reached its daily data limit, so not everything was saved. It resets overnight.' : 'Save failed: ' + (e.message || 'error') });
    }
  });
}

module.exports = { registerSourcing, copyRow, normStruct, normFit, normCad, quotesForStruct, quotesForFit, dedupBySupplier, historyFor };
