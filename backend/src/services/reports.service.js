// Service layer: business logic, validation, transactions.
// Throw ApiError for expected failures; use withTransaction for multi-write ops.
const repository = require('../repositories/reports.repository');
const stockService = require('./stock.service');
const vendorsService = require('./vendors.service');
const businessAccountsService = require('./businessAccounts.service');
const ApiError = require('../errors/ApiError');
const CODES = require('../constants/reservedAccounts');
const { findByCode, findById: findChartAccountById } = require('../repositories/chartAccounts.repository');
const { toISODate, todayISO } = require('../utils/dates');

// UC-03 on the READ side. The write side has enforced this since 2026-08-10
// (businessAccounts.service.js#assertAccessible), but every report channel except payment-trail
// passed no session at all, so a USER could pull the balance and the full ledger of any bank or
// Directors-Drawings account through the Reports Hub — precisely the accounts the rule exists to
// hide. Adding the Balance column to the Business Ledger directory put those figures on a list
// rather than behind a click, which is what made it worth closing now.
//
// Takes ac_id as well as ba_id because reports:account-ledger accepts either, and BANK ACCOUNTS /
// Directors Expenses – Drawings are themselves chart accounts a USER could name directly.
//
// Same contract as assertAccessible: NO session means an internal caller (vendorLedger, the Cash
// Book), which is trusted and unfiltered. Only a request that arrived with a session is judged.
async function assertReadable({ ba_id, ac_id }, session) {
  if (!session || session.role === 'ADMIN') return;
  if (ba_id) await businessAccountsService.assertAccessible(ba_id, session);
  if (ac_id) {
    const chartAccount = await findChartAccountById(ac_id);
    if (chartAccount?.is_restricted) {
      throw ApiError.unauthorized('This account is restricted to administrators');
    }
  }
}

// Drops restricted accounts from a list rather than throwing — a USER asking for "every account"
// is a legitimate request, they simply get the accounts they are allowed to see.
function visibleTo(session, rows) {
  if (!session || session.role === 'ADMIN') return rows;
  return rows.filter((r) => !r.is_restricted);
}


// Weekly/monthly/overall convenience on top of explicit date_from/date_to (explicit wins) — same
// convention as saleBills.service.js/purchases.service.js#resolveDateRange.
function resolveDateRange(filters) {
  if (filters.date_from || filters.date_to) {
    return { date_from: filters.date_from, date_to: filters.date_to };
  }
  const today = new Date();
  if (filters.range === 'weekly') {
    const from = new Date(today);
    from.setDate(from.getDate() - 7);
    return { date_from: toISODate(from), date_to: toISODate(today) };
  }
  if (filters.range === 'monthly') {
    const from = new Date(today.getFullYear(), today.getMonth(), 1);
    return { date_from: toISODate(from), date_to: toISODate(today) };
  }
  return {}; // 'overall' or unspecified — no date filter
}

// Current Stock tab — thin pass-through to stock.service.js#currentStock (already does the
// cartons/extra-pairs conversion); kept as its own reports:stock channel per the milestone's
// naming, rather than folding the two modules together.
function stock(filters = {}) {
  return stockService.currentStock({ article_id: filters.article_id, category_id: filters.category_id, as_of_date: filters.as_of_date });
}

function production(filters = {}) {
  return repository.productionLog({
    article_id: filters.article_id,
    category_id: filters.category_id,
    search: filters.search,
    ...resolveDateRange(filters),
  });
}

// UC-29/UC-38 Product Ledger — every stock_movements row (PRODUCTION, SALE, SALE_RETURN, OPENING,
// ADJUSTMENT). `debit`/`credit` on each row are the plain sign split (positive = in, negative =
// out, CK_stock_movements_sign).
//
// `products` is one line per product+colour (client 2026-10-12, columns per the client 2026-11-08,
// after their old software): Opening (stock before date_from), In, Return, Total Stock = Opening +
// In + Return, Out, Balance = Total Stock - Out = the stock on date_to. The columns go by the
// DOCUMENT that moved the stock, not the sign: a sale bill's unpost/edit writes positive ADJUSTMENT
// rows that put pairs back, and those reduce Out rather than adding to In. See movementBucket().
// A product+colour appears if it had opening stock or moved in the period. Each row also carries
// its `bucket` and `running_balance` within its product+colour, for the Detailed view.
const OUT_SOURCES = ['SALE_BILL', 'DRAFT_SALE_BILL'];
const RETURN_SOURCES = ['SALE_RETURN', 'DRAFT_SALE_RETURN'];
// IN is the Stock Voucher, plus anything entered straight onto stock (production, opening, manual
// adjustment) — stock coming in that no sale document moved.
function movementBucket(sourceType) {
  if (OUT_SOURCES.includes(sourceType)) return 'OUT';
  if (RETURN_SOURCES.includes(sourceType)) return 'RETURN';
  return 'IN';
}

async function productLedger(filters = {}) {
  const range = resolveDateRange(filters);
  const articleFilters = {
    article_id: filters.article_id,
    category_id: filters.category_id,
    vendor_id: filters.vendor_id,
    search: filters.search,
  };
  const [rows, openings] = await Promise.all([
    repository.productLedger({ ...articleFilters, ...range }),
    repository.productLedgerOpening({ ...articleFilters, ...range }),
  ]);

  const products = new Map();
  const productFor = (r) => {
    let p = products.get(r.variant_id);
    if (!p) {
      p = {
        variant_id: r.variant_id,
        article_id: r.article_id,
        article_code: r.article_code,
        article_name: r.article_name,
        color: r.color,
        category_name: r.category_name,
        vendor_name: r.vendor_name,
        packing: r.effective_packing,
        opening: 0,
        in: 0,
        returned: 0,
        total_stock: 0,
        out: 0,
        balance: 0,
      };
      products.set(r.variant_id, p);
    }
    return p;
  };
  for (const o of openings) {
    const p = productFor(o);
    p.opening = o.opening;
    p.balance = o.opening;
  }

  let totalIn = 0;
  let totalOut = 0;
  const mapped = rows.map((r) => {
    const debit = r.qty_pairs > 0 ? r.qty_pairs : 0;
    const credit = r.qty_pairs < 0 ? -r.qty_pairs : 0;
    totalIn += debit;
    totalOut += credit;
    const bucket = movementBucket(r.source_type);
    const p = productFor(r);
    if (bucket === 'OUT') p.out -= r.qty_pairs;
    else if (bucket === 'RETURN') p.returned += r.qty_pairs;
    else p.in += r.qty_pairs;
    p.balance += r.qty_pairs;
    return { ...r, debit, credit, bucket, running_balance: p.balance };
  });
  for (const p of products.values()) p.total_stock = p.opening + p.in + p.returned;

  const productList = [...products.values()].sort((a, b) =>
    String(a.article_code).localeCompare(String(b.article_code), undefined, { numeric: true })
    || String(a.color).localeCompare(String(b.color)));
  const totals = productList.reduce((t, p) => ({
    opening: t.opening + p.opening,
    in: t.in + p.in,
    returned: t.returned + p.returned,
    total_stock: t.total_stock + p.total_stock,
    out: t.out + p.out,
    balance: t.balance + p.balance,
  }), { opening: 0, in: 0, returned: 0, total_stock: 0, out: 0, balance: 0 });

  return {
    rows: mapped, total_in: totalIn, total_out: totalOut, net: totalIn - totalOut,
    products: productList, product_totals: totals,
  };
}

// UC-30 Vendor Stock — read side; the write side (reduce quantity) lives on stock.service.js
// (stock:reduce-vendor-stock), since Reports itself is read-only (UC-30's own note is the one
// exception, and it belongs with the rest of the stock-writing surface, not here).
function vendorStock(filters = {}) {
  return repository.vendorStock({ as_of_date: filters.as_of_date });
}

// LED-02 (changes-14-09-26.md, 2026-09-15): "mode of payment" — confirmed with the client to apply
// only to document types that actually record cash/cheque/bank AT POSTING TIME: Receipt, Expense,
// and Cheque Endorsement/Return (always a cheque, by definition — cheque_allocations carries no
// payment_mode column of its own, there's nothing else it could be). Every other document type
// (Sale Bill, Purchase, Transfer, Journal Voucher, Wage/Salary Run, Opening Balance, Direct
// Settlement) is on-account or has no such concept — omitted cleanly, per the item's own rule,
// rather than printing an empty label.
const PAYMENT_MODE_LABELS = {
  CASH: 'Cash', CHEQUE: 'Cheque', ONLINE: 'Bank Transfer', CHEQUE_ENDORSED: 'Cheque', CHEQUE_ISSUED: 'Cheque',
};
function paymentModeLabelFor(r) {
  if (r.source_type === 'RECEIPT' && r.rc_payment_mode) return PAYMENT_MODE_LABELS[r.rc_payment_mode] || null;
  if (r.source_type === 'EXPENSE' && r.ex_payment_mode) return PAYMENT_MODE_LABELS[r.ex_payment_mode] || null;
  if (r.source_type === 'CHEQUE_ALLOCATION') return 'Cheque';
  return null;
}

// Ledger narration for a payment (per the user, 2026-09-18): ONLY the mode of payment — and for a
// cheque, its number and due date — never the account name (the ledger already IS that account;
// the counter account was noise). "Cheque #123456 — Due 20/09/2026".
function dmy(d) {
  if (!d) return null;
  const x = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(x.getTime())) return null;
  return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')}/${x.getUTCFullYear()}`;
}
function paymentNarration(mode, chequeNo, dueDate) {
  if (mode !== 'Cheque') return mode;
  const parts = ['Cheque'];
  if (chequeNo) parts[0] = `Cheque #${chequeNo}`;
  const due = dmy(dueDate);
  if (due) parts.push(`Due ${due}`);
  return parts.join(' — ');
}

