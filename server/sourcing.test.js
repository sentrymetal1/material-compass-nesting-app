// =============================================================================
//  sourcing.test.js — the Sourcing & purchase page's joins (server/sourcing.js).
// -----------------------------------------------------------------------------
//  Supplier quote rows (Customer RFQ Acceptance Detail) must land on the right purchase line, the
//  same way Load Allocated Pricing joins them: structural by the purchase row's ID, fittings by line
//  number + fitting type/make. One row per supplier per line. Run: node sourcing.test.js
// =============================================================================
const test = require('node:test');
const assert = require('node:assert');
const s = require('./sourcing');

const struct = s.normStruct({ ID: '900', Line_Item: '3', Item_QTY_and_Description: '64 - W8X10 x 20', QTY: '64',
  Unit_Weight: '200', CalcWeight: '12800', Price_Per_LB: '0.6500', Unit_Price: '130.00', Unit_Total: '8320.00',
  Material_Source: 'Purchase', Modified_Time: '11-Dec-2026 10:00:00' });
const fit = s.normFit({ ID: '700', Line_Item_Fitting: '2', Quantity: '10', Weight: '1.5', Total_Weight: '15',
  Unit_Price: '4.2500', Total_Price: '42.50', Fitting_Type: { ID: '1', zc_display_value: 'Elbow' },
  Fitting_Make: { ID: '2', zc_display_value: 'Forged' } });

const cad = (o) => s.normCad(Object.assign({ CAD_Quote_LU: { ID: '50', zc_display_value: 'Q-50' } }, o), {});
const rows = [
  cad({ ID: '1', Project_Material_Allocated_Detail_Form: { ID: '900' }, CAD_Supplier_LU: { ID: 'A' }, CAD_Supplier_Name: 'Alpha', CAD_Price_Per_Lb: '0.70', CAD_RFQs_Sent_ID: { ID: '10' } }),
  cad({ ID: '2', Project_Material_Allocated_Detail_Form: { ID: '900' }, CAD_Supplier_LU: { ID: 'A' }, CAD_Supplier_Name: 'Alpha', CAD_Price_Per_Lb: '0.66', CAD_RFQs_Sent_ID: { ID: '11' } }),
  cad({ ID: '3', Project_Material_Allocated_Detail_Form: { ID: '900' }, CAD_Supplier_LU: { ID: 'B' }, CAD_Supplier_Name: 'Beta', CAD_Price_Per_Lb: '0.62', CAD_RFQs_Sent_ID: { ID: '12' } }),
  cad({ ID: '4', Project_Material_Allocated_Detail_Form: { ID: '901' }, CAD_Supplier_LU: { ID: 'B' }, CAD_Supplier_Name: 'Beta', CAD_Price_Per_Lb: '0.50' }),
  cad({ ID: '5', CAD_Item_Type: 'Fitting', CustRFQAccept_Line_Item: '2', CAD_Material_Description: 'Elbow | Forged | 2"', CAD_Supplier_LU: { ID: 'A' }, CAD_Supplier_Name: 'Alpha', CAD_Unit_Price: '4.00', CAD_Total_Price: '40' }),
  cad({ ID: '6', CAD_Item_Type: 'Fitting', CustRFQAccept_Line_Item: '2', CAD_Material_Description: 'Tee | Forged | 2"', CAD_Supplier_LU: { ID: 'B' }, CAD_Supplier_Name: 'Beta', CAD_Unit_Price: '3.00', CAD_Total_Price: '30' }),
];

test('structural line reads 4-decimal $/lb and its weights', () => {
  assert.strictEqual(struct.per_lb, 0.65);
  assert.strictEqual(struct.total_wt, 12800);
  assert.strictEqual(struct.line, 3);
});

test('structural quotes join by purchase row ID, one per supplier, latest round, cheapest first', () => {
  const q = s.quotesForStruct(struct, rows);
  assert.deepStrictEqual(q.map((x) => x.cad_id), ['3', '2']);   // Beta 0.62, Alpha latest round 0.66; row 4 is another line
});

test('a PREFERRED older round wins over a newer round from the same supplier', () => {
  const withPref = rows.map((r) => r.cad_id === '1' ? Object.assign({}, r, { preferred: true }) : r);
  const q = s.quotesForStruct(struct, withPref);
  assert.ok(q.some((x) => x.cad_id === '1'));
  assert.ok(!q.some((x) => x.cad_id === '2'));
});

test('fitting quotes join by line number AND fitting type/make', () => {
  const q = s.quotesForFit(fit, rows);
  assert.deepStrictEqual(q.map((x) => x.cad_id), ['5']);   // the Tee on line 2 is a different fitting
});

test('no quote rows → empty list, not an error', () => {
  assert.deepStrictEqual(s.quotesForStruct(struct, []), []);
  assert.deepStrictEqual(s.quotesForFit(fit, []), []);
});

test('"add more of this line" copies the material, sets the new qty, weight and total, links the project', () => {
  const raw = { ID: '900', Line_Item: '3', QTY: '64', Material: { ID: 'M1', zc_display_value: 'W8X10' }, Form_Type: { ID: 'F1' },
    Unit_Weight: '200', CalcWeight: '12800', Price_Per_LB: '0.6500', Unit_Price: '130.00', Unit_Total: '8320.00',
    Item_QTY_and_Description: 'Beam | W8X10 | 20\'', Supplier: 'Alpha', Supplier1: { ID: 'A' }, Quote_ID: { ID: 'Q' } };
  const out = s.copyRow('s', raw, 5, 24, 'P1');
  assert.strictEqual(out.Material, 'M1');
  assert.strictEqual(out.QTY, 5);
  assert.strictEqual(out.CalcWeight, 1000);
  assert.strictEqual(out.Unit_Total, 650);
  assert.strictEqual(out.Line_Item, 24);
  assert.strictEqual(out.Project_Bi_Directional_Lookup, 'P1');   // else the project's cleanup workflow deletes it
  assert.ok(!('Supplier' in out) && !('Supplier1' in out) && !('Quote_ID' in out) && !('ID' in out));
});

test('fittings copy uses Quantity, Total_Weight (3 dp) and Total_Price', () => {
  const out = s.copyRow('f', { ID: '700', Quantity: '10', Weight: '1.255', Unit_Price: '4.25', Fitting_Type: { ID: 'T' } }, 3, 7, 'P1');
  assert.strictEqual(out.Quantity, 3);
  assert.strictEqual(out.Total_Weight, 3.765);
  assert.strictEqual(out.Total_Price, 12.75);
  assert.strictEqual(out.Fitting_Type, 'T');
});
