// Service layer: business logic, validation, transactions.
// Throw ApiError for expected failures; use withTransaction for multi-write ops.
//
// Direct Settlement — a debtor of ours pays one of OUR creditors directly, instead of paying us and
// us then paying them. Both obligations shrink; nothing passes through cash, bank or the cheque
// drawer at any point. Distinct from cheque endorsement (cheques.service.js / dbo.cheque_allocations,
// UC-27), which needs a physical cheque already sitting in CHEQUES IN HAND — a settlement needs no
// instrument at all.
const repository = require('../repositories/settlements.repository');
const businessAccountsService = require('./businessAccounts.service');
const receiptVouchersRepository = require('../repositories/receiptVouchers.repository');
// Same weekly/monthly window as receipts.list() — the Receipts records tabs fetch both and put a
// voucher's endorsed lines on its card, so the two must cover exactly the same dates.
const { resolveDateRange } = require('./receipts.service');
const ApiError = require('../errors/ApiError');
const { withTransaction } = require('../db/pool');
const { toISODate, todayISO } = require('../utils/dates');

// A bounced settlement is locked until its bounce is undone: its ledger now holds the bounce pair
// too, and editing, unposting or deleting it underneath that pair would leave the books stating a
// reversal of something that no longer exists.
function assertNotBounced(settlement, action) {
  if (settlement.bounced_date) {
    const what = settlement.bounce_type === 'RETURNED' ? 'returned' : 'bounced';
    throw ApiError.conflict(`This settlement's cheque is marked ${what} — undo the ${what === 'returned' ? 'return' : 'bounce'} before you ${action} it`, 'SETTLEMENT_BOUNCED');
  }
}

async function validate(payload, session) {
  if (!payload.settlement_date) throw ApiError.badRequest('settlement_date is required');
  if (!payload.from_ba_id) throw ApiError.badRequest('from_ba_id is required');
  if (!payload.to_ba_id) throw ApiError.badRequest('to_ba_id is required');
  if (!payload.amount || payload.amount <= 0) throw ApiError.badRequest('amount must be > 0');
  // CK_settlements_distinct blocks this at the DB level too — checked here for a clean 400 rather
  // than a raw constraint violation surfacing from the insert.
  if (payload.from_ba_id === payload.to_ba_id) {
    throw ApiError.badRequest('from_ba_id and to_ba_id must be different accounts');
  }
  // 404s if either side doesn't exist. Deliberately NO check that from_ba_id currently owes us the
  // amount: settling more than the present balance is legitimate (an advance, or a debt that has
  // not been billed yet), and blocking it would reject valid business.
  await businessAccountsService.getById(payload.from_ba_id);
  await businessAccountsService.getById(payload.to_ba_id);
  // UC-03 point 4 — BOTH sides. Endorsing to a Directors-Drawings account is exactly the hole a
  // channel-level role check would have left open.
  await businessAccountsService.assertAccessible(payload.from_ba_id, session);
  await businessAccountsService.assertAccessible(payload.to_ba_id, session);

  // payment_mode is INFORMATION about how the other two parties transacted — it selects no posting
  // target here (unlike receipts.payment_mode), so it is optional. When it IS given it must be a
  // real mode, and a cheque number only makes sense on a CHEQUE.
  if (payload.payment_mode && !['CASH', 'CHEQUE', 'ONLINE'].includes(payload.payment_mode)) {
    throw ApiError.badRequest("payment_mode must be 'CASH', 'ONLINE', or 'CHEQUE'");
  }
  if (payload.payment_mode !== 'CHEQUE' && (payload.cheque_no || payload.cheque_date)) {
    throw ApiError.badRequest('cheque_no/cheque_date are only valid when payment_mode is CHEQUE');
  }
}

function list(filters = {}) {
  return repository.list({ ...filters, ...resolveDateRange(filters) });
}

async function getById(settlementId) {
  const settlement = await repository.findById(settlementId);
  if (!settlement) throw ApiError.notFound('Settlement not found');
  return settlement;
}

