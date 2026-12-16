// Per the user (2026-12-16): no "Reports Hub". A report opens titled with its own name, and its top
// bar shows only its sister reports — Sale Analysis/Sale Report, Vendor Report/Vendor Balances,
// Business Ledger/Overall Trail. Everything else (Payment Trail, Cash Book, Product Ledger,
// Customer Report, Customer Balances) stands alone with no bar.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

const ALL_PILLS = ['Sale Analysis', 'Sale Report', 'Vendor Report', 'Payment Trail', 'Business Ledger',
  'Cash Book', 'Product Ledger', 'Overall Trail', 'Vendor Balances', 'Customer Balances', 'Customer Report'];

const CASES = [
  ['5.SALE REPORTS', 'SALES ANALYSIS REPORT', 'Sale Analysis', ['Sale Analysis', 'Sale Report']],
  ['5.SALE REPORTS', 'SALE / BILL LIST REPORT', 'Sale Report', ['Sale Analysis', 'Sale Report']],
  ['3.ACCOUNT REPORTS', 'VENDOR REPORT', 'Vendor Report', ['Vendor Report', 'Vendor Balances']],
  ['3.ACCOUNT REPORTS', 'VENDOR BALANCES', 'Vendor Balances', ['Vendor Report', 'Vendor Balances']],
  ['3.ACCOUNT REPORTS', 'BUSINESS ACCOUNT LEDGER (KHAATA)', 'Business Ledger', ['Business Ledger', 'Overall Trail']],
  ['3.ACCOUNT REPORTS', 'PAYMENT TRAIL ALL ACCOUNTS', 'Overall Trail', ['Business Ledger', 'Overall Trail']],
  ['3.ACCOUNT REPORTS', 'RECEIPTS AND PAYMENT TRAIL', 'Payment Trail', []],
  ['3.ACCOUNT REPORTS', 'CASH BOOK SUMMARY', 'Cash Book', []],
  ['3.ACCOUNT REPORTS', 'CUSTOMER BALANCES', 'Customer Balances', []],
  ['3.ACCOUNT REPORTS', 'CUSTOMER REPORT', 'Customer Report', []],
  ['4.STOCK REPORTS', 'STOCK LEDGER REPORT', 'Product Ledger', []],
];

test('each report shows only its own name and its sister reports', async (t) => {
  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);

  for (const [group, item, title, pills] of CASES) {
    const [page] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, group, item)).click()]);
    await page.waitForLoadState('domcontentloaded');
    assert.equal(await h.eventually(() => page.title(), title), title, `${item}: window titled with the report alone`);
    // The header bar is the only place these pills live; the report body has no buttons by these names.
    const shown = [];
    for (const name of ALL_PILLS) {
      if (await page.locator('[data-no-print] button', { hasText: new RegExp(`^${name}$`) }).count()) shown.push(name);
    }
    assert.deepEqual(shown.sort(), [...pills].sort(), `${item}: top bar`);
    await page.close();
  }

  // A sister pill switches report and the title follows.
  const [page] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, '3.ACCOUNT REPORTS', 'VENDOR REPORT')).click()]);
  await page.waitForLoadState('domcontentloaded');
  await page.locator('[data-no-print] button', { hasText: /^Vendor Balances$/ }).click();
  assert.equal(await h.eventually(() => page.title(), 'Vendor Balances'), 'Vendor Balances');
});
