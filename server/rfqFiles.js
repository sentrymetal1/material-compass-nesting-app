// =============================================================================
//  rfqFiles.js — the drawings a manufacturer sends with a material quote, and which
//  lines each one is for.
// -----------------------------------------------------------------------------
//  The files themselves stay in the project's file store (filestore.js, scope "project").
//  A small manifest on the volume says which files went with which quote and the quote
//  line numbers each file covers:
//
//    rfqfiles-<quoteId>.json   written after Quote_Form is created
//    rfqfiles-p<projectId>.json written just BEFORE it is created
//
//  The project copy exists because Zoho's submit workflow calls the RFQ email hook while
//  the Quote_Form addRecord is still in flight: the hook knows the new quote id, but the
//  send handler does not yet, so the hook falls back to the project's fresh manifest.
//
//  Line numbers are the QUOTE's line numbers (Quote_Line_Item / Line_Item_Fitting, 1..n
//  over what was actually sent), which is what suppliers see, not the project's numbers.
//  A file with all = true is for the whole quote.
// =============================================================================

const filestore = require('./filestore');

const FRESH_MS = 15 * 60 * 1000;
const NOTE_MAX = 250;   // Supplier_Notes on the quote line; keep well inside a text field

function manifestFor(quoteId, projectId) {
  const qid = String(quoteId || '');
  if (/^\d+$/.test(qid)) {
    const m = filestore.readJson('rfqfiles-' + qid + '.json', null);
    if (m) return m;
  }
  const pid = String(projectId || '');
  if (/^\d+$/.test(pid)) {
    const p = filestore.readJson('rfqfiles-p' + pid + '.json', null);
    // Only a manifest written for THIS send: an old one belongs to an earlier quote.
    if (p && !p.quote_id && Date.now() - Date.parse(p.at || 0) < FRESH_MS) return p;
  }
  return null;
}

// The files one supplier should get: whole-quote files, plus any file tied to a line or
// fitting that supplier was actually sent. Each comes back with the refs that apply.
function filesForSupplier(man, lineNums, fitNums) {
  if (!man || !Array.isArray(man.files)) return [];
  const L = new Set((lineNums || []).map(String)), F = new Set((fitNums || []).map(String));
  const out = [];
  for (const f of man.files) {
    const lines = (f.lines || []).map(String).filter(n => L.has(n));
    const fittings = (f.fittings || []).map(String).filter(n => F.has(n));
    if (f.all || lines.length || fittings.length) out.push({ ...f, lines, fittings });
  }
  return out;
}

// "Lines 1, 3 · Fittings 2", or "All lines".
function refText(f) {
  if (f.all) return 'All lines';
  const parts = [];
  if (f.lines && f.lines.length) parts.push((f.lines.length === 1 ? 'Line ' : 'Lines ') + f.lines.join(', '));
  if (f.fittings && f.fittings.length) parts.push((f.fittings.length === 1 ? 'Fitting ' : 'Fittings ') + f.fittings.join(', '));
  return parts.join(' · ');
}

// The note a quote line carries to the supplier: the MFG's own note, then the files
// tied to that line by name. Whole-quote files are not repeated on every line.
function lineNote(note, fileNames) {
  const own = String(note || '').replace(/\s+/g, ' ').trim();
  const see = (fileNames || []).length ? 'See: ' + fileNames.join(', ') : '';
  const full = [own, see].filter(Boolean).join(' — ');
  return full.length > NOTE_MAX ? full.slice(0, NOTE_MAX - 1) + '…' : full;
}

module.exports = { manifestFor, filesForSupplier, refText, lineNote, NOTE_MAX };
