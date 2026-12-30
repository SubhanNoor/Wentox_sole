import { useState, useEffect } from 'react';
import { useApp } from '@/context/AppContext';
import AppLayout from '@/components/AppLayout';
import { SaleAnalysisContent } from '@/pages/SaleAnalysisPage';
import { SaleReportWithSubPages } from '@/pages/SaleReportSubPages';
import { VendorReportContent } from '@/pages/VendorReportPage';
import { TrailSummaryContent, TrailDetailContent, type TrailDetailOpen } from '@/pages/TrailReports';
import { ReportKhaataContent } from '@/pages/ReportKhaataPage';
import { ReportCashBookContent } from '@/pages/ReportCashBookPage';
import ProductLedgerContent from '@/pages/ProductLedgerContent';
import OverallTrailContent from '@/pages/OverallTrailContent';

type ReportTab =
  | 'sale-analysis' | 'sale-report' | 'vendor' | 'payment-trail'
  | 'receipts-trail' | 'receipts-trail-detail' | 'payment-trail-detail'
  | 'account-ledger' | 'business-ledger' | 'cash-book' | 'product-ledger'
  | 'overall-trail' | 'vendor-balances' | 'customer-balances';

// No "Reports Hub" any more (per the user, 2026-12-16): each report opens as its own screen, titled
// with its own name, and reached from the menus (3.x account, 4.x stock, 5.x sales — every report
// is in one). The top bar shows only the report and its sister reports (FAMILIES below); a report
// with no sisters gets no bar.
//
// `hidden`: no pill even inside a family (Customer Report, per the user 2026-11-19 / 2026-12-16).
const TABS: { key: ReportTab; label: string; hidden?: boolean }[] = [
  { key: 'sale-analysis', label: 'Sale Analysis' },
  { key: 'sale-report', label: 'Sale Report' },
  { key: 'vendor', label: 'Vendor Report' },
  // Menu 3.21 RECEIPTS AND PAYMENT TRAIL (2026-12-29): two summaries + their account-wise detail.
  { key: 'receipts-trail', label: 'Receipts Trail' },
  { key: 'receipts-trail-detail', label: 'Receipts Detail' },
  { key: 'payment-trail', label: 'Payment Trail' },
  { key: 'payment-trail-detail', label: 'Payment Detail' },
  // Tab button removed (per the user, 2026-11-19); the report itself stays — menu 3.1 CUSTOMER
  // REPORT opens it, so it is named after that menu item (2026-11-19) — window title and pins.
  { key: 'account-ledger', label: 'Customer Report', hidden: true },
  { key: 'business-ledger', label: 'Business Ledger' },
  { key: 'cash-book', label: 'Cash Book' },
  { key: 'product-ledger', label: 'Product Ledger' },
  { key: 'overall-trail', label: 'Overall Trail' },
  // Same Overall Trail content, just opened straight into its own Quick Filter pill (Account
  // Reports menu, 2026-08-26) instead of the unfiltered "All Accounts" view.
  { key: 'vendor-balances', label: 'Vendor Balances' },
  { key: 'customer-balances', label: 'Customer Balances' },
];

// Sister reports, shown together in the top bar (per the user, 2026-12-16). Anything not listed
// stands alone: Cash Book, Product Ledger, Customer Report, Customer Balances.
const FAMILIES: ReportTab[][] = [
  ['sale-analysis', 'sale-report'],
  ['vendor', 'vendor-balances'],
  ['business-ledger', 'overall-trail'],
  ['receipts-trail', 'receipts-trail-detail', 'payment-trail', 'payment-trail-detail'],
];

function siblingsOf(tab: ReportTab): ReportTab[] {
  return FAMILIES.find(f => f.includes(tab)) ?? [tab];
}

