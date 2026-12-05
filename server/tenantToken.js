// =============================================================================
//  tenantToken.js — who is calling, proven rather than asserted.
// -----------------------------------------------------------------------------
//  Every route trusted a manufacturer / project / supplier id straight from the URL or body
//  (inventory: Projects/TENANT_ISOLATION_INVENTORY.md). The fix is a token MINTED IN ZOHO,
//  server-side, for the shop Zoho knows is logged in, and checked here with the same secret:
//
//    token   = <kind><id> "." <expiryMs> "." <signature>
//    kind    = "m" (manufacturer, id = Customer_Entry record id) | "s" (supplier, id = login email)
//              | "q" (quote link emailed to one supplier, id = <supplier id>_<quote id>)
//    payload = <kind><id> "." <expiryMs>          — exactly the first two parts, as sent
//    signature = HMAC-SHA256(payload) with MC_TOKEN_SECRET
//
//  Zoho's Deluge builds it with zoho.encryption.hmacsha256. Its output encoding and argument
//  order are confirmed against a known test vector before anything is enforced; until then
//  verify() accepts the plausible variants and REPORTS which one matched, so the first real
//  token settles it.
//
//  MODE (MC_TOKEN_MODE): "warn" (default) — record what every request would have got, serve it
//  anyway. "enforce" — refuse a tenant route without a valid token, or with one for another shop.
//  Enforce is switched on only once the report shows every page sending good tokens.
// =============================================================================

const crypto = require("crypto");

const MODE = () => (process.env.MC_TOKEN_MODE || "warn").toLowerCase();
const SECRET = () => process.env.MC_TOKEN_SECRET || "";

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const norm = (s) => String(s || "").trim().replace(/ /g, "+").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// The signature forms a Deluge HMAC could plausibly take. Which one Zoho produces is recorded on
// the first match (lastVariant) and then pinned via MC_TOKEN_VARIANT.
function candidates(payload, secret) {
  const k1 = crypto.createHmac("sha256", secret).update(payload).digest();   // key = secret (correct order)
  const k2 = crypto.createHmac("sha256", payload).update(secret).digest();   // key = payload (swapped args)
  return {
    "key-secret/base64": b64url(k1), "key-secret/hex": k1.toString("hex"),
    "key-payload/base64": b64url(k2), "key-payload/hex": k2.toString("hex"),
  };
}
let lastVariant = null;

// token -> { kind, id, exp, variant } or { error }
function verify(token) {
  const secret = SECRET();
  if (!secret || secret.length < 32) return { error: "not_configured" };
  const t = decodeURIComponent(String(token || "").trim());
  // Split from the RIGHT: a supplier token's id is an email, and emails contain dots.
  const i2 = t.lastIndexOf("."), i1 = i2 > 0 ? t.lastIndexOf(".", i2 - 1) : -1;
  if (i1 <= 0) return { error: t ? "malformed" : "missing" };
  // A "+" in a supplier's email (name+tag@x.com) arrives as a space after URL decoding;
  // emails never contain spaces, so put it back before checking the signature.
  const who = t.slice(0, i1).replace(/ /g, "+"), expS = t.slice(i1 + 1, i2), sig = t.slice(i2 + 1);
  const kind = who.charAt(0), id = who.slice(1);
  if ((kind !== "m" && kind !== "s" && kind !== "q") || !id || !/^\d{10,16}$/.test(expS)) return { error: "malformed" };
  // "q" = one supplier's link to price one quote, no login: id = <supplier id>_<quote id>.
  if (kind === "q" && !/^\d{6,25}_\d{6,25}$/.test(id)) return { error: "malformed" };
  const payload = who + "." + expS;
  const got = norm(sig), gotHex = String(sig).trim().toLowerCase();
  const pinned = process.env.MC_TOKEN_VARIANT || "";
  const cands = candidates(payload, secret);
  let variant = null;
  Object.keys(cands).some((v) => {
    if (pinned && v !== pinned) return false;
    const ok = v.endsWith("/hex") ? safeEq(gotHex, cands[v]) : safeEq(got, cands[v]);
    if (ok) variant = v;
    return ok;
  });
  if (!variant) return { error: "bad_signature" };
  lastVariant = variant;
  const exp = Number(expS);
  if (Date.now() > exp) return { error: "expired", kind, id: kind === "s" ? id.toLowerCase() : id, exp };
  return { kind, id: kind === "s" ? id.toLowerCase() : id, exp, variant };
}

