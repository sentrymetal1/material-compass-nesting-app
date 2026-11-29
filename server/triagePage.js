// ============================================================================
// Quote Triage page — served at GET /triage (Step 5 UI)
// Renders the approved card layout, loads live Quote_Opportunity rows from
// /api/triage/opportunities, and wires Quote/Skip to /api/triage/decision.
// Scoped by ?manufacture=<id> in the page URL (same convention as the nesting
// app's project_id). Ships a BUILD_TAG so we can verify what's loaded.
// ============================================================================
const BUILD_TAG = 'triage-ui-2026-11-28-2';
const { SCOPE_ITEMS, FINISH_TYPES, FINISH_BY } = require('./triageScope');

// The narrated walkthrough of this page. Linked rather than embedded: this page
// is itself inside an iframe on the Zoho dashboard and a nested iframe with sound
// in it is a bad place to put a video.
//
// Served from this app (server/howto/) rather than from the Claude artifact it
// was authored as. The artifact link served viewers a PINNED older cut that
// republishing did not move, and at least one browser blocked the domain
// outright. Same-origin, no account, no pin, updates on push.
const HOWTO_VIDEO = '/howto/triage-an-rfq.html';

function renderTriagePage() {
  return `<!doctype html>
<html lang="en"><head><link rel="icon" type="image/png" href="/favicon.png">
<script src="/takeoff/mc-token.js"></script>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Quote Triage — Material Compass</title>
<style>
  :root{--mc-blue:#5F94CE;--mc-blue-dark:#3f74ad;--ink:#23303b;--muted:#6b7785;--line:#e6e9ee;--bg:#f4f6f9;--good:#1a7f37;--warn:#b7791f;--soon:#c0392b}
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,"Segoe UI",Arial,sans-serif;background:var(--bg);color:var(--ink)}
  .wrap{max-width:980px;margin:0 auto;padding:22px 18px 60px}
  .head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px}
  .title{display:flex;align-items:baseline;gap:12px}
  .title h1{font-size:22px;margin:0;font-weight:700}
  .count{background:var(--mc-blue);color:#fff;font-size:13px;font-weight:600;padding:3px 10px;border-radius:20px}
  .mfg{font-size:13px;color:var(--muted)}
  .sub{color:var(--muted);font-size:13px;margin:2px 0 18px}
  .toolbar{display:flex;gap:10px;align-items:center;margin-bottom:16px;flex-wrap:wrap}
  .seg{display:flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#fff}
  .seg button{border:0;background:#fff;padding:7px 14px;font-size:13px;cursor:pointer;color:var(--ink)}
  .seg button.active{background:var(--mc-blue);color:#fff}
  .spacer{flex:1}
  .search{border:1px solid var(--line);border-radius:8px;padding:7px 12px;font-size:13px;background:#fff;min-width:200px}
  .card{position:relative;background:#fff;border:1px solid var(--line);border-radius:12px;padding:16px 18px 14px 22px;margin-bottom:14px;box-shadow:0 1px 3px rgba(20,30,40,.05);transition:.25s}
  .card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:5px;border-radius:12px 0 0 12px;background:var(--accent,#cbd3dd)}
  .card.gone{opacity:0;transform:translateX(40px);height:0;padding:0;margin:0;border:0;overflow:hidden}
  .card.quoted{outline:2px solid var(--good);outline-offset:-2px}
  /* Where the row landed after Quote. It pulses once, then goes quiet — long
     enough to catch the eye, short enough not to become decoration. */
  .card.landed{outline:2px solid var(--good);outline-offset:-2px;animation:landed 2.6s ease-out}
  @keyframes landed{0%{box-shadow:0 0 0 0 rgba(26,127,55,.45)}45%{box-shadow:0 0 0 9px rgba(26,127,55,0)}100%{box-shadow:0 1px 3px rgba(20,30,40,.05)}}
  @media (prefers-reduced-motion: reduce){.card.landed{animation:none}}
  .row1{display:flex;align-items:flex-start;justify-content:space-between;gap:14px}
  .proj{font-size:17px;font-weight:700;margin:0 0 4px;line-height:1.25}
  .meta{font-size:12.5px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px 14px}
  .meta b{color:var(--ink);font-weight:600}
  .conf{flex:none;text-align:center;min-width:54px}
  .conf .dot{font-size:15px;font-weight:700;padding:4px 9px;border-radius:8px;color:#fff;display:inline-block}
  .conf small{display:block;font-size:10px;color:var(--muted);margin-top:3px;letter-spacing:.04em}
  .summary{font-size:13.5px;color:#3d4955;margin:10px 0 12px;line-height:1.5}
  .chips{display:flex;gap:6px;flex-wrap:wrap;margin:-4px 0 12px}
  .chip{font-size:11.5px;background:#eef3fa;color:#345;border:1px solid #dce6f3;padding:3px 9px;border-radius:14px}
  .chip.blank{background:#f5f5f5;color:#999;border-color:#eaeaea;font-style:italic}
  .duewrap{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .due{font-size:12.5px;font-weight:600;padding:4px 10px;border-radius:8px;background:#eef3fa;color:#345}
  .due.soon{background:#fdecea;color:var(--soon)}
  .due.past{background:#4a4a4a;color:#fff}
  .due.past .lbl{color:#d8d8d8}
  .btn.newquote{background:var(--mc-blue);border-color:var(--mc-blue);color:#fff}
  .btn.newquote:hover{background:var(--mc-blue-dark)}
  .intake{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:16px;display:none}
  .intake.open{display:block}
  .intake h3{margin:0 0 4px;font-size:15px}
  .intake .hint{color:var(--muted);font-size:12.5px;margin:0 0 12px;line-height:1.5}
  .intake textarea{width:100%;min-height:150px;border:1px solid var(--line);border-radius:8px;padding:10px 12px;font:inherit;font-size:13px;resize:vertical}
  .intake .drop{margin-top:10px;border:1.5px dashed #ccd5e0;border-radius:8px;padding:14px;text-align:center;color:var(--muted);font-size:13px;cursor:pointer}
  .intake .drop:hover,.intake .drop.over{border-color:var(--mc-blue);background:#f7fafd;color:var(--mc-blue)}
  .intake .files{list-style:none;margin:8px 0 0;padding:0;font-size:12.5px;color:#3d4955}
  /* How a PDF is read: seen as a drawing, or read as a document. Shown per row because it
     decides whether a long file goes in whole or gets trimmed. */
  .intake .explain{margin:10px 0 2px;padding:9px 11px;background:#f4f8fc;border:1px solid #dbe6f0;
    border-radius:8px;font-size:12px;line-height:1.55;color:#3d4955}
  .intake .files li{display:block;padding:5px 0}
  .intake .frow{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .intake .pills{display:inline-flex;margin-left:8px;border:1px solid var(--line);border-radius:999px;
    overflow:hidden;background:#fff;vertical-align:middle}
  .intake .pill{font:inherit;font-size:11px;font-weight:600;padding:3px 11px;border:0;background:#fff;
    color:#6b7683;cursor:pointer;line-height:1.6}
  .intake .pill+.pill{border-left:1px solid var(--line)}
  .intake .pill:hover{background:#f2f6fa;color:#3d4955}
  .intake .pill.on{background:var(--mc-blue);color:#fff}
  .intake .pill.on:hover{background:var(--mc-blue);color:#fff}
  .intake .fwarn{margin:3px 0 0 2px;font-size:11.5px;line-height:1.5;color:#9a6400}
  .intake .files .rm{border:0;background:transparent;color:#9aa5b1;cursor:pointer;font-size:13px}
  .intake .files .rm:hover{color:var(--bad)}
  .intake .whytag{display:inline-block;width:14px;height:14px;line-height:14px;text-align:center;margin-left:6px;
    border-radius:50%;background:#e8edf3;color:#6b7683;font-size:10px;font-weight:700;cursor:help}
  .intake .files li{display:flex;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid #f2f4f7}
  .intake .files button{border:0;background:transparent;color:var(--soon);cursor:pointer;font-size:14px;line-height:1}
  .intake .bar{display:flex;align-items:center;gap:10px;margin-top:14px}
  .intake .note{font-size:12px;color:var(--muted)}
  .btn.clearpast{border-color:#e6c9c3;color:#a3402f;background:#fff}
  .btn.clearpast:hover:not(:disabled){background:#fdecea;border-color:#e0a99e}
  .btn.clearpast:disabled{opacity:.4;cursor:default}
  .due .lbl{font-weight:500;color:var(--muted);margin-right:4px}
  .actions{display:flex;gap:8px;margin-top:13px;align-items:center}
  .btn{border:1px solid var(--line);background:#fff;border-radius:8px;padding:8px 16px;font-size:13.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;transition:.15s}
  .btn:hover{background:#f0f3f7}
  .btn.quote{background:var(--mc-blue);border-color:var(--mc-blue);color:#fff}
  .btn.quote:hover{background:var(--mc-blue-dark)}
  .btn.project{background:var(--good);border-color:var(--good);color:#fff}
  .btn.project:hover{background:#166a2e}
  .btn.skip:hover{background:#fdecea;border-color:#f1c4bd;color:var(--soon)}
  .btn.reopen:hover{background:#eef3fa;border-color:#c9d8ec;color:var(--mc-blue)}
  .btn.remove{border:0;background:transparent;color:#9aa4b0;font-weight:500;font-size:12.5px;padding:8px 6px}
  .btn.remove:hover{background:#fdecea;color:var(--soon)}
  .btn.link{margin-left:auto;border:0;background:transparent;color:var(--mc-blue);text-decoration:none}
  .btn[disabled]{opacity:.6;cursor:default}
  .state{text-align:center;color:var(--muted);padding:40px;font-size:14px}
  .foot{margin-top:24px;text-align:center;color:#aeb6c0;font-size:11px}
  .scanbtn{border-color:var(--mc-blue);color:var(--mc-blue)}
  .scanbtn:hover{background:#eef3fa}
  .headright{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:flex-end}
  .connectbtn{text-decoration:none;border-color:var(--mc-blue);color:var(--mc-blue)}
  .connectbtn:hover{background:#eef3fa}
  select.days{border:1px solid var(--line);border-radius:8px;padding:7px 8px;font-size:13px;background:#fff;color:var(--ink)}
  .overlay{position:fixed;inset:0;background:rgba(244,246,249,.82);display:none;align-items:center;justify-content:center;z-index:50}
  .overlay.show{display:flex}
  .ov-card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:28px 34px;text-align:center;box-shadow:0 8px 30px rgba(20,30,40,.14);max-width:380px}
  .spinner{width:34px;height:34px;border:3px solid #e3e9f2;border-top-color:var(--mc-blue);border-radius:50%;margin:0 auto 16px;animation:spin 1s linear infinite}
  .ov-card.done .spinner{display:none}
  @keyframes spin{to{transform:rotate(360deg)}}
  .ov-title{font-weight:700;font-size:15.5px;margin:0 0 6px}
  .ov-msg{font-size:13px;color:var(--muted);line-height:1.55;margin:0}
  .laststamp{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);background:#fff;border:1px solid var(--line);border-radius:20px;padding:5px 12px;margin:-4px 0 14px}
  .laststamp b{color:var(--ink);font-weight:600}
  .laststamp .ago{color:var(--good);font-weight:600}
  /* ── In-page messaging ──────────────────────────────────────────────────
     A browser alert() or confirm() prints "An embedded page at <host> says"
     above whatever you wrote, and nothing can suppress it. The only way to keep
     the product's own name on screen is not to use them. */
  .toasts{position:fixed;right:18px;bottom:18px;z-index:60;display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 36px))}
  .toast{background:#fff;border:1px solid var(--line);border-left:4px solid var(--mc-blue);border-radius:10px;
    padding:12px 40px 12px 14px;box-shadow:0 6px 20px rgba(20,30,40,.16);font-size:13.5px;line-height:1.5;position:relative;white-space:pre-line}
  .toast.bad{border-left-color:var(--soon)}
  .toast.good{border-left-color:var(--good)}
  .toast .x{position:absolute;top:6px;right:8px;border:0;background:transparent;font-size:16px;line-height:1;color:var(--muted);cursor:pointer}
  .ask{position:fixed;inset:0;background:rgba(244,246,249,.82);display:none;align-items:center;justify-content:center;z-index:70;padding:24px}
  .ask.show{display:flex}
  .ask-card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:24px 26px;max-width:440px;box-shadow:0 8px 30px rgba(20,30,40,.18)}
  .ask-card p{margin:0 0 18px;font-size:14px;line-height:1.6;white-space:pre-line}
  .ask-row{display:flex;gap:8px;justify-content:flex-end}
  .howto{text-decoration:none;border-color:var(--line);color:var(--muted)}
  .howto:hover{background:#f0f3f7;color:var(--ink)}
  /* The three steps of getting a quote out of this page. It is drawn always-on
     because the failure this fixes was not a mistake anyone made — it was not
     knowing there were three steps at all. */
  .steps{display:flex;gap:0;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;margin-bottom:16px}
  .step{flex:1;padding:11px 14px;border-right:1px solid var(--line);font-size:12.5px;color:var(--muted);line-height:1.5}
  .step:last-child{border-right:0}
  .step b{display:block;color:var(--ink);font-size:13px;font-weight:700;margin-bottom:2px}
  .step .n{display:inline-flex;align-items:center;justify-content:center;width:17px;height:17px;border-radius:50%;
    background:var(--mc-blue);color:#fff;font-size:10.5px;font-weight:700;margin-right:6px;vertical-align:1px}
  .files-badge{font-size:11.5px;background:#eefaf1;color:#1a6b34;border:1px solid #bfe3c9;padding:3px 9px;border-radius:14px;font-weight:600}
  .nextup{margin-top:11px;padding:10px 12px;background:#f7fafd;border:1px solid #dce6f3;border-radius:8px;font-size:12.5px;color:#3d4955;line-height:1.55}
  .nextup b{color:var(--ink)}
  /* "What this quote includes" — three-state pills, on the intake box and on every card. All
     optional: a dashed amber pill is "not decided", which is a reminder, never a blocker. */
  .scopebox{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:-2px 0 12px}
  .scopebox .slbl{font-size:11.5px;font-weight:700;color:#5b6573;margin-right:2px}
  .scp{font:inherit;font-size:12px;font-weight:600;padding:4px 10px;border-radius:14px;cursor:pointer;border:1px solid;line-height:1.4}
  .scp.yes{background:#e9f6ec;border-color:#a9d8b5;color:#1a6b34}
  .scp.no{background:#f2f4f6;border-color:#d5dbe1;color:#5b6573}
  .scp.open{background:#fff7e6;border:1px dashed #e0b25c;color:#7a5000}
  .scp:hover{filter:brightness(.97)}
  .scp .ai{font-size:9.5px;font-weight:700;letter-spacing:.04em;background:var(--mc-blue);color:#fff;border-radius:6px;padding:0 4px;margin-left:5px;vertical-align:1px}
  .scopebox select{font:inherit;font-size:12px;border:1px solid var(--line);border-radius:14px;padding:3px 8px;background:#fff;color:var(--ink)}
  .scopebox select.open{background:#fff7e6;border:1px dashed #e0b25c;color:#7a5000}
  .scopebox input.fnote{flex:1 1 100%;min-width:240px;font:inherit;font-size:12px;border:1px solid var(--line);border-radius:10px;padding:5px 10px}
  .scopebox input.fnote.open{background:#fff7e6;border:1px dashed #e0b25c}
  .intake .optnote{display:flex;gap:10px;align-items:flex-start;background:#eef4fb;border:1px solid #d6e3f2;border-radius:8px;
    padding:10px 12px;font-size:12.5px;line-height:1.55;color:#33475b;margin:0 0 12px}
  .intake .optnote .i{flex:none;width:18px;height:18px;border-radius:50%;background:var(--mc-blue);color:#fff;font-size:11px;font-weight:700;
    display:inline-flex;align-items:center;justify-content:center;margin-top:1px}
  .intake .fields{display:grid;grid-template-columns:2fr 2fr 1.1fr;gap:10px;margin-bottom:10px}
  .intake .fields label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}
  .intake .fields input{width:100%;border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;font-size:13px;background:#fff}
  .intake .fhint{font-size:11.5px;color:var(--muted);margin-top:3px;min-height:14px}
  .intake .fhint.good{color:var(--good)}
  .intake .scopehead{font-size:12.5px;font-weight:700;margin:2px 0 6px}
  .intake .scopehead span{font-weight:400;color:var(--muted)}
  .intake .notelbl{font-size:12.5px;font-weight:700;margin:4px 0 6px}
  @media (max-width:640px){.intake .fields{grid-template-columns:1fr}}
</style></head>
<body><div class="wrap">
  <div class="head">
    <div class="title"><h1>Quote Triage</h1><span class="count" id="count">…</span></div>
    <div class="headright">
      <span class="mfg" id="mfg"></span>
      <a class="btn howto" href="${HOWTO_VIDEO}" target="_blank" rel="noopener" title="A short narrated walkthrough of this page">▶ How this works</a>
      <a id="connectBtn" class="btn connectbtn" target="_blank" rel="noopener" title="Connect an Outlook / Microsoft 365 work mailbox so its quote requests appear here">✉️ Connect Outlook / Microsoft 365</a>
    </div>
  </div>
  <div class="sub">Potential quotes pulled from your inbox. Decide <b>Quote</b> or <b>Skip</b> on each.<div style="font-size:12px;color:#8893a0;margin-top:2px">Using Gmail or another email provider? Use <b>+ Start a quote</b> for now: upload or paste the RFQ and it lands here the same way.</div></div>
  <div class="steps">
    <div class="step"><b><span class="n">1</span>Decide</b>Quote it or skip it. Skipping files it under Declined, where you can reopen it. You can still skip one you were quoting. 🗑 Remove takes it off every tab for good.</div>
    <div class="step"><b><span class="n">2</span>Create the project</b>On the Quoting tab. The name, bid date and client are filled in for you — press Submit on the form that opens.</div>
    <div class="step"><b><span class="n">3</span>Run the take-off</b>From the project page. Any drawings attached here open with it already loaded. That is the step that builds the bill of material.</div>
  </div>
  <div class="toolbar">
    <div class="seg" id="seg">
      <button data-status="New" class="active">New</button>
      <button data-status="Quoting">Quoting</button>
      <button data-status="Decline">Declined</button>
    </div>
    <button class="btn newquote" id="newQuoteBtn" title="Start a quote from material that did not come through your inbox">＋ Start a quote</button>
    <span class="spacer"></span>
    <button class="btn clearpast" id="clearPastBtn" title="Skip every opportunity whose bid date has already passed. They move to Declined, nothing is deleted." style="display:none">Clear past due</button>
    <select class="days" id="scanDays" title="How far back to scan">
      <option value="since" selected>since last scan</option>
      <option value="3">last 3 days</option>
      <option value="7">last 7 days</option>
      <option value="14">last 14 days</option>
      <option value="30">last 30 days</option>
      <option value="90">last 90 days</option>
    </select>
    <button class="btn scanbtn" id="scanBtn">🔄 Scan inbox</button>
    <input class="search" id="search" placeholder="Search project, location…">
  </div>
  <div id="lastScan" class="laststamp"></div>
  <div class="intake" id="intake">
    <h3>Start a quote from what you have</h3>
    <p class="hint">Paste anything — an email thread, a scope list, your own notes. Add files if you have them:
      drawings, photos of a handwritten take-off, a supplier quotation, a spreadsheet.
      It gets read and lands in this list as an ordinary opportunity, so Quote and the take-off work on it as usual.<br>
      <b>Drawings you add here are kept.</b> When you turn this into a project, the take-off opens with them already
      loaded — you will not be asked for them twice.</p>
    <div class="optnote"><span class="i">i</span><span><b>Everything here is optional, but it pays off.</b>
      The more you tell us before the drawings and specs are read (the client, what's included, the finish),
      the more accurate the take-off and the quote. Skip whatever you don't know yet: the AI fills in what it can
      from your notes and files, and you can change any of it on the card afterwards.</span></div>
    <div class="fields">
      <div><label for="intakeJob">Job</label><input id="intakeJob" placeholder="Leave blank and the AI names it"><div class="fhint"></div></div>
      <div><label for="intakeClient">Client</label><input id="intakeClient" list="clientList" placeholder="Search your clients" autocomplete="off"><datalist id="clientList"></datalist><div class="fhint" id="clientHint"></div></div>
      <div><label for="intakeBid">Bid due</label><input id="intakeBid" type="date"><div class="fhint"></div></div>
    </div>
    <div class="scopehead">What this quote includes <span>· click a pill to switch it: included, not included, not decided</span></div>
    <div class="scopebox" id="intakeScope"></div>
    <div class="notelbl">Notes, an email, a scope list</div>
    <textarea id="intakeText" placeholder="Paste or type here. Rough is fine — a project name, a customer, a bid date and a few lines of scope is plenty to start."></textarea>
    <div class="drop" id="intakeDrop">Drop files here, or click to choose — images, PDFs, text and CSV</div>
    <input type="file" id="intakeFiles" multiple accept="image/*,application/pdf,text/plain,text/csv,.csv,.txt" style="display:none">
    <div class="explain" id="intakeExplain" style="display:none"></div>
    <ul class="files" id="intakeList"></ul>
    <div class="bar">
      <button class="btn quote" id="intakeSubmit">Read it and add to triage</button>
      <button class="btn" id="intakeCancel">Cancel</button>
      <span class="note" id="intakeNote"></span>
    </div>
  </div>
  <div id="list"></div>
  <div class="state" id="state">Loading…</div>
  <div class="foot">Material Compass · Quote Triage · ${BUILD_TAG}</div>
  <div class="toasts" id="toasts"></div>
  <div class="ask" id="ask"><div class="ask-card">
    <p id="askText"></p>
    <div class="ask-row"><button class="btn" id="askNo">Cancel</button><button class="btn quote" id="askYes">Yes</button></div>
  </div></div>
</div>
<div class="overlay" id="overlay"><div class="ov-card" id="ovCard">
  <div class="spinner"></div>
  <p class="ov-title" id="ovTitle">Scanning your inbox…</p>
  <p class="ov-msg" id="ovMsg">Reading recent mail and checking each message for quote opportunities. This can take up to a minute — please don't close the page.</p>
</div></div>
<script>
  console.log('Quote Triage build ${BUILD_TAG}');
  var qs = new URLSearchParams(location.search);
  var MFG = qs.get('manufacture') || '';
  var status = 'New';
  var all = [];
  // Connect Inbox → the delegated-OAuth start route (same origin as this page).
  // Pass the manufacturer so the new Mail_Connection row is scoped to it.
  // Opens in a new tab: Microsoft's login refuses to render inside an iframe.
  document.getElementById('connectBtn').href = '/connect/outlook/start' + (MFG ? ('?manufacture=' + encodeURIComponent(MFG)) : '');
  var lastSyncedIso = '';   // raw ISO of the last scan, for "since last scan" mode
  var esc = function(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])})};
  // In-page replacements for alert() and confirm(). Both browser dialogs print
  // "An embedded page at <host> says" above the message, which puts the hosting
  // platform's name in front of the user on every error. These keep the page's
  // own branding and read better besides.
  function notify(msg,kind,sticky){
    var wrap=document.getElementById('toasts');
    var t=document.createElement('div');
    t.className='toast'+(kind?' '+kind:'');
    t.textContent=String(msg==null?'':msg);
    var x=document.createElement('button'); x.className='x'; x.textContent='×';
    x.setAttribute('aria-label','Dismiss');
    x.onclick=function(){ if(t.parentNode) wrap.removeChild(t); };
    t.appendChild(x); wrap.appendChild(t);
    // Errors stay until dismissed, and so does anything marked sticky — a note
    // telling someone what to do next is useless if it leaves before they have
    // finished reading the step it is describing. Everything else clears itself.
    if(kind!=='bad' && !sticky) setTimeout(function(){ if(t.parentNode) wrap.removeChild(t); },6000);
  }
  function askConfirm(msg,onYes){
    var box=document.getElementById('ask');
    document.getElementById('askText').textContent=msg;
    var yes=document.getElementById('askYes'), no=document.getElementById('askNo');
    function close(){ box.classList.remove('show'); yes.onclick=null; no.onclick=null; document.removeEventListener('keydown',esckey); }
    function esckey(e){ if(e.key==='Escape') close(); }
    yes.onclick=function(){ close(); onYes(); };
    no.onclick=close;
    document.addEventListener('keydown',esckey);
    box.classList.add('show');
    yes.focus();
  }
  function timeAgo(t){
    var s=Math.max(0,(Date.now()-t)/1000);
    if(s<60) return 'just now';
    var m=Math.floor(s/60); if(m<60) return m+(m===1?' min ago':' mins ago');
    var h=Math.floor(m/60); if(h<24) return h+(h===1?' hour ago':' hours ago');
    var d=Math.floor(h/24); if(d<30) return d+(d===1?' day ago':' days ago');
    return new Date(t).toLocaleDateString();
  }

  function confColor(c){ c=Number(c)||0; if(c>=.75)return'var(--good)'; if(c>=.4)return'var(--warn)'; return'#8a97a6'; }
  function accent(c){ return confColor(c); }
  // "past" is measured against the START of today, not the current moment, so a
  // bid closing at 5pm today is not reported as expired at 9am. A row with no
  // due date, or one Date.parse cannot read, is NEVER past — it must not be
  // swept up by Clear past due on a guess.
  function dueInfo(d){
    if(!d) return {txt:'—', soon:false, past:false};
    var t=Date.parse(d); if(isNaN(t)) return {txt:d, soon:false, past:false};
    var midnight=new Date(); midnight.setHours(0,0,0,0);
    var days=(t-Date.now())/86400000;
    return {txt:d, soon: days<=10, past: t < midnight.getTime()};
  }
  function pastDueIds(){
    return all.filter(function(o){ return dueInfo(o.due_date).past; }).map(function(o){ return o.id; });
  }
  function chips(scope){
    if(!scope||!scope.trim()) return '<span class="chip blank">Material scope — pending</span>';
    return scope.split(/[;|]/).map(function(s){s=s.trim();return s?'<span class="chip">'+esc(s)+'</span>':''}).join('');
  }
  // Say what this row is holding. Before this existed, files dropped into the
  // manual intake left no trace anywhere in the product after the moment they
  // were read, and there was no way to tell an RFQ with drawings behind it from
  // one without.
  function filesBadge(o){
    var n=Number(o.files)||0;
    if(!n) return '';
    return '<span class="files-badge">📎 '+n+' document'+(n===1?'':'s')+' held</span>';
  }
  // The one sentence that says what to do next with THIS row, rather than in
  // general. On the Quoting tab a row is one press away from a project and two
  // from a bill of material, and neither is obvious from a button labelled
  // "Create Project".
  function nextStepText(o){
    var n=Number(o.files)||0;
    return n
      ? 'Next: create the project, press Submit on the form that opens, then run the take-off from the project page. Its '+n+' document'+(n===1?'':'s')+' will already be loaded.'
      : 'Next: create the project, press Submit on the form that opens, then run the take-off from the project page with the drawings for this job.';
  }
  function card(o){
    var di=dueInfo(o.due_date);
    var cust = o.customer ? '<span><b>'+esc(o.customer)+'</b></span>' : '<span><b>Customer —</b> <i style="color:#999">not in email</i></span>';
    var loc = o.location ? '<span>📍 '+esc(o.location)+'</span>' : '';
    var src = o.source ? '<span>via '+esc(o.source)+'</span>' : '';
    var link = o.web_link ? '<a class="btn link" href="'+esc(o.web_link)+'" target="_blank">📧 Open email →</a>' : '';
    var pct = Math.round((Number(o.confidence)||0)*100);
    // Remove takes it off every tab for good (filed as Archived, so the inbox scan never brings it back).
    var removeBtn = '<button class="btn remove" onclick="removeOpp(this)" title="Remove from every tab. It will not come back from the inbox.">🗑 Remove</button>';
    return '<div class="card" data-id="'+esc(o.id)+'" style="--accent:'+accent(o.confidence)+'">'
      + '<div class="row1"><div>'
      + '<p class="proj">'+esc(o.project||'(untitled project)')+'</p>'
      + '<div class="meta">'+cust+loc+src+'</div></div>'
      + '<div class="conf"><span class="dot" style="background:'+confColor(o.confidence)+'">'+pct+'%</span><small>CONF</small></div>'
      + '</div>'
      + (o.summary?'<p class="summary">'+esc(o.summary)+'</p>':'')
      + '<div class="chips">'+chips(o.material_scope)+'</div>'
      + (status!=='Decline' ? '<div class="scopebox">'+scopeHtml(o.scope,'Includes')+'</div>' : '')
      + '<div class="duewrap"><span class="due'+(di.past?' past':(di.soon?' soon':''))+'"><span class="lbl">Bid due</span> '+esc(di.txt)+(di.past?' · PAST DUE':'')+'</span>'
      + (o.received?'<span class="meta">Received '+esc(o.received)+'</span>':'')
      + filesBadge(o)+'</div>'
      + (status==='New' ? '<div class="actions">'
          + '<button class="btn quote" onclick="decide(this,\\'quote\\')">✓ Quote</button>'
          + '<button class="btn skip" onclick="decide(this,\\'skip\\')">✗ Skip</button>'
          + link + removeBtn + '</div>'
        // ⚠ DO NOT REMOVE — Mark's standing requirement (2026-10-11): every Quoting card shows the
        // "What to quote" box. It went missing twice after other edits. Guarded by
        // server/triage.quotenote.test.js — run it after ANY change to this file.
        : status==='Quoting' ? '<div class="qnote" style="margin:10px 0 2px">'
          // Heading renamed by Mark 2026-11-10 ("What to quote" → additional notes) now that the pills
          // above carry the scope. The BOX stays — this note still goes to the AI Take-off.
          + '<div style="font-weight:700;font-size:12.5px;color:#2b3340;margin-bottom:4px">Additional information or notes <span style="font-weight:400;color:#8893a0">— optional · the AI Take-off reads this with the pills above</span></div>'
          + '<textarea onchange="saveNote(this)" style="width:100%;min-height:54px;box-sizing:border-box;font:inherit;font-size:13px;padding:7px 9px;border:1px solid #cdd3da;border-radius:6px;resize:vertical" '
          + 'placeholder="Anything the pills don&#39;t cover, e.g. exclude anchor rods and the support steel; match the existing rail height.">'+esc(o.quote_note||'')+'</textarea>'
          + '<div class="qsaved" style="font-size:11px;color:#8893a0;min-height:14px"></div></div>'
          + '<div class="actions">'
          + '<button class="btn project" onclick="createProject(this)">＋ Create Project</button>'
          + '<button class="btn skip" onclick="decide(this,\\'skip\\')" title="Not quoting this after all — moves it to Declined, where you can reopen it">✗ Skip</button>'
          + link + removeBtn + '</div>'
          + '<div class="nextup">'+esc(nextStepText(o))+'</div>'
        : '<div class="actions">'
          + '<button class="btn reopen" onclick="decide(this,\\'reopen\\')" title="Put it back on the New tab">↺ Reopen</button>'
          + link + removeBtn + '</div>')
      + '</div>';
  }
  function render(){
    var q=(document.getElementById('search').value||'').toLowerCase();
    var rows=all.filter(function(o){ return !q || ((o.project||'')+' '+(o.location||'')+' '+(o.customer||'')).toLowerCase().indexOf(q)>=0; });
    document.getElementById('count').textContent = rows.length + (status==='New'?' new':'');
    document.getElementById('list').innerHTML = rows.map(card).join('');
    // The button counts EVERY past-due row loaded, not the search-filtered set.
    // Clearing is a list-wide action; making it depend on the search box would
    // silently clear a different set than the one on screen.
    // (No backticks anywhere in this file below the template literal opener —
    //  one ends the page string and the whole module stops parsing.)
    var cp=document.getElementById('clearPastBtn'), n=pastDueIds().length;
    cp.style.display = (status==='New' && n>0) ? '' : 'none';
    cp.textContent = 'Clear past due (' + n + ')';
    document.getElementById('state').style.display = rows.length? 'none':'block';
    if(!rows.length) document.getElementById('state').textContent = status==='New' ? '🎉 All caught up — no new opportunities to triage.' : 'No '+status+' opportunities.';
  }
  function load(){
    document.getElementById('state').style.display='block';
    document.getElementById('state').textContent='Loading…';
    document.getElementById('list').innerHTML='';
    fetch('/api/triage/opportunities?status='+encodeURIComponent(status)+(MFG?'&manufacture='+encodeURIComponent(MFG):''))
      .then(function(r){return r.json()})
      .then(function(d){
        if(d.quota){ all=[]; document.getElementById('list').innerHTML=''; document.getElementById('count').textContent='—'; var st=document.getElementById('state'); st.style.display='block'; st.textContent='⚠️ '+(d.error||'Daily data limit reached — try again after it resets overnight.'); return; }
        all=d.opportunities||[]; document.getElementById('mfg').textContent=d.manufacture_label||'';
        lastSyncedIso = d.last_synced || '';
        var ls=document.getElementById('lastScan');
        if(d.last_synced){
          var t=Date.parse(d.last_synced);
          if(isNaN(t)){ ls.innerHTML='🕓 Last updated <b>'+esc(d.last_synced)+'</b>'; }
          else { ls.innerHTML='🕓 Last updated <span class="ago">'+timeAgo(t)+'</span> · <b>'+new Date(t).toLocaleString()+'</b> · auto-scans daily'; }
        }
        else { ls.innerHTML='🕓 Auto-scans daily · or hit <b>Scan inbox</b> anytime'; }
        render();
        flashFollowed();
      })
      .catch(function(e){ document.getElementById('state').textContent='Failed to load: '+e; });
  }
  // A quoted row leaves the New list, and for anyone who does not yet know there
  // are three tabs it simply disappeared. So follow it: switch to the tab it
  // moved to, find it, and light it up. The row is never out of sight.
  var following='';
  function flashFollowed(){
    if(!following) return;
    var id=following; following='';
    var el=document.querySelector('.card[data-id="'+id+'"]');
    if(!el){ notify('Moved to the Quoting tab.','good'); return; }
    el.classList.add('landed');
    try{ el.scrollIntoView({behavior:'smooth',block:'center'}); }catch(e){ }
    setTimeout(function(){ el.classList.remove('landed'); },2800);
  }
  window.decide=function(btn,decision){
    var c=btn.closest('.card'); var id=c.getAttribute('data-id');
    Array.prototype.forEach.call(c.querySelectorAll('button'),function(b){b.disabled=true});
    if(decision==='quote'){ c.classList.add('quoted'); btn.textContent='✓ Quoting…'; }
    fetch('/api/triage/decision',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,decision:decision})})
      .then(function(r){return r.json()})
      .then(function(res){
        if(!res.ok){ notify('Could not save that decision: '+(res.error||'unknown error'),'bad'); Array.prototype.forEach.call(c.querySelectorAll('button'),function(b){b.disabled=false}); return; }
        c.classList.add('gone');
        all=all.filter(function(o){return String(o.id)!==String(id)});
        if(decision==='quote'){
          // Clear the search first, or a filter left in the box can hide the very
          // row we just promised to show.
          document.getElementById('search').value='';
          following=id;
          setTimeout(function(){ setActiveTab('Quoting'); load(); },300);
          notify('Quoting. Here it is on the Quoting tab — create the project from this card when you are ready.','good');
        } else {
          setTimeout(render,260);
          notify(decision==='skip' ? 'Skipped. It is on the Declined tab — Reopen it there if you change your mind.'
               : decision==='reopen' ? 'Reopened. It is back on the New tab.'
               : 'Removed. It will not come back from the inbox.','good');
        }
      })
      .catch(function(e){ notify('Could not save that decision: '+e,'bad'); });
  };
  // Remove is the one decision with no undo on this page, so it asks first.
  window.removeOpp=function(btn){
    var c=btn.closest('.card');
    var name=(c.querySelector('.proj')||{}).textContent||'this opportunity';
    askConfirm('Remove "'+name+'" from your list?\\n\\nIt leaves every tab and will not come back from the inbox. '
      + 'A project already created from it is not touched.', function(){ decide(btn,'remove'); });
  };
  // ---- What this quote includes (scope pills) ------------------------------
  // Three states per pill: included, not included, not decided. All optional. On a card each
  // change saves at once; on "Start a quote" they go with Read it, and the AI fills only the
  // ones left undecided. AI-set pills carry an "AI" tag and say, on hover, the words they came from.
  var SCOPE_ITEMS = ${JSON.stringify(SCOPE_ITEMS)};
  var FINISH_TYPES = ${JSON.stringify(FINISH_TYPES)};
  var FINISH_BY = ${JSON.stringify(FINISH_BY)};
  function blankScope(){
    var s={items:{},finish:{type:'',by:'',src:'',why:''}};
    SCOPE_ITEMS.forEach(function(i){ s.items[i.key]={v:'',src:'',why:''}; });
    return s;
  }
  function fixScope(s){
    var b=blankScope();
    if(!s||typeof s!=='object') return b;
    SCOPE_ITEMS.forEach(function(i){
      var it=(s.items||{})[i.key];
      if(it&&(it.v==='yes'||it.v==='no')) b.items[i.key]={v:it.v,src:it.src||'',why:it.why||''};
    });
    var f=s.finish||{};
    b.finish={type:f.type||'',by:f.by||'',note:f.note||'',src:f.src||'',why:f.why||''};
    b.ops=s.ops||{}; b.picks=s.picks||{};   // the take-off's "how it gets made" — carried, not drawn here
    return b;
  }
  function scopeHtml(s,label){
    s=fixScope(s);
    var h=label?'<span class="slbl">'+esc(label)+'</span>':'';
    SCOPE_ITEMS.forEach(function(i){
      var it=s.items[i.key];
      var cls=it.v==='yes'?'yes':(it.v==='no'?'no':'open');
      var mark=it.v==='yes'?'✓':(it.v==='no'?'✕':'?');
      var state=it.v==='yes'?'included':(it.v==='no'?'not included':'not decided');
      var tip=i.label+': '+state+(it.src==='ai'&&it.why?' (the AI read this from: '+it.why+')':'')+'. Click to change.';
      h+='<button type="button" class="scp '+cls+'" data-k="'+i.key+'" title="'+esc(tip)+'" aria-label="'+esc(tip)+'">'
        +mark+' '+esc(i.label)+(it.src==='ai'?'<span class="ai">AI</span>':'')+'</button>';
    });
    var ft='<option value="">Finish: not decided</option>'+FINISH_TYPES.map(function(f){
      return '<option value="'+f.key+'"'+(s.finish.type===f.key?' selected':'')+'>Finish: '+esc(f.label)+'</option>';
    }).join('');
    var fb='<option value="">Finish by: not decided</option>'+FINISH_BY.map(function(f){
      return '<option value="'+f.key+'"'+(s.finish.by===f.key?' selected':'')+'>Finish by: '+esc(f.label)+'</option>';
    }).join('');
    var ftip=(s.finish.src==='ai'&&s.finish.why)?' title="'+esc('The AI read this from: '+s.finish.why)+'"':'';
    h+='<select data-f="type" aria-label="Finish"'+ftip+' class="'+(s.finish.type?'':'open')+'">'+ft+'</select>';
    if(s.finish.type==='mixed') h+='<input type="text" data-f="note" maxlength="300" class="fnote'+(s.finish.note?'':' open')+'" aria-label="Which finish goes on which items" placeholder="Which finish on which items, e.g. Aluminum: mill finish. Supports: blast &amp; prime. Jambs: galvanized." value="'+esc(s.finish.note||'')+'">';
    else if(s.finish.type&&s.finish.type!=='none') h+='<select data-f="by" aria-label="Who does the finish" class="'+(s.finish.by?'':'open')+'">'+fb+'</select>';
    return h;
  }
  var intakeScope=blankScope();
  function renderIntakeScope(){ var b=document.getElementById('intakeScope'); if(b) b.innerHTML=scopeHtml(intakeScope,''); }
  function scopeTarget(box){
    if(!box) return null;
    if(box.id==='intakeScope') return {s:intakeScope,o:null};
    var o=oppOf(box); if(!o) return null;
    o.scope=fixScope(o.scope);
    return {s:o.scope,o:o};
  }
  function scopeChanged(box,t){
    box.innerHTML=scopeHtml(t.s, box.id==='intakeScope'?'':'Includes');
    if(t.o) saveScope(t.o);
  }
  function saveScope(o){
    fetch('/api/triage/scope',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({opportunity_id:o.id, scope:o.scope})})
      .then(function(r){return r.json();})
      .then(function(j){ if(!j||!j.ok) notify('Could not save that change. Try again.','bad'); })
      .catch(function(){ notify('Could not save that change. Try again.','bad'); });
  }
  document.addEventListener('click',function(e){
    var b=e.target&&e.target.closest?e.target.closest('.scp'):null; if(!b) return;
    var box=b.closest('.scopebox'); var t=scopeTarget(box); if(!t) return;
    var k=b.getAttribute('data-k'); var it=t.s.items[k]; if(!it) return;
    var nv=it.v===''?'yes':(it.v==='yes'?'no':'');
    t.s.items[k]={v:nv,src:nv?'user':'',why:''};
    scopeChanged(box,t);
  });
  document.addEventListener('change',function(e){
    var sel=e.target; if(!sel||!sel.matches||!sel.matches('.scopebox select, .scopebox input.fnote')) return;
    var box=sel.closest('.scopebox'); var t=scopeTarget(box); if(!t) return;
    var f=sel.getAttribute('data-f');
    t.s.finish[f]=sel.value; t.s.finish.src=(t.s.finish.type||t.s.finish.by)?'user':''; t.s.finish.why='';
    if(f==='type'&&(sel.value==='none'||sel.value==='mixed'||!sel.value)) t.s.finish.by='';
    if(f==='type'&&sel.value!=='mixed') t.s.finish.note='';
    scopeChanged(box,t);
  });
  renderIntakeScope();

  // The Client box searches the shop's own client records. A name that matches one links the
  // opportunity to it, so Create Project fills the Client lookup instead of retyping it.
  var clients=[], clientsLoaded=false;
  function loadClients(){
    if(clientsLoaded||!MFG) return; clientsLoaded=true;
    fetch('/api/triage/clients?manufacture='+encodeURIComponent(MFG))
      .then(function(r){return r.json();})
      .then(function(d){
        clients=(d&&d.clients)||[];
        document.getElementById('clientList').innerHTML=clients.map(function(c){ return '<option value="'+esc(c.name)+'"></option>'; }).join('');
        clientHintUpdate();
      })
      .catch(function(){ clientsLoaded=false; });
  }
  function findClient(name){
    var n=String(name||'').trim().toLowerCase(); if(!n) return null;
    for(var i=0;i<clients.length;i++){ if(clients[i].name.toLowerCase()===n) return clients[i]; }
    return null;
  }
  function clientHintUpdate(){
    var v=document.getElementById('intakeClient').value.trim(), h=document.getElementById('clientHint');
    if(!v){ h.textContent=''; h.className='fhint'; return; }
    if(findClient(v)){ h.textContent='Linked to your client record.'; h.className='fhint good'; }
    else { h.textContent=clients.length?'Not one of your clients yet. You can add it when you create the project.':''; h.className='fhint'; }
  }
  document.getElementById('intakeClient').addEventListener('input',clientHintUpdate);

  // ---- Manual intake -------------------------------------------------------
  // Files are read in the browser and posted as base64. Nothing is stored server
  // side: the extraction pulls the header fields out and the files are then let
  // go, because Quote_Opportunity has nowhere to keep them. They are re-attached
  // at take-off time, which is the step that actually needs to read drawings.
  var intakeFiles = [];
  var MAX_INTAKE_BYTES = 25 * 1024 * 1024;   // server accepts 40mb of JSON; base64 inflates by ~4/3
  var DRAW_PAGE_BUDGET = 40;                 // mirrors PDF_PAGE_BUDGET in triage.js — drawings only
  function fmtBytes(n){ return n>1048576 ? (n/1048576).toFixed(1)+' MB' : Math.max(1,Math.round(n/1024))+' KB'; }
  function intakeKind(f){
    var t=(f.type||'').toLowerCase();
    if(t.indexOf('image/')===0) return 'image';
    if(t==='application/pdf') return 'pdf';
    return 'text';
  }
  // A PDF is read one of two ways, and the difference decides whether a long document fits.
  // A DRAWING is seen — page images, about 2,000 tokens a page, so drawings share a page
  // budget and a long one gets trimmed. A DOCUMENT (a BOM, a spec, a scope letter) is read as
  // text for roughly a fifth the cost, and goes in WHOLE. Guessed as each file is added and
  // shown here so it can be corrected; the person looking at the file knows better than the
  // heuristic does.
  // Where a choice disagrees with what the file actually IS. Returns a warning or ''. The
  // choice is never overridden — the estimator may know something the file does not show —
  // but a contradiction is said out loud instead of silently accepted.
  function readAsWarning(f){
    if(f.kind!=='pdf'||!f.read_as) return '';
    if(f.read_as==='text'){
      if(f.has_text===false) return 'There is no text in this one — it will be read as a drawing regardless.';
      if(f.large_format) return 'This is a '+f.sheet_inches+' inch sheet. Read as text, the geometry is lost — only the notes and title block survive.';
    } else {
      if(f.pages>DRAW_PAGE_BUDGET) return f.pages+' pages as a drawing: only '+DRAW_PAGE_BUDGET+' will be looked at. As a document the whole thing is read.';
      if(f.has_text && !f.large_format && f.pages>3) return 'Letter-sized and full of text — that usually means a document.';
    }
    return '';
  }

  function renderIntakeFiles(){
    var ul=document.getElementById('intakeList');
    var anyPdf=intakeFiles.some(function(f){return f.kind==='pdf'});
    ul.innerHTML=intakeFiles.map(function(f,i){
      var pick='', warn='';
      if(f.kind==='pdf'){
        var k=f.read_as||'';
        pick='<span class="pills" role="group" aria-label="How this file is read">'
          + '<button type="button" class="pill'+(k==='drawing'?' on':'')+'" onclick="setIntakeReadAs('+i+',\\'drawing\\')">Drawing</button>'
          + '<button type="button" class="pill'+(k==='text'?' on':'')+'" onclick="setIntakeReadAs('+i+',\\'text\\')">Document</button>'
          + '</span>';
        var w=readAsWarning(f);
        if(w) warn='<div class="fwarn">'+esc(w)+'</div>';
      }
      return '<li><div class="frow"><span>'+esc(f.name)+' <span style="color:#9aa5b1">'+esc(f.kindLabel)+' · '+fmtBytes(f.size)
        + (f.pages?(' · '+f.pages+'p'):'')+(f.sheet_inches?(' · '+f.sheet_inches+'"'):'')+'</span> '+pick
        + (f.why?'<span class="whytag" title="'+esc(f.why)+'">?</span>':'')+'</span>'
        + '<button class="rm" title="Remove" onclick="removeIntakeFile('+i+')">✕</button></div>'+warn+'</li>';
    }).join('');
    // Said once, above the list, because the distinction is not obvious and getting it wrong
    // is quiet: a drawing read as text loses its geometry, and nothing looks broken.
    var ex=document.getElementById('intakeExplain');
    if(ex){
      ex.style.display = anyPdf ? '' : 'none';
      ex.innerHTML = '<b>Drawing or document?</b> A <b>drawing</b> is looked at as a picture, so shapes and '
        + 'dimensions are read — but that is costly, so a long set gets trimmed to '+DRAW_PAGE_BUDGET+' pages. '
        + 'A <b>document</b> (a BOM, a spec, a scope letter) is read as text for about a fifth the cost, so '
        + 'the whole file goes in however long it is. Guessed from the sheet size; change it if the guess is wrong.';
    }
    var total=intakeFiles.reduce(function(s,f){return s+f.size},0);
    var drawPages=0, docPages=0, unknown=false;
    intakeFiles.forEach(function(f){
      if(f.kind!=='pdf') return;
      if(!f.pages){ unknown=true; return; }
      if(f.read_as==='text') docPages+=f.pages; else drawPages+=f.pages;
    });
    var note = intakeFiles.length
      ? intakeFiles.length+' file'+(intakeFiles.length===1?'':'s')+' · '+fmtBytes(total)
      : '';
    if(drawPages||docPages){
      note += ' · ';
      if(docPages) note += docPages+' page'+(docPages===1?'':'s')+' read in full';
      if(docPages&&drawPages) note += ', ';
      if(drawPages) note += drawPages+' drawing page'+(drawPages===1?'':'s')
        + (drawPages>DRAW_PAGE_BUDGET?(' — only '+DRAW_PAGE_BUDGET+' will be looked at'):'');
    }
    if(unknown) note += ' · still measuring…';
    document.getElementById('intakeNote').textContent = note;
  }
  window.setIntakeReadAs=function(i,v){ if(intakeFiles[i]){ intakeFiles[i].read_as=v; renderIntakeFiles(); } };
  window.removeIntakeFile=function(i){ intakeFiles.splice(i,1); renderIntakeFiles(); };
  function addIntakeFiles(fileList){
    var pending=Array.prototype.slice.call(fileList||[]);
    pending.forEach(function(f){
      var kind=intakeKind(f);
      var reader=new FileReader();
      reader.onload=function(){
        var rec={name:f.name, size:f.size, kind:kind, media_type:f.type||'', kindLabel:kind};
        if(kind==='text'){ rec.text=String(reader.result||''); }
        else { var s=String(reader.result||''); rec.data=s.slice(s.indexOf(',')+1); }
        intakeFiles.push(rec); renderIntakeFiles();
        // Ask the server what kind of PDF this is. It comes back with a guess, a page count
        // and a reason, which the row then shows. A failure here never blocks the upload —
        // the file simply stays on the drawing path, which is the budgeted one.
        if(kind==='pdf' && rec.data){
          fetch('/api/triage/inspect-file',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({name:rec.name, data:rec.data})})
            .then(function(r){return r.json()})
            .then(function(d){
              if(!d||!d.ok) return;
              if(!rec.read_as) rec.read_as=d.kind;      // don't overwrite a choice already made
              rec.pages=d.pages; rec.why=d.why;
              // The facts behind the guess, kept so a contradicting choice can be warned about.
              rec.has_text=d.has_text; rec.large_format=d.large_format; rec.sheet_inches=d.sheet_inches;
              renderIntakeFiles();
            })
            .catch(function(){ if(!rec.read_as) rec.read_as='drawing'; renderIntakeFiles(); });
        }
      };
      reader.onerror=function(){ notify('Could not read '+f.name,'bad'); };
      if(kind==='text') reader.readAsText(f); else reader.readAsDataURL(f);
    });
  }
  document.getElementById('newQuoteBtn').addEventListener('click',function(){
    var p=document.getElementById('intake'); p.classList.toggle('open');
    if(p.classList.contains('open')){ loadClients(); document.getElementById('intakeText').focus(); }
  });
  document.getElementById('intakeCancel').addEventListener('click',function(){
    document.getElementById('intake').classList.remove('open');
  });
  document.getElementById('intakeDrop').addEventListener('click',function(){ document.getElementById('intakeFiles').click(); });
  document.getElementById('intakeFiles').addEventListener('change',function(e){ addIntakeFiles(e.target.files); e.target.value=''; });
  ['dragenter','dragover'].forEach(function(ev){
    document.getElementById('intakeDrop').addEventListener(ev,function(e){ e.preventDefault(); this.classList.add('over'); });
  });
  ['dragleave','drop'].forEach(function(ev){
    document.getElementById('intakeDrop').addEventListener(ev,function(e){ e.preventDefault(); this.classList.remove('over'); });
  });
  document.getElementById('intakeDrop').addEventListener('drop',function(e){ addIntakeFiles(e.dataTransfer.files); });
  document.getElementById('intakeSubmit').addEventListener('click',function(){
    var text=document.getElementById('intakeText').value||'';
    if(!text.trim() && !intakeFiles.length){ notify('Add some notes, or at least one file.','bad'); return; }
    var total=intakeFiles.reduce(function(s,f){return s+f.size},0);
    if(total>MAX_INTAKE_BYTES){ notify('Those files total '+fmtBytes(total)+'. Keep it under 25 MB — the full drawing set goes in at take-off time instead.','bad'); return; }
    var btn=this; btn.disabled=true; var was=btn.textContent; btn.textContent='Reading…';
    document.getElementById('intakeNote').textContent='Reading your material…';
    // The optional answers. Anything left blank is read from the material by the AI, or stays blank.
    var clientName=document.getElementById('intakeClient').value.trim();
    var clientRec=findClient(clientName);
    fetch('/api/triage/manual',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({manufacture:MFG, text:text,
        job:document.getElementById('intakeJob').value.trim(),
        client_name:clientRec?clientRec.name:clientName,
        client_id:clientRec?clientRec.id:'',
        bid_date:document.getElementById('intakeBid').value||'',
        scope:intakeScope,
        attachments:intakeFiles.map(function(f){
        // read_as carries the drawing/document choice through, so the server honours what is
        // on screen rather than guessing again and possibly differently.
        return {kind:f.kind, name:f.name, media_type:f.media_type, data:f.data, text:f.text, read_as:f.read_as};
      })})})
      .then(function(r){return r.json()})
      .then(function(res){
        if(!res.ok){ notify('Could not add it: '+(res.error||'unknown error'),'bad'); return; }
        document.getElementById('intakeText').value=''; intakeFiles=[]; renderIntakeFiles();
        ['intakeJob','intakeClient','intakeBid'].forEach(function(id){ document.getElementById(id).value=''; });
        clientHintUpdate(); intakeScope=blankScope(); renderIntakeScope();
        document.getElementById('intake').classList.remove('open');
        // Reload rather than splice it in locally: the row now exists server-side and
        // the list should show exactly what was stored, not a local guess at it.
        status='New';
        Array.prototype.forEach.call(document.querySelectorAll('#seg button'),function(b){ b.classList.toggle('active', b.getAttribute('data-status')==='New'); });
        load();
        // Say what happened to the files, by name of the count, and what the
        // next two steps are. This is the exact moment the old build let someone
        // believe the job was done.
        var kept=Number(res.files_kept)||0;
        var msg = kept
          ? 'Added, and ' + kept + ' document' + (kept===1?'':'s') + ' ' + (kept===1?'is':'are') + ' kept with it.\\n\\nNext: press Quote on the new card, then Create Project on the Quoting tab, then run the take-off from the project page. The take-off will open with ' + (kept===1?'this document':'these documents') + ' already loaded.'
          : 'Added to your list.\\n\\nNext: press Quote on the new card, then Create Project on the Quoting tab, then run the take-off from the project page with the drawings for this job.';
        var aiN=Number(res.scope_ai_filled)||0;
        if(aiN) msg += '\\n\\nThe AI set ' + aiN + ' of the scope pills from your material (marked AI). Check them on the card; click any pill to change it.';
        notify(msg,'good',true);
        var rej=(res.files_rejected||[]).filter(function(f){ return f && f.why!=='already stored'; });
        if(rej.length) notify(rej.length+' file'+(rej.length===1?' was':'s were')+' not kept: '+rej.map(function(f){return f.name+' ('+f.why+')';}).join(', '),'bad');
        if(res.dates_dropped) notify('Added, but the bid date could not be saved in the expected format. Set it on the card.','bad');
      })
      .catch(function(e){ notify('Could not add it: '+e,'bad'); })
      .then(function(){ btn.disabled=false; btn.textContent=was; document.getElementById('intakeNote').textContent=''; });
  });

  // Clear past due — bulk Skip, not delete. Declining keeps the row's message id,
  // which is what stops the next inbox scan re-creating every one of them.
  document.getElementById('clearPastBtn').addEventListener('click', function(){
    var ids=pastDueIds();
    if(!ids.length) return;
    var btn=this, was=btn.textContent;
    askConfirm('Skip '+ids.length+' opportunit'+(ids.length===1?'y':'ies')+' whose bid date has passed?\\n\\nThey move to the Declined tab. Nothing is deleted, and you can reopen any of them there.', function(){
      btn.disabled=true; btn.textContent='Clearing…';
      fetch('/api/triage/decision/bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:ids,decision:'skip'})})
        .then(function(r){return r.json()})
        .then(function(res){
          // Drop only what the server confirms. A row that failed stays on screen
          // rather than vanishing from a list it is still sitting in.
          var cleared={}; (res.done||[]).forEach(function(i){cleared[String(i)]=1});
          all=all.filter(function(o){return !cleared[String(o.id)]});
          render();
          if(res.quota){ notify(res.error||'Daily data limit reached partway through.','bad'); }
          else if(res.failed && res.failed.length){ notify((res.done||[]).length+' cleared. '+res.failed.length+' could not be updated and are still listed.','bad'); }
          else { notify((res.done||[]).length+' past-due opportunit'+((res.done||[]).length===1?'y':'ies')+' moved to Declined.','good'); }
        })
        .catch(function(e){ notify('Could not clear those: '+e,'bad'); })
        .then(function(){ btn.disabled=false; btn.textContent=was; });
    });
  });
  // Create Project: open the pre-filled NEW project on the Project_Dashboard
  // page directly. 'description'->Project Description, 'due'->Quote Due Date,
  // 'client_id'->Client lookup, 'quote_id' stored on the project. Manufacture/
  // labor/PO auto-fill via the form OnLoad. Nothing is created until SUBMIT.
  var PORTAL_NEW_PROJECT='https://customer.materialcompassportal.com/#Page:Project_Dashboard';
  // Quote_Due_Date is a DATE-TIME field expecting "MMM dd,yyyy HH:mm:ss"
  // (e.g. "Jun 24,2026 00:00:00"). The opportunity stores a date only, so we
  // reformat + append midnight; passing a date-only value fails validation.
  var MON3=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function fmtDueForField(d){
    var t=Date.parse(d); if(isNaN(t)) return '';
    var x=new Date(t);
    return MON3[x.getMonth()]+' '+String(x.getDate()).padStart(2,'0')+','+x.getFullYear()+' 00:00:00';
  }
  // Create Project first asks what is being quoted. The note travels with the RFQ to the take-off,
  // which shows it and sends it to the AI as the estimator's instructions for the job.
  function oppOf(btn){
    var c=btn.closest('.card'); var id=c.getAttribute('data-id');
    for(var i=0;i<all.length;i++){ if(String(all[i].id)===String(id)) return all[i]; }
    return null;
  }
  // The card's "What to quote" box saves as soon as it changes, so the note is there whether or not
  // Create Project is pressed today.
  function postNote(o, note, done){
    fetch('/api/triage/quote-note',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({opportunity_id:o.id, note:note})})
      .then(function(r){return r.json();})
      .then(function(j){ if(j&&j.ok){ o.quote_note=note; if(done) done(true); } else if(done) done(false); })
      .catch(function(){ if(done) done(false); });
  }
  window.saveNote=function(ta){
    var o=oppOf(ta); if(!o) return;
    var msg=ta.closest('.qnote').querySelector('.qsaved');
    postNote(o, (ta.value||'').trim(), function(ok){ if(msg) msg.textContent= ok ? 'Saved.' : 'Could not save the note — try again.'; });
  };
  // One RFQ, one project (2026-11-28): the tab opens on the click (a later window.open is blocked),
  // then the RFQ is checked. If it already has a project, the tab goes to that project instead of
  // a new form. The button also says the form is open, so a second click is not the next step.
  window.createProject=function(btn){
    var o=oppOf(btn);
    if(!o){ notify('Could not find this opportunity to create a project.','bad'); return; }
    var ta=btn.closest('.card').querySelector('.qnote textarea');
    var note=ta ? (ta.value||'').trim() : '';
    var w=window.open('about:blank','_blank');
    if(note!==(o.quote_note||'')) postNote(o, note);
    fetch('/api/triage/opportunity-link/'+encodeURIComponent(o.id))
      .then(function(r){return r.json();}).catch(function(){return {};})
      .then(function(j){
        if(j && j.ok && j.project){
          var url=PORTAL_NEW_PROJECT+'?project_id='+encodeURIComponent(j.project.id)+(MFG?'&manufacture='+encodeURIComponent(MFG):'');
          if(w){ w.location.href=url; } else { window.open(url,'_blank'); }
          btn.disabled=true; btn.textContent='Project already created';
          notify('This RFQ already has a project'+(j.project.label?' ('+j.project.label+')':'')+'. It is open in the new tab, so you can keep working on it there. No second project was created.');
          return;
        }
        openProjectForm(o, w);
        btn.textContent='Project form open: submit it once';
      });
  };
  function openProjectForm(o, w){
    var qp='?description='+encodeURIComponent(o.project||'');
    var dueField=fmtDueForField(o.due_date); if(dueField) qp+='&due='+encodeURIComponent(dueField);
    if(o.id) qp+='&quote_id='+encodeURIComponent(o.id);
    if(o.client_id) qp+='&client_id='+encodeURIComponent(o.client_id);
    if(MFG) qp+='&manufacture='+encodeURIComponent(MFG);
    // An RFQ already has its drawings held against it and the take-off creates the
    // components and drawings itself, so a triaged job goes down the AI path by default.
    // Project Entry Type is what routes it there on submit; a hand-created project carries
    // no parameter and keeps the Detail Entry default.
    //
    // Spelled as the FIELD's link name on purpose: Zoho prefills a field natively when a URL
    // parameter matches it. The other params here ('description', 'due', 'manufacture') match
    // no field and have to be mapped by the page - this one may need no mapping at all.
    qp+='&Project_Entry_Type='+encodeURIComponent('AI Take-off');
    if(w){ w.location.href=PORTAL_NEW_PROJECT+qp; } else { window.open(PORTAL_NEW_PROJECT+qp,'_blank'); }
    // A project form opened in another tab is only half the step. Nothing is
    // created until it is submitted, and the bill of material comes from the
    // take-off after that — the two facts behind a project that sat empty.
    var n=Number(o.files)||0;
    notify('The project form is open in a new tab, filled in from this RFQ.\\n\\n'
      + 'Press SUBMIT NEW PROJECT on that form. Nothing is saved until you do.\\n'
      + 'The AI Take-off opens by itself straight after — there is no button to find.'
      + (n ? '\\n\\nIts ' + n + ' document' + (n===1?'':'s') + ' will be loaded there for you.' : '\\n\\nHave the drawings ready to upload there.'),
      'good', true);
  };
  document.getElementById('seg').addEventListener('click',function(e){
    var b=e.target.closest('button'); if(!b)return;
    Array.prototype.forEach.call(this.children,function(x){x.classList.remove('active')});
    b.classList.add('active'); status=b.getAttribute('data-status'); load();
  });
  document.getElementById('search').addEventListener('input',render);

  function setActiveTab(s){ status=s; var seg=document.getElementById('seg'); Array.prototype.forEach.call(seg.children,function(x){x.classList.toggle('active', x.getAttribute('data-status')===s)}); }
  var overlay=document.getElementById('overlay'), ovCard=document.getElementById('ovCard');
  function ov(title,msg,done){ document.getElementById('ovTitle').textContent=title; document.getElementById('ovMsg').textContent=msg; ovCard.classList.toggle('done',!!done); overlay.classList.add('show'); }
  function closeOv(btn){ overlay.classList.remove('show'); ovCard.classList.remove('done'); if(btn){ btn.disabled=false; } }
  document.getElementById('scanBtn').addEventListener('click',function(){
    var sel=document.getElementById('scanDays').value; var btn=this; btn.disabled=true;
    var mq = MFG ? ('&manufacture='+encodeURIComponent(MFG)) : '';
    var sq = MFG ? ('?manufacture='+encodeURIComponent(MFG)) : '';
    var scanParam, scanMsg;
    if(sel==='since' && lastSyncedIso){
      scanParam='sinceIso='+encodeURIComponent(lastSyncedIso);
      scanMsg='Checking for new mail since the last scan';
    } else {
      var days = (sel==='since') ? '3' : sel;   // never scanned yet -> default to 3 days
      scanParam='days='+encodeURIComponent(days);
      scanMsg='Searching the last '+days+' days for quote opportunities';
    }
    ov('Scanning your inbox…', scanMsg+'. A large scan can take a couple of minutes — you can leave this open.',false);
    // Start the scan in the background, then poll for completion.
    fetch('/api/triage/poll?'+scanParam+'&async=1'+mq).then(function(r){return r.json()}).then(function(){
      var iv=setInterval(function(){
        fetch('/api/triage/scan-status'+sq).then(function(r){return r.json()}).then(function(s){
          if(s.running){ return; }
          clearInterval(iv);
          if(s.error){ ov('Scan failed', (typeof s.error==='string'?s.error:JSON.stringify(s.error)), true); setTimeout(function(){closeOv(btn);},3500); return; }
          var r=(s.results&&s.results[0])||{};
          if(r.quota || (r.errors&&r.errors.some(function(x){return /quota|daily limit/i.test(x);}))){ ov('Daily data limit reached','The daily read allowance is used up. It resets overnight — scan again after that.',true); setTimeout(function(){closeOv(btn);},4000); return; }
          var found=(r.written||0)+(r.updated||0); var known=(r.skipped_dupe||0)+(r.skipped_project||0);
          ov('✓ Scan complete','Scanned '+(r.scanned||0)+' messages · '+found+' new opportunit'+(found===1?'y':'ies')+' added'+(known?' · '+known+' already known':'')+'.',true);
          setTimeout(function(){ closeOv(btn); setActiveTab('New'); load(); },1600);
        }).catch(function(e){ clearInterval(iv); ov('Scan failed',String(e),true); setTimeout(function(){closeOv(btn);},3500); });
      }, 3000);
    }).catch(function(e){ ov('Scan failed',String(e),true); setTimeout(function(){closeOv(btn);},3500); });
  });

  load();
</script></body></html>`;
}

