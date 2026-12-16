// Regression (client data, 1–10 Dec 2026): Payment Trail read only the Payment and Settlement
// tables, so Vendors showed 92,300 against 3,342,300 actually paid and Cash at Banks missed the
// 870,000 moved Meezan → BOP. The client pays vendors with customers' cheques (Cheque screen) and
// pays out of a bank on the Receipt screen; it now reads the ledger. Per the user (2026-12-13):
// Cash at Banks includes customer cheques deposited, and bank-to-bank moves.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { closePool } = require('../src/db/pool');
const reportsService = require('../src/services/reports.service');
const receiptsService = require('../src/services/receipts.service');
const chequesService = require('../src/services/cheques.service');
const { setupChequeFixtures, makeBank, uniqueName } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');

// A day no other test writes on, so the bucket deltas are this test's alone.
const DAY = '2025-06-15';
const ADMIN = { role: 'ADMIN' };

async function bucket(key) {
  const r = await reportsService.paymentTrail({ date_from: DAY, date_to: DAY }, ADMIN);
  return r.buckets.find((b) => b.key === key).total;
}

async function postedReceipt(payload) {
  const receipt = await receiptsService.create({ receipt_date: DAY, ...payload }, null, undefined);
  await receiptsService.post(receipt.receipt_id, undefined);
  return receiptsService.getById(receipt.receipt_id);
}

test('vendors: a cheque handed to a vendor and money paid straight into a vendor count; a returned endorsement comes off', async (t) => {
  const receipts = [];
  t.after(async () => { for (const id of receipts) await cleanupFixtures({ receiptId: id }); });
  const { customer, vendor } = await setupChequeFixtures(t);
  const before = await bucket('vendors_suppliers');

  const chequeReceipt = await postedReceipt({
    ba_id: customer.ba_id, amount: 3000, payment_mode: 'CHEQUE', cheque_no: uniqueName('PT').slice(0, 20), cheque_date: DAY,
  });
  receipts.push(chequeReceipt.receipt_id);
  await chequesService.endorseToVendor(chequeReceipt.cheque_id, { vendor_id: vendor.vendor_id, allocation_date: DAY }, null, undefined);
  assert.equal(await bucket('vendors_suppliers'), before + 3000, 'endorsed cheque counts as paid to the vendor');

  const online = await postedReceipt({ ba_id: customer.ba_id, amount: 5000, payment_mode: 'ONLINE', online_ba_id: vendor.ba_id });
  receipts.push(online.receipt_id);
  assert.equal(await bucket('vendors_suppliers'), before + 8000, 'money paid straight into the vendor counts');

  const [allocation] = (await chequesService.listAllocationsForReceipt(chequeReceipt.receipt_id)).filter((a) => a.status === 'ACTIVE');
  await chequesService.reverseAllocation(allocation.allocation_id, { date: DAY }, null);
  assert.equal(await bucket('vendors_suppliers'), before + 5000, 'the returned endorsement comes off again');
});

test('cash at banks: bank-to-bank and cheque deposits count; a customer paying into our bank does not', async (t) => {
  const receipts = [];
  const extraBanks = [];
  t.after(async () => {
    for (const id of receipts) await cleanupFixtures({ receiptId: id });
    for (const id of extraBanks) await cleanupFixtures({ bankId: id });
  });
  const { customer, bank } = await setupChequeFixtures(t);
  const other = await makeBank();
  extraBanks.push(other.bank_id);
  const before = await bucket('cash_at_banks');

  const customerOnline = await postedReceipt({ ba_id: customer.ba_id, amount: 7000, payment_mode: 'ONLINE', online_ba_id: bank.ba_id });
  receipts.push(customerOnline.receipt_id);
  assert.equal(await bucket('cash_at_banks'), before, "a customer's own payment into our bank is a collection, not a payment");

  const bankToBank = await postedReceipt({ ba_id: other.ba_id, amount: 11000, payment_mode: 'ONLINE', online_ba_id: bank.ba_id });
  receipts.push(bankToBank.receipt_id);
  assert.equal(await bucket('cash_at_banks'), before + 11000, 'money moved from one of our banks into another counts');

  const cheque = await postedReceipt({
    ba_id: customer.ba_id, amount: 2500, payment_mode: 'CHEQUE', cheque_no: uniqueName('PT').slice(0, 20), cheque_date: DAY,
  });
  receipts.push(cheque.receipt_id);
  assert.equal(await bucket('cash_at_banks'), before + 11000, 'a cheque still in hand is not in a bank yet');
  await chequesService.deposit(cheque.cheque_id, { bank_id: bank.bank_id, allocation_date: DAY }, null, undefined);
  assert.equal(await bucket('cash_at_banks'), before + 13500, 'a customer cheque deposited into the bank counts');
});

test('vendor report: Payment Paid counts money paid straight into the vendor and agrees with Payment Trail', async (t) => {
  const receipts = [];
  t.after(async () => { for (const id of receipts) await cleanupFixtures({ receiptId: id }); });
  const { customer, vendor } = await setupChequeFixtures(t);
  const paid = async () => {
    const rows = await reportsService.vendorReport({ vendor_id: vendor.vendor_id, date_from: DAY, date_to: DAY }, ADMIN);
    return rows.find((r) => r.vendor_id === vendor.vendor_id).payment_paid;
  };
  assert.equal(await paid(), 0);

  const online = await postedReceipt({ ba_id: customer.ba_id, amount: 4200, payment_mode: 'ONLINE', online_ba_id: vendor.ba_id });
  receipts.push(online.receipt_id);
  const chequeReceipt = await postedReceipt({
    ba_id: customer.ba_id, amount: 1800, payment_mode: 'CHEQUE', cheque_no: uniqueName('VR').slice(0, 20), cheque_date: DAY,
  });
  receipts.push(chequeReceipt.receipt_id);
  await chequesService.endorseToVendor(chequeReceipt.cheque_id, { vendor_id: vendor.vendor_id, allocation_date: DAY }, null, undefined);
  assert.equal(await paid(), 6000, 'bank transfer into the vendor + endorsed cheque');

  const [allocation] = (await chequesService.listAllocationsForReceipt(chequeReceipt.receipt_id)).filter((a) => a.status === 'ACTIVE');
  await chequesService.bounceAllocation(allocation.allocation_id, { date: DAY });
  assert.equal(await paid(), 4200, 'the bounced endorsement comes off');
});

test.after(async () => {
  await closePool();
});