// ── Shared ledger + balance helpers ─────────────────────────────────────────────────────────
// UC-35 Khaata row shape — reused by account-ledger, business-ledger's detail view, and the two
// new reports (overall-trail drill-down, overall-search drill-down).
// ONLINE payment posted directly to a specific business account (migration 028/029's online_ba_id)
// rather than a generic bank — names that counter-party, since the 2026-09-18 "never show the
// account name, the counter side is noise" rule only holds when that counter side is always the
// same generic bank. Once it can be any specific party (e.g. a customer's receipt paid straight
// into a vendor's account), that name IS the information, not noise — reported 2026-09-21: both
// ledgers showed a bare "Bank Transfer", telling neither side who the other party actually was.
//
// mainFlowsOut distinguishes which side of the pair "originates" the money, since the two callers
// are mirror images: a RECEIPT's own party (rc_ba, the customer) is the SOURCE — money flows OUT
// of them onward to online_ba — so viewing the customer's ledger says "to <online_ba>" and viewing
// online_ba's ledger says "from <customer>". An EXPENSE's own party (ex_ba, who got paid) is the
// DESTINATION — money flows IN from online_ba — so it's the exact reverse: viewing ex_ba's ledger
// says "from <online_ba>", viewing online_ba's ledger says "to <ex_ba>".
function namedOnlineCounterparty(base, {
  paymentMode, onlineBaId, onlineBaName, mainName, viewedBaId, mainBaId, mainFlowsOut,
}) {
  if (paymentMode !== 'ONLINE' || !onlineBaId || !viewedBaId) return base;
  const viewingMain = viewedBaId === mainBaId;
  const viewingSource = viewingMain ? mainFlowsOut : !mainFlowsOut;
  const otherName = viewingMain ? onlineBaName : mainName;
  if (!otherName) return base;
  return `${base} — ${viewingSource ? 'to' : 'from'} ${otherName}`;
}

// A bounce, a return and the re-credit that undoes a bounce all reuse the source document's own
// source_type (reverse-never-erase), so on a ledger they used to read as one more "Receipt (Jamma)"
// — Dasti Lain Dain's ledger showed the 18/10 bounce and the 23/10 re-credit as plain receipts
// (reported 2026-10-25). Their own narration says which they are; this names them for the Type
// column. Null for anything else, so the caller keeps its usual label.
function reversalLabel(narration) {
  if (!narration) return null;
  if (/^Bounce reversal undone/i.test(narration)) return 'Bounce Undone';
  if (/^BOUNCED reversal/i.test(narration)) return 'Cheque Bounced';
  if (/^RETURNED reversal/i.test(narration)) return 'Cheque Returned';
  return null;
}

// User narration rule (per the user, 2026-11-28): whatever the user typed on a voucher always shows
// in the ledger, AFTER the system/rule-built text for that voucher type — "<rule text> — <user
// text>". Nothing typed → the rule text exactly as before.
function withUserNarration(base, userText) {
  const typed = userText ? String(userText).trim() : '';
  if (!typed) return base;
  return base ? `${base} — ${typed}` : typed;
}

function formatLedgerRow(r, viewedBaId) {
  let type = r.source_type;
  let inv_no = null;
  let bill_no = null;
  let narration = r.narration;
  let cheque_no = null;
  let cheque_date = null;
  let cheque_received_date = null;
  // The user's own typed text for this row's voucher, kept apart too so a purchase expanded into
  // per-item rows on the frontend can still show it (on the first item row).
  let user_narration = null;

  switch (r.source_type) {
    case 'SALE_BILL':
      // Per the user (2026-11-28): "SAME" = delivered to the main customer itself; otherwise the
      // sub customer's name only. The bill's own number already sits in the Inv # column.
      type = 'Sale Bill'; inv_no = r.sb_system_no ?? r.sb_inv_no; bill_no = r.sb_bill_no;
      user_narration = r.sb_remarks;
      narration = withUserNarration(r.sb_sub_name || 'SAME', user_narration);
      break;
    case 'SALE_RETURN':
      type = 'Sale Return'; inv_no = r.sr_system_no ?? r.sr_inv_no; bill_no = r.sr_bill_no;
      user_narration = r.sr_remarks;
      narration = withUserNarration(r.sr_sub_name || 'SAME', user_narration);
      break;
    case 'RECEIPT': {
      type = reversalLabel(r.narration) || 'Receipt (Jamma)'; inv_no = r.rc_voucher_no ?? null;
      // A bounce/return reversal reuses source_type='RECEIPT' on purpose (reverse-never-erase,
      // §6.1) with its OWN narration ("BOUNCED reversal of receipt #X") — that must win over the
      // receipt's own remarks, or the reversal row would misleadingly look like a normal receipt.
      const isReversal = r.narration && /reversal/i.test(r.narration);
      narration = isReversal ? r.narration : paymentNarration(paymentModeLabelFor(r) || 'Receipt', r.cheque_no, r.cheque_date);
      if (!isReversal) {
        narration = namedOnlineCounterparty(narration, {
          paymentMode: r.rc_payment_mode, onlineBaId: r.rc_online_ba_id, onlineBaName: r.rc_online_ba_name,
          mainName: r.rc_account_name, viewedBaId, mainBaId: r.rc_ba_id, mainFlowsOut: true,
        });
        // The line's own remarks, else the voucher header's (2026-11-28). A reversal row already
        // carries its own remarks in its stored text.
        user_narration = r.rc_remarks || r.rv_remarks;
        narration = withUserNarration(narration, user_narration);
      }
      if (r.cheque_no) { cheque_no = r.cheque_no; cheque_date = r.cheque_date; cheque_received_date = r.cheque_received_date; }
      break;
    }
    case 'COMMISSION':
      type = 'Commission';
      user_narration = r.rc_remarks || r.rv_remarks;
      narration = withUserNarration(narration || 'Invoice Discount / Commission', user_narration);
      break;
    case 'EXPENSE':
      type = 'Expense'; inv_no = r.ex_voucher_no ?? null;
      narration = paymentNarration(
        paymentModeLabelFor(r) || 'Expense',
        r.ex_payment_mode === 'CHEQUE_ISSUED' ? r.ex_issued_cheque_no : r.ex_cheque_no,
        r.ex_payment_mode === 'CHEQUE_ISSUED' ? r.ex_issued_cheque_date : r.ex_cheque_date,
      );
      narration = namedOnlineCounterparty(narration, {
        paymentMode: r.ex_payment_mode, onlineBaId: r.ex_online_ba_id, onlineBaName: r.ex_online_ba_name,
        mainName: r.ex_ba_name, viewedBaId, mainBaId: r.ex_ba_id, mainFlowsOut: false,
      });
      user_narration = r.ex_remarks || r.ev_remarks;
      narration = withUserNarration(narration, user_narration);
      break;
    case 'WAGE_RUN':
      type = 'Wage Run'; narration = 'HISAB';
      break;
    case 'SALARY_RUN': {
      type = 'Salary Run';
      const pm = new Date(r.sar_period_month);
      const month = pm.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
      user_narration = r.sar_item_remarks;
      narration = withUserNarration(`Salary for ${month} ${pm.getUTCFullYear()}`, user_narration);
      break;
    }
    case 'TRANSFER':
      // No "From → To" account names any more (2026-09-18) — remarks if typed, else nothing extra.
      type = 'Transfer'; narration = r.tr_remarks || '';
      break;
    // The stored narration already names the other side ("Settled directly to/by X") — that is the
    // whole point of the document, so it wins over the user's free-text remarks rather than the
    // usual remarks-first order. Remarks are appended when present.
    case 'SETTLEMENT': {
      // "Settlement #1" told the reader nothing (per the user, 2026-09-22). A direct settlement is
      // one party paying another on our behalf, so the line has to say WHICH way it went, WITH
      // WHOM, HOW it was paid (cheque number and due date included) and any remarks typed on it.
      // The other party is the substance of the document here, not the "counter account name"
      // dropped from payment rows on 2026-09-18.
      type = 'Direct Settlement';
      const paidOut = r.ba_id != null && r.st_from_ba_id === r.ba_id;
      const other = paidOut ? r.st_to_name : r.st_from_name;
      const mode = r.st_payment_mode === 'CHEQUE'
        ? paymentNarration('Cheque', r.st_cheque_no, r.st_cheque_date)
        : (PAYMENT_MODE_LABELS[r.st_payment_mode] || null);
      const parts = [other ? `Settled ${paidOut ? 'to' : 'by'} ${other}` : `Settlement #${r.source_id}`];
      if (mode) parts.push(mode);
      if (r.st_remarks) parts.push(r.st_remarks);
      narration = parts.join(' — ');
      break;
    }
    // Migration 051: the reversal of a settlement whose cheque bounced. Its own Type, so a ledger
    // never reads it as one more settlement, and it names the other side like the settlement does.
    case 'SETTLEMENT_BOUNCE': {
      // Migration 052: a return posts the same rows; bounce_type says which it was.
      const returned = r.st_bounce_type === 'RETURNED';
      type = returned ? 'Settlement Returned' : 'Settlement Bounced';
      const verb = returned ? 'Returned' : 'Bounced';
      const isDebtor = r.ba_id != null && r.st_from_ba_id === r.ba_id;
      const other = isDebtor ? r.st_to_name : r.st_from_name;
      const cheque = paymentNarration('Cheque', r.st_cheque_no, r.st_cheque_date);
      const parts = [other
        ? (isDebtor ? `${verb} — settlement to ${other} reversed` : `${verb} — settlement by ${other} reversed`)
        : `Settlement #${r.source_id} ${verb.toLowerCase()}`];
      if (cheque) parts.push(cheque);
      if (r.st_bounce_reason) parts.push(r.st_bounce_reason);
      narration = parts.join(' — ');
      break;
    }
    // The stored narration is the line's narration (else the header reason) and stands as-is.
    // Rows posted before 2026-12-09 still carry a "Journal Voucher #N — " prefix that repeats the
    // Type/Inv No columns (and N was the internal jv_id, not voucher_no) — stripped here so old and
    // new postings read the same without rewriting posted ledger data.
    case 'JOURNAL_VOUCHER':
      type = 'Journal Voucher'; inv_no = r.jv_voucher_no != null ? Number(r.jv_voucher_no) || r.jv_voucher_no : null;
      // Tied to this row's own jv_id so a user-typed "Journal Voucher #…" narration is left alone;
      // a pre-2026-09-18 row may have stored the reason as the text "null" — that reads as empty.
      narration = (narration || '').replace(new RegExp(`^Journal Voucher #${r.source_id}\\b(\\s*—\\s*)?`), '');
      if (narration === 'null') narration = '';
      break;
    case 'PURCHASE':
      // LED-01 (changes-14-09-26.md, corrected 2026-09-15 per the client): a single-item purchase
      // must render exactly as it always did — type + the original combined narration, untouched.
      // Only a MORE-THAN-ONE-item purchase gets the per-item row treatment, entirely on the
      // frontend from `purchase_items` below; this case intentionally does nothing extra.
      type = 'Purchase'; inv_no = r.pu_system_no ?? null;
      user_narration = r.pu_remarks;
      narration = withUserNarration(narration, user_narration);
      break;
    case 'PURCHASE_RETURN':
      type = 'Purchase Return'; inv_no = r.pr_system_no ?? null;
      user_narration = r.pr_remarks;
      narration = withUserNarration(narration, user_narration);
      break;
    case 'CHEQUE_ALLOCATION': {
      // Both the original endorsement (cheques.service.js#endorseToVendor/endorseToExpense,
      // narration "Cheque #X to vendor/expense") and its later reversal (reverseOneAllocation/
      // reverseCheque, narration "... reversal — Cheque #N — Due D") share source_type
      // CHEQUE_ALLOCATION — same reverse-never-erase pattern as the RECEIPT case above, so the
      // same "reversal" narration sniff distinguishes them instead of showing one generic label
      // for both directions of money movement.
      const isReversal = r.narration && /reversal/i.test(r.narration);
      type = isReversal ? (reversalLabel(r.narration) || 'Cheque Return') : 'Cheque Endorsement';
      // The stored text names the bank/vendor and an internal cheque id — replaced by the real
      // cheque number and due date (2026-09-18). A reversal keeps its own explanatory text.
      if (!isReversal) {
        user_narration = r.cal_remarks;
        narration = withUserNarration(paymentNarration('Cheque', r.cal_cheque_no, r.cal_cheque_date), user_narration);
      }
      break;
    }
    case 'DEPOSIT':
      user_narration = r.dp_remarks;
      narration = withUserNarration(narration, user_narration);
      break;
    case 'OPENING':
      type = 'Opening Balance';
      break;
    default:
      break;
  }

  // Stored narrations were written with the document's INTERNAL id ("Sale bill #5026") — swap that for the number the user knows it by, i.e. the same Inv # shown
  // beside it (per the user, 2026-09-18: "why in narration it shows sale bill no 5026").
  if (inv_no != null && narration && r.source_id != null) {
    const idRef = new RegExp(`^((?:Sale bill|Sale return|Purchase|Purchase return) #)${r.source_id}\\b`, 'i');
    narration = narration.replace(idRef, `$1${inv_no}`);
  }

  // LED-02's counter-account name + "(mode)" suffix removed (per the user, 2026-09-18): payment rows
  // now carry only their mode (and cheque no./due date) above, and no row names another account.

  // LED-01: parsed once here (not left as a raw JSON string) so every caller of formatLedgerRow —
  // account-ledger, business-ledger, vendor-ledger, since all three go through accountLedger() —
  // gets the same shape for free. Undefined (not null/[]) when this isn't a purchase (or, per the
  // user 2026-09-17, a purchase return) row at all, so the frontend can tell "not applicable" apart
  // from "zero item lines". One shared field/shape for both source types — the frontend's own
  // per-item row expansion only needs `type` (already "Purchase" vs "Purchase Return") to label
  // each row correctly, not a second field name to check.
  const itemsJson = r.source_type === 'PURCHASE' ? r.pur_items_json
    : r.source_type === 'PURCHASE_RETURN' ? r.pur_return_items_json
      : undefined;
  const purchase_items = itemsJson !== undefined
    ? (itemsJson ? JSON.parse(itemsJson) : []).map((it) => ({
      material_name: it.material_name,
      unit: it.unit,
      quantity: Number(it.quantity),
      price_per_unit: Number(it.price_per_unit),
      total_price: Number(it.total_price),
    }))
    : undefined;

  return {
    entry_id: r.entry_id,
    date: r.entry_date,
    type,
    inv_no,
    bill_no,
    narration,
    cheque_no,
    cheque_date,
    cheque_received_date,
    pairs: r.pairs,
    debit: Number(r.debit),
    credit: Number(r.credit),
    purchase_items,
    user_narration: user_narration ? String(user_narration).trim() || null : null,
    is_payment_row: r.source_type === 'RECEIPT' || r.source_type === 'COMMISSION',
  };
}

