// =============================================================================
//  suppliers/contacts.js — which of the shop's people work with which of a supplier's people.
// -----------------------------------------------------------------------------
//  One row of Manufacture_Supplier_Representative_Matching = a PAIRING:
//     one shop location + its reps  <->  one supplier location + its reps.
//  Several reps on each side may pair with each other, and a supplier can have one pairing per
//  shop-location/supplier-location combination. RFQs from a shop rep go to the supplier reps on
//  that rep's pairing; with no pairing, to the supplier's registered email (Zoho's default).
//
//  The supplier portal edits the same rows (supplier.js /api/supplier/me/rep-matches). This is the
//  shop's editor, on the Suppliers page; it replaces the Match Hub's "Edit Existing Match" for shops.
//
//    GET    /api/mfg/suppliers/contacts?supplier_id=   pairings + both sides' locations and reps
//    POST   /api/mfg/suppliers/contacts                { supplier_id, location_id, rep_ids[], their_location_id, their_rep_ids[] }
//    PATCH  /api/mfg/suppliers/contacts/:id            same body
//    DELETE /api/mfg/suppliers/contacts/:id?supplier_id=
//
//  pairsOfShop(mfg) is used by the supplier list (claim.js) to show the pairings on each row.
// =============================================================================
const axios = require('axios');

const MATCH_REPORT = 'All_Supplier_Manufacture_Matches';
const PAIR_FORM = process.env.SUPPLIER_REP_MATCH_FORM || 'Manufacture_Supplier_Representative_Matching';
const PAIR_REPORT = process.env.SUPPLIER_REP_MATCH_REPORT || 'All_Rep_Matches_Admin';   // unfiltered
const SUP_LOC_REPORT = 'API_Supplier_Locations';
const SUP_REP_REPORT = 'API_Supplier_Reps';   // unfiltered: includes reps Add Outside Supplier creates

const s = (v) => (v == null ? '' : String(v)).trim();
const idOf = (v) => (v && typeof v === 'object' ? s(v.ID) : s(v));
const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const nameOf = (x) => s(x && typeof x === 'object' ? (x.zc_display_value || [x.first_name, x.last_name].filter(Boolean).join(' ')) : x).replace(/\s+/g, ' ');
// Registration names every shop's first location "Headquarters/Main Location"; show "Headquarters".
const locName = (x) => nameOf(x).replace(/\s*\/\s*Main Location\s*$/i, '');
const uniq = (ids) => [...new Set(arr(ids).map(s).filter((x) => /^\d{6,25}$/.test(x)))];

// One pairing row as the shop sees it (pure, tested).
function shapePair(r) {
  return {
    id: s(r.ID),
    supplier_id: idOf(r.Supplier_Entry_Form),
    location: { id: idOf(r.Company_Locations), name: locName(r.Company_Locations) },
    reps: arr(r.Manufacture_Reps_Allocated_For_Supplier).map((x) => ({ id: idOf(x), name: nameOf(x) })).filter((x) => x.id),
    their_location: { id: idOf(r.Supplier_Locations), name: locName(r.Supplier_Locations) },
    their_reps: arr(r.Supplier_Reps_Allocated_For_Manufacture).map((x) => ({ id: idOf(x), name: nameOf(x) })).filter((x) => x.id),
  };
}

// A {location, reps} choice must use that side's own location, and reps who work there (a rep
// with no location set is offered everywhere). Pure, tested.
function checkSide(team, locId, repIds, who) {
  const loc = s(locId), reps = uniq(repIds);
  if (!loc) return { error: 'Pick ' + who + ' location.' };
  if (!reps.length) return { error: 'Pick at least one of ' + who + ' reps.' };
  if (!team.locations.some((l) => l.id === loc)) return { error: 'That location is not one of ' + who + '.' };
  const bad = reps.filter((id) => { const r = team.reps.find((x) => x.id === id); return !r || (r.location_ids.length && !r.location_ids.includes(loc)); });
  if (bad.length) return { error: 'Some of ' + who + ' reps picked do not work at that location.' };
  return { location_id: loc, rep_ids: reps };
}

