// Receipts and Payment Trail (menu 3.21, per the user 2026-12-29): Receipts Trail summary by the
// payer's chart head, click a category → its account-wise detail (Group Total, cheque number in
// Remarks), and Payment Detail lists the endorsed cheque under the vendor.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { closePool } = require('../src/db/pool');
const receiptsService = require('../src/services/receipts.service');
const chequesService = require('../src/services/cheques.service');
const { setupChequeFixtures, makeCustomer, uniqueName } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');
const { todayISO } = require('../src/utils/dates');

test('receipts and payment trail: summary, detail by account, endorsed cheque line', async (t) => {
  const day = todayISO();
  const receiptIds = [];
  // Registered before the fixtures' own cleanup, so the receipt goes before its customer/vendor.
  t.after(async () => { for (const id of receiptIds) await cleanupFixtures({ receiptId: id }); });
  const { customer, vendor } = await setupChequeFixtures(t);
  const chequeNo = uniqueName('TRL').slice(0, 20);
  const receipt = await receiptsService.create({
    receipt_date: day, ba_id: customer.ba_id, amount: 7300, payment_mode: 'CHEQUE', cheque_no: chequeNo, cheque_date: day,
  }, null, undefined);
  receiptIds.push(receipt.receipt_id);
  await receiptsService.post(receipt.receipt_id, undefined);
  const posted = await receiptsService.getById(receipt.receipt_id);
  await chequesService.endorseToVendor(posted.cheque_id, { vendor_id: vendor.vendor_id, allocation_date: day }, null, undefined);
  // A second paying account, so the detail has more than one group (the print preview used to
  // keep only the first account's group).
  const { customer: customer2, region: region2 } = await makeCustomer();
  t.after(() => cleanupFixtures({ customerId: customer2.customer_id, ba_id: customer2.ba_id, regionId: region2.region_id }));
  const cash = await receiptsService.create({ receipt_date: day, ba_id: customer2.ba_id, amount: 2100, payment_mode: 'CASH' }, null, undefined);
  receiptIds.push(cash.receipt_id);
  await receiptsService.post(cash.receipt_id, undefined);

  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);
  const [rt] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, '3.ACCOUNT REPORTS', 'RECEIPTS AND PAYMENT TRAIL')).click()]);
  await rt.waitForLoadState('domcontentloaded');
  rt.setDefaultTimeout(20000);
  t.after(async () => { if (process.env.E2E_SHOTS) await rt.screenshot({ path: `${process.env.E2E_SHOTS}/trails-last.png` }).catch(() => {}); });

  for (const tab of ['Receipts Trail', 'Receipts Detail', 'Payment Trail', 'Payment Detail']) {
    await rt.getByRole('button', { name: tab, exact: true }).waitFor();
  }
  await rt.locator('h2', { hasText: 'RECEIPTS TRAIL REPORT' }).waitFor();
  if (process.env.E2E_SHOTS) await rt.screenshot({ path: `${process.env.E2E_SHOTS}/receipts-trail.png` });

  // Category → its detail, the customer's own group with the cheque number in Remarks.
  await rt.locator('.trail-open-detail', { hasText: 'CUSTOMERS ACCOUNTS' }).click();
  await rt.locator('h2', { hasText: 'RECEIPTS TRAIL — ACCOUNT DETAIL' }).waitFor();
  assert.equal(await h.eventually(() => rt.getByLabel('Category').inputValue(), '100001'), '100001', 'opened filtered to the category');
  await rt.locator('input[placeholder^="Search account, doc no"]').fill(chequeNo);
  const line = rt.locator('table.excel-print-table tbody tr', { hasText: chequeNo });
  await line.first().waitFor();
  assert.match(await line.first().innerText(), /CHEQUE/);
  assert.match(await line.first().innerText(), /7,300/);
  await rt.locator('table.excel-print-table tbody tr', { hasText: customer.name }).first().waitFor();
  await rt.locator('table.excel-print-table tbody tr', { hasText: 'Group Total' }).first().waitFor();
  if (process.env.E2E_SHOTS) await rt.screenshot({ path: `${process.env.E2E_SHOTS}/receipts-detail.png` });

  // Print preview: every account group on the page is in the preview too.
  await rt.locator('input[placeholder^="Search account, doc no"]').fill('');
  await rt.locator('table.excel-print-table tbody tr', { hasText: customer2.name }).first().waitFor();
  const pageGroups = await rt.locator('table.excel-print-table tbody tr', { hasText: 'Group Total' }).count();
  assert.ok(pageGroups >= 2, `at least two account groups on the page, got ${pageGroups}`);
  const [pv] = await Promise.all([app.waitForEvent('window'), rt.getByRole('button', { name: /Show Print Preview/ }).click()]);
  await pv.waitForLoadState('domcontentloaded');
  pv.setDefaultTimeout(20000);
  await pv.locator('.report-preview-sheet tbody tr', { hasText: 'GRAND TOTAL' }).waitFor();
  assert.equal(await pv.locator('.report-preview-sheet tbody tr', { hasText: 'Group Total' }).count(), pageGroups, 'preview shows every account group');
  await pv.locator('.report-preview-sheet tbody tr', { hasText: customer.name }).first().waitFor();
  await pv.locator('.report-preview-sheet tbody tr', { hasText: customer2.name }).first().waitFor();
  if (process.env.E2E_SHOTS) await pv.screenshot({ path: `${process.env.E2E_SHOTS}/receipts-detail-preview.png` });
  await pv.close();

  // Payment Detail: the endorsed cheque under the vendor.
  await rt.getByRole('button', { name: 'Payment Detail', exact: true }).click();
  await rt.locator('h2', { hasText: 'PAYMENT TRAIL — ACCOUNT DETAIL' }).waitFor();
  await rt.locator('input[placeholder^="Search account, doc no"]').fill(chequeNo);
  const endorsed = rt.locator('table.excel-print-table tbody tr', { hasText: chequeNo });
  await endorsed.first().waitFor();
  assert.match(await endorsed.first().innerText(), /ENDORSED/);
  await rt.locator('table.excel-print-table tbody tr', { hasText: vendor.name }).first().waitFor();
  if (process.env.E2E_SHOTS) await rt.screenshot({ path: `${process.env.E2E_SHOTS}/payment-detail.png` });
});

test.after(() => closePool());
