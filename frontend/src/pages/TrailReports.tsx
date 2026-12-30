// Receipts and Payment Trail (menu 3.21) — four sister screens (per the user, 2026-12-29):
//   Receipts Trail / Payment Trail   one total per category between two dates (summary)
//   Receipts Detail / Payment Detail every line behind those totals, grouped by account, with a
//                                    Group Total per account and a Grand Total (the old software's
//                                    account-wise trail). Direct settlements and endorsed cheques
//                                    are lines with the cheque number in Remarks, like the receipt
//                                    entry; a bounced/returned cheque is a minus line on its date.
// Clicking a category on a summary opens its detail filtered to that category.
import { Fragment, useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from 'react';
import { formatCurrency } from '@/context/AppContext';
import { Eye } from 'lucide-react';
import { exportRowsToExcel } from '@/lib/export';
import { getTodayDate, getThreeMonthsAgoDate, formatDate, formatDateTime } from '@/lib/utils';
import * as api from '@/lib/api';
import type { PaymentTrailResult, TrailDetailResult } from '@/lib/api';
import wentoxLogo from '@/assets/wentox_logo.png';
import { ReportPrintPreviewModal } from '@/components/reports/ReportPrintPreviewModal';
import { closePreviewWindow } from '@/components/reports/previewWindow';
import LiveReportDocument from '@/components/reports/LiveReportDocument';
import { REPORT_COLORS } from '@/components/reports/reportColors';
import { getWindowParam, isChildWindow } from '@/lib/windowParams';
import { useDataVersion } from '@/hooks/useDataVersion';
import StickyFilter from '@/components/StickyFilter';
import ReportSearchBar from '@/components/reports/ReportSearchBar';
import { matchesRecordSearch } from '@/lib/recordSearch';

export type TrailKind = 'receipts' | 'payment';
// What a summary's category click hands its detail: the category and the summary's own dates.
export interface TrailDetailOpen { bucket: string; fromDate: string; toDate: string }

const KIND = {
  receipts: {
    summaryTab: 'receipts-trail',
    detailTab: 'receipts-trail-detail',
    summaryTitle: 'RECEIPTS TRAIL REPORT',
    detailTitle: 'RECEIPTS TRAIL — ACCOUNT DETAIL',
    amountHeading: 'Amount Received',
    grandLabel: 'GRAND TOTAL (AMOUNTS RECEIVED)',
    color: REPORT_COLORS.payment,
    file: 'receipts-trail',
    summary: (p: api.DateRangeFilters) => api.reports.receiptsTrail(p),
    detail: (p: api.TrailDetailFilters) => api.reports.receiptsTrailDetail(p),
  },
  payment: {
    summaryTab: 'payment-trail',
    detailTab: 'payment-trail-detail',
    summaryTitle: 'PAYMENT TRAIL REPORT',
    detailTitle: 'PAYMENT TRAIL — ACCOUNT DETAIL',
    amountHeading: 'Amount Paid',
    grandLabel: 'GRAND TOTAL (AMOUNTS PAID)',
    color: REPORT_COLORS.out,
    file: 'payment-trail',
    summary: (p: api.DateRangeFilters) => api.reports.paymentTrail(p),
    detail: (p: api.TrailDetailFilters) => api.reports.paymentTrailDetail(p),
  },
} as const;

const TH: React.CSSProperties = { border: '1px solid #000000', padding: '6px', fontSize: '11px', backgroundColor: '#f2f2f2', fontWeight: 'bold', textAlign: 'left' };
const TD: React.CSSProperties = { border: '1px solid #000000', padding: '5px 6px', fontSize: '11px' };
const money = (n: number) => (n < 0 ? `(${formatCurrency(-n)})` : formatCurrency(n));

function TrailDocument({ title, fromDate, toDate, subtitle, children }: {
  title: string; fromDate: string; toDate: string; subtitle?: string; children: ReactNode;
}) {
  const sign = (label: string) => (
    <div style={{ textAlign: 'center', width: '150px' }}>
      <div style={{ borderBottom: '1px solid #000000', height: '30px' }}></div>
      <span style={{ fontSize: '10px', textTransform: 'uppercase', fontWeight: 'bold', marginTop: '5px', display: 'block' }}>{label}</span>
    </div>
  );
  return (
    <div className="excel-print-container">
      <div className="excel-print-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '2px solid #000000', marginBottom: '15px', paddingBottom: '12px' }}>
        <div>
          <img src={wentoxLogo} alt="Wentox Logo" style={{ height: '90px', width: 'auto', objectFit: 'contain' }} />
        </div>
        <div style={{ textAlign: 'right' }}>
          <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 'bold', letterSpacing: '0.5px' }}>{title}</h2>
          {subtitle && <p style={{ margin: '4px 0 0 0', fontSize: '12px', fontWeight: 'bold' }}>{subtitle}</p>}
          <p style={{ margin: '6px 0 0 0', fontSize: '12px', fontWeight: 'bold', color: '#111111' }}>
            Period: {fromDate ? formatDate(fromDate) : 'Start'} to {toDate ? formatDate(toDate) : 'End'}
          </p>
          <p style={{ margin: '3px 0 0 0', fontSize: '11px', color: '#555555' }}>
            Date of Print: {formatDate(new Date())}
          </p>
        </div>
      </div>
      {children}
      <div className="report-signoff" style={{ display: 'flex', justifyContent: 'space-between', marginTop: '35px', padding: '0 10px' }}>
        {sign('Prepared By')}{sign('Audited By')}{sign('Authorized Sign')}
      </div>
      <div className="report-signoff" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '20px', paddingTop: '8px', borderTop: '1px solid #000000', fontSize: '9px', fontFamily: 'monospace', color: '#333333' }}>
        <div>WENTOX FOOTWEAR DISTRIBUTION</div>
        <div>Printed: {formatDateTime(new Date())}</div>
      </div>
    </div>
  );
}