export default function ReportsHubPage() {
  const { state } = useApp();
  const [activeTab, setActiveTab] = useState<ReportTab>(() => {
    return (state.currentTab as ReportTab) || 'sale-analysis';
  });

  const [tabAnimating, setTabAnimating] = useState(false);
  // A trail summary's category click opens its detail filtered to that category.
  const [trailOpen, setTrailOpen] = useState<TrailDetailOpen | undefined>(undefined);

  const switchTab = (next: ReportTab) => {
    if (next === activeTab) return;
    setTrailOpen(undefined);
    setTabAnimating(true);
    setTimeout(() => {
      setActiveTab(next);
      setTabAnimating(false);
    }, 180);
  };

  const openTrailDetail = (tab: ReportTab) => (open: TrailDetailOpen) => {
    switchTab(tab);
    setTrailOpen(open); // after switchTab's reset; read when the detail mounts
  };

  useEffect(() => {
    if (state.currentTab && TABS.some(t => t.key === state.currentTab)) {
      setTrailOpen(undefined); // a menu/pin jump must not carry a summary click's category
      setActiveTab(state.currentTab as ReportTab);
    }
  }, [state.currentTab]);

  const activeTabObj = TABS.find(t => t.key === activeTab);

  // Sister-report switcher — lives in the top header bar next to the page title (AppLayout's
  // headerAction slot), same treatment as Sale Bill/Sale Return/Receipts/Expenses/Cheque. Only the
  // open report's family; none at all for a report that stands alone.
  const family = siblingsOf(activeTab);
  const barTabs = TABS.filter(tab => !tab.hidden && family.includes(tab.key));
  const tabBar = barTabs.length > 1 ? (
    <div className="flex flex-wrap gap-1.5" data-no-print>
      {barTabs.map(tab => (
        <button
          key={tab.key}
          draggable={true}
          onDragStart={(e) => {
            e.dataTransfer.setData('text/plain', JSON.stringify({ page: 'reports', tab: tab.key, label: tab.label }));
          }}
          onClick={() => switchTab(tab.key)}
          title="Drag tab to Quick Access Menu Bar to pin"
          className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all cursor-grab active:cursor-grabbing whitespace-nowrap ${
            activeTab === tab.key
              ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
              : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  ) : undefined;

  // Titled with the report itself: "Payment Trail", not "Reports Hub — Payment Trail".
  const title = activeTabObj?.label ?? 'Reports';
  return (
    <AppLayout pageTitle={title} subTabTitle={title} subTabId={activeTab} headerAction={tabBar}>
      <div className="mx-auto" style={{ maxWidth: 1150 }}>
        <div className={`transition-all duration-200 ${tabAnimating ? 'opacity-0 translate-y-2' : 'animate-in fade-in slide-in-from-bottom-3 duration-300'}`}>
          {activeTab === 'sale-analysis' && <SaleAnalysisContent />}
          {activeTab === 'sale-report' && <SaleReportWithSubPages />}
          {activeTab === 'vendor' && <VendorReportContent />}
          {activeTab === 'receipts-trail' && <TrailSummaryContent kind="receipts" onOpenDetail={openTrailDetail('receipts-trail-detail')} />}
          {activeTab === 'receipts-trail-detail' && <TrailDetailContent kind="receipts" initial={trailOpen} />}
          {activeTab === 'payment-trail' && <TrailSummaryContent kind="payment" onOpenDetail={openTrailDetail('payment-trail-detail')} />}
          {activeTab === 'payment-trail-detail' && <TrailDetailContent kind="payment" initial={trailOpen} />}
          {activeTab === 'account-ledger' && <ReportKhaataContent />}
          {activeTab === 'business-ledger' && <ReportKhaataContent scope="all" />}
          {activeTab === 'cash-book' && <ReportCashBookContent />}
          {activeTab === 'product-ledger' && <ProductLedgerContent />}
          {activeTab === 'overall-trail' && <OverallTrailContent />}
          {activeTab === 'vendor-balances' && <OverallTrailContent initialGroup="vendor" />}
          {activeTab === 'customer-balances' && <OverallTrailContent initialGroup="customer" />}
        </div>
      </div>
    </AppLayout>
  );
}
