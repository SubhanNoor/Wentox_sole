// Repository layer: SQL only — parameterized queries via mssql named params
// (request.input('name', sql.Type, value) and @name in the query text), no req/res.
const { sql, query } = require('../db/pool');
const CODES = require('../constants/reservedAccounts');

// Production log for Module 5.1's reports:production — daily/weekly/monthly/overall filters are
// resolved to date_from/date_to by the service, same convention as saleBills.service.js#resolveDateRange.
//
// Production is recorded through the Stock Voucher (2.24) now: it replaced the old inline
// "+ Add Stock / Log Production" flow (commit e6e28026), and posting one writes its stock as
// movement_type='ADJUSTMENT', source_type='STOCK_VOUCHER' — never 'PRODUCTION'. So this reads the
// lines of CONFIRMED stock vouchers (which keep the cartons the user typed, unlike stock_movements),
// UNION ALL any legacy movement_type='PRODUCTION' rows written before that change.
// Voucher rows carry movement_id = -line_id so the two halves never share a row key.
async function productionLog(filters = {}) {
  const conditions = [];
  const params = {};

  if (filters.article_id) {
    conditions.push('a.article_id = @articleId');
    params.articleId = { type: sql.Int, value: filters.article_id };
  }
  if (filters.category_id) {
    conditions.push('a.category_id = @categoryId');
    params.categoryId = { type: sql.Int, value: filters.category_id };
  }
  if (filters.search) {
    conditions.push('(a.name LIKE @search OR a.code LIKE @search)');
    params.search = { type: sql.NVarChar(150), value: `%${filters.search}%` };
  }
  if (filters.date_from) {
    conditions.push('p.movement_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    conditions.push('p.movement_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await query(
    `SELECT p.*, COALESCE(p.snap_packing, ac.packing, a.packing) AS packing, ac.color, a.article_id, a.code AS article_code, a.name AS article_name, c.name AS category_name
     FROM (
       SELECT -l.line_id AS movement_id, l.variant_id, 'PRODUCTION' AS movement_type,
              l.pairs AS qty_pairs, sv.voucher_date AS movement_date,
              CAST(CASE WHEN l.cartons > 0 THEN l.cartons ELSE l.pairs END AS DECIMAL(12,1)) AS input_qty,
              CASE WHEN l.cartons > 0 THEN 'CARTONS' ELSE 'PAIRS' END AS input_unit,
              NULL AS snap_packing, sv.created_by, 'STOCK_VOUCHER' AS source_type, sv.stock_voucher_id AS source_id,
              sv.stock_voucher_id AS sort_doc, l.line_no AS sort_line
       FROM dbo.stock_voucher_lines l
       JOIN dbo.stock_vouchers sv ON sv.stock_voucher_id = l.stock_voucher_id
       WHERE sv.status = 'CONFIRMED'
       UNION ALL
       SELECT sm.movement_id, sm.variant_id, sm.movement_type, sm.qty_pairs, sm.movement_date,
              CAST(sm.input_qty AS DECIMAL(12,1)), sm.input_unit, sm.packing, sm.created_by,
              sm.source_type, sm.source_id, sm.movement_id, 0
       FROM dbo.stock_movements sm
       WHERE sm.movement_type = 'PRODUCTION'
     ) p
     JOIN dbo.article_colors ac ON ac.variant_id = p.variant_id
     JOIN dbo.articles a ON a.article_id = ac.article_id
     JOIN dbo.product_categories c ON c.category_id = a.category_id
     ${where}
     ORDER BY p.movement_date DESC, p.sort_doc DESC, p.sort_line ASC`,
    params,
  );
  // Voucher lines don't store packing, so packing above falls back to the variant's effective
  // packing (article_colors override, else the article's).
  return result.recordset.map(({ sort_doc, sort_line, snap_packing, ...row }) => ({
    ...row,
    input_qty: row.input_qty == null ? null : Number(row.input_qty),
  }));
}

// UC-29/UC-38 Product Ledger — same shape as productionLog() above but across EVERY movement
// type (PRODUCTION, SALE, SALE_RETURN, OPENING, ADJUSTMENT), plus a company/vendor filter
// (a.vendor_id) that productionLog() never needed. Debit(IN)/Credit(OUT) split happens in the
// service — this just returns the signed qty_pairs rows, same as stock.repository.js#movements().
// Product filters shared by the ledger rows and their opening balances, so both always cover the
// exact same set of products.
function productLedgerArticleConditions(filters, conditions, params) {
  if (filters.article_id) {
    conditions.push('a.article_id = @articleId');
    params.articleId = { type: sql.Int, value: filters.article_id };
  }
  if (filters.category_id) {
    conditions.push('a.category_id = @categoryId');
    params.categoryId = { type: sql.Int, value: filters.category_id };
  }
  if (filters.vendor_id) {
    conditions.push('a.vendor_id = @vendorId');
    params.vendorId = { type: sql.Int, value: filters.vendor_id };
  }
  if (filters.search) {
    conditions.push('(a.name LIKE @search OR a.code LIKE @search)');
    params.search = { type: sql.NVarChar(150), value: `%${filters.search}%` };
  }
}

async function productLedger(filters = {}) {
  const conditions = [];
  const params = {};
  productLedgerArticleConditions(filters, conditions, params);
  if (filters.date_from) {
    conditions.push('sm.movement_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    conditions.push('sm.movement_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await query(
    `SELECT sm.*, ac.color, a.article_id, a.code AS article_code, a.name AS article_name,
            c.name AS category_name, v.name AS vendor_name, COALESCE(ac.packing, a.packing) AS effective_packing
     FROM dbo.stock_movements sm
     JOIN dbo.article_colors ac ON ac.variant_id = sm.variant_id
     JOIN dbo.articles a ON a.article_id = ac.article_id
     JOIN dbo.product_categories c ON c.category_id = a.category_id
     JOIN dbo.vendors v ON v.vendor_id = a.vendor_id
     ${where}
     ORDER BY sm.movement_date, sm.movement_id`,
    params,
  );
  return result.recordset;
}

// Each product+colour's stock just before `date_from` (the Product Ledger's Opening column) — the
// signed sum of every movement dated earlier. Only variants with a non-zero opening come back; the
// service adds the ones whose first movement falls inside the period at an opening of 0.
async function productLedgerOpening(filters = {}) {
  if (!filters.date_from) return [];
  const conditions = ['sm.movement_date < @dateFrom'];
  const params = { dateFrom: { type: sql.Date, value: filters.date_from } };
  productLedgerArticleConditions(filters, conditions, params);
  const result = await query(
    `SELECT sm.variant_id, ac.color, a.article_id, a.code AS article_code, a.name AS article_name,
            c.name AS category_name, v.name AS vendor_name, COALESCE(ac.packing, a.packing) AS effective_packing,
            SUM(sm.qty_pairs) AS opening
     FROM dbo.stock_movements sm
     JOIN dbo.article_colors ac ON ac.variant_id = sm.variant_id
     JOIN dbo.articles a ON a.article_id = ac.article_id
     JOIN dbo.product_categories c ON c.category_id = a.category_id
     JOIN dbo.vendors v ON v.vendor_id = a.vendor_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY sm.variant_id, ac.color, a.article_id, a.code, a.name, c.name, v.name, ac.packing, a.packing
     HAVING SUM(sm.qty_pairs) <> 0`,
    params,
  );
  return result.recordset;
}

// UC-30 Vendor Stock — on-hand raw material per vendor+material+unit, purchases in minus returns/
// consumption out, plus the purchased/returned breakdown the frontend's Material Stock tab shows
// (movement_type is a real CHECK-constrained discriminator on this table, sign-constrained per
// type — PURCHASE_RETURN rows are negative, flipped here for a positive "returned" figure). No
// HAVING filter: a material that was purchased and fully consumed (on_hand = 0) still has real
// purchased/returned history the breakdown view needs to show.
// As on a date (per the user, 2026-10-15): only movements up to that day; omitted = everything.
async function vendorStock(filters = {}) {
  const params = {};
  let where = '';
  if (filters.as_of_date) {
    where = 'WHERE vsm.movement_date <= @asOfDate';
    params.asOfDate = { type: sql.Date, value: filters.as_of_date };
  }
  const result = await query(
    `SELECT v.vendor_id, v.name AS vendor_name, m.material_id, m.name AS material_name, vsm.unit,
            SUM(CASE WHEN vsm.movement_type = 'PURCHASE' THEN vsm.qty ELSE 0 END) AS purchased_qty,
            SUM(CASE WHEN vsm.movement_type = 'PURCHASE_RETURN' THEN -vsm.qty ELSE 0 END) AS returned_qty,
            SUM(vsm.qty) AS on_hand
     FROM dbo.vendor_stock_movements AS vsm
     JOIN dbo.vendors   AS v ON v.vendor_id   = vsm.vendor_id
     JOIN dbo.materials AS m ON m.material_id = vsm.material_id
     ${where}
     GROUP BY v.vendor_id, v.name, m.material_id, m.name, vsm.unit
     ORDER BY v.name, m.name`,
    params,
  );
  return result.recordset;
}

// ── Shared ledger helper ────────────────────────────────────────────────────────────────────
// UC-35 Khaata's exact row shape, backing 4 reports: account-ledger, business-ledger,
// overall-trail's drill-down, and overall-search's drill-down. Exactly one of ba_id/ac_id is
// passed (mirrors CK_ledger_entries_one). Joins back to whichever source document produced each
// row — the join only ever matches for the one LEFT JOIN whose table le.source_type selects, the
// rest stay NULL — so a single pass over ledger_entries gets every report's narration/reference
// columns without N+1 lookups.
async function ledgerRows(filters = {}) {
  if (!filters.ba_id && !filters.ac_id && !filters.entry_ids) {
    throw new Error('ledgerRows requires ba_id, ac_id or entry_ids');
  }
  const conditions = [];
  const params = {};

  // cashBook() passes BOTH — Cash uniquely posts across two dimensions (CASH receipts/expenses go
  // straight to the CASH_IN_HAND chart account's ac_id, same as always; a cash<->bank transfer
  // posts via the Cash business account's ba_id, same as every other transfer party) — an OR, not
  // CK_ledger_entries_one's usual "exactly one," which is a per-row constraint and unaffected by
  // this query matching rows from either dimension. Every other caller still passes exactly one.
  // entry_ids: exact ledger lines, for the Cash Book (2026-11-28) — it builds each line's narration
  // with the same formatLedgerRow() the ledgers use, so the two always read the same.
  if (filters.entry_ids) {
    conditions.push('le.entry_id IN (SELECT CAST(value AS INT) FROM OPENJSON(@entryIds))');
    params.entryIds = { type: sql.NVarChar(sql.MAX), value: JSON.stringify(filters.entry_ids) };
  } else if (filters.ba_id && filters.ac_id) {
    conditions.push('(le.ba_id = @baId OR le.ac_id = @acId)');
    params.baId = { type: sql.Int, value: filters.ba_id };
    params.acId = { type: sql.Int, value: filters.ac_id };
  } else if (filters.ba_id) {
    conditions.push('le.ba_id = @baId');
    params.baId = { type: sql.Int, value: filters.ba_id };
  } else {
    conditions.push('le.ac_id = @acId');
    params.acId = { type: sql.Int, value: filters.ac_id };
  }
  if (filters.date_from) {
    conditions.push('le.entry_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    conditions.push('le.entry_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }

  const result = await query(
    `SELECT
       le.entry_id, le.entry_date, le.source_type, le.source_id, le.debit, le.credit,
       le.pairs, le.narration, le.ba_id,
       -- Direct Settlement: the ledger line has to say what the settlement WAS — who it was with,
       -- how it was paid, and any remarks (per the user, 2026-09-22: "Settlement #1" said nothing).
       st.from_ba_id AS st_from_ba_id, st.to_ba_id AS st_to_ba_id,
       st_from.name AS st_from_name, st_to.name AS st_to_name,
       st.payment_mode AS st_payment_mode, st.cheque_no AS st_cheque_no,
       st.cheque_date AS st_cheque_date, st.remarks AS st_remarks, st.bounce_reason AS st_bounce_reason, st.bounce_type AS st_bounce_type,
       -- Trails' DocNo: an endorsed settlement is a line of a receipt voucher (migration 041).
       st.voucher_id AS st_voucher_id, st_rv.voucher_no AS st_voucher_no,
       sb.bill_id AS sb_inv_no, sb.bill_no AS sb_bill_no,
       -- The number users actually know each document by (2026-09-18): ledgers showed internal ids
       -- ("Sale bill #5026") that SQL Server's identity cache had pushed far past the System No.
       sb.system_no AS sb_system_no, sr.system_no AS sr_system_no, pu.system_no AS pu_system_no,
       pr.system_no AS pr_system_no, jv.voucher_no AS jv_voucher_no,
       rv.voucher_no AS rc_voucher_no, ev.voucher_no AS ex_voucher_no,
       sr.return_id AS sr_inv_no, sr.bill_no AS sr_bill_no,
       -- User narration on every voucher (per the user, 2026-11-28): whatever was typed on the
       -- voucher always shows in the ledger, after the system/rule text. Sale bills/returns also
       -- name the sub customer they went to ("SAME" = delivered to the main customer itself).
       sb.remarks AS sb_remarks, sb_sub.name AS sb_sub_name,
       sr.remarks AS sr_remarks, sr_sub.name AS sr_sub_name,
       pu.remarks AS pu_remarks, pr.remarks AS pr_remarks,
       rv.remarks AS rv_remarks, ev.remarks AS ev_remarks,
       cal.remarks AS cal_remarks, dp.remarks AS dp_remarks,
       -- Salary: each employee's own line remarks, matched to the employee's credit line by ba_id
       -- (the SALARIES EXPENSE debit line has ac_id, so it matches nothing and stays plain).
       (
         SELECT TOP 1 sri.remarks
         FROM dbo.salary_run_items sri
         JOIN dbo.employees sri_emp ON sri_emp.employee_id = sri.employee_id
         WHERE le.source_type = 'SALARY_RUN' AND sri.salary_run_id = le.source_id
           AND sri_emp.ba_id = le.ba_id
       ) AS sar_item_remarks,
       rc.receipt_id AS rc_id, rc.payment_mode AS rc_payment_mode, rc.remarks AS rc_remarks,
       rc.details AS rc_details, rc.ba_id AS rc_ba_id, rc_ba.name AS rc_account_name,
       -- ONLINE receipt/expense narration (2026-09-21): migration 028/029 let payment_mode=ONLINE
       -- name ANY business account directly via online_ba_id, not just a bank (e.g. a customer's
       -- receipt paid straight into a vendor's account) — the "never show the account name, the
       -- counter side is noise" rule from 2026-09-18 only holds when that counter side is always
       -- the same generic bank. Once it can be any specific party, that name IS the information
       -- (reported by the user: both ledgers showed a bare "Bank Transfer", telling neither side
       -- who the other party actually was). Only pulled in for the ONLINE-to-a-named-account case;
       -- the plain-bank ONLINE narration is untouched.
       rc.online_ba_id AS rc_online_ba_id, rc_online_ba.name AS rc_online_ba_name,
       ch.cheque_no, ch.cheque_date, ch.cheque_received_date,
       ex.expense_id AS ex_id, ex.remarks AS ex_remarks, ex.ba_id AS ex_ba_id, ex_ba.name AS ex_ba_name,
       ex.online_ba_id AS ex_online_ba_id, ex_online_ba.name AS ex_online_ba_name,
       -- Cash Book only (UC-37): its TYPE and CHEQUE NO columns come from the paying document, not
       -- from the ledger row. Every other ledgerRows() caller ignores these three.
       ex.payment_mode AS ex_payment_mode, ex.issued_cheque_no AS ex_issued_cheque_no,
       -- Ledger narration (2026-09-18): a cheque payment shows its cheque number and due date.
       ex.issued_cheque_date AS ex_issued_cheque_date,
       ex_ch.cheque_no AS ex_cheque_no, ex_ch.cheque_date AS ex_cheque_date,
       cal_ch.cheque_no AS cal_cheque_no, cal_ch.cheque_date AS cal_cheque_date,
       wr.wage_run_id AS wr_id, wr.stage_key AS wr_stage_key, wr_emp.name AS wr_employee_name,
       sar.salary_run_id AS sar_id, sar.period_month AS sar_period_month,
       tr.transfer_id AS tr_id, tr.remarks AS tr_remarks,
       tr_from.name AS tr_from_name, tr_to.name AS tr_to_name,
       -- LED-01 (changes-14-09-26.md, 2026-09-15): the purchase ledger shows one row per item,
       -- grouped under its voucher — display only (see this migration-free item's own note: "do
       -- not restructure the posting model... the item lines are already stored and joinable").
       -- One JSON array per ledger row, never a join straight onto purchase_items — that would
       -- multiply this row once per item and double-count its debit/credit in the running
       -- balance every other caller of ledgerRows() relies on. Guarded on source_type inside the
       -- correlated subquery (not just the outer WHERE) because source_id is only a purchase_id
       -- when source_type = 'PURCHASE' — for every other type it's some other table's own PK, and
       -- an unguarded correlation could spuriously match an unrelated purchase_items row that
       -- happens to share that numeric id.
       (
         SELECT pi.material_id, m.name AS material_name, pi.unit, pi.quantity, pi.price_per_unit, pi.total_price
         FROM dbo.purchase_items pi
         JOIN dbo.materials m ON m.material_id = pi.material_id
         WHERE le.source_type = 'PURCHASE' AND pi.purchase_id = le.source_id
         ORDER BY pi.line_no
         FOR JSON PATH
       ) AS pur_items_json,
       -- Same LED-01 treatment, per the user (2026-09-17): the purchase RETURN ledger gets the
       -- identical one-row-per-item grouping the purchase ledger above already has. Same guard
       -- shape (source_type checked inside the subquery too, not just the outer WHERE) for the
       -- same reason — source_id is only a return_id when source_type = 'PURCHASE_RETURN'.
       (
         SELECT pri.material_id, m2.name AS material_name, pri.unit, pri.quantity, pri.price_per_unit, pri.total_price
         FROM dbo.purchase_return_items pri
         JOIN dbo.materials m2 ON m2.material_id = pri.material_id
         WHERE le.source_type = 'PURCHASE_RETURN' AND pri.return_id = le.source_id
         ORDER BY pri.line_no
         FOR JSON PATH
       ) AS pur_return_items_json
     FROM dbo.ledger_entries le
     LEFT JOIN dbo.sale_bills sb    ON le.source_type = 'SALE_BILL'    AND sb.bill_id = le.source_id
     LEFT JOIN dbo.sale_returns sr  ON le.source_type = 'SALE_RETURN'  AND sr.return_id = le.source_id
     LEFT JOIN dbo.sub_customers sb_sub ON sb_sub.sub_customer_id = sb.sub_customer_id
     LEFT JOIN dbo.sub_customers sr_sub ON sr_sub.sub_customer_id = sr.sub_customer_id
     LEFT JOIN dbo.deposits dp      ON le.source_type = 'DEPOSIT'      AND dp.deposit_id = le.source_id
     LEFT JOIN dbo.receipts rc      ON le.source_type IN ('RECEIPT','COMMISSION') AND rc.receipt_id = le.source_id
     LEFT JOIN dbo.business_accounts rc_ba ON rc_ba.ba_id = rc.ba_id
     LEFT JOIN dbo.business_accounts rc_online_ba ON rc_online_ba.ba_id = rc.online_ba_id
     LEFT JOIN dbo.cheques ch       ON rc.cheque_id = ch.cheque_id
     LEFT JOIN dbo.expenses ex      ON le.source_type = 'EXPENSE'      AND ex.expense_id = le.source_id
     LEFT JOIN dbo.business_accounts ex_ba ON ex_ba.ba_id = ex.ba_id
     LEFT JOIN dbo.business_accounts ex_online_ba ON ex_online_ba.ba_id = ex.online_ba_id
     LEFT JOIN dbo.cheques ex_ch    ON ex.cheque_id = ex_ch.cheque_id
     LEFT JOIN dbo.receipt_vouchers rv ON rv.voucher_id = rc.voucher_id
     LEFT JOIN dbo.expense_vouchers ev ON ev.voucher_id = ex.voucher_id
     LEFT JOIN dbo.purchases pu     ON le.source_type = 'PURCHASE'        AND pu.purchase_id = le.source_id
     LEFT JOIN dbo.purchase_returns pr ON le.source_type = 'PURCHASE_RETURN' AND pr.return_id = le.source_id
     LEFT JOIN dbo.journal_vouchers jv ON le.source_type = 'JOURNAL_VOUCHER' AND jv.jv_id = le.source_id
     LEFT JOIN dbo.settlements st   ON le.source_type IN ('SETTLEMENT','SETTLEMENT_BOUNCE') AND st.settlement_id = le.source_id
     LEFT JOIN dbo.business_accounts st_from ON st_from.ba_id = st.from_ba_id
     LEFT JOIN dbo.business_accounts st_to   ON st_to.ba_id   = st.to_ba_id
     LEFT JOIN dbo.receipt_vouchers st_rv ON st_rv.voucher_id = st.voucher_id
     LEFT JOIN dbo.cheque_allocations cal ON le.source_type = 'CHEQUE_ALLOCATION' AND cal.allocation_id = le.source_id
     LEFT JOIN dbo.receipts cal_rc  ON cal_rc.receipt_id = cal.receipt_id
     LEFT JOIN dbo.cheques cal_ch   ON cal_ch.cheque_id = cal_rc.cheque_id
     LEFT JOIN dbo.wage_runs wr     ON le.source_type = 'WAGE_RUN'     AND wr.wage_run_id = le.source_id
     LEFT JOIN dbo.employees wr_emp ON wr_emp.employee_id = wr.employee_id
                                   AND wr_emp.employee_type = wr.employee_type
     LEFT JOIN dbo.salary_runs sar  ON le.source_type = 'SALARY_RUN'   AND sar.salary_run_id = le.source_id
     LEFT JOIN dbo.transfers tr     ON le.source_type = 'TRANSFER'     AND tr.transfer_id = le.source_id
     LEFT JOIN dbo.business_accounts tr_from ON tr_from.ba_id = tr.from_ba_id
     LEFT JOIN dbo.business_accounts tr_to   ON tr_to.ba_id   = tr.to_ba_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY le.entry_date, le.entry_id`,
    params,
  );
  return result.recordset;
}

// Net balance up to (and including, unless exclusive) a given date — business_accounts' own
// Purely the ledger sum up to that date — for BOTH ba_id and ac_id.
//
// It used to add business_accounts.opening_balance on top for the ba_id case. That made an opening
// balance one-sided: it reached the account's balance with no counter-entry anywhere, so the trial
// balance went out by the total of every opening balance in the system. Opening balances are now
// real OPENING ledger rows against OPENING BALANCE EQUITY (businessAccounts.service.js#
// syncOpeningEntries), so adding the column here as well would double-count them.
// up_to_date is OPTIONAL. Omit it and the balance covers every posted entry, which is what
// "this account's balance" means and what accountLedger's closing figure already reported; pass one
// and it is a balance as of that date. They used to disagree: accountBalance defaulted to today
// while accountLedger applied no cutoff, so a document dated in the future showed on the ledger but
// not in the balance panel beside it.
async function netBalance({ ba_id, ac_id, up_to_date, exclusive = false }) {
  const cmp = exclusive ? '<' : '<=';
  const dateFilter = up_to_date ? ` AND entry_date ${cmp} @upToDate` : '';
  const dateParam = up_to_date ? { upToDate: { type: sql.Date, value: up_to_date } } : {};
  // cashBook() only — same both-dimensions case as ledgerRows() above. Opening balance still comes
  // only from the business_accounts side (chart accounts have no opening_balance column at all).
  if (ba_id && ac_id) {
    const result = await query(
      `SELECT ISNULL(SUM(debit), 0) - ISNULL(SUM(credit), 0) AS ledger_net
       FROM dbo.ledger_entries WHERE (ba_id = @baId OR ac_id = @acId)${dateFilter}`,
      { baId: { type: sql.Int, value: ba_id }, acId: { type: sql.Int, value: ac_id }, ...dateParam },
    );
    return Number(result.recordset[0].ledger_net);
  }
  if (ba_id) {
    const result = await query(
      `SELECT ISNULL(SUM(debit), 0) - ISNULL(SUM(credit), 0) AS ledger_net
       FROM dbo.ledger_entries WHERE ba_id = @baId${dateFilter}`,
      { baId: { type: sql.Int, value: ba_id }, ...dateParam },
    );
    return Number(result.recordset[0].ledger_net);
  }
  const result = await query(
    `SELECT ISNULL(SUM(debit), 0) - ISNULL(SUM(credit), 0) AS ledger_net
     FROM dbo.ledger_entries WHERE ac_id = @acId${dateFilter}`,
    { acId: { type: sql.Int, value: ac_id }, ...dateParam },
  );
  return Number(result.recordset[0].ledger_net);
}

// UC-31/32 Sale Analysis & Sale Report share one grouped aggregation — one row per customer,
// joined to region AND city so the frontend can group/sort by either or both (Region Wise, City
// Wise, Region + City Wise) — bucketing itself happens client-side, this always returns flat
// per-customer rows. LEFT JOIN on cities since customers.city_id is nullable.
async function saleAggregateByCustomer(filters = {}) {
  const params = {};
  const billDate = [];
  const returnDate = [];
  const receiptDate = [];
  const settleDate = [];
  const jvDate = [];

  if (filters.date_from) {
    billDate.push('bill_date >= @dateFrom');
    returnDate.push('return_date >= @dateFrom');
    receiptDate.push('receipt_date >= @dateFrom');
    settleDate.push('settlement_date >= @dateFrom');
    jvDate.push('jv_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    billDate.push('bill_date <= @dateTo');
    returnDate.push('return_date <= @dateTo');
    receiptDate.push('receipt_date <= @dateTo');
    settleDate.push('settlement_date <= @dateTo');
    jvDate.push('jv_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }
  // Posted-only, same as receipts/settlements/JVs below (all already filter to CONFIRMED) —
  // sale_bills/sale_returns have no stored status column, "posted" is derived from ledger_entries
  // existing for the row, so that's what gates them here too. Without this, an unposted Sale Bill
  // inflated "Total Sales" (and an unposted Sale Return inflated "Total Returns") before either had
  // touched the ledger — same class of bug as vendorReportRows' purchases/purchase_returns below.
  billDate.push("EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_BILL' AND le.source_id = sb2.bill_id)");
  returnDate.push("EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_RETURN' AND le.source_id = sr2.return_id)");
  const billWhere = `WHERE ${billDate.join(' AND ')}`;
  const returnWhere = `WHERE ${returnDate.join(' AND ')}`;
  const receiptWhere = receiptDate.length ? `WHERE ${receiptDate.join(' AND ')}` : '';
  // Built from its own column name rather than string-replacing receiptWhere — that would only
  // swap the FIRST 'receipt_date' and leave the date_to half pointing at a column settlements
  // does not have.
  const settleWhere = `WHERE ${[...settleDate, "status = 'CONFIRMED'"].join(' AND ')}`;
  // Journal Vouchers are reported as their own ROW under the party, never folded into Payment
  // Received — a JV reduces what is owed but is not money collected, and mixing the two would make
  // collections read higher than the cash and cheques actually taken in.
  const jvWhere = `WHERE ${[...jvDate, "status = 'CONFIRMED'"].join(' AND ')}`;
  // JV commission (per the user, 2026-11-23): the customer's net credit on every confirmed JV that
  // has a line on a DISCOUNTS, CLAIMS & COMMISSIONS (400008) account — how the client actually
  // gives commission ("LESS"/"TELE" lines). Reported in the Sale Report's Commission column next
  // to receipts.commission; kept as its own field so Sale Analysis (which adds receipt commission
  // to Payment Received) is untouched.
  params.dccCode = { type: sql.VarChar(20), value: CODES.DISCOUNTS_CLAIMS_COMMISSIONS };

  const result = await query(
    `SELECT
       c.customer_id, c.ba_id, c.name AS customer_name, c.region_id, r.name AS region_name,
       c.city_id, ci.name AS city_name,
       ISNULL(sb.total_sales, 0) AS total_sales, ISNULL(sb.total_cartons, 0) AS total_cartons,
       ISNULL(sr.total_returns, 0) AS total_returns,
       ISNULL(rc.total_payment, 0) + ISNULL(st.total_settled, 0) AS total_payment,
       ISNULL(rc.total_commission, 0) AS total_commission,
       ISNULL(jv.total_jv, 0) AS total_jv,
       ISNULL(jc.jv_commission, 0) AS jv_commission,
       CASE WHEN sb.total_sales IS NOT NULL OR sr.total_returns IS NOT NULL
              OR rc.total_payment IS NOT NULL OR st.total_settled IS NOT NULL
              OR jv.total_jv IS NOT NULL THEN 1 ELSE 0 END AS has_activity
     FROM dbo.customers c
     JOIN dbo.regions r ON r.region_id = c.region_id
     LEFT JOIN dbo.cities ci ON ci.city_id = c.city_id
     LEFT JOIN (
       SELECT customer_id, SUM(net_value) AS total_sales, SUM(total_cartons) AS total_cartons
       FROM dbo.sale_bills sb2 ${billWhere} GROUP BY customer_id
     ) sb ON sb.customer_id = c.customer_id
     LEFT JOIN (
       SELECT customer_id, SUM(net_value) AS total_returns
       FROM dbo.sale_returns sr2 ${returnWhere} GROUP BY customer_id
     ) sr ON sr.customer_id = c.customer_id
     -- Grouped by ba_id, not customer_id: since migration 014 a receipt names any business
     -- account. Joining back through customers.ba_id (UNIQUE) keeps this strictly customer money —
     -- a payment from a director or an employee has no ba_id match here and correctly never lands
     -- in a customer's "Payment Received".
     LEFT JOIN (
       SELECT ba_id, SUM(amount) AS total_payment, SUM(commission) AS total_commission
       FROM dbo.receipts ${receiptWhere ? receiptWhere + " AND status = 'CONFIRMED'" : "WHERE status = 'CONFIRMED'"}
       GROUP BY ba_id
     ) rc ON rc.ba_id = c.ba_id
     -- Direct Settlement (migration 015): the customer discharged their debt by paying one of our
     -- creditors instead of paying us. Real money never reached us, but the debt was settled, so it
     -- counts as Payment Received — leaving it out would show a squared-up customer as outstanding.
     LEFT JOIN (
       SELECT from_ba_id, SUM(amount) AS total_settled
       FROM dbo.settlements ${settleWhere}
       GROUP BY from_ba_id
     ) st ON st.from_ba_id = c.ba_id
     LEFT JOIN (
       SELECT jvl.ba_id, SUM(jvl.credit - jvl.debit) AS total_jv
       FROM dbo.journal_voucher_lines jvl
       JOIN dbo.journal_vouchers h ON h.jv_id = jvl.jv_id
       ${jvWhere} GROUP BY jvl.ba_id
     ) jv ON jv.ba_id = c.ba_id
     LEFT JOIN (
       SELECT jvl.ba_id, SUM(jvl.credit - jvl.debit) AS jv_commission
       FROM dbo.journal_voucher_lines jvl
       JOIN dbo.journal_vouchers h ON h.jv_id = jvl.jv_id
       ${jvWhere}
         AND EXISTS (
           SELECT 1 FROM dbo.journal_voucher_lines x
           JOIN dbo.business_accounts xba ON xba.ba_id = x.ba_id
           JOIN dbo.chart_of_accounts xc ON xc.ac_id = xba.ac_id
           WHERE x.jv_id = h.jv_id AND xc.code = @dccCode)
       GROUP BY jvl.ba_id
     ) jc ON jc.ba_id = c.ba_id
     -- EVERY customer, flagged with has_activity: the service also keeps the idle ones that still
     -- carry a balance (per the user, 2026-10-14), which only the ledger balance can tell.
     ORDER BY r.name, ci.name, c.name`,
    params,
  );
  return result.recordset;
}

// UC-33 Vendor Report — Total Purchase / Purchase Return / Payment Paid. Payment Paid is read from
// the vendor's LEDGER with the Payment Trail's own rules (paymentLinesSql) since 2026-12-15: it
// used to sum Payment entries + cheques endorsed to the vendor + settlements, and so missed every
// payment the client makes out of a bank on the Receipt screen ("from Meezan, online into <vendor>")
// — HAFIZ HARDNER, 1 Nov–15 Dec, showed 130,050 paid against 237,300 on its ledger — and kept
// counting an issued cheque or a settlement after it bounced.
async function vendorReportRows(filters = {}, accounts = {}) {
  const { params: paymentParams, dateWhere: paymentDateWhere } = paymentLineParams(filters, accounts);
  const params = { ...paymentParams };
  const purchaseDate = [];
  const returnDate = [];

  if (filters.vendor_id) {
    purchaseDate.push('vendor_id = @vendorId');
    returnDate.push('vendor_id = @vendorId');
    params.vendorId = { type: sql.Int, value: filters.vendor_id };
  }
  if (filters.date_from) {
    purchaseDate.push('purchase_date >= @dateFrom');
    returnDate.push('return_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    purchaseDate.push('purchase_date <= @dateTo');
    returnDate.push('return_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }
  // Posted-only, same as every other bucket in this query (Payment Paid reads posted ledger rows,
  // JVs filter to CONFIRMED) — purchases/purchase_returns have no stored
  // status column (dropped, same as sale_bills/sale_returns), "posted" is derived from
  // ledger_entries existing for the row, so that's what gates them here too. Without this, an
  // unposted purchase inflated "Total Purchase" (and so the vendor's apparent balance) before it
  // had ever touched the ledger — reported directly by the user.
  purchaseDate.push("EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'PURCHASE' AND le.source_id = pp.purchase_id)");
  returnDate.push("EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'PURCHASE_RETURN' AND le.source_id = ppr.return_id)");
  const purchaseWhere = `WHERE ${purchaseDate.join(' AND ')}`;
  const returnWhere = `WHERE ${returnDate.join(' AND ')}`;
  const jvDate = [];
  if (filters.date_from) jvDate.push('jv_date >= @dateFrom');
  if (filters.date_to) jvDate.push('jv_date <= @dateTo');
  const jvWhere = [...jvDate, "status = 'CONFIRMED'"].join(' AND ');

  const vendorFilter = filters.vendor_id ? 'WHERE v.vendor_id = @vendorId' : '';
  const result = await query(
    `SELECT
       v.vendor_id, v.ba_id, v.name AS vendor_name,
       ISNULL(p.total_purchase, 0) AS total_purchase,
       ISNULL(pr.total_return, 0) AS total_return,
       ISNULL(pay.total_payment, 0) AS total_payment,
       ISNULL(jv.total_jv, 0) AS total_jv
     FROM dbo.vendors v
     LEFT JOIN (
       SELECT vendor_id, SUM(total_value) AS total_purchase FROM dbo.purchases pp ${purchaseWhere} GROUP BY vendor_id
     ) p ON p.vendor_id = v.vendor_id
     LEFT JOIN (
       SELECT vendor_id, SUM(total_value) AS total_return FROM dbo.purchase_returns ppr ${returnWhere} GROUP BY vendor_id
     ) pr ON pr.vendor_id = v.vendor_id
     LEFT JOIN (
       SELECT m.ba_id, SUM(m.amount) AS total_payment
       FROM (${paymentLinesSql(paymentDateWhere)}
       ) m
       GROUP BY m.ba_id
     ) pay ON pay.ba_id = v.ba_id
     LEFT JOIN (
       SELECT jvl.ba_id, SUM(jvl.credit - jvl.debit) AS total_jv
       FROM dbo.journal_voucher_lines jvl
       JOIN dbo.journal_vouchers h ON h.jv_id = jvl.jv_id
       WHERE ${jvWhere} GROUP BY jvl.ba_id
     ) jv ON jv.ba_id = v.ba_id
     ${vendorFilter}
     ORDER BY v.name`,
    params,
  );
  return result.recordset;
}

// UC-34 Payment Trail — read from the LEDGER (2026-12-13), not from the Payment and Settlement
// tables. Found on the client's 1–10 Dec data: Vendors showed 92,300 against 3,342,300 actually
// paid, and Cash at Banks missed 870,000 moved Meezan → BOP. The client pays in more ways than the
// Payment screen — a customer's cheque handed to a vendor (Cheque screen), and payments out of a
// bank entered on the Receipt screen ("received from Meezan, online into <vendor / BOP>") — and
// every one of those reaches the ledger, so the ledger is where the trail now reads.
//
// Money ARRIVING on an account is a debit; what counts as a payment, by source:
//   EXPENSE, CHEQUE_ALLOCATION, SETTLEMENT, TRANSFER  every debit (payee, endorsee, deposit bank,
//                                                     settled creditor, transfer target)
//   RECEIPT   a debit on a non-bank account (paid straight into a vendor's/employee's account), or
//             on a bank when the payer is itself one of our banks (bank-to-bank). A customer's
//             own money arriving in our bank is a collection, not a payment, and stays out.
// Reversals come off again: the credit a bounce/return reversal of a payment, endorsement or
// deposit puts back on the receiving account, and a settlement's bounce (SETTLEMENT_BOUNCE).
// Reversal debits, the internal re-credit of a re-used bounced cheque (is_internal), and CHEQUES
// IN HAND (the drawer a cheque LEAVES, under BANK ACCOUNTS since 038) never count. Left out:
// sales, purchases and their returns, JVs, wage/salary runs (accruals, not payments), opening
// balances, stock vouchers and Deposits (manual adjustments against MISC ADJUSTMENTS).
// The rows above as SQL: one row per payment (amount > 0) or reversal (amount < 0), keyed by the
// receiving ba_id, with its ledger entry_id (Payment Trail's detail view lists each line). Shared by Payment Trail and Vendor Report's Payment Paid (2026-12-15), so the two
// always count a payment the same way. Needs @chequesBaId and @bankCode; `dateWhere` is either ''
// or 'AND <conditions on le.entry_date>'.
function paymentLinesSql(dateWhere) {
  return `
       SELECT le.entry_id, le.ba_id, le.debit AS amount
       FROM dbo.ledger_entries le
       JOIN dbo.business_accounts pl_ba ON pl_ba.ba_id = le.ba_id
       JOIN dbo.chart_of_accounts pl_ca ON pl_ca.ac_id = pl_ba.ac_id
       LEFT JOIN dbo.receipts pl_rc ON le.source_type = 'RECEIPT' AND pl_rc.receipt_id = le.source_id
       LEFT JOIN dbo.business_accounts pl_payer ON pl_payer.ba_id = pl_rc.ba_id
       LEFT JOIN dbo.chart_of_accounts pl_payer_ca ON pl_payer_ca.ac_id = pl_payer.ac_id
       WHERE le.debit > 0 AND le.is_internal = 0
         AND (@chequesBaId IS NULL OR le.ba_id <> @chequesBaId)
         AND ISNULL(le.narration, '') NOT LIKE '%reversal%'
         AND (le.source_type IN ('EXPENSE', 'CHEQUE_ALLOCATION', 'SETTLEMENT', 'TRANSFER')
              OR (le.source_type = 'RECEIPT' AND (pl_ca.code <> @bankCode OR pl_payer_ca.code = @bankCode)))
         ${dateWhere}
       UNION ALL
       SELECT le.entry_id, le.ba_id, -le.credit
       FROM dbo.ledger_entries le
       WHERE le.credit > 0 AND le.is_internal = 0
         AND (@chequesBaId IS NULL OR le.ba_id <> @chequesBaId)
         AND ((le.source_type IN ('EXPENSE', 'CHEQUE_ALLOCATION') AND ISNULL(le.narration, '') LIKE '%reversal%'
               AND ISNULL(le.narration, '') NOT LIKE 'Bounce reversal undone%')
              OR le.source_type = 'SETTLEMENT_BOUNCE')
         ${dateWhere}`;
}

function paymentLineParams(filters, { chequesInHandBaId = null, bankChartCode }) {
  const dateConditions = [];
  const params = {
    chequesBaId: { type: sql.Int, value: chequesInHandBaId },
    bankCode: { type: sql.VarChar(20), value: bankChartCode },
  };
  if (filters.date_from) {
    dateConditions.push('le.entry_date >= @dateFrom');
    params.dateFrom = { type: sql.Date, value: filters.date_from };
  }
  if (filters.date_to) {
    dateConditions.push('le.entry_date <= @dateTo');
    params.dateTo = { type: sql.Date, value: filters.date_to };
  }
  return { params, dateWhere: dateConditions.length ? `AND ${dateConditions.join(' AND ')}` : '' };
}

async function paymentTrailRows(filters = {}, accounts = {}) {
  const { params, dateWhere } = paymentLineParams(filters, accounts);
  const result = await query(
    `SELECT ca.code, ca.name, ca.is_restricted, SUM(m.amount) AS total
     FROM (${paymentLinesSql(dateWhere)}
     ) m
     JOIN dbo.business_accounts ba ON ba.ba_id = m.ba_id
     JOIN dbo.chart_of_accounts ca ON ca.ac_id = ba.ac_id
     GROUP BY ca.code, ca.name, ca.is_restricted`,
    params,
  );
  return result.recordset;
}

// Payment Trail detail (per the user, 2026-12-29 — the old software's account-wise trail): the
// exact lines paymentTrailRows() sums, each with its receiving account and that account's chart
// head, so the detail's totals always equal the summary's.
async function paymentTrailLines(filters = {}, accounts = {}) {
  const { params, dateWhere } = paymentLineParams(filters, accounts);
  const result = await query(
    `SELECT m.entry_id, m.amount, ba.ba_id, ba.code, ba.name, ca.code AS chart_code, ca.name AS chart_name,
            ca.is_restricted
     FROM (${paymentLinesSql(dateWhere)}
     ) m
     JOIN dbo.business_accounts ba ON ba.ba_id = m.ba_id
     JOIN dbo.chart_of_accounts ca ON ca.ac_id = ba.ac_id`,
    params,
  );
  return result.recordset;
}

// Receipts Trail (per the user, 2026-12-29): money RECEIVED, read from the ledger on the PAYER's
// side — the mirror of paymentLinesSql. One row per line, keyed by the paying ba_id:
//   RECEIPT     the credit on the receipt's own account (rc.ba_id) — the payer; a bank-to-bank
//               receipt counts under the paying bank, as it is entered. Includes the re-credit that
//               undoes a bounce (is_internal): the customer's money is good again.
//   SETTLEMENT  the credit on the settlement's debtor (from_ba_id) — direct and endorsed alike.
// Reversals come off: the debit a bounce/return puts back on the payer (RECEIPT "… reversal …"),
// and a settlement's bounce (SETTLEMENT_BOUNCE, debit on the debtor). Commission (invoice
// discount) is not money received and stays out.
function receiptLinesSql(dateWhere) {
  return `
       SELECT le.entry_id, le.ba_id, le.credit AS amount
       FROM dbo.ledger_entries le
       LEFT JOIN dbo.receipts rl_rc ON le.source_type = 'RECEIPT' AND rl_rc.receipt_id = le.source_id
       LEFT JOIN dbo.settlements rl_st ON le.source_type = 'SETTLEMENT' AND rl_st.settlement_id = le.source_id
       WHERE le.credit > 0
         AND ((le.source_type = 'RECEIPT' AND le.ba_id = rl_rc.ba_id)
              OR (le.source_type = 'SETTLEMENT' AND le.ba_id = rl_st.from_ba_id))
         ${dateWhere}
       UNION ALL
       SELECT le.entry_id, le.ba_id, -le.debit
       FROM dbo.ledger_entries le
       LEFT JOIN dbo.receipts rl_rc ON le.source_type = 'RECEIPT' AND rl_rc.receipt_id = le.source_id
       LEFT JOIN dbo.settlements rl_st ON le.source_type = 'SETTLEMENT_BOUNCE' AND rl_st.settlement_id = le.source_id
       WHERE le.debit > 0
         AND ((le.source_type = 'RECEIPT' AND le.ba_id = rl_rc.ba_id)
              OR (le.source_type = 'SETTLEMENT_BOUNCE' AND le.ba_id = rl_st.from_ba_id))
         ${dateWhere}`;
}

async function receiptTrailLines(filters = {}) {
  const { params, dateWhere } = paymentLineParams(filters, {});
  delete params.chequesBaId; delete params.bankCode; // receiptLinesSql uses neither
  const result = await query(
    `SELECT m.entry_id, m.amount, ba.ba_id, ba.code, ba.name, ca.code AS chart_code, ca.name AS chart_name,
            ca.is_restricted
     FROM (${receiptLinesSql(dateWhere)}
     ) m
     JOIN dbo.business_accounts ba ON ba.ba_id = m.ba_id
     JOIN dbo.chart_of_accounts ca ON ca.ac_id = ba.ac_id`,
    params,
  );
  return result.recordset;
}

// UC-36 Business Accounts Ledger listing — Code/Description/Main Account/City, plus the resolved
// party category (Customer/Vendor/Employee/Bank/generic) for Overall Trail's grouping (§ new
// report). One business_accounts row is claimed by at most one party table, so the CASE below is
// unambiguous; a row nothing claims is a generic head (e.g. Business Running Expenses, Directors
// Drawings) shown under its own chart-account name.
async function businessAccountsWithCategory(bankAccountsChartCode) {
  const result = await query(
    `SELECT
       ba.ba_id, ba.code, ba.name, ba.city_id, ci.name AS city_name,
       ca.ac_id, ca.code AS ac_code, ca.name AS ac_name, ca.is_restricted,
       CASE
         WHEN cu.customer_id IS NOT NULL THEN 'CUSTOMER'
         WHEN ve.vendor_id   IS NOT NULL THEN 'VENDOR'
         WHEN em.employee_id IS NOT NULL THEN 'EMPLOYEE'
         -- A business account under the BANK ACCOUNTS chart head IS a bank, whether or not it also
         -- carries a dbo.bank_accounts detail row. Every real bank has one; CHEQUES IN HAND
         -- (migration 038, a business account under BANK ACCOUNTS with no bank_accounts row) does
         -- not, and without the parent-chart test below it fell into BUSINESS_ACCOUNT instead of
         -- grouping with the banks (reported by the user, 2026-09-26). The bank_accounts test stays
         -- as a belt-and-braces fallback for anything not under the reserved head.
         WHEN bk.bank_id IS NOT NULL OR ca.code = @bankChartCode THEN 'BANK'
         ELSE 'BUSINESS_ACCOUNT'
       END AS category,
       em.employee_type
     FROM dbo.business_accounts ba
     JOIN dbo.chart_of_accounts ca ON ca.ac_id = ba.ac_id
     LEFT JOIN dbo.cities ci        ON ci.city_id = ba.city_id
     LEFT JOIN dbo.customers cu     ON cu.ba_id = ba.ba_id
     LEFT JOIN dbo.vendors ve       ON ve.ba_id = ba.ba_id
     LEFT JOIN dbo.employees em     ON em.ba_id = ba.ba_id
     LEFT JOIN dbo.bank_accounts bk ON bk.ba_id = ba.ba_id
     WHERE ba.status = 'ACTIVE'
     ORDER BY ca.code, ba.code`,
    { bankChartCode: { type: sql.VarChar(20), value: bankAccountsChartCode } },
  );
  return result.recordset;
}

// Balance-as-of for EVERY business account in one pass (used by Business Ledger's summary mode
// and Overall Trail, which both need every account's balance rather than one at a time — avoids
// an N+1 netBalance() call per account).
// asOfDate is optional, same as netBalance: null means every posted entry.
async function businessAccountBalancesAsOf(asOfDate) {
  const dateFilter = asOfDate ? ' AND entry_date <= @asOf' : '';
  const result = await query(
    // Ledger sum only — the stored opening_balance used to be added on top here too, which would
    // now double-count it against its own OPENING rows (see netBalance above).
    `SELECT ba.ba_id,
       ISNULL(le.debit_sum, 0) - ISNULL(le.credit_sum, 0) AS balance
     FROM dbo.business_accounts ba
     LEFT JOIN (
       SELECT ba_id, SUM(debit) AS debit_sum, SUM(credit) AS credit_sum
       FROM dbo.ledger_entries WHERE ba_id IS NOT NULL${dateFilter} GROUP BY ba_id
     ) le ON le.ba_id = ba.ba_id`,
    asOfDate ? { asOf: { type: sql.Date, value: asOfDate } } : {},
  );
  return new Map(result.recordset.map((r) => [r.ba_id, Number(r.balance)]));
}

// Same, for chart accounts posted to directly (no opening_balance column there).
async function chartAccountBalancesAsOf(asOfDate) {
  const result = await query(
    `SELECT ac_id, SUM(debit) - SUM(credit) AS balance
     FROM dbo.ledger_entries WHERE ac_id IS NOT NULL AND entry_date <= @asOf GROUP BY ac_id`,
    { asOf: { type: sql.Date, value: asOfDate } },
  );
  return new Map(result.recordset.map((r) => [r.ac_id, Number(r.balance)]));
}

// Overall Trail's "direct chart account" rows — heads that ledger_entries posts to via ac_id
// rather than through a business_accounts row (SALES, PURCHASES, CASH IN HAND, COMMISSION
// ALLOWED, CHEQUES IN HAND, WAGES/SALARIES EXPENSE, ...). Only accounts with at least one posted
// entry are returned — an account nothing has ever posted to isn't worth a trial-balance row.
async function chartAccountsWithActivity() {
  const result = await query(
    `SELECT DISTINCT ca.ac_id, ca.code, ca.name, ca.is_restricted
     FROM dbo.chart_of_accounts ca
     JOIN dbo.ledger_entries le ON le.ac_id = ca.ac_id
     ORDER BY ca.code`,
  );
  return result.recordset;
}

// CB-05 — UNPOSTED money documents for the period, shaped like the posted ones so the Cash Book
// can list them alongside (per the user, 2026-08-31: "unposted records should also be displayed
// like posted records").
//
// These have NO ledger entries — that is what unposted means — so both ends have to be derived
// from the document itself, mirroring what posting would write:
//
//   draft receipt  money IN : FROM the payer (ba_id) TO cash / cheques-in-hand / the online account
//   draft expense  money OUT: FROM cash / bank / cheques-in-hand TO the payee (ba_id)
//
// The destination resolves the same way the services do at post time: online_ba_id when set,
// otherwise the named bank's own linked business account, otherwise the reserved chart account for
// the mode. A draft can be malformed in ways a posted row cannot (no CHECK constraints on the
// draft tables), so the far side may come back NULL — the caller renders that rather than dropping
// the row, since a broken draft is exactly what someone reading this report needs to see.
// chequesBaId (not a chart ac_id anymore): CHEQUES IN HAND became a business account under BANK
// ACCOUNTS in migration 038, so a cheque draft's destination is resolved through business_accounts
// (chq join below) rather than chart_of_accounts. CASH still resolves through chart_of_accounts
// (cashAcId), unchanged.
async function cashBookUnpostedSides({ date_from, date_to }, { cashAcId, chequesBaId }) {
  const result = await query(
    `SELECT 'RECEIPT' AS kind, dr.draft_id AS source_id, dr.receipt_date AS entry_date, dr.created_at, dr.amount,
            dr.payment_mode, dr.remarks, dr.cheque_no,
            payer.name AS party_name, payer.code AS party_code,
            COALESCE(oba.name, bba.name, chq.name, ca.name)  AS money_name,
            COALESCE(oba.code, bba.code, chq.code, ca.code)  AS money_code,
            CASE WHEN dr.payment_mode = 'CASH' THEN 1 ELSE 0 END AS touches_cash
     FROM dbo.draft_receipts dr
     LEFT JOIN dbo.business_accounts payer ON payer.ba_id = dr.ba_id
     LEFT JOIN dbo.business_accounts oba   ON oba.ba_id   = dr.online_ba_id
     LEFT JOIN dbo.bank_accounts     bk    ON bk.bank_id  = dr.bank_id
     LEFT JOIN dbo.business_accounts bba   ON bba.ba_id   = bk.ba_id
     LEFT JOIN dbo.business_accounts chq   ON chq.ba_id   = CASE dr.payment_mode WHEN 'CHEQUE' THEN @chequesBaId END
     LEFT JOIN dbo.chart_of_accounts ca
            ON ca.ac_id = CASE dr.payment_mode WHEN 'CASH' THEN @cashAcId END
     WHERE dr.receipt_date >= @dateFrom AND dr.receipt_date <= @dateTo
     UNION ALL
     SELECT 'EXPENSE', de.draft_id, de.expense_date, de.created_at, de.amount,
            de.payment_mode, de.remarks,
            -- Two different cheques can sit on an expense and they live in different places: one
            -- WE wrote (issued_cheque_no, a plain column) and one we RECEIVED and endorsed on
            -- (cheque_id -> dbo.cheques). Reading only the first left every CHEQUE_ENDORSED draft
            -- with an empty Cheque No column.
            COALESCE(de.issued_cheque_no, dch.cheque_no),
            payee.name, payee.code,
            COALESCE(oba.name, bba.name, chq.name, ca.name),
            COALESCE(oba.code, bba.code, chq.code, ca.code),
            CASE WHEN de.payment_mode = 'CASH' THEN 1 ELSE 0 END
     FROM dbo.draft_expenses de
     LEFT JOIN dbo.business_accounts payee ON payee.ba_id = de.ba_id
     LEFT JOIN dbo.business_accounts oba   ON oba.ba_id   = de.online_ba_id
     LEFT JOIN dbo.bank_accounts     bk    ON bk.bank_id  = de.bank_id
     LEFT JOIN dbo.business_accounts bba   ON bba.ba_id   = bk.ba_id
     LEFT JOIN dbo.cheques dch ON dch.cheque_id = de.cheque_id
     LEFT JOIN dbo.business_accounts chq   ON chq.ba_id   = CASE de.payment_mode WHEN 'CHEQUE_ENDORSED' THEN @chequesBaId END
     LEFT JOIN dbo.chart_of_accounts ca
            ON ca.ac_id = CASE de.payment_mode WHEN 'CASH' THEN @cashAcId END
     WHERE de.expense_date >= @dateFrom AND de.expense_date <= @dateTo
     UNION ALL
     -- Direct settlement drafts (2026-11-05). Both ends are outside parties: FROM is the debtor it
     -- will credit (party_*), TO the creditor it will debit (money_*). It never touches cash.
     SELECT 'SETTLEMENT', st.settlement_id, st.settlement_date, st.created_at, st.amount,
            st.payment_mode, st.remarks, st.cheque_no,
            fba.name, fba.code, tba.name, tba.code, 0
     FROM dbo.settlements st
     LEFT JOIN dbo.business_accounts fba ON fba.ba_id = st.from_ba_id
     LEFT JOIN dbo.business_accounts tba ON tba.ba_id = st.to_ba_id
     WHERE st.status = 'DRAFT'
       AND st.settlement_date >= @dateFrom AND st.settlement_date <= @dateTo
     ORDER BY entry_date, kind, source_id`,
    {
      dateFrom: { type: sql.Date, value: date_from },
      dateTo: { type: sql.Date, value: date_to },
      cashAcId: { type: sql.Int, value: cashAcId },
      chequesBaId: { type: sql.Int, value: chequesBaId },
    },
  );
  return result.recordset;
}

// CB-01 — bank-to-bank transfers, shown on the Cash Book as informational-only rows (never
// counted in the cash totals, same treatment as the grid's own cheque/online rows): a
// transfer where NEITHER side is the cash business account never touches CASH IN HAND, so
// ledgerRows() correctly never surfaces it, but the client still wants it visible for the day.
async function cashBookBankTransfers(cashBaId, { date_from, date_to }) {
  const result = await query(
    `SELECT t.transfer_id, t.transfer_date AS entry_date, t.amount, t.remarks,
            fba.name AS from_name, tba.name AS to_name
     FROM dbo.transfers t
     JOIN dbo.business_accounts fba ON fba.ba_id = t.from_ba_id
     JOIN dbo.business_accounts tba ON tba.ba_id = t.to_ba_id
     WHERE t.status = 'CONFIRMED' AND t.from_ba_id <> @cashBaId AND t.to_ba_id <> @cashBaId
       AND t.transfer_date >= @dateFrom AND t.transfer_date <= @dateTo
     ORDER BY t.transfer_date, t.transfer_id`,
    {
      cashBaId: { type: sql.Int, value: cashBaId },
      dateFrom: { type: sql.Date, value: date_from },
      dateTo: { type: sql.Date, value: date_to },
    },
  );
  return result.recordset;
}

// CB-03 — a cheque being DEPOSITED (banked), shown as its own informational-only Cash Book event
// alongside Issued/Endorsed/Received (which cashBookTransactionSides already covers). Deliberately
// excluded from cash totals — depositing a cheque already on CHEQUES IN HAND isn't new money, it's
// the same reasoning the both-sides query gives for scoping to money movements.
async function cashBookChequeDeposits({ date_from, date_to }) {
  const result = await query(
    `SELECT ca.allocation_id, ca.allocation_date AS entry_date, ca.amount,
            ch.cheque_no, rc_ba.name AS payer_name, bank.name AS bank_name
     FROM dbo.cheque_allocations ca
     JOIN dbo.receipts rc ON rc.receipt_id = ca.receipt_id
     JOIN dbo.business_accounts rc_ba ON rc_ba.ba_id = rc.ba_id
     LEFT JOIN dbo.cheques ch ON ch.cheque_id = rc.cheque_id
     LEFT JOIN dbo.bank_accounts bank ON bank.bank_id = ca.bank_id
     -- Every deposit on its own date, REVERSED ones included: a deposit bounced on a later day
     -- still happened on this one, and this day's grid prints its posting. Filtering to ACTIVE made
     -- a later bounce reach back and drop it from this panel (nothing written is ever removed from
     -- a past day's book — per the user, 2026-10-24).
     WHERE ca.disposition_type = 'DEPOSIT'
       AND ca.allocation_date >= @dateFrom AND ca.allocation_date <= @dateTo
     ORDER BY ca.allocation_date, ca.allocation_id`,
    {
      dateFrom: { type: sql.Date, value: date_from },
      dateTo: { type: sql.Date, value: date_to },
    },
  );
  return result.recordset;
}

// New "Overall Searching" (UC-none — user-requested) — backed by the migration 008 VIEW so it
// CB-04 — BOTH sides of every money transaction in the period, for the Cash Book's two-row-per-
// transaction view (per the user, 2026-08-31: "first row is shown from which the payment is
// received and then next row shows in which account the payment is received into").
//
// A transaction qualifies EITHER of two ways, and needs both tests:
//
//   (a) any of its lines touches one of WentoX's own money heads — CASH IN HAND, BANK ACCOUNTS or
//       CHEQUES IN HAND — reached as a chart account directly (le.ac_id) or through a business
//       account sitting under one (ba.ac_id). This is what catches a journal voucher posted
//       straight to cash.
//
//   (b) it IS a money document by type. Test (a) alone used to be enough, but since ONLINE
//       settlements were opened up to ANY business account (migration 028/029) the money can land
//       somewhere with no money head above it at all: an ONLINE receipt paid into a VENDOR account
//       posts Dr <vendor> / Cr <customer> and touches none of the three heads, so it vanished from
//       this report entirely while showing as POSTED on its voucher (reported by the user,
//       2026-08-31 — a 21,000 receipt from "kjn" received into "IKRAM LEATHER").
//
// SALE_BILL/PURCHASE are deliberately absent from (b): sold or bought on credit, they move no
// money and belong on a ledger, not in a cash book. If one is settled, the settling RECEIPT or
// EXPENSE is its own document and qualifies on its own.
//
// Once a transaction qualifies, EVERY line of it is returned, including the counterparty (a
// customer, a vendor, an expense head) — that counterparty is the other endpoint the report was
// missing.
//
// Scoped to money transactions on purpose. Reading every ledger line in the period would drag in
// sales and purchases on credit, which move no cash and have no place in a cash book.
//
// `is_money_side` marks which end is ours, so the caller can compute the cash summary from our own
// side alone while still printing both. `touches_cash` picks the column pair — both lines of one
// transaction MUST land in the same pair or the two totals cannot tie.
async function cashBookTransactionSides({ date_from, date_to }, { cashAcId, bankAcId, chequesAcId }) {
  const result = await query(
    `WITH money_lines AS (
       SELECT le.source_type, le.source_id,
              MAX(CASE WHEN le.ac_id = @cashAcId OR ba.ac_id = @cashAcId THEN 1 ELSE 0 END) AS touches_cash
       FROM dbo.ledger_entries le
       LEFT JOIN dbo.business_accounts ba ON ba.ba_id = le.ba_id
       WHERE le.entry_date >= @dateFrom AND le.entry_date <= @dateTo
         AND (le.ac_id IN (@cashAcId, @bankAcId, @chequesAcId)
              OR ba.ac_id IN (@cashAcId, @bankAcId, @chequesAcId)
              -- SETTLEMENT (2026-11-05): a direct settlement is between two outside parties, so
              -- (a) only caught the ones that happened to name a bank; customer -> vendor ones
              -- never showed.
              OR le.source_type IN ('RECEIPT', 'EXPENSE', 'TRANSFER', 'DEPOSIT',
                                    'CHEQUE_ALLOCATION', 'COMMISSION', 'SETTLEMENT',
                                    -- 051: a settlement's cheque bouncing restores both parties
                                    'SETTLEMENT_BOUNCE'))
         -- OPENING is a bookkeeping seed against OPENING BALANCE EQUITY, not money moving between
         -- two parties, and it is posted on the day an account is CREATED — so adding a bank with
         -- a 7,500,000 opening balance would otherwise land a 7,500,000 "transaction" in that
         -- day's book and swamp every real movement. The balance it establishes is already carried
         -- by every account balance, and by Opening Cash on this very report.
         AND le.source_type <> 'OPENING'
         -- Journal vouchers are adjustments between ledgers, not money anyone handed over that
         -- day, and are not printed in the Cash Book (per the user, 2026-11-05). They stay on every
         -- ledger. None posts to CASH IN HAND, so the cash summary is unchanged by leaving them out.
         AND le.source_type <> 'JOURNAL_VOUCHER'
         -- is_internal (migration 045): bookkeeping kept on the ledgers but not a movement anyone
         -- made that day — today only the re-credit a bounced cheque gets when it is used again
         -- (cheques.service.js#recreditIfBounced). Printed, it made one hand-over read as two
         -- entries (reported 2026-10-23). Reversals are NOT internal: they print on their own day.
         AND le.is_internal = 0
       GROUP BY le.source_type, le.source_id
     )
     SELECT le.entry_id, le.source_type, le.source_id, le.entry_date,
            -- When this posting was WRITTEN, as opposed to the date it is dated. The Cash Book
            -- orders newest-entered first, and those two differ whenever anything is backdated.
            le.created_at,
            le.debit, le.credit, le.narration,
            COALESCE(ba.name, ca.name) AS side_name,
            COALESCE(ba.code, ca.code) AS side_code,
            m.touches_cash,
            CASE WHEN le.ac_id IN (@cashAcId, @bankAcId, @chequesAcId)
                   OR ba.ac_id IN (@cashAcId, @bankAcId, @chequesAcId)
                 THEN 1 ELSE 0 END AS is_money_side,
            CASE WHEN le.ac_id = @cashAcId OR ba.ac_id = @cashAcId THEN 1 ELSE 0 END AS is_cash_side,
            -- Cheque number and the REAL payment mode, resolved back to the source document. The
            -- ledger stores neither: it records amounts and accounts, not how the money travelled.
            -- Correlated subqueries rather than joins, because each source_type reaches the cheque
            -- by a different route and a join chain per type would multiply the row set.
            CASE le.source_type
              WHEN 'RECEIPT' THEN (SELECT ch.cheque_no FROM dbo.receipts rc
                                     JOIN dbo.cheques ch ON ch.cheque_id = rc.cheque_id
                                    WHERE rc.receipt_id = le.source_id)
              WHEN 'EXPENSE' THEN (SELECT COALESCE(ex.issued_cheque_no, ch2.cheque_no) FROM dbo.expenses ex
                                     LEFT JOIN dbo.cheques ch2 ON ch2.cheque_id = ex.cheque_id
                                    WHERE ex.expense_id = le.source_id)
              WHEN 'CHEQUE_ALLOCATION' THEN (SELECT ch3.cheque_no FROM dbo.cheque_allocations ca
                                               JOIN dbo.receipts rc2 ON rc2.receipt_id = ca.receipt_id
                                               JOIN dbo.cheques ch3 ON ch3.cheque_id = rc2.cheque_id
                                              WHERE ca.allocation_id = le.source_id)
              WHEN 'SETTLEMENT' THEN (SELECT st.cheque_no FROM dbo.settlements st WHERE st.settlement_id = le.source_id)
              WHEN 'SETTLEMENT_BOUNCE' THEN (SELECT st.cheque_no FROM dbo.settlements st WHERE st.settlement_id = le.source_id)
            END AS doc_cheque_no,
            CASE le.source_type
              WHEN 'RECEIPT' THEN (SELECT rc.payment_mode FROM dbo.receipts rc WHERE rc.receipt_id = le.source_id)
              WHEN 'EXPENSE' THEN (SELECT ex.payment_mode FROM dbo.expenses ex WHERE ex.expense_id = le.source_id)
              WHEN 'CHEQUE_ALLOCATION' THEN 'CHEQUE'
              WHEN 'SETTLEMENT' THEN (SELECT st.payment_mode FROM dbo.settlements st WHERE st.settlement_id = le.source_id)
              WHEN 'SETTLEMENT_BOUNCE' THEN 'CHEQUE'
            END AS doc_payment_mode
     FROM money_lines m
     JOIN dbo.ledger_entries le
       ON le.source_type = m.source_type AND le.source_id = m.source_id
      -- Same date window as money_lines. One document can post on several dates (a cheque
      -- endorsement on 10 Oct and its return on 15 Oct share source_id = the allocation), and
      -- without this the 15 Oct book also printed the 10 Oct postings. Both lines of one posting
      -- always carry the same date, so no posting is ever split by this.
      AND le.entry_date >= @dateFrom AND le.entry_date <= @dateTo
      AND le.is_internal = 0
     LEFT JOIN dbo.business_accounts ba ON ba.ba_id = le.ba_id
     LEFT JOIN dbo.chart_of_accounts ca ON ca.ac_id = le.ac_id
     -- NATURAL POSTING ORDER (entry_id), not credit-first. One source document can hold more than
     -- one posting event — a receipt that later BOUNCED carries the original two lines and the
     -- reversal's two under the same source_id — and the caller separates them by walking this
     -- order until debits and credits balance. Reordering here would destroy that adjacency.
     ORDER BY le.entry_date, le.source_type, le.source_id, le.entry_id`,
    {
      dateFrom: { type: sql.Date, value: date_from },
      dateTo: { type: sql.Date, value: date_to },
      cashAcId: { type: sql.Int, value: cashAcId },
      bankAcId: { type: sql.Int, value: bankAcId },
      chequesAcId: { type: sql.Int, value: chequesAcId },
    },
  );
  return result.recordset;
}

// stays current with customers/vendors/employees/sub_customers/business_accounts automatically,
// no app-side UNION to keep in sync by hand.
async function overallDirectory(searchQuery, entityType) {
  const conditions = [];
  const params = {};
  if (searchQuery) {
    conditions.push('(name LIKE @search OR CAST(entity_id AS VARCHAR(20)) LIKE @search)');
    params.search = { type: sql.NVarChar(150), value: `%${searchQuery}%` };
  }
  if (entityType) {
    conditions.push('entity_type = @entityType');
    params.entityType = { type: sql.VarChar(20), value: entityType };
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await query(`SELECT * FROM dbo.vw_overall_directory ${where} ORDER BY name`, params);
  return result.recordset;
}

// ── Sale detail reports (Customer Sales / Article Sales) ─────────────────────────────────────────
// One row per POSTED sale-bill or sale-return LINE. "Posted" is derived from ledger_entries, the
// same rule saleAggregateByCustomer above uses (sale_bills/sale_returns have no status column).
// Dates come back as 'YYYY-MM-DD' text (style 23) so no timezone shift can move a day.
// `filters`: { customerId | articleId, dateFrom, dateTo }.
function saleDetailConditions(filters, dateCol, params) {
  const conditions = [];
  if (filters.customerId != null) {
    conditions.push('h.customer_id = @customerId');
    params.customerId = { type: sql.Int, value: filters.customerId };
  }
  if (filters.articleId != null) {
    conditions.push('a.article_id = @articleId');
    params.articleId = { type: sql.Int, value: filters.articleId };
  }
  if (filters.dateFrom) {
    conditions.push(`h.${dateCol} >= @dateFrom`);
    params.dateFrom = { type: sql.Date, value: filters.dateFrom };
  }
  if (filters.dateTo) {
    conditions.push(`h.${dateCol} <= @dateTo`);
    params.dateTo = { type: sql.Date, value: filters.dateTo };
  }
  return conditions;
}

async function saleDetailLines(filters = {}) {
  const params = {};
  const saleWhere = [
    ...saleDetailConditions(filters, 'bill_date', params),
    "EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_BILL' AND le.source_id = h.bill_id)",
  ].join(' AND ');
  const returnWhere = [
    ...saleDetailConditions(filters, 'return_date', params),
    "EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_RETURN' AND le.source_id = h.return_id)",
  ].join(' AND ');

  const result = await query(
    `SELECT * FROM (
       SELECT 'SALE' AS kind, 0 AS kind_order, h.bill_id AS doc_id, CONVERT(char(10), h.bill_date, 23) AS doc_date,
              h.bill_no, c.name AS customer_name, a.code AS article_code, a.name AS article_name, ac.color,
              i.cartons, i.pairs, i.rate, i.discount_percent, i.value, i.line_no
       FROM dbo.sale_bill_items i
       JOIN dbo.sale_bills h ON h.bill_id = i.bill_id
       JOIN dbo.customers c ON c.customer_id = h.customer_id
       JOIN dbo.article_colors ac ON ac.variant_id = i.variant_id
       JOIN dbo.articles a ON a.article_id = ac.article_id
       WHERE ${saleWhere}
       UNION ALL
       SELECT 'RETURN', 1, h.return_id, CONVERT(char(10), h.return_date, 23),
              h.bill_no, c.name, a.code, a.name, ac.color,
              i.cartons, i.pairs, i.rate, i.discount_percent, i.value, i.line_no
       FROM dbo.sale_return_items i
       JOIN dbo.sale_returns h ON h.return_id = i.return_id
       JOIN dbo.customers c ON c.customer_id = h.customer_id
       JOIN dbo.article_colors ac ON ac.variant_id = i.variant_id
       JOIN dbo.articles a ON a.article_id = ac.article_id
       WHERE ${returnWhere}
     ) q
     ORDER BY doc_date, kind_order, doc_id, line_no`,
    params,
  );
  return result.recordset;
}

// Bill-level (invoice) discounts of the same posted documents: a sale bill's net value is its
// lines minus this, so the Customer Sales page lists it to reconcile with the Sale Report.
async function saleDetailInvoiceDiscounts(filters = {}) {
  const params = {};
  const saleWhere = [
    ...saleDetailConditions({ ...filters, articleId: null }, 'bill_date', params),
    'h.invoice_discount <> 0',
    "EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_BILL' AND le.source_id = h.bill_id)",
  ].join(' AND ');
  const returnWhere = [
    ...saleDetailConditions({ ...filters, articleId: null }, 'return_date', params),
    'h.invoice_discount <> 0',
    "EXISTS (SELECT 1 FROM dbo.ledger_entries le WHERE le.source_type = 'SALE_RETURN' AND le.source_id = h.return_id)",
  ].join(' AND ');
  const result = await query(
    `SELECT 'SALE' AS kind, h.bill_id AS doc_id, h.bill_no, h.invoice_discount
       FROM dbo.sale_bills h WHERE ${saleWhere}
     UNION ALL
     SELECT 'RETURN', h.return_id, h.bill_no, h.invoice_discount
       FROM dbo.sale_returns h WHERE ${returnWhere}`,
    params,
  );
  return result.recordset;
}

module.exports = {
  productionLog,
  productLedger,
  productLedgerOpening,
  vendorStock,
  ledgerRows,
  netBalance,
  saleAggregateByCustomer,
  saleDetailLines,
  saleDetailInvoiceDiscounts,
  vendorReportRows,
  paymentTrailRows,
  paymentTrailLines,
  receiptTrailLines,
  businessAccountsWithCategory,
  businessAccountBalancesAsOf,
  chartAccountBalancesAsOf,
  chartAccountsWithActivity,
  cashBookBankTransfers,
  cashBookChequeDeposits,
  cashBookTransactionSides,
  cashBookUnpostedSides,
  overallDirectory,
};
