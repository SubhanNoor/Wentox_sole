// Sale Bill → Weekly / Monthly / Overall Records: the same fixes as Receipts/Payments records
// (per the user, 2026-12-22) — the search finds a customer's bills by customer name or account code,
// bill / bilty no. or remarks; the list shows each customer's code and their bills' remarks; an
// opened customer has its own search (pre-filled with the list's) and its header stays pinned.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { query, closePool } = require('../src/db/pool');
const draftSaleBillsService = require('../src/services/draftSaleBills.service');
const { setupSaleFixtures, uniqueName } = require('../testlib/fixtures');

const d = new Date();
const TODAY = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function removeSaleDocuments({ customer, variant }) {
  const params = { customerId: customer.customer_id, variantId: variant.variant_id };
  await query(`DELETE FROM dbo.ledger_entries WHERE source_type = 'SALE_BILL'
    AND source_id IN (SELECT bill_id FROM dbo.sale_bills WHERE customer_id = @customerId)`, params);
  await query('DELETE FROM dbo.stock_movements WHERE variant_id = @variantId', params);
  await query('DELETE FROM dbo.sale_bills WHERE customer_id = @customerId', params); // cascades items
  await query(`DELETE FROM dbo.draft_sale_bill_items
    WHERE draft_id IN (SELECT draft_id FROM dbo.draft_sale_bills WHERE customer_id = @customerId)`, params);
  await query('DELETE FROM dbo.draft_sale_bills WHERE customer_id = @customerId', params);
}

async function postBill({ store, customer, variant }, extra) {
  const draft = await draftSaleBillsService.create({
    bill_date: TODAY, store_id: store.store_id, customer_id: customer.customer_id, bill_no: uniqueName('E2E'),
    items: [{ variant_id: variant.variant_id, cartons: 1, rate: 100, discount_percent: 0 }], ...extra,
  }, null);
  await draftSaleBillsService.confirm(draft.draft_id, null);
  return draft;
}

test('Sale Bill records: search, codes, remarks, voucher search and pinned header', async (t) => {
  const fixtureCleanup = [];
  const fx = await setupSaleFixtures({ after: (fn) => fixtureCleanup.push(fn) });
  t.after(async () => {
    await removeSaleDocuments(fx);
    for (const fn of fixtureCleanup) await fn();
  });
  const billA = await postBill(fx, { remarks: 'Sbnarr alpha', bilty_no: 'BLTQ771' });
  await postBill(fx, { remarks: 'Otherbill' });
  const code = (await query('SELECT code FROM dbo.business_accounts WHERE ba_id = @id', { id: fx.customer.ba_id })).recordset[0].code;

  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);
  const page = await h.openInNewWindow(app, () => h.quickMenu(win, 'Sale Bill').click());

  for (const tab of ['Weekly', 'Monthly', 'Overall']) {
    await page.getByRole('button', { name: `${tab} Records` }).click();
    const search = page.locator('input[placeholder="Search customer, code, bill no, bilty, remarks..."]');
    await search.waitFor();
    const ours = page.locator('tbody tr', { hasText: fx.customer.name });
    for (const text of [fx.customer.name, code, billA.bill_no, 'bltq771', 'SBNARR', 'alpha sbnarr']) {
      await search.fill('zzz-no-such-bill');
      assert.equal(await h.eventually(() => ours.count(), 0), 0, `${tab}: nonsense hides the customer`);
      await search.fill(text);
      assert.equal(await h.eventually(() => ours.count(), 1), 1, `${tab}: "${text}" finds the customer`);
    }
    const rowText = await ours.first().innerText();
    assert.ok(rowText.includes(code), `${tab}: row shows the account code`);
    assert.ok(rowText.includes('Sbnarr alpha') && !rowText.includes('Otherbill'), `${tab}: Remarks shows the matching bill's remarks`);

    await ours.first().click();
    const detailSearch = page.locator('input[placeholder="Search these bills: bill no, bilty, sub-customer, remarks..."]');
    assert.equal(await detailSearch.inputValue(), 'alpha sbnarr', `${tab}: opened search starts with the list's`);
    const a = page.locator('tbody tr', { hasText: 'Sbnarr alpha' });
    const b = page.locator('tbody tr', { hasText: 'Otherbill' });
    await a.waitFor();
    assert.equal(await b.count(), 0, `${tab}: non-matching bill hidden`);
    assert.ok((await page.getByRole('heading', { name: /Bills for/ }).innerText()).includes(code), `${tab}: header shows the code`);
    await detailSearch.fill('');
    assert.equal(await h.eventually(() => b.count(), 1), 1, `${tab}: cleared search shows every bill`);
    await detailSearch.fill('zzz-no-such-bill');
    await page.getByText('No bills match').waitFor();
    await detailSearch.fill('');

    // Header, its search and the column headings stay pinned while the bills scroll.
    await page.evaluate(() => {
      const filler = document.createElement('tr');
        filler.id = 'e2e-filler';
      filler.innerHTML = '<td colspan="10" style="height:3000px"></td>';
      document.querySelector('.card-white table tbody').appendChild(filler);
      const main = document.querySelector('.app-main');
      main.scrollTop = main.scrollHeight;
    });
    await page.waitForTimeout(300);
    const pinned = await page.evaluate(() => {
      const main = document.querySelector('.app-main').getBoundingClientRect();
      const inView = (el) => { const r = el.getBoundingClientRect(); return r.top >= main.top - 1 && r.bottom <= main.top + 400; };
      const back = [...document.querySelectorAll('button')].find((x) => /Back to Customers/.test(x.textContent));
      const s = document.querySelector('input[placeholder^="Search these bills"]');
      const th = document.querySelector('.card-white table thead th');
      return {
        scrolled: document.querySelector('.app-main').scrollTop > 1000,
        back: inView(back), search: inView(s), heading: inView(th),
        headingBelowSearch: th.getBoundingClientRect().top >= s.getBoundingClientRect().bottom,
      };
    });
    assert.deepEqual(pinned, { scrolled: true, back: true, search: true, heading: true, headingBelowSearch: true }, `${tab}: header pinned while scrolling`);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/salebill-${tab}-scrolled.png` });
    await page.evaluate(() => { document.getElementById('e2e-filler')?.remove(); document.querySelector('.app-main').scrollTop = 0; });
    await page.getByRole('button', { name: /Back to Customers/ }).click();
    await search.waitFor();
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/salebill-${tab}-list.png` });
  }
});

test.after(() => closePool());
