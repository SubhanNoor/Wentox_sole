// Receipts Trail + the account-wise detail screens of both trails (per the user, 2026-12-29): the
// detail lists exactly what the summary adds up, grouped by account; a bounced cheque is a minus
// line on its bounce date; endorsed cheques show as lines with the cheque number in Remarks.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { closePool } = require('../src/db/pool');
const reportsService = require('../src/services/reports.service');
const receiptsService = require('../src/services/receipts.service');
const chequesService = require('../src/services/cheques.service');
const { setupChequeFixtures, uniqueName } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');

// Days no other test writes on, so the totals are this test's alone.
const DAY = '2025-07-14';
const BOUNCE_DAY = '2025-07-16';
const RANGE = { date_from: DAY, date_to: BOUNCE_DAY };
const ADMIN = { role: 'ADMIN' };

test.after(() => closePool());

async function postedReceipt(payload) {
  const receipt = await receiptsService.create({ receipt_date: DAY, ...payload }, null, undefined);
  await receiptsService.post(receipt.receipt_id, undefined);
  return receiptsService.getById(receipt.receipt_id);
}

const sumGroups = (d) => d.groups.reduce((s, g) => s + g.lines.reduce((t, l) => t + l.amount, 0), 0);

test('receipts trail: summary by chart head, detail per account, bounce is a minus line', async (t) => {
  const receipts = [];
  t.after(async () => { for (const id of receipts) await cleanupFixtures({ receiptId: id }); });
  const { customer, vendor } = await setupChequeFixtures(t);
  const chequeNo = uniqueName('RT').slice(0, 20);

  const cash = await postedReceipt({ ba_id: customer.ba_id, amount: 1500, payment_mode: 'CASH' });
  receipts.push(cash.receipt_id);
  const cheque = await postedReceipt({ ba_id: customer.ba_id, amount: 4000, payment_mode: 'CHEQUE', cheque_no: chequeNo, cheque_date: DAY });
  receipts.push(cheque.receipt_id);
  await chequesService.endorseToVendor(cheque.cheque_id, { vendor_id: vendor.vendor_id, allocation_date: DAY }, null, undefined);

  const before = await reportsService.receiptsTrailDetail(RANGE, ADMIN);
  const group = before.groups.find((g) => g.ba_id === customer.ba_id);
  assert.ok(group, 'the customer has its own group');
  assert.equal(group.total, 5500);
  const chequeLine = group.lines.find((l) => l.type === 'CHEQUE');
  assert.ok(chequeLine.remarks.includes(chequeNo), 'cheque number shows in Remarks');

  // Payment side: the endorsed cheque is a line under the vendor, cheque number in Remarks.
  const pay = await reportsService.paymentTrailDetail(RANGE, ADMIN);
  const vendorGroup = pay.groups.find((g) => g.ba_id === vendor.ba_id);
  assert.ok(vendorGroup, 'the vendor has its own group');
  const endorsed = vendorGroup.lines.find((l) => l.type === 'ENDORSED');
  assert.equal(endorsed.amount, 4000);
  assert.ok(endorsed.remarks.includes(chequeNo), 'endorsed line names the cheque');

  // An endorsed cheque's first bounce undoes the endorsement: a minus line under the vendor.
  await chequesService.bounce(cheque.cheque_id, { bounced_date: BOUNCE_DAY }, null);
  const pay2 = await reportsService.paymentTrailDetail(RANGE, ADMIN);
  const vMinus = pay2.groups.find((g) => g.ba_id === vendor.ba_id).lines.find((l) => l.amount < 0);
  assert.equal(vMinus.amount, -4000, 'the bounced endorsement comes off the vendor');
  assert.equal(vMinus.type, 'BOUNCED');

  // Bounced again, now back in hand: the customer's receipt is reversed — a minus line under it.
  await chequesService.bounce(cheque.cheque_id, { bounced_date: BOUNCE_DAY }, null);
  const after = await reportsService.receiptsTrailDetail(RANGE, ADMIN);
  const g2 = after.groups.find((g) => g.ba_id === customer.ba_id);
  const minus = g2.lines.find((l) => l.amount < 0);
  assert.ok(minus, 'bounce shows as a minus line');
  assert.equal(minus.amount, -4000);
  assert.equal(minus.type, 'BOUNCED');
  assert.equal(new Date(minus.date).toISOString().slice(0, 10), BOUNCE_DAY, 'on the bounce date');
  assert.equal(g2.total, 1500);
});

test('detail totals equal the summary for both trails', async () => {
  const range = { date_from: '2020-01-01', date_to: '2030-12-31' };
  for (const session of [ADMIN, { role: 'USER' }]) {
    const ps = await reportsService.paymentTrail(range, session);
    const pd = await reportsService.paymentTrailDetail(range, session);
    assert.equal(pd.grand_total, ps.grand_total, `payment trail (${session.role})`);
    assert.equal(sumGroups(pd), pd.grand_total);
    for (const b of ps.buckets) {
      const one = await reportsService.paymentTrailDetail({ ...range, bucket: b.key }, session);
      assert.equal(one.grand_total, b.total, `payment bucket ${b.key}`);
    }

    const rs = await reportsService.receiptsTrail(range, session);
    const rd = await reportsService.receiptsTrailDetail(range, session);
    assert.equal(rd.grand_total, rs.grand_total, `receipts trail (${session.role})`);
    for (const b of rs.buckets) {
      const one = await reportsService.receiptsTrailDetail({ ...range, bucket: b.key }, session);
      assert.equal(one.grand_total, b.total, `receipts bucket ${b.key}`);
    }
  }
});
