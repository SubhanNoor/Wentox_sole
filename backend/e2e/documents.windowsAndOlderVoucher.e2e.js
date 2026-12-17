// Two client reports (2026-12-09/16) on Payments, fixed 2026-12-16:
// 1. A posted voucher came back on screen. Every window loads the saved drafts once and used to
//    write its WHOLE copy back on any change, so a window opened before the Post (Receipts, say)
//    put back "Payments → the voucher just posted". Windows now save only their own page and take
//    each other's saves, and a reopened page never restores a posted voucher.
// 2. 9 Dec payments went into the 7 Dec voucher left unposted overnight. Adding a NEW entry to a
//    voucher from an earlier day now asks first, and "New voucher for today" is the default.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { query, closePool } = require('../src/db/pool');
const draftExpensesService = require('../src/services/draftExpenses.service');
const draftReceiptsService = require('../src/services/draftReceipts.service');
const expenseVouchersService = require('../src/services/expenseVouchers.service');
const receiptVouchersService = require('../src/services/receiptVouchers.service');
const { makeCustomer } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');

async function removeAll({ customer, region }) {
  const params = { baId: customer.ba_id };
  for (const [table, lines, drafts, src, id] of [
    ['expense_vouchers', 'expenses', 'draft_expenses', 'EXPENSE', 'expense_id'],
    ['receipt_vouchers', 'receipts', 'draft_receipts', 'RECEIPT', 'receipt_id'],
  ]) {
    const vouchers = (await query(`SELECT voucher_id FROM dbo.${lines} WHERE ba_id = @baId AND voucher_id IS NOT NULL
      UNION SELECT voucher_id FROM dbo.${drafts} WHERE ba_id = @baId AND voucher_id IS NOT NULL`, params)).recordset;
    await query(`DELETE FROM dbo.ledger_entries WHERE source_type = '${src}' AND source_id IN (SELECT ${id} FROM dbo.${lines} WHERE ba_id = @baId)`, params);
    await query(`DELETE FROM dbo.${lines} WHERE ba_id = @baId`, params);
    await query(`DELETE FROM dbo.${drafts} WHERE ba_id = @baId`, params);
    for (const { voucher_id: vid } of vouchers) await query(`DELETE FROM dbo.${table} WHERE voucher_id = @vid`, { vid });
  }
  await cleanupFixtures({ customerId: customer.customer_id, ba_id: customer.ba_id, regionId: region.region_id });
}

const shows = (page, text) => () => page.evaluate((t) => [
  ...[...document.querySelectorAll('input, textarea')].map((i) => i.value),
  ...[...document.querySelectorAll('tbody')].map((b) => b.textContent),
].some((v) => v.replace(/,/g, '').includes(t)), text);

const menu = (label) => async (hh, win) => (await hh.menuItem(win, '2.DATA ENTRY', label)).click();

async function postedStaysGone(t, { pageLabel, otherLabel, makeDraft }) {
  const fx = await makeCustomer();
  t.after(() => removeAll(fx));
  await makeDraft(fx, 7351);

  const session = await h.launchApp();
  t.after(() => session.close());
  const { app, win } = session;
  await h.login(win);
  const open = () => h.openInNewWindow(app, () => menu(pageLabel)(h, win));

  let page = await open();
  assert.equal(await h.eventually(shows(page, '7351'), true, 15000), true, 'opens on the unposted voucher');
  const other = await h.openInNewWindow(app, () => menu(otherLabel)(h, win)); // loads the drafts now
  await h.click(page, 'Post');
  assert.equal(await h.eventually(shows(page, '7351'), false), false, 'Post clears the form');

  // The other window saves something of its own — it must not put the posted voucher back.
  await h.click(other, 'New');
  await other.keyboard.type('5');
  await other.waitForTimeout(1000);

  await page.close();
  page = await open();
  await page.waitForTimeout(2500);
  assert.equal(await shows(page, '7351')(), false, 'reopened: the posted voucher must not come back');
  assert.equal(await h.filterValue(page)(), 'unposted');
}

test('Payments: a posted voucher never comes back from another window', async (t) => {
  await postedStaysGone(t, {
    pageLabel: 'PAYMENTS (NAAM)', otherLabel: 'RECEIPTS (JAMMA)',
    makeDraft: async (fx, amount) => {
      const v = await expenseVouchersService.create({ voucher_date: '2026-09-30' }, null);
      await draftExpensesService.create({ voucher_id: v.voucher_id, ba_id: fx.customer.ba_id, expense_date: '2026-09-30', amount, payment_mode: 'CASH' }, null, undefined);
    },
  });
});

