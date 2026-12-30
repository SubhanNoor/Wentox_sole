// Receipts and Payments → Weekly / Monthly / Overall Records: the search box finds a voucher by its
// account (name or code) and by its narration — the line's details/remarks or the voucher's own
// remarks (per the user, 2026-12-21; it used to look at the account name only).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { query, closePool } = require('../src/db/pool');
const { makeCustomer } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');

const d = new Date();
const TODAY = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const PAGES = [
  {
    menuLabel: 'RECEIPTS (JAMMA)', table: 'receipts', idColumn: 'receipt_id', dateColumn: 'receipt_date',
    voucherTable: 'receipt_vouchers', sourceTypes: "'RECEIPT', 'COMMISSION'",
    vouchers: require('../src/services/receiptVouchers.service'), drafts: require('../src/services/draftReceipts.service'),
    poster: null, // receipt posting takes the user id, payment posting the whole session
  },
  {
    menuLabel: 'PAYMENTS (NAAM)', table: 'expenses', idColumn: 'expense_id', dateColumn: 'expense_date',
    voucherTable: 'expense_vouchers', sourceTypes: "'EXPENSE'",
    vouchers: require('../src/services/expenseVouchers.service'), drafts: require('../src/services/draftExpenses.service'),
    poster: { userId: null, role: 'ADMIN' },
  },
];

