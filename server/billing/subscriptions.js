// =============================================================================
//  billing/subscriptions.js — monthly subscription, per-rep seats and the paywall.
// -----------------------------------------------------------------------------
//  Pricing (Mark, 2026-11-29). Replaces the one-time $1 early-access charge:
//    Shop:  $0 for 30 days, then $399.00 / month. Covers the company and its admin.
//    Rep:   $0 for 30 days from the day they join, then $149.00 / month each.
//  The card is taken at sign-up ($0 today) and charged automatically when each trial ends.
//
//  How it fits together
//    SUBSCRIBE (Registration Form) → record saved → Zoho openUrl
//      <railway>/go/subscribe?reg=<Registration ID>          (replaces the buy.stripe.com Payment Link)
//    → we create a Stripe Checkout Session: subscription, shop price, 30-day trial, card required,
//      client_reference_id = registration ID → the customer enters a card, pays $0
//    → Stripe → POST /api/stripe/webhook checkout.session.completed (stripeWebhook.js marks the
//      registration Subscribed exactly as before, so the admin login is granted as before)
//      and hands the event to onEvent() here, which records customer + subscription.
//    → A rep Accepts their invite (team/invites.js) → startRepSeat(): a separate subscription for that
//      rep on the shop's Stripe customer, rep price, its own 30-day trial, charged to the card on file.
//      Separate subscriptions because Stripe keeps one trial per subscription, and each rep's 30
//      days start on their own join date.
//    → customer.subscription.* events keep the stored status current.
//
//  Paywall. A shop gets in while its own subscription is trialing or active and no rep seat is
//  past_due / unpaid. Otherwise every shop API call answers 402 and the page shows the paywall
//  (mc-token.js), which opens /takeoff/billing.html: update the card (Stripe billing portal) or
//  subscribe again.
//
//  Switches (Railway variables):
//    STRIPE_SECRET_KEY   sk_live_… / sk_test_…  Without it nothing here runs and nothing is locked.
//    BILLING_PAYWALL     "on" to lock shops that are not paid up. Anything else: record and report only.
//    BILLING_TEST_MFG    comma list of always-exempt ids to bill anyway (owner trying the real flow).
//    BILLING_EXEMPT_MFG  comma list of manufacturer ids that never pay (own company, test sandbox,
//                        Material Compass admin). Sentry Metal and Viking Mfg are always exempt.
//
//  Records live on the Railway volume (billing.json), not in Zoho: no Zoho fields to add, no Zoho
//  calls on the hot path. Stripe stays the source of truth; the file is its last known state.
// =============================================================================
const axios = require('axios');
const filestore = require('../filestore');

const STORE = 'billing.json';
const TRIAL_DAYS = 30;
const PRICES = {
  shop: { lookup_key: 'mc_shop_monthly_399', unit_amount: 39900, nickname: 'Material Compass, per company, monthly' },
  rep: { lookup_key: 'mc_rep_monthly_149', unit_amount: 14900, nickname: 'Material Compass, per representative, monthly' },
};
const PRODUCT_NAME = 'Material Compass';
const OK_STATUS = ['trialing', 'active'];
const BAD_REP_STATUS = ['past_due', 'unpaid'];
const ALWAYS_EXEMPT = ['4111484000001622005', '4111484000005862006'];   // Sentry Metal, Viking Mfg (sandbox)
const REG_REPORT = 'All_Registrations';
const MFG_REPORT = 'Customer_Entry_Report';

const s = (v) => (v == null ? '' : String(v)).trim();
const lc = (v) => s(v).toLowerCase();
const key = () => process.env.STRIPE_SECRET_KEY || '';
const enabled = () => /^(sk|rk)_(live|test)_/.test(key());
const paywallOn = () => enabled() && lc(process.env.BILLING_PAYWALL) === 'on';
// BILLING_TEST_MFG: comma list of ids billed even though they are always exempt, so the owner can try
// the real flow on their own company (Mark, 2026-12-10: Sentry). Cancel before the 30 free days end = $0.
const listOf = (v) => s(v).split(',').map(s).filter(Boolean);
const exempt = (mfg) => listOf(process.env.BILLING_TEST_MFG).indexOf(s(mfg)) < 0 &&
  ALWAYS_EXEMPT.concat(listOf(process.env.BILLING_EXEMPT_MFG)).indexOf(s(mfg)) > -1;
