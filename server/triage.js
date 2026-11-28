// ============================================================================
// Quote Triage poller — Quote Triage / RFQ intake (Step 4)
// ----------------------------------------------------------------------------
// For each connected mailbox (Mail_Connection rows): read recent mail via
// Microsoft Graph using the stored refresh token, cheaply PRE-FILTER to
// bid-like emails, run Claude extraction ONLY on those, and write each genuine
// opportunity as a Quote_Opportunity row (deduped on Email_Message_ID, with
// addendum-merge by project name).
//
// Trigger: GET /api/triage/poll  (manual, browser-friendly — returns a summary).
// A scheduler (interval / external cron) gets added once this is proven.
//
// Claude: official @anthropic-ai/sdk with forced tool-use, matching the
// take-off engine's pattern. Model = Haiku (cheap; pre-filter gates volume).
// ============================================================================

const _Anthropic = require('@anthropic-ai/sdk');
const Anthropic = _Anthropic.default || _Anthropic;   // 0.40.x CJS interop
const axios = require('axios');
const { getGraphAccessToken, effectiveConfig } = require('./outlook');
const pdfkind = require('./pdfkind');   // is this PDF something to look at, or something to read?
const { renderTriagePage, renderOpportunityDetail } = require('./triagePage');
const filestore = require('./filestore');
const triageScope = require('./triageScope');   // "What this quote includes" pills

const EXTRACT_MODEL = 'claude-haiku-4-5-20251001';     // bump to 'claude-sonnet-4-6' if extraction quality lags

const OPP_FORM   = 'Quote_Opportunity';
const OPP_REPORT = 'Quote_Opportunity_Report';         // confirm this report link name in Zoho
const MC_REPORT  = 'Mail_Connection_Report';
const CLIENT_REPORT = 'MFG_Client_Form_Report';        // client list; scope by Manufacturer==<mfg id>

// ---- Cheap pre-filter --------------------------------------------------------
// Only emails that smell like a bid invite reach Claude. Keeps cost down and
// avoids running extraction on newsletters/invoices/etc. Inclusive on purpose.
const BID_SIGNALS = [
  'invitation to bid', 'invite to bid', 'itb', 'request for quote', 'rfq',
  'request for proposal', 'rfp', 'addendum', 'bid date', 'bid due', 'bid time',
  'due date', 'prequalification', 'pre-qualification', 'plans and specs',
  'plans & specs', 'takeoff', 'take-off', 'estimate', 'estimating', 'bid invitation',
  'project documents', 'view documents', 'trades', 'scope of work',
  // common bid platforms / GC senders
  'constructconnect', 'buildingconnected', 'isqft', 'smartbid', 'pipelinesuite',
  'planhub', 'procore', 'dodge', 'bidmail', 'buildingconnected.com',
];
function looksLikeBid(subject, fromAddr, preview) {
  const hay = ((subject || '') + ' ' + (fromAddr || '') + ' ' + (preview || '')).toLowerCase();
  return BID_SIGNALS.some(s => hay.indexOf(s) >= 0);
}

// ---- Project-name normalization for Layer-2 dedup ----------------------------
// The same project often arrives twice (a bid-platform notice + an internal
// "FW:") with slightly different spelling of the name. Exact match misses those,
// so we collapse to a canonical key: lowercase, expand a few SAFE construction
// abbreviations, strip punctuation, and squeeze whitespace. Kept deliberately
// conservative — we don't fuzzy-match by edit distance (that risks merging two
// genuinely different bids, e.g. "Building A" vs "Building B", which would drop
// a real opportunity). Only formatting/abbreviation noise is normalized away.
function normalizeProjectKey(name) {
  let s = (name || '').toLowerCase().trim();
  if (!s) return '';
  s = s.replace(/&/g, ' and ');
  // expand a small set of unambiguous abbreviations seen in bid project names
  s = s.replace(/\b(ph|phs)\b/g, 'phase')
       .replace(/\bbldg\b/g, 'building')
       .replace(/\b(reno|renov)\b/g, 'renovation');
  // drop punctuation, collapse whitespace -> "Ph 5.1" and "Phase 5.1" converge
  s = s.replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
  return s;
}

// ---- Client-name normalization for GC -> MFG_Client_Form matching ----------
// Canonicalize a company name so "Resetarits Construction" matches
// "Resetarits Construction, Inc.": lowercase, &->and, strip punctuation, drop a
// trailing legal suffix. Conservative — only a UNIQUE normalized match is used
// (ambiguous/none -> leave the client blank, per Mark: wrong client is worse).
function normClientName(s) {
  let x = (s || '').toLowerCase().trim();
  if (!x) return '';
  x = x.replace(/&/g, ' and ');
  x = x.replace(/[^a-z0-9]+/g, ' ').trim();
  x = x.replace(/\bcompany\b/g, 'co');                                   // Company == Co.
  x = x.replace(/\s+(incorporated|inc|llc|llp|ltd|corp|corporation)\s*$/, '').trim();
  return x.replace(/\s+/g, ' ');
}
function isTokenPrefix(a, b) { // true if word-array a is a leading prefix of b
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
// Match a GC name to a client record id. Exact normalized match first; then a
// word-PREFIX match so a short client ("Resetarits") matches a longer GC name
// ("Resetarits Construction") and vice versa. UNIQUE match only — if two
// clients could match, return blank (Mark: a wrong client is worse than none).
function matchClientId(map, customerName) {
  const nk = normClientName(customerName);
  if (!nk || !map) return '';
  if (map[nk]) return map[nk].length === 1 ? map[nk][0] : '';
  const oppTokens = nk.split(' ');
  const ids = new Set();
  for (const ck of Object.keys(map)) {
    if (ck.length < 4) continue; // skip ultra-short keys to avoid false hits
    const cTokens = ck.split(' ');
    if (isTokenPrefix(cTokens, oppTokens) || isTokenPrefix(oppTokens, cTokens)) {
      for (const id of map[ck]) ids.add(id);
    }
  }
  return ids.size === 1 ? Array.from(ids)[0] : '';
}

// ---- Claude extraction -------------------------------------------------------
const EXTRACT_SYSTEM =
  "You are a quote-triage assistant for a STRUCTURAL & MISCELLANEOUS STEEL FABRICATOR (Sentry Metal). " +
  "You read one email and decide whether it is a genuine quote/bid opportunity that a steel fabricator could bid, " +
  "then extract key fields via the submit_opportunity tool.\n" +
  "RELEVANT = invitations to bid, RFQs/RFPs, or addendums for construction projects that include steel scope " +
  "(structural steel framing, miscellaneous metals, railings, stairs, ladders, embeds, plate, lintels, bollards, etc.).\n" +
  "NOT RELEVANT (set is_rfq=false, low confidence) = newsletters, invoices, payment notices, purchase orders to us, " +
  "spam, scheduling, or projects with NO steel scope at all.\n" +
  "EXTRACTION RULES:\n" +
  "- customer_name = the company REQUESTING the quote (the GC / EOR / owner), NOT the bid platform (e.g. NOT 'ConstructConnect').\n" +
  "- due_date = the bid/quote due date as YYYY-MM-DD. CRITICAL: if a note, addendum, or 'note to bidders' OVERRIDES the " +
  "labeled bid date (e.g. 'bid date changed from 6/16 to 6/24'), use the OVERRIDE date. Empty string if no due date.\n" +
  "- material_scope = ONLY the steel-relevant trades/scope; omit unrelated divisions (concrete, electrical, painting, etc.).\n" +
  "- notification_type = 'addendum' if this is an addendum to an existing bid, 'new' for a first invitation, else 'other'.\n" +
  "- confidence = 0..1 that this is a genuine steel-relevant opportunity.\n" +
  "- unit_counts = HOW MANY of an assembly or unit the request asks for, ONLY where the text states a number " +
  "('10 frame supports', '(4) skids', 'QTY 2 stairs', 'two identical platforms'). One entry per item: item = the " +
  "assembly as written, count = the whole number, evidence = the exact words it came from. Never infer a count from " +
  "context and never count line items or drawings. Empty array when no count is stated.\n" +
  triageScope.SCOPE_PROMPT_RULE +
  "- IMPORTANT: if a field cannot be determined from the email content, return an EMPTY STRING (\"\") " +
  "for it — never 'UNKNOWN', 'N/A', 'TBD', or a guess. Bid-platform notification emails are often sparse " +
  "(details behind a paid link); leaving fields blank is correct and expected.\n" +
  "Always call submit_opportunity. No prose.";

const EXTRACT_TOOL = {
  name: 'submit_opportunity',
  description: 'Record the triage decision and extracted fields for one email.',
  input_schema: {
    type: 'object',
    properties: {
      is_rfq:            { type: 'boolean', description: 'true if a genuine steel-relevant quote/bid opportunity' },
      confidence:        { type: 'number',  description: '0..1 confidence it is a genuine steel-relevant opportunity' },
      notification_type: { type: 'string',  enum: ['new', 'addendum', 'other'] },
      customer_name:     { type: 'string',  description: 'company requesting the quote (GC/EOR/owner), not the bid platform' },
      project_name:      { type: 'string' },
      due_date:          { type: 'string',  description: 'bid/quote due date YYYY-MM-DD, honoring any override note; empty if none' },
      location:          { type: 'string',  description: 'project location (city, state) or address' },
      material_scope:    { type: 'string',  description: 'steel-relevant scope only' },
      summary:           { type: 'string',  description: '2-3 sentence triage summary' },
      unit_counts:       {
        type: 'array',
        description: 'how many of each assembly/unit the request states it wants; empty if none stated',
        items: {
          type: 'object',
          properties: {
            item:     { type: 'string', description: 'the assembly as the request names it' },
            count:    { type: 'integer', minimum: 1 },
            evidence: { type: 'string', description: 'the exact words the count was read from' },
          },
          required: ['item', 'count', 'evidence'],
        },
      },
      scope:             triageScope.SCOPE_SCHEMA,
    },
    required: ['is_rfq', 'confidence', 'summary'],
  },
};

// Manual intake. Same tool and the same extraction rules, but the source is a
// pile of whatever the estimator has rather than one email — typed notes, a
// photo of a pencil breakdown, a supplier quote PDF, a forwarded thread pasted
// as text. The rules that matter (customer is the GC not the platform, honour a
// date override, blank beats a guess) are identical, so the base prompt is
// reused and only the framing changes.
const MANUAL_SYSTEM = EXTRACT_SYSTEM
  .replace('You read one email and', 'You read a set of materials an estimator has supplied and')
  + "\nTHIS IS A MANUAL ENTRY, not an email. The material may be typed notes, a photograph of a "
  + "handwritten take-off, a supplier quotation, a drawing, a spreadsheet, or text pasted out of "
  + "an email thread. Read everything given.\n"
  + "- is_rfq: a manual entry is here BECAUSE the estimator intends to quote it. Set true unless "
  + "the material plainly has no steel scope at all. Do not decline it for being scrappy, "
  + "handwritten, or incomplete — that is the normal shape of this input.\n"
  + "- project_name: if nothing states one, build a short descriptive name from the content "
  + "rather than leaving it blank, since this row has no email subject to fall back on.\n"
  + "- confidence here measures how well the MATERIAL SUPPORTS the extraction, not whether it is "
  + "worth bidding. Sparse notes should read low and still come through.";

// Turns the caller's mixed bag into Anthropic content blocks. Images and PDFs go
// as native blocks so the model actually looks at them; anything already text is
// inlined and truncated, because a pasted thread can be enormous and the tail of
// it is rarely the part that carries the bid date.
// The 100-page ceiling is PER REQUEST, summed across every PDF — not per document. Capping
// each file at 100 was not enough: a 149-page BOM trimmed to 100, plus three short drawings,
// still failed. So the budget has to be shared out.
//
// Shared max-min fair: small documents get every page they have, and whatever is left over
// goes to the long one. Three one-page drawings and a 149-page BOM means the drawings arrive
// whole and the BOM gets 97. That is the right way round — each drawing is a distinct thing
// triage needs to see, while the BOM only has to be recognisable as a BOM.
//
// Triage only has to recognise the opportunity, not read the job, and the FULL file is stored
// for the take-off regardless, so nothing is lost downstream.
// 100 is the API's page ceiling, but it is not the binding constraint: a hundred PDF pages
// came to ~207,000 tokens against a 200,000 limit, so the request failed on length instead.
// PDF pages cost roughly 2,000 tokens each, and that varies — a dense BOM page costs far more
// than a drawing. So the default sits well under the ceiling, and extractManual halves it and
// retries if a particular set still comes out too long. Triage only has to RECOGNISE the
// opportunity; it does not need forty pages of bill of material to tell that it is one.
const PDF_PAGE_BUDGET = 40;

function pdfPageCount(b64) {
  try {
    const { PDFDocument } = require('pdf-lib');
    return PDFDocument.load(Buffer.from(b64, 'base64'), { ignoreEncryption: true })
      .then(d => d.getPageCount()).catch(() => null);
  } catch (e) { return Promise.resolve(null); }
}

async function trimPdf(b64, keep) {
  const { PDFDocument } = require('pdf-lib');
  const src = await PDFDocument.load(Buffer.from(b64, 'base64'), { ignoreEncryption: true });
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, Array.from({ length: keep }, (_, i) => i));
  pages.forEach(p => out.addPage(p));
  return Buffer.from(await out.save()).toString('base64');
}

