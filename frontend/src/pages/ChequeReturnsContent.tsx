import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { formatCurrency } from '@/context/AppContext';
import { todayISO } from '@/lib/cheques';
import { formatDate } from '@/lib/utils';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { useEscapeToClose } from '@/hooks/useEscapeToClose';
import * as api from '@/lib/api';
import { useInFlight } from '@/hooks/useInFlight';
import type { ChequeAllocationRow, ChequeDispositionType, IssuedChequeRow, SettlementRow } from '@/lib/api';
import PasswordPromptModal from '@/components/PasswordPromptModal';
import { useDataVersion } from '@/hooks/useDataVersion';
import StickyFilter from '@/components/StickyFilter';
import ReportSearchBar from '@/components/reports/ReportSearchBar';

const DISPOSITION_LABELS: Record<Exclude<ChequeDispositionType, 'DEPOSIT'>, string> = {
  VENDOR_PAYMENT: 'Paid to Vendor',
  EXPENSE_PAYMENT: 'Paid to Expense Account',
};

// Unifies the two structurally separate cheque-payment sources this tab covers: a cheque we
// RECEIVED from a customer and endorsed onward (dbo.cheque_allocations), and a cheque WE WROTE
// directly from our own bank account (dbo.expenses, payment_mode = CHEQUE_ISSUED) — the latter
// never creates a cheques/cheque_allocations row at all, so it can't be represented as one of
// those. Both render as one row in the same table; only the action differs.
//
// A third source (migration 051): a direct settlement paid by cheque — our debtor's cheque handed
// straight to our creditor, never in our hands. Bouncing it restores both parties' balances.
// Bounced ones stay listed (marked) so the bounce can be undone here if it was a mistake.
interface UnifiedRow {
  key: string;
  source: 'endorsed' | 'issued' | 'settlement';
  chequeNo: string;
  paidTo: string;
  dispositionLabel: string;
  amount: number;
  /** When it left our hands: the allocation date for an endorsed cheque, the issue date for one we
   *  wrote. Both sources' equivalent of the standard's leading date column. */
  date: string;
  /** The date written on the cheque — its due date. */
  dueDate: string | null;
  endorsed?: ChequeAllocationRow;
  issued?: IssuedChequeRow;
  settlement?: SettlementRow;
}

// Same paper cheque = same debtor and same cheque number (trimmed), as the backend matches it.
function sameCheque(a: SettlementRow, b: SettlementRow): boolean {
  const an = (a.cheque_no || '').trim();
  return an !== '' && a.from_ba_id === b.from_ba_id && an === (b.cheque_no || '').trim();
}

