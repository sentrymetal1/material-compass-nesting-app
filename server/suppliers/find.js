// =============================================================================
//  suppliers/find.js — "Find suppliers near you" on the shop's Suppliers page.
// -----------------------------------------------------------------------------
//  The Match Hub search (radius + material search + capabilities + D/M), run for the shop's own
//  login, with each result's standing with the shop, and a button to add one.
//
//    GET  /api/mfg/suppliers/find-options     shape -> material -> spec tree (Stock_Catalog_Lookup)
//    GET  /api/mfg/suppliers/find?radius=&mode=&shape=&material=&spec=&ft_*=&caps=
//                                             scored suppliers (index.js computeMatchSuggestions)
//                                             + status/match_id against the shop + D/M certifications
//    POST /api/mfg/suppliers/add { supplier_id }
//                                             YES on the shop's side of the pair; creates the match row
//                                             when the supplier has none with this shop yet.
//  Fittings options come from the existing /api/fitting-catalog.
// =============================================================================
const axios = require('axios');
const { matchStatus } = require('./claim');

const MATCH_REPORT = 'All_Supplier_Manufacture_Matches';
const MATCH_FORM = process.env.SUPPLIER_MATCH_FORM || 'Quote_Sent_To_Manufacture_Supplier_Status';
const ACCEPT_YES = 'YES - ACCEPT QUOTES';
const DM_REPORT = 'Disadvantage_Minority_per_Supplier_Report';

const s = (v) => (v == null ? '' : String(v)).trim();
const idOf = (v) => (v && typeof v === 'object' ? s(v.ID) : s(v));
const truthy = (v) => v === true || /^(true|yes|1)$/i.test(String(v));
const disp = (v) => s(v && typeof v === 'object' ? (v.zc_display_value || v.display_value || '') : v);

// Stock_Catalog_Lookup rows -> [{id,name,materials:[{id,name,specs:[{id,name}]}]}], sorted. Pure, tested.
function catalogTree(rows) {
  const shapes = new Map();
  for (const r of rows || []) {
    const sh = idOf(r.Form_Type), shN = disp(r.Form_Type), mt = idOf(r.Material_Type), mtN = disp(r.Material_Type);
    if (!sh || !shN || !mt || !mtN) continue;
    const td = r.Type_Detail_LU || r.Type_detail_LU || r.Type_Detail || r.Spec;
    if (!shapes.has(sh)) shapes.set(sh, { id: sh, name: shN, m: new Map() });
    const S = shapes.get(sh);
    if (!S.m.has(mt)) S.m.set(mt, { id: mt, name: mtN, sp: new Map() });
    if (td && idOf(td) && disp(td)) S.m.get(mt).sp.set(idOf(td), disp(td));
  }
  const by = (a, b) => a.name.localeCompare(b.name);
  return [...shapes.values()].map((S) => ({ id: S.id, name: S.name,
    materials: [...S.m.values()].map((M) => ({ id: M.id, name: M.name, specs: [...M.sp].map(([id, name]) => ({ id, name })).sort(by) })).sort(by) })).sort(by);
}