// Mint on this side too — for tests, and for Railway pages that open other Railway pages.
function mint(kind, id, ttlMs) {
  const payload = kind + id + "." + (Date.now() + (ttlMs || 12 * 3600 * 1000));
  return payload + "." + b64url(crypto.createHmac("sha256", SECRET()).update(payload).digest());
}

// Which tenant does THIS request claim to be? Every spelling the pages use.
function claimed(req) {
  const q = req.query || {}, b = (req.body && typeof req.body === "object") ? req.body : {};
  const m = q.manufacturer_id || b.manufacturer_id || q.manufacture || b.manufacture ||
            q.Manufacture_ID || b.Manufacture_ID || q.mfg_id || b.mfg_id ||
            (req.params && req.params.manufacturer_id) || "";
  const s = q.email || req.get("X-Supplier-Email") || "";
  return { mfg: String(m || "").trim(), email: String(s || "").trim().replace(/ /g, "+").toLowerCase() };
}

// Tenant routes: everything that reads or writes one shop's data (Tier 1 in the inventory).
// Shared catalogs and static assets are not here.
const TENANT_ROUTES = [
  /^\/api\/triage\//, /^\/triage\/opportunity\//, /^\/api\/files\//, /^\/connect\/outlook\/start$/,
  /^\/api\/takeoff$/, /^\/api\/takeoff\/(revise|chat|index|ask|commit|commit-fittings|save|saved\/|attach-drawings|learn|project-scope|bom-preview|bom-read|account\/|project-types|fitting-resolve|fitting-add|labor-rates)/,
  /^\/api\/project\//, /^\/api\/standalone\//, /^\/api\/bom-lookups\/(components|drawings)$/,
  /^\/api\/match-suggestions$/, /^\/api\/fittings\/resolve-row$/, /^\/api\/supplier\/me/, /^\/api\/mfg\/supplier-quotes\//, /^\/api\/mfg\/rfq\//,
  /^\/api\/labor\/(shop|weld-time|estimate)$/, /^\/api\/intel\//, /^\/api\/subcontractors/, /^\/api\/labor-time\//,
  /^\/api\/team(\/(invite|resend|cancel))?$/, /^\/api\/clients\/import\/(read|preview|commit)$/, /^\/api\/clients(\/(detail|save|location\/save|rep\/save))?$/,/^\/api\/setup\//, /^\/api\/teach\//,
  /^\/api\/mfg\/suppliers(\/invite)?$/, /^\/api\/billing(\/(portal|checkout))?$/,   // NOT /api/suppliers/claim: the supplier has no shop token, the signed link is the proof   // NOT /api/team/join: the invitee has no shop token, the signed link is the proof
];

// What the report shows: per route, how requests would have fared under enforce. Kept on
// disk (flushed each minute) so it survives deploys and builds up over days of real use;
// each non-ok outcome also records the PAGE that called (Referer path) and when, which is
// what says which Zoho button/page still opens a screen without ?t=.
let filestore = null;
try { filestore = require("./filestore"); } catch (e) {}
const STATS_FILE = "token-report.json";
const loaded = (() => { try { return (filestore && filestore.readJson(STATS_FILE, null)) || {}; } catch (e) { return {}; } })();
const stats = loaded.routes || {};
const pages = loaded.pages || {};          // "<outcome> <page path>" -> { n, last, route }
let since = loaded.since || new Date().toISOString();
let dirty = false;
function tally(route, outcome, page) {
  const r = stats[route] = stats[route] || {};
  r[outcome] = (r[outcome] || 0) + 1;
  if (outcome !== "ok") {
    const k = outcome + " " + (page || "(no referer)");
    const p = pages[k] = pages[k] || { n: 0, route };
    p.n++; p.last = new Date().toISOString(); p.route = route;
  }
  dirty = true;
}
if (filestore) {
  setInterval(() => {
    if (!dirty) return;
    dirty = false;
    try { filestore.writeJson(STATS_FILE, { since, routes: stats, pages }); } catch (e) {}
  }, 60 * 1000).unref();
}
function resetStats() {
  for (const k of Object.keys(stats)) delete stats[k];
  for (const k of Object.keys(pages)) delete pages[k];
  since = new Date().toISOString();
  dirty = true;
}