// UC-35 Account Ledger (Khaata) — opening balance (before date_from, or 0 for an overall/no-filter
// view — nothing is excluded, so there is no "before" period to summarize), running balance per
// row, closing balance = last running total.
async function accountLedger({ ba_id, ac_id }, filters = {}, session) {
  if (!ba_id && !ac_id) throw ApiError.badRequest('ba_id or ac_id is required');
  await assertReadable({ ba_id, ac_id }, session);
  const range = resolveDateRange(filters);
  const opening = range.date_from
    ? await repository.netBalance({ ba_id, ac_id, up_to_date: range.date_from, exclusive: true })
    : 0;
  const rows = await repository.ledgerRows({ ba_id, ac_id, ...range });

  let running = opening;
  let totalDebit = 0;
  let totalCredit = 0;
  const mapped = rows.map((r) => {
    const row = formatLedgerRow(r, ba_id);
    running += row.debit - row.credit;
    totalDebit += row.debit;
    totalCredit += row.credit;
    return { ...row, balance: running };
  });

  return {
    opening_balance: opening,
    rows: mapped,
    total_debit: totalDebit,
    total_credit: totalCredit,
    closing_balance: running,
  };
}

// UC-33's "standard ledger view ... per vendor" — resolves the vendor's own ba_id and reuses
// accountLedger() rather than duplicating it.
async function vendorLedger(vendorId, filters = {}) {
  const vendor = await vendorsService.getById(vendorId);
  if (!vendor.ba_id) throw ApiError.conflict('Vendor has no linked account yet', 'NO_VENDOR_ACCOUNT');
  return accountLedger({ ba_id: vendor.ba_id }, filters);
}

function groupByRegion(rows) {
  const byRegion = new Map();
  for (const row of rows) {
    if (!byRegion.has(row.region_id)) {
      byRegion.set(row.region_id, { region_id: row.region_id, region_name: row.region_name, customers: [] });
    }
    byRegion.get(row.region_id).customers.push(row);
  }
  return Array.from(byRegion.values());
}

// The party's real account balance on the report's To date (per the user, 2026-10-13): the same
// figure its own ledger closes on — opening balance, journal vouchers and everything before the
// period included, not just this period's sales minus payments. No To date = every posted entry.
// Debit-positive, same sign as the ledger: a customer who owes us is positive, a vendor we owe is
// negative.
async function partyBalances(range) {
  return repository.businessAccountBalancesAsOf(range.date_to || null);
}

// Sale Report / Sales Analysis rows: customers with activity in the period, PLUS customers with no
// activity who still carry a balance on the To date (per the user, 2026-10-14 — e.g. a customer
// whose only entry is an opening credit). Leaving those out made the Balance column's total short
// of what customers actually owe or are owed. Same 2-decimal zero tolerance as Skip Zero Balances.
async function saleCustomerRows(range) {
  const [rows, balances] = await Promise.all([repository.saleAggregateByCustomer(range), partyBalances(range)]);
  return rows
    .map((r) => ({ ...r, balance: balances.get(r.ba_id) ?? 0 }))
    .filter((r) => r.has_activity === 1 || Math.abs(r.balance) >= 0.005);
}

// UC-31 Sale Analysis — Total Sales / Sale Returns / Payment Received, Customer Wise (flat) or
// Region Wise (region -> its customers). `balance` is the customer's account balance (above).
async function saleAnalysis(filters = {}) {
  const range = resolveDateRange(filters);
  const rows = await saleCustomerRows(range);
  const mapped = rows.map((r) => ({
    customer_id: r.customer_id,
    customer_name: r.customer_name,
    region_id: r.region_id,
    region_name: r.region_name,
    city_id: r.city_id,
    city_name: r.city_name,
    total_sales: Number(r.total_sales),
    total_returns: Number(r.total_returns),
    total_payment: Number(r.total_payment),
    total_commission: Number(r.total_commission),
    // Reported as its own ROW under the party in the UI, not as another column — a JV reduces what
    // is owed but is not money collected, so it must never be folded into total_payment.
    total_jv: Number(r.total_jv),
    balance: r.balance,
  }));
  return filters.group_by === 'region' ? groupByRegion(mapped) : mapped;
}

