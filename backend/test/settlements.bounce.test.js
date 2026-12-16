// Migration 051: a direct settlement paid by cheque can be marked bounced. Per the user
// (2026-12-11): both parties are restored, "bounce all lines" takes every standing line of the same
// cheque, Undo Bounce exists — and the cheque 10948663 double credit (046/047) must not be
// possible here: no re-credit path, undo refused once the cheque was entered again.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { query, closePool } = require('../src/db/pool');
const settlementsService = require('../src/services/settlements.service');
const receiptsService = require('../src/services/receipts.service');
const reportsService = require('../src/services/reports.service');
const booksCheckRepository = require('../src/repositories/booksCheck.repository');
const { setupChequeFixtures, uniqueName } = require('../testlib/fixtures');
const { cleanupFixtures } = require('../testlib/cleanup');

const DAY = '2026-03-10';
const BOUNCE_DAY = '2026-03-15';

async function balanceOf(baId) {
  const r = await query('SELECT ISNULL(SUM(debit), 0) - ISNULL(SUM(credit), 0) AS net FROM dbo.ledger_entries WHERE ba_id = @id', { id: baId });
  return Number(r.recordset[0].net);
}

async function bounceRows(settlementId) {
  const r = await query("SELECT ba_id, debit, credit, entry_date FROM dbo.ledger_entries WHERE source_type = 'SETTLEMENT_BOUNCE' AND source_id = @id ORDER BY entry_id", { id: settlementId });
  return r.recordset;
}

// Extra settlements must be cleaned up BEFORE the accounts they name — register before the fixture.
function trackExtra(t, ids) {
  t.after(async () => { for (const id of ids) await cleanupFixtures({ settlementId: id }); });
}

async function postedChequeSettlement(customer, vendor, chequeNo, amount) {
  const st = await settlementsService.create({
    settlement_date: DAY, from_ba_id: customer.ba_id, to_ba_id: vendor.ba_id, amount,
    payment_mode: 'CHEQUE', cheque_no: chequeNo, cheque_date: DAY,
  }, null, undefined);
  await settlementsService.post(st.settlement_id, null, undefined);
  return st.settlement_id;
}

async function bookProblemsFor(id) {
  return (await booksCheckRepository.doublePostings()).filter((p) => p.problem.includes('ettlement') && p.doc_id === id);
}

test('bounce restores both parties, keeps the original pair, and locks the settlement', async (t) => {
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const before = { c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) };
  const id = await postedChequeSettlement(customer, vendor, uniqueName('BNC').slice(0, 20), 7000);
  created.settlementId = id;

  await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY, reason: 'Insufficient funds' }, null, undefined);

  assert.equal(await balanceOf(customer.ba_id), before.c, 'debtor owes the full amount again');
  assert.equal(await balanceOf(vendor.ba_id), before.v, 'we owe the creditor again');
  const rows = await bounceRows(id);
  assert.equal(rows.length, 2, 'one bounce pair');
  assert.ok(rows.every((r) => r.entry_date.toISOString().slice(0, 10) === BOUNCE_DAY), 'dated the bounce date');
  const orig = await query("SELECT COUNT(*) AS n FROM dbo.ledger_entries WHERE source_type = 'SETTLEMENT' AND source_id = @id", { id });
  assert.equal(orig.recordset[0].n, 2, 'original settlement pair untouched');

  await assert.rejects(settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined), { code: 'SETTLEMENT_ALREADY_BOUNCED' });
  await assert.rejects(settlementsService.unpost(id, null, undefined), { code: 'SETTLEMENT_BOUNCED' });
  assert.equal((await bounceRows(id)).length, 2, 'a refused second bounce / unpost wrote nothing');

  assert.deepEqual(await bookProblemsFor(id), [], 'Books Check is clean');
});

test('two bounces at once: only one goes through', async (t) => {
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const id = await postedChequeSettlement(customer, vendor, uniqueName('BNC').slice(0, 20), 3000);
  created.settlementId = id;
  const results = await Promise.allSettled([
    settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined),
    settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await bounceRows(id)).length, 2, 'exactly one bounce pair');
});

test('bad dates and non-cheque settlements are refused', async (t) => {
  const extra = [];
  trackExtra(t, extra);
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const id = await postedChequeSettlement(customer, vendor, uniqueName('BNC').slice(0, 20), 1000);
  created.settlementId = id;
  await assert.rejects(settlementsService.bounce(id, { bounced_date: '2026-03-01' }, null, undefined), /before the settlement date/);
  await assert.rejects(settlementsService.bounce(id, { bounced_date: '2099-01-01' }, null, undefined), /future/);

  const cash = await settlementsService.create({
    settlement_date: DAY, from_ba_id: customer.ba_id, to_ba_id: vendor.ba_id, amount: 500, payment_mode: 'CASH',
  }, null, undefined);
  extra.push(cash.settlement_id);
  await settlementsService.post(cash.settlement_id, null, undefined);
  await assert.rejects(settlementsService.bounce(cash.settlement_id, { bounced_date: BOUNCE_DAY }, null, undefined), { code: 'NOT_A_CHEQUE' });
});