// WHERE THE LOCK IS ON (2026-12-05). MC_TOKEN_MODE=enforce locks every tenant route. MC_TOKEN_ENFORCE locks only
// the paths starting with one of its comma-separated prefixes ("/api/takeoff,/api/files"), so one area can be
// locked when its report is clean while the others stay in warn.
function enforcing(path) {
  if (MODE() === "enforce") return true;
  const pre = String(process.env.MC_TOKEN_ENFORCE || "").split(",").map((s) => s.trim()).filter(Boolean);
  return pre.some((x) => String(path || "").indexOf(x) === 0);
}
// The admin key (our own scripts and checks) passes; the admin gate in index.js has the same test.
function adminOk(req) {
  const want = process.env.MC_ADMIN_KEY || "", got = String(req.get("X-MC-Admin-Key") || "");
  if (!want || want.length < 16 || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// 4 days (was 24 h): a take-off left open Friday afternoon renews on Monday morning.
const RENEW_GRACE_MS = 4 * 24 * 3600 * 1000;
function middleware(req, res, next) {
  const p = req.path;
  if (!TENANT_ROUTES.some((re) => re.test(p))) return next();
  if (adminOk(req)) { tally(req.method + " " + p.replace(/\/\d{6,25}(?=\/|$)/g, "/:id"), "admin", ""); return next(); }
  const token = req.get("X-MC-Token") || (req.query && req.query.t) || "";
  let v = verify(token);
  // A token that ran out within the renewal window is still the shop's: anyone holding it could trade it for a
  // fresh one (renew), so refusing it only breaks the page that was about to renew (the first calls of a page
  // opened the morning after). Served, and counted apart.
  if (v.error === "expired" && (v.kind === "m" || v.kind === "s") && Date.now() - Number(v.exp) < RENEW_GRACE_MS) v = { kind: v.kind, id: v.id, exp: v.exp, renewable: true };
  const c = claimed(req);
  let outcome;
  if (v.error) outcome = v.error;
  else if (v.kind === "m" && c.mfg && c.mfg !== v.id) outcome = "wrong_tenant";
  else if (v.kind === "s" && c.email && c.email !== v.id) outcome = "wrong_tenant";
  else outcome = v.renewable ? "renewable" : "ok";
  // Group ids out of the route so the report reads per endpoint, not per record.
  const route = req.method + " " + p.replace(/\/\d{6,25}(?=\/|$)/g, "/:id");
  let page = "";
  try { const ref = req.get("Referer") || ""; page = ref ? new URL(ref).pathname : ""; } catch (e) {}
  tally(route, outcome, page);
  req.tenant = v.error ? null : v;
  if (outcome === "ok" || outcome === "renewable" || !enforcing(p)) {
    if (outcome !== "ok" && outcome !== "missing" && outcome !== "renewable") {
      console.warn("[tenant] " + outcome + " " + route + (c.mfg ? " claims mfg " + c.mfg : "") + (v.id ? " token " + v.kind + v.id : ""));
    }
    return next();
  }
  console.warn("[tenant] REFUSED " + outcome + " " + route + (c.mfg ? " claims mfg " + c.mfg : ""));
  return res.status(401).json({ ok: false, error: "Please reopen this page from Material Compass.", reason: outcome });
}

// RENEWAL (2026-12-02). A token lives ~12 h, but an estimator keeps a take-off open for days, and every
// call after that showed "expired" in the report; enforcing would have sent them back to Zoho mid-job.
// A page trades its token for a fresh one for the SAME shop (mc-token.js, every 20 minutes). Only a
// token this server signed can be renewed, so nobody gets a shop they weren't given; one that ran out
// in the last 24 h still renews, for a page left open overnight. Quote links ("q") are never renewed.
function renew(token) {
  const v = verify(token);
  if (v.kind !== "m" && v.kind !== "s") return null;
  if (!v.error || (v.error === "expired" && Date.now() - Number(v.exp) < RENEW_GRACE_MS)) return mint(v.kind, v.id);
  return null;
}
// A route that finds a problem only after reading the record (a project of another shop) records it here.
function note(req, outcome) {
  const route = req.method + " " + req.path.replace(/\/\d{6,25}(?=\/|$)/g, "/:id");
  let page = "";
  try { const ref = req.get("Referer") || ""; page = ref ? new URL(ref).pathname : ""; } catch (e) {}
  tally(route, outcome, page);
}

function report() {
  return { mode: MODE(), secret_configured: SECRET().length >= 32, variant_seen: lastVariant,
           pinned_variant: process.env.MC_TOKEN_VARIANT || null, since, routes: stats, pages };
}

module.exports = { verify, mint, renew, note, middleware, report, resetStats, candidates, enforcing, TENANT_ROUTES };