// UC-32 Sale Report — Total Sales / Cartons / Commission / Sale Return / Net Sales / Payment.
// Net Sales = Total Sales - Commission - Sale Return. Commission = receipts.commission + JV
// commission (the customer's net credit on JVs against DISCOUNTS, CLAIMS & COMMISSIONS 400008 —
// per the user, 2026-11-23, Net Sales goes down with it). Sale-time D% and invoice discounts are
// already inside net_value and are NOT subtracted again, per UC-32's own warning.
// `balance`: the customer's account balance on the To date (partyBalances above).
async function saleReport(filters = {}) {
  const range = resolveDateRange(filters);
  const rows = await saleCustomerRows(range);
  const mapped = rows.map((r) => {
    const totalSales = Number(r.total_sales);
    const commission = Number(r.total_commission) + Number(r.jv_commission);
    const saleReturn = Number(r.total_returns);
    return {
      customer_id: r.customer_id,
      customer_name: r.customer_name,
      region_id: r.region_id,
      region_name: r.region_name,
      city_id: r.city_id,
      city_name: r.city_name,
      total_sales: totalSales,
      total_cartons: Number(r.total_cartons),
      commission,
      sale_return: saleReturn,
      net_sales: totalSales - commission - saleReturn,
      payment: Number(r.total_payment),
      // Own row in the UI, deliberately not a column and deliberately NOT inside net_sales:
      // net_sales is what the sale was worth, a JV is goodwill given afterwards.
      total_jv: Number(r.total_jv),
      balance: r.balance,
    };
  });
  return filters.group_by === 'region' ? groupByRegion(mapped) : mapped;
}

// UC-33 Vendor Report — Total Purchase / Purchase Return / Net Purchase / Payment Paid, and
// `balance`: the vendor's account balance on the To date (partyBalances above) — the same figure the
// vendor's own ledger closes on.
async function vendorReport(filters = {}) {
  const range = resolveDateRange(filters);
  const [rows, balances] = await Promise.all([
    repository.vendorReportRows({ vendor_id: filters.vendor_id, ...range }, await paymentLineAccounts()),
    partyBalances(range),
  ]);
  return rows.map((r) => {
    const totalPurchase = Number(r.total_purchase);
    const totalReturn = Number(r.total_return);
    return {
      vendor_id: r.vendor_id,
      vendor_name: r.vendor_name,
      total_purchase: totalPurchase,
      total_return: totalReturn,
      net_purchase: totalPurchase - totalReturn,
      payment_paid: Number(r.total_payment),
      total_jv: Number(r.total_jv),
      balance: r.ba_id != null ? (balances.get(r.ba_id) ?? 0) : 0,
    };
  });
}

// UC-34 Payment Trail — 5 fixed buckets. Each bucket is defined by the chart account(s) real
// money for that category actually posts through (see reports.repository.js#paymentTrailRows'
// own comment on why "Vendors - Suppliers"/"Employees" don't match their most literally-named
// reserved codes). The two restricted buckets (Cash at Banks, Directors Drawings — is_restricted
// in chart_of_accounts, TASK-14/§8) are hidden entirely for non-ADMIN sessions, and the grand
// total for a non-ADMIN session excludes them too.
// What reports.repository.js#paymentLinesSql needs: CHEQUES IN HAND (where a cheque leaves FROM,
// never a payee) and the BANK ACCOUNTS chart code (to tell a bank-to-bank receipt from a collection).
async function paymentLineAccounts() {
  const chequesInHand = await businessAccountsService.getChequesInHandAccount();
  return { chequesInHandBaId: chequesInHand ? chequesInHand.ba_id : null, bankChartCode: CODES.BANK_ACCOUNTS };
}

const PAYMENT_TRAIL_BUCKETS = [
  { key: 'business_running_expenses', label: 'Business Running Expenses', codes: [CODES.BUSINESS_RUNNING_EXPENSES], restricted: false },
  { key: 'cash_at_banks', label: 'Cash at Banks', codes: [CODES.BANK_ACCOUNTS], restricted: true },
  { key: 'directors_drawings', label: 'Directors Expenses - Drawings', codes: [CODES.DIRECTORS_DRAWINGS], restricted: true },
  { key: 'employees', label: 'Employees', codes: [CODES.WORKER_WAGES, CODES.SALARIES_PAYABLE], restricted: false },
  { key: 'vendors_suppliers', label: 'Vendors - Suppliers', codes: [CODES.VENDORS_ACCOUNTS], restricted: false },
];

async function paymentTrail(filters = {}, session) {
  const rows = await repository.paymentTrailRows(resolveDateRange(filters), await paymentLineAccounts());
  const byCode = new Map(rows.map((r) => [r.code, Number(r.total)]));
  const isAdmin = session?.role === 'ADMIN';

  const buckets = PAYMENT_TRAIL_BUCKETS
    .filter((b) => isAdmin || !b.restricted)
    .map((b) => ({
      key: b.key,
      label: b.label,
      total: b.codes.reduce((sum, code) => sum + (byCode.get(code) || 0), 0),
    }));

  return { buckets, grand_total: buckets.reduce((sum, b) => sum + b.total, 0) };
}

// ---- Trail details (per the user, 2026-12-29: the old software's account-wise trail) ----------
// "Detailed account payments grouped by account between two given dates": every line the summary
// adds up, one group per account (Group Total), Grand Total at the foot. Direct settlements and
// endorsed cheques show as lines with the cheque number in Remarks, as on the receipt entry; a
// bounced/returned cheque is a minus line on its bounce date. Remarks are the ledgers' own
// narration (formatLedgerRow, viewed from the line's account), so a trail never reads differently
// from the account's ledger.

// TYPE column: how the money moved — CASH / ONLINE / CHEQUE, ENDORSED for a customer's cheque
// passed on (Cheque screen, or a settlement line on a receipt voucher), DIRECT for a direct
// settlement, BOUNCED / RETURNED for the minus lines.
function trailType(r) {
  const n = r.narration || '';
  if (/^BOUNCED reversal/i.test(n)) return 'BOUNCED';
  if (/^RETURNED reversal/i.test(n)) return 'RETURNED';
  if (/^Bounce reversal undone/i.test(n)) return 'RE-CREDIT';
  switch (r.source_type) {
    case 'RECEIPT': return r.rc_payment_mode || 'RECEIPT';
    case 'EXPENSE':
      if (r.ex_payment_mode === 'CHEQUE_ENDORSED') return 'ENDORSED';
      if (r.ex_payment_mode === 'CHEQUE_ISSUED') return 'CHEQUE';
      return r.ex_payment_mode || 'PAYMENT';
    // Bounce/return reversals are caught above; what is left is an undone endorsement ("Endorsement
    // reversal — …", cheques.service.js#reverseAllocation), not a returned cheque.
    case 'CHEQUE_ALLOCATION': return /reversal/i.test(n) ? 'REVERSED' : 'ENDORSED';
    case 'SETTLEMENT': return r.st_voucher_id != null ? 'ENDORSED' : 'DIRECT';
    case 'SETTLEMENT_BOUNCE': return r.st_bounce_type === 'RETURNED' ? 'RETURNED' : 'BOUNCED';
    case 'TRANSFER': return 'TRANSFER';
    default: return r.source_type;
  }
}

// DOC NO column: the voucher number the user knows the line by (C.Book No in the old software);
// a document with no voucher shows its own number with a prefix saying what it is.
function trailDocNo(r) {
  switch (r.source_type) {
    case 'RECEIPT': return r.rc_voucher_no != null ? String(r.rc_voucher_no) : `R-${r.source_id}`;
    case 'EXPENSE': return r.ex_voucher_no != null ? String(r.ex_voucher_no) : `P-${r.source_id}`;
    case 'SETTLEMENT':
    case 'SETTLEMENT_BOUNCE': return r.st_voucher_no != null ? String(r.st_voucher_no) : `DS-${r.source_id}`;
    case 'CHEQUE_ALLOCATION': return `CQ-${r.source_id}`;
    case 'TRANSFER': return `TR-${r.source_id}`;
    default: return String(r.source_id ?? '');
  }
}

// REMARKS column: the ledger narration; a bounce/return line whose stored text only names the
// receipt gets the cheque number and due date too, so it can be matched to the line it cancels.
function trailRemarks(r) {
  const f = formatLedgerRow(r, r.ba_id);
  let text = f.narration || '';
  const chequeNo = f.cheque_no || (r.source_type === 'CHEQUE_ALLOCATION' ? r.cal_cheque_no : null);
  if (chequeNo && !text.includes(String(chequeNo))) {
    const cheque = paymentNarration('Cheque', chequeNo, f.cheque_date || r.cal_cheque_date);
    text = text ? `${text} — ${cheque}` : cheque;
  }
  return text;
}

// lines: [{ entry_id, amount, ba_id, code, name, chart_code, chart_name }] from the repository →
// { groups: [{ ba_id, code, name, chart_code, chart_name, lines, total }], grand_total }.
async function buildTrailDetail(lines) {
  const full = lines.length ? await repository.ledgerRows({ entry_ids: lines.map((l) => Number(l.entry_id)) }) : [];
  const byEntry = new Map(full.map((r) => [Number(r.entry_id), r]));
  const groups = new Map();
  for (const l of lines) {
    const r = byEntry.get(Number(l.entry_id));
    if (!r) continue;
    let g = groups.get(l.ba_id);
    if (!g) {
      g = { ba_id: l.ba_id, code: l.code, name: l.name, chart_code: l.chart_code, chart_name: l.chart_name, lines: [], total: 0 };
      groups.set(l.ba_id, g);
    }
    const amount = Number(l.amount);
    g.lines.push({
      entry_id: Number(l.entry_id),
      date: r.entry_date,
      doc_no: trailDocNo(r),
      type: trailType(r),
      remarks: trailRemarks(r),
      amount,
    });
    g.total += amount;
  }
  const dateKey = (d) => (d instanceof Date ? d.toISOString() : String(d ?? ''));
  const docKey = (v) => String(v).padStart(12, '0');
  const sorted = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name) || String(a.code).localeCompare(String(b.code)));
  for (const g of sorted) {
    g.lines.sort((a, b) => dateKey(a.date).localeCompare(dateKey(b.date))
      || docKey(a.doc_no).localeCompare(docKey(b.doc_no)) || a.entry_id - b.entry_id);
  }
  return { groups: sorted, grand_total: sorted.reduce((sum, g) => sum + g.total, 0) };
}