// Standalone RFQ detail page — the richer source-of-record for one opportunity,
// linked to from the project ("View source RFQ"). Shows the full summary, full
// scope, contact, attachments, and the original-email link.
function renderOpportunityDetail(row, kept){
  var esc=function(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])})};
  if(!row){ return '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:48px;color:#23303b;background:#f4f6f9">RFQ opportunity not found.</body>'; }
  var j={}; try{ j=JSON.parse(row.Extracted_JSON||'{}'); }catch(e){}
  var atts=(j.attachments||[]);
  var files=(kept&&kept.length)?kept:[];
  var webLink=row.Web_Link||j.webLink||'';
  var pct=Math.round((parseFloat(row.Confidence)||0)*100);
  var scope=row.Material_Scope||j.material_scope||'';
  var scopeHtml = scope.trim() ? '<ul>'+scope.split(/[;|]/).map(function(s){s=s.trim();return s?'<li>'+esc(s)+'</li>':'';}).join('')+'</ul>' : '<p class="blank">Not specified in the email.</p>';
  // A stored file is a link you can open. A name with no file behind it is a
  // record of what arrived, which is all an emailed attachment leaves behind.
  // Manual-entry names arrive as objects, so read .name before printing — this
  // printed "[object Object]" for every file on a hand-entered RFQ.
  var attName=function(a){ return (a&&typeof a==='object') ? (a.name||'document') : a; };
  var mb=function(n){ n=Number(n)||0; return n>1048576 ? (n/1048576).toFixed(1)+' MB' : Math.max(1,Math.round(n/1024))+' KB'; };
  var attHtml;
  if(files.length){
    attHtml='<ul>'+files.map(function(f){
      return '<li>📎 <a href="/api/files/opportunity/'+esc(row.ID)+'/'+esc(f.id)+'" target="_blank">'+esc(f.name)+'</a>'
        +' <span class="blank">('+mb(f.size)+')</span></li>';
    }).join('')+'</ul>'
    +'<p class="blank" style="margin-top:8px">Held with this RFQ. The take-off on the linked project opens with these already loaded.</p>';
  } else if(atts.length){
    attHtml='<ul>'+atts.map(function(a){return '<li>📎 '+esc(attName(a))+'</li>';}).join('')+'</ul>'
      +'<p class="blank" style="margin-top:8px">Named on the original message. The files themselves are not held here.</p>';
  } else {
    attHtml='<p class="blank">No attachments.</p>';
  }
  function meta(label,val){ var has=val!=null&&String(val).trim()!==''; return '<div class="m"><div class="ml">'+esc(label)+'</div><div class="mv'+(has?'':' blank')+'">'+(has?esc(val):'—')+'</div></div>'; }
  var fromVal=(row.From_Name||'')+(row.From_Email?' <'+row.From_Email+'>':'');
  return '<!doctype html><html lang="en"><head><link rel="icon" type="image/png" href="/favicon.png"><script src="/takeoff/mc-token.js"></script><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    +'<title>RFQ — '+esc(row.Project||'')+'</title><style>'
    +'body{margin:0;font-family:system-ui,"Segoe UI",Arial,sans-serif;background:#f4f6f9;color:#23303b}'
    +'.wrap{max-width:820px;margin:0 auto;padding:22px 18px 60px}'
    +'.hd{background:#5F94CE;color:#fff;border-radius:12px;padding:16px 20px;margin-bottom:16px}'
    +'.hd h1{margin:0;font-size:19px;line-height:1.25}.hd .st{font-size:12.5px;opacity:.95;margin-top:5px}'
    +'.card{background:#fff;border:1px solid #e6e9ee;border-radius:12px;padding:15px 20px;margin-bottom:14px}'
    +'.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px 24px}'
    +'.m .ml{font-size:11px;font-weight:700;letter-spacing:.03em;text-transform:uppercase;color:#6b7785}'
    +'.m .mv{font-size:14px;margin-top:2px;word-break:break-word}.m .mv.blank,.blank{color:#9aa4af;font-style:italic}'
    +'h3{font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:#6b7785;margin:0 0 8px}'
    +'.sum{font-size:14px;line-height:1.6;white-space:pre-wrap;margin:0}'
    +'ul{margin:0;padding-left:20px}li{font-size:13.5px;line-height:1.7}p.blank{margin:0;font-size:13.5px}'
    +'.btn{display:inline-block;background:#5F94CE;color:#fff;text-decoration:none;border-radius:8px;padding:10px 18px;font-size:13.5px;font-weight:600}'
    +'</style></head><body><div class="wrap">'
    +'<div class="hd"><h1>'+esc(row.Project||'(untitled project)')+'</h1>'
    +'<div class="st">RFQ source detail · Status: '+esc(row.Status||'')+' · Confidence '+pct+'%</div></div>'
    +'<div class="card"><div class="grid">'
    +meta('Customer / GC',row.Customer_Name)+meta('Location',row.Location)
    +meta('Bid due',row.Due_Date)+meta('Received',row.Received_Date)
    +meta('From',fromVal)+meta('Source inbox',row.Source_inbox)
    +'</div></div>'
    +'<div class="card"><h3>Subject</h3><p class="sum">'+esc(row.Subject_field||'—')+'</p></div>'
    +'<div class="card"><h3>Summary</h3><p class="sum">'+esc(row.Summary||j.summary||'—')+'</p></div>'
    +'<div class="card"><h3>Material scope</h3>'+scopeHtml+'</div>'
    +'<div class="card"><h3>Attachments</h3>'+attHtml+'</div>'
    +(webLink?'<a class="btn" href="'+esc(webLink)+'" target="_blank">📧 Open original email →</a>':'')
    +'</div></body></html>';
}

module.exports = { renderTriagePage, renderOpportunityDetail, BUILD_TAG };