test('bounce all lines: every standing line of the same cheque, nothing else', async (t) => {
  const extra = [];
  trackExtra(t, extra);
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const no = uniqueName('BNC').slice(0, 20);
  const a = await postedChequeSettlement(customer, vendor, no, 1000);
  created.settlementId = a;
  const b = await postedChequeSettlement(customer, vendor, ` ${no} `, 2000); // same paper, stray spaces
  extra.push(b);
  const other = await postedChequeSettlement(customer, vendor, uniqueName('OTH').slice(0, 20), 4000);
  extra.push(other);

  const bounced = await settlementsService.bounce(a, { bounced_date: BOUNCE_DAY, all_lines: true }, null, undefined);
  assert.deepEqual(bounced.map((s) => s.settlement_id).sort(), [a, b].sort());
  assert.equal((await bounceRows(a)).length, 2);
  assert.equal((await bounceRows(b)).length, 2);
  assert.equal((await bounceRows(other)).length, 0, 'a different cheque is not touched');
});

test('undo bounce removes exactly the bounce pair; refused once the cheque was entered again', async (t) => {
  const extra = [];
  trackExtra(t, extra);
  const { customer, vendor, bank, created } = await setupChequeFixtures(t);
  const before = { c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) };
  const no = uniqueName('BNC').slice(0, 20);
  const id = await postedChequeSettlement(customer, vendor, no, 9000);
  created.settlementId = id;
  const settled = { c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) };

  await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined);
  await settlementsService.undoBounce(id, null, undefined);
  assert.equal((await bounceRows(id)).length, 0, 'bounce pair gone');
  assert.deepEqual({ c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) }, settled, 'back to settled — not credited twice');
  await assert.rejects(settlementsService.undoBounce(id, null, undefined), { code: 'NOT_BOUNCED' });

  // Bounce again, then the same cheque is entered again as a new settlement: undo must refuse.
  await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined);
  const again = await postedChequeSettlement(customer, vendor, no, 9000);
  extra.push(again);
  await assert.rejects(settlementsService.undoBounce(id, null, undefined), { code: 'SETTLEMENT_REENTERED' });
  assert.equal((await bounceRows(id)).length, 2, 'refused undo changed nothing');
  void before; void bank;
});

test('undo bounce refused when the cheque was entered again as a receipt', async (t) => {
  const receipts = [];
  t.after(async () => { for (const id of receipts) await cleanupFixtures({ receiptId: id }); });
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const no = uniqueName('BNC').slice(0, 20);
  const id = await postedChequeSettlement(customer, vendor, no, 5000);
  created.settlementId = id;
  await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined);

  const receipt = await receiptsService.create({
    ba_id: customer.ba_id, receipt_date: BOUNCE_DAY, amount: 5000, payment_mode: 'CHEQUE',
    cheque_no: no, cheque_date: BOUNCE_DAY,
  }, null, undefined);
  receipts.push(receipt.receipt_id);
  await receiptsService.post(receipt.receipt_id, undefined);

  await assert.rejects(settlementsService.undoBounce(id, null, undefined), { code: 'SETTLEMENT_REENTERED' });
});

test('cash book and ledgers label the bounce as its own type', async (t) => {
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const id = await postedChequeSettlement(customer, vendor, uniqueName('BNC').slice(0, 20), 2500);
  created.settlementId = id;
  await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY, reason: 'Account closed' }, null, undefined);

  const book = await reportsService.cashBook({ date_from: BOUNCE_DAY, date_to: BOUNCE_DAY });
  const rows = book.rows.filter((r) => r.source_type === 'SETTLEMENT_BOUNCE' && r.source_id === id);
  assert.equal(rows.length, 2, 'the bounce prints on its date, FROM and TO');
  assert.ok(rows.every((r) => /Bounced — settlement (to|by) .* reversed/.test(r.remarks || r.narration || '')), JSON.stringify(rows.map((r) => r.remarks || r.narration)));
});

test('return: same postings as a bounce, labelled returned, reason required, undoable', async (t) => {
  const { customer, vendor, created } = await setupChequeFixtures(t);
  const settledBefore = { c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) };
  const id = await postedChequeSettlement(customer, vendor, uniqueName('RET').slice(0, 20), 6000);
  created.settlementId = id;
  const settled = { c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) };

  await assert.rejects(settlementsService.bounce(id, { bounced_date: BOUNCE_DAY, mode: 'RETURNED' }, null, undefined), /reason is required/);
  await assert.rejects(settlementsService.bounce(id, { bounced_date: BOUNCE_DAY, mode: 'LOST' }, null, undefined), /mode must be/);
  assert.equal((await bounceRows(id)).length, 0, 'refused returns wrote nothing');

  const [st] = await settlementsService.bounce(id, { bounced_date: BOUNCE_DAY, mode: 'RETURNED', reason: 'Wrong date' }, null, undefined);
  assert.equal(st.bounce_type, 'RETURNED');
  assert.deepEqual({ c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) }, settledBefore, 'both parties restored');
  await assert.rejects(settlementsService.bounce(id, { bounced_date: BOUNCE_DAY }, null, undefined), /already marked returned/);
  await assert.rejects(settlementsService.unpost(id, null, undefined), { code: 'SETTLEMENT_BOUNCED' });

  const book = await reportsService.cashBook({ date_from: BOUNCE_DAY, date_to: BOUNCE_DAY });
  const rows = book.rows.filter((r) => r.source_type === 'SETTLEMENT_BOUNCE' && r.source_id === id);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => /^Returned — settlement (to|by) /.test(r.remarks || r.narration || '')), JSON.stringify(rows.map((r) => r.remarks || r.narration)));

  const undone = await settlementsService.undoBounce(id, null, undefined);
  assert.equal(undone.bounce_type, null);
  assert.deepEqual({ c: await balanceOf(customer.ba_id), v: await balanceOf(vendor.ba_id) }, settled, 'back to settled');
  assert.deepEqual(await bookProblemsFor(id), []);
});

test.after(async () => {
  await closePool();
});