// Hands back, per PDF, how many pages it may send. Unmeasurable files are left alone —
// they cannot be trimmed, and the API's own complaint beats one we invented.
async function allocatePdfPages(pdfs, budget) {
  const PDF_BUDGET = budget || PDF_PAGE_BUDGET;
  const counted = [];
  for (const p of pdfs) counted.push({ ref: p, pages: await pdfPageCount(p.data) });
  const known = counted.filter(c => c.pages != null);
  const total = known.reduce((s, c) => s + c.pages, 0);
  if (total <= PDF_BUDGET) { counted.forEach(c => { c.keep = c.pages; }); return counted; }

  // Shortest first, so anything that fits within its fair share is granted in full and its
  // unused share rolls forward to the documents that actually need the room.
  const queue = known.slice().sort((a, b) => a.pages - b.pages);
  let left = PDF_BUDGET, n = queue.length;
  queue.forEach((c) => {
    const share = Math.max(1, Math.floor(left / n));
    c.keep = Math.min(c.pages, share);
    left -= c.keep; n -= 1;
  });
  counted.filter(c => c.pages == null).forEach(c => { c.keep = null; });
  console.log('[triage] ' + total + ' PDF pages across ' + known.length + ' file(s) exceeds the ' +
    PDF_BUDGET + '-page request budget — sending ' +
    queue.map(c => '"' + (c.ref.name || 'file') + '" ' + c.keep + '/' + c.pages).join(', '));
  return counted;
}

async function manualContent(text, attachments, budget) {
  const content = [];
  const note = String(text || '').trim();
  if (note) content.push({ type: 'text', text: 'ESTIMATOR NOTES / PASTED MATERIAL:\n' + note.slice(0, 60000) });
  const list = (Array.isArray(attachments) ? attachments : []).filter(Boolean);
  const pdfs = list.filter(a => a.data && a.kind !== 'image' && a.kind !== 'text');

  // Split the PDFs by how they have to be READ, before anything is budgeted.
  // A drawing has to be seen and costs image tokens per page, so it lives inside the page
  // budget. A BOM or a spec only has to be read, and as text it costs about a fifth as much —
  // which means the WHOLE document goes rather than the first N pages of it. Sending both down
  // the image path is what made a customer's bill of material fail while drawings went through.
  // read_as comes from the user when they have corrected the guess on the intake screen.
  // Extraction is attempted HERE, before anything is budgeted, because a document that cannot
  // be read as text is not a document — it is a drawing, and it has to go back into the page
  // budget. Deciding that later meant a failed extraction fell through to sending the whole
  // untrimmed file, which sailed past the budget and 400'd the request. Classify, then commit.
  const asDocument = [], docText = new Map();
  for (const a of pdfs) {
    let kind = String(a.read_as || '').toLowerCase();
    if (kind !== 'text' && kind !== 'drawing') {
      try { kind = (await pdfkind.inspect(a.name, a.data)).kind; }
      catch (e) { kind = 'drawing'; }   // safe: the drawing path is the budgeted one
    }
    if (kind !== 'text') continue;
    try {
      const t = await pdfkind.extractText(a.data);
      if (!t.text || t.text.length < 40) throw new Error('no text in it');
      docText.set(a, t);
      asDocument.push(a);
    } catch (e) {
      console.log('[triage] "' + (a.name || 'file') + '" was marked a document but yielded no text (' +
        e.message + ') — putting it back on the drawing budget');
    }
  }
  const asDrawing = pdfs.filter(a => asDocument.indexOf(a) < 0);

  // Only drawings compete for the page budget now.
  const alloc = new Map();
  (await allocatePdfPages(asDrawing, budget)).forEach(c => alloc.set(c.ref, c));

  for (const a of list) {
    if (a.kind === 'image' && a.data) {
      content.push({ type: 'image', source: { type: 'base64', media_type: a.media_type || 'image/png', data: a.data } });
    } else if (a.kind === 'text' && a.text) {
      content.push({ type: 'text', text: 'ATTACHED — ' + (a.name || 'file') + ':\n' + String(a.text).slice(0, 60000) });
    } else if (a.data && docText.has(a)) {
      // Read, not seen. No budget, no truncation — the whole document goes. The text was
      // already pulled out above, so there is no failure path left to get wrong here.
      const t = docText.get(a);
      console.log('[triage] "' + (a.name || 'file') + '" read as TEXT: ' + t.pages + ' pages, ' +
        t.text.length + ' chars (~' + Math.round(t.text.length / 4) + ' tokens, against ~' +
        (t.pages * 2000) + ' as page images)');
      content.push({ type: 'text', text: 'ATTACHED — ' + (a.name || 'file') + ' (' + t.pages +
        ' pages, read as text' + (t.truncated ? ', truncated' : ' in full') + '):\n' + t.text });
    } else if (a.data) {
      const c = alloc.get(a) || {};
      let data = a.data;
      if (c.pages != null && c.keep != null && c.keep < c.pages) {
        try {
          data = await trimPdf(a.data, c.keep);
          content.push({ type: 'text', text: 'ATTACHED — ' + (a.name || 'file') + ' is ' + c.pages +
            ' pages. Only the first ' + c.keep + ' are shown here, because drawings share a page ' +
            'budget. Do not treat this as the whole document; the complete file is on the job ' +
            'for the take-off.' });
        } catch (e) {
          console.log('[triage] could not trim "' + (a.name || 'file') + '": ' + e.message);
        }
      }
      content.push({ type: 'document', source: { type: 'base64', media_type: a.media_type || 'application/pdf', data: data } });
    }
  }
  if (!content.length) content.push({ type: 'text', text: '(no material supplied)' });
  return content;
}

// Page count is only a proxy for token cost, and a rough one: a dense BOM page costs several
// times a drawing sheet. So when a particular set still comes out over the context limit,
// halve the page budget and try again rather than handing the estimator a raw 400. Triage only
// has to recognise the opportunity, so fewer pages still answers the question it is asking.
async function extractManual(client, text, attachments) {
  let budget = PDF_PAGE_BUDGET, lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await client.messages.create({
        model: EXTRACT_MODEL,
        max_tokens: 1536,   // room for the scope pills + their evidence
        system: MANUAL_SYSTEM,
        tools: [EXTRACT_TOOL],
        tool_choice: { type: 'tool', name: 'submit_opportunity' },
        messages: [{ role: 'user', content: await manualContent(text, attachments, budget) }],
      });
      const toolUse = resp.content.find(b => b.type === 'tool_use');
      recordTriageCost('triage upload', resp.usage);
      return { out: toolUse ? toolUse.input : null, usage: resp.usage };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (!/prompt is too long|too many tokens|maximum context/i.test(msg)) throw e;
      lastErr = e;
      budget = Math.max(4, Math.floor(budget / 2));
      console.log('[triage] prompt too long — retrying with a ' + budget + '-page budget');
    }
  }
  throw lastErr;
}