// Payment Trail detail: the same lines the summary's buckets add up, so the two always agree.
// bucket (optional) = a summary bucket's key, for the summary's click-through.
async function paymentTrailDetail(filters = {}, session) {
  const isAdmin = session?.role === 'ADMIN';
  const visible = PAYMENT_TRAIL_BUCKETS.filter((b) => isAdmin || !b.restricted);
  const chosen = filters.bucket ? visible.filter((b) => b.key === filters.bucket) : visible;
  if (filters.bucket && !chosen.length) throw ApiError.badRequest('Unknown payment trail category');
  const codes = new Set(chosen.flatMap((b) => b.codes));
  const lines = (await repository.paymentTrailLines(resolveDateRange(filters), await paymentLineAccounts()))
    .filter((l) => codes.has(l.chart_code));
  const result = await buildTrailDetail(lines);
  return { ...result, categories: visible.map((b) => ({ key: b.key, label: b.label })) };
}

// Receipts Trail (per the user, 2026-12-29): money received, one total per chart head the paying
// account sits under ("By payer's chart head"). Restricted heads are hidden from a non-ADMIN, and
// so is their money in the grand total — same rule as Payment Trail.
async function receiptsTrailLines(filters, session) {
  const lines = await repository.receiptTrailLines(resolveDateRange(filters));
  return session?.role === 'ADMIN' ? lines : lines.filter((l) => !l.is_restricted);
}