const publicBase = (req) => process.env.PUBLIC_BASE_URL || ('https://' + req.get('host'));

// ---------- pure helpers (tested) ------------------------------------------------------------
// Stripe takes application/x-www-form-urlencoded with bracketed keys: a[b][0][c]=v.
function formEncode(obj, prefix, out) {
  out = out || [];
  Object.keys(obj).forEach((k) => {
    const v = obj[k];
    const name = prefix ? prefix + '[' + k + ']' : k;
    if (v == null) return;
    if (typeof v === 'object') formEncode(v, name, out);
    else out.push(encodeURIComponent(name) + '=' + encodeURIComponent(String(v)));
  });
  return out.join('&');
}
// What the store knows about one shop -> { ok, reason, ... }
function accessOf(acct) {
  if (!acct || !acct.shop) return { ok: false, reason: 'none' };
  if (OK_STATUS.indexOf(acct.shop.status) < 0) return { ok: false, reason: acct.shop.status || 'none' };
  const reps = acct.reps || {};
  const bad = Object.keys(reps).filter((id) => BAD_REP_STATUS.indexOf(reps[id].status) > -1);
  if (bad.length) return { ok: false, reason: 'rep_' + reps[bad[0]].status, reps: bad };
  return { ok: true, reason: acct.shop.status };
}
// One subscription object from Stripe -> what we keep.
function subOut(sub) {
  return { id: s(sub.id), status: s(sub.status), trial_end: sub.trial_end || null,
    period_end: sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end) || null,
    cancel_at_period_end: !!sub.cancel_at_period_end, cancel_at: shopEnd(sub),
    // Paused by the shop (team page): Stripe keeps the subscription but voids its invoices.
    paused: !!(sub.pause_collection && sub.pause_collection.behavior) };
}
// Paywall text for a reason from accessOf().
function paywallMessage(reason) {
  if (reason === 'none') return 'Your company does not have an active Material Compass subscription. Start it to keep going.';
  if (reason === 'past_due' || reason === 'unpaid' || /^rep_/.test(reason)) return 'Your last Material Compass payment did not go through. Update your card to keep going.';
  if (reason === 'canceled' || reason === 'incomplete_expired') return 'Your Material Compass subscription has ended. Subscribe again to keep going.';
  return 'Your Material Compass subscription needs attention before you can keep going.';
}

// ---------- store ----------------------------------------------------------------------------
//  { customers: { cus_…: { email, reg, mfg, shop: subOut, reps: { <rep id>: subOut + {email} }, used_rep_trials: [rep ids] } },
//    mfg: { <mfg id>: cus_… }, reg: { <reg id>: cus_… } }
function load() {
  const d = filestore.readJson(STORE, null) || {};
  d.customers = d.customers || {}; d.mfg = d.mfg || {}; d.reg = d.reg || {};
  return d;
}
function save(d) { filestore.writeJson(STORE, d); }
function acctOfMfg(d, mfg) { const c = d.mfg[s(mfg)]; return c ? d.customers[c] : null; }

