// Repository layer: SQL only — parameterized queries via mssql named params
// (request.input('name', sql.Type, value) and @name in the query text), no req/res.
const { sql, query, requestWithParams } = require('../db/pool');

async function list(filters = {}) {
  const conditions = [];
  const params = {};

  // A single ba_id matches EITHER side — "show me everything settled against this account" is the
  // question the Account Ledger drill-down asks, and it does not care which direction it went.
  if (filters.ba_id) {
    conditions.push('(s.from_ba_id = @baId OR s.to_ba_id = @baId)');
    params.baId = { type: sql.Int, value: filters.ba_id };
  }
  if (filters.from_ba_id) {
    conditions.push('s.from_ba_id = @fromBaId');
    params.fromBaId = { type: sql.Int, value: filters.from_ba_id };
  }
  if (filters.to_ba_id) {
    conditions.push('s.to_ba_id = @toBaId');
    params.toBaId = { type: sql.Int, value: filters.to_ba_id };
  }
  if (filters.status) {
    conditions.push('s.status = @status');
    params.status = { type: sql.VarChar(10), value: filters.status };
  }
  if (filters.date_from) {
    conditions.push('s.settlement_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    conditions.push('s.settlement_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }
  // Endorsements entered as a receipt voucher's line are reached through that voucher; the
  // Receipts screen's standalone list asks for only the ones that belong to no voucher.
  if (filters.standalone) {
    conditions.push('s.voucher_id IS NULL');
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await query(
    `SELECT s.*, f.name AS from_name, t.name AS to_name, rv.voucher_no
     FROM dbo.settlements s
     JOIN dbo.business_accounts f ON f.ba_id = s.from_ba_id
     JOIN dbo.business_accounts t ON t.ba_id = s.to_ba_id
     LEFT JOIN dbo.receipt_vouchers rv ON rv.voucher_id = s.voucher_id
     ${where}
     ORDER BY s.settlement_date DESC, s.settlement_id DESC`,
    params,
  );
  return result.recordset;
}

async function findById(settlementId) {
  const result = await query(
    `SELECT s.*, f.name AS from_name, t.name AS to_name, rv.voucher_no
     FROM dbo.settlements s
     JOIN dbo.business_accounts f ON f.ba_id = s.from_ba_id
     JOIN dbo.business_accounts t ON t.ba_id = s.to_ba_id
     LEFT JOIN dbo.receipt_vouchers rv ON rv.voucher_id = s.voucher_id
     WHERE s.settlement_id = @settlementId`,
    { settlementId: { type: sql.Int, value: settlementId } },
  );
  return result.recordset[0] || null;
}

// 'DRAFT' passed explicitly even though the column now defaults to it — the same discipline every
// other document table's insert uses, so the create-then-post shape is readable here without
// looking up the DDL.
async function insert(transaction, settlement) {
  const request = requestWithParams(transaction, {
    settlementDate: { type: sql.Date, value: settlement.settlement_date },
    fromBaId: { type: sql.Int, value: settlement.from_ba_id },
    toBaId: { type: sql.Int, value: settlement.to_ba_id },
    amount: { type: sql.Decimal(14, 2), value: settlement.amount },
    paymentMode: { type: sql.VarChar(10), value: settlement.payment_mode ?? null },
    chequeNo: { type: sql.VarChar(50), value: settlement.cheque_no ?? null },
    chequeDate: { type: sql.Date, value: settlement.cheque_date ?? null },
    remarks: { type: sql.NVarChar(500), value: settlement.remarks ?? null },
    createdBy: { type: sql.Int, value: settlement.created_by ?? null },
    voucherId: { type: sql.Int, value: settlement.voucher_id ?? null },
  });
  const result = await request.query(`
    INSERT INTO dbo.settlements (settlement_date, from_ba_id, to_ba_id, amount,
                                 payment_mode, cheque_no, cheque_date, remarks, status, created_by, voucher_id)
    OUTPUT inserted.settlement_id
    VALUES (@settlementDate, @fromBaId, @toBaId, @amount,
            @paymentMode, @chequeNo, @chequeDate, @remarks, 'DRAFT', @createdBy, @voucherId)
  `);
  return result.recordset[0].settlement_id;
}

// `transaction` is optional: a receipt voucher saved whole (receiptVouchers.service.js#saveWithLines)
// edits its endorsed lines inside its own transaction; everything else runs standalone.
async function update(settlementId, settlement, transaction = null) {
  const text = `UPDATE dbo.settlements SET
       settlement_date = @settlementDate, from_ba_id = @fromBaId, to_ba_id = @toBaId,
       amount = @amount, payment_mode = @paymentMode, cheque_no = @chequeNo,
       cheque_date = @chequeDate, remarks = @remarks
     WHERE settlement_id = @settlementId`;
  const params = {
    settlementId: { type: sql.Int, value: settlementId },
    settlementDate: { type: sql.Date, value: settlement.settlement_date },
    fromBaId: { type: sql.Int, value: settlement.from_ba_id },
    toBaId: { type: sql.Int, value: settlement.to_ba_id },
    amount: { type: sql.Decimal(14, 2), value: settlement.amount },
    paymentMode: { type: sql.VarChar(10), value: settlement.payment_mode ?? null },
    chequeNo: { type: sql.VarChar(50), value: settlement.cheque_no ?? null },
    chequeDate: { type: sql.Date, value: settlement.cheque_date ?? null },
    remarks: { type: sql.NVarChar(500), value: settlement.remarks ?? null },
  };
  if (transaction) await requestWithParams(transaction, params).query(text);
  else await query(text, params);
}

async function remove(settlementId, transaction = null) {
  const text = 'DELETE FROM dbo.settlements WHERE settlement_id = @settlementId';
  const params = { settlementId: { type: sql.Int, value: settlementId } };
  if (transaction) await requestWithParams(transaction, params).query(text);
  else await query(text, params);
}

// Whole-voucher delete: its endorsement lines go in the same transaction as its receipt lines.
async function removeByVoucher(transaction, voucherId) {
  const request = requestWithParams(transaction, { voucherId: { type: sql.Int, value: voucherId } });
  // DRAFT only: a line posted meanwhile stays, and the voucher FK then fails the delete instead of
  // leaving that line's ledger rows orphaned.
  await request.query("DELETE FROM dbo.settlements WHERE voucher_id = @voucherId AND status = 'DRAFT'");
}

// The voucher's header date moving carries its endorsement lines with it, same as its receipts.
async function syncVoucherDates(transaction, voucherId, voucherDate) {
  const request = requestWithParams(transaction, {
    voucherId: { type: sql.Int, value: voucherId },
    voucherDate: { type: sql.Date, value: voucherDate },
  });
  await request.query(`
    UPDATE dbo.settlements SET settlement_date = @voucherDate, updated_at = SYSUTCDATETIME()
     WHERE voucher_id = @voucherId
  `);
}

// Conditional on the status it is leaving, so two overlapping posts (screen Post and Post All, now
// that endorsements post with their voucher) cannot both succeed. Returns rows changed: 0 = lost.
async function setStatus(transaction, settlementId, status, updatedBy) {
  const request = requestWithParams(transaction, {
    settlementId: { type: sql.Int, value: settlementId },
    status: { type: sql.VarChar(10), value: status },
    updatedBy: { type: sql.Int, value: updatedBy ?? null },
  });
  const result = await request.query(
    `UPDATE dbo.settlements SET status = @status, updated_by = @updatedBy
      WHERE settlement_id = @settlementId AND status <> @status`,
  );
  return result.rowsAffected[0];
}

// One ledger pair: Dr the creditor we owed / Cr the debtor who paid them on our behalf.
//
// BOTH rows carry ba_id and neither carries ac_id. That is the whole point of this document type —
// with no chart account on either leg, a settlement cannot reach CASH IN HAND, a bank account or
// CHEQUES IN HAND even by accident, because there is nowhere for it to go.
//
// Each leg's narration names the OTHER side, so reading either account's Khaata says explicitly
// where the money actually went rather than leaving an unexplained balance movement.
async function insertLedgerEntries(transaction, { settlementId, settlementDate, fromBaId, toBaId, fromName, toName, amount }) {
  const rows = [
    {
      ba_id: toBaId, debit: amount, credit: 0,
      narration: `Settled directly by ${fromName} (Settlement #${settlementId})`,
    },
    {
      ba_id: fromBaId, debit: 0, credit: amount,
      narration: `Settled directly to ${toName} (Settlement #${settlementId})`,
    },
  ];
  for (const row of rows) {
    const request = requestWithParams(transaction, {
      entryDate: { type: sql.Date, value: settlementDate },
      baId: { type: sql.Int, value: row.ba_id },
      debit: { type: sql.Decimal(14, 2), value: row.debit },
      credit: { type: sql.Decimal(14, 2), value: row.credit },
      sourceId: { type: sql.Int, value: settlementId },
      narration: { type: sql.NVarChar(500), value: row.narration },
    });
    await request.query(`
      INSERT INTO dbo.ledger_entries (entry_date, ba_id, debit, credit, source_type, source_id, narration)
      VALUES (@entryDate, @baId, @debit, @credit, 'SETTLEMENT', @sourceId, @narration)
    `);
  }
}

// ── Cheque bounce (migration 051) ──────────────────────────────────────────────────────────────

// Every posted settlement paid by cheque — bounced or not — for the Cheque Returns screen. The
// bounced ones stay listed so their bounce can be seen and, if it was a mistake, undone there.
async function listChequeSettlements() {
  const result = await query(
    `SELECT s.*, f.name AS from_name, t.name AS to_name, rv.voucher_no
     FROM dbo.settlements s
     JOIN dbo.business_accounts f ON f.ba_id = s.from_ba_id
     JOIN dbo.business_accounts t ON t.ba_id = s.to_ba_id
     LEFT JOIN dbo.receipt_vouchers rv ON rv.voucher_id = s.voucher_id
     WHERE s.status = 'CONFIRMED' AND s.payment_mode = 'CHEQUE'
     ORDER BY s.settlement_date DESC, s.settlement_id DESC`,
  );
  return result.recordset;
}

// The other still-standing lines of the same paper cheque: same debtor, same cheque number,
// posted, not bounced. What "bounce all lines of this cheque" takes along with the chosen one.
async function findUnbouncedSiblings(settlement) {
  if (!settlement.cheque_no || !String(settlement.cheque_no).trim()) return [];
  const result = await query(
    `SELECT settlement_id FROM dbo.settlements
     WHERE from_ba_id = @fromBaId AND LTRIM(RTRIM(cheque_no)) = @chequeNo
       AND status = 'CONFIRMED' AND payment_mode = 'CHEQUE' AND bounced_date IS NULL
       AND settlement_id <> @settlementId
     ORDER BY settlement_id`,
    {
      fromBaId: { type: sql.Int, value: settlement.from_ba_id },
      chequeNo: { type: sql.VarChar(50), value: String(settlement.cheque_no).trim() },
      settlementId: { type: sql.Int, value: settlement.settlement_id },
    },
  );
  return result.recordset.map((r) => r.settlement_id);
}

// The cheque entered AGAIN after it bounced — as a new settlement or a new receipt, by the same
// debtor with the same cheque number, recorded after the bounce was. Undoing the bounce then would
// credit the debtor twice for one piece of paper: exactly the cheque 10948663 double credit
// (migrations 046/047), which this refuses up front instead of repairing afterwards.
async function findReentries(settlement) {
  if (!settlement.cheque_no || !String(settlement.cheque_no).trim() || !settlement.bounced_at) return [];
  const params = {
    fromBaId: { type: sql.Int, value: settlement.from_ba_id },
    chequeNo: { type: sql.VarChar(50), value: String(settlement.cheque_no).trim() },
    settlementId: { type: sql.Int, value: settlement.settlement_id },
    bouncedAt: { type: sql.DateTime2(0), value: settlement.bounced_at },
  };
  const result = await query(
    `SELECT 'Settlement' AS kind, s.settlement_id AS doc_id FROM dbo.settlements s
      WHERE s.from_ba_id = @fromBaId AND LTRIM(RTRIM(s.cheque_no)) = @chequeNo
        AND s.settlement_id <> @settlementId AND s.created_at >= @bouncedAt
        AND s.bounced_date IS NULL
     UNION ALL
     SELECT 'Receipt', r.receipt_id FROM dbo.receipts r
       JOIN dbo.cheques ch ON ch.cheque_id = r.cheque_id
      WHERE r.ba_id = @fromBaId AND LTRIM(RTRIM(ch.cheque_no)) = @chequeNo
        AND r.created_at >= @bouncedAt
        AND ch.cheque_status NOT IN ('BOUNCED', 'RETURNED')`,
    params,
  );
  return result.recordset;
}

// Claims the settlement for a bounce. Conditional on it being posted, by cheque and not already
// bounced, so a double click or a second window cannot bounce it twice: the loser changes 0 rows.
// mode: 'BOUNCED' or 'RETURNED' (migration 052) — same postings, different label.
async function markBounced(transaction, settlementId, { bouncedDate, reason, userId, mode = 'BOUNCED' }) {
  const request = requestWithParams(transaction, {
    settlementId: { type: sql.Int, value: settlementId },
    mode: { type: sql.VarChar(10), value: mode },
    bouncedDate: { type: sql.Date, value: bouncedDate },
    reason: { type: sql.NVarChar(500), value: reason ?? null },
    userId: { type: sql.Int, value: userId ?? null },
  });
  const result = await request.query(
    `UPDATE dbo.settlements
        SET bounced_date = @bouncedDate, bounced_at = SYSUTCDATETIME(), bounce_reason = @reason, bounce_type = @mode,
            bounced_by = @userId, updated_by = @userId, updated_at = SYSUTCDATETIME()
      WHERE settlement_id = @settlementId AND status = 'CONFIRMED' AND payment_mode = 'CHEQUE'
        AND bounced_date IS NULL`,
  );
  return result.rowsAffected[0];
}

// The reverse claim, for Undo Bounce: only a currently bounced settlement changes.
async function clearBounced(transaction, settlementId, userId) {
  const request = requestWithParams(transaction, {
    settlementId: { type: sql.Int, value: settlementId },
    userId: { type: sql.Int, value: userId ?? null },
  });
  const result = await request.query(
    `UPDATE dbo.settlements
        SET bounced_date = NULL, bounced_at = NULL, bounce_reason = NULL, bounced_by = NULL, bounce_type = NULL,
            updated_by = @userId, updated_at = SYSUTCDATETIME()
      WHERE settlement_id = @settlementId AND bounced_date IS NOT NULL`,
  );
  return result.rowsAffected[0];
}

// The bounce pair: the exact mirror of the settlement's own pair, dated the bounce date —
// Dr the debtor (owes us again) / Cr the creditor (we owe them again). Its own source_type, so
// nothing that deletes 'SETTLEMENT' rows (unpost) can ever reach it, and vice versa.
async function insertBounceEntries(transaction, { settlementId, bouncedDate, fromBaId, toBaId, fromName, toName, amount, chequeRef, mode = 'BOUNCED' }) {
  const verb = mode === 'RETURNED' ? 'returned' : 'bounced';
  const rows = [
    {
      ba_id: fromBaId, debit: amount, credit: 0,
      narration: `${chequeRef} ${verb} — settlement to ${toName} reversed (Settlement #${settlementId})`,
    },
    {
      ba_id: toBaId, debit: 0, credit: amount,
      narration: `${chequeRef} from ${fromName} ${verb} — settlement reversed (Settlement #${settlementId})`,
    },
  ];
  for (const row of rows) {
    const request = requestWithParams(transaction, {
      entryDate: { type: sql.Date, value: bouncedDate },
      baId: { type: sql.Int, value: row.ba_id },
      debit: { type: sql.Decimal(14, 2), value: row.debit },
      credit: { type: sql.Decimal(14, 2), value: row.credit },
      sourceId: { type: sql.Int, value: settlementId },
      narration: { type: sql.NVarChar(500), value: row.narration },
    });
    await request.query(`
      INSERT INTO dbo.ledger_entries (entry_date, ba_id, debit, credit, source_type, source_id, narration)
      VALUES (@entryDate, @baId, @debit, @credit, 'SETTLEMENT_BOUNCE', @sourceId, @narration)
    `);
  }
}

// Undo Bounce removes exactly the bounce pair — never the settlement's own 'SETTLEMENT' rows. It
// deletes rather than posting a "re-credit" pair on purpose: a re-credit is what doubled cheque
// 10948663's credit and printed twice in the Cash Book (045). Returns rows deleted; the caller
// refuses anything but exactly two.
async function deleteBounceEntries(transaction, settlementId) {
  const request = requestWithParams(transaction, { settlementId: { type: sql.Int, value: settlementId } });
  const result = await request.query(
    `DELETE FROM dbo.ledger_entries WHERE source_type = 'SETTLEMENT_BOUNCE' AND source_id = @settlementId`,
  );
  return result.rowsAffected[0];
}

async function deleteLedgerEntries(transaction, settlementId) {
  const request = requestWithParams(transaction, { settlementId: { type: sql.Int, value: settlementId } });
  await request.query(
    `DELETE FROM dbo.ledger_entries WHERE source_type = 'SETTLEMENT' AND source_id = @settlementId`,
  );
}

module.exports = {
  list, findById, insert, update, remove, removeByVoucher, syncVoucherDates, setStatus,
  insertLedgerEntries, deleteLedgerEntries,
  listChequeSettlements, findUnbouncedSiblings, findReentries, markBounced, clearBounced,
  insertBounceEntries, deleteBounceEntries,
};