function buildFields(payload) {
  return {
    settlement_date: payload.settlement_date,
    from_ba_id: payload.from_ba_id,
    to_ba_id: payload.to_ba_id,
    amount: payload.amount,
    payment_mode: payload.payment_mode || null,
    cheque_no: payload.payment_mode === 'CHEQUE' ? (payload.cheque_no || null) : null,
    cheque_date: payload.payment_mode === 'CHEQUE' ? (payload.cheque_date || null) : null,
    remarks: payload.remarks,
  };
}

// Always created DRAFT — post() is the only thing that writes ledger_entries, same shape as
// transfers/receipts/expenses/purchases.
//
// `voucher_id` (optional): the receipt voucher this endorsement is a line of (migration 041). It
// then takes the voucher's date — the header owns the date on that screen, same as a receipt line —
// and posts/unposts/deletes with the voucher (receiptVouchers.service.js).
async function create(payload, userId, session) {
  await validate(payload, session);
  const fields = buildFields(payload);
  let voucherId = null;
  if (payload.voucher_id) {
    const voucher = await receiptVouchersRepository.findById(payload.voucher_id);
    if (!voucher) throw ApiError.notFound('Receipt voucher not found');
    voucherId = voucher.voucher_id;
    fields.settlement_date = voucher.voucher_date;
  }
  const id = await withTransaction((transaction) => (
    repository.insert(transaction, { ...fields, created_by: userId, voucher_id: voucherId })
  ));
  return getById(id);
}

// Financial edits only while DRAFT — unpost first, same rule as every other posted document.
async function update(settlementId, payload, session) {
  const existing = await getById(settlementId);
  if (existing.status === 'CONFIRMED') {
    throw ApiError.conflict('Unpost the settlement before editing', 'POSTED_LOCK');
  }
  assertNotBounced(existing, 'edit');
  await validate(payload, session);
  const fields = buildFields(payload);
  // A voucher line keeps the voucher's date whatever the entry row sent.
  if (existing.voucher_id != null) fields.settlement_date = existing.settlement_date;
  await repository.update(settlementId, fields);
  return getById(settlementId);
}

// DRAFT-only hard delete — settlements is a transaction table, never soft-deleted.
async function remove(settlementId) {
  const existing = await getById(settlementId);
  if (existing.status === 'CONFIRMED') {
    throw ApiError.conflict('Unpost the settlement before deleting', 'POSTED_LOCK');
  }
  assertNotBounced(existing, 'delete');
  await repository.remove(settlementId);
  return { ok: true };
}

// Post: Dr to_ba_id (our creditor) / Cr from_ba_id (our debtor), source_type 'SETTLEMENT'.
// Both legs are ba_id — no chart account is written, which is what structurally keeps this out of
// every cash/bank/cheque balance rather than relying on each report to remember to exclude it.
// The account guard runs again here, not only on create/update: posting is the moment the money
// actually moves, and the document being posted may have been created by somebody else. Without it
// an ADMIN could leave a draft against a restricted account for a USER to post.
async function post(settlementId, userId, session) {
  const settlement = await getById(settlementId);
  await businessAccountsService.assertAccessible(settlement.from_ba_id, session);
  await businessAccountsService.assertAccessible(settlement.to_ba_id, session);
  if (settlement.status === 'CONFIRMED') {
    throw ApiError.conflict('Settlement is already posted', 'ALREADY_POSTED');
  }

  await withTransaction(async (transaction) => {
    await repository.insertLedgerEntries(transaction, {
      settlementId,
      settlementDate: settlement.settlement_date,
      fromBaId: settlement.from_ba_id,
      toBaId: settlement.to_ba_id,
      fromName: settlement.from_name,
      toName: settlement.to_name,
      amount: settlement.amount,
    });
    // Conditional flip — if a concurrent post already flipped it, this throws and the ledger rows
    // inserted above roll back with the transaction.
    const changed = await repository.setStatus(transaction, settlementId, 'CONFIRMED', userId);
    if (!changed) throw ApiError.conflict('Settlement is already posted', 'ALREADY_POSTED');
  });

  return getById(settlementId);
}

