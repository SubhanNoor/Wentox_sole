// Report print preview: clicking a row outlines it in blue, as in the old software (per the user,
// 2026-12-22); clicking it again clears it, Down/Up move it. Only the on-screen preview carries the
// outline — never the hidden master copy that actually prints/exports. Checked on the Business
// Ledger, on its page and in its preview; every report table shares lib/reportRowSelect.ts.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');
const { closePool } = require('../src/db/pool');

test('print preview: a clicked row is selected with a blue outline', async (t) => {
  const { app, win, close } = await h.launchApp();
  t.after(close);
  await h.login(win);

  const [bl] = await Promise.all([app.waitForEvent('window'), (await h.menuItem(win, '3.ACCOUNT REPORTS', 'BUSINESS ACCOUNT LEDGER (KHAATA)')).click()]);
  await bl.waitForLoadState('domcontentloaded');
  await bl.locator('tbody tr', { hasText: 'TEST-CUSTOMER' }).first().click();
  await bl.getByText('Back to list').waitFor();

  // The report drawn on the page itself (behind the print preview) behaves the same.
  const pageRows = bl.locator('table.excel-print-table tbody tr');
  await pageRows.nth(1).waitFor();
  const pageSelected = () => bl.evaluate(() => [...document.querySelectorAll('table.excel-print-table tbody tr')]
    .findIndex((r) => r.classList.contains('report-row-selected')));
  await pageRows.nth(1).click();
  assert.equal(await pageSelected(), 1, 'page: clicked row is selected');
  assert.equal(await pageRows.nth(1).evaluate((r) => getComputedStyle(r).outlineColor), 'rgb(37, 99, 235)', 'page: blue outline');
  if (process.env.E2E_SHOTS) await bl.screenshot({ path: `${process.env.E2E_SHOTS}/page-row-selected.png` });
  await bl.keyboard.press('ArrowUp');
  assert.equal(await pageSelected(), 0, 'page: Up moves the selection');
  await bl.keyboard.press('ArrowDown');
  assert.equal(await pageSelected(), 1, 'page: Down moves the selection');
  await bl.emulateMedia({ media: 'print' });
  assert.equal(await pageRows.nth(1).evaluate((r) => getComputedStyle(r).outlineStyle), 'none', 'page: never outlined in print');
  await bl.emulateMedia({ media: 'screen' });
  await bl.locator('input[placeholder="Search date, type, inv #, narration, amount..."]').fill('x');
  assert.equal(await pageSelected(), -1, 'page: typing in the search clears the selection');
  await bl.locator('input[placeholder="Search date, type, inv #, narration, amount..."]').fill('');
  const [pv] = await Promise.all([app.waitForEvent('window'), bl.getByRole('button', { name: /Show Print Preview/ }).click()]);
  await pv.waitForLoadState('domcontentloaded');

  const rows = pv.locator('.report-preview-sheet tbody tr');
  await rows.nth(2).waitFor({ timeout: 20000 });
  const selected = pv.locator('.report-preview-sheet tbody tr.report-row-selected');
  const selectedIndex = () => pv.evaluate(() => [...document.querySelectorAll('.report-preview-sheet tbody tr')]
    .findIndex((r) => r.classList.contains('report-row-selected')));

  await rows.nth(1).click();
  assert.equal(await selectedIndex(), 1, 'clicked row is selected');
  const outline = await selected.evaluate((r) => ({ color: getComputedStyle(r).outlineColor, width: parseFloat(getComputedStyle(r).outlineWidth) }));
  assert.equal(outline.color, 'rgb(37, 99, 235)', 'selected row has a blue outline');
  assert.ok(outline.width >= 1.5, `outline is ~2px (screen scaling may round it), got ${outline.width}`);
  if (process.env.E2E_SHOTS) await pv.screenshot({ path: `${process.env.E2E_SHOTS}/preview-row-selected.png` });

  await rows.nth(2).click();
  assert.equal(await selectedIndex(), 2, 'clicking another row moves the selection');
  assert.equal(await selected.count(), 1, 'only one row is ever selected');
  await pv.keyboard.press('ArrowUp');
  assert.equal(await selectedIndex(), 1, 'Up moves the selection');
  await pv.keyboard.press('ArrowDown');
  assert.equal(await selectedIndex(), 2, 'Down moves the selection');

  assert.equal(await pv.locator('#report-modal-print-content .report-row-selected').count(), 0, 'the printed copy is never outlined');

  await rows.nth(2).click();
  assert.equal(await selected.count(), 0, 'clicking the selected row again clears it');
});

test.after(() => closePool());
