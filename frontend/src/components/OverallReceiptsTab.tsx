import { useState, useEffect, useMemo, useRef } from 'react';
import { formatCurrency } from '@/context/AppContext';
import * as api from '@/lib/api';
import type { ReceiptRow, BusinessAccountRow, ReceiptVoucherRow, SettlementRow } from '@/lib/api';
import { formatDate } from '@/lib/utils';
import { matchesRecordSearch, byDateThenNo } from '@/lib/recordSearch';
import { AccountTag, AccountList, NarrationList, lineNarration } from '@/components/AccountTag';
import { Calendar, Search, ArrowLeft, FileText, DollarSign, Landmark, CreditCard, ChevronDown, Check, Undo2, ArrowLeftRight } from 'lucide-react';
import { useDataVersion } from '@/hooks/useDataVersion';
import StickyFilter from '@/components/StickyFilter';

interface OverallReceiptsTabProps {
  /** Called after a successful Unpost here — the parent (ReceiptsPage) switches back to Receipt
   * Entry and loads that same voucher on screen, per the user (2026-08-26): pressing Unpost on a
   * records page should land you where you can actually act on it, not leave you on a list the
   * voucher no longer belongs to (unposted lines drop out of receipts.list(), the source of this
   * tab's own data). */
  onVoucherUnposted: (voucherId: number) => void | Promise<void>;
  /** RP-01 (changes-14-09-26.md, 2026-09-15): the equivalent callback for a direct settlement —
   * this tab's own posted-records list originally only ever knew about receipt vouchers, so a
   * settlement posted directly from the Receipts entry screen never showed up here at all. Mirrors
   * `onVoucherUnposted` exactly, just for the other document shape this tab now also lists. */
  onSettlementUnposted: (settlementId: number) => void | Promise<void>;
}

