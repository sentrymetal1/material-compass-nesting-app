import React, { useEffect, useLayoutEffect, useState, useCallback } from 'react';

// Guided tour for a supplier's administrator (Mark, 2026-11-28). Step-by-step notes on the real
// screens: each step switches to its tab, waits for the thing it talks about to appear, puts a
// spotlight on it and explains it. Offered once on a new admin's first visit (per browser), and
// any time from "Take the tour" in the header. Sales reps never see it (their portal is Quotes only).
//
// Targets are the screens' own class names, first match wins; a step whose target is not on the
// page (nothing loaded yet, or no rows) shows its note in the middle of the screen instead.
export const TOUR_DONE_KEY = email => 'mc-supplier-tour-done:' + String(email || '').toLowerCase();

export const TOUR_STEPS = [
  {
    view: 'dashboard', target: null,
    title: 'Welcome to Material Compass',
    body: 'This short tour shows how to get quote requests from steel fabricators near you, and how to answer them. It takes about two minutes. You can leave it any time and replay it from "Take the tour" at the top.',
  },
  {
    view: 'dashboard', target: ['section.setup', '.setup-mini'],
    title: 'Your setup checklist',
    body: 'Five steps get you ready to receive quote requests. Each one ticks itself off as you complete it, so this list always shows what is left. The tour walks through each of them now.',
  },
  {
    view: 'profile', target: ['.prof .prof-card'],
    title: '1. Your company details',
    body: 'Phone, address and website. Fabricators see these when they look at your company. Change anything here and press Save changes.',
  },
  {
    view: 'profile', target: ['.prof-sec-head', '.prof-locgroups'],
    title: '2. Your locations',
    body: 'Add each branch or warehouse you ship from with "+ Add location". Fabricators are matched with suppliers near them, by location, so every location you ship from should be here.',
  },
  {
    view: 'profile', target: ['.prof-rep', '.prof-addrep'],
    title: '3. Your sales representatives',
    body: 'Add the people who handle quotes at each location with "+ Add rep here". A rep marked "Contact only" is a name on your quotes. "Invite to sign in" gives them their own login: they see your quote requests and can answer them, and nothing else.',
  },
  {
    view: 'stock', target: ['.stock-tabs', '.stock'],
    title: '4. Mark the material you stock',
    body: 'The most important step. Quote requests are only sent to you for material you have marked as stocked, under Structural and Fittings. Until you mark some, you do not appear in fabricators\' searches.',
  },
  {
    view: 'manufacturers', target: ['.mfg-view .sup-section', '.mfg-title'],
    title: '5. Accept manufacturers',
    body: 'Fabricators near you ask to send you quote requests. Accept the ones you want to work with. For each one you can also choose which of your locations and reps handle them: a rep then sees that fabricator\'s requests.',
  },
  {
    view: 'quotes', target: ['.q-tiles'],
    title: 'Answering quote requests',
    body: 'Quote requests from your manufacturers arrive here. Open a request, price each line (or mark No Quote), add your lead time, attach your own quote if you have one, and submit. Submitted, awarded and closed quotes are kept in the tiles here.',
  },
  {
    view: 'dashboard', target: null,
    title: 'You\'re all set',
    body: 'Work through the checklist on your Dashboard, starting with your stock. Questions? Write to admin@materialcompass.us. You can replay this tour any time from "Take the tour" at the top.',
  },
];

const PAD = 6;

function findTarget(sel) {
  if (!sel) return null;
  for (const s of sel) {
    const el = document.querySelector(s);
    if (el && el.getBoundingClientRect().height > 0) return el;
  }
  return null;
}

export default function SupplierTour({ step, onStep, onClose, setView }) {
  const s = TOUR_STEPS[step];
  const [rect, setRect] = useState(null);
  const [cardH, setCardH] = useState(0);
  const cardRef = useCallback(node => { if (node) setCardH(node.getBoundingClientRect().height); }, []);

  // Go to the step's tab, then wait (up to ~12 s) for its target to be on the page; the note
  // shows in the middle meanwhile and moves to the spotlight once the target appears.
  useEffect(() => {
    if (!s) return undefined;
    if (s.view) setView(s.view);
    setRect(null);
    if (!s.target) return undefined;
    let tries = 0, alive = true, timer = null;
    const look = () => {
      if (!alive) return;
      const el = findTarget(s.target);
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        timer = setTimeout(() => { if (alive) setRect(el.getBoundingClientRect()); }, 350);
      } else if (tries++ < 60) timer = setTimeout(look, 200);   // up to ~12 s: Stock loads slowly
    };
    look();
    return () => { alive = false; clearTimeout(timer); };
  }, [step, s, setView]);

  // Keep the spotlight on its target when the window scrolls or resizes.
  useLayoutEffect(() => {
    if (!s || !s.target) return undefined;
    const upd = () => { const el = findTarget(s.target); if (el) setRect(el.getBoundingClientRect()); };
    window.addEventListener('resize', upd);
    window.addEventListener('scroll', upd, true);
    return () => { window.removeEventListener('resize', upd); window.removeEventListener('scroll', upd, true); };
  }, [s]);

  useEffect(() => {
    const k = e => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') onStep(Math.min(step + 1, TOUR_STEPS.length - 1));
      else if (e.key === 'ArrowLeft') onStep(Math.max(step - 1, 0));
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [step, onStep, onClose]);

  if (!s) return null;
  const last = step === TOUR_STEPS.length - 1;
  const vw = window.innerWidth, vh = window.innerHeight;
  const W = Math.min(380, vw - 24);
  // The note goes under the spotlight if it fits, else above it, else in the middle.
  let cardStyle;
  if (rect) {
    const below = rect.bottom + PAD + 12;
    const above = rect.top - PAD - 12 - (cardH || 200);
    const top = below + (cardH || 200) <= vh - 8 ? below : (above >= 8 ? above : Math.max(8, (vh - (cardH || 200)) / 2));
    const left = Math.min(Math.max(12, rect.left), vw - W - 12);
    cardStyle = { top, left, width: W };
  } else {
    cardStyle = { top: Math.max(12, (vh - (cardH || 220)) / 2), left: (vw - W) / 2, width: W };
  }

  return (
    <div className="tour-layer" role="dialog" aria-modal="true" aria-label={s.title}>
      {rect
        ? <div className="tour-spot" style={{ top: rect.top - PAD, left: rect.left - PAD, width: rect.width + PAD * 2, height: rect.height + PAD * 2 }} />
        : <div className="tour-dim" />}
      <div className="tour-card" ref={cardRef} style={cardStyle}>
        <div className="tour-count">{step + 1} of {TOUR_STEPS.length}</div>
        <div className="tour-title">{s.title}</div>
        <div className="tour-body">{s.body}</div>
        <div className="tour-actions">
          {!last && <button type="button" className="btn-link" onClick={onClose}>Skip tour</button>}
          <span style={{ flex: 1 }} />
          {step > 0 && <button type="button" className="btn-link" onClick={() => onStep(step - 1)}>Back</button>}
          <button type="button" className="btn-quote" onClick={() => (last ? onClose() : onStep(step + 1))}>
            {step === 0 ? 'Start the tour' : last ? 'Finish' : 'Next'}
          </button>
        </div>
      </div>
    </div>
  );
}