async function unpost(settlementId, userId, session) {
  const settlement = await getById(settlementId);
  await businessAccountsService.assertAccessible(settlement.from_ba_id, session);
  await businessAccountsService.assertAccessible(settlement.to_ba_id, session);
  if (settlement.status !== 'CONFIRMED') {
    throw ApiError.conflict('Settlement is not posted', 'NOT_POSTED');
  }
  // Checked again inside the transaction by CK_settlements_bounced (a bounced row must stay
  // CONFIRMED), so a bounce landing between this read and the status flip still fails the unpost.
  assertNotBounced(settlement, 'unpost');

  await withTransaction(async (transaction) => {
    const changed = await repository.setStatus(transaction, settlementId, 'DRAFT', userId);
    if (!changed) throw ApiError.conflict('Settlement is not posted', 'NOT_POSTED');
    await repository.deleteLedgerEntries(transaction, settlementId);
  });

  return getById(settlementId);
}

// ── Cheque bounce (migration 051) ──────────────────────────────────────────────────────────────
//
// A settlement's cheque never sat in CHEQUES IN HAND, so the cheque bounce flow cannot reach it.
// Bouncing one restores BOTH obligations (per the user, 2026-12-11): the debtor owes us again and
// we owe the creditor again — the mirror of the settlement's own pair, dated the bounce date, under
// its own source_type SETTLEMENT_BOUNCE. The original pair is never touched.
//
// Guarding against the cheque 10948663 double credit (046/047/049) that the cheque flow suffered:
//   - a bounced settlement is terminal: no edit, unpost, delete or re-use. A cheque presented again
//     is a NEW settlement or receipt — there is no "re-credit the old one" path at all;
//   - Undo Bounce deletes the bounce pair instead of posting a re-credit pair, and refuses once the
//     same cheque has been entered again after the bounce (that would credit the debtor twice);
//   - every flip is conditional on the state it leaves, so a double click changes nothing twice;
//   - the Books Check flags a bounced settlement without exactly one bounce pair, and the reverse.

