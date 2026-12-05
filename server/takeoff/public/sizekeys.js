/* =============================================================================
   sizekeys.js — steel sizes printed on a drawing, counted, and matched to take-off lines.
   -----------------------------------------------------------------------------
   Mark 2026-12-04: "It is vitally important the accuracy of the AI take-off … One error may
   cost thousands of dollars on a quote." Erie County S-101 prints W8X18 23 times; the AI
   take-off counted 17, and nothing said so. A CAD drawing's own text says how many times each
   size is tagged, and on a framing plan each tag is usually one member. This file reads those
   tags and gives each take-off line the same key, so the two can be compared.

   One file for the server (route.js counts the pages at take-off time) and the browser
   (drawings.html counts a mapped page for take-offs made before this, and senseFlags in
   takeoff-store.js compares). Keep it free of anything either side lacks.
   ============================================================================= */
(function (root) {
  "use strict";
  // A number as printed: 8, 15.3, .375, 3/8, 1-1/2, 1 1/2.
  const NUM = "(?:\\d+(?:[- ]\\d+/\\d+|/\\d+|\\.\\d+)?|\\.\\d+)";
  const X = " ?[xX×] ?";
  // Tags: HSS a x b x t, L a x b x t, and W / S / M / HP / C / MC / WT depth x weight.
  const TAG = new RegExp("(?:^|[^A-Za-z0-9])(HSS ?" + NUM + X + NUM + X + NUM + "|L ?" + NUM + X + NUM + X + NUM +
    "|(?:W|S|M|HP|C|MC|WT) ?" + NUM + X + NUM + ")(?![\\d/.])", "g");

  function num(s) {
    s = String(s || "").trim();
    let m = s.match(/^(\d+)[- ](\d+)\/(\d+)$/);
    if (m) return +m[1] + m[2] / m[3];
    m = s.match(/^(\d+)\/(\d+)$/);
    if (m) return m[1] / m[2];
    const n = parseFloat(s);
    return isFinite(n) ? n : null;
  }
  const r4 = (n) => String(Math.round(n * 10000) / 10000);

  // The key of a parsed size: kind and numbers. HSS and angle legs largest first, so a 7x9 tube
  // and a 9x7 tube are one size.
  function keyOf(kind, nums) {
    if (!kind || !nums.length || nums.some((n) => n == null || !(n > 0))) return "";
    nums = nums.slice();
    if ((kind === "HSS" || kind === "L") && nums.length === 3 && nums[1] > nums[0]) { const t = nums[0]; nums[0] = nums[1]; nums[1] = t; }
    return kind + "|" + nums.map(r4).join("|");
  }
  // "W8X18", "HSS 9x7x1/2", "L6 x 4 x 3/8" -> key.
  function tagKey(tag) {
    const t = String(tag || "").toUpperCase().replace(/×/g, "X").trim();
    const m = t.match(/^(HSS|HP|MC|WT|W|S|M|C|L) ?(.*)$/);
    if (!m) return "";
    const parts = m[2].split(/ ?X ?/);
    const want = (m[1] === "HSS" || m[1] === "L") ? 3 : 2;
    if (parts.length !== want) return "";
    return keyOf(m[1], parts.map(num));
  }
  // How a key reads on a drawing: "W8X18", "HSS9X7X1/2".
  function label(k) {
    const p = String(k || "").split("|"), kind = p.shift();
    const frac = (n) => { n = +n; const w = Math.floor(n), f = n - w;
      if (!f) return String(w);
      for (const d of [2, 4, 8, 16, 32]) { const u = Math.round(f * d); if (Math.abs(u / d - f) < 1e-4) return (w ? w + "-" : "") + u + "/" + d; }
      return String(n); };
    return kind + p.map((n) => (kind === "HSS" || kind === "L" ? frac(n) : String(+n))).join("X");
  }

  // A take-off line's key, or "" when it is not a tagged shape (plate, bar, pipe, round tube …).
  function rowKey(r) {
    if (!r) return "";
    const ft = String(r.form_type || ""), size = String(r.size || "").trim();
    if (/^tube/i.test(ft)) {
      if (/round/i.test(ft)) return "";
      const ns = size.replace(/^HSS\s*/i, "").split(/\s*[xX×]\s*/).map(num);
      if (ns.length === 2 && /square/i.test(ft)) return keyOf("HSS", [ns[0], ns[0], ns[1]]);
      return ns.length === 3 ? keyOf("HSS", ns) : "";
    }
    if (/^(beam|channel|angle|tee)/i.test(ft) || /^(HSS|HP|MC|WT|W|S|M|C|L)\s*\d/i.test(size)) return tagKey(size.replace(/\s+/g, " ").replace(/ ?[xX×] ?/g, "X"));
    return "";
  }

  // Every tag in a page's text: { key: count }.
  function countTags(text) {
    const out = {};
    String(text || "").replace(/\s+/g, " ").replace(TAG, function (_, tag) {
      const k = tagKey(tag);
      if (k) out[k] = (out[k] || 0) + 1;
      return _;
    });
    return out;
  }

  // The sheet key the pages use (the same as drawings.html key() and takeoff-store sk()).
  const sheetKey = (s) => String(s == null ? "" : s).toUpperCase().replace(/[^A-Z0-9]/g, "");

  const api = { NUM, TAG, num, keyOf, tagKey, rowKey, label, countTags, sheetKey };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SizeKeys = api;
})(typeof window !== "undefined" ? window : this);
