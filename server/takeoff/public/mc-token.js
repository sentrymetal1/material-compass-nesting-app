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
      try {
        var url = typeof input === "string" ? input : (input && input.url);
        if (ours(url)) {
          init = init || {};
          var h = new Headers(init.headers || (typeof input !== "string" && input.headers) || {});
          if (!h.has("X-MC-Token")) h.set("X-MC-Token", t);
          init.headers = h;
        }
      } catch (e) {}
      var p = f.call(this, input, init);
      // PAYWALL: the server answers 402 when the shop's subscription is not paid up. Show one
      // full-page notice with the way to fix it, instead of each page's own error.
      return p.then(function (r) {
        if (r && r.status === 402 && !/\/takeoff\/billing\.html/.test(location.pathname)) {
          r.clone().json().then(showPaywall, function () { showPaywall({}); });
        }
        return r;
      });
    };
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
  var renewing = false;
  function renewIfDue() {
    if (renewing || !f || who(t).charAt(0) === "q") return;
    if (expOf(t) - Date.now() > 8 * 3600 * 1000) return;
    renewing = true;
    f.call(window, base + "/api/token/renew", { headers: { "X-MC-Token": t } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && j.token && who(j.token) === who(t)) {
          t = j.token; window.MC_TOKEN = t;
          try { sessionStorage.setItem(KEY, t); } catch (e) {}
          remember(t);
        }
      }, function () {})
      .then(function () { renewing = false; });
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