for (const p of PAGES) {
  test(`${p.menuLabel}: records search matches account and narration`, async (t) => {
    const fx = await makeCustomer();
    const voucherIds = [];
    t.after(async () => {
      const params = { baId: fx.customer.ba_id };
      await query(`DELETE FROM dbo.ledger_entries WHERE source_type IN (${p.sourceTypes})
        AND source_id IN (SELECT ${p.idColumn} FROM dbo.${p.table} WHERE ba_id = @baId)`, params);
      await query(`DELETE FROM dbo.${p.table} WHERE ba_id = @baId`, params);
      await query(`DELETE FROM dbo.draft_${p.table} WHERE ba_id = @baId`, params);
      for (const id of voucherIds) await query(`DELETE FROM dbo.${p.voucherTable} WHERE voucher_id = @id`, { id });
      await cleanupFixtures({ customerId: fx.customer.customer_id, ba_id: fx.customer.ba_id, regionId: fx.region.region_id });
    });

    const voucher = await p.vouchers.create({ voucher_date: TODAY, remarks: 'Vchnarr header' }, null);
    voucherIds.push(voucher.voucher_id);
    await p.drafts.create({
      voucher_id: voucher.voucher_id, ba_id: fx.customer.ba_id, [p.dateColumn]: TODAY,
      amount: 500, payment_mode: 'CASH', details: 'Detnarr eid', remarks: 'Remnarr advance',
    }, null, undefined);
    await p.drafts.create({
      voucher_id: voucher.voucher_id, ba_id: fx.customer.ba_id, [p.dateColumn]: TODAY,
      amount: 377, payment_mode: 'CASH', details: 'Otherline',
    }, null, undefined);
    const posted = await p.vouchers.post(voucher.voucher_id, p.poster);
    assert.equal(posted.failed?.length ?? 0, 0, `fixture voucher should post: ${JSON.stringify(posted.failed)}`);
    // An older voucher on the same account: the records list runs oldest first (per the user,
    // 2026-12-29), so on Overall it must come before today's.
    const OLDER = `${d.getFullYear()}-01-15`;
    const older = await p.vouchers.create({ voucher_date: OLDER, remarks: 'Vchold earlier' }, null);
    voucherIds.push(older.voucher_id);
    await p.drafts.create({
      voucher_id: older.voucher_id, ba_id: fx.customer.ba_id, [p.dateColumn]: OLDER, amount: 9999, payment_mode: 'CASH',
    }, null, undefined);
    const postedOlder = await p.vouchers.post(older.voucher_id, p.poster);
    assert.equal(postedOlder.failed?.length ?? 0, 0, `older voucher should post: ${JSON.stringify(postedOlder.failed)}`);
    const account = (await query('SELECT code, name FROM dbo.business_accounts WHERE ba_id = @id', { id: fx.customer.ba_id })).recordset[0];

    const { app, win, close } = await h.launchApp();
    t.after(close);
    await h.login(win);
    const page = await h.openInNewWindow(app, async () => (await h.menuItem(win, '2.DATA ENTRY', p.menuLabel)).click());

    for (const tab of ['Weekly', 'Monthly', 'Overall']) {
      await page.getByRole('button', { name: `${tab} Records` }).click();
      const search = page.locator('input[placeholder="Search by account or narration..."]');
      await search.waitFor();
      if (tab === 'Overall') {
        // Oldest first — even though the older voucher's total (9,999) is the bigger one.
        await search.fill(account.name);
        const order = page.locator('tbody tr', { hasText: /Vchold earlier|Vchnarr header/ });
        assert.equal(await h.eventually(() => order.count(), 2), 2, 'Overall: both vouchers listed');
        assert.match(await order.nth(0).innerText(), /Vchold earlier/, 'Overall: the older voucher comes first');
        assert.match(await order.nth(1).innerText(), /Vchnarr header/, 'Overall: the newer voucher comes after');
      }
      const ours = page.locator('tbody tr', { hasText: 'Vchnarr header' });
      for (const text of [account.name, account.code, 'detnarr', 'REMNARR', 'vchnarr', 'advance detnarr']) {
        await search.fill('zzz-no-such-record');
        assert.equal(await h.eventually(() => ours.count(), 0), 0, `${tab}: nonsense hides the voucher`);
        await search.fill(text);
        assert.equal(await h.eventually(() => ours.count(), 1), 1, `${tab}: "${text}" finds the voucher`);
      }
      // The row names its account by code and name, so same-named accounts can be told apart.
      const rowText = await ours.first().innerText();
      assert.ok(rowText.includes(account.code) && rowText.includes(account.name), `${tab}: row shows account code and name`);
      assert.ok(rowText.includes('Detnarr eid · Remnarr advance'), `${tab}: Remarks shows the line's narration`);
      await ours.first().click();
      // The voucher opens with the list's search ("advance detnarr") in its own search box.
      const detailSearch = page.locator('input[placeholder="Search this voucher: account, narration, amount..."]');
      assert.equal(await detailSearch.inputValue(), 'advance detnarr', `${tab}: voucher search starts with the list's`);
      const line = page.locator('tbody tr', { hasText: 'Detnarr eid' });
      const other = page.locator('tbody tr', { hasText: 'Otherline' });
      await line.waitFor();
      assert.equal(await other.count(), 0, `${tab}: non-matching line hidden`);
      await detailSearch.fill('');
      assert.equal(await h.eventually(() => other.count(), 1), 1, `${tab}: cleared search shows every line`);
      await detailSearch.fill('377');
      assert.equal(await h.eventually(() => line.count(), 0), 0, `${tab}: amount search hides the other line`);
      assert.equal(await other.count(), 1, `${tab}: amount search keeps its line`);
      // The voucher's header (Back, title, Unpost, its search) and the column headings stay put while
      // the entries scroll — the app-wide pinned-header rule (StickyFilter). A tall filler row (as a long
      // voucher would be) makes the page scroll.
      await page.evaluate(() => {
        const filler = document.createElement('tr');
        filler.id = 'e2e-filler';
        filler.innerHTML = '<td colspan="7" style="height:3000px"></td>';
        document.querySelector('.card-white table tbody').appendChild(filler);
        const main = document.querySelector('.app-main');
        main.scrollTop = main.scrollHeight;
      });
      await page.waitForTimeout(300);
      const pinned = await page.evaluate(() => {
        const main = document.querySelector('.app-main').getBoundingClientRect();
        const inView = (el) => { const r = el.getBoundingClientRect(); return r.top >= main.top - 1 && r.bottom <= main.top + 400; };
        const back = [...document.querySelectorAll('button')].find((b) => /Back to/.test(b.textContent));
        const search = document.querySelector('input[placeholder^="Search this voucher"]');
        const th = document.querySelector('.card-white table thead th');
        return {
          scrolled: document.querySelector('.app-main').scrollTop > 1000,
          back: inView(back), search: inView(search), heading: inView(th),
          headingBelowSearch: th.getBoundingClientRect().top >= search.getBoundingClientRect().bottom,
        };
      });
      assert.deepEqual(pinned, { scrolled: true, back: true, search: true, heading: true, headingBelowSearch: true }, `${tab}: voucher header pinned while scrolling`);
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${p.table}-${tab}-scrolled.png` });
      await page.evaluate(() => { document.getElementById('e2e-filler')?.remove(); document.querySelector('.app-main').scrollTop = 0; });
      await detailSearch.fill('zzz-no-such-line');
      await page.getByText('No entries in this voucher match').waitFor();
      await detailSearch.fill('');
      const lineText = await line.innerText();
      assert.ok(lineText.includes(account.code) && lineText.includes(account.name), `${tab}: line shows account code and name`);
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${p.table}-${tab}-detail.png` });
      await page.getByRole('button', { name: /Back to/ }).click();
      await search.waitFor();
      if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${p.table}-${tab}-list.png` });
    }
  });
}

test.after(() => closePool());