async function extractOpportunity(client, email) {
  const body = (email.body || '').slice(0, 8000);
  const userText =
    'FROM: ' + (email.fromName || '') + ' <' + (email.fromAddr || '') + '>\n' +
    'RECEIVED: ' + (email.received || '') + '\n' +
    'SUBJECT: ' + (email.subject || '') + '\n\n' +
    'BODY:\n' + body;
  const resp = await client.messages.create({
    model: EXTRACT_MODEL,
    max_tokens: 1536,   // room for the scope pills + their evidence
    system: EXTRACT_SYSTEM,
    tools: [EXTRACT_TOOL],
    tool_choice: { type: 'tool', name: 'submit_opportunity' },
    messages: [{ role: 'user', content: userText }],
  });
  const toolUse = resp.content.find(b => b.type === 'tool_use');
  recordTriageCost('triage email', resp.usage);
  return { out: toolUse ? toolUse.input : null, usage: resp.usage };
}

// Triage reads every RFQ email with the AI; that spend belongs in the ledger with everything else.
// Haiku 4.5: $1 / $5 per million tokens in / out.
function recordTriageCost(kind, usage) {
  try {
    const u = usage || {};
    const usd = ((u.input_tokens || 0) * 1 + (u.cache_creation_input_tokens || 0) * 1.25 +
                 (u.cache_read_input_tokens || 0) * 0.1 + (u.output_tokens || 0) * 5) / 1000000;
    require('./costLedger').record(kind, usd);
  } catch (e) { /* never let bookkeeping break a scan */ }
}

// ---- Microsoft Graph ---------------------------------------------------------
async function listRecentMessages(accessToken, top) {
  const url = 'https://graph.microsoft.com/v1.0/me/messages'
    + '?$select=id,internetMessageId,subject,from,receivedDateTime,bodyPreview,hasAttachments,webLink'
    + '&$top=' + (top || 25) + '&$orderby=receivedDateTime desc';
  const resp = await axios.get(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  return (resp.data && resp.data.value) || [];
}
// Time-window scan: ALL messages received since `sinceIso`, paged via
// @odata.nextLink. Robust for high-volume inboxes where the newest N messages
// are mostly marketing and would bury the RFQs. Capped for safety.
async function listMessagesSince(accessToken, sinceIso, maxMessages) {
  let url = 'https://graph.microsoft.com/v1.0/me/messages'
    + '?$select=id,internetMessageId,subject,from,receivedDateTime,bodyPreview,hasAttachments,webLink'
    + '&$filter=' + encodeURIComponent('receivedDateTime ge ' + sinceIso)
    + '&$top=50&$orderby=receivedDateTime desc';
  const all = [];
  let pages = 0;
  while (url && all.length < maxMessages && pages < 40) {
    const resp = await axios.get(url, { headers: { Authorization: 'Bearer ' + accessToken } });
    all.push(...((resp.data && resp.data.value) || []));
    url = resp.data['@odata.nextLink'] || null;
    pages++;
  }
  return all.slice(0, maxMessages);
}

// Server-side search of the WHOLE mailbox for bid-like terms. Robust for
// high-volume inboxes where a newest-N scan never reaches older RFQs — Graph
// $search ignores volume and returns only matching messages.
const SEARCH_TERMS = [
  'invitation to bid', 'addendum', 'bid date', 'request for quote',
  'request for proposal', 'plans and specs', 'isqft', 'constructconnect',
  'buildingconnected', 'planhub', 'procore', 'smartbid', 'pipelinesuite',
];
async function searchMessages(accessToken, term, maxMessages) {
  // $search can't combine with $orderby; results are relevance-ranked.
  let url = 'https://graph.microsoft.com/v1.0/me/messages'
    + '?$search=' + encodeURIComponent('"' + term + '"')
    + '&$select=id,internetMessageId,subject,from,receivedDateTime,bodyPreview,hasAttachments,webLink'
    + '&$top=50';
  const all = [];
  let pages = 0;
  while (url && all.length < maxMessages && pages < 6) {
    const resp = await axios.get(url, { headers: { Authorization: 'Bearer ' + accessToken } });
    all.push(...((resp.data && resp.data.value) || []));
    url = resp.data['@odata.nextLink'] || null;
    pages++;
  }
  return all;
}
async function searchAllBidMessages(accessToken, sinceIso, maxTotal) {
  const seen = {};
  const out = [];
  for (const term of SEARCH_TERMS) {
    let msgs = [];
    try { msgs = await searchMessages(accessToken, term, 150); }
    catch (e) { continue; }
    for (const m of msgs) {
      if (seen[m.id]) continue;
      if (sinceIso && m.receivedDateTime && m.receivedDateTime < sinceIso) continue;
      seen[m.id] = 1;
      out.push(m);
      if (out.length >= maxTotal) return out;
    }
  }
  return out;
}

async function fetchMessageText(accessToken, id) {
  // Prefer plain-text body so we don't have to strip HTML.
  const url = 'https://graph.microsoft.com/v1.0/me/messages/' + id + '?$select=subject,body,from,receivedDateTime';
  const resp = await axios.get(url, {
    headers: { Authorization: 'Bearer ' + accessToken, Prefer: 'outlook.body-content-type="text"' },
  });
  return (resp.data && resp.data.body && resp.data.body.content) || '';
}
async function listMessageAttachments(accessToken, id) {
  try {
    const url = 'https://graph.microsoft.com/v1.0/me/messages/' + id + '/attachments?$select=name,contentType,size';
    const resp = await axios.get(url, { headers: { Authorization: 'Bearer ' + accessToken } });
    return ((resp.data && resp.data.value) || []).map(a => a.name).filter(Boolean);
  } catch (e) { return []; }
}

// ---- Zoho date formatting ----------------------------------------------------
// MaterialCompass forms display dates as "MMM dd, yyyy". Writing the wrong
// format gets the row rejected, so we match it — and the insert has a
// retry-without-dates fallback so a format mismatch can never lose a row.
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtDate(isoOrYmd) {
  if (!isoOrYmd) return '';
  const d = new Date(isoOrYmd);
  if (isNaN(d.getTime())) return '';
  return MON[d.getMonth()] + ' ' + String(d.getDate()).padStart(2, '0') + ', ' + d.getFullYear();
}
function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return fmtDate(iso) + ' ' + hh + ':' + mm + ':' + ss;
}

// Zoho returns a "no records" condition in several shapes depending on whether
// the report is empty vs the criteria simply matched nothing. ALL of these mean
// "not found", not a real error — treat them as empty so dedup/lookups proceed.
//   9220 = "No records exist in this report"
//   9280 = "No records found matching the given criteria"
//   3100 = success-but-no-matching-records
function isNoRecords(e) {
  const d = e && e.response && e.response.data;
  const code = d && d.code;
  if (code === 9220 || code === 9280 || code === 3100) return true;
  const msg = (d && (d.message || d.description)) || '';
  return /no records/i.test(msg);
}

// Zoho returns HTTP 200 with {code:4000} when the daily Developer API quota is
// exhausted — and an empty data[] that otherwise reads as "nothing found".
// Throw a tagged error so callers can surface it instead of silently showing 0.
function throwIfQuota(resp) {
  if (resp && resp.data && resp.data.code === 4000) {
    const err = new Error('Daily data limit reached (code 4000)');
    err.zohoQuota = true;
    throw err;
  }
}
function isQuotaError(e) {
  return !!(e && (e.zohoQuota || (e.response && e.response.data && e.response.data.code === 4000)));
}
// Out of quota is not "not found" — saying so sends people hunting for a record that exists.
const QUOTA_PAGE = '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:48px;color:#23303b;background:#f4f6f9">' +
  '<b>Daily data limit reached.</b><br>The RFQ is still there — it will show after the limit resets overnight.</body>';