// Shared state of both screens: date range (default the last three months), the search bar
// (focused on open, G-03), live reload when another window saves, and the print preview window.
function useTrailFilters(initial?: TrailDetailOpen) {
  const dataVersion = useDataVersion();
  const [fromDate, setFromDate] = useState(() => initial?.fromDate ?? (getWindowParam('fromDate') || getThreeMonthsAgoDate()));
  const [toDate, setToDate] = useState(() => initial?.toDate ?? (getWindowParam('toDate') || getTodayDate()));
  const [searchQuery, setSearchQuery] = useState(() => getWindowParam('search') || '');
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  return { dataVersion, fromDate, setFromDate, toDate, setToDate, searchQuery, setSearchQuery, isPreviewOpen, setIsPreviewOpen };
}

function FilterBar({ f, placeholder, onPreview, extra }: {
  f: ReturnType<typeof useTrailFilters>; placeholder: string; onPreview: () => void; extra?: ReactNode;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { requestAnimationFrame(() => searchRef.current?.focus()); }, []);
  return (
    <StickyFilter>
      <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl border mb-6 bg-white" style={{ borderColor: 'var(--border-color)' }} data-no-print>
        <ReportSearchBar ref={searchRef} value={f.searchQuery} onChange={f.setSearchQuery} placeholder={placeholder} />
        <div className="flex flex-wrap items-center gap-3">
          {extra}
          <div className="flex items-center gap-2">
            <label className="text-xs font-semibold text-slate-500 uppercase">From:</label>
            <input type="date" value={f.fromDate} onChange={e => f.setFromDate(e.target.value)} className="soleria-input py-1.5 text-xs" />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-semibold text-slate-500 uppercase">To:</label>
            <input type="date" value={f.toDate} onChange={e => f.setToDate(e.target.value)} className="soleria-input py-1.5 text-xs" />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={onPreview}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-xl text-xs transition-all cursor-pointer shadow-xs"
          >
            <Eye size={14} /> Show Print Preview
          </button>
        </div>
      </div>
    </StickyFilter>
  );
}

