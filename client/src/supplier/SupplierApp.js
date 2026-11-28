import React, { useEffect, useState, useCallback } from 'react';
import './supplier.css';
import QuotesView from './QuotesView';
import ProfileView from './ProfileView';
import StockView from './StockView';
import QuoteDetailView from './QuoteDetailView';
import ManufacturersView, { DecisionButtons } from './ManufacturersView';
import { useConfirm } from './ConfirmDialog';
import SetupGuide from './SetupGuide';
import SupplierTour, { TOUR_DONE_KEY } from './SupplierTour';

// Off-Zoho supplier platform — v1. Embedded in the Zoho portal, which passes the
// logged-in email as ?email=. All data comes from Railway (/api/supplier/*), which
// reads/writes Zoho behind the scenes. When auth later moves to Supabase, only the
// identity source changes; this UI does not.
const BUILD_TAG = 'supplier-2026-11-28-tour';

function getEmail() {
  const p = new URLSearchParams(window.location.search);
  return p.get('email') || p.get('User') || p.get('user') || '';
}

const TIER = {
  exact:    { label: 'Exact match',    cls: 'tier-exact' },
  strong:   { label: 'Strong match',   cls: 'tier-strong' },
  spec:     { label: 'Type + end',     cls: 'tier-spec' },
  category: { label: 'Category match', cls: 'tier-category' },
};

function MatchCard({ m, grouped, onQuote }) {
  const t = TIER[m.match_level] || { label: m.match_level, cls: 'tier-category' };
  let title, detail;
  if (m.material) {
    // RFQs_Sent returns lookups as IDs, so prefer the readable description line.
    const x = m.material;
    const names = [x.form, x.material, x.spec].filter(s => s && !/^\d{10,}$/.test(String(s)));
    title = m.description || names.join(' · ') || 'Material';
    detail = m.description ? '' : (x.spec || '');
  } else {
    const f = m.fitting || {};
    title = [f.type, f.make].filter(Boolean).join(' — ') || 'Fitting';
    detail = [f.end, f.connection, f.specification].filter(Boolean).join(' · ');
  }
  const p = m.project;
  const projectLabel = p
    ? [p.quote_number, p.client].filter(Boolean).join(' · ')
    : (m.project_name || '');
  return (
    <div className="match-card">
      <div className="match-main">
        <div className="match-desc">{title}</div>
        <div className="match-spec">{detail}</div>
        <div className="match-meta">
          {m.qty != null && <span className="chip">Qty {m.qty}</span>}
          {!grouped && projectLabel && <span className="chip">{projectLabel}</span>}
          {!grouped && p && p.status && <span className="chip chip-status">{p.status}</span>}
          {!grouped && p && p.due_date && <span className="chip">Due {p.due_date}</span>}
        </div>
      </div>
      <div className="match-side">
        <span className={'tier ' + t.cls}>{t.label}</span>
        <button className="btn-quote" type="button" onClick={() => onQuote && onQuote(m.quote_id)} disabled={!onQuote} title={onQuote ? 'Open the full quote' : ''}>
          Quote
        </button>
      </div>
    </div>
  );
}