async function receiptsTrail(filters = {}, session) {
  const lines = await receiptsTrailLines(filters, session);
  const byCode = new Map();
  for (const l of lines) {
    const b = byCode.get(l.chart_code) || { key: String(l.chart_code), label: l.chart_name, total: 0 };
    b.total += Number(l.amount);
    byCode.set(l.chart_code, b);
  }
  const buckets = [...byCode.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { buckets, grand_total: buckets.reduce((sum, b) => sum + b.total, 0) };
}

// bucket (optional) = a summary row's key (the chart head's code).
async function receiptsTrailDetail(filters = {}, session) {
  const all = await receiptsTrailLines(filters, session);
  const categories = [...new Map(all.map((l) => [String(l.chart_code), { key: String(l.chart_code), label: l.chart_name }])).values()]
    .sort((a, b) => a.label.localeCompare(b.label));
  const lines = filters.bucket ? all.filter((l) => String(l.chart_code) === String(filters.bucket)) : all;
  return { ...(await buildTrailDetail(lines)), categories };
}

// UC-36 Business Accounts Ledger — Code/Description/Main Account/City, Summary (closing balance
// only, every account in one pass via businessAccountBalancesAsOf) or Detail (one account's full
// ledger, via accountLedger()).
async function businessLedger(filters = {}, session) {
  // Restricted accounts drop out of the directory itself, so a USER's list never names them — and
  // the detail view goes through accountLedger, which rejects one asked for by id regardless.
  const accounts = visibleTo(session, await repository.businessAccountsWithCategory(CODES.BANK_ACCOUNTS));
  const filtered = filters.ba_id ? accounts.filter((a) => a.ba_id === filters.ba_id) : accounts;

  if (filters.view === 'detail') {
    if (!filters.ba_id) throw ApiError.badRequest('ba_id is required for detail view');
    const ledger = await accountLedger({ ba_id: filters.ba_id }, filters, session);
    const account = filtered[0];
    if (!account) throw ApiError.notFound('Business account not found');
    return { account, ...ledger };
  }

  // Same reasoning as accountBalance: with no date filter this column is the account's whole book
  // balance, so the directory and the statement you open from it always agree.
  const range = resolveDateRange(filters);
  const balances = await repository.businessAccountBalancesAsOf(range.date_to || null);
  return filtered.map((a) => ({
    ba_id: a.ba_id,
    code: a.code,
    name: a.name,
    main_account: a.ac_name,
    city_name: a.city_name,
    category: a.category,
    closing_balance: balances.get(a.ba_id) || 0,
  }));
}

// One account's current balance, for the Receipts/Expenses screens' "balance before → after" panel
// (UC-25 step 4: "the screen shows BOTH figures explicitly — the original amount owed and the
// amount owed after commission"). Deliberately NOT accountLedger(): that fetches every ledger row
// to derive a closing balance, which is a lot of work to show one number next to a dropdown.
// netBalance() sums in SQL and includes business_accounts.opening_balance, which a pure
// ledger_entries sum would miss for an account whose history predates WentoX.
//
// Sign follows the ledger's own convention: positive = debit = the account owes us (receivable),
// negative = credit = we owe the account (payable).
// as_of is optional and NO LONGER defaults to today. It used to, while accountLedger applied no
// cutoff at all, so an entry dated ahead of today appeared on the ledger and not in the balance
// panel sitting next to it — two numbers for the same account, both labelled "balance". Omitting
// the cutoff makes this the account's actual book balance; callers that genuinely want a dated
// figure still pass as_of.
async function accountBalance({ ba_id, as_of }, session) {
  if (!ba_id) throw ApiError.badRequest('ba_id is required');
  await assertReadable({ ba_id }, session);
  const balance = await repository.netBalance({ ba_id, up_to_date: as_of || null });
  return { ba_id, as_of: as_of || null, balance };
}

// TYPE for a both-sides grid row: the document's OWN payment mode where one exists, so the column
// reads CASH / CHEQUE / ONLINE rather than the name of the column pair.
//
// Two reasons it is not just touches_cash. "CHEQ./ONLINE" describes which PAIR of columns the
// amount lands in, not how the money moved — printing it in a column headed "Type" said nothing a
// reader couldn't already see, and it could not distinguish a cheque from an online transfer. It
// was also long enough to overflow the Type column and run into Cheque No on the printed report
// (reported by the user, 2026-09-01).
//
// CHEQUE_ISSUED/CHEQUE_ENDORSED both print as CHEQUE: the distinction matters to the posting
// engine, not to someone reading a day book — the same rule the original report used. Anything
// with no document behind it (an opening entry, a journal voucher) falls back to the pair.
function cashBookSideMode(r) {
  const raw = r.doc_payment_mode;
  if (raw) return raw.startsWith('CHEQUE') ? 'CHEQUE' : raw;
  // No payment mode to show — a commission is a trade discount and a deposit is a manual
  // adjustment, neither of which travelled by cash, cheque or transfer. Naming the document kind
  // says more here than repeating the column pair, and is shorter.
  return String(r.source_type || '').replace(/_/g, ' ');
}

// UC-37 Cash Book of the Day — CASH IN HAND's own ledger for a date or month, plus the same
// period's cheque/online movements alongside it for VISIBILITY ONLY.
//
// The cash side reads BOTH dimensions cash posts across: the CASH_IN_HAND chart account's ac_id
// (every CASH receipt/expense, unchanged since day one) AND the Cash business account's ba_id (a
// cash<->bank Transfer, which — like every transfer — posts against its parties' ba_id, never a
// chart account directly). Without both, a transfer to/from cash would silently vanish from this
// report (cash_and_bank.md §10's own balance(cash) formula explicitly includes "+ Σ transfers TO
// cash − Σ transfers FROM cash"). cheque_allocations stay out: they post against CHEQUES IN HAND
// and already appear on that account's own ledger.
//
// The cheque/online side comes from repository.cashBookTransactionSides() — the ledger, not the
// ledger, since by definition they never post to cash. They fill their own two columns and the
// Totals strip, and are excluded from opening/received/paid/in-hand entirely: the summary box
// answers "what did the cash drawer do today", which a cheque cannot change.
async function cashBook(filters = {}) {
  const cash = await findByCode(CODES.CASH_IN_HAND);
  if (!cash) throw new Error(`Reserved chart account CASH IN HAND (code ${CODES.CASH_IN_HAND}) not found — run npm run seed`);
  const cashBa = await businessAccountsService.getCashAccount();

  let range;
  if (filters.month) {
    const [y, m] = filters.month.split('-').map(Number);
    const from = new Date(y, m - 1, 1);
    const to = new Date(y, m, 0);
    // toISODate, not toISOString: new Date(y, m-1, 1) is LOCAL midnight, so converting to UTC
    // shifted BOTH ends back a day in PKT — "August" was really 31-Jul to 30-Aug, silently
    // including the previous month's last day and dropping the selected month's.
    range = { date_from: toISODate(from), date_to: toISODate(to) };
  } else if (filters.date_from || filters.date_to) {
    // Between two dates (per the user, 2026-10-15). A missing end is the other end's day.
    const from = filters.date_from || filters.date_to;
    const to = filters.date_to || filters.date_from;
    if (from > to) throw ApiError.badRequest('From date is after To date');
    range = { date_from: from, date_to: to };
  } else if (filters.date) {
    range = { date_from: filters.date, date_to: filters.date };
  } else {
    range = { date_from: todayISO(), date_to: todayISO() };
  }

  // The other two money heads, needed to scope the both-sides query below to money movements.
  // CHEQUES IN HAND is a business account under BANK ACCOUNTS now (migration 038), so it is
  // resolved as a ba, not a chart head. In the POSTED both-sides query its movements are already
  // caught by bankAcId (its parent ac_id IS BANK ACCOUNTS), so passing its parent ac_id as
  // chequesAcId is redundant-but-correct; in the UNPOSTED query it names the destination of a
  // cheque draft, which is now that ba, so we pass chequesBaId there.
  const bankAc = await findByCode(CODES.BANK_ACCOUNTS);
  const chequesBa = await businessAccountsService.getChequesInHandAccount();

  const [opening, ledgerRaw, sidesRaw, unpostedRaw, bankTransfersRaw, chequeDepositsRaw] = await Promise.all([
    repository.netBalance({
      ba_id: cashBa.ba_id, ac_id: cash.ac_id, up_to_date: range.date_from, exclusive: true,
    }),
    repository.ledgerRows({ ba_id: cashBa.ba_id, ac_id: cash.ac_id, ...range }),
    repository.cashBookTransactionSides(range, {
      cashAcId: cash.ac_id,
      bankAcId: bankAc ? bankAc.ac_id : -1,
      chequesAcId: chequesBa.ac_id,
    }),
    repository.cashBookUnpostedSides(range, {
      cashAcId: cash.ac_id,
      chequesBaId: chequesBa.ba_id,
    }),
    repository.cashBookBankTransfers(cashBa.ba_id, range),
    repository.cashBookChequeDeposits(range),
  ]);

  // ── The grid: BOTH endpoints of every money transaction, as two adjacent rows ──────────────
  // Rebuilt 2026-08-31 on the user's description: "if I receive a payment from customer then first
  // row is shown from which the payment is received and then next row shows in which account the
  // payment is received into". Previously each transaction printed ONE row naming only the far
  // side, so a receipt never showed where the money landed and a payment never showed what it came
  // out of.
  //
  // FROM is the credit line (money leaving that account), TO is the debit (money arriving) — true
  // for both directions: a receipt is FROM customer TO cash; an expense is FROM cash TO vendor.
  // The repository already returns credit-before-debit within each transaction, so DOM order is
  // simply the order rows come back in.
  //
  // Because every transaction now contributes exactly its own debit AND its own credit, the two
  // Receipts/Payments totals within a column pair tie by construction — which is what the user
  // asked for. That only holds while BOTH lines of a transaction sit in the SAME pair, hence
  // touches_cash being decided per transaction (in SQL) rather than per row.
  // ── Split the raw lines into POSTING EVENTS, not documents ────────────────────────────────
  // source_id alone is the wrong grouping key: one document can hold several postings. A cheque
  // receipt that later BOUNCED writes its original Dr/Cr pair AND the reversal's pair under the
  // SAME source_id, so keying on it printed a single 4-row entry mixing a receipt with its own
  // undo (reported by the user, 2026-08-31: "why is entry 9 split into 4 rows").
  //
  // Every posting is balanced by construction, so walking the lines in entry_id order and closing
  // a batch the moment running debits equal running credits recovers the real events — here,
  // "Receipt #2" and "BOUNCED reversal of receipt #2" as two separate numbered entries. This needs
  // no narration parsing and holds for postings of any size (a receipt with commission is 3+
  // lines), which is why it is done by arithmetic rather than by matching text.
  const batches = [];
  let current = [];
  let runDr = 0;
  let runCr = 0;
  let lastDocKey = null;
  for (const r of sidesRaw) {
    const docKey = `${r.source_type}#${r.source_id}`;
    // A new document always starts a new batch, even if the previous one never balanced (it
    // cannot, but a half-posted document must not swallow the next one's lines).
    if (docKey !== lastDocKey && current.length) {
      batches.push(current); current = []; runDr = 0; runCr = 0;
    }
    lastDocKey = docKey;
    current.push(r);
    runDr += Number(r.debit);
    runCr += Number(r.credit);
    if (runDr === runCr && runDr > 0) {
      batches.push(current); current = []; runDr = 0; runCr = 0;
    }
  }
  if (current.length) batches.push(current);

  // Within a posting, FROM (the credits — money leaving) is listed before TO (the debits).
  //
  // Each posting also gets a DIRECTION and a single amount-carrying row. Both legs used to carry
  // the amount, which made the column totals exactly double the drawer (the user, 2026-08-31:
  // "receipt cash is 24000 and cash receive is 12000, numbers don't match") and — worse — printed
  // an expense's own cash leg under RECEIPTS, claiming cash had received money it actually paid
  // out. Direction is a property of the posting, not of a row, so it is decided once here:
  //
  //   RECEIPT / COMMISSION            money IN  -> the amount belongs in a Receipts column
  //   EXPENSE / CHEQUE_ALLOCATION     money OUT -> a Payments column
  //   TRANSFER / DEPOSIT / anything   read our own money leg: debited = IN, credited = OUT
  //
  // The amount then sits on the COUNTERPARTY row — who paid us, or who we paid — because that is
  // the line a reader scans for. Money IN puts it on FROM (the payer); money OUT puts it on TO
  // (the payee). Our own account's row still prints, naming where the money landed or came from,
  // just without repeating the figure. One amount per posting is what lets the column totals
  // reconcile against Cash Received / Cash Paid in the summary box.
  const IN_TYPES = new Set(['RECEIPT', 'COMMISSION']);
  const OUT_TYPES = new Set(['EXPENSE', 'CHEQUE_ALLOCATION']);
  let txnSeq = 0;
  const ordered = [];
  for (const batch of batches) {
    txnSeq += 1;
    const credits = batch.filter((r) => !(Number(r.debit) > 0));
    const debits = batch.filter((r) => Number(r.debit) > 0);

    const type = batch[0].source_type;
    const cashLegs = batch.filter((r) => r.is_cash_side === 1);
    const isCashBatch = cashLegs.length > 0;
    // Both legs on the cash account — a receipt whose PAYING account is Cash itself, for instance
    // (Receipt #1029 in this data). It nets to nothing, but the drawer counts it on both sides, so
    // the grid must too or the two disagree. Each leg then carries its own direction.
    const selfContained = isCashBatch && cashLegs.length === batch.length;

    let isIn;
    if (isCashBatch) {
      // Direction comes from what CASH itself did, never from the document type: Cash Received and
      // Cash Paid in the summary box are literally the debits and credits on this account, so
      // reading the same leg is what makes the column totals agree with them by construction.
      isIn = Number(cashLegs[0].debit) > 0;
    } else if (IN_TYPES.has(type)) isIn = true;
    else if (OUT_TYPES.has(type)) isIn = false;
    else {
      const ourLeg = batch.find((r) => r.is_money_side === 1);
      isIn = ourLeg ? Number(ourLeg.debit) > 0 : true;
    }
    // CASH prints ONE line, naming the counterparty; the cash leg itself is never shown. That is
    // the client's own format (photographed cash books, 31-Jul and 31-Aug 2026) and the reason
    // their two cash columns are allowed to differ: the difference IS the day's net drawer
    // movement, not an imbalance. In the user's words, "we make the cash adjacent payment
    // ourself, so there is no issue about cash credit/debit total".
    //
    // CHEQUE/ONLINE keeps both legs, because there the pair is the whole point — a cheque leaves
    // one account and lands in another, and those two columns always balance on the client's sheet.
    //
    // A self-contained cash posting (both legs on cash — a receipt whose paying account IS cash)
    // has no counterparty to name, so it keeps both legs; dropping one would lose the row entirely.
    const dropCashLeg = isCashBatch && !selfContained;
    const emit = dropCashLeg
      ? [...credits, ...debits].filter((r) => r.is_cash_side !== 1)
      : [...credits, ...debits];

    emit.forEach((r, i) => {
      const side = Number(r.debit) > 0 ? 'TO' : 'FROM';
      ordered.push({
        ...r,
        __txnSeq: txnSeq,
        __isFirst: i === 0,
        // With the cash leg gone, the surviving counterparty row carries the posting's own
        // direction — money in prints under Receipts Cash, money out under Payments Cash,
        // regardless of which side of the ledger that counterparty happens to sit on.
        __isIn: selfContained ? side === 'TO' : isIn,
        __forceSide: dropCashLeg ? (isIn ? 'FROM' : 'TO') : null,
      });
    });
  }

  // Remarks column = the ledgers' own narration (per the user, 2026-11-28: "make cashbook narration
  // like of ledgers") — rule text plus whatever the user typed, built by the same formatLedgerRow(),
  // viewed from that line's own account so an online payment reads to/from the right party.
  const narrationByEntry = new Map();
  const entryIds = ordered.map((r) => Number(r.entry_id));
  if (entryIds.length) {
    const full = await repository.ledgerRows({ entry_ids: entryIds });
    for (const fr of full) narrationByEntry.set(Number(fr.entry_id), formatLedgerRow(fr, fr.ba_id).narration);
  }

  let rows = ordered.map((r) => {
    const isFirstOfTxn = r.__isFirst;
    const debit = Number(r.debit);
    const credit = Number(r.credit);
    const isDebit = debit > 0;
    // FROM is the credit line — the account the money left. TO is the debit, where it arrived.
    const isFrom = !isDebit;
    const amount = isDebit ? debit : credit;
    const isCashPair = r.touches_cash === 1;
    return {
      date: toISODate(r.entry_date),
      // Kept as `account_name` so the existing column, search filter and Excel export keep working;
      // it now names THIS side of the entry rather than always the far one.
      account_name: r.side_name || '—',
      account_code: r.side_code || null,
      // FROM/TO is what makes a cheque/online pair readable at a glance. A lone cash line is
      // forced to the side matching its direction, so a cash payment reads TO (money out) even
      // though the payee sits on the debit side of the ledger.
      side: r.__forceSide || (isDebit ? 'TO' : 'FROM'),
      remarks: narrationByEntry.get(Number(r.entry_id)) ?? r.narration ?? '',
      mode: cashBookSideMode(r),
      // Was hardcoded null when this mapping was rewritten, which silently dropped every cheque
      // number from the report — the column was there and always empty (reported 2026-09-01).
      cheque_no: r.doc_cheque_no || null,
      // CHEQUE/ONLINE: FROM prints under Receipts (where it came from), TO under Payments (where
      // it went) — the balancing pair from the client's sheet, which always ties.
      // CASH: the single surviving line prints under Receipts if money came in, Payments if it
      // went out. No contra, so these two columns are not expected to be equal.
      receipt_bank: !isCashPair && isFrom ? amount : 0,
      payment_bank: !isCashPair && !isFrom ? amount : 0,
      receipt_cash: isCashPair && (r.__forceSide ? r.__isIn : isFrom) ? amount : 0,
      payment_cash: isCashPair && !(r.__forceSide ? r.__isIn : isFrom) ? amount : 0,
      // Our own money account vs the counterparty — drives the cash summary, never the columns.
      affects_cash: r.is_cash_side === 1,
      is_money_side: r.is_money_side === 1,
      source_type: r.source_type,
      source_id: r.source_id,
      txn_seq: r.__txnSeq,
      is_first_of_txn: isFirstOfTxn,
      is_posted: true,
      // Internal only — the keys the whole report is ordered by, see the sort below.
      __enteredAt: r.created_at ? new Date(r.created_at).getTime() : 0,
      __entryId: Number(r.entry_id),
    };
  });

  // ── Unposted documents, in the same two-row shape ──────────────────────────────────────────
  // Listed alongside the posted ones (per the user, 2026-08-31) and flagged is_posted: false. They
  // have no ledger entries, so both ends are derived from the document itself — see
  // repository.cashBookUnpostedSides for how the far side resolves.
  //
  // Direction comes from the document type rather than from a cash leg, because there is no ledger
  // to read: a receipt brings money in, an expense sends it out. FROM/TO then follow the same rule
  // as the posted rows — FROM is where the money leaves, TO where it lands.
  let unpostedSeq = txnSeq;
  for (const u of unpostedRaw) {
    unpostedSeq += 1;
    const amount = Number(u.amount);
    // A settlement's party_* is the debtor it credits, so it reads FROM party TO money like a receipt.
    const isIn = u.kind !== 'EXPENSE';
    const isCashPair = u.touches_cash === 1;
    // A draft table carries no CHECK constraints, so a malformed draft (ONLINE naming no account,
    // say) can reach here with no far side. It still prints, named as such — that is exactly the
    // row someone reading this report needs to notice.
    const money = { name: u.money_name || '(no account set)', code: u.money_code || null };
    const party = { name: u.party_name || '(no account set)', code: u.party_code || null };
    const from = isIn ? party : money;
    const to = isIn ? money : party;
    const base = {
      date: toISODate(u.entry_date),
      // Only what the user typed; an unposted voucher with no remarks stays blank (per the user,
      // 2026-11-28) — the (UNPOSTED) tag beside the name already says it is not posted.
      remarks: u.remarks || '',
      // The draft's own mode, same as the posted side — CHEQUE_ISSUED/CHEQUE_ENDORSED both read
      // CHEQUE, since that distinction matters to the posting engine and not to a day book.
      mode: u.payment_mode ? (u.payment_mode.startsWith('CHEQUE') ? 'CHEQUE' : u.payment_mode) : (isCashPair ? 'CASH' : 'CHEQ./ONLINE'),
      cheque_no: u.cheque_no || null,
      // Whether this posting touches the cash drawer. The client counts unposted cash in Cash
      // Received / Cash Paid ("in summary below unposted cash receipt/payments are also shown"),
      // so a draft is NOT excluded from those figures — only from `opening_cash`, which is a
      // posted-ledger balance from before the period.
      affects_cash: isCashPair,
      is_money_side: false,
      source_type: u.kind,
      source_id: u.source_id,
      txn_seq: unpostedSeq,
      is_posted: false,
      __enteredAt: u.created_at ? new Date(u.created_at).getTime() : 0,
    };
    if (isCashPair) {
      // ONE line for cash, naming the counterparty — the cash leg is never printed, matching the
      // client's own book. `party` is that counterparty whichever way the money went, so no leg
      // has to be identified after the fact (the posted path reads is_cash_side for this; on a
      // draft that flag would be useless, since both legs are synthesised here).
      rows.push({
        ...base,
        account_name: party.name,
        account_code: party.code,
        side: isIn ? 'FROM' : 'TO',
        is_first_of_txn: true,
        receipt_bank: 0,
        payment_bank: 0,
        receipt_cash: isIn ? amount : 0,
        payment_cash: isIn ? 0 : amount,
      });
    } else {
      // CHEQUE/ONLINE keeps the pair: out of one account, into another, and the two columns tie.
      rows.push({
        ...base,
        account_name: from.name,
        account_code: from.code,
        side: 'FROM',
        is_first_of_txn: true,
        receipt_bank: amount,
        payment_bank: 0,
        receipt_cash: 0,
        payment_cash: 0,
      });
      rows.push({
        ...base,
        account_name: to.name,
        account_code: to.code,
        side: 'TO',
        is_first_of_txn: false,
        receipt_bank: 0,
        payment_bank: amount,
        receipt_cash: 0,
        payment_cash: 0,
      });
    }
  }

  // OLDEST ENTERED FIRST (FIFO), on ONE timeline — posted and unposted ranked together, whichever
  // was recorded first sitting at the top. Was newest-first (per the user, 2026-09-01: "last in
  // first shown"); changed to first-in-first-shown per the user, 2026-10-24.
  //
  // Ordered by created_at — when the row was actually WRITTEN — not by the document's own date.
  // Those differ whenever anything is backdated, and it is the moment of entry the user is
  // tracking. Ordering by date instead ranked a receipt entered seconds ago below a week-old one
  // that happened to carry a later date; grouping posted before unposted (the previous shape) also
  // pushed a brand-new receipt down the page, which is what put one at S#9.
  //
  // Sorted by ENTRY, not by row: sorting the flat list would put every TO line above its own
  // FROM line and break the pair the layout is built around. Rows are gathered back into their
  // entries, the entries are ranked, and each pair is re-emitted FROM-then-TO.
  const byEntry = new Map();
  for (const r of rows) {
    if (!byEntry.has(r.txn_seq)) byEntry.set(r.txn_seq, []);
    byEntry.get(r.txn_seq).push(r);
  }
  // created_at is DATETIME2(0) — whole seconds — so a bulk post, or two quick entries, tie on it.
  // Two posted entries then go by ledger entry_id, which only ever increases and so IS the order
  // they were written in. Unposted drafts have no entry_id; they fall back to the document date,
  // then to the build order, so ties stay deterministic rather than shuffling between reloads.
  const firstEntryId = (entry) => Math.min(...entry.map((r) => r.__entryId ?? Infinity));
  const entries = [...byEntry.values()].sort((a, b) => {
    const diff = (a[0].__enteredAt || 0) - (b[0].__enteredAt || 0);
    if (diff !== 0) return diff;
    const idA = firstEntryId(a);
    const idB = firstEntryId(b);
    if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) return idA - idB;
    const byDate = new Date(a[0].date).getTime() - new Date(b[0].date).getTime();
    if (byDate !== 0) return byDate;
    return a[0].txn_seq - b[0].txn_seq;
  });

  // Renumbered 1..N down the page. S# is a reading position on this report, not an identity — it
  // would otherwise count down from N and look like the list had been truncated.
  rows = entries.flatMap((entry, i) => entry.map((r, j) => {
    const { __enteredAt, __entryId, ...rest } = r; // internal ordering keys, not part of the API shape
    void __enteredAt; void __entryId;
    return { ...rest, txn_seq: i + 1, is_first_of_txn: j === 0 };
  }));

  // Plain column sums. Nothing is a non-counting contra any more: cash prints one line per
  // posting, and a cheque/online pair is two REAL sides of one movement, both of which belong in
  // their column. The gating that used to live here existed only to compensate for a cash contra
  // row the client's own book never had.
  const sum = (key) => rows.reduce((acc, r) => acc + r[key], 0);

  // Cash Received / Cash Paid ARE the cash columns — the client's sheet has them equal to the
  // penny (136,039 and 142,835 on 31-Aug-2026), and that includes unposted entries, per the user:
  // "in summary below unposted cash receipt/payments are also shown". Reading the posted ledger
  // here instead is what made the summary disagree with the grid above it.
  //
  // The two are NOT expected to match each other — 136,039 in against 142,835 out on that sheet.
  // The difference is the day's net drawer movement, which is exactly what Cash In Hand reports.
  const cashReceived = sum('receipt_cash');
  const cashPaid = sum('payment_cash');

  // CB-01/CB-03: bank-to-bank transfers and cheque deposits, listed for visibility only — neither
  // is a cash movement, so neither feeds any total above (same "informational, not counted"
  // treatment the grid's own cheque/online rows already get).
  const bankTransfers = bankTransfersRaw.map((r) => ({
    date: toISODate(r.entry_date),
    from_name: r.from_name,
    to_name: r.to_name,
    amount: Number(r.amount),
    remarks: r.remarks || '',
  }));
  // Oldest first as the repository returns them (date, then id), to match the grid above — a report
  // that reads one way in its main table and the other way in the panels beneath it is confusing.
  const chequeDeposits = chequeDepositsRaw.map((r) => ({
    date: toISODate(r.entry_date),
    cheque_no: r.cheque_no || null,
    payer_name: r.payer_name,
    bank_name: r.bank_name || null,
    amount: Number(r.amount),
  }));

  return {
    opening_cash: opening,
    cash_received: cashReceived,
    total_cash: opening + cashReceived,
    cash_paid: cashPaid,
    cash_in_hand: opening + cashReceived - cashPaid,
    totals: {
      receipt_bank: sum('receipt_bank'),
      payment_bank: sum('payment_bank'),
      // The GRID's own column totals — both sides of every transaction, so each pair ties.
      // Deliberately not cashReceived/cashPaid: those describe the drawer and appear in the
      // summary box above, where they are meant to differ (the gap is the day's net movement).
      receipt_cash: sum('receipt_cash'),
      payment_cash: sum('payment_cash'),
    },
    rows,
    bank_transfers: bankTransfers,
    cheque_deposits: chequeDeposits,
  };
}