// ---- Summary ------------------------------------------------------------------------------------

export function TrailSummaryContent({ kind, onOpenDetail }: { kind: TrailKind; onOpenDetail?: (open: TrailDetailOpen) => void }) {
  const k = KIND[kind];
  const f = useTrailFilters();
  const { fromDate, toDate, searchQuery, dataVersion, setIsPreviewOpen } = f;
  const [result, setResult] = useState<PaymentTrailResult>({ buckets: [], grand_total: 0 });
  const [loading, setLoading] = useState(false);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await k.summary({ date_from: fromDate || undefined, date_to: toDate || undefined });
    if (res.ok) setResult(res.data);
    setLoading(false);
    setHasLoadedOnce(true);
  }, [k, fromDate, toDate]);

  useEffect(() => { load(); }, [load, dataVersion]);

  const buckets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return q ? result.buckets.filter(b => b.label.toLowerCase().includes(q)) : result.buckets;
  }, [result.buckets, searchQuery]);
  const grandTotal = searchQuery.trim() ? buckets.reduce((sum, b) => sum + b.total, 0) : result.grand_total;

  useEffect(() => {
    if (isChildWindow() && getWindowParam('autoPreview') === '1' && hasLoadedOnce) setIsPreviewOpen(true);
  }, [hasLoadedOnce, setIsPreviewOpen]);

  const handleExportExcel = () => {
    exportRowsToExcel(k.file, ['Account Title', k.amountHeading], buckets.map(b => [b.label, b.total]));
  };

  // The category name opens its account-wise detail — on the page only; the print preview's
  // copy is a static clone, where a click just selects the row.
  const renderDocument = () => (
    <TrailDocument title={k.summaryTitle} fromDate={fromDate} toDate={toDate}>
      <table className="excel-print-table" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '15px' }}>
        <thead>
          <tr>
            <th style={TH}>Account Title</th>
            <th style={{ ...TH, textAlign: 'right' }}>{k.amountHeading}</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map(bucket => (
            <tr key={bucket.key}>
              <td style={{ ...TD, fontWeight: 'bold' }}>
                {onOpenDetail ? (
                  <span
                    className="trail-open-detail"
                    title="Open this category's account-wise detail"
                    style={{ cursor: 'pointer', textDecoration: 'underline', textDecorationStyle: 'dotted' }}
                    onClick={(e) => { e.stopPropagation(); onOpenDetail({ bucket: bucket.key, fromDate, toDate }); }}
                  >{bucket.label}</span>
                ) : bucket.label}
              </td>
              <td style={{ ...TD, textAlign: 'right', fontWeight: 'bold', fontFamily: 'monospace', color: k.color }}>{bucket.total !== 0 ? money(bucket.total) : '-'}</td>
            </tr>
          ))}
          {buckets.length === 0 && hasLoadedOnce && (
            <tr><td colSpan={2} style={{ ...TD, textAlign: 'center', color: '#64748b' }}>Nothing in this period</td></tr>
          )}
          <tr className="excel-print-total-row excel-print-double-bottom" style={{ fontWeight: 'bold', backgroundColor: '#f2f2f2' }}>
            <td style={{ ...TD, padding: '6px' }}>{k.grandLabel}</td>
            <td style={{ ...TD, padding: '6px', textAlign: 'right', fontFamily: 'monospace', textDecoration: 'underline', color: REPORT_COLORS.gold }}>{money(grandTotal)}</td>
          </tr>
        </tbody>
      </table>
    </TrailDocument>
  );

  return (
    <div className="mx-auto" style={{ maxWidth: 900 }}>
      <FilterBar
        f={f}
        placeholder="Search account title..."
        onPreview={() => api.openWindow('reports', k.summaryTab, { fromDate, toDate, search: searchQuery, autoPreview: '1' })}
      />
      <LiveReportDocument loading={loading && !hasLoadedOnce}>{renderDocument()}</LiveReportDocument>
      <ReportPrintPreviewModal
        isOpen={f.isPreviewOpen}
        onClose={() => { setIsPreviewOpen(false); closePreviewWindow(); }}
        title={`${kind === 'receipts' ? 'Receipts' : 'Payment'} Trail Report - Print Preview`}
        orientation="portrait"
        onExportExcel={handleExportExcel}
      >
        {renderDocument()}
      </ReportPrintPreviewModal>
    </div>
  );
}