// A DATE column comes back from the driver as UTC midnight — read it in UTC (same as
// cheques.service.js#isoDay), never through the local-time toISODate.
function dbDay(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function chequeRef(settlement) {
  const no = settlement.cheque_no ? String(settlement.cheque_no).trim() : '';
  return no ? `Cheque #${no}` : 'Cheque';
}

function chequeSettlements() {
  return repository.listChequeSettlements();
}

async function assertBounceable(settlement, bouncedDate, session, mode) {
  const verb = mode === 'RETURNED' ? 'returned' : 'bounce';
  await businessAccountsService.assertAccessible(settlement.from_ba_id, session);
  await businessAccountsService.assertAccessible(settlement.to_ba_id, session);
  if (settlement.status !== 'CONFIRMED') {
    throw ApiError.conflict(`Settlement #${settlement.settlement_id} is not posted — only a posted settlement can be ${verb === 'bounce' ? 'bounced' : verb}`, 'NOT_POSTED');
  }
  if (settlement.payment_mode !== 'CHEQUE') {
    throw ApiError.conflict(`Settlement #${settlement.settlement_id} was not paid by cheque`, 'NOT_A_CHEQUE');
  }
  if (settlement.bounced_date) {
    throw ApiError.conflict(`Settlement #${settlement.settlement_id} is already marked ${settlement.bounce_type === 'RETURNED' ? 'returned' : 'bounced'}`, 'SETTLEMENT_ALREADY_BOUNCED');
  }
  if (bouncedDate < dbDay(settlement.settlement_date)) {
    throw ApiError.badRequest(`${verb === 'bounce' ? 'Bounce' : 'Return'} date cannot be before the settlement date (${dbDay(settlement.settlement_date)})`);
  }
}

// payload: { bounced_date, reason?, all_lines?, mode? }. all_lines also bounces every other standing
// line of the same paper cheque (same debtor, same cheque number) — all of them or none, one
// transaction. mode 'RETURNED' (migration 052): the creditor handed the cheque back for a reason
// other than a bank bounce — the same postings, labelled returned, and a reason is required (as on
// an issued cheque's return, the reason is the whole point of telling it apart from a bounce).
async function bounce(settlementId, payload, userId, session) {
  const mode = (payload && payload.mode) || 'BOUNCED';
  if (!['BOUNCED', 'RETURNED'].includes(mode)) throw ApiError.badRequest("mode must be 'BOUNCED' or 'RETURNED'");
  const label = mode === 'RETURNED' ? 'Return' : 'Bounce';
  const bouncedDate = payload && payload.bounced_date ? toISODate(payload.bounced_date) : null;
  if (!bouncedDate) throw ApiError.badRequest(`${label} date is required`);
  if (bouncedDate > todayISO()) throw ApiError.badRequest(`${label} date cannot be in the future`);
  const reason = payload.reason && String(payload.reason).trim() ? String(payload.reason).trim() : null;
  if (mode === 'RETURNED' && !reason) throw ApiError.badRequest('A reason is required to mark a cheque returned');

  const first = await getById(settlementId);
  const ids = [settlementId];
  if (payload.all_lines) ids.push(...await repository.findUnbouncedSiblings(first));

  // Every read and check before the transaction: findById runs on the pool, and would wait on the
  // transaction's own row locks if it ran inside it.
  const settlements = [];
  for (const id of ids) {
    const settlement = id === settlementId ? first : await getById(id);
    await assertBounceable(settlement, bouncedDate, session, mode);
    settlements.push(settlement);
  }

  await withTransaction(async (transaction) => {
    for (const settlement of settlements) {
      const claimed = await repository.markBounced(transaction, settlement.settlement_id, { bouncedDate, reason, userId, mode });
      if (!claimed) {
        throw ApiError.conflict(`Settlement #${settlement.settlement_id} was changed meanwhile (already bounced/returned or unposted) — reload and try again`, 'SETTLEMENT_ALREADY_BOUNCED');
      }
      await repository.insertBounceEntries(transaction, {
        settlementId: settlement.settlement_id,
        bouncedDate,
        fromBaId: settlement.from_ba_id,
        toBaId: settlement.to_ba_id,
        fromName: settlement.from_name,
        toName: settlement.to_name,
        amount: settlement.amount,
        chequeRef: chequeRef(settlement),
        mode,
      });
    }
  });

  return Promise.all(ids.map((id) => getById(id)));
}

async function undoBounce(settlementId, userId, session) {
  const settlement = await getById(settlementId);
  await businessAccountsService.assertAccessible(settlement.from_ba_id, session);
  await businessAccountsService.assertAccessible(settlement.to_ba_id, session);
  if (!settlement.bounced_date) {
    throw ApiError.conflict('This settlement is not marked bounced or returned', 'NOT_BOUNCED');
  }
  const what = settlement.bounce_type === 'RETURNED' ? 'return' : 'bounce';
  const reentries = await repository.findReentries(settlement);
  if (reentries.length) {
    const where = reentries.map((r) => `${r.kind} #${r.doc_id}`).join(', ');
    throw ApiError.conflict(
      `${chequeRef(settlement)} was entered again after it ${what === 'return' ? 'was returned' : 'bounced'} (${where}). Undoing this ${what} would credit `
      + `${settlement.from_name} twice for one cheque — remove or bounce that entry first`,
      'SETTLEMENT_REENTERED',
    );
  }

  await withTransaction(async (transaction) => {
    const cleared = await repository.clearBounced(transaction, settlementId, userId);
    if (!cleared) throw ApiError.conflict('This settlement is not marked bounced or returned', 'NOT_BOUNCED');
    const deleted = await repository.deleteBounceEntries(transaction, settlementId);
    // Exactly one bounce pair is what bounce() writes. Anything else means the books were changed by
    // other means — stop and leave them for the Books Check rather than guess.
    if (deleted !== 2) {
      throw ApiError.conflict(`Expected one bounce posting pair on settlement #${settlementId}, found ${deleted} rows — nothing was changed; see Books Check`, 'BOUNCE_ROWS_MISMATCH');
    }
  });

  return getById(settlementId);
}

// validate/buildFields are also used by receiptVouchers.service.js#saveWithLines.
module.exports = {
  list, getById, create, update, remove, post, unpost, validate, buildFields,
  chequeSettlements, bounce, undoBounce,
};