// ── New reports (user-requested, not in the original 9) ────────────────────────────────────

// "Overall Trail" — trial balance across every business account (resolved back to its owning
// party — Customer/Vendor/Employee/Bank/generic — via businessAccountsWithCategory()) plus every
// chart account posted to directly, as on a given date, grouped by category with subtotals.
// Sub-customers carry no ba_id (delivery-address-only, never financially responsible for a bill —
// see dbo.sub_customers' own schema.sql comment) so they never appear here; overall-search still
// finds them by name, just without a balance.
async function overallTrail(filters = {}, session) {
  const asOf = filters.as_of_date || todayISO();
  // A trial balance for a USER simply omits the restricted accounts. The totals it prints are then
  // the totals of what they can see — which is the point of the restriction, not a defect in it.
  const [accountsRaw, chartAccountsRaw, baBalances, acBalances] = await Promise.all([
    repository.businessAccountsWithCategory(CODES.BANK_ACCOUNTS),
    repository.chartAccountsWithActivity(),
    repository.businessAccountBalancesAsOf(asOf),
    repository.chartAccountBalancesAsOf(asOf),
  ]);
  const accounts = visibleTo(session, accountsRaw);
  const chartAccounts = visibleTo(session, chartAccountsRaw);

  const rows = [];
  for (const a of accounts) {
    // Zero-balance accounts are included; the screen's "Skip Zero Balances" option hides them.
    const net = baBalances.get(a.ba_id) || 0;
    rows.push({
      code: a.code,
      description: a.name,
      type: a.category.toLowerCase(),
      type_label: a.category === 'EMPLOYEE'
        ? (a.employee_type === 'WORKER' ? 'Worker' : 'Salaried Employee')
        : a.category.charAt(0) + a.category.slice(1).toLowerCase().replace('_', ' '),
      ba_id: a.ba_id,
      debit: net > 0 ? net : 0,
      credit: net < 0 ? -net : 0,
      net_balance: net,
    });
  }
  for (const ca of chartAccounts) {
    const net = acBalances.get(ca.ac_id) || 0;
    rows.push({
      code: ca.code,
      description: ca.name,
      type: 'chart_account',
      type_label: 'Chart of Account',
      ac_id: ca.ac_id,
      debit: net > 0 ? net : 0,
      credit: net < 0 ? -net : 0,
      net_balance: net,
    });
  }

  // A trial balance is a whole-books document: drop two accounts out of it and it stops balancing,
  // and the gap it leaves IS their combined total — so filtering alone would have hidden nothing
  // while breaking the report. Instead the restricted accounts collapse into ONE line for a USER.
  // Their names, codes and individual balances stay hidden, the report still proves the books
  // balance, and the line is honest about there being something it isn't showing.
  if (session && session.role !== 'ADMIN') {
    const hiddenNet = accountsRaw
      .filter((a) => a.is_restricted)
      .reduce((sum, a) => sum + (baBalances.get(a.ba_id) || 0), 0)
      + chartAccountsRaw
        .filter((ca) => ca.is_restricted)
        .reduce((sum, ca) => sum + (acBalances.get(ca.ac_id) || 0), 0);

    if (hiddenNet !== 0) {
      rows.push({
        code: '—',
        description: 'Restricted accounts (administrator only)',
        type: 'restricted',
        type_label: 'Restricted',
        // No ba_id/ac_id: there is no single account to drill into, and the frontend keys its
        // drill-down off this flag rather than off the absence of an id.
        is_aggregate: true,
        debit: hiddenNet > 0 ? hiddenNet : 0,
        credit: hiddenNet < 0 ? -hiddenNet : 0,
        net_balance: hiddenNet,
      });
    }
  }

  const totals = rows.reduce(
    (acc, r) => ({ total_debit: acc.total_debit + r.debit, total_credit: acc.total_credit + r.credit }),
    { total_debit: 0, total_credit: 0 },
  );
  return { as_of_date: asOf, rows, ...totals };
}

