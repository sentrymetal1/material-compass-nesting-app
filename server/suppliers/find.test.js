// Run: node --test server/suppliers/find.test.js
const test = require('node:test');
const assert = require('node:assert');
const { catalogTree } = require('./find');

test('catalogTree: shape -> material -> spec, deduped and sorted; rows missing a shape or material skipped', () => {
  const lk = (ID, v) => ({ ID, zc_display_value: v });
  const tree = catalogTree([
    { Form_Type: lk('2', 'Channel'), Material_Type: lk('20', 'Carbon Steel'), Type_Detail_LU: lk('200', 'A-36') },
    { Form_Type: lk('1', 'Angle'), Material_Type: lk('10', 'Stainless'), Type_Detail_LU: lk('101', '316') },
    { Form_Type: lk('1', 'Angle'), Material_Type: lk('10', 'Stainless'), Type_Detail_LU: lk('100', '304') },
    { Form_Type: lk('1', 'Angle'), Material_Type: lk('10', 'Stainless'), Type_Detail_LU: lk('100', '304') },
    { Form_Type: lk('1', 'Angle'), Material_Type: lk('11', 'Aluminum') },
    { Form_Type: '', Material_Type: lk('12', 'X') },
  ]);
  assert.deepStrictEqual(tree.map((s) => s.name), ['Angle', 'Channel']);
  assert.deepStrictEqual(tree[0].materials.map((m) => m.name), ['Aluminum', 'Stainless']);
  assert.deepStrictEqual(tree[0].materials[1].specs, [{ id: '100', name: '304' }, { id: '101', name: '316' }]);
  assert.deepStrictEqual(tree[0].materials[0].specs, []);
});