// ---- Detail -------------------------------------------------------------------------------------

export function TrailDetailContent({ kind, initial }: { kind: TrailKind; initial?: TrailDetailOpen }) {
  const k = KIND[kind];
  const f = useTrailFilters(initial);
  const { fromDate, toDate, searchQuery, dataVersion, setIsPreviewOpen } = f;
  const [bucket, setBucket] = useState(() => initial?.bucket ?? getWindowParam('bucket') ?? '');
  const [result, setResult] = useState<TrailDetailResult>({ groups: [], grand_total: 0, categories: [] });
  const [loading, setLoading] = useState(false);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await k.detail({ date_from: fromDate || undefined, date_to: toDate || undefined, bucket: bucket || undefined });
    if (res.ok) setResult(res.data);
    setLoading(false);
    setHasLoadedOnce(true);
  }, [k, fromDate, toDate, bucket]);

  useEffect(() => { load(); }, [load, dataVersion]);

  // Search: an account whose name/code matches keeps all its lines; otherwise only the lines that
  // match (doc no, type, remarks, amount). Totals are of what is shown.
  const groups = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return result.groups;
    return result.groups.flatMap(g => {
      if (matchesRecordSearch(q, [g.name, g.code])) return [g];
      const lines = g.lines.filter(l => matchesRecordSearch(q, [g.name, g.code, l.doc_no, l.type, l.remarks, String(l.amount), formatCurrency(l.amount)]));
      return lines.length ? [{ ...g, lines, total: lines.reduce((s, l) => s + l.amount, 0) }] : [];
    });
  }, [result.groups, searchQuery]);
  const grandTotal = searchQuery.trim() ? groups.reduce((s, g) => s + g.total, 0) : result.grand_total;
  const categoryLabel = result.categories.find(c => c.key === bucket)?.label;

  useEffect(() => {
    if (isChildWindow() && getWindowParam('autoPreview') === '1' && hasLoadedOnce) setIsPreviewOpen(true);
  }, [hasLoadedOnce, setIsPreviewOpen]);

  const handleExportExcel = () => {
    const rows: (string | number)[][] = [];
    for (const g of groups) {
      for (const l of g.lines) rows.push([g.name, g.code, l.doc_no, formatDate(l.date), l.type, l.remarks, l.amount]);
      rows.push([`${g.name} — Group Total`, g.code, '', '', '', '', g.total]);
    }
    rows.push(['Grand Total', '', '', '', '', '', grandTotal]);
    exportRowsToExcel(`${k.file}-detail`, ['Account Title', 'Code', 'Doc No', 'Doc Date', 'Type', 'Remarks', 'Amount (PKR)'], rows);
  };

  const amountCell = (n: number, bold = false) => (
    <td style={{ ...TD, textAlign: 'right', fontFamily: 'monospace', fontWeight: bold ? 'bold' : undefined, color: n < 0 ? REPORT_COLORS.out : k.color, whiteSpace: 'nowrap' }}>{money(n)}</td>
  );

  const renderDocument = () => (
    <TrailDocument title={k.detailTitle} subtitle={categoryLabel} fromDate={fromDate} toDate={toDate}>
      <table className="excel-print-table" style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '15px' }}>
        <thead>
          <tr>
            <th style={TH}>Account Title / Doc No</th>
            <th style={TH}>Doc Date</th>
            <th style={TH}>Type</th>
            <th style={TH}>Remarks</th>
            <th style={{ ...TH, textAlign: 'right' }}>Amount (PKR)</th>
          </tr>
        </thead>
        {/* ONE <tbody> for every group: the print preview (lib/reportPagination.ts) splits a table
            into pages from its first <tbody> only, so a <tbody> per account lost all but the first
            account from the preview and the print. */}
        <tbody>
        {groups.map(g => (
          <Fragment key={g.ba_id}>
            <tr style={{ backgroundColor: '#f8fafc' }}>
              <td colSpan={5} style={{ ...TD, fontWeight: 'bold' }}>
                {g.name} <span style={{ fontFamily: 'monospace', fontWeight: 'normal', color: REPORT_COLORS.muted }}>({g.code})</span>
                {!bucket && <span style={{ fontWeight: 'normal', color: REPORT_COLORS.muted }}> — {g.chart_name}</span>}
              </td>
            </tr>
            {g.lines.map(l => (
              <tr key={l.entry_id}>
                <td style={{ ...TD, paddingLeft: '18px', fontFamily: 'monospace' }}>{l.doc_no}</td>
                <td style={{ ...TD, whiteSpace: 'nowrap' }}>{formatDate(l.date)}</td>
                <td style={{ ...TD, whiteSpace: 'nowrap', color: l.amount < 0 ? REPORT_COLORS.out : undefined }}>{l.type}</td>
                <td style={TD}>{l.remarks}</td>
                {amountCell(l.amount)}
              </tr>
            ))}
            <tr className="excel-print-total-row" style={{ fontWeight: 'bold' }}>
              <td colSpan={4} style={{ ...TD, textAlign: 'right' }}>Group Total</td>
              {amountCell(g.total, true)}
            </tr>
          </Fragment>
        ))}
          {groups.length === 0 && hasLoadedOnce && (
            <tr><td colSpan={5} style={{ ...TD, textAlign: 'center', color: '#64748b' }}>{searchQuery.trim() ? 'No lines match the search' : 'Nothing in this period'}</td></tr>
          )}
          <tr className="excel-print-total-row excel-print-double-bottom" style={{ fontWeight: 'bold', backgroundColor: '#f2f2f2' }}>
            <td colSpan={4} style={{ ...TD, padding: '6px' }}>{k.grandLabel}</td>
            <td style={{ ...TD, padding: '6px', textAlign: 'right', fontFamily: 'monospace', textDecoration: 'underline', color: REPORT_COLORS.gold, whiteSpace: 'nowrap' }}>{money(grandTotal)}</td>
          </tr>
        </tbody>
      </table>
    </TrailDocument>
  );

  const categorySelect = (
    <div className="flex items-center gap-2">
      <label className="text-xs font-semibold text-slate-500 uppercase">Category:</label>
      <select value={bucket} onChange={e => setBucket(e.target.value)} className="soleria-input py-1.5 text-xs" aria-label="Category">
        <option value="">All categories</option>
        {result.categories.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
      </select>
    </div>
  );

  return (
    <div className="mx-auto" style={{ maxWidth: 1100 }}>
      <FilterBar
        f={f}
        placeholder="Search account, doc no, cheque no, remarks..."
        extra={categorySelect}
        onPreview={() => api.openWindow('reports', k.detailTab, { fromDate, toDate, search: searchQuery, bucket, autoPreview: '1' })}
      />
      <LiveReportDocument loading={loading && !hasLoadedOnce}>{renderDocument()}</LiveReportDocument>
      <ReportPrintPreviewModal
        isOpen={f.isPreviewOpen}
        onClose={() => { setIsPreviewOpen(false); closePreviewWindow(); }}
        title={`${kind === 'receipts' ? 'Receipts' : 'Payment'} Trail Detail - Print Preview`}
        orientation="portrait"
        onExportExcel={handleExportExcel}
      >
        {renderDocument()}
      </ReportPrintPreviewModal>
    </div>
  );
}
