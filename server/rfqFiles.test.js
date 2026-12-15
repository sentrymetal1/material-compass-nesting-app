// =============================================================================
//  rfqFiles.test.js — drawings sent with a material quote, and the lines each covers.
//  Run: node --test server/rfqFiles.test.js
// =============================================================================
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

// The store writes under FILE_STORE_DIR; keep the test off the real volume.
process.env.FILE_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rfqfiles-'));
const filestore = require('./filestore');
const rfqFiles = require('./rfqFiles');
const { planFiles, jeffCalcsRow } = require('./mfgRfq');

// Purchase rows 11..14; 12 is On Hand so it never reaches the quote: the quote's line
// numbers are 1..3 over 11, 13, 14 — not the project's own Line_Item numbers.
const quotable = [{ id: '11' }, { id: '13' }, { id: '14' }];
const fittings = [{ ID: '91' }, { ID: '92' }];
const stored = [
  { id: 'aaaaaaaaaaaa', name: 'S-201.pdf', size: 10, media_type: 'application/pdf' },
  { id: 'bbbbbbbbbbbb', name: 'S-202.pdf', size: 20, media_type: 'application/pdf' },
  { id: 'cccccccccccc', name: 'Spec.pdf', size: 30, media_type: 'application/pdf' },
];

test('file refs become QUOTE line numbers; untied files are for the whole quote', () => {
  const p = planFiles(quotable, fittings, {
    files: [
      { id: 'aaaaaaaaaaaa', lines: ['13', '14'] },
      { id: 'bbbbbbbbbbbb', lines: ['11'], fittings: ['92'] },
      { id: 'cccccccccccc' },
    ],
    line_meta: { 13: { note: 'Hot dip galv', req: 'Cut To Size', part: 'P-7' } },
    files_note: '  Rev B governs  ',
  }, stored);
  assert.deepStrictEqual(p.missing, []);
  assert.deepStrictEqual(p.files.map(f => [f.name, f.all, f.lines, f.fittings]), [
    ['S-201.pdf', false, [2, 3], []],
    ['S-202.pdf', false, [1], [2]],
    ['Spec.pdf', true, [], []],
  ]);
  assert.strictEqual(p.note, 'Rev B governs');
  assert.strictEqual(p.meta['13'].note, 'Hot dip galv — See: S-201.pdf');
  assert.strictEqual(p.meta['11'].note, 'See: S-202.pdf');
  // A whole-quote file is not repeated on every line.
  assert.ok(!p.meta['14'].note.includes('Spec.pdf'));
});

test('a file no longer on the project is reported, not silently dropped', () => {
  const p = planFiles(quotable, fittings, { files: [{ id: 'dddddddddddd', name: 'Gone.pdf' }] }, stored);
  assert.deepStrictEqual(p.missing, ['Gone.pdf']);
});

test('a supplier gets whole-quote files plus files for lines they were sent', () => {
  const man = { files: [
    { id: 'a', name: 'S-201.pdf', all: false, lines: [2, 3], fittings: [] },
    { id: 'b', name: 'S-202.pdf', all: false, lines: [1], fittings: [2] },
    { id: 'c', name: 'Spec.pdf', all: true, lines: [], fittings: [] },
  ] };
  // Stocks line 3 only (string numbers, as the RFQ rows carry them).
  const got = rfqFiles.filesForSupplier(man, ['3'], []);
  assert.deepStrictEqual(got.map(f => [f.name, rfqFiles.refText(f)]), [['S-201.pdf', 'Line 3'], ['Spec.pdf', 'All lines']]);
  // Fittings-only supplier.
  assert.deepStrictEqual(rfqFiles.filesForSupplier(man, [], [2]).map(f => f.name), ['S-202.pdf', 'Spec.pdf']);
});

test('the email hook finds the drawings through the project before the quote id is saved', () => {
  filestore.writeJson('rfqfiles-p555555.json', { project_id: '555555', at: new Date().toISOString(), files: [{ id: 'x', name: 'A.pdf', all: true }] });
  assert.strictEqual(rfqFiles.manifestFor('777777', '555555').files[0].name, 'A.pdf');
  // Once the send recorded its quote, the project copy no longer stands in for another quote.
  filestore.writeJson('rfqfiles-p555555.json', { project_id: '555555', at: new Date().toISOString(), quote_id: '777777', files: [] });
  assert.strictEqual(rfqFiles.manifestFor('888888', '555555'), null);
  // A stale one (an abandoned send) is ignored.
  filestore.writeJson('rfqfiles-p666666.json', { project_id: '666666', at: new Date(Date.now() - 3600e3).toISOString(), files: [] });
  assert.strictEqual(rfqFiles.manifestFor('999999', '666666'), null);
});

test('line note is capped so the quote line saves', () => {
  const n = rfqFiles.lineNote('x'.repeat(300), ['A.pdf']);
  assert.ok(n.length <= rfqFiles.NOTE_MAX);
});

test('the quote line carries the note, requirement and part number from the screen', () => {
  const row = jeffCalcsRow({ ID: '13', QTY: 2, Item_Description: 'Angle' }, 2, { projectId: '1', mfg: '2', now: 'x', meta: { 13: { note: 'See: S-201.pdf', req: 'Cut To Size', part: 'P-7' } } });
  assert.strictEqual(row.Supplier_Notes, 'See: S-201.pdf');
  assert.deepStrictEqual(row.Item_Requirements, ['Cut To Size']);
  assert.strictEqual(row.Part_Number, 'P-7');
  // Untouched line: the old defaults, and no empty note sent.
  const plain = jeffCalcsRow({ ID: '14', QTY: 1, Item_Description: 'Beam' }, 3, { projectId: '1', mfg: '2', now: 'x' });
  assert.deepStrictEqual(plain.Item_Requirements, ['Stock Size']);
  assert.strictEqual(plain.Part_Number, 'N/A');
  assert.ok(!('Supplier_Notes' in plain));
  // An unknown requirement from a stale page falls back to the default.
  const odd = jeffCalcsRow({ ID: '15', Item_Description: 'Beam' }, 4, { meta: { 15: { req: 'Laser Cut' } } });
  assert.deepStrictEqual(odd.Item_Requirements, ['Stock Size']);
});