// ---- Route registration ------------------------------------------------------
function registerTriageRoutes(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders } = deps;

  // In-process scan-job state, keyed by manufacturer (single process; resets on
  // deploy). Lets a long scan run in the background while the UI polls status,
  // so a big first scan never hits the request-gateway timeout.
  const scanJobs = {};
  const jobKey = (req) => (req.query.manufacture || 'all').toString();

  // In-process "last scan finished" timestamps, keyed by manufacturer id (+ a
  // global). Resets on deploy, but gives the UI a real last-scanned time the
  // moment any scan completes — independent of whether the Mail_Connection form
  // has a durable Last_Synced field. The Zoho field (when present) takes
  // precedence in the opportunities endpoint; this is the fallback.
  const lastScanAt = {};
  function markScanned(manufactureId) {
    const iso = new Date().toISOString();
    lastScanAt[manufactureId || 'all'] = iso;
    lastScanAt.__any = iso;
  }

  function zCriteria(field, value) {
    // Exact-match text criteria, URL-encoded; strip quotes that would break it.
    const safe = String(value == null ? '' : value).replace(/"/g, '');
    return encodeURIComponent('(' + field + '=="' + safe + '")');
  }

  // Cached map of normalized client name -> [record ids] for a manufacturer,
  // so GC-name matching costs one Zoho read per 10 min (not per opportunity).
  const _clientMapCache = {};
  async function getClientMap(manufactureId) {
    const key = manufactureId || 'all';
    const hit = _clientMapCache[key];
    if (hit && (Date.now() - hit.at) < 10 * 60 * 1000) return hit.map;
    const rows = await getClientRows(manufactureId);
    const map = {};
    for (const row of rows) {
      const nk = normClientName(row.Client_Company_Name);
      if (!nk) continue;
      (map[nk] = map[nk] || []).push(row.ID);
    }
    _clientMapCache[key] = { at: Date.now(), map };
    return map;
  }

  // The shop's client records, cached 10 min. Feeds both the GC-name matching above and the
  // Client search box on "Start a quote", so the two cost one Zoho read between them.
  const _clientRowsCache = {};
  async function getClientRows(manufactureId) {
    const key = manufactureId || 'all';
    const hit = _clientRowsCache[key];
    if (hit && (Date.now() - hit.at) < 10 * 60 * 1000) return hit.rows;
    const token = await getAccessToken();
    const base = creatorApiBase();
    const path = manufactureId
      ? '/report/' + CLIENT_REPORT + '?criteria=' + encodeURIComponent('(Manufacturer==' + manufactureId + ')') + '&limit=500'
      : '/report/' + CLIENT_REPORT + '?limit=500';
    let rows = [];
    try {
      const r = await axios.get(base + path, { headers: zohoHeaders(token) });
      throwIfQuota(r);
      rows = (r.data && r.data.data) || [];
    } catch (e) {
      if (isQuotaError(e)) throw e;
      if (!isNoRecords(e)) throw e;
    }
    _clientRowsCache[key] = { at: Date.now(), rows };
    return rows;
  }

  async function getConnectedMailboxes(mailboxFilter) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    // Include 'Error' connections too, so a transient failure (which flips a
    // mailbox to 'Error') self-heals on the next scan instead of permanently
    // dropping it from rotation. pollMailbox sets it back to 'Connected' on a
    // successful run, or re-flags 'Error' if the token genuinely fails.
    const crit = encodeURIComponent('((Connection_Status=="Connected") || (Connection_Status=="Error"))');
    let path = '/report/' + MC_REPORT + '?criteria=' + crit + '&limit=200';
    try {
      const r = await axios.get(base + path, { headers: zohoHeaders(token) });
      throwIfQuota(r);
      let rows = (r.data && r.data.data) || [];
      if (mailboxFilter) rows = rows.filter(x => (x.Mailbox_Email || '').toLowerCase() === mailboxFilter.toLowerCase());
      return rows;
    } catch (e) {
      if (isQuotaError(e)) throw e;
      if (isNoRecords(e)) return [];
      throw e;
    }
  }

  // Preload ALL existing opportunities for a manufacturer in ONE read, so the
  // scan can dedup in memory instead of 2 Zoho reads per candidate email. Cuts
  // a re-scan from ~50+ Zoho calls to ~4.  (limit 200 — plenty at current scale.)
  async function loadExistingOpportunities(manufactureId) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    const path = manufactureId
      ? '/report/' + OPP_REPORT + '?criteria=' + encodeURIComponent('(Manufacture==' + manufactureId + ')') + '&limit=200'
      : '/report/' + OPP_REPORT + '?limit=200';
    let rows = [];
    try {
      const r = await axios.get(base + path, { headers: zohoHeaders(token) });
      throwIfQuota(r);
      rows = (r.data && r.data.data) || [];
    } catch (e) {
      if (isQuotaError(e)) throw e;
      if (!isNoRecords(e)) throw e;
    }
    const messageIds = new Set();
    const openByProject = new Map();
    for (const row of rows) {
      if (row.Email_Message_ID) messageIds.add(row.Email_Message_ID);
      const status = row.Status || '';
      const proj = normalizeProjectKey(row.Project);
      if (proj && status !== 'Decline' && status !== 'Archived' && !openByProject.has(proj)) {
        openByProject.set(proj, { ID: row.ID, Status: status, Summary: row.Summary, Due_Date: row.Due_Date });
      }
    }
    return { messageIds, openByProject };
  }

  async function opportunityExistsByMessageId(messageId) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    try {
      const r = await axios.get(base + '/report/' + OPP_REPORT + '?criteria=' + zCriteria('Email_Message_ID', messageId) + '&limit=1',
        { headers: zohoHeaders(token) });
      return ((r.data && r.data.data) || []).length > 0;
    } catch (e) {
      if (isNoRecords(e)) return false;
      throw e;
    }
  }

  async function findOpenOpportunityByProject(projectName) {
    if (!projectName) return null;
    const token = await getAccessToken();
    const base = creatorApiBase();
    try {
      const r = await axios.get(base + '/report/' + OPP_REPORT + '?criteria=' + zCriteria('Project', projectName) + '&limit=5',
        { headers: zohoHeaders(token) });
      const rows = (r.data && r.data.data) || [];
      // Prefer a still-open one (not Decline/Archived).
      // Only an OPEN opportunity counts as a match — a Declined/Archived one
      // shouldn't block a fresh re-invitation for the same project.
      return rows.find(x => x.Status !== 'Decline' && x.Status !== 'Archived') || null;
    } catch (e) {
      if (isNoRecords(e)) return null;
      throw e;
    }
  }

  // Insert, STRICTLY verifying Zoho actually created the record. Zoho returns
  // HTTP 200 even on field-level failures (non-3000 code, no data.ID), so we
  // must inspect the body — not just "did it throw". Retry-without-dates on a
  // value/format error so a date mismatch never blocks the row.
  async function postOpportunity(token, base, data) {
    const resp = await axios.post(base + '/form/' + OPP_FORM, { data },
      { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
    return resp.data || {};
  }
  function insertResultOf(body, dateDropped) {
    const id = body?.data?.ID || null;
    const ok = id && (body.code === undefined || body.code === 3000);
    return { ok: !!ok, id, dateDropped, code: body.code, message: body.message || (body.data && body.data.message) || null, raw: body };
  }
  async function insertOpportunity(fields) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    let body;
    try {
      body = await postOpportunity(token, base, fields);
    } catch (e) {
      body = e.response?.data || { code: 'HTTP_' + (e.response?.status || '?'), message: e.message };
    }
    let result = insertResultOf(body, false);
    if (!result.ok) {
      console.error('[triage] insert not confirmed:', JSON.stringify(body));
      // Retry once without the date fields (covers date-format rejections).
      const retry = { ...fields }; delete retry.Received_Date; delete retry.Due_Date;
      try {
        const body2 = await postOpportunity(token, base, retry);
        result = insertResultOf(body2, true);
        if (!result.ok) console.error('[triage] insert retry (no dates) still failed:', JSON.stringify(body2));
      } catch (e2) {
        const b2 = e2.response?.data || { code: 'HTTP_' + (e2.response?.status || '?'), message: e2.message };
        result = insertResultOf(b2, true);
      }
    }
    return result;
  }

  // Zoho refuses with HTTP 200 and a code in the body. Unchecked, a refused Quote/Skip/Remove
  // reported success while the row stayed where it was. Throw instead, so the callers' retry
  // (without the date) runs and a real refusal reaches the page.
  async function patchOpportunity(id, fields) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    const r = await axios.patch(base + '/report/' + OPP_REPORT + '/' + id, { data: fields },
      { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
    throwIfQuota(r);
    const body = r.data || {};
    if (body.code !== undefined && body.code !== 3000) {
      throw new Error('Zoho refused the change (code ' + body.code + '): ' +
        ([].concat(body.error || [], body.message || []).filter(Boolean).join('; ') || JSON.stringify(body).slice(0, 200)));
    }
  }

  async function updateConnection(id, fields) {
    const token = await getAccessToken();
    const base = creatorApiBase();
    await axios.patch(base + '/report/' + MC_REPORT + '/' + id, { data: fields },
      { headers: { ...zohoHeaders(token), 'Content-Type': 'application/json' } });
  }

  async function pollMailbox(conn, opts) {
    const summary = {
      mailbox: conn.Mailbox_Email, scanned: 0, prefiltered: 0, extracted: 0,
      written: 0, updated: 0, skipped_dupe: 0, skipped_project: 0, not_rfq: 0, errors: [],
    };
    // Zoho returns an unset lookup as an empty object {} (which is truthy!),
    // so pull .ID explicitly and treat a no-ID object as blank — otherwise we'd
    // post {} and Zoho rejects the whole row with code 3001 "Invalid column value".
    const manufactureId = (conn.Manufacture && typeof conn.Manufacture === 'object')
      ? (conn.Manufacture.ID || '')
      : (conn.Manufacture || '');
    let accessToken;
    try {
      const tok = await getGraphAccessToken(conn.Refresh_Token);
      accessToken = tok.access_token;
      // Microsoft may rotate the refresh token — persist the new one.
      if (tok.refresh_token && tok.refresh_token !== conn.Refresh_Token) {
        await updateConnection(conn.ID, { Refresh_Token: tok.refresh_token });
      }
    } catch (e) {
      const detail = e.response?.data?.error_description || e.message;
      summary.errors.push('token: ' + detail);
      await updateConnection(conn.ID, { Connection_Status: 'Error', Sync_Error: String(detail).slice(0, 2000) });
      return summary;
    }

    const anthropic = new Anthropic(); // ANTHROPIC_API_KEY from env
    let messages = [];
    try {
      if (opts.days || opts.sinceIso) {
        // Explicit sinceIso ("since last scan", incremental) wins; else compute
        // the window from days. The 2-day recent union below still applies.
        const sinceIso = opts.sinceIso || new Date(Date.now() - opts.days * 86400000).toISOString();
        // Primary: search the whole mailbox for bid-like terms within the window
        // (immune to inbox volume). Fall back to a newest-N scan if search errors.
        try {
          messages = await searchAllBidMessages(accessToken, sinceIso, 600);
        } catch (e) {
          messages = await listMessagesSince(accessToken, sinceIso, opts.maxMessages || 2000);
        }
        // Union in the last ~2 days of mail too — the search index can lag a few
        // minutes, so brand-new RFQs might not be searchable yet.
        try {
          const recent = await listMessagesSince(accessToken, new Date(Date.now() - 2 * 86400000).toISOString(), 300);
          const seen = {};
          messages.forEach(m => { seen[m.id] = 1; });
          recent.forEach(m => { if (!seen[m.id]) { seen[m.id] = 1; messages.push(m); } });
        } catch (e) { /* non-fatal */ }
      } else {
        messages = await listRecentMessages(accessToken, opts.top);
      }
    } catch (e) { summary.errors.push('list: ' + (e.response?.data?.error?.message || e.message)); return summary; }

    summary.scanned = messages.length;
    let newestSeen = conn.Last_Seen_Message || '';

    // One read of existing opportunities → in-memory dedup for the whole scan.
    let known;
    try {
      known = await loadExistingOpportunities(manufactureId);
    } catch (e) {
      if (isQuotaError(e)) {
        summary.quota = true;
        summary.errors.push('Daily data limit reached — try again after it resets overnight.');
        return summary;
      }
      summary.errors.push('load existing: ' + (e.response?.data?.message || e.message));
      return summary;
    }

    for (const m of messages) {
      try {
        const fromAddr = m.from?.emailAddress?.address || '';
        const fromName = m.from?.emailAddress?.name || '';
        if (m.receivedDateTime > newestSeen) newestSeen = m.receivedDateTime;

        if (!looksLikeBid(m.subject, fromAddr, m.bodyPreview)) continue;
        summary.prefiltered++;

        const messageId = m.internetMessageId || m.id;
        if (known.messageIds.has(messageId)) { summary.skipped_dupe++; continue; }

        const body = await fetchMessageText(accessToken, m.id);
        const { out } = await extractOpportunity(anthropic, {
          fromName, fromAddr, received: m.receivedDateTime, subject: m.subject, body,
        });
        summary.extracted++;
        if (!out || !out.is_rfq) { summary.not_rfq++; continue; }

        const attachments = m.hasAttachments ? await listMessageAttachments(accessToken, m.id) : [];
        const extractedJson = JSON.stringify({
          ...out, attachments, source: fromAddr, webLink: m.webLink, message_id: messageId,
        });

        // Project-level dedup (in memory): the same project often arrives more
        // than once (a platform notice + an internal "FW:"). Match an OPEN
        // opportunity by project name. Addendum -> merge; otherwise -> skip.
        const projKey = normalizeProjectKey(out.project_name);
        const projMatch = projKey ? known.openByProject.get(projKey) : null;
        if (projMatch) {
          if (out.notification_type === 'addendum') {
            await patchOpportunity(projMatch.ID, {
              Summary: '[Addendum ' + (m.receivedDateTime || '') + '] ' + (out.summary || '') + '\n\n' + (projMatch.Summary || ''),
              Due_Date: fmtDate(out.due_date) || projMatch.Due_Date,
              Extracted_JSON: extractedJson,
            });
            summary.updated++;
          } else {
            summary.skipped_project++;
          }
          continue;
        }

        const fields = {
          Source_inbox: conn.Mailbox_Email,
          Email_Message_ID: messageId,
          Received_Date: fmtDateTime(m.receivedDateTime),
          From_Name: fromName,
          From_Email: fromAddr,
          Subject_field: m.subject || '',
          Summary: out.summary || '',
          Customer_Name: out.customer_name || '',
          Project: out.project_name || '',
          Due_Date: fmtDate(out.due_date),
          Location: out.location || '',
          Material_Scope: out.material_scope || '',
          Confidence: typeof out.confidence === 'number' ? Math.round(out.confidence * 100) / 100 : 0,
          Status: 'New',
          Extracted_JSON: extractedJson,
        };
        if (manufactureId) fields.Manufacture = manufactureId;

        const res = await insertOpportunity(fields);
        if (res.ok) {
          summary.written++;
          // Keep the in-memory dedup current so a later message in THIS scan
          // (e.g. the internal FW of the same project) is caught without a read.
          known.messageIds.add(messageId);
          if (projKey) known.openByProject.set(projKey, { ID: res.id, Status: 'New', Summary: out.summary || '', Due_Date: fmtDate(out.due_date) });
          if (res.dateDropped) summary.errors.push('dates dropped on "' + (m.subject || messageId) + '" (format mismatch)');
        } else {
          summary.errors.push('insert FAILED "' + (m.subject || messageId) + '" [code ' + res.code + ']: ' + (res.message || JSON.stringify(res.raw)));
        }
      } catch (e) {
        summary.errors.push('msg ' + (m.subject || m.id) + ': ' + (e.response?.data?.message || e.response?.data?.error?.message || e.message));
      }
    }

    // Record the scan time in-process first (always works), then persist to
    // Zoho. Last_Synced only sticks if that field exists on the Mail_Connection
    // form; if not, Zoho silently ignores it and the in-process value covers us.
    markScanned(manufactureId);
    await updateConnection(conn.ID, {
      Last_Synced: new Date().toISOString(),
      Last_Seen_Message: newestSeen,
      Connection_Status: 'Connected',
      Sync_Error: '',
    });
    return summary;
  }

  // Manual trigger. ?mailbox=<email> to limit; ?top=N to cap messages scanned.
  app.get('/api/triage/poll', async (req, res) => {
    try {
      // ?sinceIso=<ISO> scans only mail since that time ("since last scan",
      // incremental); ?days=N scans the whole N-day window; otherwise ?top=N
      // scans the N most-recent messages.
      const sinceIso = (req.query.sinceIso || '').trim();
      const days = parseInt(req.query.days, 10);
      const opts = sinceIso
        ? { sinceIso, maxMessages: 3000 }
        : (days > 0)
          ? { days: Math.min(days, 90), maxMessages: 3000 }
          : { top: Math.min(parseInt(req.query.top, 10) || 25, 50) };
      const isAsync = req.query.async === '1' || req.query.async === 'true';

      if (isAsync) {
        const key = jobKey(req);
        if (scanJobs[key] && scanJobs[key].running) return res.json({ started: false, alreadyRunning: true });
        scanJobs[key] = { running: true, startedAt: Date.now(), finishedAt: null, results: null, error: null };
        res.json({ started: true });
        // Run the scan AFTER responding; Node keeps the async work going.
        (async () => {
          try {
            const conns = await getConnectedMailboxes(req.query.mailbox);
            const results = [];
            for (const c of conns) results.push(await pollMailbox(c, opts));
            scanJobs[key].results = results;
          } catch (e) {
            scanJobs[key].error = e.response?.data || e.message;
            console.error('[triage] async poll error:', e.response?.data || e.message);
          } finally {
            scanJobs[key].running = false;
            scanJobs[key].finishedAt = Date.now();
          }
        })();
        return;
      }

      const conns = await getConnectedMailboxes(req.query.mailbox);
      if (!conns.length) return res.json({ ok: true, message: 'No connected mailboxes', results: [] });
      const results = [];
      for (const c of conns) results.push(await pollMailbox(c, opts));
      res.json({ ok: true, mailboxes: conns.length, results });
    } catch (err) {
      console.error('[triage] poll error:', err.response?.data || err.message);
      res.status(500).json({ ok: false, error: err.response?.data || err.message });
    }
  });

  // Status of a background scan started with ?async=1.
  app.get('/api/triage/scan-status', (req, res) => {
    res.json(scanJobs[jobKey(req)] || { running: false, results: null });
  });

  // ---- Triage UI (Step 5) ----
  app.get('/triage', (req, res) => res.send(renderTriagePage()));

  // The same detail page, addressed by PROJECT instead of by opportunity.
  //
  // This is what makes "View source RFQ" work from a saved project. The Zoho
  // viewer page prefers a quote_id from the create URL and otherwise falls back
  // to the project's Source_Opportunity_ID — a field that is blank on every
  // project, so reopening a project always reported no source RFQ. Resolving it
  // here from Linked_Project needs no Zoho field, no workflow and no Deluge.
  // MUST be registered above /triage/opportunity/:id or that route swallows it.
  // Called by the project page's "View Open Source RFQ" button with ?t=<mcToken(manufacture)>.
  // A project id alone must never show another shop's RFQ, so the shop token is required here
  // even while the rest of the app's token check only warns, and the RFQ must be that shop's.
  app.get('/triage/opportunity/by-project/:projectId', async (req, res) => {
    const tk = req.tenant;
    if (!tk || tk.kind !== 'm') {
      return res.status(401).send('<p style="font-family:system-ui;padding:40px">Please reopen this from the project page in Material Compass.</p>');
    }
    try {
      let row = await opportunityForProject(req.params.projectId);
      const owner = row && row.Manufacture ? String(row.Manufacture.ID || row.Manufacture) : '';
      if (row && owner !== String(tk.id)) row = null;   // no owner on record = not shown either
      res.status(row ? 200 : 404).send(renderOpportunityDetail(row, row ? keptFiles(row.ID) : []));
    } catch (err) {
      if (isQuotaError(err)) return res.status(503).send(QUOTA_PAGE);
      console.error('[triage] detail-by-project error:', err.response?.data || err.message);
      res.status(500).send('<p style="font-family:system-ui;padding:40px">Failed to load the source RFQ.</p>');
    }
  });

  // The documents a project inherited from the RFQ it came from. The take-off
  // screen calls this on load so the estimator is not asked for drawings the
  // platform is already holding. The copy into the project's own scope happens
  // here, on first read, so a later decision on the opportunity can never pull
  // documents out from under a live job.
  // WHAT TO QUOTE — the estimator's note for a job ("handrail only, no anchor rods, galvanized"),
  // written at Create Project and/or on the take-off page, and sent to the AI with the run.
  // Kept on the volume (no Zoho calls, no new field), keyed 'o:<opportunity>' and 'p:<project>'.
  const NOTES_FILE = 'quote-notes.json';
  const readNotes = () => { try { return filestore.readJson(NOTES_FILE, {}) || {}; } catch (e) { return {}; } };
  app.post('/api/triage/quote-note', (req, res) => {
    const b = req.body || {};
    const key = /^\d{6,25}$/.test(String(b.project_id || '')) ? 'p:' + b.project_id
              : /^\d{6,25}$/.test(String(b.opportunity_id || '')) ? 'o:' + b.opportunity_id : '';
    if (!key) return res.status(400).json({ ok: false, error: 'project_id or opportunity_id required' });
    const notes = readNotes();
    const note = String(b.note || '').trim().slice(0, 4000);
    // Keep everything else stored under this key (unit counts, scope pills, chosen client) —
    // only the note itself changes here.
    const cur = notes[key] || {};
    notes[key] = note ? { ...cur, note: note, at: new Date().toISOString() } : { ...cur, note: '' };
    if (!noteEntryHasData(notes[key])) delete notes[key];
    try { filestore.writeJson(NOTES_FILE, notes); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
    res.json({ ok: true, note: note });
  });
  function noteEntryHasData(n) {
    return !!(n && (n.note || Array.isArray(n.unit_counts) || n.client_id || n.scope));
  }

  // WHAT THIS QUOTE INCLUDES — the scope pills, edited on a triage card. Saved beside the note,
  // same file, same keys. All optional: an empty scope simply removes what was there.
  app.post('/api/triage/scope', (req, res) => {
    const b = req.body || {};
    const key = /^\d{6,25}$/.test(String(b.project_id || '')) ? 'p:' + b.project_id
              : /^\d{6,25}$/.test(String(b.opportunity_id || '')) ? 'o:' + b.opportunity_id : '';
    if (!key) return res.status(400).json({ ok: false, error: 'project_id or opportunity_id required' });
    const notes = readNotes();
    const scope = triageScope.sanitize(b.scope);
    const cur = notes[key] || { note: '' };
    notes[key] = { ...cur, scope: scope, scope_at: new Date().toISOString() };
    if (!noteEntryHasData(notes[key])) delete notes[key];
    try { filestore.writeJson(NOTES_FILE, notes); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
    res.json({ ok: true, scope: scope, scope_text: triageScope.toText(scope, triageScope.shopDefaults(b.manufacture)) });
  });

  // The pill lists, the "how it gets made" drill-down and the shop's defaults (welding = MIG for
  // now), so the triage page and the take-off page draw the same options from one source.
  app.get('/api/triage/scope-def', (req, res) => {
    res.json({ ok: true, ...triageScope.definitions(req.query.manufacture) });
  });

  // The shop's clients, for the Client search box on "Start a quote". Names and ids only.
  app.get('/api/triage/clients', async (req, res) => {
    const mfg = /^\d{6,25}$/.test(String(req.query.manufacture || '')) ? String(req.query.manufacture) : '';
    if (!mfg) return res.json({ ok: true, clients: [] });   // never list every shop's clients
    try {
      const rows = await getClientRows(mfg);
      const clients = rows
        .map(r => ({ id: String(r.ID), name: String(r.Client_Company_Name || '').trim() }))
        .filter(c => c.name)
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({ ok: true, clients });
    } catch (err) {
      if (isQuotaError(err)) return res.json({ ok: true, clients: [], quota: true });
      console.error('[triage] clients error:', err.response?.data || err.message);
      res.json({ ok: false, clients: [], error: 'Could not load your clients.' });
    }
  });

  app.get('/api/triage/source-files/:projectId', async (req, res) => {
    const projectId = req.params.projectId;
    try {
      let files = [];
      try { files = filestore.listFiles('project', projectId); } catch (e) { /* bad id */ }
      let opp = null;
      if (!files.length) {
        opp = await opportunityForProject(projectId);
        if (opp && opp.ID) {
          try { filestore.copyOwner('opportunity', opp.ID, 'project', projectId); } catch (e) { console.error('[triage] copy to project failed:', e.message); }
          try { files = filestore.listFiles('project', projectId); } catch (e) { /* leave empty */ }
        }
      }
      // The RFQ's "what to quote" note follows it onto the project the first time the project is
      // matched to its RFQ; after that it is the project's own (editable on the take-off page).
      const notes = readNotes();
      let quoteNote = notes['p:' + projectId] ? notes['p:' + projectId].note : '';
      if (!quoteNote && opp && opp.ID && notes['o:' + opp.ID]) {
        quoteNote = notes['o:' + opp.ID].note;
        notes['p:' + projectId] = { ...(notes['p:' + projectId] || {}), note: quoteNote, at: new Date().toISOString(), from_opportunity: String(opp.ID) };
        try { filestore.writeJson(NOTES_FILE, notes); } catch (e) { /* the note still goes back this time */ }
      }
      // Unit counts the RFQ stated ("10 frame supports"), read at triage. The take-off shows them
      // beside its unit-count check. Looked up once per project and kept with the note, so later
      // opens cost no Zoho call; a project with no RFQ stores an empty list.
      const pk = 'p:' + projectId;
      let unitCounts = notes[pk] && Array.isArray(notes[pk].unit_counts) ? notes[pk].unit_counts : null;
      // The RFQ's scope pills follow it onto the project the same way, once. The card's own
      // edits ('o:' entry) win over what the AI read from the RFQ.
      const scopeChecked = !!(notes[pk] && notes[pk].scope_checked);
      if (!unitCounts || !scopeChecked) {
        if (!opp) { try { opp = await opportunityForProject(projectId); } catch (e) { if (isQuotaError(e)) throw e; } }
        const patch = { scope_checked: true };
        if (!unitCounts) {
          unitCounts = [];
          try {
            const x = opp && opp.Extracted_JSON ? JSON.parse(opp.Extracted_JSON) : null;
            unitCounts = (x && Array.isArray(x.unit_counts) ? x.unit_counts : [])
              .filter(u => u && u.item && Number(u.count) >= 1)
              .map(u => ({ item: String(u.item).slice(0, 120), count: Math.round(Number(u.count)), evidence: String(u.evidence || '').slice(0, 200) }));
          } catch (e) { /* older RFQs predate unit_counts */ }
          patch.unit_counts = unitCounts;
        }
        if (!(notes[pk] && notes[pk].scope) && opp && opp.ID) {
          const fromCard = notes['o:' + opp.ID] && notes['o:' + opp.ID].scope;
          const sc = fromCard ? triageScope.sanitize(fromCard) : triageScope.fromExtractedJson(opp.Extracted_JSON);
          if (sc) patch.scope = sc;
        }
        notes[pk] = { ...(notes[pk] || { note: '' }), ...patch };
        try { filestore.writeJson(NOTES_FILE, notes); } catch (e) { /* still returned this time */ }
      }
      const projScope = (notes[pk] && notes[pk].scope) || null;
      res.json({
        ok: true, project_id: projectId, files,
        durable: filestore.isDurable(),
        opportunity: opp ? { id: opp.ID, project: opp.Project || '', summary: opp.Summary || '' } : null,
        quote_note: quoteNote,
        unit_counts: unitCounts,
        // What the quote includes, as chosen at triage. The take-off adds scope_text to its
        // "What to quote" brief, so the AI reads it with the estimator's note.
        scope: projScope,
        scope_text: triageScope.toText(projScope, triageScope.shopDefaults(req.query.manufacture)),
      });
    } catch (err) {
      if (isQuotaError(err)) return res.json({ ok: true, project_id: projectId, files: [], quota: true });
      console.error('[triage] source-files error:', err.response?.data || err.message);
      res.status(500).json({ ok: false, error: err.response?.data?.message || err.message, files: [] });
    }
  });

  // Standalone RFQ detail page (linked from the project's "View source RFQ").
  // Reads the single Quote_Opportunity record (all fields, incl Extracted_JSON).
  app.get('/triage/opportunity/:id', async (req, res) => {
    try {
      const token = await getAccessToken();
      const base = creatorApiBase();
      let row = null;
      try {
        const r = await axios.get(base + '/report/' + OPP_REPORT + '/' + req.params.id, { headers: zohoHeaders(token) });
        throwIfQuota(r);
        row = (r.data && r.data.data) || null;
      } catch (e) { if (isQuotaError(e) || !isNoRecords(e)) throw e; }
      res.status(row ? 200 : 404).send(renderOpportunityDetail(row, row ? keptFiles(row.ID) : []));
    } catch (err) {
      if (isQuotaError(err)) return res.status(503).send(QUOTA_PAGE);
      console.error('[triage] opportunity detail error:', err.response?.data || err.message);
      res.status(500).send('<p style="font-family:system-ui;padding:40px">Failed to load RFQ detail.</p>');
    }
  });

  function mapOpportunity(row) {
    let webLink = row.Web_Link || '';
    let source = '';
    let aiScope = null;
    try {
      const j = JSON.parse(row.Extracted_JSON || '{}');
      if (!webLink) webLink = j.webLink || '';
      source = j.source || row.From_Email || '';
      aiScope = triageScope.fromExtractedJson(j);
    } catch (e) { source = row.From_Email || ''; }
    return {
      id: row.ID, project: row.Project || '', customer: row.Customer_Name || '',
      location: row.Location || '', due_date: row.Due_Date || '',
      confidence: parseFloat(row.Confidence) || 0, from_name: row.From_Name || '',
      source, summary: row.Summary || '', material_scope: row.Material_Scope || '',
      received: row.Received_Date || '', web_link: webLink, status: row.Status || '',
      // What this row is carrying. A card that says "9 documents held" is the
      // only place the estimator learns the drawings did not evaporate.
      files: keptFiles(row.ID).length,
      ai_scope: aiScope,
    };
  }

  function keptFiles(oppId) {
    try { return filestore.listFiles('opportunity', oppId); } catch (e) { return []; }
  }

  // Which opportunity, if any, a project came from. Deliberately keyed on
  // Linked_Project, which the conversion already sets, rather than on the
  // project's own Source_Opportunity_ID field — that field is empty on every
  // project in the system, so anything depending on it silently finds nothing.
  async function opportunityForProject(projectId) {
    if (!/^[0-9]{6,25}$/.test(String(projectId || ''))) return null;
    const token = await getAccessToken();
    const base = creatorApiBase();
    try {
      const r = await axios.get(
        base + '/report/' + OPP_REPORT + '?criteria=' + encodeURIComponent('(Linked_Project==' + projectId + ')') + '&limit=1',
        { headers: zohoHeaders(token) });
      throwIfQuota(r);
      const row = (r.data && r.data.data && r.data.data[0]) || null;
      if (!row) return null;
      // The list read returns report columns only; the detail page wants the lot.
      try {
        const full = await axios.get(base + '/report/' + OPP_REPORT + '/' + row.ID, { headers: zohoHeaders(token) });
        return (full.data && full.data.data) || row;
      } catch (e) { return row; }
    } catch (e) {
      if (isNoRecords(e)) return null;
      throw e;
    }
  }

  // Live opportunities for the triage page, scoped by status (+ manufacturer).
  app.get('/api/triage/opportunities', async (req, res) => {
    try {
      const token = await getAccessToken();
      const base = creatorApiBase();
      const status = (req.query.status || 'New').replace(/"/g, '');
      let crit = '(Status=="' + status + '")';
      if (req.query.manufacture) crit = '((Status=="' + status + '") && Manufacture==' + req.query.manufacture + ')';
      const url = base + '/report/' + OPP_REPORT + '?criteria=' + encodeURIComponent(crit) + '&limit=200';
      let rows = [];
      try { const r = await axios.get(url, { headers: zohoHeaders(token) }); throwIfQuota(r); rows = (r.data && r.data.data) || []; }
      catch (e) {
        if (isQuotaError(e)) return res.json({ status, count: 0, quota: true, opportunities: [], error: 'Daily data limit reached — resets overnight.' });
        if (!isNoRecords(e)) throw e;
      }
      rows.sort((a, b) => (Date.parse(b.Received_Date) || 0) - (Date.parse(a.Received_Date) || 0));
      let label = '';
      const m0 = rows[0] && rows[0].Manufacture;
      if (m0 && typeof m0 === 'object') label = m0.zc_display_value || m0.display_value || '';
      // Last scan time. Prefer a durable Last_Synced from Zoho, read via the
      // SINGLE-RECORD endpoint (returns every form field, dodging the report-
      // column trap that hid it before). If the form has no Last_Synced field
      // yet, fall back to the in-process timestamp set when a scan completes.
      let last_synced = '';
      try {
        const mcPath = req.query.manufacture
          ? '/report/' + MC_REPORT + '?criteria=' + encodeURIComponent('(Manufacture==' + req.query.manufacture + ')') + '&limit=10'
          : '/report/' + MC_REPORT + '?limit=20';
        const cr = await axios.get(base + mcPath, { headers: zohoHeaders(token) });
        const conns = (cr.data && cr.data.data) || [];
        const conn = conns.find(c => (c.Connection_Status || '') === 'Connected') || conns[0];
        if (conn && conn.ID) {
          const sr = await axios.get(base + '/report/' + MC_REPORT + '/' + conn.ID, { headers: zohoHeaders(token) });
          const full = (sr.data && sr.data.data) || {};
          last_synced = full.Last_Synced || '';
        }
      } catch (e) { /* non-fatal */ }
      if (!last_synced) last_synced = lastScanAt[req.query.manufacture || 'all'] || lastScanAt.__any || '';
      // Match each opportunity's GC name to a client record so the Create
      // Project button can pre-fill the Client lookup. Cached; non-fatal.
      let clientMap = {};
      try { clientMap = await getClientMap(req.query.manufacture); } catch (e) { /* skip matching */ }
      const notes = readNotes();   // "what to quote", shown and edited on the card
      const opportunities = rows.map(mapOpportunity).map(o => {
        const n = notes['o:' + o.id] || {};
        // A client chosen on "Start a quote" beats a match guessed from the name.
        o.client_id = n.client_id || matchClientId(clientMap, o.customer);
        o.quote_note = n.note || '';
        // The card's own pill edits, else what the AI read from the RFQ, else all undecided.
        // (A scope the user saved counts even if they cleared every pill — it must not snap back.)
        o.scope = n.scope ? triageScope.sanitize(n.scope) : (o.ai_scope || triageScope.emptyScope());
        delete o.ai_scope;
        return o;
      });
      res.json({ status, count: rows.length, manufacture_label: label, last_synced, opportunities });
    } catch (err) {
      console.error('[triage] opportunities error:', err.response?.data || err.message);
      res.status(500).json({ error: err.response?.data || err.message, opportunities: [] });
    }
  });

  // Decisions from the triage page. Nothing is ever deleted from Zoho: the poller recognises an
  // email only by finding its row (Email_Message_ID, across every status), so a deleted row would
  // come straight back on the next scan. "Remove" therefore files the row as Archived — off every
  // tab, never resurrected — and "reopen" puts a declined one back on New.
  //   quote → Quoting · skip → Decline · remove → Archived · reopen → New
  const DECISION_STATUS = { quote: 'Quoting', skip: 'Decline', remove: 'Archived', reopen: 'New' };

  app.post('/api/triage/decision', async (req, res) => {
    try {
      const { id, decision } = req.body || {};
      const status = DECISION_STATUS[decision];
      if (!id || !status) {
        return res.status(400).json({ ok: false, error: 'id and decision (quote|skip|remove|reopen) required' });
      }
      try { await patchOpportunity(id, { Status: status, Decision_Date: fmtDate(new Date().toISOString()) }); }
      catch (e) { await patchOpportunity(id, { Status: status }); } // retry without date on format reject
      res.json({ ok: true, id, status });
    } catch (err) {
      console.error('[triage] decision error:', err.response?.data || err.message);
      res.status(500).json({ ok: false, error: err.response?.data?.message || err.message });
    }
  });

  // Has this RFQ already become a project? Asked by Create Project just before it opens the form,
  // so a second click, a second tab or a second person gets the existing project instead of a
  // duplicate (Mark, 2026-11-28). Zoho also refuses the duplicate at submit (validation on the
  // project form); this is the friendly half. Linked_Project is set by the conversion on submit.
  app.get('/api/triage/opportunity-link/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^\d{6,25}$/.test(id)) return res.status(400).json({ ok: false, error: 'bad id' });
    try {
      const r = await axios.get(creatorApiBase() + '/report/' + OPP_REPORT + '/' + id, { headers: zohoHeaders(await getAccessToken()) });
      throwIfQuota(r);
      const row = (r.data && r.data.data) || {};
      const lp = row.Linked_Project;
      const pid = lp && typeof lp === 'object' ? String(lp.ID || '') : String(lp || '');
      res.json({ ok: true, status: row.Status || '', project: /^\d{6,25}$/.test(pid) ? { id: pid, label: (lp && lp.zc_display_value) || '' } : null });
    } catch (err) {
      // Unknown is not "no project": the page then opens the form as before and Zoho's own check
      // at submit still stops a duplicate.
      res.json({ ok: false, error: 'could not check' });
    }
  });

  // Manual intake — start a quote from material that never came through a mailbox.
  //
  // Every other way into this system begins with an email the poller found or a
  // project that already exists. This is the front door for walking up with a
  // pile of whatever you have: typed notes, a photo of a pencil breakdown, a
  // supplier quote, a drawing, text pasted out of a thread.
  //
  // It deliberately produces an ORDINARY Quote_Opportunity, so the row behaves
  // like every other card — same Quote/Skip, same project creation, same
  // take-off afterwards. One queue, one process, no second path to maintain.
  // What kind of PDF is this? Called as each file is added, so the intake screen can show the
  // guess and what it will cost BEFORE the estimator presses the button, instead of a length
  // error arriving afterwards. The guess is shown, never applied silently — the person looking
  // at the file knows better than the heuristic, and can flip it.
  app.post('/api/triage/inspect-file', async (req, res) => {
    try {
      const { name, data } = req.body || {};
      if (!data) return res.status(400).json({ ok: false, error: 'data required' });
      const r = await pdfkind.inspect(name, data);
      res.json({
        ok: true,
        name: name || 'file',
        kind: r.kind,
        pages: r.pages,
        per_page: r.perPage,
        why: r.why,
        // The facts behind the guess, so the screen can WARN when a choice contradicts them
        // rather than silently accepting it. A 24-inch sheet read as text loses its geometry;
        // a 149-page document read as a drawing gets trimmed to the budget.
        chars: r.chars || 0,
        has_text: (r.chars || 0) >= 200,
        sheet_inches: r.sheetInches || 0,
        large_format: !!r.largeFormat,
        est_tokens_as_text: Math.round((r.chars || 0) / 4),
        est_tokens_as_images: (r.pages || 0) * 2000,
      });
    } catch (err) {
      // Never block an upload on a failed guess — default to drawing, which is the budgeted path.
      res.json({ ok: true, name: (req.body && req.body.name) || 'file', kind: 'drawing', pages: 0,
        why: 'could not read it — treating as a drawing' });
    }
  });

  app.post('/api/triage/manual', async (req, res) => {
    try {
      const { manufacture, text, attachments } = req.body || {};
      // Optional answers typed on "Start a quote" before reading. Each one, when given, beats what
      // the AI reads; anything left blank is filled from the material, or stays blank.
      const b = req.body || {};
      const userJob = String(b.job || '').trim().slice(0, 200);
      const userClientName = String(b.client_name || '').trim().slice(0, 200);
      const userClientId = /^\d{6,25}$/.test(String(b.client_id || '')) ? String(b.client_id) : '';
      const userBid = /^\d{4}-\d{2}-\d{2}$/.test(String(b.bid_date || '')) ? String(b.bid_date) : '';
      const note = String(text || '').trim();
      const files = Array.isArray(attachments) ? attachments : [];
      if (!note && !files.length) {
        return res.status(400).json({ ok: false, error: 'Add some notes or at least one file.' });
      }
      const anthropic = new Anthropic(); // ANTHROPIC_API_KEY from env
      const { out } = await extractManual(anthropic, note, files);
      if (!out) return res.status(502).json({ ok: false, error: 'The AI returned no extraction. Try again.' });

      // Email_Message_ID carries a No-Duplicate-Values rule and is what dedup
      // keys on. A manual row has no message id, so it gets a synthetic one that
      // cannot collide with a real Internet message id and cannot collide with
      // another manual entry either.
      const messageId = 'manual:' + Date.now() + ':' + Math.random().toString(36).slice(2, 10);
      const nowIso = new Date().toISOString();
      const fields = {
        Source_inbox: 'Manual entry',
        Email_Message_ID: messageId,
        Received_Date: fmtDateTime(nowIso),
        Subject_field: userJob || out.project_name || 'Manual entry',
        Summary: out.summary || '',
        Customer_Name: userClientName || out.customer_name || '',
        Project: userJob || out.project_name || '',
        Due_Date: fmtDate(userBid || out.due_date),
        Location: out.location || '',
        Material_Scope: out.material_scope || '',
        Confidence: typeof out.confidence === 'number' ? Math.round(out.confidence * 100) / 100 : 0,
        Status: 'New',
        // No webLink, so the card shows no Open email button. The marker records
        // what was supplied; the files themselves are kept in the file store
        // against this row's id, which is what the take-off later picks up.
        Extracted_JSON: JSON.stringify({
          source: 'manual',
          entered_at: nowIso,
          notes_chars: note.length,
          attachments: files.map(f => ({ name: f && f.name, kind: f && f.kind })),
          extraction: out,
        }),
      };
      if (manufacture) fields.Manufacture = manufacture;

      const result = await insertOpportunity(fields);
      if (!result.ok) {
        console.error('[triage] manual insert failed:', JSON.stringify(result.raw));
        return res.status(500).json({ ok: false, error: 'The record was refused [code ' + result.code + ']: ' + (result.message || 'unknown') });
      }
      // KEEP THE FILES. They are already in memory here, decoded once for the
      // extraction — writing them to the store costs nothing extra and is the
      // whole difference between this row carrying its drawings forward and the
      // estimator being asked for them a second time on a screen they have not
      // found yet. A store failure must not lose the row, so it is caught.
      let kept = 0, keptRejected = [];
      try {
        const out2 = filestore.saveFiles('opportunity', result.id, files);
        kept = out2.saved.length; keptRejected = out2.rejected;
      } catch (e) { console.error('[triage] could not keep intake files:', e.message); }

      // The pills: the user's answers, with the AI filling only what they left undecided. Kept
      // beside the "What to quote" note with the chosen client, so the card, Create Project and
      // the take-off all see the same thing. A store failure must not lose the row.
      const scope = triageScope.merge(b.scope, triageScope.fromAi(out.scope));
      try {
        const notes = readNotes();
        notes['o:' + result.id] = { ...(notes['o:' + result.id] || { note: '' }), scope, scope_at: nowIso, ...(userClientId ? { client_id: userClientId } : {}) };
        filestore.writeJson(NOTES_FILE, notes);
      } catch (e) { console.error('[triage] could not keep intake scope:', e.message); }
      const aiFilled = triageScope.SCOPE_ITEMS.filter(i => scope.items[i.key].src === 'ai').length + (scope.finish.src === 'ai' ? 1 : 0);

      res.json({
        ok: true, id: result.id, dates_dropped: !!result.dateDropped, extracted: out,
        scope, scope_ai_filled: aiFilled,
        files_kept: kept, files_rejected: keptRejected, files_durable: filestore.isDurable(),
      });
    } catch (err) {
      console.error('[triage] manual intake error:', err.response?.data || err.message);
      res.status(500).json({ ok: false, error: err.response?.data?.message || err.message });
    }
  });

  // Bulk Skip, used by "Clear past due" on the triage page.
  //
  // DECLINE, NOT DELETE. Mark asked for a way to clear opportunities whose bid
  // date has passed. Deleting them would throw away the only record that the
  // email was ever seen, and the scanner dedups on message id — a deleted
  // opportunity would be re-created on the next scan and the list would refill
  // with the same expired rows. Setting Status = Decline moves them to the
  // Declined tab, keeps the dedup key, and is reversible by hand.
  //
  // The date test lives on the CLIENT, which already parses Due_Date for the
  // "soon" badge, so the server takes explicit ids and never guesses which rows
  // the user meant. One patch per row, errors collected rather than thrown, so
  // a single bad record cannot abandon the rest half-done.
  app.post('/api/triage/decision/bulk', async (req, res) => {
    try {
      const { ids, decision } = req.body || {};
      const status = DECISION_STATUS[decision];
      if (!Array.isArray(ids) || !ids.length || !status) {
        return res.status(400).json({ ok: false, error: 'ids[] and decision (quote|skip|remove|reopen) required' });
      }
      if (ids.length > 500) {
        return res.status(400).json({ ok: false, error: 'refusing to patch more than 500 rows in one call' });
      }
      const today = fmtDate(new Date().toISOString());
      const done = [], failed = [];
      for (const id of ids) {
        try {
          try { await patchOpportunity(id, { Status: status, Decision_Date: today }); }
          catch (e) { await patchOpportunity(id, { Status: status }); } // retry without date on format reject
          done.push(id);
        } catch (e) {
          // Quota is fatal for the whole run: every remaining patch would fail
          // the same way, and reporting them one by one would bury the cause.
          if (isQuotaError(e)) {
            return res.json({ ok: false, quota: true, done, failed,
              error: 'Daily data limit reached — ' + done.length + ' of ' + ids.length + ' cleared before it ran out.' });
          }
          failed.push({ id, error: e.response?.data?.message || e.message });
        }
      }
      res.json({ ok: failed.length === 0, status, requested: ids.length, done, failed });
    } catch (err) {
      console.error('[triage] bulk decision error:', err.response?.data || err.message);
      res.status(500).json({ ok: false, error: err.response?.data?.message || err.message });
    }
  });

  // Diagnostic: what does Graph actually see in this mailbox?
  app.get('/api/triage/debug', async (req, res) => {
    try {
      const conns = await getConnectedMailboxes(req.query.mailbox);
      if (!conns.length) return res.json({ ok: false, message: 'No connected mailboxes' });
      const conn = conns[0];
      const tok = await getGraphAccessToken(conn.Refresh_Token);
      const at = tok.access_token;
      const h = { Authorization: 'Bearer ' + at };

      const inbox = await axios.get('https://graph.microsoft.com/v1.0/me/mailFolders/inbox?$select=displayName,totalItemCount,unreadItemCount', { headers: h }).then(r => r.data).catch(e => ({ error: e.response?.data || e.message }));
      const folders = await axios.get('https://graph.microsoft.com/v1.0/me/mailFolders?$top=30&$select=displayName,totalItemCount', { headers: h }).then(r => (r.data.value || []).map(f => ({ name: f.displayName, count: f.totalItemCount }))).catch(e => ({ error: e.response?.data || e.message }));
      const allMsgs = await axios.get('https://graph.microsoft.com/v1.0/me/messages?$top=10&$select=subject,receivedDateTime,from', { headers: h }).then(r => (r.data.value || []).map(m => ({ subject: m.subject, received: m.receivedDateTime, from: m.from?.emailAddress?.address }))).catch(e => ({ error: e.response?.data || e.message }));
      const inboxMsgs = await axios.get('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=10&$select=subject,receivedDateTime,from', { headers: h }).then(r => (r.data.value || []).map(m => ({ subject: m.subject, received: m.receivedDateTime, from: m.from?.emailAddress?.address }))).catch(e => ({ error: e.response?.data || e.message }));

      res.json({ ok: true, oauth_config: effectiveConfig(), mailbox: conn.Mailbox_Email, inbox_folder: inbox, folders, me_messages_sample: allMsgs, inbox_messages_sample: inboxMsgs });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.response?.data || err.message });
    }
  });

  // ---- Daily auto-scan (in-process, no dependency) ----
  // Runs every connected mailbox once per day after 06:00 America/New_York.
  // Cheap now that dedup is in-memory (~4 Zoho calls per re-scan). The manual
  // Scan button stays available; this just keeps the list fresh on its own.
  async function runScheduledScan() {
    const meter = require('./zohoMeter');
    // A background job must not spend the shared allowance people need for the pages. Past 60%
    // of the day it waits for tomorrow; the Scan button still works on demand.
    if (meter.lowOnCalls(0.6)) {
      const t = meter.today();
      console.warn('[triage] scheduled scan skipped: ' + t.total + ' of ' + t.limit + ' Zoho calls used today');
      return;
    }
    return meter.runAs('triage daily scan', scanAll);
  }
  async function scanAll() {
    try {
      const conns = await getConnectedMailboxes();
      for (const c of conns) {
        try { await pollMailbox(c, { days: 14 }); }
        catch (e) { console.error('[triage] scheduled scan mailbox error:', e.response?.data || e.message); }
      }
      console.log('[triage] scheduled scan complete for ' + conns.length + ' mailbox(es)');
    } catch (e) {
      console.error('[triage] scheduled scan error:', e.response?.data || e.message);
    }
  }
  // The day of the last scan is kept on the volume. In memory only, every deploy restarted the
  // server and scanned again — four deploys on 2026-10-11 meant four "daily" scans, 109 Zoho calls.
  const SCAN_DAY_FILE = 'triage-last-daily-scan.json';
  let lastDailyScanDay = (function () { try { return (filestore.readJson(SCAN_DAY_FILE, {}) || {}).day || null; } catch (e) { return null; } })();
  function dailyCheck() {
    try {
      const now = new Date();
      const etHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(now));
      const etDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      if (etHour >= 6 && lastDailyScanDay !== etDay) {
        lastDailyScanDay = etDay;
        try { filestore.writeJson(SCAN_DAY_FILE, { day: etDay, at: now.toISOString() }); } catch (e) { /* worst case: one extra scan */ }
        console.log('[triage] daily scheduled scan trigger for ' + etDay);
        runScheduledScan();
      }
    } catch (e) { console.error('[triage] dailyCheck error:', e.message); }
  }
  setInterval(dailyCheck, 30 * 60 * 1000); // check twice an hour
  dailyCheck(); // and once on boot

  console.log('[triage] poll route registered: GET /api/triage/poll (+ /debug, daily auto-scan armed)');
}

// allocatePdfPages is exported so the page-budget share-out can be tested directly. It is the
// piece with arithmetic in it, and getting it wrong 400s the whole intake.
module.exports = { registerTriageRoutes, allocatePdfPages };