function registerSupplierContacts(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders, fetchAllZohoPages, cacheBust } = deps;
  const enc = encodeURIComponent;
  const rows = (p) => fetchAllZohoPages(p).catch((e) => {
    const d = e.response && e.response.data;
    if (d && /9220|9280/.test(JSON.stringify(d))) return [];   // no matching records
    throw e;
  });
  const json = async () => ({ headers: Object.assign({}, zohoHeaders(await getAccessToken()), { 'Content-Type': 'application/json' }), validateStatus: () => true });
  const okCode = (r) => r.status < 300 && r.data && (r.data.code === 3000 || r.data.code == null);
  const bust = (sid) => { if (typeof cacheBust === 'function') cacheBust('mfg-rep-matches:' + sid); };
  const fail = (res, e) => {
    console.error('[supplier contacts]', e && e.response ? JSON.stringify(e.response.data).slice(0, 400) : (e && e.stack) || e);
    res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
  };
  function shopOf(req) {
    if (req.tenant && req.tenant.kind === 'm') return s(req.tenant.id);
    const b = (req.body && typeof req.body === 'object') ? req.body : {};
    return s((req.query && req.query.manufacturer_id) || b.manufacturer_id);
  }

  // The shop's match rows with this supplier (none = not the shop's supplier).
  const matchesWith = async (mfg, sid) => (await rows('/report/' + MATCH_REPORT + '?criteria=' + enc('(MANUFACTURE == ' + mfg + ')')))
    .filter((m) => idOf(m.SUPPLIER) === sid);

  // This shop's pairings with this supplier. Older rows have a blank Manufacture but point at the
  // match row through Supplier_Manufacture_Match_ID; count those too (saving one fills Manufacture).
  async function pairRows(mfg, sid, matchIds) {
    const all = await rows('/report/' + PAIR_REPORT + '?criteria=' + enc('(Supplier_Entry_Form == ' + sid + ')'));
    return all.filter((r) => idOf(r.Manufacture) === mfg || (!idOf(r.Manufacture) && matchIds.includes(s(r.Supplier_Manufacture_Match_ID))));
  }

  async function ourTeam(mfg) {
    const [locs, reps] = await Promise.all([
      rows('/report/All_Company_Locations?criteria=' + enc('(Manaufacture == ' + mfg + ')')),
      rows('/report/All_Company_Representatives?criteria=' + enc('(Manufacture == ' + mfg + ')')),
    ]);
    return {
      locations: locs.map((l) => ({ id: s(l.ID), name: locName(l.Location_Name || l) })),
      reps: reps.filter((r) => s(r.ACTIVE || 'YES').toUpperCase() !== 'NO').map((r) => ({
        id: s(r.ID), name: nameOf(r.Name), email: s(r.Email), location_ids: arr(r.Location).map(idOf).filter(Boolean) })),
    };
  }
  async function theirTeam(sid) {
    const [locs, reps] = await Promise.all([
      rows('/report/' + SUP_LOC_REPORT + '?criteria=' + enc('(Supplier_Entry_Form == ' + sid + ')')),
      rows('/report/' + SUP_REP_REPORT + '?criteria=' + enc('(Supplier_Entry_Form == ' + sid + ')')),
    ]);
    return {
      locations: locs.map((l) => ({ id: s(l.ID), name: s(l.Name_of_Location) || locName(l) })),
      reps: reps.map((r) => ({ id: s(r.ID), name: nameOf(r.Name) || s(r.Email), email: s(r.Email), location_ids: arr(r.Supplier_Locations).map(idOf).filter(Boolean) })),
    };
  }

  // Shared start of every route: the shop, the supplier, and proof the supplier is the shop's.
  async function scope(req, res, sidIn) {
    const mfg = shopOf(req), sid = s(sidIn);
    if (!/^\d{6,25}$/.test(mfg) || !/^\d{6,25}$/.test(sid)) { res.status(400).json({ ok: false, error: 'Open this page from Material Compass.' }); return null; }
    const matches = await matchesWith(mfg, sid);
    if (!matches.length) { res.status(404).json({ ok: false, error: 'That supplier is not one of yours. Reload the page.' }); return null; }
    return { mfg, sid, matches, matchIds: matches.map((m) => s(m.ID)) };
  }
  async function checkBoth(c, b) {
    const [ours, theirs] = await Promise.all([ourTeam(c.mfg), theirTeam(c.sid)]);
    const mine = checkSide(ours, b.location_id, b.rep_ids, 'your');
    if (mine.error) return mine;
    const them = checkSide(theirs, b.their_location_id, b.their_rep_ids, 'their');
    if (them.error) return them;
    return { mine, them };
  }
  const samePlaces = (r, mine, them) => idOf(r.Company_Locations) === mine.location_id && idOf(r.Supplier_Locations) === them.location_id;
  const DUPE = 'Those two locations are already paired. Edit that pairing instead.';

  app.get('/api/mfg/suppliers/contacts', async (req, res) => {
    try {
      const c = await scope(req, res, req.query.supplier_id); if (!c) return;
      const [pairs, ours, theirs] = await Promise.all([pairRows(c.mfg, c.sid, c.matchIds), ourTeam(c.mfg), theirTeam(c.sid)]);
      res.json({ ok: true, pairs: pairs.map(shapePair), ours, theirs });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/mfg/suppliers/contacts', async (req, res) => {
    try {
      const b = req.body || {};
      const c = await scope(req, res, b.supplier_id); if (!c) return;
      const v = await checkBoth(c, b);
      if (v.error) return res.status(400).json({ ok: false, error: v.error });
      const existing = await pairRows(c.mfg, c.sid, c.matchIds);
      if (existing.some((r) => samePlaces(r, v.mine, v.them))) return res.status(409).json({ ok: false, error: DUPE });
      const shop = (await rows('/report/Customer_Entry_Report?criteria=' + enc('(ID == ' + c.mfg + ')')))[0] || {};
      const data = {
        Supplier_Entry_Form: c.sid, Manufacture: c.mfg,
        Company_Locations: v.mine.location_id, Manufacture_Location_ID: v.mine.location_id, Manufacture_Reps_Allocated_For_Supplier: v.mine.rep_ids,
        Supplier_Locations: v.them.location_id, Supplier_Reps_Allocated_For_Manufacture: v.them.rep_ids,
        Supplier_Manufacture_Match_ID: c.matchIds[0],
        Manufacture_Rep_Account_User_Email: s(shop.Account_User_Email),   // the shop's portal shows rows by this
      };
      const r = await axios.post(creatorApiBase() + '/form/' + PAIR_FORM, { data }, await json());
      bust(c.sid);
      if (!okCode(r)) { console.error('[supplier contacts] add', JSON.stringify(r.data).slice(0, 400)); return res.status(502).json({ ok: false, error: 'The pairing did not save. Please try again.' }); }
      res.json({ ok: true, id: s(r.data && r.data.data && r.data.data.ID) });
    } catch (e) { fail(res, e); }
  });

  app.patch('/api/mfg/suppliers/contacts/:id', async (req, res) => {
    try {
      const b = req.body || {};
      const c = await scope(req, res, b.supplier_id); if (!c) return;
      const existing = await pairRows(c.mfg, c.sid, c.matchIds);
      const row = existing.find((r) => s(r.ID) === s(req.params.id));
      if (!row) return res.status(404).json({ ok: false, error: 'That pairing is gone. Reload the page.' });
      const v = await checkBoth(c, b);
      if (v.error) return res.status(400).json({ ok: false, error: v.error });
      if (existing.some((r) => s(r.ID) !== s(row.ID) && samePlaces(r, v.mine, v.them))) return res.status(409).json({ ok: false, error: DUPE });
      const data = {
        Manufacture: c.mfg,
        Company_Locations: v.mine.location_id, Manufacture_Location_ID: v.mine.location_id, Manufacture_Reps_Allocated_For_Supplier: v.mine.rep_ids,
        Supplier_Locations: v.them.location_id, Supplier_Reps_Allocated_For_Manufacture: v.them.rep_ids,
      };
      const r = await axios.patch(creatorApiBase() + '/report/' + PAIR_REPORT + '/' + s(row.ID), { data }, await json());
      bust(c.sid);
      if (!okCode(r)) { console.error('[supplier contacts] edit', JSON.stringify(r.data).slice(0, 400)); return res.status(502).json({ ok: false, error: 'Your changes did not save. Please try again.' }); }
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.delete('/api/mfg/suppliers/contacts/:id', async (req, res) => {
    try {
      const c = await scope(req, res, req.query.supplier_id); if (!c) return;
      const existing = await pairRows(c.mfg, c.sid, c.matchIds);
      const row = existing.find((r) => s(r.ID) === s(req.params.id));
      if (!row) return res.status(404).json({ ok: false, error: 'That pairing is gone. Reload the page.' });
      const r = await axios.delete(creatorApiBase() + '/report/' + PAIR_REPORT + '/' + s(row.ID), await json());
      bust(c.sid);
      if (!okCode(r)) { console.error('[supplier contacts] delete', JSON.stringify(r.data).slice(0, 400)); return res.status(502).json({ ok: false, error: 'The pairing was not removed. Please try again.' }); }
      res.json({ ok: true, left: existing.length - 1 });
    } catch (e) { fail(res, e); }
  });

  // For the supplier list: every pairing of this shop, by supplier id.
  return {
    async pairsOfShop(mfg) {
      const all = await rows('/report/' + PAIR_REPORT + '?criteria=' + enc('(Manufacture == ' + mfg + ')'));
      const by = new Map();
      all.map(shapePair).forEach((p) => { if (p.supplier_id) by.set(p.supplier_id, (by.get(p.supplier_id) || []).concat([p])); });
      return by;
    },
  };
}

module.exports = { registerSupplierContacts, shapePair, checkSide };
