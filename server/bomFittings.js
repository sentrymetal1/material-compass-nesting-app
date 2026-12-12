// =============================================================================
//  bomFittings.js — the BOM Editor's Fittings view (Mark 2026-12-12: "add toggle
//  in BOM Editor").
// -----------------------------------------------------------------------------
//  The BOM Editor widget edits structural rows through the Zoho SDK. Fittings
//  live in a different form (Project_BOM_Fittings_Quote_Form), so its Fittings
//  view reads and writes through here instead, on the app's own connection: no
//  new portal permissions to grant.
//    GET  /api/project/:id/bom-fittings                 the project's BOM fittings
//    POST /api/project/:id/bom-fittings/qty   {id, qty} change a quantity
//    POST /api/project/:id/bom-fittings/delete {id}     remove a fitting
//  ADDING a fitting goes through /api/takeoff/commit-fittings, the take-off's
//  commit, so a hand-added fitting gets the same catalog match, Fitting_ID,
//  weight and defaults as one the AI found.
// =============================================================================

const REPORT = 'Project_BOM_Fittings_Quote_Form_Report';
const enc = encodeURIComponent;
const txt = (v) => String(v == null ? '' : v).trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
// A lookup comes back as an object (display_value / zc_display_value) or as a plain string.
const disp = (v) => {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(disp).filter(Boolean).join(', ');
  if (typeof v === 'object') return txt(v.zc_display_value || v.display_value || '');
  return txt(v);
};
const idOf = (v) => (v && typeof v === 'object' ? txt(v.ID || v.id) : txt(v));

function normRow(r) {
  const qty = num(r.Quantity);
  const w = r.Weight == null || txt(r.Weight) === '' ? null : num(r.Weight);
  const tw = r.Total_Weight == null || txt(r.Total_Weight) === '' ? (w != null ? w * qty : null) : num(r.Total_Weight);
  return {
    id: String(r.ID),
    line: num(r.Line_Item_Fitting),
    type: disp(r.Fitting_Type), make: disp(r.Fitting_Make), end: disp(r.End_Type),
    connection: disp(r.Connection_Type), spec: disp(r.Fitting_Specification),
    description: txt(r.Fitting_Description_Text) || disp(r.Fitting_Description),
    component: disp(r.Component),
    qty: qty, weight: w, total_weight: tw,
    matched: !!idOf(r.Fitting_ID),
  };
}

function registerBomFittings(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders, fetchAllZohoPages, projectHeader, axios } = deps;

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
  const rowsOf = (pid) => fetchAllZohoPages('/report/' + REPORT + '?criteria=' + enc('(MCP_Customer_Project_Form==' + pid + ')'));
  const quota = (e) => e.zohoCode === 4000 || (e.response && e.response.data && e.response.data.code === 4000);
  const fail = (res, e, what) => {
    console.error('[bom-fittings] ' + what + ' failed:', e.response?.data || e.message);
    res.status(quota(e) ? 503 : 500).json({ ok: false, error: quota(e) ? 'Material Compass has reached its daily data limit. It resets overnight.' : 'Could not ' + what + '.' });
  };
  const codeOf = (d) => { const r0 = Array.isArray(d.result) ? d.result[0] : d; return (r0 && r0.code) || d.code; };

  app.get('/api/project/:id/bom-fittings', async (req, res) => {
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const rows = (await rowsOf(project.id)).map(normRow).sort((a, b) => a.line - b.line);
      res.json({ ok: true, fittings: rows });
    } catch (e) { fail(res, e, 'load the fittings'); }
  });

  app.post('/api/project/:id/bom-fittings/qty', async (req, res) => {
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const b = req.body || {};
      const qty = Number(b.qty);
      if (!(qty > 0) || qty > 100000 || Math.round(qty) !== qty) return res.status(400).json({ ok: false, error: 'Enter a whole quantity of 1 or more.' });
      const raw = (await rowsOf(project.id)).find((r) => String(r.ID) === String(b.id));
      if (!raw) return res.status(404).json({ ok: false, error: 'That fitting is no longer on this project. Reload.' });
      const data = { Quantity: qty };
      // Total_Weight takes two decimals; a third is refused inside an HTTP 200 (see fittingsCommit.js).
      const w = raw.Weight == null || txt(raw.Weight) === '' ? null : num(raw.Weight);
      if (w != null) data.Total_Weight = Number((w * qty).toFixed(2));
      const token = await getAccessToken();
      const r = await axios.patch(creatorApiBase() + '/report/' + REPORT + '/' + raw.ID, { data },
        { headers: Object.assign({}, zohoHeaders(token), { 'Content-Type': 'application/json' }), validateStatus: () => true });
      const code = codeOf(r.data || {});
      if (code === 4000) throw Object.assign(new Error('quota'), { zohoCode: 4000 });
      if (code !== 3000) return res.status(502).json({ ok: false, error: 'The quantity was not saved (' + ((r.data && r.data.message) || 'code ' + code) + ').' });
      res.json({ ok: true, fitting: normRow(Object.assign({}, raw, data)) });
    } catch (e) { fail(res, e, 'change the quantity'); }
  });

  app.post('/api/project/:id/bom-fittings/delete', async (req, res) => {
    try {
      const project = await ownProject(req, res);
      if (!project) return;
      const b = req.body || {};
      const raw = (await rowsOf(project.id)).find((r) => String(r.ID) === String(b.id));
      if (!raw) return res.status(404).json({ ok: false, error: 'That fitting is no longer on this project. Reload.' });
      const token = await getAccessToken();
      const r = await axios.delete(creatorApiBase() + '/report/' + REPORT + '/' + raw.ID, { headers: zohoHeaders(token), validateStatus: () => true });
      const code = codeOf(r.data || {});
      if (code === 4000) throw Object.assign(new Error('quota'), { zohoCode: 4000 });
      if (code !== 3000) return res.status(502).json({ ok: false, error: 'The fitting was not deleted (' + ((r.data && r.data.message) || 'code ' + code) + ').' });
      console.log('[bom-fittings] project ' + project.id + ': deleted fitting ' + raw.ID);
      res.json({ ok: true, deleted: String(raw.ID) });
    } catch (e) { fail(res, e, 'delete the fitting'); }
  });
}

module.exports = { registerBomFittings, normRow };