// ---------- Stripe -------------------------------------------------------------------------
async function stripe(method, path, params) {
  const r = await axios({
    method, url: 'https://api.stripe.com/v1' + path + (method === 'get' && params ? '?' + formEncode(params) : ''),
    data: method === 'get' || !params ? undefined : formEncode(params),
    headers: { Authorization: 'Bearer ' + key(), 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20' },
    timeout: 20000,
  });
  return r.data;
}
// The two prices, found by lookup key, made on first use (so nothing has to be set up by hand).
let priceCache = null;
async function prices() {
  if (priceCache) return priceCache;
  const found = await stripe('get', '/prices', { 'lookup_keys[0]': PRICES.shop.lookup_key, 'lookup_keys[1]': PRICES.rep.lookup_key, active: 'true' });
  const by = {};
  (found.data || []).forEach((p) => { by[p.lookup_key] = p.id; });
  let product = null;
  for (const k of Object.keys(PRICES)) {
    const P = PRICES[k];
    if (by[P.lookup_key]) continue;
    if (!product) {
      const list = await stripe('get', '/products/search', { query: "name:'" + PRODUCT_NAME + "' AND active:'true'" }).catch(() => ({ data: [] }));
      product = (list.data && list.data[0] && list.data[0].id) || (await stripe('post', '/products', { name: PRODUCT_NAME })).id;
    }
    const p = await stripe('post', '/prices', { product, currency: 'usd', unit_amount: P.unit_amount, nickname: P.nickname,
      lookup_key: P.lookup_key, recurring: { interval: 'month' } });
    by[P.lookup_key] = p.id;
    console.log('[billing] made Stripe price ' + P.lookup_key + ' = ' + p.id);
  }
  priceCache = { shop: by[PRICES.shop.lookup_key], rep: by[PRICES.rep.lookup_key] };
  return priceCache;
}
async function checkoutSession(o) {
  const pr = await prices();
  const sd = { metadata: Object.assign({ kind: 'shop' }, o.metadata || {}) };
  if (o.trial) {
    sd.trial_period_days = TRIAL_DAYS;
    // A trial that somehow has no card at the end cancels instead of running unpaid.
    sd.trial_settings = { end_behavior: { missing_payment_method: 'cancel' } };
  }
  const params = { mode: 'subscription', 'line_items[0][price]': pr.shop, 'line_items[0][quantity]': 1,
    payment_method_collection: 'always', subscription_data: sd, success_url: o.success_url, cancel_url: o.cancel_url,
    metadata: Object.assign({ kind: 'shop' }, o.metadata || {}) };
  if (o.client_reference_id) params.client_reference_id = o.client_reference_id;
  if (o.customer) params.customer = o.customer; else if (o.email) params.customer_email = o.email;
  return stripe('post', '/checkout/sessions', params);
}

// ---------- events from the webhook --------------------------------------------------------
async function onEvent(ev, zoho) {
  if (!enabled() || !ev || !ev.data || !ev.data.object) return;
  const o = ev.data.object;
  const d = load();
  if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.customer) {
    const cus = s(o.customer);
    const a = d.customers[cus] = d.customers[cus] || { reps: {}, used_rep_trials: [] };
    a.email = lc((o.customer_details && o.customer_details.email) || o.customer_email || a.email);
    const reg = s(o.client_reference_id), mfg = s(o.metadata && o.metadata.mfg);
    if (/^\d{12,25}$/.test(reg)) { a.reg = reg; d.reg[reg] = cus; }
    if (/^\d{12,25}$/.test(mfg)) { a.mfg = mfg; d.mfg[mfg] = cus; }
    if (o.subscription) {
      const sub = await stripe('get', '/subscriptions/' + o.subscription);
      a.shop = subOut(sub);
      // Make the card from checkout the customer's default, so rep seats can be charged to it.
      if (sub.default_payment_method) {
        await stripe('post', '/customers/' + cus, { invoice_settings: { default_payment_method: sub.default_payment_method } })
          .catch((e) => console.error('[billing] could not set default card on ' + cus + ': ' + errText(e)));
      }
    }
    if (!a.mfg && zoho) await linkMfg(d, cus, zoho);
    save(d);
    console.log('[billing] shop subscription ' + (a.shop && a.shop.id) + ' ' + (a.shop && a.shop.status) + ' for ' + cus + (a.mfg ? ' mfg ' + a.mfg : '') + (a.reg ? ' reg ' + a.reg : ''));
    return;
  }
  if (/^customer\.subscription\.(created|updated|deleted|paused|resumed|trial_will_end)$/.test(ev.type)) {
    const cus = s(o.customer);
    const a = d.customers[cus] = d.customers[cus] || { reps: {}, used_rep_trials: [] };
    const md = o.metadata || {};
    let shopChanged = false;
    if (md.kind === 'rep' && md.rep) {
      a.reps[md.rep] = Object.assign({ email: s(md.email) }, a.reps[md.rep] || {}, subOut(o));
    } else if (!a.shop || a.shop.id === s(o.id) || OK_STATUS.indexOf(o.status) > -1) {
      a.shop = subOut(o);                // a resubscribe replaces an ended shop subscription
      shopChanged = true;
    }
    save(d);
    console.log('[billing] ' + ev.type + ' ' + o.id + ' -> ' + o.status + ' (' + (md.kind || 'shop') + (md.rep ? ' rep ' + md.rep : '') + ', ' + cus + ')');
    if (shopChanged) await followShop(d, a, o);
  }
}
// The admin cancels the company plan (Stripe portal) → the rep seats end with it, the same day.
// Cancel "at period end" sets cancel_at on each seat to the company plan's last day; Don't cancel
// (resume) clears it; the plan actually ending cancels whatever seats are left.
function shopEnd(o) {
  if (o.cancel_at) return o.cancel_at;
  if (!o.cancel_at_period_end) return null;
  return o.current_period_end || o.trial_end ||
    (o.items && o.items.data && o.items.data[0] && o.items.data[0].current_period_end) || null;
}
async function followShop(d, a, o) {
  const ended = ['canceled', 'incomplete_expired'].indexOf(o.status) > -1;
  const end = ended ? null : shopEnd(o);
  let changed = false;
  for (const id of Object.keys(a.reps)) {
    const seat = a.reps[id];
    if (['canceled', 'incomplete_expired'].indexOf(seat.status) > -1) continue;
    try {
      let sub = null;
      if (ended) sub = await stripe('delete', '/subscriptions/' + seat.id);
      else if (end && seat.cancel_at !== end) sub = await stripe('post', '/subscriptions/' + seat.id, { cancel_at: end });
      else if (!end && seat.cancel_at) sub = await stripe('post', '/subscriptions/' + seat.id, { cancel_at: '' });
      if (sub) {
        a.reps[id] = Object.assign({}, seat, subOut(sub));
        changed = true;
        console.log('[billing] rep seat ' + seat.id + (ended ? ' cancelled' : end ? ' ends with the company plan ' + new Date(end * 1000).toISOString().slice(0, 10) : ' resumed') + ' (rep ' + id + ')');
      }
    } catch (e) { console.error('[billing] could not follow the company plan on rep seat ' + seat.id + ': ' + errText(e)); }
  }
  if (changed) save(d);
}
const errText = (e) => (e && e.response ? JSON.stringify(e.response.data).slice(0, 300) : (e && e.message) || String(e));

