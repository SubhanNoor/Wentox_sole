// A list that opens one account in place (Business Ledger, Customer Balances, ...) must come back
// where it was left, not at the top (per the user, 2026-12-09). The ledger itself opens at the top.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { closePool } = require('../src/db/pool');

const scrollTop = (page) => page.evaluate(() => document.querySelector('.app-main').scrollTop);

// Shrinks the window so the short test-database lists scroll, scrolls the list part way, opens the
// last row on screen, goes back, and checks the list is where it was.
async function check(app, page, label, backText) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => { w.unmaximize(); w.setSize(1100, 420); }));
  await page.locator('tbody tr').first().waitFor();
  await page.waitForTimeout(500);
  const target = await page.evaluate(() => {
    const main = document.querySelector('.app-main');
    main.scrollTop = Math.floor((main.scrollHeight - main.clientHeight) / 2);
    return main.scrollTop;
  });
  assert.ok(target > 50, `${label}: the list scrolls (scrolled to ${target})`);
  await page.waitForTimeout(300);
  // Opens the lowest clickable row that is on screen inside the scrolled list.
  const idx = await page.evaluate(() => {
    const main = document.querySelector('.app-main').getBoundingClientRect();
    const rows = [...document.querySelectorAll('tbody tr.report-row-link')];
    let pick = -1;
    rows.forEach((r, i) => { const b = r.getBoundingClientRect(); if (b.top > main.top + 120 && b.bottom < main.bottom) pick = i; });
    return pick;
  });
  assert.ok(idx >= 0, `${label}: a row is on screen`);
  await page.locator('tbody tr.report-row-link').nth(idx).click();
  await page.getByText(backText).first().waitFor();
  assert.equal(await h.eventually(() => scrollTop(page), 0), 0, `${label}: the ledger opens at the top`);
  await page.getByText(backText).first().click();
  const back = await h.eventually(() => scrollTop(page), target);
  assert.ok(Math.abs(back - target) <= 2, `${label}: back at ${back}, left at ${target}`);
}

test('Back to the list keeps the list where it was scrolled', async (t) => {
  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);

  const [bl] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, '3.ACCOUNT REPORTS', 'BUSINESS ACCOUNT LEDGER (KHAATA)')).click()]);
  await bl.waitForLoadState('domcontentloaded');
  await check(app, bl, 'Business Ledger', 'Back to list');
  await bl.close();

  const [cb] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, '3.ACCOUNT REPORTS', 'CUSTOMER BALANCES')).click()]);
  await cb.waitForLoadState('domcontentloaded');
  await check(app, cb, 'Customer Balances', 'Back to Overall Trail Balances');
  await cb.close();
});

test.after(() => closePool());