function registerSupplierFind(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders, fetchAllZohoPages, cachedLookup, cacheBust, computeMatchSuggestions } = deps;
  const enc = encodeURIComponent;
  const rows = (p) => fetchAllZohoPages(p).catch((e) => {
    const d = e.response && e.response.data;
    if (d && /9220|9280/.test(JSON.stringify(d))) return [];
    throw e;
  });
  const json = async () => ({ headers: Object.assign({}, zohoHeaders(await getAccessToken()), { 'Content-Type': 'application/json' }), validateStatus: () => true });
  const okCode = (r) => r.status < 300 && r.data && (r.data.code === 3000 || r.data.code == null);
  const fail = (res, e) => {
    console.error('[supplier find]', e && e.response ? JSON.stringify(e.response.data).slice(0, 400) : (e && e.stack) || e);
    res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
  };
  function shopOf(req) {
    if (req.tenant && req.tenant.kind === 'm') return s(req.tenant.id);
    const b = (req.body && typeof req.body === 'object') ? req.body : {};
    return s((req.query && req.query.manufacturer_id) || b.manufacturer_id);
  }
  const badShop = (res) => res.status(400).json({ ok: false, error: 'Open this page from Material Compass.' });
  const shopMatches = (mfg) => rows('/report/' + MATCH_REPORT + '?criteria=' + enc('(MANUFACTURE == ' + mfg + ')'));

  app.get('/api/mfg/suppliers/find-options', async (req, res) => {
    if (!/^\d{6,25}$/.test(shopOf(req))) return badShop(res);
    try {
      const shapes = await cachedLookup('stock-catalog-tree', 60 * 60 * 1000, async () => catalogTree(await fetchAllZohoPages('/report/Stock_Catalog_Lookup')));
      res.json({ ok: true, shapes });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/mfg/suppliers/find', async (req, res) => {
    const mfg = shopOf(req);
    if (!/^\d{6,25}$/.test(mfg)) return badShop(res);
    const q = req.query || {};
    const pick = ['radius', 'mode', 'shape', 'material', 'spec', 'caps', 'ft_type', 'ft_make', 'ft_end', 'ft_conn', 'ft_spec'];
    const query = { mfg_id: mfg };
    pick.forEach((k) => { if (s(q[k])) query[k] = s(q[k]).slice(0, 400); });
    const radius = Number(query.radius || 150);
    query.radius = String(Math.min(Math.max(Number.isFinite(radius) ? radius : 150, 1), 3000));
    try {
      const [out, matches, dm] = await Promise.all([
        computeMatchSuggestions(query),
        shopMatches(mfg),
        cachedLookup('supplier-dm', 30 * 60 * 1000, () => rows('/report/' + DM_REPORT)).catch(() => []),
      ]);
      if (out.status !== 200) {
        const msg = /geocode/i.test(s(out.body && out.body.error)) ? 'Your shop address has no zip code we can locate. Check it on your company profile.' : 'The search did not finish. Please try again.';
        if (out.status >= 500) console.error('[supplier find] search', JSON.stringify(out.body).slice(0, 300));
        return res.status(out.status >= 500 ? 502 : 400).json({ ok: false, error: msg });
      }
      const bySup = new Map();
      matches.filter((m) => !truthy(m.Hide_Supplier_From_Matching)).forEach((m) => { const k = idOf(m.SUPPLIER); if (k) bySup.set(k, (bySup.get(k) || []).concat([m])); });
      const quals = new Map();
      for (const r of dm || []) {
        const sid = idOf(r.SUPPLIER), qv = disp(r.Disadvantage_Minority_Business_Status);
        if (sid && qv && qv !== 'Not Applicable') quals.set(sid, (quals.get(sid) || []).concat([qv.split(' - ')[0]]));
      }
      const results = (out.body.results || []).map((r) => {
        const id = s(r.id), mine = bySup.get(id) || [];
        // Prefer the row carrying the shop's answer (same rule as the list).
        const row = mine.slice().sort((a, b) => (/^(YES|NO)/i.test(s(b.Manufacture_Accept_Quotes_From_Supplier)) ? 1 : 0) - (/^(YES|NO)/i.test(s(a.Manufacture_Accept_Quotes_From_Supplier)) ? 1 : 0))[0];
        return {
          id, name: s(r.name), city: s(r.address && r.address.district_city), state: s(r.address && r.address.state_province),
          distance: r.distanceMi, score: r.score, breakdown: r.breakdown, stock_count: r.stockCount, cap_count: r.capCount,
          caps: r.capNames || [], quals: [...new Set(quals.get(id) || [])],
          match_id: row ? s(row.ID) : '', status: row ? matchStatus(row, false) : 'none',
        };
      });
      res.json({ ok: true, mode: out.body.mode, results });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/mfg/suppliers/add', async (req, res) => {
    const mfg = shopOf(req), sid = s((req.body || {}).supplier_id);
    if (!/^\d{6,25}$/.test(mfg) || !/^\d{6,25}$/.test(sid)) return badShop(res);
    try {
      const mine = (await shopMatches(mfg)).filter((m) => idOf(m.SUPPLIER) === sid);
      const h = await json();
      let results;
      if (mine.length) {
        const data = { Manufacture_Accept_Quotes_From_Supplier: ACCEPT_YES, Manufacture_New_Entry: false, Hide_Supplier_From_Matching: false };
        results = await Promise.all(mine.map((m) => axios.patch(creatorApiBase() + '/report/' + MATCH_REPORT + '/' + s(m.ID), { data }, h)));
      } else {
        // Only registered suppliers are searchable; check again rather than trust the page.
        const sup = (await rows('/report/All_Suppliers_Entry_Report?criteria=' + enc('(ID == ' + sid + ')'))).find((r) => s(r.ID) === sid);
        if (!sup || !/^yes$/i.test(s(sup.Register))) return res.status(404).json({ ok: false, error: 'That supplier is not on Material Compass. Reload and search again.' });
        const data = { SUPPLIER: sid, MANUFACTURE: mfg, Manufacture_Accept_Quotes_From_Supplier: ACCEPT_YES,
          Supplier_New_Entry: true, Manufacture_New_Entry: false, Hide_Supplier_From_Matching: false };
        results = [await axios.post(creatorApiBase() + '/form/' + MATCH_FORM, { data }, h)];
      }
      if (typeof cacheBust === 'function') { cacheBust('rfq-matches:' + mfg); cacheBust('mfg-matches:' + sid); }
      const bad = results.filter((r) => !okCode(r));
      if (bad.length) {
        console.error('[supplier find] add', mfg, sid, JSON.stringify(bad[0].data).slice(0, 300));
        return res.status(502).json({ ok: false, error: 'The supplier was not added. Please try again.' });
      }
      const after = Object.assign({}, mine[0] || {}, { Manufacture_Accept_Quotes_From_Supplier: ACCEPT_YES });
      res.json({ ok: true, created: !mine.length, status: matchStatus(after, false) });
    } catch (e) { fail(res, e); }
  });
}

module.exports = { registerSupplierFind, catalogTree };