test('Receipts: a posted voucher never comes back from another window', async (t) => {
  await postedStaysGone(t, {
    pageLabel: 'RECEIPTS (JAMMA)', otherLabel: 'PAYMENTS (NAAM)',
    makeDraft: async (fx, amount) => {
      const v = await receiptVouchersService.create({ voucher_date: '2026-09-30' }, null);
      await draftReceiptsService.create({ voucher_id: v.voucher_id, ba_id: fx.customer.ba_id, receipt_date: '2026-09-30', amount, payment_mode: 'CASH' }, null, undefined);
    },
  });
});

test('Payments: a new entry on an older voucher asks first, and can go on a new voucher for today', async (t) => {
  const fx = await makeCustomer();
  t.after(() => removeAll(fx));
  const old = await expenseVouchersService.create({ voucher_date: '2026-09-30' }, null);
  await draftExpensesService.create({ voucher_id: old.voucher_id, ba_id: fx.customer.ba_id, expense_date: '2026-09-30', amount: 7351, payment_mode: 'CASH' }, null, undefined);

  const session = await h.launchApp();
  t.after(() => session.close());
  const { app, win } = session;
  await h.login(win);
  const page = await h.openInNewWindow(app, () => menu('PAYMENTS (NAAM)')(h, win));
  assert.equal(await h.eventually(shows(page, '7351'), true, 15000), true, 'opens on the older unposted voucher');

  // Detail + New adds an entry to the voucher on screen.
  await page.locator('input[type="radio"][name$="edit-scope"]').nth(1).check();
  await h.click(page, 'New');
  const account = page.locator('input[placeholder="Type an account name, or press Enter to search..."]');
  await account.fill(fx.customer.name);
  await account.press('Enter');
  await page.waitForTimeout(800);
  await page.keyboard.press('Enter'); // pick the match in the search popup
  await page.waitForTimeout(800);
  const amount = page.locator('input[type="number"]:not([disabled])').first();
  await amount.fill('4242');
  await amount.focus();
  const question = page.getByText('This voucher is from an earlier day');
  for (let i = 0; i < 6 && !(await question.isVisible()); i++) {
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
  }
  assert.equal(await question.isVisible(), true, 'asks before adding to a voucher from an earlier day');
  await page.getByRole('button', { name: 'New voucher for today' }).click();
  await page.waitForTimeout(1500);

  const oldLines = (await expenseVouchersService.getById(old.voucher_id)).lines.map((l) => Number(l.amount));
  assert.deepEqual(oldLines, [7351], 'the older voucher is untouched');
  const placed = (await query(`SELECT v.voucher_id, CONVERT(char(10), v.voucher_date, 120) AS d FROM dbo.draft_expenses e
    JOIN dbo.expense_vouchers v ON v.voucher_id = e.voucher_id WHERE e.ba_id = @baId AND e.amount = 4242`, { baId: fx.customer.ba_id })).recordset;
  assert.equal(placed.length, 1, 'the entry is saved once');
  assert.notEqual(placed[0].voucher_id, old.voucher_id, 'on a new voucher');
  const d = new Date();
  const todayLocal = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.equal(placed[0].d, todayLocal, 'dated today');
  assert.equal(await h.eventually(shows(page, '4242'), true), true, 'and that new voucher is on screen');
});

// Rows left behind (client screenshot, 2026-12-16): unposted lines all shared one React key, so
// after Post the grid kept showing old rows while the entry count and totals read 0.
test('Payments: after Post no old rows stay in the grid', async (t) => {
  const fx = await makeCustomer();
  t.after(() => removeAll(fx));
  const v = await expenseVouchersService.create({ voucher_date: '2026-09-30' }, null);
  for (const amount of [7351, 7352, 7353, 7354]) {
    await draftExpensesService.create({ voucher_id: v.voucher_id, ba_id: fx.customer.ba_id, expense_date: '2026-09-30', amount, payment_mode: 'CASH' }, null, undefined);
  }
  const session = await h.launchApp();
  t.after(() => session.close());
  const { app, win } = session;
  await h.login(win);
  const page = await h.openInNewWindow(app, () => menu('PAYMENTS (NAAM)')(h, win));
  assert.equal(await h.eventually(shows(page, '7354'), true, 15000), true, 'opens on the voucher');
  await h.click(page, 'Post');
  await page.waitForTimeout(1500);
  const left = await page.evaluate(() => [...document.querySelectorAll('tbody')].map((b) => b.textContent).join(' '));
  for (const amount of ['7351', '7352', '7353', '7354']) {
    assert.equal(left.replace(/,/g, '').includes(amount), false, `row ${amount} must not stay on screen after Post`);
  }
  assert.equal(await page.getByText('No payments added yet').isVisible(), true, 'the grid is empty');
});

test.after(() => closePool());