// Which shop a Stripe customer is: the Registration's company, found by the admin email on the
// Customer_Entry record (Email, or one of Account_User_Email).
async function linkMfg(d, cus, zoho) {
  const a = d.customers[cus];
  if (!a || !a.email) return null;
  try {
    const crit = '(Email == "' + a.email.replace(/"/g, '') + '" || Account_User_Email.contains("' + a.email.replace(/"/g, '') + '"))';
    const r = await axios.get(zoho.base() + '/report/' + MFG_REPORT, Object.assign({ params: { criteria: crit, max_records: 200 } }, await zoho.hdr()));
    const rows = (r.data && r.data.data) || [];
    if (rows.length === 1) { a.mfg = s(rows[0].ID); d.mfg[a.mfg] = cus; return a.mfg; }
    if (rows.length > 1) console.error('[billing] ' + a.email + ' matches ' + rows.length + ' companies; link ' + cus + ' by hand (billing.json mfg)');
  } catch (e) {
    if (!(e.response && /9220|9280|3100/.test(JSON.stringify(e.response.data || '')))) console.error('[billing] linking ' + cus + ' failed: ' + errText(e));
  }
  return null;
}

// ---------- rep seats ----------------------------------------------------------------------
// Called when a rep accepts their invite. Never throws: a billing hiccup must not block the join;
// it is logged loudly and shows on the billing page as a rep with no seat.
async function startRepSeat(mfg, rep, zoho) {
  if (!enabled() || exempt(mfg)) return { skipped: true };
  try {
    const d = load();
    let a = acctOfMfg(d, mfg);
    if (!a) {
      // A shop that registered before its Customer_Entry could be matched: try once more now.
      for (const cus of Object.keys(d.customers)) { if (!d.customers[cus].mfg) await linkMfg(d, cus, zoho); }
      a = acctOfMfg(d, mfg);
      save(d);
    }
    if (!a) { console.error('[billing] rep ' + rep.id + ' joined mfg ' + mfg + ' but the shop has no Stripe customer; no seat charged'); return { error: 'no_customer' }; }
    const cus = d.mfg[s(mfg)];
    // No new seats on a company plan that has ended; one that is scheduled to end takes the seat with it.
    if (!a.shop || ['canceled', 'incomplete_expired'].indexOf(a.shop.status) > -1) { console.warn('[billing] rep ' + rep.id + ' joined mfg ' + mfg + ' whose plan is ' + (a.shop && a.shop.status) + '; no seat started'); return { skipped: 'shop_not_active' }; }
    const cur = a.reps[rep.id];
    if (cur && OK_STATUS.concat(BAD_REP_STATUS).indexOf(cur.status) > -1) return { exists: true };
    const pr = await prices();
    const params = { customer: cus, 'items[0][price]': pr.rep, 'items[0][quantity]': 1,
      metadata: { kind: 'rep', rep: rep.id, mfg: s(mfg), email: lc(rep.email) }, off_session: 'true',
      description: 'Representative seat: ' + lc(rep.email) };
    // 30 free days once per person: a rep cancelled and re-invited pays from day one.
    const used = (a.used_rep_trials || []).indexOf(rep.id) > -1 || (a.used_rep_trials || []).indexOf(lc(rep.email)) > -1;
    if (!used) params.trial_period_days = TRIAL_DAYS;
    if (a.shop.cancel_at) params.cancel_at = a.shop.cancel_at;
    const sub = await stripe('post', '/subscriptions', params);
    a.reps[rep.id] = Object.assign({ email: lc(rep.email) }, subOut(sub));
    a.used_rep_trials = (a.used_rep_trials || []).concat([rep.id, lc(rep.email)]);
    save(d);
    console.log('[billing] rep seat ' + sub.id + ' ' + sub.status + ' for rep ' + rep.id + ' (mfg ' + mfg + ')');
    return { ok: true, id: sub.id };
  } catch (e) {
    console.error('[billing] could not start rep seat for ' + rep.id + ' (mfg ' + mfg + '): ' + errText(e));
    return { error: 'stripe' };
  }
}
// The team page calls this with the shop's reps: a seat whose rep no longer takes a seat
// (cancelled, deleted from the platform) is cancelled, so the shop stops paying for it.
async function reconcileReps(mfg, reps, takesSeat, isPaused) {
  if (!enabled() || exempt(mfg)) return;
  const d = load();
  const a = acctOfMfg(d, mfg);
  if (!a) return;
  const byId = {};
  reps.forEach((r) => { byId[s(r.ID)] = r; });
  let changed = false;
  for (const id of Object.keys(a.reps)) {
    const seat = a.reps[id];
    if (['canceled', 'incomplete_expired'].indexOf(seat.status) > -1) continue;
    const r = byId[id];
    if (r && takesSeat(r)) {
      // Paused or resumed in the Zoho Representatives form: bring the seat in line.
      if (isPaused && !!isPaused(r) !== !!seat.paused) {
        try {
          const sub = await stripe('post', '/subscriptions/' + seat.id, isPaused(r) ? { pause_collection: { behavior: 'void' } } : { pause_collection: '' });
          a.reps[id] = Object.assign({}, seat, subOut(sub)); changed = true;
        } catch (e) { console.error('[billing] could not follow pause on rep seat ' + seat.id + ': ' + errText(e)); }
      }
      continue;
    }
    try {
      const sub = await stripe('delete', '/subscriptions/' + seat.id);
      a.reps[id] = Object.assign({}, seat, subOut(sub));
      changed = true;
      console.log('[billing] cancelled rep seat ' + seat.id + ' (rep ' + id + ' left the team, mfg ' + mfg + ')');
    } catch (e) { console.error('[billing] could not cancel rep seat ' + seat.id + ': ' + errText(e)); }
  }
  if (changed) save(d);
}

// ---------- one rep's seat, from the team page (Mark, 2026-12-09) -------------------------------
// A PAUSED rep is not billed: pause_collection "void" keeps the subscription (and its trial dates)
// but every invoice it would raise is voided. Resume clears it. REMOVE ends the seat now (no
// refund of the current month, no further charges). Re-inviting someone never gives a second
// free month (used_rep_trials, startRepSeat). Never throws; returns { ok } / { skipped } / { error }.
const LIVE = (seat) => seat && ['canceled', 'incomplete_expired'].indexOf(seat.status) < 0;
async function setRepSeatPaused(mfg, repId, paused) {
  if (!enabled() || exempt(mfg)) return { skipped: true };
  const d = load(), a = acctOfMfg(d, mfg), seat = a && a.reps[s(repId)];
  if (!LIVE(seat)) return { skipped: 'no_seat' };
  if (!!seat.paused === !!paused) return { ok: true };
  try {
    const sub = await stripe('post', '/subscriptions/' + seat.id, paused ? { pause_collection: { behavior: 'void' } } : { pause_collection: '' });
    a.reps[s(repId)] = Object.assign({}, seat, subOut(sub));
    save(d);
    console.log('[billing] rep seat ' + seat.id + (paused ? ' paused' : ' resumed') + ' (rep ' + repId + ', mfg ' + mfg + ')');
    return { ok: true };
  } catch (e) { console.error('[billing] could not ' + (paused ? 'pause' : 'resume') + ' rep seat ' + seat.id + ': ' + errText(e)); return { error: 'stripe' }; }
}
async function endRepSeat(mfg, repId) {
  if (!enabled() || exempt(mfg)) return { skipped: true };
  const d = load(), a = acctOfMfg(d, mfg), seat = a && a.reps[s(repId)];
  if (!LIVE(seat)) return { skipped: 'no_seat' };
  try {
    const sub = await stripe('delete', '/subscriptions/' + seat.id);
    a.reps[s(repId)] = Object.assign({}, seat, subOut(sub));
    save(d);
    console.log('[billing] rep seat ' + seat.id + ' ended (rep ' + repId + ' removed, mfg ' + mfg + ')');
    return { ok: true };
  } catch (e) { console.error('[billing] could not end rep seat ' + seat.id + ': ' + errText(e)); return { error: 'stripe' }; }
}
// What the team page shows per person: { <rep id>: { status, trial_end, paused, price } }.
function seatsOf(mfg) {
  if (!enabled() || exempt(mfg)) return {};
  const a = acctOfMfg(load(), mfg), out = {};
  if (!a) return out;
  Object.keys(a.reps).forEach((id) => { const r = a.reps[id]; if (LIVE(r)) out[id] = { status: r.status, trial_end: r.trial_end, paused: !!r.paused }; });
  return out;
}

// ---------- payment history ------------------------------------------------------------------
// One line per charge for the Billing page: date, what it was for, amount, paid or not, and
// Stripe's own invoice page and PDF. $0 invoices (a free period starting) are left out.
function invoiceOut(inv) {
  const md = (inv.subscription_details && inv.subscription_details.metadata) || {};
  const line = inv.lines && inv.lines.data && inv.lines.data[0];
  const what = md.kind === 'rep' ? 'Team member: ' + (md.email || 'representative')
    : md.kind === 'shop' ? 'Company plan' : s(inv.description) || s(line && line.description) || 'Material Compass';
  const p = line && line.period;
  return { id: s(inv.id), number: s(inv.number), date: inv.status_transitions && inv.status_transitions.paid_at || inv.created,
    what, amount: (inv.total || 0) / 100, status: s(inv.status), period_start: p && p.start, period_end: p && p.end,
    url: s(inv.hosted_invoice_url), pdf: s(inv.invoice_pdf) };
}
async function listInvoices(cus) {
  const r = await stripe('get', '/invoices', { customer: cus, limit: 50 });
  return (r.data || []).filter((i) => i.status !== 'draft' && (i.total || 0) !== 0).map(invoiceOut);
}

// ---------- paywall --------------------------------------------------------------------------
// Shop API calls that stay open while locked: the billing page itself, and the invite join (an
// invitee has no shop token; their seat is charged to the shop).
const OPEN = [/^\/api\/billing(\/|$)/, /^\/api\/team\/join$/];
function shopAccess(mfg) {
  if (!enabled() || !s(mfg) || exempt(mfg)) return { ok: true, reason: 'exempt' };
  return accessOf(acctOfMfg(load(), mfg));
}
function paywall(isTenantRoute) {
  return function (req, res, next) {
    if (!paywallOn() || !isTenantRoute(req.path) || OPEN.some((re) => re.test(req.path))) return next();
    const t = req.tenant;
    if (t && t.kind !== 'm') return next();                      // suppliers and quote links do not pay
    const q = req.query || {}, b = (req.body && typeof req.body === 'object') ? req.body : {};
    const mfg = s((t && t.id) || q.manufacturer_id || b.manufacturer_id || q.manufacture || b.manufacture || q.Manufacture_ID || b.Manufacture_ID || q.mfg_id || b.mfg_id);
    if (!mfg) return next();
    const acc = shopAccess(mfg);
    if (acc.ok) return next();
    res.status(402).json({ ok: false, paywall: true, reason: acc.reason, error: paywallMessage(acc.reason),
      billing_url: '/takeoff/billing.html?manufacturer_id=' + encodeURIComponent(mfg) });
  };
}

// ---------- routes ---------------------------------------------------------------------------
function registerBilling(app, deps) {
  const { getAccessToken, creatorApiBase, zohoHeaders } = deps;
  const zoho = { base: () => creatorApiBase(), hdr: async () => ({ headers: zohoHeaders(await getAccessToken()) }) };
  const notReady = (res) => res.status(503).json({ ok: false, error: 'Subscriptions are not switched on yet. Please contact admin@materialcompass.us.' });
  const shopOf = (req) => {
    if (req.tenant && req.tenant.kind === 'm') return s(req.tenant.id);
    const b = (req.body && typeof req.body === 'object') ? req.body : {};
    return s((req.query && req.query.manufacturer_id) || b.manufacturer_id);
  };
  const fail = (res, e) => { console.error('[billing] ' + errText(e)); res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' }); };

  // Registration → Stripe checkout. Zoho opens this in the parent window after the Registration
  // record saves: openUrl("<railway>/go/subscribe?reg=" + input.ID, "parent window").
  app.get('/go/subscribe', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const reg = s(req.query.reg);
    if (!enabled()) return res.status(503).send('Subscriptions are not switched on yet. Please contact admin@materialcompass.us.');
    if (!/^\d{12,25}$/.test(reg)) return res.status(400).send('This link is not complete. Please register again from Material Compass.');
    try {
      const r = await axios.get(zoho.base() + '/report/' + REG_REPORT + '/' + reg, await zoho.hdr()).catch(() => null);
      const rec = r && r.data && r.data.data;
      if (!rec || !rec.ID) return res.status(404).send('We could not find this registration. Please register again.');
      if (s(rec.Profile_Status)) return res.redirect(303, publicBase(req) + '/takeoff/welcome.html');   // already subscribed
      const d = load();
      const s1 = await checkoutSession({
        trial: true, client_reference_id: reg, email: lc(rec.Admin_Email) || undefined,
        customer: d.reg[reg] || undefined, metadata: { reg },
        success_url: publicBase(req) + '/takeoff/welcome.html',
        cancel_url: 'https://customer.materialcompassportal.com',
      });
      res.redirect(303, s1.url);
    } catch (e) {
      console.error('[billing] /go/subscribe ' + reg + ': ' + errText(e));
      res.status(502).send('We could not open the payment page. Please try again in a minute.');
    }
  });

  // The shop's plan, for billing.html and the team page.
  app.get('/api/billing', async (req, res) => {
    const mfg = shopOf(req);
    if (!/^\d{6,25}$/.test(mfg)) return res.status(400).json({ ok: false, error: 'Open this page from Material Compass.' });
    if (!enabled()) return res.json({ ok: true, enabled: false });
    if (exempt(mfg)) return res.json({ ok: true, enabled: true, exempt: true, access: { ok: true } });
    const d = load();
    let a = acctOfMfg(d, mfg);
    if (!a) {
      for (const cus of Object.keys(d.customers)) { if (!d.customers[cus].mfg) await linkMfg(d, cus, zoho); }
      a = acctOfMfg(d, mfg);
      if (a) save(d);
    }
    let invoices = [];
    if (a) {
      try { invoices = await listInvoices(d.mfg[mfg]); }
      catch (e) { invoices = null; console.error('[billing] invoices for ' + mfg + ': ' + errText(e)); }
    }
    const reps = a ? Object.keys(a.reps).map((id) => Object.assign({ rep_id: id }, a.reps[id])).filter((r) => r.status !== 'canceled' && r.status !== 'incomplete_expired') : [];
    res.json({ ok: true, enabled: true, paywall: paywallOn(), access: accessOf(a), message: accessOf(a).ok ? '' : paywallMessage(accessOf(a).reason),
      prices: { shop: PRICES.shop.unit_amount / 100, rep: PRICES.rep.unit_amount / 100, trial_days: TRIAL_DAYS },
      shop: a ? a.shop : null, reps, has_customer: !!a, invoices });
  });

  // Update card / see invoices / cancel: Stripe's hosted billing portal.
  app.post('/api/billing/portal', async (req, res) => {
    const mfg = shopOf(req);
    if (!/^\d{6,25}$/.test(mfg)) return res.status(400).json({ ok: false, error: 'Open this page from Material Compass.' });
    if (!enabled()) return notReady(res);
    const cus = load().mfg[mfg];
    if (!cus) return res.status(404).json({ ok: false, error: 'No subscription is on file for your company yet. Use Subscribe.' });
    try {
      const p = await stripe('post', '/billing_portal/sessions', { customer: cus, return_url: publicBase(req) + '/takeoff/billing.html?manufacturer_id=' + encodeURIComponent(mfg) });
      res.json({ ok: true, url: p.url });
    } catch (e) { fail(res, e); }
  });

  // Subscribe (again) from the paywall: a shop whose subscription ended, or one that never had one.
  // The 30 free days are for a first subscription only.
  app.post('/api/billing/checkout', async (req, res) => {
    const mfg = shopOf(req);
    if (!/^\d{6,25}$/.test(mfg)) return res.status(400).json({ ok: false, error: 'Open this page from Material Compass.' });
    if (!enabled()) return notReady(res);
    try {
      const d = load();
      const a = acctOfMfg(d, mfg);
      if (a && a.shop && OK_STATUS.indexOf(a.shop.status) > -1) return res.status(409).json({ ok: false, error: 'Your subscription is already active. Use Manage billing to change your card.' });
      let email = '';
      if (!a) {
        const r = await axios.get(zoho.base() + '/report/' + MFG_REPORT + '/' + mfg, await zoho.hdr()).catch(() => null);
        email = lc(r && r.data && r.data.data && r.data.data.Email);
      }
      const back = publicBase(req) + '/takeoff/billing.html?manufacturer_id=' + encodeURIComponent(mfg);
      const s1 = await checkoutSession({ trial: !a, customer: a ? d.mfg[mfg] : undefined, email: email || undefined,
        metadata: { mfg }, success_url: back + '&done=1', cancel_url: back });
      res.json({ ok: true, url: s1.url });
    } catch (e) { fail(res, e); }
  });
}

module.exports = { registerBilling, exempt, listInvoices, invoiceOut, onEvent, startRepSeat, reconcileReps, setRepSeatPaused, endRepSeat, seatsOf, paywall, shopAccess,
  formEncode, accessOf, subOut, paywallMessage, enabled, PRICES, TRIAL_DAYS };