export function ChequeReturnsContent() {
  // Confirm buttons ignore a second click while the first is still saving.
  const [saving, runOnce] = useInFlight();
  // Re-runs the loads below when another window saves something (live update, 2026-10-15).
  const dataVersion = useDataVersion();
  const [allocations, setAllocations] = useState<ChequeAllocationRow[]>([]);
  const [issuedCheques, setIssuedCheques] = useState<IssuedChequeRow[]>([]);
  const [chequeSettlements, setChequeSettlements] = useState<SettlementRow[]>([]);
  const [loading, setLoading] = useState(false);

  const [search, setSearch] = useState('');
  // Which cheques the list shows (per the user, 2026-12-12): all of them, the ones paid onward to a
  // vendor/payee (endorsed from a customer receipt, or issued from our bank), or direct settlements.
  const [sourceFilter, setSourceFilter] = useState<'ALL' | 'VENDOR' | 'SETTLEMENT'>('ALL');

  // G-03 (changes-14-09-26.md): mounts fresh on every ChequePage tab switch, so a mount-only
  // effect covers both "page opens on this tab" and "user switches to this tab".
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { requestAnimationFrame(() => searchRef.current?.focus()); }, []);

  const [returningAlloc, setReturningAlloc] = useState<ChequeAllocationRow | null>(null);
  const [returnDate, setReturnDate] = useState(todayISO());
  const [returnRemarks, setReturnRemarks] = useState('');
  // Same dialog serves Return and Mark Bounced on an endorsed row — both undo this one allocation.
  const [allocMode, setAllocMode] = useState<'RETURN' | 'BOUNCE'>('RETURN');

  // Issued-cheque action modal — covers both Mark Bounced and Mark Returned, same shape as
  // ChequesTab.tsx's own bounce/return distinction for a RECEIVED cheque.
  const [issuedAction, setIssuedAction] = useState<{ row: IssuedChequeRow; mode: 'BOUNCED' | 'RETURNED' } | null>(null);
  const [issuedActionDate, setIssuedActionDate] = useState(todayISO());
  const [issuedActionReason, setIssuedActionReason] = useState('');

  // G-07 (changes-14-09-26.md): Escape closes the topmost dialog — these build their own inline
  // modals rather than going through a shared component, so each needs its own hook call.
  // Direct settlement bounce dialog, and the password-guarded Undo Bounce.
  const [bouncingSettlement, setBouncingSettlement] = useState<SettlementRow | null>(null);
  const [settlementBounceDate, setSettlementBounceDate] = useState(todayISO());
  const [settlementBounceReason, setSettlementBounceReason] = useState('');
  const [bounceAllLines, setBounceAllLines] = useState(true);
  // Same dialog for both: a return posts what a bounce does, labelled returned, reason required.
  const [settlementMode, setSettlementMode] = useState<'BOUNCED' | 'RETURNED'>('BOUNCED');
  const [undoingSettlement, setUndoingSettlement] = useState<SettlementRow | null>(null);

  useEscapeToClose(returningAlloc != null, () => setReturningAlloc(null));
  useEscapeToClose(issuedAction != null, () => setIssuedAction(null));
  useEscapeToClose(bouncingSettlement != null, () => setBouncingSettlement(null));

  const [successMsg, setSuccessMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const flash = (m: string) => { setSuccessMsg(m); setTimeout(() => setSuccessMsg(''), 5000); };
  const fail = (m: string) => { setErrorMsg(m); setTimeout(() => setErrorMsg(''), 5000); };

  const loadAll = useCallback(async () => {
    setLoading(true);
    const [allocRes, issuedRes, settlementRes] = await Promise.all([
      api.cheques.endorsedAllocations(),
      api.expenses.returnableIssuedCheques(),
      api.settlements.chequeList(),
    ]);
    if (settlementRes.ok) setChequeSettlements(settlementRes.data);
    else fail('Failed to load direct settlement cheques: ' + settlementRes.error.message);
    if (allocRes.ok) setAllocations(allocRes.data);
    else fail('Failed to load endorsed cheques: ' + allocRes.error.message);
    if (issuedRes.ok) setIssuedCheques(issuedRes.data);
    else fail('Failed to load issued cheques: ' + issuedRes.error.message);
    setLoading(false);
  }, []);

  useEffect(() => { loadAll(); }, [loadAll, dataVersion]);

  // api.cheques.endorsedAllocations() already returns exactly ACTIVE VENDOR_PAYMENT/EXPENSE_PAYMENT
  // allocations (DEPOSIT excluded server-side), and api.expenses.returnableIssuedCheques() already
  // returns exactly PENDING CHEQUE_ISSUED expenses — only search filtering happens here.
  const unifiedRows = useMemo(() => {
    const fromEndorsed: UnifiedRow[] = allocations.map(a => ({
      key: `endorsed-${a.allocation_id}`,
      source: 'endorsed',
      chequeNo: a.cheque_no || '-',
      paidTo: a.vendor_name || a.target_name || 'Vendor',
      dispositionLabel: DISPOSITION_LABELS[a.disposition_type as Exclude<ChequeDispositionType, 'DEPOSIT'>],
      amount: a.amount,
      date: a.allocation_date,
      dueDate: a.cheque_date ?? null,
      endorsed: a,
    }));
    const fromIssued: UnifiedRow[] = issuedCheques.map(e => ({
      key: `issued-${e.expense_id}`,
      source: 'issued',
      chequeNo: e.issued_cheque_no || '-',
      paidTo: e.ba_name || 'Vendor / Account',
      dispositionLabel: `Issued from ${e.bank_name || 'Our Bank'}`,
      amount: e.amount,
      date: e.issued_cheque_date || e.expense_date,
      dueDate: e.issued_cheque_date,
      issued: e,
    }));

    const fromSettlements: UnifiedRow[] = chequeSettlements.map(st => ({
      key: `settlement-${st.settlement_id}`,
      source: 'settlement',
      chequeNo: st.cheque_no || '-',
      paidTo: `${st.to_name || 'Creditor'} (from ${st.from_name || 'debtor'})`,
      dispositionLabel: st.bounced_date
        ? `${st.bounce_type === 'RETURNED' ? 'Returned' : 'Bounced'} ${formatDate(st.bounced_date)}`
        : 'Direct Settlement',
      amount: st.amount,
      date: st.settlement_date,
      dueDate: st.cheque_date ?? null,
      settlement: st,
    }));

    const q = search.trim().toLowerCase();
    return [...fromEndorsed, ...fromIssued, ...fromSettlements]
      .filter(row => {
        if (sourceFilter === 'SETTLEMENT' && row.source !== 'settlement') return false;
        if (sourceFilter === 'VENDOR' && row.source === 'settlement') return false;
        if (!q) return true;
        return row.chequeNo.toLowerCase().includes(q) || row.paidTo.toLowerCase().includes(q);
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [allocations, issuedCheques, chequeSettlements, search, sourceFilter]);

  // Other still-standing lines of the cheque being bounced — what "bounce all lines" takes along.
  const bounceSiblings = useMemo(() => (
    bouncingSettlement
      ? chequeSettlements.filter(st => st.settlement_id !== bouncingSettlement.settlement_id
          && !st.bounced_date && sameCheque(st, bouncingSettlement))
      : []
  ), [bouncingSettlement, chequeSettlements]);

  const openSettlementBounce = (st: SettlementRow, mode: 'BOUNCED' | 'RETURNED' = 'BOUNCED') => {
    setSettlementMode(mode);
    setBouncingSettlement(st);
    setSettlementBounceDate(todayISO());
    setSettlementBounceReason('');
    setBounceAllLines(true);
  };

  const confirmSettlementBounce = async () => {
    if (!bouncingSettlement) return;
    const returning = settlementMode === 'RETURNED';
    if (returning && !settlementBounceReason.trim()) { fail('Enter why the cheque was returned.'); return; }
    const allLines = bounceSiblings.length > 0 && bounceAllLines;
    const res = await api.settlements.bounce(bouncingSettlement.settlement_id, {
      bounced_date: settlementBounceDate,
      reason: settlementBounceReason.trim() || undefined,
      all_lines: allLines,
      mode: settlementMode,
    });
    if (!res.ok) { fail(res.error.message); return; }
    const total = res.data.reduce((acc, st) => acc + Number(st.amount), 0);
    flash(
      `Cheque ${bouncingSettlement.cheque_no || ''} marked ${returning ? 'returned' : 'bounced'}${res.data.length > 1 ? ` on ${res.data.length} lines` : ''}. ` +
      `${formatCurrency(total)} is back on ${bouncingSettlement.from_name || 'the debtor'}'s account and owed again to ` +
      `${res.data.length > 1 ? 'each creditor' : (bouncingSettlement.to_name || 'the creditor')}, dated ${formatDate(settlementBounceDate)}.`
    );
    setBouncingSettlement(null);
    await loadAll();
  };

  const confirmUndoBounce = async (password: string) => {
    if (!undoingSettlement) return;
    const st = undoingSettlement;
    setUndoingSettlement(null);
    const res = await api.settlements.undoBounce(st.settlement_id, password);
    if (!res.ok) { fail(res.error.message); return; }
    flash(`${st.bounce_type === 'RETURNED' ? 'Return' : 'Bounce'} undone on cheque ${st.cheque_no || ''} — the settlement of ${formatCurrency(st.amount)} stands again.`);
    await loadAll();
  };

  const openReturn = (allocation: ChequeAllocationRow, mode: 'RETURN' | 'BOUNCE' = 'RETURN') => {
    setAllocMode(mode);
    setReturningAlloc(allocation);
    setReturnDate(todayISO());
    setReturnRemarks('');
  };

  const confirmReturn = async () => {
    if (!returningAlloc) return;
    const call = allocMode === 'BOUNCE' ? api.cheques.bounceAllocation : api.cheques.reverseAllocation;
    const res = await call(returningAlloc.allocation_id, {
      date: returnDate,
      remarks: returnRemarks || undefined,
    });
    if (!res.ok) { fail(res.error.message); return; }
    flash(
      `${allocMode === 'BOUNCE' ? 'Bounced: reversed' : 'Reversed'} ${formatCurrency(returningAlloc.amount)} back into Cheques in Hand, dated ${formatDate(returnDate)}, ` +
      `and freed up that much of the cheque's balance again.`
    );
    setReturningAlloc(null);
    await loadAll();
  };

  const openIssuedAction = (row: IssuedChequeRow, mode: 'BOUNCED' | 'RETURNED') => {
    setIssuedAction({ row, mode });
    setIssuedActionDate(todayISO());
    setIssuedActionReason('');
  };

  const confirmIssuedAction = async () => {
    if (!issuedAction) return;
    const { row, mode } = issuedAction;
    const res = mode === 'BOUNCED'
      ? await api.expenses.bounceIssuedCheque(row.expense_id, { bounced_date: issuedActionDate })
      : await api.expenses.returnIssuedCheque(row.expense_id, { returned_date: issuedActionDate, reason: issuedActionReason || undefined });
    if (!res.ok) { fail(res.error.message); return; }
    flash(
      `Cheque ${row.issued_cheque_no || ''} marked ${mode.toLowerCase()}. ${formatCurrency(row.amount)} moved back ` +
      `from ${row.ba_name || 'the payee'} onto ${row.bank_name || 'our bank'}, dated ${formatDate(issuedActionDate)}.`
    );
    setIssuedAction(null);
    await loadAll();
  };

  return (
    <div className="mx-auto" style={{ maxWidth: 1200 }}>
      {successMsg && (
        <div className="banner-success rounded-lg px-4 py-3 text-sm mb-4" data-no-print>{successMsg}</div>
      )}
      {errorMsg && (
        <div className="banner-error rounded-lg px-4 py-3 text-sm mb-4" data-no-print>{errorMsg}</div>
      )}

      <StickyFilter>
        <div
        className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl border mb-6 bg-white"
        style={{ borderColor: 'var(--border-color)' }}
        data-no-print
      >
        <ReportSearchBar ref={searchRef} value={search} onChange={setSearch} placeholder="Cheque no. or payee..." />
        <div>
          <h3 className="font-lora font-semibold text-lg text-slate-800">Endorsed, Issued & Settlement Cheques</h3>
          <p className="text-xs text-slate-500 font-medium">
            Every cheque payment still standing — endorsed onward from a customer receipt, issued
            from our own bank, or a debtor's cheque settled directly to our creditor — hand one
            back to reverse just that payment.
          </p>
          <div className="flex flex-wrap items-center gap-4 mt-2 text-xs font-semibold text-slate-700" role="radiogroup" aria-label="Show cheques">
            {([
              ['ALL', 'All Cheques'],
              ['VENDOR', 'Paid to Vendor'],
              ['SETTLEMENT', 'Direct Settlement'],
            ] as const).map(([value, label]) => (
              <label key={value} className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="radio"
                  name="cheque-returns-source"
                  value={value}
                  checked={sourceFilter === value}
                  onChange={() => setSourceFilter(value)}
                />
                {label}
              </label>
            ))}
          </div>
        </div>
      </div>
      </StickyFilter>

      <div className="card-white p-6 md:p-8 bg-white border">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr
                className="bg-slate-50 border-b text-xs font-semibold uppercase tracking-wider text-slate-500"
                style={{ borderColor: 'var(--border-color)' }}
              >
                <th className="p-3 pl-4 text-center">Issue Date</th>
                <th className="p-3">Paid To</th>
                <th className="p-3">Cheque No.</th>
                <th className="p-3 text-center">Due Date</th>
                <th className="p-3 text-right">Amount</th>
                <th className="p-3 text-center">Disposition</th>
                <th className="p-3 text-center" data-no-print>Action</th>
              </tr>
            </thead>
            <tbody>
              {unifiedRows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="text-center p-8 text-slate-400">
                    {loading ? 'Loading…' : 'No cheques match this filter.'}
                  </td>
                </tr>
              ) : (
                unifiedRows.map(row => (
                  <tr key={row.key} className="border-b hover:bg-slate-50/50" style={{ borderColor: 'var(--border-table)' }}>
                    <td className="p-3 pl-4 text-center text-xs text-slate-600">{formatDate(row.date)}</td>
                    <td className="p-3 font-semibold text-slate-700">{row.paidTo}</td>
                    <td className="p-3 font-mono font-semibold text-slate-800">{row.chequeNo}</td>
                    <td className="p-3 text-center text-xs text-slate-600">{row.dueDate ? formatDate(row.dueDate) : '-'}</td>
                    <td className="p-3 text-right font-bold text-slate-800">{formatCurrency(row.amount)}</td>
                    <td className="p-3 text-center">
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded border uppercase ${row.settlement?.bounced_date
                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                        : 'bg-violet-50 text-violet-800 border-violet-200'}`}>
                        {row.dispositionLabel}
                      </span>
                    </td>
                    <td className="p-3 text-center" data-no-print>
                      {row.source === 'settlement' ? (
                        <div className="flex items-center justify-center gap-1.5">
                          {row.settlement!.bounced_date ? (
                            <button
                              onClick={() => setUndoingSettlement(row.settlement!)}
                              className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200 transition-colors"
                            >
                              <RotateCcw size={11} /> Undo {row.settlement!.bounce_type === 'RETURNED' ? 'Return' : 'Bounce'}
                            </button>
                          ) : (
                            <>
                              <button
                                onClick={() => openSettlementBounce(row.settlement!, 'BOUNCED')}
                                className="text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100 transition-colors"
                              >
                                Mark Bounced
                              </button>
                              <button
                                onClick={() => openSettlementBounce(row.settlement!, 'RETURNED')}
                                className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200 transition-colors"
                              >
                                <RotateCcw size={11} /> Return
                              </button>
                            </>
                          )}
                        </div>
                      ) : row.source === 'endorsed' ? (
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            onClick={() => openReturn(row.endorsed!, 'BOUNCE')}
                            className="text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100 transition-colors"
                          >
                            Mark Bounced
                          </button>
                          <button
                            onClick={() => openReturn(row.endorsed!)}
                            className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200 transition-colors"
                          >
                            <RotateCcw size={11} /> Return
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            onClick={() => openIssuedAction(row.issued!, 'BOUNCED')}
                            className="text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100 transition-colors"
                          >
                            Mark Bounced
                          </button>
                          <button
                            onClick={() => openIssuedAction(row.issued!, 'RETURNED')}
                            className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border uppercase bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200 transition-colors"
                          >
                            <RotateCcw size={11} /> Return
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Return confirmation (endorsed) ── */}
      {returningAlloc && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center z-50 animate-fadeIn" data-no-print>
          <form onSubmit={e => e.preventDefault()} className="bg-white rounded-xl shadow-xl border p-6 w-full max-w-md mx-4 animate-scaleUp max-h-[90vh] overflow-y-auto">
            <h3 className="font-lora font-bold text-lg text-slate-800 mb-2 flex items-center gap-2">
              <AlertTriangle size={18} className={allocMode === 'BOUNCE' ? 'text-rose-600' : 'text-slate-600'} />
              {allocMode === 'BOUNCE' ? 'Mark This Endorsement Bounced' : 'Return This Endorsement'}
            </h3>
            <p className="text-xs text-slate-600 mb-4 leading-relaxed">
              Reverses <strong>only this payment</strong> ({formatCurrency(returningAlloc.amount)}) —
              the cheque's other allocations, the original receipt, and the cheque itself are
              untouched. The cheque's available balance goes back up by this amount, so it can be
              disposed of again another way. Nothing is deleted — the correction is posted on the
              date below, dated separately from the original entry.
            </p>

            <div className="mb-3">
              <label className="block text-xs font-semibold text-slate-600 mb-1">{allocMode === 'BOUNCE' ? 'Bounce date' : 'Return date'}</label>
              <input
                type="date"
                value={returnDate}
                onChange={e => setReturnDate(e.target.value)}
                className="soleria-input"
              />
            </div>
            <div className="mb-4">
              <label className="block text-xs font-semibold text-slate-600 mb-1">Remarks</label>
              <input
                type="text"
                value={returnRemarks}
                onChange={e => setReturnRemarks(e.target.value)}
                placeholder="Why is this cheque coming back?"
                className="soleria-input"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReturningAlloc(null)}
                className="px-4 py-2 text-sm rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                onClick={() => runOnce(confirmReturn)}
                disabled={saving}
                className={`disabled:opacity-50 px-4 py-2 text-sm rounded-lg text-white ${allocMode === 'BOUNCE' ? 'bg-rose-600 hover:bg-rose-700' : 'bg-slate-700 hover:bg-slate-800'}`}
              >
                {allocMode === 'BOUNCE' ? 'Confirm Bounce' : 'Confirm Return'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── Bounce confirmation (direct settlement) ── */}
      {bouncingSettlement && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center z-50 animate-fadeIn" data-no-print>
          <form onSubmit={e => e.preventDefault()} className="bg-white rounded-xl shadow-xl border p-6 w-full max-w-md mx-4 animate-scaleUp max-h-[90vh] overflow-y-auto">
            <h3 className="font-lora font-bold text-lg text-slate-800 mb-2 flex items-center gap-2">
              <AlertTriangle size={18} className={settlementMode === 'RETURNED' ? 'text-slate-600' : 'text-rose-600'} />
              {settlementMode === 'RETURNED' ? 'Mark Settlement Cheque Returned' : 'Mark Settlement Cheque Bounced'}
            </h3>
            <p className="text-xs text-slate-600 mb-3 leading-relaxed">
              Cheque <strong>{bouncingSettlement.cheque_no || '-'}</strong> from{' '}
              <strong>{bouncingSettlement.from_name}</strong> to <strong>{bouncingSettlement.to_name}</strong>{' '}
              ({formatCurrency(bouncingSettlement.amount)}). Both sides are restored:{' '}
              <strong>{bouncingSettlement.from_name}</strong> owes us again and we owe{' '}
              <strong>{bouncingSettlement.to_name}</strong> again. Nothing is deleted — the reversal is
              posted on the date below; the original settlement stays on both ledgers.
            </p>
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1.5 mb-4 leading-relaxed">
              If this was already corrected by hand (a Journal Voucher), do not mark it here too —
              that would reverse it twice.
            </p>

            {bounceSiblings.length > 0 && (
              <label className="flex items-start gap-2 mb-3 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={bounceAllLines}
                  onChange={e => setBounceAllLines(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  {settlementMode === 'RETURNED' ? 'Return' : 'Bounce'} all {bounceSiblings.length + 1} lines of this cheque (
                  {formatCurrency(bounceSiblings.reduce((acc, st) => acc + Number(st.amount), Number(bouncingSettlement.amount)))} in total,
                  also to {[...new Set(bounceSiblings.map(st => st.to_name))].join(', ')})
                </span>
              </label>
            )}

            <div className="mb-3">
              <label className="block text-xs font-semibold text-slate-600 mb-1">{settlementMode === 'RETURNED' ? 'Return date' : 'Bounce date'}</label>
              <input
                type="date"
                value={settlementBounceDate}
                min={bouncingSettlement.settlement_date}
                max={todayISO()}
                onChange={e => setSettlementBounceDate(e.target.value)}
                className="soleria-input"
              />
            </div>
            <div className="mb-4">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Reason{settlementMode === 'RETURNED' && <span className="text-rose-600"> *</span>}
              </label>
              <input
                type="text"
                value={settlementBounceReason}
                onChange={e => setSettlementBounceReason(e.target.value)}
                placeholder={settlementMode === 'RETURNED' ? 'Why was the cheque handed back? (required)' : 'e.g. Insufficient funds'}
                className="soleria-input"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBouncingSettlement(null)}
                className="px-4 py-2 text-sm rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                onClick={() => runOnce(confirmSettlementBounce)}
                disabled={saving || (settlementMode === 'RETURNED' && !settlementBounceReason.trim())}
                className={`disabled:opacity-50 px-4 py-2 text-sm rounded-lg text-white ${settlementMode === 'RETURNED' ? 'bg-slate-700 hover:bg-slate-800' : 'bg-rose-600 hover:bg-rose-700'}`}
              >
                {settlementMode === 'RETURNED' ? 'Confirm Return' : 'Confirm Bounce'}
              </button>
            </div>
          </form>
        </div>
      )}

      <PasswordPromptModal
        isOpen={undoingSettlement != null}
        onClose={() => setUndoingSettlement(null)}
        onSuccess={password => runOnce(() => confirmUndoBounce(password))}
        title={undoingSettlement?.bounce_type === 'RETURNED' ? 'Undo Return' : 'Undo Bounce'}
        subtitle={undoingSettlement
          ? `Removes the ${undoingSettlement.bounce_type === 'RETURNED' ? 'return' : 'bounce'} posting on cheque ${undoingSettlement.cheque_no || ''} (${formatCurrency(undoingSettlement.amount)}) — the settlement stands again.`
          : undefined}
      />

      {/* ── Bounce/Return confirmation (issued) ── */}
      {issuedAction && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center z-50 animate-fadeIn" data-no-print>
          <form onSubmit={e => e.preventDefault()} className="bg-white rounded-xl shadow-xl border p-6 w-full max-w-md mx-4 animate-scaleUp max-h-[90vh] overflow-y-auto">
            <h3 className="font-lora font-bold text-lg text-slate-800 mb-2 flex items-center gap-2">
              <AlertTriangle size={18} className={issuedAction.mode === 'BOUNCED' ? 'text-rose-600' : 'text-slate-600'} />
              {issuedAction.mode === 'BOUNCED' ? 'Mark This Issued Cheque Bounced' : 'Mark This Issued Cheque Returned'}
            </h3>
            <p className="text-xs text-slate-600 mb-4 leading-relaxed">
              Reverses the {formatCurrency(issuedAction.row.amount)} originally paid out of{' '}
              <strong>{issuedAction.row.bank_name || 'our bank'}</strong> to{' '}
              <strong>{issuedAction.row.ba_name || 'the payee'}</strong> — the money moves back onto
              our bank's balance. Nothing is deleted — the correction is posted on the date below,
              dated separately from the original payment.
            </p>

            <div className="mb-3">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                {issuedAction.mode === 'BOUNCED' ? 'Bounce date' : 'Return date'}
              </label>
              <input
                type="date"
                value={issuedActionDate}
                onChange={e => setIssuedActionDate(e.target.value)}
                className="soleria-input"
              />
            </div>
            {issuedAction.mode === 'RETURNED' && (
              <div className="mb-4">
                <label className="block text-xs font-semibold text-slate-600 mb-1">Reason</label>
                <input
                  type="text"
                  value={issuedActionReason}
                  onChange={e => setIssuedActionReason(e.target.value)}
                  placeholder="Why is this cheque coming back?"
                  className="soleria-input"
                />
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIssuedAction(null)}
                className="px-4 py-2 text-sm rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                onClick={() => runOnce(confirmIssuedAction)}
                disabled={saving}
                className={`disabled:opacity-50 px-4 py-2 text-sm rounded-lg text-white ${issuedAction.mode === 'BOUNCED' ? 'bg-rose-600 hover:bg-rose-700' : 'bg-slate-700 hover:bg-slate-800'}`}
              >
                {issuedAction.mode === 'BOUNCED' ? 'Confirm Bounce' : 'Confirm Return'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