export default function SupplierApp() {
  const [email] = useState(getEmail);
  const [view, setView] = useState('dashboard');
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const [openQuotes, setOpenQuotes] = useState({});
  const [detailQuote, setDetailQuote] = useState(null);
  // Who is signed in: the company's admin (full portal) or one of its sales reps (quotes only).
  const [me, setMe] = useState(null);
  useEffect(() => {
    if (!email) { setMe({ role: 'admin' }); return; }
    fetch('/api/supplier/me?email=' + encodeURIComponent(email))
      .then(r => r.json()).then(j => setMe(j && j.ok ? j : { role: 'admin' }))
      .catch(() => setMe({ role: 'admin' }));
  }, [email]);
  const isRep = !!(me && me.role === 'rep');
  // Guided tour (admins only): offered once per browser on the first visit, then from the header.
  const [tour, setTour] = useState(null);   // step index, or null when closed
  const closeTour = useCallback(() => {
    setTour(null);
    try { localStorage.setItem(TOUR_DONE_KEY(email), '1'); } catch (e) { /* private window */ }
  }, [email]);
  useEffect(() => {
    if (!me || me.role === 'rep' || !email) return;
    let seen = false;
    try { seen = localStorage.getItem(TOUR_DONE_KEY(email)) === '1'; } catch (e) { seen = true; }
    if (!seen) setTour(0);
  }, [me, email]);
  const openDetail = (quoteId) => { if (quoteId) { setDetailQuote(quoteId); setView('quote-detail'); } };

  const load = useCallback(async () => {
    if (!email) { setState({ status: 'no-email', data: null, error: null }); return; }
    setState(s => ({ ...s, status: 'loading' }));
    try {
      const r = await fetch('/api/supplier/me/dashboard?email=' + encodeURIComponent(email));
      const j = await r.json();
      if (!r.ok || !j.ok) { setState({ status: 'error', data: null, error: j.error || ('HTTP ' + r.status) }); return; }
      setState({ status: 'ready', data: j, error: null });
    } catch (e) {
      setState({ status: 'error', data: null, error: String(e.message || e) });
    }
  }, [email]);

  // Manufacturer matches — loaded once here because three places use them: the nav badge,
  // the dashboard alert and the Manufacturers tab.
  const [mfgs, setMfgs] = useState({ status: 'loading', data: null, error: null });
  const [mfgBusy, setMfgBusy] = useState(null);
  const [mfgError, setMfgError] = useState(null);
  const [confirmDialog, confirm] = useConfirm();
  const loadMfgs = useCallback(async () => {
    if (!email) return;
    setMfgs(s => ({ ...s, status: 'loading' }));
    try {
      const r = await fetch('/api/supplier/me/manufacturers?email=' + encodeURIComponent(email));
      const j = await r.json();
      if (!r.ok || !j.ok) { setMfgs({ status: 'error', data: null, error: j.error || ('HTTP ' + r.status) }); return; }
      setMfgs({ status: 'ready', data: j, error: null });
    } catch (e) {
      setMfgs({ status: 'error', data: null, error: String(e.message || e) });
    }
  }, [email]);
  const decideMfg = async (m, accept) => {
    if (!accept) {
      const stopping = m.status === 'active' || m.status === 'waiting';
      const ok = await confirm(stopping ? {
        title: 'Stop receiving quotes from ' + m.company_name + '?',
        message: 'You won’t get their quote requests anymore. You can turn this back on any time from the Manufacturers tab.',
        confirmLabel: 'Stop receiving', cancelLabel: 'Keep receiving', danger: true,
      } : {
        title: 'Decline ' + m.company_name + '?',
        message: 'They won’t be able to send you quote requests. You can accept them later from the Manufacturers tab.',
        confirmLabel: 'Decline', danger: true,
      });
      if (!ok) return;
    }
    setMfgBusy(m.id); setMfgError(null);
    try {
      const r = await fetch('/api/supplier/me/manufacturers/' + m.id + '/decision?email=' + encodeURIComponent(email), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accept }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) setMfgError((j.error || ('HTTP ' + r.status)) + (j.message ? ' (' + j.message + ')' : ''));
    } catch (e) {
      setMfgError(String(e.message || e));
    }
    setMfgBusy(null);
    loadMfgs();
  };
  // JSON call for the Manufacturers editor; throws the server's own message on failure.
  const mfgApi = async (method, path, body) => {
    const r = await fetch(path + (path.includes('?') ? '&' : '?') + 'email=' + encodeURIComponent(email), {
      method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error((j.error || ('HTTP ' + r.status)) + (j.message ? ' (' + j.message + ')' : ''));
    return j;
  };
  const pendingMfgs = ((mfgs.data && mfgs.data.manufacturers) || []).filter(m => m.status === 'pending');

  // The dashboard and manufacturer list are the admin's; a sales rep never loads them.
  useEffect(() => { if (me && me.role !== 'rep') load(); }, [me, load]);
  useEffect(() => { if (me && me.role !== 'rep') loadMfgs(); }, [me, loadMfgs]);
  useEffect(() => { document.title = 'Material Compass · Supplier'; }, []);

  const d = state.data;
  const fittings = (d && d.matches && d.matches.fittings) || [];
  const structural = (d && d.matches && d.matches.structural) || [];
  // Group structural matches by quote number so one job's many lines collapse together.
  const itemNo = m => {
    const fromDesc = (String(m.description || '').match(/Item No\s+(\d+)/i) || [])[1];
    return fromDesc ? Number(fromDesc) : (Number(m.line_item) || 1e9);
  };
  const structGroups = Object.values(structural.reduce((acc, m) => {
    const key = m.quote_id_number || m.quote_id || m.project_id || '—';
    (acc[key] = acc[key] || { key, quote: m.quote_id_number, project: m.project, project_name: m.project_name, items: [] }).items.push(m);
    return acc;
  }, {}));
  structGroups.forEach(g => g.items.sort((a, b) => itemNo(a) - itemNo(b)));

  // A sales rep's portal: their quotes, nothing else (Mark, 2026-11-28).
  if (isRep) {
    return (
      <div className="sup-app">
        <header className="sup-header">
          <div className="sup-brand">
            <span className="sup-logo">◆</span>
            <span className="sup-title">Material Compass <em>· Supplier</em></span>
          </div>
          <nav className="sup-nav">
            <button className="active" type="button">Quotes</button>
          </nav>
          <div className="sup-who">
            {(me.supplier && me.supplier.company_name) || ''}{me.rep && me.rep.name ? ' · ' + me.rep.name : ''}
          </div>
        </header>
        <main className="sup-main sup-main-wide">
          <QuotesView email={email} />
        </main>
        <footer className="sup-footer">{BUILD_TAG}</footer>
      </div>
    );
  }

  return (
    <div className="sup-app">
      <header className="sup-header">
        <div className="sup-brand">
          <span className="sup-logo">◆</span>
          <span className="sup-title">Material Compass <em>· Supplier</em></span>
        </div>
        <nav className="sup-nav">
          <button className={view === 'dashboard' ? 'active' : ''} onClick={() => setView('dashboard')}>Dashboard</button>
          <button className={view === 'quotes' ? 'active' : ''} onClick={() => setView('quotes')}>Quotes</button>
          <button className={view === 'manufacturers' ? 'active' : ''} onClick={() => setView('manufacturers')}>
            Manufacturers{pendingMfgs.length > 0 && <span className="nav-badge">{pendingMfgs.length}</span>}
          </button>
          <button className={view === 'stock' ? 'active' : ''} onClick={() => setView('stock')}>Stock</button>
          <button className={view === 'profile' ? 'active' : ''} onClick={() => setView('profile')}>Profile</button>
        </nav>
        <div className="sup-who">
          <button type="button" className="sup-tour-btn" onClick={() => setTour(0)} title="A short walk through setting up and answering quote requests">Take the tour</button>
          {d && d.supplier ? d.supplier.company_name : (email || '—')}
        </div>
      </header>

      <main className={'sup-main' + (view === 'quotes' || view === 'profile' || view === 'stock' || view === 'quote-detail' ? ' sup-main-wide' : '')}>
        {view === 'quote-detail' ? (
          email && detailQuote
            ? <QuoteDetailView email={email} quoteId={detailQuote} onBack={() => setView('dashboard')} onGoToQuotes={() => setView('quotes')} />
            : <div className="sup-msg sup-msg-warn">No quote selected.</div>
        ) : view === 'manufacturers' ? (
          email ? <ManufacturersView state={mfgs} busy={mfgBusy} error={mfgError} onDecide={decideMfg} onRetry={loadMfgs} api={mfgApi} onChanged={loadMfgs} confirm={confirm} />
            : <div className="sup-msg sup-msg-warn">No login detected. This page expects <code>?email=</code> from the portal.</div>
        ) : view === 'stock' ? (
          email ? <StockView email={email} />
            : <div className="sup-msg sup-msg-warn">No login detected. This page expects <code>?email=</code> from the portal.</div>
        ) : view === 'profile' ? (
          email ? <ProfileView email={email} />
            : <div className="sup-msg sup-msg-warn">No login detected. This page expects <code>?email=</code> from the portal.</div>
        ) : view === 'quotes' ? (
          email ? <QuotesView email={email} />
            : <div className="sup-msg sup-msg-warn">No login detected. This page expects <code>?email=</code> from the portal.</div>
        ) : (<>
        {pendingMfgs.length > 0 && (
          <div className="mfg-alert">
            <div className="mfg-alert-head">
              <strong>
                {pendingMfgs.length === 1
                  ? '1 manufacturer wants to send you quote requests'
                  : pendingMfgs.length + ' manufacturers want to send you quote requests'}
              </strong>
              <button className="btn-link" onClick={() => setView('manufacturers')}>See all manufacturers</button>
            </div>
            {mfgError && <div className="sup-msg-error mfg-alert-error">{mfgError}</div>}
            {pendingMfgs.slice(0, 5).map(m => (
              <div key={m.id} className="mfg-alert-row">
                <div>
                  <div className="mfg-name">{m.company_name}</div>
                  <div className="mfg-contact">{[m.city, m.email].filter(Boolean).join(' · ')}</div>
                </div>
                <DecisionButtons m={m} busy={mfgBusy} onDecide={decideMfg} compact />
              </div>
            ))}
            {pendingMfgs.length > 5 && (
              <div className="sup-subnote">and {pendingMfgs.length - 5} more on the Manufacturers tab.</div>
            )}
          </div>
        )}

        {state.status === 'loading' && <div className="sup-msg">Loading your dashboard…</div>}

        {state.status === 'no-email' && (
          <div className="sup-msg sup-msg-warn">
            No login detected. This page expects <code>?email=</code> from the portal.
          </div>
        )}

        {state.status === 'error' && (
          <div className="sup-msg sup-msg-error">
            Couldn’t load your dashboard: {state.error}
            <button className="btn-link" onClick={load}>Retry</button>
          </div>
        )}

        {state.status === 'ready' && (
          <>
            <div className="sup-greeting">
              <h1>Welcome, {d.supplier.company_name}</h1>
              <div className="sup-counts">
                <div className="count-card">
                  <div className="count-num">{d.counts.fitting_matches}</div>
                  <div className="count-lbl">Fitting RFQ matches</div>
                </div>
                <div className="count-card">
                  <div className="count-num">{d.counts.fitting_stock}</div>
                  <div className="count-lbl">Fittings you stock</div>
                </div>
                <div className="count-card">
                  <div className="count-num">{d.counts.structural_matches != null ? d.counts.structural_matches : 0}</div>
                  <div className="count-lbl">Structural RFQ matches</div>
                </div>
                <div className="count-card">
                  <div className="count-num">{d.counts.structural_stock != null ? d.counts.structural_stock : 0}</div>
                  <div className="count-lbl">Structural items you stock</div>
                </div>
              </div>
            </div>

            <SetupGuide email={email} counts={d.counts} manufacturers={mfgs.data} onGo={setView} />

            <section className="sup-section">
              <h2>RFQ matches <span className="muted">— quote requests for fittings you stock</span></h2>
              {fittings.length === 0 ? (
                <div className="sup-empty">
                  No open RFQs right now. New requests appear here automatically as
                  manufacturers quote fittings that match your stock list.
                  {d.counts.fitting_matches_closed_hidden > 0 && (
                    <div className="sup-subnote">
                      ({d.counts.fitting_matches_closed_hidden} match{d.counts.fitting_matches_closed_hidden > 1 ? 'es' : ''} hidden — those projects are already awarded or closed.)
                    </div>
                  )}
                </div>
              ) : (
                <div className="match-list">
                  {fittings.map(m => <MatchCard key={m.rfq_row_id} m={m} onQuote={() => setView('quotes')} />)}
                </div>
              )}
            </section>

            <section className="sup-section">
              <h2>Structural matches <span className="muted">— sourcing requests for material you stock</span></h2>
              {structural.length === 0 ? (
                <div className="sup-empty">
                  No open structural requests right now. They appear here automatically as
                  manufacturers source material that matches your structural stock list.
                  {d.counts.structural_matches_closed_hidden > 0 && (
                    <div className="sup-subnote">
                      ({d.counts.structural_matches_closed_hidden} match{d.counts.structural_matches_closed_hidden > 1 ? 'es' : ''} hidden — those projects are already awarded or closed.)
                    </div>
                  )}
                </div>
              ) : (
                <div className="match-groups">
                  {structGroups.map(g => {
                    const open = openQuotes[g.key];
                    const p = g.project;
                    return (
                      <div key={g.key} className="match-group">
                        <div className="match-group-head">
                          <button className="match-group-toggle" onClick={() => setOpenQuotes(o => ({ ...o, [g.key]: !o[g.key] }))}>
                            <span className="stock-caret">{open ? '▾' : '▸'}</span>
                            <strong>{g.quote || g.project_name || 'Quote'}</strong>
                            {p && p.client && <span className="muted">{p.client}</span>}
                            {p && p.status && <span className="chip chip-status">{p.status}</span>}
                            {p && p.due_date && <span className="muted">Due {p.due_date}</span>}
                            <span className="muted" style={{ marginLeft: 'auto' }}>{g.items.length} item{g.items.length === 1 ? '' : 's'}</span>
                          </button>
                          <button className="btn-quote match-group-quote" onClick={() => openDetail(g.items[0] && g.items[0].quote_id)}>Quote project</button>
                        </div>
                        {open && <div className="match-list">{g.items.map(m => <MatchCard key={m.rfq_row_id} m={m} grouped onQuote={openDetail} />)}</div>}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
        </>)}
      </main>

      <footer className="sup-footer">{BUILD_TAG}</footer>
      {confirmDialog}
      {tour != null && <SupplierTour step={tour} onStep={setTour} onClose={closeTour} setView={setView} />}
    </div>
  );
}
