// node server/billing/subscriptions.test.js
const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
process.env.FILE_STORE_DIR = process.env.FILE_STORE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mc-billing-'));
const B = require('./subscriptions');

// Stripe's bracketed form encoding
assert.strictEqual(B.formEncode({ a: 1, b: { c: 'x y', d: { e: 2 } }, n: null }), 'a=1&b%5Bc%5D=x%20y&b%5Bd%5D%5Be%5D=2');

// Access: trialing/active shop with no failed rep seat gets in; everything else is locked.
assert.deepStrictEqual(B.accessOf(null), { ok: false, reason: 'none' });
assert.strictEqual(B.accessOf({ shop: { status: 'trialing' }, reps: {} }).ok, true);
assert.strictEqual(B.accessOf({ shop: { status: 'active' }, reps: { 1: { status: 'trialing' }, 2: { status: 'canceled' } } }).ok, true);
assert.strictEqual(B.accessOf({ shop: { status: 'past_due' }, reps: {} }).reason, 'past_due');
assert.strictEqual(B.accessOf({ shop: { status: 'canceled' }, reps: {} }).ok, false);
assert.strictEqual(B.accessOf({ shop: { status: 'active' }, reps: { 9: { status: 'past_due' } } }).reason, 'rep_past_due');
assert.ok(/card/.test(B.paywallMessage('rep_unpaid')));
assert.ok(/ended/.test(B.paywallMessage('canceled')));

// Prices are what Mark set.
assert.strictEqual(B.PRICES.shop.unit_amount, 39900);
assert.strictEqual(B.PRICES.rep.unit_amount, 14900);
assert.strictEqual(B.TRIAL_DAYS, 30);

// Off without a key: nothing is locked.
delete process.env.STRIPE_SECRET_KEY;
assert.strictEqual(B.enabled(), false);
assert.strictEqual(B.shopAccess('4111484000009999999').ok, true);
process.env.STRIPE_SECRET_KEY = 'sk_test_x';
assert.strictEqual(B.enabled(), true);
assert.strictEqual(B.shopAccess('4111484000001622005').ok, true);   // Sentry: always exempt
assert.strictEqual(B.shopAccess('4111484000009999999').ok, false);  // unknown shop with billing on

// Paywall middleware: only when BILLING_PAYWALL=on, only tenant routes, never /api/billing.
function run(mw, req) { let code = 0, nexted = false; mw(Object.assign({ query: {}, body: {} }, req), { status(c) { code = c; return this; }, json() { return this; } }, () => { nexted = true; }); return nexted ? 'next' : code; }
const mw = B.paywall((p) => /^\/api\/(team|billing)/.test(p));
assert.strictEqual(run(mw, { path: '/api/team', query: { manufacturer_id: '4111484000009999999' } }), 'next');   // paywall off
process.env.BILLING_PAYWALL = 'on';
assert.strictEqual(run(mw, { path: '/api/team', query: { manufacturer_id: '4111484000009999999' } }), 402);
assert.strictEqual(run(mw, { path: '/api/billing', query: { manufacturer_id: '4111484000009999999' } }), 'next');
assert.strictEqual(run(mw, { path: '/api/team', query: { manufacturer_id: '4111484000005862006' } }), 'next');   // Viking exempt
assert.strictEqual(run(mw, { path: '/other', query: { manufacturer_id: '4111484000009999999' } }), 'next');
assert.strictEqual(run(mw, { path: '/api/team', tenant: { kind: 's', id: 'x@y.com' } }), 'next');
delete process.env.BILLING_PAYWALL;
delete process.env.STRIPE_SECRET_KEY;

console.log('subscriptions.test.js: all passed');

// Payment history lines: what each charge was for.
const inv = (kind, email, total) => ({ id: 'in_1', number: 'A-1', created: 100, status: 'paid', total,
  status_transitions: { paid_at: 200 }, subscription_details: { metadata: { kind, email } },
  lines: { data: [{ description: 'x', period: { start: 1, end: 2 } }] }, hosted_invoice_url: 'u', invoice_pdf: 'p' });
assert.strictEqual(B.invoiceOut(inv('shop', '', 39900)).what, 'Company plan');
assert.strictEqual(B.invoiceOut(inv('shop', '', 39900)).amount, 399);
assert.strictEqual(B.invoiceOut(inv('rep', 'jo@x.com', 14900)).what, 'Team member: jo@x.com');
assert.strictEqual(B.invoiceOut(inv('rep', 'jo@x.com', 14900)).date, 200);
console.log('invoice lines: all passed');

// pause / resume a seat: the form Stripe expects
assert.strictEqual(B.formEncode({ pause_collection: { behavior: 'void' } }), 'pause_collection%5Bbehavior%5D=void');
assert.strictEqual(B.formEncode({ pause_collection: '' }), 'pause_collection=');
console.log('pause encoding ok');
