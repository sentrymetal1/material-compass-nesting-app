/* mc-token.js — carries the tenant token from the link that opened this page onto every call it
   makes to the Material Compass server. Load it FIRST, before any script that calls fetch.

   Zoho mints the token for the logged-in shop and puts it on the launch link as ?t=. It is kept
   for the tab (sessionStorage), so a page opened from this one — index -> review, the BOM editor
   iframe — still has it. Calls to our own server get an X-MC-Token header; plain links to our API
   (file downloads) get ?t= added when clicked, because a link cannot send a header. */
(function () {
  var KEY = "mc_t", t = "", qs = null;
  try { qs = new URLSearchParams(location.search); t = qs.get("t") || ""; } catch (e) {}
  // KEPT PER SHOP in this browser too (2026-12-02): a take-off opened in a new tab or from a bookmark had
  // no token at all. localStorage holds the newest token for each shop ("mc_t:m<shop id>"); a page that
  // names its shop takes that shop's, so someone on two shops never sends one shop's token for the other.
  var who = function (tok) { var s = String(tok || ""), i = s.indexOf("."); return i > 1 ? s.slice(0, i) : ""; };
  var remember = function (tok) { try { var w = who(tok); if (w && w.charAt(0) !== "q") localStorage.setItem(KEY + ":" + w, tok); } catch (e) {} };
  var expOf = function (tok) { var p = String(tok || "").split("."); return p.length >= 3 ? Number(p[p.length - 2]) || 0 : 0; };
  try {
    if (t) { sessionStorage.setItem(KEY, t); remember(t); }
    else t = sessionStorage.getItem(KEY) || "";
    // The freshest token this browser holds for the same shop (2026-12-05): a tab restored from yesterday kept
    // yesterday's token while another tab had already renewed it.
    if (t) { var kept = ""; try { kept = localStorage.getItem(KEY + ":" + who(t)) || ""; } catch (e) {}
      if (kept && who(kept) === who(t) && expOf(kept) > expOf(t)) { t = kept; sessionStorage.setItem(KEY, t); } }
    if (!t) {
      var mfg = qs && (qs.get("manufacturer_id") || qs.get("manufacture") || qs.get("Manufacture_ID") || qs.get("mfg_id"));
      if (mfg) t = localStorage.getItem(KEY + ":m" + mfg) || "";
      else {   // the page names no shop: only if this browser holds exactly one
        var ks = [];
        for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(KEY + ":m") === 0) ks.push(k); }
        if (ks.length === 1) t = localStorage.getItem(ks[0]) || "";
      }
      if (t) sessionStorage.setItem(KEY, t);
    }
  } catch (e) {}
  window.MC_TOKEN = t;
  if (!t) return;

  var ours = function (url) {
    var s = String(url || "");
    return s.charAt(0) === "/" || s.indexOf(location.origin) === 0 || /material-compass-nesting-app[^/]*\.up\.railway\.app/.test(s);
  };

  var f = window.fetch;
  if (f) {
    window.fetch = function (input, init) {
      var self = this, url = typeof input === "string" ? input : (input && input.url), mine = false;
      try { mine = ours(url) && !/\/api\/token\/renew/.test(String(url)); } catch (e) {}
      // A token that has run out (or is about to) is renewed BEFORE the call goes, so the first calls of a page
      // opened the next morning carry a good token (2026-12-05: those were the "expired" in the token report).
      var ready = mine && expOf(t) - Date.now() < 60 * 1000 ? renewNow() : Promise.resolve();
      return ready.then(function () {
        try {
          if (mine) {
            init = init || {};
            var h = new Headers(init.headers || (typeof input !== "string" && input.headers) || {});
            if (!h.has("X-MC-Token")) h.set("X-MC-Token", t);
            init.headers = h;
          }
        } catch (e) {}
        return f.call(self, input, init);
      }).then(function (r) {
        // PAYWALL: the server answers 402 when the shop's subscription is not paid up. Show one
        // full-page notice with the way to fix it, instead of each page's own error.
        if (r && r.status === 402 && !/\/takeoff\/billing\.html/.test(location.pathname)) {
          r.clone().json().then(showPaywall, function () { showPaywall({}); });
        }
        // LOCKED OUT: the token could not be accepted or renewed. Say what to do, once.
        if (r && r.status === 401 && mine) {
          r.clone().json().then(function (j) { if (j && j.reason) showReopen(j); }, function () {});
        }
        return r;
      });
    };
  }
  var reopenShown = false;
  function showReopen(j) {
    if (reopenShown || !document.body) return;
    reopenShown = true;
    var d = document.createElement("div");
    d.setAttribute("style", "position:fixed;inset:0;z-index:2147483000;background:rgba(20,30,45,.55);display:flex;align-items:center;justify-content:center;padding:18px;font-family:'Segoe UI',system-ui,sans-serif");
    d.innerHTML = '<div style="background:#fff;border-radius:12px;max-width:460px;width:100%;padding:24px 26px;box-shadow:0 12px 40px rgba(0,0,0,.25);color:#1f2a37">' +
      '<div style="font-size:19px;font-weight:700;margin-bottom:8px">Please reopen this page</div>' +
      '<div style="font-size:14.5px;line-height:1.55;margin-bottom:18px">' + (j.reason === "foreign_project" || j.reason === "wrong_tenant"
        ? "This page belongs to a different shop than the one you are signed in to."
        : "This page has been open a long time, so its sign-in ran out. Your work is saved.") +
      " Open it again from the project in Material Compass.</div>" +
      '<button style="background:#5286B4;color:#fff;border:0;font-weight:700;padding:11px 22px;border-radius:6px;cursor:pointer">OK</button></div>';
    d.querySelector("button").onclick = function () { d.remove(); };
    document.body.appendChild(d);
  }
  var shown = false;
  function showPaywall(j) {
    if (shown || !document.body) return;
    shown = true;
    var url = (j && j.billing_url) || "/takeoff/billing.html";
    url += (url.indexOf("?") > -1 ? "&" : "?") + "t=" + encodeURIComponent(t);
    var esc = function (s) { return String(s || "").replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
    var d = document.createElement("div");
    d.setAttribute("style", "position:fixed;inset:0;z-index:2147483000;background:rgba(20,30,45,.55);display:flex;align-items:center;justify-content:center;padding:18px;font-family:'Segoe UI',system-ui,sans-serif");
    d.innerHTML = '<div style="background:#fff;border-radius:12px;max-width:460px;width:100%;padding:24px 26px;box-shadow:0 12px 40px rgba(0,0,0,.25);color:#1f2a37">' +
      '<div style="font-size:19px;font-weight:700;margin-bottom:8px">Subscription needed</div>' +
      '<div style="font-size:14.5px;line-height:1.55;margin-bottom:18px">' + esc((j && j.error) || "Your Material Compass subscription needs attention before you can keep going.") + '</div>' +
      '<a href="' + esc(url) + '" style="display:inline-block;background:#5286B4;color:#fff;text-decoration:none;font-weight:700;padding:11px 22px;border-radius:6px">Go to billing</a></div>';
    document.body.appendChild(d);
  }

  // RENEWAL: while the page is open, trade the token for a fresh one for the same shop once it has less
  // than 8 hours left (checked now and every 20 minutes). The server signs only renewals of its own tokens.
  var base = /material-compass-nesting-app[^/]*\.up\.railway\.app$|^localhost$/.test(location.hostname) ? "" : "https://material-compass-nesting-app-production.up.railway.app";
  var renewing = null, failedAt = 0;
  // One renewal at a time; every caller waits on the same one. Resolves whether or not it worked; after a
  // failure it is not tried again for 5 minutes (the server then answers for itself).
  function renewNow() {
    if (!f || who(t).charAt(0) === "q") return Promise.resolve();
    if (renewing) return renewing;
    if (failedAt && Date.now() - failedAt < 5 * 60 * 1000) return Promise.resolve();
    renewing = f.call(window, base + "/api/token/renew", { headers: { "X-MC-Token": t } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && j.token && who(j.token) === who(t)) {
          t = j.token; window.MC_TOKEN = t;
          try { sessionStorage.setItem(KEY, t); } catch (e) {}
          remember(t); failedAt = 0;
        } else failedAt = Date.now();
      }, function () { failedAt = Date.now(); })
      .then(function () { renewing = null; });
    return renewing;
  }
  function renewIfDue() {
    if (expOf(t) - Date.now() > 8 * 3600 * 1000) return;
    renewNow();
  }
  renewIfDue();
  setInterval(renewIfDue, 20 * 60 * 1000);

  document.addEventListener("click", function (ev) {
    var a = ev.target && ev.target.closest && ev.target.closest("a[href]");
    if (!a) return;
    var href = a.getAttribute("href") || "";
    if (!/\/api\//.test(href) || !ours(href) || /[?&]t=/.test(href)) return;
    a.setAttribute("href", href + (href.indexOf("?") > -1 ? "&" : "?") + "t=" + encodeURIComponent(t));
  }, true);
})();