// "Overall Searching" — type a name, get back every matching customer/vendor/employee/
// sub-customer/business account, via the migration 008 view so it stays current automatically.
function overallSearch(searchQuery, entityType) {
  return repository.overallDirectory(searchQuery, entityType);
}

// Drill-down from an Overall Search / Overall Trail result into its ledger. Sub-customers have no
// ba_id, so they get an explicit "no financial account" result instead of a fabricated balance.
async function overallSearchLedger(entityType, baId, filters = {}, session) {
  if (entityType === 'SUB_CUSTOMER' || !baId) {
    return { has_account: false, message: 'This is a delivery-address-only party with no financial account.' };
  }
  const ledger = await accountLedger({ ba_id: baId }, filters, session);
  return { has_account: true, ...ledger };
}

// ── Sale detail reports ──────────────────────────────────────────────────────────────────────────
// Customer Sales: every posted sale line (and sale-return line, as negatives) of one customer in a
// date range, each with ITS OWN rate — the same article sold at different prices stays on separate
// rows. A bill's invoice (bill-level) discount follows its lines as a negative "BILL_DISCOUNT" row,
// so the total equals that customer's Total Sales less Sale Returns on the Sale Report.
// Article Sales: every posted sale/return line of one article, grouped by its rate (price). One
// group per distinct price (client choice, 2026-11-23): a price that comes back later stays in the
// same group, which shows the first and last date it was used. Bill-level discounts belong to the
// whole bill, not one article, so they are not in this report.
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function shapeSaleDetailRow(r) {
  const sign = r.kind === 'RETURN' ? -1 : 1;
  return {
    kind: r.kind,
    doc_id: r.doc_id,
    date: r.doc_date,
    bill_no: r.bill_no,
    customer_name: r.customer_name,
    article_code: r.article_code,
    article_name: r.article_name,
    color: r.color,
    cartons: round1(sign * Number(r.cartons)),
    pairs: sign * Number(r.pairs),
    rate: Number(r.rate),
    discount_percent: Number(r.discount_percent),
    value: round2(sign * Number(r.value)),
  };
}

function sumSaleDetail(rows) {
  return {
    cartons: round1(rows.reduce((s, r) => s + r.cartons, 0)),
    pairs: rows.reduce((s, r) => s + r.pairs, 0),
    value: round2(rows.reduce((s, r) => s + r.value, 0)),
  };
}

function saleDetailFilters(filters) {
  const range = resolveDateRange(filters);
  if (range.date_from && range.date_to && range.date_from > range.date_to) {
    throw ApiError.badRequest('From date is after To date');
  }
  return { dateFrom: range.date_from, dateTo: range.date_to };
}

async function customerSales(filters = {}) {
  const customerId = Number(filters.customer_id);
  if (!customerId) throw ApiError.badRequest('customer_id is required');
  const query = { customerId, ...saleDetailFilters(filters) };
  const [lines, discounts] = await Promise.all([
    repository.saleDetailLines(query),
    repository.saleDetailInvoiceDiscounts(query),
  ]);

  // Lines come back ordered by date / sale-before-return / document / line; a document's invoice
  // discount goes right after its last line.
  const discountByDoc = new Map(discounts.map((d) => [`${d.kind}:${d.doc_id}`, d]));
  const rows = [];
  lines.forEach((line, idx) => {
    rows.push(shapeSaleDetailRow(line));
    const next = lines[idx + 1];
    const isLastOfDoc = !next || next.kind !== line.kind || next.doc_id !== line.doc_id;
    const discount = isLastOfDoc ? discountByDoc.get(`${line.kind}:${line.doc_id}`) : null;
    if (discount) {
      const amount = Number(discount.invoice_discount);
      rows.push({
        kind: 'BILL_DISCOUNT',
        source: line.kind,
        doc_id: line.doc_id,
        date: line.doc_date,
        bill_no: line.bill_no,
        customer_name: line.customer_name,
        article_code: '',
        article_name: '',
        color: '',
        cartons: 0,
        pairs: 0,
        rate: 0,
        discount_percent: 0,
        // A sale's invoice discount lowers what the customer owes; a return's lowers what comes back.
        value: round2(line.kind === 'RETURN' ? amount : -amount),
      });
    }
  });
  return { rows, totals: sumSaleDetail(rows) };
}

async function articleSales(filters = {}) {
  const articleId = Number(filters.article_id);
  if (!articleId) throw ApiError.badRequest('article_id is required');
  const lines = await repository.saleDetailLines({ articleId, ...saleDetailFilters(filters) });
  const rows = lines.map(shapeSaleDetailRow);

  const byPrice = new Map();
  for (const row of rows) {
    const key = row.rate.toFixed(2);
    if (!byPrice.has(key)) byPrice.set(key, { rate: row.rate, from_date: row.date, to_date: row.date, rows: [] });
    const group = byPrice.get(key);
    group.rows.push(row);
    if (row.date < group.from_date) group.from_date = row.date;
    if (row.date > group.to_date) group.to_date = row.date;
  }
  // Oldest price first (when it first appeared), ties by price — so the list reads as the price history.
  const groups = [...byPrice.values()]
    .sort((a, b) => a.from_date.localeCompare(b.from_date) || a.rate - b.rate)
    .map((g) => ({ ...g, ...sumSaleDetail(g.rows) }));
  return { groups, totals: sumSaleDetail(rows) };
}

module.exports = {
  paymentTrailDetail,
  receiptsTrail,
  receiptsTrailDetail,
  stock,
  production,
  productLedger,
  vendorStock,
  accountLedger,
  vendorLedger,
  saleAnalysis,
  saleReport,
  customerSales,
  articleSales,
  vendorReport,
  paymentTrail,
  businessLedger,
  accountBalance,
  cashBook,
  overallTrail,
  overallSearch,
  overallSearchLedger,
};