export default function OverallReceiptsTab({ onVoucherUnposted, onSettlementUnposted }: OverallReceiptsTabProps) {
  // Re-runs the loads below when another window saves something (live update, 2026-10-15).
  const dataVersion = useDataVersion();
  const [rows, setRows] = useState<ReceiptRow[]>([]);
  const [accounts, setAccounts] = useState<BusinessAccountRow[]>([]);
  // Voucher headers (voucher_no, remarks, status) — the outer table now groups by VOUCHER, not
  // account (corrected per the user, 2026-08-26: "select the voucher" — a voucher is the document
  // here, an account is just one field on each of its lines). `rows` (receipts.list()) only ever
  // carries posted lines, so this is a separate fetch purely for each group's own header info.
  const [vouchers, setVouchers] = useState<ReceiptVoucherRow[]>([]);
  // RP-01: a direct settlement has no voucher_id/lines of its own — it's a standalone
  // `dbo.settlements` row — so it can't join the grouping above. Fetched and merged into the same
  // records list as its own one-row "group" instead (see `recordGroups` below).
  const [settlements, setSettlements] = useState<SettlementRow[]>([]);
  const [errorMsg, setErrorMsg] = useState('');

  const refreshAll = async () => {
    const [r, c, v, s] = await Promise.all([
      api.receipts.list({ range: 'overall' }),
      api.listBusinessAccounts(),
      api.receiptVouchers.list({}),
      api.settlements.list({ status: 'CONFIRMED' })
    ]);
    if (r.ok) setRows(r.data);
    if (c.ok) setAccounts(c.data);
    if (v.ok) setVouchers(v.data);
    if (s.ok) setSettlements(s.data);
  };

  useEffect(() => { refreshAll(); }, [dataVersion]);

  const voucherLookup = useMemo(() => new Map(vouchers.map(v => [v.voucher_id, v])), [vouchers]);
  const accountLookup = useMemo(() => new Map(accounts.map(a => [a.ba_id, a])), [accounts]);

  // Filters
  const [nameQuery, setNameQuery] = useState('');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [isMonthDropdownOpen, setIsMonthDropdownOpen] = useState(false);
  const [isYearDropdownOpen, setIsYearDropdownOpen] = useState(false);
  const monthDropdownRef = useRef<HTMLDivElement>(null);
  const yearDropdownRef = useRef<HTMLDivElement>(null);

  // Selected record for viewing its details — a voucher (many receipt lines) or a settlement
  // (always exactly one "line", itself). Mutually exclusive; only one is ever non-null.
  const [selectedVoucherId, setSelectedVoucherId] = useState<number | null>(null);
  const [selectedSettlementId, setSelectedSettlementId] = useState<number | null>(null);

  const monthsList = [
    { value: '0', label: 'January' },
    { value: '1', label: 'February' },
    { value: '2', label: 'March' },
    { value: '3', label: 'April' },
    { value: '4', label: 'May' },
    { value: '5', label: 'June' },
    { value: '6', label: 'July' },
    { value: '7', label: 'August' },
    { value: '8', label: 'September' },
    { value: '9', label: 'October' },
    { value: '10', label: 'November' },
    { value: '11', label: 'December' },
  ];

  const selectedMonthLabel = useMemo(() => {
    if (selectedMonth === 'all') return 'All Months';
    return monthsList.find(m => m.value === selectedMonth)?.label || 'All Months';
  }, [selectedMonth]);

  const yearsList = useMemo(() => {
    const years = new Set<string>();
    rows.forEach(r => {
      if (r.receipt_date) {
        const parts = r.receipt_date.split('-');
        if (parts[0] && parts[0].length === 4) {
          years.add(parts[0]);
        }
      }
    });
    years.add(new Date().getFullYear().toString());
    return Array.from(years).sort((a, b) => b.localeCompare(a));
  }, [rows]);

  // Click outside listener for custom dropdowns
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (monthDropdownRef.current && !monthDropdownRef.current.contains(event.target as Node)) {
        setIsMonthDropdownOpen(false);
      }
      if (yearDropdownRef.current && !yearDropdownRef.current.contains(event.target as Node)) {
        setIsYearDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const overallReceipts = useMemo(() => {
    return rows.filter(r => {
      let rYear = '';
      let rMonth = '';

      if (r.receipt_date) {
        const parts = r.receipt_date.split('-');
        if (parts[0]) rYear = parts[0];
        if (parts[1]) {
          const mVal = parseInt(parts[1], 10) - 1;
          rMonth = mVal.toString();
        }
      }

      if (selectedYear !== 'all') {
        if (rYear !== selectedYear) return false;
      }

      if (selectedMonth !== 'all') {
        if (rMonth !== selectedMonth) return false;
      }

      if (nameQuery.trim()) {
        const account = accountLookup.get(r.ba_id);
        const voucher = r.voucher_id != null ? voucherLookup.get(r.voucher_id) : undefined;
        if (!matchesRecordSearch(nameQuery, [
          r.account_name || account?.name, account?.code, r.details, r.remarks, voucher?.remarks,
        ])) return false;
      }

      return true;
    });
  }, [rows, accountLookup, voucherLookup, selectedYear, selectedMonth, nameQuery]);

  // RP-01: same year/month/name filter as receipts above, applied to settlements — kept as a
  // separate memo rather than folded into `overallReceipts` since a settlement isn't a `ReceiptRow`
  // and has its own two-sided name (`from_name`/`to_name`) to search against.
  const overallSettlements = useMemo(() => {
    return settlements.filter(s => {
      let sYear = '';
      let sMonth = '';

      if (s.settlement_date) {
        const parts = s.settlement_date.split('-');
        if (parts[0]) sYear = parts[0];
        if (parts[1]) sMonth = (parseInt(parts[1], 10) - 1).toString();
      }

      if (selectedYear !== 'all' && sYear !== selectedYear) return false;
      if (selectedMonth !== 'all' && sMonth !== selectedMonth) return false;

      if (nameQuery.trim()) {
        const voucher = s.voucher_id != null ? voucherLookup.get(s.voucher_id) : undefined;
        if (!matchesRecordSearch(nameQuery, [
          s.from_name, accountLookup.get(s.from_ba_id)?.code,
          s.to_name, accountLookup.get(s.to_ba_id)?.code,
          s.cheque_no, s.remarks, voucher?.remarks,
        ])) return false;
      }

      return true;
    });
  }, [settlements, accountLookup, voucherLookup, selectedYear, selectedMonth, nameQuery]);

  const voucherCardsData = useMemo(() => {
    const groups: { [voucherId: number]: { voucherId: number; receipts: ReceiptRow[]; endorsements: SettlementRow[]; totalAmount: number } } = {};
    const groupFor = (vid: number) => (groups[vid] ??= { voucherId: vid, receipts: [], endorsements: [], totalAmount: 0 });

    overallReceipts.forEach(r => {
      const vid = r.voucher_id;
      if (vid == null) return; // every receipt has one per migration 022's backfill — guard anyway
      const grp = groupFor(vid);
      grp.receipts.push(r);
      grp.totalAmount += r.amount;
    });
    // An endorsed entry made on a voucher (migration 041) is one of its lines — it belongs on that
    // voucher's card and in its total, matching the entry screen. A voucher holding only endorsed
    // lines still gets a card, so it can be opened and unposted from here.
    overallSettlements.forEach(s => {
      if (s.voucher_id == null) return;
      const grp = groupFor(s.voucher_id);
      grp.endorsements.push(s);
      grp.totalAmount += Number(s.amount);
    });

    return Object.values(groups).sort((a, b) => b.totalAmount - a.totalAmount);
  }, [overallReceipts, overallSettlements]);

  // RP-01: the combined list the outer table actually renders — a voucher group and a settlement
  // are different shapes, so this is a thin discriminated wrapper around each rather than forcing
  // a settlement into the `{ voucherId, receipts, totalAmount }` shape it doesn't fit.
  type RecordGroup =
    | { kind: 'voucher'; voucherId: number; receipts: ReceiptRow[]; endorsements: SettlementRow[]; totalAmount: number }
    | { kind: 'settlement'; settlement: SettlementRow; totalAmount: number };
  const recordGroups = useMemo((): RecordGroup[] => {
    const combined: RecordGroup[] = [
      ...voucherCardsData.map((g): RecordGroup => ({ kind: 'voucher', ...g })),
      ...overallSettlements.filter(s => s.voucher_id == null)
        .map((s): RecordGroup => ({ kind: 'settlement', settlement: s, totalAmount: s.amount })),
    ];
    // Oldest first by date (voucher date, else its first line's), same day by C.Book No / settlement no.
    const key = (g: RecordGroup) => g.kind === 'settlement'
      ? { date: g.settlement.settlement_date, no: g.settlement.settlement_id }
      : { date: voucherLookup.get(g.voucherId)?.voucher_date ?? g.receipts[0]?.receipt_date ?? g.endorsements[0]?.settlement_date,
          no: voucherLookup.get(g.voucherId)?.voucher_no ?? g.voucherId };
    return combined.sort((a, b) => byDateThenNo(key(a), key(b)));
  }, [voucherCardsData, overallSettlements, voucherLookup]);

  // Endorsements made on a voucher are counted on its card, not as settlements of their own.
  const standaloneCount = overallSettlements.filter(s => s.voucher_id == null).length;

  // The opened voucher: ALL its lines (not just the ones the list search matched — the total and
  // Unpost are the whole voucher's), narrowed on screen by the voucher's own search box, which
  // starts out holding the list's search.
  const [detailQuery, setDetailQuery] = useState('');
  const activeVoucherDetails = useMemo(() => {
    if (selectedVoucherId == null) return null;
    const receipts = rows.filter(r => r.voucher_id === selectedVoucherId);
    const endorsements = settlements.filter(s => s.voucher_id === selectedVoucherId);
    if (receipts.length === 0 && endorsements.length === 0) return null;
    const totalAmount = receipts.reduce((t, r) => t + Number(r.amount), 0) + endorsements.reduce((t, s) => t + Number(s.amount), 0);
    return { voucherId: selectedVoucherId, receipts, endorsements, totalAmount };
  }, [selectedVoucherId, rows, settlements]);
  const visibleReceipts = useMemo(() => (activeVoucherDetails?.receipts ?? []).filter(r => matchesRecordSearch(detailQuery, [
    r.account_name, accountLookup.get(r.ba_id)?.code, r.details, r.remarks, r.payment_mode, String(r.amount), `#${r.receipt_id}`,
  ])), [activeVoucherDetails, detailQuery, accountLookup]);
  const visibleEndorsements = useMemo(() => (activeVoucherDetails?.endorsements ?? []).filter(s => matchesRecordSearch(detailQuery, [
    s.from_name, accountLookup.get(s.from_ba_id)?.code, s.to_name, accountLookup.get(s.to_ba_id)?.code,
    s.cheque_no, s.remarks, s.payment_mode, 'endorsed', String(s.amount), `E#${s.settlement_id}`,
  ])), [activeVoucherDetails, detailQuery, accountLookup]);

  const activeSettlement = useMemo(() => {
    if (selectedSettlementId == null) return null;
    return overallSettlements.find(s => s.settlement_id === selectedSettlementId) ?? null;
  }, [selectedSettlementId, overallSettlements]);

  const activeVoucherHeader = selectedVoucherId != null ? voucherLookup.get(selectedVoucherId) : undefined;

  // A voucher here is at least PARTIAL (these are posted receipts) — Unpost is offered whenever
  // it isn't fully UNPOSTED already. Posting status belongs to the whole voucher, not one receipt
  // in it (same correction as the Receipt Entry page itself).
  const [unpostBusy, setUnpostBusy] = useState(false);
  const handleUnpostVoucher = async () => {
    if (selectedVoucherId == null) return;
    setUnpostBusy(true);
    const res = await api.receiptVouchers.unpost(selectedVoucherId);
    setUnpostBusy(false);
    if (!res.ok) { setErrorMsg('Failed to unpost voucher: ' + res.error.message); return; }
    setErrorMsg('');
    const voucherId = selectedVoucherId;
    setSelectedVoucherId(null); // its lines just left receipts.list() — the group no longer exists here
    await refreshAll();
    await onVoucherUnposted(voucherId);
  };

  // RP-01: the settlement equivalent of `handleUnpostVoucher` above — same shape, its own status
  // field and own list endpoint.
  const handleUnpostSettlement = async () => {
    if (selectedSettlementId == null) return;
    setUnpostBusy(true);
    const res = await api.settlements.unpost(selectedSettlementId);
    setUnpostBusy(false);
    if (!res.ok) { setErrorMsg('Failed to unpost settlement: ' + res.error.message); return; }
    setErrorMsg('');
    const settlementId = selectedSettlementId;
    setSelectedSettlementId(null); // no longer CONFIRMED — drops out of this tab's own fetch filter
    await refreshAll();
    await onSettlementUnposted(settlementId);
  };

  if (selectedSettlementId != null && activeSettlement) {
    return (
      <div className="card-white p-6 bg-white border border-slate-200 shadow-sm rounded-xl animate-in fade-in slide-in-from-bottom-3 duration-300">
        {errorMsg && (
          <div className="banner-error rounded-lg px-4 py-3 text-sm mb-4">{errorMsg}</div>
        )}
        <StickyFilter>
        <div className="flex items-center justify-between border-b pb-4 mb-4" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex items-center gap-3">
            <button
              onClick={() => setSelectedSettlementId(null)}
              className="bg-amber-50/80 hover:bg-amber-100/90 text-amber-900 border border-amber-200/80 rounded-xl px-4 py-2 text-xs font-semibold uppercase tracking-wider transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs hover:shadow-xs"
            >
              <ArrowLeft size={16} /> Back to Receipts
            </button>
            <div>
              <h3 className="font-lora font-bold text-lg text-slate-800">
                Settlement #{activeSettlement.settlement_id} — Direct Settlement
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                {activeSettlement.remarks || 'No remarks'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-right">
              <span className="text-xs font-semibold text-slate-500 block uppercase">Amount:</span>
              <span className="font-mono font-bold text-emerald-800 text-lg">{formatCurrency(activeSettlement.amount)}</span>
            </div>
            <button
              type="button"
              onClick={handleUnpostSettlement}
              disabled={unpostBusy}
              title="Unpost this settlement"
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white shadow-sm transition-all"
            >
              <Undo2 size={14} /> {unpostBusy ? 'Working…' : 'Unpost'}
            </button>
          </div>
        </div>
        </StickyFilter>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-100 border-b text-slate-700 font-bold uppercase tracking-wider" style={{ borderColor: 'var(--border-color)' }}>
                <th className="p-3.5 pl-4">Date</th>
                <th className="p-3.5">From (Debtor)</th>
                <th className="p-3.5">To (Creditor)</th>
                <th className="p-3.5 text-center">Mode</th>
                <th className="p-3.5">Remarks</th>
                <th className="p-3.5 text-right pr-6">Amount (PKR)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              <tr className="hover:bg-slate-50/50 transition-colors">
                <td className="p-3.5 pl-4 font-mono text-slate-600">{formatDate(activeSettlement.settlement_date)}</td>
                <td className="p-3.5"><AccountTag code={accountLookup.get(activeSettlement.from_ba_id)?.code} name={activeSettlement.from_name || `#${activeSettlement.from_ba_id}`} /></td>
                <td className="p-3.5"><AccountTag code={accountLookup.get(activeSettlement.to_ba_id)?.code} name={activeSettlement.to_name || `#${activeSettlement.to_ba_id}`} /></td>
                <td className="p-3.5 text-center">
                  {activeSettlement.payment_mode ? (
                    <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${activeSettlement.payment_mode === 'CASH' ? 'bg-green-50 text-green-700 border border-green-200' : activeSettlement.payment_mode === 'CHEQUE' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-indigo-50 text-indigo-700 border border-indigo-200'}`}>
                      {activeSettlement.payment_mode === 'CASH' && <DollarSign size={10} />}
                      {activeSettlement.payment_mode === 'CHEQUE' && <Landmark size={10} />}
                      {activeSettlement.payment_mode === 'ONLINE' && <CreditCard size={10} />}
                      {activeSettlement.payment_mode}
                    </span>
                  ) : '-'}
                </td>
                <td className="p-3.5 text-slate-500 text-xs">{activeSettlement.remarks || '-'}</td>
                <td className="p-3.5 text-right font-mono font-bold text-emerald-800 pr-6">{formatCurrency(activeSettlement.amount)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (selectedVoucherId != null && activeVoucherDetails) {
    return (
      <div className="card-white p-6 bg-white border border-slate-200 shadow-sm rounded-xl animate-in fade-in slide-in-from-bottom-3 duration-300">
        {errorMsg && (
          <div className="banner-error rounded-lg px-4 py-3 text-sm mb-4">{errorMsg}</div>
        )}
        <StickyFilter>
        <div className="flex items-center justify-between border-b pb-4 mb-4" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex items-center gap-3">
            <button
              onClick={() => setSelectedVoucherId(null)}
              className="bg-amber-50/80 hover:bg-amber-100/90 text-amber-900 border border-amber-200/80 rounded-xl px-4 py-2 text-xs font-semibold uppercase tracking-wider transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs hover:shadow-xs"
            >
              <ArrowLeft size={16} /> Back to Receipts
            </button>
            <div>
              <h3 className="font-lora font-bold text-lg text-slate-800">
                Voucher #{activeVoucherHeader?.voucher_no ?? selectedVoucherId} — Financial Receipts Ledger
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                {activeVoucherHeader?.remarks || 'No remarks'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-right">
              <span className="text-xs font-semibold text-slate-500 block uppercase">Total Receipts:</span>
              <span className="font-mono font-bold text-emerald-800 text-lg">{formatCurrency(activeVoucherDetails.totalAmount)}</span>
            </div>
            <button
              type="button"
              onClick={handleUnpostVoucher}
              disabled={unpostBusy}
              title="Unpost this whole voucher"
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white shadow-sm transition-all"
            >
              <Undo2 size={14} /> {unpostBusy ? 'Working…' : 'Unpost'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 mb-4">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3.5 top-2.5 text-slate-400" size={16} />
            <input
              type="text"
              placeholder="Search this voucher: account, narration, amount..."
              value={detailQuery}
              onChange={e => setDetailQuery(e.target.value)}
              className="soleria-input py-2 w-full text-sm font-semibold"
              style={{ paddingLeft: '2.5rem' }}
            />
          </div>
          {detailQuery.trim() && (
            <div className="text-xs font-semibold text-slate-500 bg-slate-100 px-3 py-2 rounded-xl border border-slate-200">
              Showing {visibleReceipts.length + visibleEndorsements.length} of {activeVoucherDetails.receipts.length + activeVoucherDetails.endorsements.length} entries · {formatCurrency([...visibleReceipts, ...visibleEndorsements].reduce((t, l) => t + Number(l.amount), 0))}
            </div>
          )}
        </div>
        </StickyFilter>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-100 border-b text-slate-700 font-bold uppercase tracking-wider" style={{ borderColor: 'var(--border-color)' }}>
                <th className="p-3.5 pl-4">Date</th>
                <th className="p-3.5 text-center">Receipt ID</th>
                <th className="p-3.5">Account</th>
                <th className="p-3.5 text-center">Mode</th>
                <th className="p-3.5">Details</th>
                <th className="p-3.5">Remarks</th>
                <th className="p-3.5 text-right pr-6">Amount (PKR)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {visibleReceipts.map(r => (
                <tr key={r.receipt_id} className="hover:bg-slate-50/50 transition-colors">
                  <td className="p-3.5 pl-4 font-mono text-slate-600">{formatDate(r.receipt_date)}</td>
                  <td className="p-3.5 text-center">
                    <span className="bg-slate-100 text-slate-600 px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider font-mono">
                      #{r.receipt_id}
                    </span>
                  </td>
                  <td className="p-3.5"><AccountTag code={accountLookup.get(r.ba_id)?.code} name={r.account_name} /></td>
                  <td className="p-3.5 text-center">
                    <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${r.payment_mode === 'CASH' ? 'bg-green-50 text-green-700 border border-green-200' : r.payment_mode === 'CHEQUE' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-indigo-50 text-indigo-700 border border-indigo-200'}`}>
                      {r.payment_mode === 'CASH' && <DollarSign size={10} />}
                      {r.payment_mode === 'CHEQUE' && <Landmark size={10} />}
                      {r.payment_mode === 'ONLINE' && <CreditCard size={10} />}
                      {r.payment_mode}
                    </span>
                  </td>
                  <td className="p-3.5 text-slate-600 font-medium">{r.details || '-'}</td>
                  <td className="p-3.5 text-slate-500 text-xs">{r.remarks || '-'}</td>
                  <td className="p-3.5 text-right font-mono font-bold text-emerald-800 pr-6">{formatCurrency(r.amount)}</td>
                </tr>
              ))}
              {visibleEndorsements.map(s => (
                <tr key={`endorsement-${s.settlement_id}`} className="hover:bg-slate-50/50 transition-colors">
                  <td className="p-3.5 pl-4 font-mono text-slate-600">{formatDate(s.settlement_date)}</td>
                  <td className="p-3.5 text-center">
                    <span className="bg-slate-100 text-slate-600 px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider font-mono">
                      E#{s.settlement_id}
                    </span>
                  </td>
                  <td className="p-3.5"><AccountTag code={accountLookup.get(s.from_ba_id)?.code} name={s.from_name} /></td>
                  <td className="p-3.5 text-center">
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-violet-50 text-violet-700 border border-violet-200">
                      <ArrowLeftRight size={10} />
                      Endorsed{s.payment_mode ? ` · ${s.payment_mode}` : ''}
                    </span>
                  </td>
                  <td className="p-3.5 text-slate-600 font-medium">
                    {s.from_name} <span className="font-semibold text-violet-700">→ {s.to_name}</span>
                    {s.cheque_no && <span className="text-slate-400"> · Cheque #{s.cheque_no}</span>}
                  </td>
                  <td className="p-3.5 text-slate-500 text-xs">{s.remarks || '-'}</td>
                  <td className="p-3.5 text-right font-mono font-bold text-emerald-800 pr-6">{formatCurrency(s.amount)}</td>
                </tr>
              ))}
              {visibleReceipts.length + visibleEndorsements.length === 0 && (
                <tr><td colSpan={7} className="p-8 text-center text-slate-400 text-sm">No entries in this voucher match "{detailQuery}".</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto" style={{ maxWidth: 1750 }}>
      {errorMsg && (
        <div className="banner-error rounded-lg px-4 py-3 text-sm mb-4">{errorMsg}</div>
      )}
      {/* Filter Toolbar Standard */}
      <StickyFilter>
        <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl border mb-6 bg-white shadow-2xs" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex flex-wrap items-center gap-3 flex-1 min-w-0">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3.5 top-2.5 text-slate-400" size={16} />
            <input
              type="text"
              placeholder="Search by account or narration..."
              value={nameQuery}
              onChange={e => setNameQuery(e.target.value)}
              className="soleria-input py-2 w-full text-sm font-semibold"
              style={{ paddingLeft: '2.5rem' }}
            />
          </div>

          {/* Month Popover Dropdown */}
          <div className="relative min-w-[170px]" ref={monthDropdownRef}>
            <button
              type="button"
              onClick={() => setIsMonthDropdownOpen(!isMonthDropdownOpen)}
              className="flex items-center justify-between w-full pl-10 pr-3.5 py-2 bg-slate-50/60 hover:bg-white border border-slate-200 hover:border-[var(--brand-gold)] rounded-xl text-sm font-medium transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-[var(--brand-gold)]/30 focus:border-[var(--brand-gold)] shadow-2xs"
            >
              <Calendar className="absolute left-3.5 top-2.5 text-slate-400" size={17} />
              <span className="truncate text-slate-800 font-semibold">{selectedMonthLabel}</span>
              <ChevronDown className={`text-slate-400 transition-transform duration-200 ${isMonthDropdownOpen ? 'rotate-180 text-[var(--brand-gold)]' : ''}`} size={16} />
            </button>

            {isMonthDropdownOpen && (
              <div className="absolute right-0 w-48 top-[calc(100%+6px)] z-50 py-1.5 bg-white border border-slate-200/90 rounded-xl shadow-xl max-h-60 overflow-y-auto scrollbar-thin">
                <button
                  type="button"
                  onClick={() => { setSelectedMonth('all'); setIsMonthDropdownOpen(false); }}
                  className={`w-full text-left px-3.5 py-2 text-xs font-semibold transition-colors flex items-center justify-between cursor-pointer ${
                    selectedMonth === 'all'
                      ? 'bg-[var(--brand-gold)] text-white'
                      : 'text-slate-700 hover:bg-[#fbf7f0] hover:text-[var(--brand-navy)]'
                  }`}
                >
                  <span>All Months</span>
                  {selectedMonth === 'all' && <Check size={14} className="text-white" />}
                </button>
                <div className="my-1 border-t border-slate-100" />
                {monthsList.map(m => {
                  const isSelected = selectedMonth === m.value;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      onClick={() => { setSelectedMonth(m.value); setIsMonthDropdownOpen(false); }}
                      className={`w-full text-left px-3.5 py-2 text-xs font-semibold transition-colors flex items-center justify-between cursor-pointer ${
                        isSelected
                          ? 'bg-[var(--brand-gold)] text-white'
                          : 'text-slate-700 hover:bg-[#fbf7f0] hover:text-[var(--brand-navy)]'
                      }`}
                    >
                      <span>{m.label}</span>
                      {isSelected && <Check size={14} className="text-white" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Year Popover Dropdown */}
          <div className="relative min-w-[140px]" ref={yearDropdownRef}>
            <button
              type="button"
              onClick={() => setIsYearDropdownOpen(!isYearDropdownOpen)}
              className="flex items-center justify-between w-full pl-10 pr-3.5 py-2 bg-slate-50/60 hover:bg-white border border-slate-200 hover:border-[var(--brand-gold)] rounded-xl text-sm font-medium transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-[var(--brand-gold)]/30 focus:border-[var(--brand-gold)] shadow-2xs"
            >
              <Calendar className="absolute left-3.5 top-2.5 text-slate-400" size={17} />
              <span className="truncate text-slate-800 font-semibold">{selectedYear === 'all' ? 'All Years' : selectedYear}</span>
              <ChevronDown className={`text-slate-400 transition-transform duration-200 ${isYearDropdownOpen ? 'rotate-180 text-[var(--brand-gold)]' : ''}`} size={16} />
            </button>

            {isYearDropdownOpen && (
              <div className="absolute right-0 w-44 top-[calc(100%+6px)] z-50 py-1.5 bg-white border border-slate-200/90 rounded-xl shadow-xl max-h-60 overflow-y-auto scrollbar-thin">
                <button
                  type="button"
                  onClick={() => { setSelectedYear('all'); setIsYearDropdownOpen(false); }}
                  className={`w-full text-left px-3.5 py-2 text-xs font-semibold transition-colors flex items-center justify-between cursor-pointer ${
                    selectedYear === 'all'
                      ? 'bg-[var(--brand-gold)] text-white'
                      : 'text-slate-700 hover:bg-[#fbf7f0] hover:text-[var(--brand-navy)]'
                  }`}
                >
                  <span>All Years</span>
                  {selectedYear === 'all' && <Check size={14} className="text-white" />}
                </button>
                <div className="my-1 border-t border-slate-100" />
                {yearsList.map(y => {
                  const isSelected = selectedYear === y;
                  return (
                    <button
                      key={y}
                      type="button"
                      onClick={() => { setSelectedYear(y); setIsYearDropdownOpen(false); }}
                      className={`w-full text-left px-3.5 py-2 text-xs font-semibold transition-colors flex items-center justify-between cursor-pointer ${
                        isSelected
                          ? 'bg-[var(--brand-gold)] text-white'
                          : 'text-slate-700 hover:bg-[#fbf7f0] hover:text-[var(--brand-navy)]'
                      }`}
                    >
                      <span>{y}</span>
                      {isSelected && <Check size={14} className="text-white" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="text-xs font-semibold text-slate-500 bg-slate-100 px-3 py-2 rounded-xl border border-slate-200">
          {overallReceipts.length} Receipt Record{overallReceipts.length === 1 ? '' : 's'}
          {standaloneCount > 0 && `, ${standaloneCount} Settlement${standaloneCount === 1 ? '' : 's'}`}
        </div>
      </div>
      </StickyFilter>

      {/* RJ-05: voucher records as table rows — grouped by VOUCHER, not account (corrected per the
          user 2026-08-26): Account/City columns removed, Date/Remarks (the voucher's own) added.
          RP-01 (2026-09-15): a direct settlement has no voucher of its own, so it renders as its
          own one-row "group" (`recordGroups`) mixed into the same list — see the C.Book No column,
          which shows "Settlement #<id>" for one instead of a voucher number. */}
      <div className="card-white overflow-x-auto rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
        <table className="w-full text-left border-collapse text-sm">
          <thead>
            <tr className="bg-slate-50 border-b text-xs font-semibold uppercase tracking-wider text-slate-500" style={{ borderColor: 'var(--border-color)' }}>
              <th className="p-3 pl-4">C.Book No</th>
              <th className="p-3">Date</th>
              <th className="p-3">Accounts</th>
              <th className="p-3">Remarks</th>
              <th className="p-3 text-center">Receipts</th>
              <th className="p-3 text-right pr-6">Total Jamma</th>
            </tr>
          </thead>
          <tbody>
            {recordGroups.length === 0 ? (
              <tr>
                <td colSpan={6} className="text-center p-12 text-slate-400">
                  <Calendar size={40} className="text-slate-300 mb-2 mx-auto" />
                  <p className="font-lora text-base font-semibold text-slate-500 mb-1">No Receipts Found</p>
                  <p className="text-xs max-w-sm mx-auto">No receipts were logged matching your search filters.</p>
                </td>
              </tr>
            ) : (
              recordGroups.map(data => {
                if (data.kind === 'settlement') {
                  const s = data.settlement;
                  return (
                    <tr
                      key={`settlement-${s.settlement_id}`}
                      onClick={() => setSelectedSettlementId(s.settlement_id)}
                      className="border-b hover:bg-slate-50/60 cursor-pointer transition-colors"
                      style={{ borderColor: 'var(--border-table)' }}
                    >
                      <td className="p-3 pl-4">
                        <div className="font-lora font-bold text-slate-900">Settlement #{s.settlement_id}</div>
                      </td>
                      <td className="p-3 font-mono text-slate-600">{formatDate(s.settlement_date)}</td>
                      <td className="p-3">
                        <AccountList accounts={[
                          { code: accountLookup.get(s.from_ba_id)?.code, name: s.from_name },
                          { code: accountLookup.get(s.to_ba_id)?.code, name: s.to_name },
                        ]} />
                      </td>
                      <td className="p-3 text-slate-500 text-xs">{s.remarks || '-'}</td>
                      <td className="p-3 text-center">
                        <span className="inline-flex items-center gap-1.5 bg-sky-50 text-sky-900 px-2.5 py-1 rounded-full text-xs font-semibold border border-sky-200/80">
                          <ArrowLeftRight size={13} className="text-sky-600" />
                          Settlement
                        </span>
                      </td>
                      <td className="p-3 text-right pr-6 font-mono font-bold text-emerald-700">{formatCurrency(data.totalAmount)}</td>
                    </tr>
                  );
                }
                const header = voucherLookup.get(data.voucherId);
                return (
                  <tr
                    key={`voucher-${data.voucherId}`}
                    onClick={() => { setSelectedVoucherId(data.voucherId); setDetailQuery(nameQuery); }}
                    className="border-b hover:bg-slate-50/60 cursor-pointer transition-colors"
                    style={{ borderColor: 'var(--border-table)' }}
                  >
                    <td className="p-3 pl-4">
                      <div className="font-lora font-bold text-slate-900">#{header?.voucher_no ?? data.voucherId}</div>
                    </td>
                    <td className="p-3 font-mono text-slate-600">
                      {header ? formatDate(header.voucher_date) : formatDate(data.receipts[0]?.receipt_date ?? data.endorsements[0]?.settlement_date)}
                    </td>
                    <td className="p-3">
                      <AccountList accounts={[
                        ...data.receipts.map(r => ({ code: accountLookup.get(r.ba_id)?.code, name: r.account_name })),
                        ...data.endorsements.map(s => ({ code: accountLookup.get(s.from_ba_id)?.code, name: s.from_name })),
                      ]} />
                    </td>
                    <td className="p-3">
                      <NarrationList items={[
                        header?.remarks,
                        ...data.receipts.map(r => lineNarration(r.details, r.remarks)),
                        ...data.endorsements.map(s => s.remarks),
                      ]} />
                    </td>
                    <td className="p-3 text-center">
                      <span className="inline-flex items-center gap-1.5 bg-amber-50 text-amber-900 px-2.5 py-1 rounded-full text-xs font-semibold border border-amber-200/80">
                        <FileText size={13} className="text-amber-600" />
                        {data.receipts.length} {data.receipts.length === 1 ? 'Receipt' : 'Receipts'}
                        {data.endorsements.length > 0 && ` + ${data.endorsements.length} Endorsed`}
                      </span>
                    </td>
                    <td className="p-3 text-right pr-6 font-mono font-bold text-emerald-700">{formatCurrency(data.totalAmount)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
