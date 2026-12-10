// Run: node --test server/suppliers/contacts.test.js
const test = require('node:test');
const assert = require('node:assert');
const C = require('./contacts');

test('shapePair: both sides, several reps each, HQ name shortened', () => {
  const p = C.shapePair({
    ID: '41114840000123', Supplier_Entry_Form: { ID: '41114840000999' },
    Company_Locations: { ID: '1000001', zc_display_value: 'Headquarters/Main Location' },
    Manufacture_Reps_Allocated_For_Supplier: [{ ID: '2000001', zc_display_value: 'Mike Stawiasz' }, { ID: '2000002', zc_display_value: 'Pat Lee' }],
    Supplier_Locations: { ID: '3000001', zc_display_value: 'Columbus Ohio Plant' },
    Supplier_Reps_Allocated_For_Manufacture: [{ ID: '4000001', zc_display_value: 'Karen Schiro' }, { ID: '4000002', zc_display_value: 'Steve Young' }],
  });
  assert.strictEqual(p.supplier_id, '41114840000999');
  assert.deepStrictEqual(p.location, { id: '1000001', name: 'Headquarters' });
  assert.deepStrictEqual(p.reps.map((r) => r.name), ['Mike Stawiasz', 'Pat Lee']);
  assert.deepStrictEqual(p.their_reps.map((r) => r.id), ['4000001', '4000002']);
  assert.strictEqual(C.shapePair({ ID: '1' }).reps.length, 0);   // blank row doesn't throw
});

test('checkSide: own location, reps who work there, unset location = everywhere', () => {
  const team = { locations: [{ id: '1000001' }, { id: '1000002' }], reps: [
    { id: '2000001', location_ids: ['1000001'] }, { id: '2000002', location_ids: ['1000002'] }, { id: '2000003', location_ids: [] }] };
  assert.deepStrictEqual(C.checkSide(team, '1000001', ['2000001', '2000003', '2000001'], 'your'), { location_id: '1000001', rep_ids: ['2000001', '2000003'] });
  assert.match(C.checkSide(team, '1000001', ['2000002'], 'your').error, /do not work at that location/);
  assert.match(C.checkSide(team, '9999999', ['2000003'], 'their').error, /not one of their/);
  assert.match(C.checkSide(team, '1000001', [], 'your').error, /at least one/);
  assert.match(C.checkSide(team, '', ['2000001'], 'your').error, /Pick your location/);
});
