import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useApp, formatCurrency } from '@/context/AppContext';
import { exportRowsToExcel } from '@/lib/export';
import AppLayout from '@/components/AppLayout';
import DocumentToolbar from '@/components/DocumentToolbar';
import RowActions from '@/components/RowActions';
import SearchableSelect from '@/components/SearchableSelect';
import SearchModal, { unchangedPick } from '@/components/SearchModal';
import PageToasts from '@/components/PageToasts';
import * as api from '@/lib/api';
import type { CustomerRow, BusinessAccountRow, RegionRow, CityRow, BankAccountRow, ReceiptCreateInput, SettlementCreateInput, SettlementRow, ReceiptVoucherRow, VoucherActionResult, DeletedNumberRow } from '@/lib/api';
import { focusFirstField, focusNextField } from '@/lib/fieldNav';
import { useHeldKey } from '@/hooks/useHeldKey';
import { usePersistentField, useClearPageDraft, useNewDocGate } from '@/hooks/usePersistentField';
import { useBrowseFilterFollowsDocument } from '@/hooks/useBrowseFilterFollowsDocument';
import { useOlderVoucherCheck, localToday } from '@/hooks/useOlderVoucherCheck';
import { useLatestOnly } from '@/hooks/useLatestOnly';
import { ChevronDown } from 'lucide-react';
import WeeklyReceiptsTab from '@/components/WeeklyReceiptsTab';
import MonthlyReceiptsTab from '@/components/MonthlyReceiptsTab';
import OverallReceiptsTab from '@/components/OverallReceiptsTab';
import AccountBalanceTooltip from '@/components/AccountBalanceTooltip';
import PasswordPromptModal from '@/components/PasswordPromptModal';
import ConfirmModal from '@/components/ConfirmModal';
import { toDateInputValue, formatDate, asNavEntries, type NavEntry } from '@/lib/utils';
import EditScopeRadios from '@/components/EditScopeRadios';
import { useAutoEditScope } from '@/hooks/useAutoEditScope';
import { useEscapeToClose } from '@/hooks/useEscapeToClose';
import { useDataVersion } from '@/hooks/useDataVersion';
import { useScrollLinesToEnd } from '@/hooks/useScrollLinesToEnd';

// Cheque disposal (deposit/endorse/bounce/return) moved to the consolidated Cheque page's
// Disposal tab — see ChequePage.tsx. This page keeps only receipt entry/records.
type ReceiptTab = 'entry' | 'weekly' | 'monthly' | 'overall';

const RECEIPT_TAB_LABELS: Record<ReceiptTab, string> = {
  entry: 'Receipt Entry',
  weekly: 'Weekly Records',
  monthly: 'Monthly Records',
  overall: 'Overall Records',
};

const today = () => new Date().toISOString().split('T')[0];

// Row identity for the ▶ last-entered marker: an unposted receipt line by its draft_id, an endorsed
// line by its settlement_id. A posted receipt line has neither and is never the marker.
function lineKey(line: api.ReceiptVoucherLineRow): string | null {
  if (line.settlement_id != null) return `s${line.settlement_id}`;
  if (line.draft_id != null) return `d${line.draft_id}`;
  return null;
}

export default function ReceiptsPage() {
  // Re-runs the loads below when another window saves something (live update, 2026-10-15).
  const dataVersion = useDataVersion();
  const { dispatch } = useApp();
  // New button + "cursor waits on New" (per the user, 2026-09-18): after a Post / Post All, and
  // whenever the form drops to the locked blank (useNewDocGate's awaitingNew), focus goes to New so
  // Enter starts the next document. Two frames, so a reset's own focus-first-field attempt (queued
  // first, and a no-op on the locked form) never wins. Declared first — Post handlers use it.
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const focusNewButton = () => requestAnimationFrame(() => requestAnimationFrame(() => newButtonRef.current?.focus()));
  const { state } = useApp();

  // Navigation / Tabs State — sync with state.currentTab
  const [activeTab, setActiveTab] = useState<ReceiptTab>(() => {
    if (state.currentTab && ['entry', 'weekly', 'monthly', 'overall'].includes(state.currentTab)) {
      return state.currentTab as ReceiptTab;
    }
    return 'entry';
  });

  useEffect(() => {
    if (state.currentTab && ['entry', 'weekly', 'monthly', 'overall'].includes(state.currentTab)) {
      setActiveTab(state.currentTab as ReceiptTab);
    }
  }, [state.currentTab]);

  // ── Real lookup / list data ──
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [businessAccounts, setBusinessAccounts] = useState<BusinessAccountRow[]>([]);
  const [regions, setRegions] = useState<RegionRow[]>([]);
  const [cities, setCities] = useState<CityRow[]>([]);
  const [banks, setBanks] = useState<BankAccountRow[]>([]);
  const [lookupError, setLookupError] = useState('');

  // Every voucher ever created (list() rows — no `lines`), for First/Previous/Next/Last record
  // navigation (frontend/pages_design.md §3), the System Voucher No. "next" preview, and the
  // Pending Posting panel below (which lists VOUCHERS, not individual draft receipts — posting
  // status belongs to the whole voucher, corrected per the user 2026-08-26; there is no longer a
  // separate fetch of individual draftReceipts rows on this page for that reason).
  const [allVouchers, setAllVouchers] = useState<ReceiptVoucherRow[]>([]);
  const refreshAllVouchers = useCallback(async () => {
    const res = await api.receiptVouchers.list({});
    if (res.ok) setAllVouchers(res.data);
    return res.ok ? res.data : null;
  }, []);

  // RP-01 (changes-14-09-26.md, 2026-09-15): every direct settlement made FROM this page (this
  // page's own Endorse checkbox creates one, with no ba_id filter — same "every settlement,
  // system-wide" scope allVouchers above already uses for receipts) — a settlement made through
  // Receipts is filed here regardless of which accounts it touches, same as a receipt voucher.
  const [allSettlements, setAllSettlements] = useState<SettlementRow[]>([]);
  const refreshAllSettlements = useCallback(async () => {
    // Standalone ones only — an endorsement entered on a voucher is one of that voucher's lines
    // (migration 041) and is reached through the voucher, not as a document of its own.
    const res = await api.settlements.list({ standalone: true });
    if (res.ok) setAllSettlements(res.data);
    return res.ok ? res.data : null;
  }, []);

  useEffect(() => {
    (async () => {
      // excludeClosed per the user (2026-09-17): a deleted (closed) account must not be
      // selectable when picking who to receive from, on top of no longer appearing in Setup's
      // own list.
      const [c, ba, rg, ct, bk] = await Promise.all([
        api.listCustomers(), api.listBusinessAccounts({ excludeClosed: true }), api.listRegions(), api.listCities(),
        api.bankAccounts.list()
      ]);
      const failures: string[] = [];
      if (c.ok) setCustomers(c.data); else failures.push(c.error.message);
      if (ba.ok) setBusinessAccounts(ba.data); else failures.push(ba.error.message);
      if (rg.ok) setRegions(rg.data); else failures.push(rg.error.message);
      if (ct.ok) setCities(ct.data); else failures.push(ct.error.message);
      if (bk.ok) setBanks(bk.data); else failures.push(bk.error.message);
      if (failures.length) setLookupError('Failed to load lookup data: ' + failures.join('; '));
    })();
    // G-06 (changes-14-09-26.md, 2026-09-15): zero unposted vouchers on open must land on a fresh
    // blank entry, not wherever `mode` was left persisted from the session that closed the window.
    // Only 'view' (browsing a posted record) is stale in that sense — 'new'/'edit' is genuine
    // unsaved in-progress work and must survive a reopen exactly as today.
    refreshAllVouchers().then(data => {
      if (data && data.every(v => v.status === 'POSTED') && mode === 'view') handleNew();
    });
    refreshAllSettlements();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshAllVouchers, refreshAllSettlements, dataVersion]);

  // Every Receipt voucher_no currently sitting as a deleted gap — merged into the browse lists
  // below so First/Prev/Next/Last can show "#N — Deleted" as an actual stop. Unlike Sale Bill etc.,
  // a deleted voucher_no CAN be reused by a later voucher (see receiptVouchers.service.js#create()'s
  // unrecord() call), so this list can shrink again on its own, not just grow.
  const [deletedNumbers, setDeletedNumbers] = useState<DeletedNumberRow[]>([]);
  const refreshDeletedNumbers = useCallback(async () => {
    const res = await api.receiptVouchers.listDeletedNumbers();
    if (res.ok) setDeletedNumbers(res.data);
  }, []);
  useEffect(() => { refreshDeletedNumbers(); }, [refreshDeletedNumbers, dataVersion]);

  // ── Real-receipt form (mirrors PurchasePage.tsx's mode structure) ──
  // Persisted with the rest of the draft (2026-08-31): if the strip was mid-correction of an
  // existing line when the page was left, coming back with mode reset to 'new' would commit that
  // correction as a SECOND line instead of updating the original (handleDone routes on
  // mode/receiptId/entryIsDraft together), and a page restored into 'view' hides Done entirely.
  const [mode, setMode] = usePersistentField<'new' | 'edit' | 'view'>('receipts', 'mode', 'new');
  // The posted/unposted/System No. rule (per the user, 2026-09-18) — see useNewDocGate for all of
  // it. hasPageDraftAtMount gates the auto-open further down (only genuine unsaved typing skips
  // it); hasClickedNew gates the No. preview and the awaitingNew lock; only New calls markNewClicked.
  const { hasRealDraftAtMount: hasPageDraftAtMount, hasClickedNew, setHasClickedNew, markNewClicked } =
    useNewDocGate('receipts', ['baId', 'amount', 'details', 'chequeNo', 'remarks', 'voucherRemarks', 'endorseToBaId']);
  // Master/Detail edit-scope radio (left-side widget, below) — which half of the voucher becomes
  // editable while an existing (unposted) line is pulled back into the strip via handleEditLine:
  // Master unlocks only the voucher header (Date/Remarks), Detail unlocks only the entry strip and
  // the entries table's Edit/Delete. Only bites once mode is actually 'edit' — a brand-new voucher's
  // first line is unaffected, same convention as PurchasePage/StockVoucherPage's own editScope.
  // Reset to 'master' on New/loading a voucher so a stale scope never carries over, per the user 2026-08-31.
  // Persisted, not plain useState: mode/svId/status already are, for the exact reason —
  // losing track of state across a page switch. editScope was the one piece left out, so
  // returning to an in-progress 'edit' draft always reset it to 'master', locking the
  // Detail half (entry strip + grid) shut even when that's what had been unlocked and typed
  // into — reported by the user (2026-09-04) as "all the buttons are disable except New".
  const [editScope, setEditScope] = usePersistentField<'master' | 'detail'>('receipts', 'editScope', 'master');
  // Keeps the radios pointing at whichever half is being worked in — see the hook.
  const autoEditScope = useAutoEditScope(setEditScope);
  // Which half Edit (or New, for an entry) has actually UNLOCKED — separate from the radio, which
  // only picks what New/Edit act on and can never unlock anything by itself (standard §6, ported
  // from the Journal Voucher 2026-10-06). null = nothing unlocked.
  const [editTarget, setEditTarget] = usePersistentField<'master' | 'detail' | null>('receipts', 'editTarget', null);
  // The row a click SELECTED (lineKey) — what Edit/Edit Row act on next. Separate from the entry
  // pulled into the strip for editing (standard §5).
  const [selectedLineKey, setSelectedLineKey] = useState<string | null>(null);
  // First/Previous/Next/Last + Posted/Unposted dropdown. `navFilter` is a REAL data filter and the
  // buttons page through whole VOUCHERS: 'posted' walks fully-posted ones, 'unposted' walks those
  // still awaiting posting (UNPOSTED or PARTIAL).
  //
  // Superseded twice, both on the user's explicit instruction — worth stating so neither gets
  // "restored": (1) 2026-08-26, these paged through the LINES inside the open voucher; (2) before
  // that, navFilter merely armed the Unpost button while both values browsed the posted list.
  // Changed 2026-08-27 to match Sale Bill, alongside removing the left-hand Pending Posting panel
  // (whose job — reaching another pending voucher — these buttons now do).
  //
  // Unposted is the default (per the user, 2026-08-30): that's the working mode you add and post
  // new vouchers from. Posted is purely a browse mode over already-posted vouchers (First/Prev./
  // Next/Last + Unpost).
  const [navFilter, setNavFilter] = useState<'posted' | 'unposted'>('unposted');
  // Edit button's Master-scope focus target — mirrors ExpensesPage's own firstFieldRef, since
  // this page never had one before there was an Edit button to land it from.
  const firstFieldRef = useRef<HTMLInputElement>(null);
  // Persisted with mode above — together these say WHICH line the strip is correcting, and all of
  // them have to survive a page switch or the correction is committed as a new line instead.
  const [receiptId, setReceiptId] = usePersistentField<number | null>('receipts', 'receiptId', null);
  const [receiptStatus, setReceiptStatus] = usePersistentField<'CONFIRMED' | 'DRAFT'>('receipts', 'receiptStatus', 'DRAFT');
  // In-progress entry-row fields persist across switching pages AND an app restart
  // (usePersistentField — see src/hooks/usePersistentField.ts). `voucher` itself is the one thing
  // deliberately NOT persisted: its committed lines are server state (each is saved the moment it
  // is committed), so it is re-fetched by id on mount instead — see openVoucherId below.
  const clearReceiptsDraft = useClearPageDraft('receipts');
  const [date, setDate] = usePersistentField('receipts', 'date', today());
  const [baId, setBaId] = usePersistentField('receipts', 'baId', '');
  const [amount, setAmount] = usePersistentField('receipts', 'amount', 0);
  const [commission, setCommission] = usePersistentField('receipts', 'commission', 0);
  const [paymentMode, setPaymentMode] = usePersistentField<'CASH' | 'ONLINE' | 'CHEQUE'>('receipts', 'paymentMode', 'CASH');
  const [bankId, setBankId] = usePersistentField('receipts', 'bankId', '');
  const [details, setDetails] = usePersistentField('receipts', 'details', '');
  const [chequeNo, setChequeNo] = usePersistentField('receipts', 'chequeNo', '');
  const [chequeDate, setChequeDate] = usePersistentField('receipts', 'chequeDate', '');
  const [chequeReceivedDate, setChequeReceivedDate] = usePersistentField('receipts', 'chequeReceivedDate', '');
  const [remarks, setRemarks] = usePersistentField('receipts', 'remarks', '');

  // draftReceipts is a separate server-side feature (genuinely incomplete entries) —
  // distinct from a receipt's own DRAFT/CONFIRMED status above. Loading one just
  // fills the form; since draftReceipts has no update(), re-saving replaces it.
  // Bumped after anything that posts, so the balance panel re-reads instead of showing a stale figure.
  const [balanceRefreshKey, setBalanceRefreshKey] = useState(0);

  // Endorse: the payer settles their debt by paying one of OUR creditors directly instead of paying
  // us. The money never reaches our cash, bank or cheque drawer, so this is NOT a receipt at all —
  // saving writes a `settlements` row (Dr the endorsed account / Cr the payer, both ba_id) instead.
  // docKind tracks which document the form is currently holding, because Post/Unpost/Edit have to
  // dispatch to the right service.
  const [isEndorsed, setIsEndorsed] = usePersistentField('receipts', 'isEndorsed', false);
  const [endorseToBaId, setEndorseToBaId] = usePersistentField('receipts', 'endorseToBaId', '');
  // Persisted with mode/receiptId: plain state reset to RECEIPT on a remount mid-edit, so Done on an
  // endorsed line being edited CREATED a second copy instead of updating it.
  const [docKind, setDocKind] = usePersistentField<'RECEIPT' | 'SETTLEMENT'>('receipts', 'docKind', 'RECEIPT');
  // Which table `receiptId` points into. An unposted receipt now lives in dbo.draft_receipts and a
  // posted one in dbo.receipts, so the id alone is ambiguous — this says which id space it is in.
  const [entryIsDraft, setEntryIsDraft] = usePersistentField('receipts', 'entryIsDraft', false);

  // RJ-02: previewed account while arrow-keying through the dropdown, for the live balance tooltip.
  const [previewBaId, setPreviewBaId] = useState<number | null>(null);
  const [previewEndorseBaId, setPreviewEndorseBaId] = useState<number | null>(null);

  // RJ-06: delete a receipt entry, password-gated. An unposted receipt lives in dbo.draft_receipts
  // and a posted one in dbo.receipts, so the target carries which table it is in — the id alone is
  // ambiguous now. In practice only unposted rows are ever deletable (every delete button is gated
  // on that), so `kind` is 'draft' for everything the UI offers; the 'receipt' branch is kept for
  // any row predating the draft/real split.
  // 'voucher' deletes the WHOLE voucher (and every line with it) — the Pending Posting panel
  // (below) offers this, not per-receipt delete: posting status belongs to the voucher, not to
  // individual receipts (corrected per the user, 2026-08-26). Only reachable while the whole
  // voucher is UNPOSTED (receiptVouchers.remove() rejects a PARTIAL one — some of its lines already
  // have ledger entries).
  type PendingDelete = { kind: 'draft' | 'receipt' | 'voucher' | 'settlement'; id: number; amount: number };
  const [deleteTarget, setDeleteTarget] = useState<PendingDelete | null>(null);
  // True when the whole-voucher delete was reached by deleting its LAST entry — a voucher can't be
  // empty (standard §13). Only changes the prompt's wording.
  const [emptyingViaLastRow, setEmptyingViaLastRow] = useState(false);
  // G-05 (changes-14-09-26.md, 2026-09-15): the line most recently ADDED or UPDATED via Done — a
  // pure position indicator (the ▶ gutter marker below), never a selection. Keyed by
  // `line.receipt_id ?? line.draft_id` (this grid's own row identity), not an array index — the
  // committed line's own id is what `handleDone`'s result actually hands back, and this grid's
  // row order isn't append-only the way the other pages' local arrays are (voucherLines comes back
  // fresh from the server on every refresh).
  // Keyed by lineKey() — 'd<draft_id>' or 's<settlement_id>' — since an endorsed line has no draft_id
  // and its settlement_id is a different id space that can collide with one.
  const [lastEnteredLineId, setLastEnteredLineId] = useState<string | null>(null);
  const rowRefs = useRef<Record<string, HTMLTableRowElement | null>>({});
  useEffect(() => {
    if (lastEnteredLineId != null) rowRefs.current[lastEnteredLineId]?.scrollIntoView({ block: 'nearest' });
  }, [lastEnteredLineId]);
  const handleDeleteConfirmed = async (password: string) => {
    if (!deleteTarget) return;
    // A settlement is DRAFT-only hard-deleted; its remove checks the password like every other
    // delete on this page (settlements.ipc.js).
    const res = deleteTarget.kind === 'settlement'
      ? await api.settlements.remove(deleteTarget.id, password)
      : deleteTarget.kind === 'draft'
      ? await api.draftReceipts.remove(deleteTarget.id, password)
      : deleteTarget.kind === 'voucher'
      ? await api.receiptVouchers.remove(deleteTarget.id, password)
      : await api.receipts.remove(deleteTarget.id, password);
    setDeleteTarget(null);
    if (!res.ok) return fail('Failed to delete: ' + res.error.message);
    flash(deleteTarget.kind === 'voucher' ? 'Voucher deleted.' : deleteTarget.kind === 'settlement' ? 'Endorsement deleted.' : 'Receipt deleted.');
    refreshAllVouchers();
    if (deleteTarget.kind === 'settlement') refreshAllSettlements();
    // Only a whole-voucher delete touches voucher_no — a single line's deletion never does.
    if (deleteTarget.kind === 'voucher') refreshDeletedNumbers();
    setBalanceRefreshKey(k => k + 1);
    // The deleted doc may be the one open on screen — reset rather than leave the form pointed at a
    // record that no longer exists. Any other delete just re-reads the voucher.
    if (deleteTarget.kind === 'settlement' && voucher) {
      // An endorsed line of the open voucher — the voucher stays, re-read without it.
      if (docKind === 'SETTLEMENT' && receiptId === deleteTarget.id) clearEntryRow();
      await refreshVoucher(voucher.voucher_id);
    }
    else if (deleteTarget.kind === 'settlement' && receiptId === deleteTarget.id) resetToNewVoucher();
    // The whole voucher on screen was deleted: open the most recent remaining unposted one (or the
    // blank locked form when none are left), exactly as picking Unposted does (per the user, 2026-11-22).
    else if (deleteTarget.kind === 'voucher' && voucher?.voucher_id === deleteTarget.id) await handleNavFilterChange('unposted');
    else if (voucher) await refreshVoucher(voucher.voucher_id);
    // G-05: a deleted pointer row hands ▶ to the row that takes its place (or the new last row).
    const deletedKey = deleteTarget.kind === 'settlement' ? `s${deleteTarget.id}`
      : deleteTarget.kind === 'draft' ? `d${deleteTarget.id}` : null;
    if (deletedKey != null && deletedKey === lastEnteredLineId) {
      const at = voucherLines.findIndex(l => lineKey(l) === deletedKey);
      const rest = voucherLines.filter(l => lineKey(l) !== deletedKey && lineKey(l) != null);
      setLastEnteredLineId(rest.length ? lineKey(rest[Math.min(at, rest.length - 1)]) : null);
    }
    setSelectedLineKey(null);
    setEmptyingViaLastRow(false);
  };

  // ── RJ-03: the open voucher ──────────────────────────────────────────────────────────────────
  // A day's takings are entered as ONE voucher with many entry lines, each line free to name its
  // own account, posted in a single action at the end.
  //
  // The voucher is created LAZILY, on the first Done — not when the page opens. voucher_no is the
  // client's "C.Book No" and is allocated MAX+1, so creating one eagerly would burn a number every
  // time somebody merely visited the screen and walked away.
  const [voucher, setVoucher] = useState<ReceiptVoucherRow | null>(null);
  // Dropdown follows whatever document is on screen — see the hook for why.
  useBrowseFilterFollowsDocument(voucher?.voucher_id, voucher?.status === 'POSTED', setNavFilter);
  const [voucherRemarks, setVoucherRemarks] = usePersistentField('receipts', 'voucherRemarks', '');
  const [voucherBusy, setVoucherBusy] = useState(false);
  const olderVoucherCheck = useOlderVoucherCheck();
  // Before a NEW line goes into the voucher on screen: if that voucher is from an earlier day, ask
  // (see useOlderVoucherCheck). Returns the voucher to save into — null means "create one", dated
  // `newDate` — or undefined when the operator cancelled.
  const pickVoucherForNewLine = async () => {
    const choice = voucher
      ? await olderVoucherCheck.ask({ id: voucher.voucher_id, no: voucher.voucher_no, date: voucher.voucher_date })
      : 'add';
    if (choice === 'cancel') return undefined;
    if (choice === 'new') return { voucher: null, newDate: localToday(), newRemarks: undefined, fresh: true };
    return { voucher, newDate: date, newRemarks: voucherRemarks.trim() || undefined, fresh: false };
  };
  // Action stored WITH the result, not inferred from it: when every line fails, both `posted` and
  // `unposted` come back empty and inference picks the wrong verb — the bug this replaces, which
  // said "could not be posted" after an Unpost.
  const [voucherResult, setVoucherResult] = useState<
    { action: 'post' | 'unpost'; data: VoucherActionResult<'receipt_id', ReceiptVoucherRow> } | null
  >(null);

  // `voucher` itself is plain useState (re-fetched from the server, never something to hand-persist
  // — see refreshVoucher's own comment), so it was empty again every time this page remounted after
  // switching away and back — the entry strip's own fields (Date/Remarks/baId/amount/...) restored
  // fine via usePersistentField, but the "Entries in this Voucher" table went blank because nothing
  // remembered WHICH voucher was open, even though every line already committed was still safely
  // saved server-side. Reported by the user (2026-08-31) as "added an entry, then it vanished" —
  // only ever mirrors voucher.voucher_id, so it survives the remount and the effect below re-fetches
  // the real voucher from it.
  const [openVoucherId, setOpenVoucherId] = usePersistentField<number | null>('receipts', 'openVoucherId', null);
  useEffect(() => { setOpenVoucherId(voucher?.voucher_id ?? null); }, [voucher, setOpenVoucherId]);


  // Alerts
  const [errorMsg, setErrorMsg] = useState('');
  // A1 (2026-10-25): the backend refused a line because this party has already given this cheque
  // number. Holds its message and the save to repeat if the operator says it is a different cheque.
  const [duplicateCheque, setDuplicateCheque] = useState<{ message: string; confirm: () => Promise<void> } | null>(null);
  const [duplicateChequeBusy, setDuplicateChequeBusy] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');


  const flash = (m: string) => { setSuccessMsg(m); setTimeout(() => setSuccessMsg(''), 3500); };
  const fail = (m: string) => { setErrorMsg(m); setTimeout(() => setErrorMsg(''), 5000); };

  const voucherLines = voucher?.lines ?? [];
  // Opening a saved voucher shows its LAST lines (document_page_standard.md §5).
  const linesScrollRef = useScrollLinesToEnd(voucher?.voucher_id, voucherLines.length);

  // RJ-03: wraps the first entry field (the account picker) so Done/New can put the cursor back on
  // it. The form does not unmount between lines, so the app-wide G-01 auto-focus never re-fires and
  // the focus has to be asked for.
  //
  // The selector is `[data-field-nav]`, NOT `button[data-field-nav]`: the account field used to be
  // a SearchableSelect (whose trigger IS a button), but it's a typable <input> + SearchModal now.
  // The old button-only selector therefore matched nothing and silently focused nothing at all —
  // reported directly by the user as "clicking New loses autofocus" here, and as focus landing on
  // Amount instead of the account on Payments. Any element carrying the G-01 hook counts.
  const firstEntryFieldWrapRef = useRef<HTMLDivElement>(null);
  const firstEntryFieldRef = {
    get current() {
      return firstEntryFieldWrapRef.current?.querySelector<HTMLElement>('[data-field-nav]') ?? null;
    },
  };

  // Payment Mode is a native <select> (rebuilt to the ref pic, 2026-08-31 — it was a 3-way button
  // toggle before). G-01's Enter-walk recognizes select on its own, so unlike the old buttons it
  // needs no data-field-nav marker and no roving-stop trick to be a stop in the walk.
  const PAYMENT_MODES = ['CASH', 'CHEQUE', 'ONLINE'] as const;
  const PAYMENT_MODE_LABELS: Record<typeof PAYMENT_MODES[number], string> = { CASH: 'Cash', CHEQUE: 'Cheque', ONLINE: 'Online' };

  // Commits a mode. CASH clears `details` because that field is the cheque/online reference and
  // has no meaning on cash — leaving a stale value there would ride along onto the saved row.
  function selectPaymentMode(next: typeof PAYMENT_MODES[number]) {
    setPaymentMode(next);
    if (next === 'CASH') setDetails('');
  }

  // Letter shortcuts on the mode <select>, per the user (2026-08-31): C moves Cash→Cheque and back,
  // O jumps straight to Online. Handled here rather than left to the browser's own type-ahead
  // because BOTH Cash and Cheque start with C — a plain "first letter wins" rule could never reach
  // Cheque. preventDefault stops the native type-ahead from then fighting this, and stopPropagation
  // keeps AppLayout's G-01 field-walk from also acting on the same keystroke.
  function handlePaymentModeKeyDown(e: React.KeyboardEvent<HTMLSelectElement>) {
    const key = e.key.toLowerCase();
    if (key === 'c') {
      e.preventDefault();
      e.stopPropagation();
      selectPaymentMode(paymentMode === 'CASH' ? 'CHEQUE' : 'CASH');
    } else if (key === 'o') {
      e.preventDefault();
      e.stopPropagation();
      selectPaymentMode('ONLINE');
    }
  }

  // Endorse checkbox: Shift+Enter/Ctrl+Enter/'.'+Enter is the same "do the explicit extra thing"
  // chord used elsewhere (SaleBillPage/SaleReturnPage/PurchasePage's "add a row") — here it checks
  // the box and reveals the Pay To field, focusing straight into it. Plain Enter is left alone so
  // G-01's own handler runs unmodified: walk to the next field, or submit (save the receipt
  // unposted) if the checkbox happens to be the last field currently on screen.
  const periodHeld = useHeldKey('.');
  const endorseToWrapRef = useRef<HTMLDivElement>(null);
  // Shown only while the checkbox itself has focus — a permanent caption under the checkbox was
  // easy to miss (reported directly by the user, 2026-08-26); tying it to focus makes it appear
  // exactly "when we are on the endorse checkbox".
  const [isEndorseFocused, setIsEndorseFocused] = useState(false);

  function handleEndorseCheckboxKeyDown(e: React.KeyboardEvent) {
    if (e.key !== 'Enter' || !(e.shiftKey || e.ctrlKey || periodHeld.current)) return;
    e.preventDefault();
    e.stopPropagation(); // don't also let AppLayout's own Enter handler walk/submit this keystroke
    const next = !isEndorsed;
    setIsEndorsed(next);
    if (!next) setEndorseToBaId('');
    if (next) requestAnimationFrame(() => focusFirstField(endorseToWrapRef.current));
  }

  const isViewMode = mode === 'view';
  const isPosted = receiptStatus === 'CONFIRMED';
  // A saved endorsement (settlement) is the document on screen. Its standard toolbar actions
  // (Post/Un Post/Edit/Delete) route to the settlement handlers so it behaves like any other
  // record instead of leaving the standard buttons dead — they were hardwired to the receipt
  // voucher, so a settlement (which has no voucher) fell through them and only a second, separate
  // "Post Endorsement" button worked, which the user kept missing (reported 2026-09-26: "nothing
  // happens even after clicking post"; then "treat endorsement/settlement as a receipt also like a
  // normal receipt"). Those separate buttons are removed now that the standard ones cover it.
  // Standalone only: an endorsed LINE of the open voucher (voucher != null) is edited in the entry
  // row like any other line, and the toolbar keeps acting on the voucher.
  const isSettlementDoc = docKind === 'SETTLEMENT' && receiptId != null && voucher == null;
  // Derived from editScope — applied to the header fields and to the entry strip/entries-table
  // interactivity below (2026-08-31). Header fields (Date/Remarks) used to be locked forever once
  // a voucher existed at all (`!!voucher`, regardless of mode/scope) — a genuine bug, since it left
  // no way to ever unlock them again. Fixed alongside adding the toolbar Edit button (2026-08-31):
  // now locked only while viewing, or while mode is 'edit' with Detail scope picked.
  // A blank voucher reached any way other than New (first open with nothing unposted, after Post,
  // Post All, a delete…) stays locked — no System No. may be allocated without New (2026-09-18).
  const awaitingNew = mode === 'new' && voucher == null && openVoucherId == null && !hasClickedNew;
  useEffect(() => { if (awaitingNew) focusNewButton(); }, [awaitingNew]);
  const masterFieldsLocked = awaitingNew || (isViewMode || (mode === 'edit' && editTarget !== 'master'));
  const detailFieldsLocked = awaitingNew || (mode === 'edit' && editTarget !== 'detail');
  // True only in the narrow window the Edit button (Master scope) opens — display of Date/Remarks
  // switches from the loaded voucher's own fields to the local editable ones only here, so typing
  // is actually visible while unlocked; handleDone routes to receiptVouchers.update() instead of
  // the entry-line save while this is true.
  const isHeaderEditing = mode === 'edit' && editTarget === 'master';
  // Same rule as the Journal Voucher toolbar (per the user, 2026-11-11): Save/Done are live only
  // when there is something valid to save — never on the locked blank before New, never on an
  // empty entry row. The header edit needs its date; an entry needs its account and amount (and,
  // endorsed, who it goes to). The finer per-mode checks still run in buildPayload on save.
  const canSaveEntry = !isViewMode && !awaitingNew && (
    isHeaderEditing
      ? !!date
      : !!baId && amount > 0 && (!isEndorsed || !!endorseToBaId)
  );
  // A receipt can name ANY business account, not just a customer's (migration 014) — the same
  // freedom the Expenses/Naam side has always had.
  const selectedAccount = useMemo(
    () => businessAccounts.find(b => b.ba_id === Number(baId)),
    [baId, businessAccounts]
  );

  // Commission is payment-time trade discount to a CUSTOMER (§7) and means nothing on money coming
  // back from a director, an employee or a bank — so the field only appears for a customer account.
  // customers.ba_id is UNIQUE, so this lookup is exact.
  const selectedCustomer = useMemo(
    () => (selectedAccount ? customers.find(c => c.ba_id === selectedAccount.ba_id) : undefined),
    [selectedAccount, customers]
  );

  // Dropdown list — same Region-then-City ordering the customer picker used; business accounts
  // carry region_id/city_id of their own, so nothing is lost by widening the list. ac_name is
  // folded into the label so SearchableSelect's own built-in search still matches it.
  const accountOptions = useMemo(() => {
    const regionName = (id: number | null) => id == null ? '' : regions.find(r => r.region_id === id)?.name || '';
    const cityName = (id: number | null) => id == null ? '' : cities.find(ct => ct.city_id === id)?.name || '';
    return [...businessAccounts]
      .sort((a, b) => {
        const regionCmp = regionName(a.region_id).localeCompare(regionName(b.region_id));
        if (regionCmp !== 0) return regionCmp;
        const cityCmp = cityName(a.city_id).localeCompare(cityName(b.city_id));
        if (cityCmp !== 0) return cityCmp;
        return a.name.localeCompare(b.name);
      })
      .map(b => {
        const place = [regionName(b.region_id), cityName(b.city_id)].filter(Boolean).join(' — ');
        // searchText excludes the parent chart account name — typing it must not surface every
        // account under it (changes-14-09-26.md G-09, per the client 2026-09-14). Region/city stay
        // searchable: they're location metadata on the account itself, not a parent in the chart-
        // of-accounts hierarchy the client's rule is about.
        const ownName = `${b.name} (${b.code})${place ? ` — ${place}` : ''}`;
        return {
          value: String(b.ba_id),
          label: `${ownName}${b.ac_name ? ` — ${b.ac_name}` : ''}`,
          searchText: ownName,
        };
      });
  }, [businessAccounts, regions, cities]);

  // Account field opens a centered "find" modal (SearchModal) instead of SearchableSelect's small
  // anchored panel — see frontend/pages_design.md §5. It's a real, typable <input> (same pattern
  // as Purchase's Vendor field, 2026-08-27): type an account name/city and press Enter (or Arrow
  // Up/Down for the full list) to open the modal seeded with what's typed, and keep searching
  // inside it. The small chevron button alongside it still opens the full list blank, for a plain
  // click with nothing typed. RJ-02's live balance preview still works via SearchModal's own
  // onHighlightChange (added for this). Committing an account closes the modal, updates the
  // displayed text to the picked account's label (see the sync effect below), and advances focus
  // via the app's G-01 rule.
  const accountTriggerRef = useRef<HTMLInputElement>(null);
  const [isAccountModalOpen, setIsAccountModalOpen] = useState(false);
  const [accountSearchText, setAccountSearchText] = useState('');
  // Seeds the modal's search box when opened via Enter on the typed input (blank when opened via
  // the chevron button or Arrow Up/Down instead).
  const [accountModalSeed, setAccountModalSeed] = useState('');

  // Keeps the input's displayed text in sync with whatever baId actually is — covers every place
  // baId gets set (picking one, New clearing it, loading a posted/draft record) without
  // duplicating each of those call sites. Typing itself never touches baId, so this never fights
  // the user mid-type — it only ever runs when the SELECTION changes.
  useEffect(() => {
    const opt = accountOptions.find(o => o.value === baId);
    setAccountSearchText(opt?.label ?? '');
  }, [baId, accountOptions]);

  const openAccountModal = () => {
    if (isViewMode || detailFieldsLocked) return;
    setAccountModalSeed('');
    setIsAccountModalOpen(true);
  };

  function handleAccountTriggerKeyDown(e: React.KeyboardEvent) {
    // stopPropagation on every branch — otherwise this keydown keeps bubbling past the trigger up
    // to window-level listeners (AppLayout's own G-01 field-walk), acting on it at the same time
    // the modal opens. Same reasoning as SearchModal's own internal keydown handling.
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      openAccountModal();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      // Still showing the picked account: move on, never reopening the list searching its full label
      // (which matches nothing — labels carry the parent account name). Typed text opens the list.
      const direct = unchangedPick(baId, accountOptions.find(o => o.value === baId)?.label, accountSearchText);
      if (direct) { handleAccountSelect(direct); return; }
      setAccountModalSeed(accountSearchText);
      setIsAccountModalOpen(true);
    }
  }

  function handleAccountSelect(newBaId: string) {
    setBaId(newBaId);
    setIsAccountModalOpen(false);
    setPreviewBaId(null);
    requestAnimationFrame(() => focusNextField(accountTriggerRef.current));
  }

  // "Received Into" uses the SAME centered-modal picker as the account field above (per the user,
  // 2026-08-31 — it was a SearchableSelect dropdown before). Now that ONLINE reaches every business
  // account rather than a short list of banks, the small anchored panel was the wrong control for
  // the size of the list. Identical interaction to the account trigger: type and press Enter to
  // open the modal seeded with what's typed, Arrow Up/Down to open it blank, or click the chevron.
  const bankTriggerRef = useRef<HTMLInputElement>(null);
  const [isBankModalOpen, setIsBankModalOpen] = useState(false);
  const [bankSearchText, setBankSearchText] = useState('');
  const [bankModalSeed, setBankModalSeed] = useState('');

  const openBankModal = () => {
    if (isViewMode || detailFieldsLocked) return;
    setBankModalSeed('');
    setIsBankModalOpen(true);
  };

  function handleBankTriggerKeyDown(e: React.KeyboardEvent) {
    // stopPropagation on every branch, for the same reason as handleAccountTriggerKeyDown: without
    // it the keystroke bubbles to AppLayout's window-level G-01 field-walk, which would move focus
    // at the same moment the modal opens.
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      openBankModal();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      // Still showing the picked account: move on, never reopening the list searching its full label
      // (which matches nothing — labels carry the parent account name). Typed text opens the list.
      const direct = unchangedPick(bankId, bankOptions.find(o => o.value === bankId)?.label, bankSearchText);
      if (direct) { handleBankSelect(direct); return; }
      setBankModalSeed(bankSearchText);
      setIsBankModalOpen(true);
    }
  }

  function handleBankSelect(newBankId: string) {
    setBankId(newBankId);
    setIsBankModalOpen(false);
    requestAnimationFrame(() => focusNextField(bankTriggerRef.current));
  }

  // ONLINE can settle against ANY business account, not only a bank (migration 028, per the user
  // 2026-08-30). Values are ba_id now, sent as online_ba_id — bank_id is left untouched on every
  // row already recorded, and posting still resolves those through the original bank lookup.
  // Parent chart account shown inline, same as every other business-account picker.
  const bankOptions = useMemo(
    // searchText excludes the parent chart account name (changes-14-09-26.md G-09, per the client
    // 2026-09-14 — typing the parent's name must not surface every account under it).
    () => businessAccounts.map(b => ({
      value: String(b.ba_id),
      label: `${b.name} (${b.code})${b.ac_name ? ` — ${b.ac_name}` : ''}`,
      searchText: `${b.name} (${b.code})`,
    })),
    [businessAccounts]
  );

  // Mirrors the account field's own sync effect: keeps the trigger's displayed text matched to
  // whatever bankId actually is, so every place it gets set — picking one, New clearing it, or
  // loading a saved line (including the legacy bank_id -> ba_id mapping) — shows the right label
  // without each of those call sites having to set the text itself. Typing never touches bankId,
  // so this only runs when the SELECTION changes and never fights the user mid-type.
  useEffect(() => {
    const opt = bankOptions.find(o => o.value === bankId);
    setBankSearchText(opt?.label ?? '');
  }, [bankId, bankOptions]);

  const handleNew = () => {
    setMode('new');
    setHasClickedNew(false);
    setEditScope('master'); // a blank voucher starts scoped to Master, same as any freshly loaded one
    setEditTarget(null);
    setSelectedLineKey(null);
    setReceiptId(null);
    setReceiptStatus('DRAFT');
    setDate(today());
    setBaId('');
    setPreviewBaId(null);
    setIsEndorsed(false);
    setEndorseToBaId('');
    setDocKind('RECEIPT');
    setAmount(0);
    setCommission(0);
    setPaymentMode('CASH');
    setBankId('');
    setDetails('');
    setChequeNo('');
    setChequeDate('');
    setChequeReceivedDate('');
    setRemarks('');
    setErrorMsg('');
    clearReceiptsDraft();
    setLastEnteredLineId(null);
  };

  const buildPayload = (): ReceiptCreateInput | null => {
    if (!date) { setErrorMsg('Please pick a date.'); return null; }
    if (!baId) { setErrorMsg('Please select an account.'); return null; }
    if (amount <= 0) { setErrorMsg('Amount must be greater than 0.'); return null; }
    if (paymentMode === 'ONLINE' && !bankId) { setErrorMsg('Select which account received this money.'); return null; }
    if (paymentMode === 'CHEQUE' && !chequeNo.trim()) { setErrorMsg('Cheque No. is required for cheque payments.'); return null; }
    if (paymentMode === 'CHEQUE' && !chequeDate) { setErrorMsg('Date on Cheque is required for cheque payments.'); return null; }

    return {
      ba_id: Number(baId),
      receipt_date: date,
      amount,
      commission: selectedCustomer ? (commission || undefined) : undefined,
      payment_mode: paymentMode,
      details: details.trim() || undefined,
      online_ba_id: paymentMode === 'ONLINE' ? Number(bankId) : undefined,
      cheque_no: paymentMode === 'CHEQUE' ? chequeNo.trim() : undefined,
      cheque_date: paymentMode === 'CHEQUE' ? chequeDate : undefined,
      cheque_received_date: paymentMode === 'CHEQUE' ? (chequeReceivedDate || date) : undefined,
      remarks: remarks.trim() || undefined
    };
  };

  // Endorsed entries are settlements, not receipts — a different table, a different posting, and
  // deliberately no cash/bank/cheque leg. payment_mode and the cheque number ride along as
  // information about how the OTHER two parties transacted; they select nothing here.
  const buildSettlementPayload = (): SettlementCreateInput | null => {
    if (!date) { setErrorMsg('Please pick a date.'); return null; }
    if (!baId) { setErrorMsg('Please select an account.'); return null; }
    if (!endorseToBaId) { setErrorMsg('Select who the payment should go to.'); return null; }
    if (baId === endorseToBaId) { setErrorMsg('The two accounts must be different.'); return null; }
    if (amount <= 0) { setErrorMsg('Amount must be greater than 0.'); return null; }
    if (paymentMode === 'CHEQUE' && !chequeNo.trim()) { setErrorMsg('Cheque No. is required for cheque payments.'); return null; }

    return {
      settlement_date: date,
      from_ba_id: Number(baId),
      to_ba_id: Number(endorseToBaId),
      amount,
      payment_mode: paymentMode,
      cheque_no: paymentMode === 'CHEQUE' ? chequeNo.trim() : undefined,
      cheque_date: paymentMode === 'CHEQUE' ? (chequeDate || undefined) : undefined,
      remarks: remarks.trim() || undefined,
    };
  };

  const handleSaveSettlement = async () => {
    const payload = buildSettlementPayload();
    if (!payload) return;
    const result = mode === 'edit' && receiptId != null && docKind === 'SETTLEMENT'
      ? await api.settlements.update(receiptId, payload)
      : await api.settlements.create(payload);
    if (!result.ok) { fail('Failed to save endorsement: ' + result.error.message); return; }

    setDocKind('SETTLEMENT');
    setReceiptId(result.data.settlement_id);
    setReceiptStatus(result.data.status);
    setErrorMsg('');
    flash('Endorsement saved — Post it to update both ledgers.');
    setMode('view');
    clearReceiptsDraft();
    setBalanceRefreshKey(k => k + 1);
    refreshAllSettlements(); // RP-01: keeps navPostedList/navUnpostedList (First/Prev/Next/Find) current
  };

  // An endorsed entry is a LINE of the open voucher (per the user, 2026-10-05) — shown in its
  // detail rows marked Endorsed, posted/unposted/deleted with it. It is still a settlement
  // underneath (Dr the endorsed account / Cr the payer, nothing to cash/bank/cheques in hand).
  const handleSaveEndorsedLine = async () => {
    const payload = buildSettlementPayload();
    if (!payload) return;
    const editing = mode === 'edit' && docKind === 'SETTLEMENT' && receiptId != null;

    let openVoucher = voucher;
    if (!editing) {
      // Same backstop and lazy voucher creation as an ordinary line in handleDone.
      if (!openVoucher && !hasClickedNew) { setErrorMsg('Click New Voucher to start a voucher first.'); return; }
      if (openVoucher && isHeaderEditing) { setErrorMsg('Finish the header edit first (Update or Cancel), then add the entry.'); return; }
      const target = await pickVoucherForNewLine();
      if (!target) return;
      openVoucher = target.voucher;
      if (!openVoucher) {
        const created = await api.receiptVouchers.create({ voucher_date: target.newDate, remarks: target.newRemarks });
        if (!created.ok) { fail('Failed to open voucher: ' + created.error.message); return; }
        openVoucher = created.data;
        if (target.fresh) { setDate(target.newDate); setVoucherRemarks(''); }
      }
    }
    if (!openVoucher) return;

    // Like every other line, an endorsed entry takes its VOUCHER's date — not the header field's
    // stored value, which can be a different day (2026-12-16).
    const result = editing
      ? await api.settlements.update(receiptId, { ...payload, settlement_date: openVoucher.voucher_date })
      : await api.settlements.create({ ...payload, settlement_date: openVoucher.voucher_date, voucher_id: openVoucher.voucher_id });
    if (!result.ok) { fail('Failed to save endorsed entry: ' + result.error.message); return; }

    refreshAllVouchers();
    await refreshVoucher(openVoucher.voucher_id);
    setLastEnteredLineId(`s${result.data.settlement_id}`);
    clearEntryRow();
    flash(editing ? 'Endorsed entry updated.' : 'Endorsed entry added to the voucher.');
    setBalanceRefreshKey(k => k + 1);
  };

  // RJ-03: clears the entry row only — the voucher, its committed lines and the header date all
  // stay put, because the next thing the user types is the next line of the SAME voucher. This is
  // what "Done" leaves behind. Distinct from handleNew(), which abandons the whole voucher.
  const clearEntryRow = () => {
    setMode('new');
    setEditTarget(null);
    setReceiptId(null);
    setEntryIsDraft(false);
    setReceiptStatus('DRAFT');
    setBaId('');
    setPreviewBaId(null);
    setIsEndorsed(false);
    setEndorseToBaId('');
    setDocKind('RECEIPT');
    setAmount(0);
    setCommission(0);
    setPaymentMode('CASH');
    setBankId('');
    setDetails('');
    setChequeNo('');
    setChequeDate('');
    setChequeReceivedDate('');
    setRemarks('');
    setErrorMsg('');
    clearReceiptsDraft();
    // Cursor back to the first entry field, ready to type — the client's flow is Done → type →
    // Done → type, with no mouse. The app-wide G-01 rule focuses a form's first field on mount, but
    // this form never unmounts between lines, so the focus has to be asked for explicitly.
    requestAnimationFrame(() => firstEntryFieldRef.current?.focus());
  };

  // RJ-03: "Done" — commit the entry row as a line of the open voucher and re-arm the form.
  //
  // Creates the voucher on first use (see the `voucher` state note). An endorsement is NOT a
  // receipt — it lives in dbo.settlements, has no cash/bank leg and no voucher_id — so it still
  // saves through its own path and never joins the grid.
  const handleDone = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isEndorsed) {
      // A standalone endorsement saved before endorsements joined vouchers keeps its own path;
      // anything else endorsed is a line of the voucher on screen.
      if (isSettlementDoc) await handleSaveSettlement();
      else await handleSaveEndorsedLine();
      return;
    }

    // Editing the voucher header (Edit + Master scope) is a different save entirely from
    // committing an entry line — routes to receiptVouchers.update() instead of draftReceipts
    // create/update. Fixes the gap from when the Edit button/Master-Detail split was added
    // (2026-08-31): unlocking Date/Remarks alone never persisted anything.
    if (isHeaderEditing) {
      if (!voucher) return;
      if (!date) { setErrorMsg('Please pick a date.'); return; }
      const res = await api.receiptVouchers.update(voucher.voucher_id, {
        voucher_date: date,
        remarks: voucherRemarks.trim() || undefined,
      });
      if (!res.ok) { fail('Failed to update voucher: ' + res.error.message); return; }
      await refreshVoucher(voucher.voucher_id);
      refreshAllVouchers();
      clearEntryRow();
      flash('Voucher header updated.');
      return;
    }

    const payload = buildPayload();
    if (!payload) return;

    // Backstop for the awaitingNew lock — a new voucher (and its number) only after New.
    if (!voucher && !hasClickedNew) { setErrorMsg('Click New Voucher to start a voucher first.'); return; }
    // An entry takes its VOUCHER's date, so never save one while the header shows another date
    // mid-edit (2026-12-16).
    if (voucher && isHeaderEditing) { setErrorMsg('Finish the header edit first (Update or Cancel), then add the entry.'); return; }
    const isNewLine = !(mode === 'edit' && receiptId != null && entryIsDraft);
    const target = isNewLine
      ? await pickVoucherForNewLine()
      : { voucher, newDate: date, newRemarks: voucherRemarks.trim() || undefined, fresh: false };
    if (!target) return;
    let openVoucher = target.voucher;
    if (!openVoucher) {
      const created = await api.receiptVouchers.create({ voucher_date: target.newDate, remarks: target.newRemarks });
      if (!created.ok) { fail('Failed to open voucher: ' + created.error.message); return; }
      openVoucher = created.data;
      if (target.fresh) { setDate(target.newDate); setVoucherRemarks(''); }
    }

    // Every line carries the voucher's own date, not whatever the entry row happens to hold — the
    // header owns the date on this screen (there is one Date field, on the head).
    const linePayload = { ...payload, receipt_date: openVoucher.voucher_date, voucher_id: openVoucher.voucher_id };

    // A voucher line is saved UNPOSTED, so it goes into dbo.draft_receipts — the real receipts
    // table only ever holds posted documents now. Posting the voucher is what moves each line
    // across (draftReceipts.confirm), and unposting moves it back.
    const saveLine = (allowDuplicateCheque = false) => {
      const body = allowDuplicateCheque ? { ...linePayload, allow_duplicate_cheque: true } : linePayload;
      return mode === 'edit' && receiptId != null && entryIsDraft
        ? api.draftReceipts.update(receiptId, body)
        : api.draftReceipts.create(body);
    };
    const firstTry = await saveLine();
    // Same party, same cheque number already on the books: ask before saving it a second time —
    // one paper cheque entered twice credits the customer twice.
    if (!firstTry.ok && firstTry.error.code === 'DUPLICATE_CHEQUE') {
      const voucherForLine = openVoucher;
      setDuplicateCheque({
        message: firstTry.error.message,
        confirm: async () => finishLine(await saveLine(true), voucherForLine),
      });
      return;
    }
    await finishLine(firstTry, openVoucher);
  };

  // The toolbar's Done: finish the voucher. It never adds the entry being typed — only Enter (or
  // Save) does — so that is thrown away, and a line being edited keeps its old values (per the
  // user, 2026-11-25). The header edit and a standalone endorsement have no entry line; Done still
  // saves those.
  const handleFinish = async () => {
    if (isHeaderEditing || isSettlementDoc) { await handleDone(); return; }
    clearEntryRow();
    if (!voucher || voucherLines.length === 0) {
      setErrorMsg('Not saved to Unposted — there are no entries. Add one with Enter first.');
      return;
    }
    flash(`Voucher saved — ${voucherLines.length} ${voucherLines.length === 1 ? 'entry' : 'entries'}. Press Post to send it to the ledger.`);
    // Finished: read-only, like the Journal Voucher's Done; focus on New for the next voucher.
    setMode('view');
    setEditTarget(null);
    focusNewButton();
  };

  // Everything after a line's save call — shared by a normal Done and a Done repeated from the
  // duplicate-cheque prompt.
  const finishLine = async (result: Awaited<ReturnType<typeof api.draftReceipts.create>>, openVoucher: ReceiptVoucherRow) => {
    if (!result.ok) { fail('Failed to save entry: ' + result.error.message); return; }

    // Nothing to clean up: an unposted receipt IS a draft now, so loading one into the entry row
    // and pressing Done edits that same row in place (the update() branch above) rather than
    // creating a second copy that the original then had to be deleted to avoid duplicating.
    refreshAllVouchers(); // a first Done on a fresh entry just created a new voucher

    const wasEdit = mode === 'edit';
    await refreshVoucher(openVoucher.voucher_id);
    // G-05: after `clearEntryRow()` — that resets every entry field but has nothing to do with
    // which line the pointer sits on, so ordering here doesn't matter, but doing it right after
    // the line is confirmed on screen (refreshVoucher above) means the ▶ and the scroll-into-view
    // land the instant the grid actually shows the committed row.
    setLastEnteredLineId(`d${result.data.draft_id}`);
    clearEntryRow();
    flash(wasEdit ? 'Entry updated.' : 'Entry added to the voucher.');
    setBalanceRefreshKey(k => k + 1);
  };

  // Re-reads the whole voucher rather than patching the line into local state: the header's derived
  // status and the per-mode totals are computed on the server from the lines, so a local edit would
  // have to duplicate that arithmetic and could disagree with it.
  const refreshVoucher = async (voucherId: number) => {
    const res = await api.receiptVouchers.get(voucherId);
    if (res.ok) setVoucher(res.data);
    else fail('Failed to reload voucher: ' + res.error.message);
  };

  // Restoring the open voucher on mount is part of the one opening step further down (see
  // didAutoOpenRef), not an effect of its own: the two used to race, and whichever finished last won.

  // RJ-03: post every line of the voucher in one action.
  //
  // Each line posts in its own transaction on the backend, so this can come back partly done —
  // `failed` is read and shown per line rather than treating a resolved call as success. When
  // everything posts, the screen moves straight on to a fresh voucher, which is the client's flow.
  const handlePostVoucher = async () => {
    if (!voucher) return;
    setVoucherBusy(true);
    setVoucherResult(null);
    const res = await api.receiptVouchers.post(voucher.voucher_id);
    setVoucherBusy(false);

    if (!res.ok) { fail('Failed to post voucher: ' + res.error.message); return; }
    setVoucherResult({ action: 'post', data: res.data });
    setVoucher(res.data.voucher);
    setBalanceRefreshKey(k => k + 1);

    if (res.data.failed.length === 0) {
      flash(`Voucher ${voucher.voucher_no} posted — ${res.data.posted?.length ?? 0} entr${(res.data.posted?.length ?? 0) === 1 ? 'y' : 'ies'}.`);
    }
    // Fully posted and others still unposted: open the latest of them, as Delete does (per the
    // user, 2026-11-25). None left: a blank voucher. A partial post stays on screen.
    const fresh = await refreshAllVouchers();
    if (res.data.failed.length === 0) {
      if (fresh?.some(v => v.status !== 'POSTED')) await handleNavFilterChange('unposted');
      else resetToNewVoucher();
    }
  };

  const handleUnpostVoucher = async () => {
    if (!voucher) return;
    setVoucherBusy(true);
    setVoucherResult(null);
    const res = await api.receiptVouchers.unpost(voucher.voucher_id);
    setVoucherBusy(false);

    if (!res.ok) { fail('Failed to unpost voucher: ' + res.error.message); return; }
    setVoucherResult({ action: 'unpost', data: res.data });
    setVoucher(res.data.voucher);
    // Lands read-only (standard §6): New adds an entry from view mode by itself, so Un Post no
    // longer has to pre-unlock anything.
    setMode('view');
    setEditTarget(null);
    setBalanceRefreshKey(k => k + 1);
    refreshAllVouchers();
    if (res.data.failed.length === 0) flash(`Voucher ${voucher.voucher_no} unposted.`);
    // It's not fully posted any more, so the window follows it back to the Unposted view (per the
    // user, 2026-08-30) rather than staying on Posted looking at a voucher that no longer belongs
    // there.
    setNavFilter('unposted');
  };

  // RJ-03: abandon the voucher on screen and start a blank one. Nothing is deleted — an unposted
  // voucher with lines still exists and is reachable from the records list; this just stops
  // pointing at it. The next Done allocates a new C.Book No.
  //
  // With Detail scope selected on an already-open, unposted voucher, New means "add another line
  // to THIS voucher" instead — clearEntryRow() is the exact existing "ready for the next line"
  // reset (used after Done commits a line), so this reuses it rather than abandoning the voucher.
  // Only Master scope (or no voucher open yet) gets the full reset below.
  const startNewVoucher = () => {
    // Detail + an unposted voucher on screen adds an entry — from view mode too, no Edit needed
    // (standard §6). Master (or nothing open, or a posted voucher) starts a whole new voucher.
    if (editScope === 'detail' && voucher && voucher.status !== 'POSTED') {
      clearEntryRow();
      return;
    }
    resetToNewVoucher();
  };

  // A whole new, blank voucher. Everything that is not the New button itself (Post, Delete, an
  // empty Unposted list…) resets through this, never through startNewVoucher(), which with Detail
  // selected would add an entry to the voucher still on screen instead.
  const resetToNewVoucher = () => {
    setVoucher(null);
    setVoucherRemarks('');
    setVoucherResult(null);
    setNavFilter('unposted'); // back to default working/new-entry mode
    handleNew(); // resets every entry field and the date — one definition of "a blank entry row"
    requestAnimationFrame(() => firstEntryFieldRef.current?.focus());
  };

  // Preview of the System Voucher No. a brand-new voucher will get: the highest number ever used,
  // live OR deleted, + 1 — voucher_no comes from a NO CACHE sequence and a deleted number is never
  // reused (per the user, 2026-10-06; it used to be MAX(voucher_no)+1, which re-issued a deleted
  // newest number). Only a preview — the real number is allocated by receiptVouchers.create(). Shown only
  // after New (useNewDocGate).
  const nextVoucherNo = useMemo(
    () => Math.max(0, ...allVouchers.map(v => v.voucher_no), ...deletedNumbers.map(d => d.system_no)) + 1,
    [allVouchers, deletedNumbers]
  );

  // Voucher-level navigation (2026-08-27, per the user: "match Sale Bill — page through whole
  // vouchers"). Both lists are oldest-first, so First = earliest voucher, Last = most recent.
  const navPostedVouchers = useMemo(
    () => [...allVouchers].filter(v => v.status === 'POSTED')
      .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no),
    [allVouchers]
  );
  // Everything not fully posted (UNPOSTED or PARTIAL), same ordering.
  const navUnpostedVouchers = useMemo(
    () => [...allVouchers].filter(v => v.status !== 'POSTED')
      .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no),
    [allVouchers]
  );
  // RP-01 (changes-14-09-26.md, 2026-09-15): a direct settlement has no voucher_no of its own — it
  // isn't part of the receipt-voucher numbering sequence at all — so it can't be sorted into the
  // SAME numeric order as navPostedVouchers below. CONFIRMED settlements only count
  // as "posted"; DRAFT ones as "unposted" (a settlement has no PARTIAL state — one leg, one status).
  const navPostedSettlements = useMemo(
    () => [...allSettlements].filter(s => s.status === 'CONFIRMED')
      .sort((a, b) => a.settlement_date.localeCompare(b.settlement_date)),
    [allSettlements]
  );
  const navUnpostedSettlements = useMemo(
    () => [...allSettlements].filter(s => s.status !== 'CONFIRMED')
      .sort((a, b) => a.settlement_date.localeCompare(b.settlement_date)),
    [allSettlements]
  );

  // The browse lists — real vouchers only, in the date order above. Deleted numbers are skipped,
  // not browse stops (per the user, 2026-10-06, same as the Journal Voucher).
  //
  // RP-01: settlements are then merge-inserted by date into that already-ordered sequence.
  function insertSettlementsByDate<T extends { voucher_date: string }>(
    base: NavEntry<T>[], settlementsSorted: SettlementRow[],
  ): (NavEntry<T> | { kind: 'settlement'; row: SettlementRow })[] {
    const merged: (NavEntry<T> | { kind: 'settlement'; row: SettlementRow })[] = [];
    let si = 0;
    for (const entry of base) {
      if (entry.kind === 'doc') {
        while (si < settlementsSorted.length && settlementsSorted[si].settlement_date <= entry.row.voucher_date) {
          merged.push({ kind: 'settlement', row: settlementsSorted[si] });
          si++;
        }
      }
      merged.push(entry);
    }
    while (si < settlementsSorted.length) {
      merged.push({ kind: 'settlement', row: settlementsSorted[si] });
      si++;
    }
    return merged;
  }

  const navPostedList = useMemo(
    () => insertSettlementsByDate(
      asNavEntries(navPostedVouchers.map(v => ({ ...v, system_no: v.voucher_no }))),
      navPostedSettlements,
    ),
    [navPostedVouchers, navPostedSettlements],
  );
  const navUnpostedList = useMemo(
    () => insertSettlementsByDate(
      asNavEntries(navUnpostedVouchers.map(v => ({ ...v, system_no: v.voucher_no }))),
      navUnpostedSettlements,
    ),
    [navUnpostedVouchers, navUnpostedSettlements],
  );
  const navList = navFilter === 'posted' ? navPostedList : navUnpostedList;

  // -1 when the voucher on screen isn't in the ACTIVE list (nothing open yet, or it's posted while
  // the dropdown says Unposted and vice versa) — handlers treat that as "start from the beginning".
  // RP-01: a loaded SETTLEMENT has no `voucher` (it isn't one) — found by its own settlement_id in
  // the 'settlement' entries instead.
  const derivedNavIndex = isSettlementDoc
    ? navList.findIndex(e => e.kind === 'settlement' && e.row.settlement_id === receiptId)
    : voucher == null
    ? -1
    : navList.findIndex(e => e.kind === 'doc' && e.row.voucher_id === voucher.voucher_id);
  const navIndex = derivedNavIndex;

  const canNavPrevious = navList.length > 0 && navIndex !== 0;
  const canNavNext = navList.length > 0 && navIndex !== navList.length - 1;


  // Opens whichever VOUCHER sits at `idx` of the active list, with all of its lines — the entries
  // grid below the form is what shows them, which is why the left-hand Pending Posting panel could
  // be dropped entirely (per the user, 2026-08-27).
  const goToNavIndex = (idx: number) => {
    if (idx < 0 || idx >= navList.length) return;
    const entry = navList[idx];
    if (entry.kind === 'settlement') {
      openSettlementInEntry(entry.row.settlement_id);
      return;
    }
    openVoucherInEntry(entry.row.voucher_id);
  };

  // navIndex === -1 (nothing from this list open yet) behaves like First, not a no-op.
  // Toolbar "Find" — jump straight to any voucher (posted or not) by C.Book No, date or remarks,
  // searched client-side over the already-loaded lists since both are in memory for the nav
  // buttons anyway. Added 2026-08-27: the other transaction pages all had a Find and these two
  // did not, which mattered more once the Pending Posting panel (the old way to reach a specific
  // pending voucher by eye) was removed.
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const closeFindVoucher = () => { setIsFindOpen(false); setFindQuery(''); };
  // G-07 (changes-14-09-26.md): Escape closes the topmost dialog.
  useEscapeToClose(isFindOpen, closeFindVoucher);
  // RP-01 (changes-14-09-26.md, 2026-09-15): Find now also searches direct settlements — one
  // unified result shape (`FindResult`) for both, so the list/click-through doesn't need to know
  // which kind it's showing until the user actually picks one.
  interface FindResult {
    key: string;
    kind: 'voucher' | 'settlement';
    id: number;
    label: string;
    date: string;
    amount: number;
    isPosted: boolean;
  }
  const findResults = useMemo<FindResult[]>(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const vouchers: FindResult[] = [...navPostedVouchers, ...navUnpostedVouchers]
      .filter(v =>
        String(v.voucher_no).includes(q) ||
        v.voucher_date.toLowerCase().includes(q) ||
        (v.remarks || '').toLowerCase().includes(q))
      .map(v => ({
        key: `v${v.voucher_id}`, kind: 'voucher', id: v.voucher_id, label: `#${v.voucher_no}`,
        date: v.voucher_date, amount: Number(v.total_amount), isPosted: v.status === 'POSTED',
      }));
    const settlements: FindResult[] = [...navPostedSettlements, ...navUnpostedSettlements]
      .filter(s =>
        String(s.settlement_id).includes(q) ||
        s.settlement_date.toLowerCase().includes(q) ||
        (s.remarks || '').toLowerCase().includes(q) ||
        (s.from_name || '').toLowerCase().includes(q) ||
        (s.to_name || '').toLowerCase().includes(q))
      .map(s => ({
        key: `s${s.settlement_id}`, kind: 'settlement', id: s.settlement_id, label: `Endorsement #${s.settlement_id}`,
        date: s.settlement_date, amount: s.amount, isPosted: s.status === 'CONFIRMED',
      }));
    return [...vouchers, ...settlements].slice(0, 30);
  }, [findQuery, navPostedVouchers, navUnpostedVouchers, navPostedSettlements, navUnpostedSettlements]);

  const handleFindSelect = (result: FindResult) => {
    setIsFindOpen(false);
    setFindQuery('');
    // Point the dropdown at the list this result actually belongs to, so First/Prev./Next/Last
    // keep working relative to where you just landed.
    setNavFilter(result.isPosted ? 'posted' : 'unposted');
    if (result.kind === 'settlement') openSettlementInEntry(result.id);
    else openVoucherInEntry(result.id);
  };

  const handleNavFirst = () => goToNavIndex(0);
  const handleNavLast = () => goToNavIndex(navList.length - 1);
  const handleNavPrevious = () => goToNavIndex(navIndex === -1 ? 0 : navIndex - 1);
  const handleNavNext = () => goToNavIndex(navIndex === -1 ? 0 : navIndex + 1);

  // Switching the Posted/Unposted dropdown (per the user, 2026-08-30):
  // - To Unposted: open the most recently saved unposted/partial voucher (or start a blank new
  //   one if there isn't one), then focus New — Enter on it clicks New and lands on Date.
  // - To Posted: re-fetch and jump straight to the most recently posted voucher for browsing.
  // Queued via useLatestOnly: the page's own auto-open runs this same handler, and a choice made
  // while that is still loading must not be overwritten when it finishes (2026-09-30).
  const filterChanges = useLatestOnly();
  const handleNavFilterChange = (next: 'posted' | 'unposted', opts: { auto?: boolean } = {}) => {
    // The page's own auto-open never overrides a choice the user already made.
    if (opts.auto && filterChanges.hasRun()) return Promise.resolve(undefined);
    setNavFilter(next);
    return filterChanges.run(async () => {
      if (next === 'unposted') {
        // Re-fetch first, like the Posted branch below — reading the list straight out of state
        // meant one posted or deleted since it was last loaded was still in it, so Unposted
        // opened something that is no longer unposted (2026-09-04).
        const freshAll = await refreshAllVouchers();
        const unposted = (freshAll ?? allVouchers).filter(v => v.status !== 'POSTED')
          .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no);
        const latest = unposted[unposted.length - 1];
        if (latest) await openVoucherInEntry(latest.voucher_id);
        else resetToNewVoucher();
        requestAnimationFrame(() => newButtonRef.current?.focus());
      } else {
        const fresh = await refreshAllVouchers();
        const list = [...(fresh ?? allVouchers).filter(v => v.status === 'POSTED')]
          .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no);
        const latest = list[list.length - 1];
        if (latest) await openVoucherInEntry(latest.voucher_id);
      }
    });
  };

  // RJ-03: pull a committed line back into the entry row to correct it. Only while the line itself
  // is unposted — a posted line has ledger entries, and receipts:update rejects it outright.
  const handleEditLine = (line: api.ReceiptVoucherLineRow) => {
    if (line.status !== 'CONFIRMED' && line.settlement_id != null) {
      // An endorsed line: back into the entry row with Endorse ticked, saved via settlements.
      setMode('edit');
      setEditTarget('detail'); // editing an entry unlocks the Detail half only (standard §6)
      setSelectedLineKey(null);
      setDocKind('SETTLEMENT');
      setEntryIsDraft(false);
      setReceiptId(line.settlement_id);
      setReceiptStatus(line.status);
      setBaId(String(line.ba_id));
      setPreviewBaId(line.ba_id);
      setAmount(Number(line.amount));
      setCommission(0);
      setPaymentMode(line.payment_mode || 'CASH');
      setBankId('');
      setDetails('');
      setChequeNo(line.cheque_no || '');
      setChequeDate(toDateInputValue(line.cheque_date));
      setChequeReceivedDate('');
      setRemarks(line.remarks || '');
      setIsEndorsed(true);
      setEndorseToBaId(line.endorse_to_ba_id != null ? String(line.endorse_to_ba_id) : '');
      setErrorMsg('');
      requestAnimationFrame(() => firstEntryFieldRef.current?.focus());
      return;
    }
    if (line.status === 'CONFIRMED' || line.draft_id == null) {
      fail('Unpost this voucher before editing that entry.');
      return;
    }
    setMode('edit');
    setEditTarget('detail'); // editing an entry unlocks the Detail half only (standard §6)
    setSelectedLineKey(null);
    setDocKind('RECEIPT');
    // An unposted line lives in draft_receipts, so the id the entry row carries while editing is a
    // draft_id — handleDone routes on entryIsDraft to know which table to write back to.
    setEntryIsDraft(true);
    setReceiptId(line.draft_id);
    setReceiptStatus(line.status);
    setBaId(String(line.ba_id));
    setPreviewBaId(line.ba_id);
    setAmount(Number(line.amount));
    setCommission(Number(line.commission) || 0);
    setPaymentMode(line.payment_mode);
    // online_ba_id when present; otherwise a pre-migration-028 row, whose bank_id must be
    // mapped through to that bank's linked business account (bank_accounts.ba_id) — the picker
    // is keyed by ba_id now, and posting resolved such rows to this same account anyway.
    setBankId(
      line.online_ba_id != null
        ? String(line.online_ba_id)
        : (line.bank_id != null
            ? String(banks.find(b => b.bank_id === line.bank_id)?.ba_id ?? '')
            : '')
    );
    setDetails(line.details || '');
    setChequeNo(line.cheque_no || '');
    setChequeDate(toDateInputValue(line.cheque_date));
    setChequeReceivedDate(toDateInputValue(line.cheque_received_date));
    setRemarks(line.remarks || '');
    setIsEndorsed(false);
    setErrorMsg('');
    requestAnimationFrame(() => firstEntryFieldRef.current?.focus());
  };

  // Receipts are created DRAFT; only post() writes ledger_entries, so until this runs the receipt
  // has no effect on any balance or report. This page had no way to call it at all — receipts:post
  // and receipts:unpost existed on the backend and in lib/api.ts but nothing on screen invoked them,
  // so every receipt entered here stayed an invisible DRAFT forever (the seeded ones are CONFIRMED
  // only because dev-sample-data.js calls the service directly).
  const handlePost = async () => {
    if (receiptId == null) return;
    const res = docKind === 'SETTLEMENT'
      ? await api.settlements.post(receiptId)
      : await api.receipts.post(receiptId);
    if (!res.ok) { fail('Failed to post: ' + res.error.message); return; }
    setReceiptStatus(res.data.status);
    flash(docKind === 'SETTLEMENT' ? 'Endorsement posted — both ledgers updated.' : 'Receipt posted successfully.');
    setBalanceRefreshKey(k => k + 1);
    if (docKind === 'SETTLEMENT') refreshAllSettlements(); // RP-01: moves it from Unposted to Posted in the nav list
  };

  // unpost() can reject with CHEQUE_IN_USE when the receipt's cheque has already been endorsed or
  // deposited; that error surfaces as-is in the banner rather than hiding the button, same as the
  // equivalent on ExpensesPage.
  const handleUnpost = async () => {
    if (receiptId == null) return;
    const res = docKind === 'SETTLEMENT'
      ? await api.settlements.unpost(receiptId)
      : await api.receipts.unconfirm(receiptId);
    if (!res.ok) { fail('Failed to unpost: ' + res.error.message); return; }
    // unconfirm() resolves the NEW draft, so the entry row has to re-point at the draft id space.
    if (docKind !== 'SETTLEMENT' && 'draft_id' in res.data) {
      setReceiptId(res.data.draft_id);
      setEntryIsDraft(true);
      setReceiptStatus('DRAFT');
    } else {
      setReceiptStatus((res.data as { status: 'CONFIRMED' | 'DRAFT' }).status);
    }
    flash(docKind === 'SETTLEMENT' ? 'Endorsement unposted.' : 'Receipt unposted successfully.');
    setBalanceRefreshKey(k => k + 1);
    if (docKind === 'SETTLEMENT') refreshAllSettlements(); // RP-01: moves it from Posted to Unposted in the nav list
  };

  // ── draftReceipts (server-side, CASH/ONLINE only) ──
  /*
  const handleSaveDraft = async () => {
    ...
  };
  */



  // Pending Posting panel (below, left sidebar) — same layout as PurchasePage, but listing
  // VOUCHERS, not individual receipts: corrected per the user (2026-08-26) — a voucher is posted
  // or unposted as a WHOLE, not one specific receipt independently of the others in it. Post one
  // specific voucher, delete one (password-gated, whole voucher — only while entirely UNPOSTED),
  // or Post All. No confirmAll()-equivalent exists for whole vouchers on the backend — Post All
  // here is a client-side loop over receiptVouchers.post(), one voucher at a time, collecting the
  // same posted/failed shape PurchasePage's real confirmAll() result carries.
  // Opens a voucher straight into the read-only view on the Receipt Entry tab (its own lines +
  // totals below) — same shape as PurchasePage's loadPurchaseRow. Editing a specific receipt
  // inside it is still its own deliberate action via the grid's own Edit icon. Used by the Pending
  // Posting sidebar (clicking a row) AND by the Weekly/Monthly/Overall records tabs after
  // unposting a voucher there (see onVoucherUnposted below) — pressing Unpost on a records page
  // now lands you back on Receipt Entry with that voucher on screen, per the user (2026-08-26),
  // instead of leaving you on the records list where the just-unposted voucher no longer belongs.
  const openVoucherInEntry = async (voucherId: number) => {
    const res = await api.receiptVouchers.get(voucherId);
    if (!res.ok) { fail('Failed to load voucher: ' + res.error.message); return; }
    handleNew(); // resets every entry field AND the date — do this first, then override below
    setVoucher(res.data);
    setVoucherResult(null);
    setDate(res.data.voucher_date);
    setMode('view');
    setEditTarget(null);
  };

  // RP-01 (changes-14-09-26.md, 2026-09-15): a direct settlement made from this page has no
  // voucher_id/receipt lines — it's a standalone `dbo.settlements` row — so it can't go through
  // openVoucherInEntry above. This is its own-document equivalent, mirroring the exact fields
  // handleSaveSettlement already sets right after CREATING one, so an already-posted settlement
  // reopens looking identical to one just saved.
  const openSettlementInEntry = async (settlementId: number) => {
    const res = await api.settlements.get(settlementId);
    if (!res.ok) { fail('Failed to load settlement: ' + res.error.message); return; }
    const s = res.data;
    handleNew();
    setVoucher(null);
    setVoucherResult(null);
    setDate(s.settlement_date);
    setBaId(String(s.from_ba_id));
    setIsEndorsed(true);
    setEndorseToBaId(String(s.to_ba_id));
    setAmount(s.amount);
    setPaymentMode(s.payment_mode || 'CASH');
    setChequeNo(s.cheque_no || '');
    setChequeDate(s.cheque_date || '');
    setRemarks(s.remarks || '');
    setDocKind('SETTLEMENT');
    setReceiptId(s.settlement_id);
    setReceiptStatus(s.status);
    setMode('view');
    setEditTarget(null);
  };

  // Declared after openVoucherInEntry, which it calls through handleNavFilterChange:
  // placing it earlier makes the React Compiler bail out ("accessed before it is
  // declared") even though the effect only ever runs after mount.
  // Landing on the page with nothing in progress: the Posted/Unposted dropdown already reads
  // Unposted, so open the newest unposted voucher and park focus on New, exactly as picking
  // Unposted from the dropdown does (per the user, 2026-09-04). Skipped when a draft was
  // restored — that is real in-progress work and must not be overwritten. Runs once; the ref
  // keeps a later state change from re-opening a record over whatever is being typed by then.
  // Per the user, 2026-09-16 (corrected same day — the first version also revealed the preview
  // after G-06's own automatic reset-to-blank, which the user does not consider a "New" press):
  // the System No. preview must not appear until the toolbar's own New Voucher button is
  // deliberately clicked — a restored in-progress draft still counts (same as `hasPageDraftAtMount`
  // already distinguishes elsewhere), but every other path that resets to blank (G-06's auto-open,
  // Post/Post All's "ready for the next one", the Unposted dropdown's own empty-list fallback,
  // loading a specific voucher/settlement, etc.) must leave it blank. `handleNew()` itself always
  // resets this to false; only the New Voucher button's own onClick sets it true, right after
  // calling `startNewVoucher()` (which itself calls `handleNew()`).
  // (hasClickedNew/hasPageDraftAtMount come from useNewDocGate, declared right after `mode`.)
  //
  // ONE opening step (2026-12-16). It used to be two effects running side by side — this one and a
  // separate "re-fetch openVoucherId" — and whichever answer came back last won, so the page could
  // land on a voucher the dropdown didn't describe. The remembered voucher now comes back only with
  // genuine unsaved typing for it, and only while it is still unposted: a posted (or deleted) one is
  // dropped, and the page opens by the normal rule — newest unposted, else a blank form with no No.
  // (the client found a posted voucher, and an old voucher under a newer date, left on screen).
  const didAutoOpenRef = useRef(false);
  useEffect(() => {
    if (didAutoOpenRef.current) return;
    didAutoOpenRef.current = true;
    (async () => {
      if (hasPageDraftAtMount) {
        if (openVoucherId == null) return; // typing on a voucher not created yet — keep it as it is
        const res = await api.receiptVouchers.get(openVoucherId);
        if (res.ok && res.data.status !== 'POSTED') { setVoucher(res.data); return; }
      }
      await handleNavFilterChange('unposted', { auto: true });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Passed down to the records tabs: unposting a voucher there switches back to Receipt Entry and
  // loads that same voucher on screen.
  const handleVoucherUnpostedElsewhere = async (voucherId: number) => {
    setActiveTab('entry');
    await openVoucherInEntry(voucherId);
    await refreshAllVouchers();
  };

  // RP-01 (changes-14-09-26.md, 2026-09-15): the settlement equivalent — the Weekly/Monthly/
  // Overall Records tabs now list direct settlements alongside receipt vouchers, and Unposting one
  // there lands back here the same way a voucher's Unpost already does.
  const handleSettlementUnpostedElsewhere = async (settlementId: number) => {
    setActiveTab('entry');
    await openSettlementInEntry(settlementId);
    await refreshAllSettlements();
  };

  const [postAllVouchersBusy, setPostAllVouchersBusy] = useState(false);
  const [postAllVouchersResult, setPostAllVouchersResult] = useState<{
    posted: { voucher_id: number }[];
    failed: { voucher_id: number; message: string }[];
    attempted: number;
  } | null>(null);

  const handlePostAllVouchers = async () => {
    setPostAllVouchersBusy(true);
    setPostAllVouchersResult(null);
    const posted: { voucher_id: number }[] = [];
    const failed: { voucher_id: number; message: string }[] = [];
    for (const v of navUnpostedVouchers) {
      const res = await api.receiptVouchers.post(v.voucher_id);
      if (res.ok) posted.push({ voucher_id: v.voucher_id });
      else failed.push({ voucher_id: v.voucher_id, message: res.error.message });
    }
    setPostAllVouchersBusy(false);
    setPostAllVouchersResult({ posted, failed, attempted: navUnpostedVouchers.length });
    refreshAllVouchers();
    setBalanceRefreshKey(k => k + 1);
    if (failed.length === 0) {
      flash(`${posted.length} voucher(s) posted.`);
      // Everything posted — the voucher that was on screen is now POSTED and can take no further
      // entries, so leaving it up is a dead end. Start a fresh one ready for the next run,
      // keeping the date being worked on. Matches every other entry page's Post All (per the
      // user, 2026-09-04). A partial run keeps the voucher up: the failures still need looking at.
      const workingDate = date;
      resetToNewVoucher();
      setDate(workingDate);
    } else if (voucher && posted.some(p => p.voucher_id === voucher.voucher_id)) {
      await refreshVoucher(voucher.voucher_id);
    }
  };

  // Deletes the voucher currently on screen (password-gated via the shared PasswordPromptModal).
  // Was a per-row button in the removed Pending Posting panel; it's a toolbar action now, so it
  // targets the open voucher rather than an arbitrary one from a list. Backend rejects deleting a
  // PARTIAL voucher (some lines already posted), which is why the button below requires UNPOSTED.
  // True while a committed line is pulled into the entry strip — i.e. a row is selected.

  // Toolbar Delete targets the SELECTED ENTRY when a row is selected, and the whole voucher
  // otherwise — the same rule Purchase/Sale Bill/Stock Voucher already follow, brought here so the
  // toolbar means the same thing on every voucher page (per the user, 2026-09-01).
  //
  // Both paths still go through the password prompt: deleting one line of a voucher is no less
  // irreversible than deleting the voucher, and the prompt is what names which of the two is about
  // to happen.
  // Toolbar Delete ALWAYS deletes the whole document now (per the user, 2026-09-20: a new user
  // could not know a row had to be deselected first). Deleting a single row is the row's own
  // Delete button in the grid — one meaning per button.
  const handleDeleteVoucherClick = () => {
    if (!voucher) return;
    setDeleteTarget({ kind: 'voucher', id: voucher.voucher_id, amount: Number(voucher.total_amount) });
  };

  // Sub-tab switcher — lives in the top header bar next to the page title (AppLayout's
  // headerAction slot), same treatment as Sale Bill/Sale Return, so the content below the Quick
  // Menu bar starts immediately instead of losing a row's height to a tab bar first.
  const tabBar = (
    <div className="flex flex-wrap gap-1.5" data-no-print>
      <button
        draggable={true}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ page: 'receipts-jamma', tab: 'entry', label: 'Receipt Entry' }));
        }}
        onClick={() => setActiveTab('entry')}
        title="Drag tab to Quick Access Menu Bar to pin"
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all cursor-grab active:cursor-grabbing ${
          activeTab === 'entry'
            ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
            : 'bg-white border border-slate-200 text-[#111c2a] hover:bg-slate-50'
        }`}
      >
        Receipt Entry
      </button>
      <button
        draggable={true}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ page: 'receipts-jamma', tab: 'weekly', label: 'Weekly Records' }));
        }}
        onClick={() => setActiveTab('weekly')}
        title="Drag tab to Quick Access Menu Bar to pin"
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all cursor-grab active:cursor-grabbing ${
          activeTab === 'weekly'
            ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
            : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
        }`}
      >
        Weekly Records
      </button>
      <button
        draggable={true}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ page: 'receipts-jamma', tab: 'monthly', label: 'Monthly Records' }));
        }}
        onClick={() => setActiveTab('monthly')}
        title="Drag tab to Quick Access Menu Bar to pin"
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all cursor-grab active:cursor-grabbing ${
          activeTab === 'monthly'
            ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
            : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
        }`}
      >
        Monthly Records
      </button>
      <button
        draggable={true}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', JSON.stringify({ page: 'receipts-jamma', tab: 'overall', label: 'Overall Records' }));
        }}
        onClick={() => setActiveTab('overall')}
        title="Drag tab to Quick Access Menu Bar to pin"
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all cursor-grab active:cursor-grabbing ${
          activeTab === 'overall'
            ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
            : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
        }`}
      >
        Overall Records
      </button>
    </div>
  );

  // G-04 (changes-14-09-26.md, 2026-09-15): the entry card fills whatever vertical space is left
  // in the viewport below it (mirrors SaleBillPage/JournalVoucherPage) — the entries table
  // (flex-1 inside it) grows into that space and the outer app window never scrolls, only the
  // table does. Measured via getBoundingClientRect rather than a CSS calc() of fixed chrome
  // heights, since the banners/tab bar above this card change height dynamically.
  const entryCardRef = useRef<HTMLDivElement>(null);
  const [entryCardHeight, setEntryCardHeight] = useState<number | null>(null);
  useEffect(() => {
    function recompute() {
      const el = entryCardRef.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      // AppLayout's <main> (the only scroll container in the app) adds 32px of its own
      // padding-bottom below whatever height we claim here.
      setEntryCardHeight(Math.max(320, window.innerHeight - top - 32));
    }
    recompute();
    window.addEventListener('resize', recompute);
    return () => window.removeEventListener('resize', recompute);
  }, [activeTab, mode, lookupError, errorMsg, successMsg]);

  return (
    <AppLayout pageTitle="Receipts / Jamma Entry" subTabTitle={RECEIPT_TAB_LABELS[activeTab]} subTabId={activeTab} headerAction={tabBar}>
      <div className="mx-auto" style={{ maxWidth: 1200 }}>

        {/* Tab Content */}
        {activeTab === 'weekly' && <WeeklyReceiptsTab onVoucherUnposted={handleVoucherUnpostedElsewhere} onSettlementUnposted={handleSettlementUnpostedElsewhere} />}
        {activeTab === 'monthly' && <MonthlyReceiptsTab onVoucherUnposted={handleVoucherUnpostedElsewhere} onSettlementUnposted={handleSettlementUnpostedElsewhere} />}
        {activeTab === 'overall' && <OverallReceiptsTab onVoucherUnposted={handleVoucherUnpostedElsewhere} onSettlementUnposted={handleSettlementUnpostedElsewhere} />}

        {activeTab === 'entry' && (
          <div className="max-w-5xl mx-auto animate-fadeIn" {...autoEditScope}>

            {/* Master/Detail edit-scope — two bare radios on the LEFT SIDE of the page, outside
                the toolbar row (per the user, 2026-08-31; the card box around them was dropped
                2026-09-03, they keep that column's old width so the centre card doesn't move).
                Whichever radio is
                selected decides what becomes editable while an existing draft line is pulled
                back into the strip: Master unlocks only the header (Date/Remarks), Detail
                unlocks only the entry strip and the entries table's Edit/Delete — see
                masterFieldsLocked/detailFieldsLocked above. Both radios stay enabled always;
                they only have any effect once mode is 'edit'. */}
            <div className="relative">

            {/* The left-hand "Pending Posting" panel that used to live here (a floating list
                of every not-yet-posted voucher, with its own Post All / per-voucher Post and
                Delete) was removed 2026-08-27 at the user's request: Receipts should read like
                Sale Bill, where a voucher and its entries live in the main area rather than as
                cards off to one side. Reaching another pending voucher is now the toolbar's
                First/Prev./Next/Last, with the Posted/Unposted dropdown choosing which list —
                and "Post All" moved into that same toolbar. */}

            {/* Banner Alerts */}
            {/* Floated into the right-hand gutter rather than rendered here, so a message never
                pushes the toolbar and card down under the cursor (per the user, 2026-08-31).
                lookupError and errorMsg share the error slot — a page-load failure and an action
                failure are never usefully on screen at once, and lookupError wins because nothing
                else will work until the lookups load. */}
            <PageToasts
              error={lookupError || errorMsg}
              success={successMsg}
              onDismissError={() => { setLookupError(''); setErrorMsg(''); }}
              onDismissSuccess={() => setSuccessMsg('')}
            />

            {/* RJ-03: Toolbar — every action for the voucher on screen (Done, Post/Un Post, New
                Voucher, the endorsement's own Post/Unpost, and record navigation) lives in one
                dedicated bar above the card. Restyled per frontend/pages_design.md §1: small
                square icon-over-label buttons instead of pill-shaped colored ones, matching
                Purchase/Purchase Return. "Done" submits the form below via the form="" attribute
                since the button itself now sits outside the <form> tag. */}
            <div className="flex items-center flex-nowrap overflow-x-auto justify-between gap-2 mb-1 p-1.5 rounded-xl border" style={{ background: '#ffffff', borderColor: 'var(--border-color)' }} data-no-print>
          <DocumentToolbar
            newAction={{ onClick: () => { startNewVoucher(); markNewClicked(); }, title: 'New Voucher', ref: newButtonRef }}
            remove={{
              onClick: () => {
                if (isSettlementDoc) { setDeleteTarget({ kind: 'settlement', id: receiptId!, amount }); return; }
                handleDeleteVoucherClick();
              },
              // A posted settlement must be unposted first, same as a voucher; only a DRAFT one deletes.
              disabled: isSettlementDoc
                ? isPosted
                : (!voucher || voucher.status !== 'UNPOSTED'),
              title: isSettlementDoc
                ? 'Delete this endorsement'
                : 'Delete this whole voucher — every entry on it goes too (asks for your password)',
            }}
            editRow={{
              onClick: () => {
                const line = voucherLines.find(l => lineKey(l) === selectedLineKey);
                if (line) handleEditLine(line);
              },
              disabled: !voucher || voucher.status === 'POSTED' || selectedLineKey == null,
              title: 'Edit the selected entry',
            }}
            edit={{
              // Master unlocks the header only; Detail edits the selected entry, same job as Edit
              // Row and the row's ✏. Live while editing — the only way to move the unlock (§6).
              onClick: () => {
                // A standalone endorsement has no header/entry split — Edit unlocks its fields
                // (the entry strip) for an update, which handleDone routes to settlements.update.
                if (isSettlementDoc) {
                  setMode('edit');
                  setEditTarget('detail');
                  requestAnimationFrame(() => firstEntryFieldRef.current?.focus());
                  return;
                }
                if (!voucher || voucher.status === 'POSTED') return;
                if (editScope === 'detail') {
                  const line = voucherLines.find(l => lineKey(l) === selectedLineKey);
                  if (!line) { fail('Click the entry you want to edit first, then press Edit.'); return; }
                  handleEditLine(line);
                  return;
                }
                setMode('edit');
                setEditTarget('master');
                setDate(voucher.voucher_date);
                setVoucherRemarks(voucher.remarks ?? '');
                requestAnimationFrame(() => firstFieldRef.current?.focus());
              },
              disabled: isSettlementDoc
                ? (!isViewMode || isPosted)
                : (!voucher || voucher.status === 'POSTED'),
              title: editScope === 'detail' ? 'Edit the selected entry' : 'Edit the header fields',
            }}
            save={{ submit: true, form: 'receipt-entry-form', disabled: !canSaveEntry, title: 'Save this entry into the voucher' }}
            done={{ onClick: handleFinish, disabled: isHeaderEditing || isSettlementDoc ? !canSaveEntry : isViewMode || awaitingNew, title: isHeaderEditing ? 'Update Voucher Header' : 'Done — finish this voucher, then Post it' }}
            // Cancel drops the unsaved correction and reloads the saved document, read-only (§6).
            cancel={{
              onClick: async () => {
                if (isSettlementDoc && receiptId != null) await openSettlementInEntry(receiptId);
                else if (voucher) await openVoucherInEntry(voucher.voucher_id);
                else clearEntryRow();
              },
              disabled: mode !== 'edit',
              title: 'Cancel Edit',
            }}
            first={{ onClick: handleNavFirst, disabled: navList.length === 0 }}
            prev={{ onClick: handleNavPrevious, disabled: !canNavPrevious, title: 'Previous' }}
            next={{ onClick: handleNavNext, disabled: !canNavNext }}
            last={{ onClick: handleNavLast, disabled: navList.length === 0 }}
            // Post, Un Post, Print, PDF and Excel act on the SAVED voucher, read-only — exactly the JV's
            // rule (per the user, 2026-11-13). After the last entry, Done makes the voucher
            // read-only (handleFinish, throwing away anything still in the entry row), then Post.
            print={{ onClick: () => window.print(), disabled: !isViewMode || !voucher }}
            find={{ onClick: () => setIsFindOpen(true) }}
            unpost={{
              onClick: () => { if (isSettlementDoc) { handleUnpost(); return; } handleUnpostVoucher(); },
              disabled: isSettlementDoc
                ? (!isViewMode || !isPosted)
                : (!isViewMode || !voucher || voucherLines.length === 0 || voucher.status === 'UNPOSTED' || voucherBusy),
              title: isSettlementDoc ? 'Un Post Endorsement' : 'Unpost Voucher',
            }}
            post={{
              onClick: async () => { if (isSettlementDoc) { await handlePost(); return; } await handlePostVoucher(); focusNewButton(); },
              disabled: isSettlementDoc
                ? (!isViewMode || isPosted)
                : (!isViewMode || !voucher || voucherLines.length === 0 || voucher.status === 'POSTED' || voucherBusy),
              title: isSettlementDoc ? 'Post Endorsement' : 'Post Voucher',
            }}
            exit={{ onClick: async () => { if (!(await api.closeThisWindow())) dispatch({ type: 'NAVIGATE', page: 'home' }); } }}
            saveAndPost={{ disabled: true, title: 'Not used here — each entry is saved as you add it; press Post when the voucher is complete' }}
            postAll={{ onClick: async () => { await handlePostAllVouchers(); focusNewButton(); }, disabled: navUnpostedVouchers.length === 0 || postAllVouchersBusy || navFilter === 'posted', title: `Post All (${navUnpostedVouchers.length})` }}
            pdf={{ onClick: () => window.print(), disabled: !isViewMode || !voucher, title: 'Export PDF — choose "Save as PDF" in the print dialog' }}
            excel={{
              onClick: () => exportRowsToExcel(
                `receipts-voucher-${voucher?.voucher_no ?? ''}`,
                ['Account', 'Details', 'Amount'],
                voucherLines.map(l => [l.account_name ?? '', l.details ?? '', Number(l.amount)]),
              ),
              disabled: !isViewMode || !voucher || voucherLines.length === 0,
              title: 'Export Excel',
            }}
          >
            {/* The endorsement's Post/Un Post used to be separate buttons here — removed 2026-09-26.
                The standard Post/Un Post above now route to handlePost/handleUnpost for a settlement
                (isSettlementDoc), so there is one Post button that always does the right thing
                instead of a dead standard one plus a separate working one. */}
          </DocumentToolbar>

              {/* Posted/Unposted — picks which list Previous/Next/First/Last page through. Unposted
                  (default) = add/post new vouchers; Posted = browse already-posted ones (per the
                  user, 2026-08-30). */}
              <select
                value={navFilter}
                onChange={e => handleNavFilterChange(e.target.value as 'posted' | 'unposted')}
                className="soleria-input soleria-input-compact cursor-pointer font-semibold"
                style={{ width: 'auto' }}
                title="Which vouchers First/Prev./Next/Last page through: posted ones, or those still awaiting posting."
              >
                <option value="unposted">Unposted ({navUnpostedVouchers.length})</option>
                <option value="posted">Posted ({navPostedVouchers.length})</option>
              </select>

              {/* Post All's outcome. Stays until dismissed — a run can post 8 of 10, and the two
                  that failed are the whole point of the message. Previously lived in the removed
                  Pending Posting panel. */}
              {postAllVouchersResult && (
                <div className="w-full mt-2 pt-2 border-t text-xs" style={{ borderColor: 'var(--border-color)' }}>
                  <p className="font-semibold text-slate-700">
                    {postAllVouchersResult.posted.length} of {postAllVouchersResult.attempted} posted
                    {postAllVouchersResult.failed.length > 0 && ` · ${postAllVouchersResult.failed.length} failed`}
                    <button
                      type="button"
                      onClick={() => setPostAllVouchersResult(null)}
                      className="ml-2 text-slate-500 hover:text-slate-700 font-semibold"
                    >
                      Dismiss
                    </button>
                  </p>
                  {postAllVouchersResult.failed.length > 0 && (
                    <ul className="mt-1 space-y-0.5">
                      {postAllVouchersResult.failed.map(f => (
                        <li key={f.voucher_id} className="text-rose-700">
                          <span className="font-mono font-semibold">#{f.voucher_id}</span>{' — '}{f.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {/* Master/Detail edit-scope — which half of the voucher the toolbar's Edit button
                unlocks. Centred directly under the toolbar rather than in a left-hand column,
                matching every other entry page (per the user, 2026-09-04). */}
            <EditScopeRadios name="receipt-edit-scope" value={editScope} onChange={setEditScope} />

            {/* Status badges only. The old "Receipt Voucher — C.Book No N" / "New Receipt
                Voucher" heading that sat here was removed (per the user, 2026-08-31): it pushed
                the entry card away from the toolbar, and the number it showed is already the
                C.Book No field in row 1. The badges move up into this thin strip so the toolbar
                and the entry card read as one joined block, exactly like Sale Bill. */}
            {(voucher || (mode === 'edit' && receiptId != null && docKind === 'RECEIPT') || (docKind === 'SETTLEMENT' && receiptId != null)) && (
              <div className="flex flex-wrap items-center gap-2 mb-1 px-1" data-no-print>
                {voucher && (
                  voucher.status === 'POSTED' ? (
                    <span className="px-2 py-0.5 rounded text-xs font-semibold bg-emerald-100 text-emerald-800">
                      Posted
                    </span>
                  ) : voucher.status === 'PARTIAL' ? (
                    <span
                      className="px-2 py-0.5 rounded text-xs font-semibold bg-orange-100 text-orange-900"
                      title="Some entries on this voucher are in the ledger and some are not — post it again to finish, or unpost to back it all out."
                    >
                      Partly Posted
                    </span>
                  ) : (
                    <span
                      className="px-2 py-0.5 rounded text-xs font-semibold bg-amber-100 text-amber-900"
                      title="Saved but not yet in the ledger — Post it to affect any balance or report."
                    >
                      Not Posted
                    </span>
                  )
                )}
                {mode === 'edit' && receiptId != null && docKind === 'RECEIPT' && (
                  <span className="px-2 py-0.5 rounded text-xs font-semibold bg-sky-100 text-sky-800">
                    Editing entry #{receiptId}
                  </span>
                )}
                {/* An endorsement is not a voucher line — it lives in dbo.settlements, has no
                    cash/bank leg and no voucher_id — so it keeps its own document-level badge. */}
                {isSettlementDoc && (
                  <span className="px-2 py-0.5 rounded text-xs font-semibold bg-violet-100 text-violet-800">
                    Endorsement #{receiptId} · {isPosted ? 'Posted' : 'Not Posted'}
                  </span>
                )}
                {mode === 'edit' && receiptId != null && docKind === 'SETTLEMENT' && voucher && (
                  <span className="px-2 py-0.5 rounded text-xs font-semibold bg-violet-100 text-violet-800">
                    Editing endorsed entry
                  </span>
                )}
              </div>
            )}

            {/* RJ-03: Entry Form Card — the head of a VOUCHER, not a single receipt. Post and
                Unpost act on the whole voucher; the per-line status badge lives in the grid.
                Padding matched to Sale Bill's own card (p-3/md:p-4, not p-6/md:p-8) — the user's
                standing "keep it compact as the sale bill" rule. */}
            <div
              ref={entryCardRef}
              className="card-white p-3 md:p-4 bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col"
              data-no-print
              data-edit-scope="detail"
              style={{ position: 'relative', height: entryCardHeight ?? undefined }}
            >

              {/* RJ-03: submitting the form is "Done" — it commits the entry row as a line of the
                  voucher and re-arms for the next one. G-01's Enter-on-last-field rule fires the
                  form's submit button, so Enter through the row ends in Done with no mouse.

                  Layout is one CSS grid for ALL rows, rebuilt to ref-pics/batch2/receipt jamma.png
                  (per the user, 2026-08-31). Same technique as SaleBillPage's master section: a
                  single shared column template with explicit `gridArea` placement, so every box
                  starts and ends on the same vertical lines down the whole form — that alignment
                  is the entire reason this is one grid rather than a stack of independent rows.

                  The template is a 105px inline-label column + 12 equal units, and the ref pic's
                  own box widths land on exact unit boundaries:
                    row 1  Date (label+2u) · C.Book No (2u) · Remarks (8u)
                    row 2  A/C Code (2u) · Account name (8u) · Balance (2u)
                    row 3  Narration (4u) · Mode (2u) · Cheque No (2u) · Cheque Date (2u) · Amount (2u)
                    row 4  Received Into (4u) · Online Ref. Code (8u)   ← ONLINE only, not in ref pic
                  Row 1 labels sit ABOVE their boxes and rows 2-4 use inline labels, matching the
                  ref pic exactly.

                  Cheque No / Date on Cheque render only for CHEQUE and Received Into / Ref. Code
                  only for ONLINE. They are left as EMPTY grid cells rather than collapsed, so
                  Amount stays pinned to the right-hand column in every mode — the ref pic's own
                  placement — and the boxes never shift under the user as the mode changes.

                  noValidate: without it, the browser's own "Please fill out this field" popup on
                  the required Amount input blocks form submission before handleDone's own checks
                  run (reported by the user, 2026-09-21). All real validation already happens in JS
                  (buildPayload()'s own checks). Enter and Save submit this form; Done does not. */}
              <form
                id="receipt-entry-form" onSubmit={handleDone}
                noValidate
                className="flex flex-col gap-2 shrink-0"
              >
                <div
                  className="grid gap-x-2 gap-y-1.5"
                  style={{
                    gridTemplateColumns: '105px repeat(12, 1fr)',
                    gridTemplateAreas: `
                      "date    date    date    cbook   cbook   remarks remarks remarks remarks remarks remarks remarks remarks"
                      "aclbl   accode  accode  acname  acname  acname  acname  acname  acname  acname  acname  acbal   acbal"
                      "narlbl  narr    narr    narr    narr    mode    mode    chqno   chqno   chqdt   chqdt   amt     amt"
                      "onlbl   rcvinto rcvinto rcvinto rcvinto refcode refcode refcode refcode refcode refcode refcode refcode"
                    `,
                  }}
                >
                  {/* ── Row 1 ── labels above the boxes, per the ref pic. */}

                  {/* MASTER field, per the user (2026-08-26): Date/System Voucher No./Remarks are
                      selected ONCE and locked for the whole voucher until "New Voucher" is
                      pressed — Account/Narration/Payment Mode/Amount/Endorse are the DETAIL,
                      re-entered fresh for every receipt. Locked the moment the voucher exists at
                      all (first Done), not only once posted. */}
                  <div style={{ gridArea: 'date' }} data-edit-scope="master">
                    <label className="block text-[11px] font-semibold uppercase tracking-wider mb-0.5" style={{ color: 'var(--secondary-text)' }}>Date</label>
                    <input
                      ref={firstFieldRef}
                      type="date"
                      value={voucher && !isHeaderEditing ? voucher.voucher_date : date}
                      disabled={masterFieldsLocked}
                      onChange={e => setDate(e.target.value)}
                      className="soleria-input soleria-input-compact font-semibold"
                    />
                  </div>

                  {/* System Voucher No. — the ref pic's "C.Book No". voucher.voucher_no, assigned
                      by the database (MAX+1 over receipt_vouchers), never typed. Every receipt
                      added to this voucher shares this SAME number. Before the first Done creates
                      the voucher it shows nextVoucherNo, a PREVIEW of what will be assigned. */}
                  <div style={{ gridArea: 'cbook' }} data-edit-scope="master">
                    <label className="block text-[11px] font-semibold uppercase tracking-wider mb-0.5" style={{ color: 'var(--secondary-text)' }}>C.Book No</label>
                    <input
                      type="text"
                      value={voucher ? String(voucher.voucher_no) : hasClickedNew ? String(nextVoucherNo) : ''}
                      disabled
                      readOnly
                      className="soleria-input soleria-input-compact bg-slate-100 text-slate-600 font-mono text-center"
                      title={voucher ? undefined : 'Assigned by the system when this voucher is first saved'}
                    />
                  </div>

                  {/* MASTER field — see the Date field's own comment above. */}
                  <div style={{ gridArea: 'remarks' }} data-edit-scope="master">
                    <label className="block text-[11px] font-semibold uppercase tracking-wider mb-0.5" style={{ color: 'var(--secondary-text)' }}>Remarks</label>
                    <input
                      type="text"
                      value={voucher && !isHeaderEditing ? (voucher.remarks ?? '') : voucherRemarks}
                      disabled={masterFieldsLocked}
                      onChange={e => setVoucherRemarks(e.target.value)}
                      placeholder="Applies to the whole voucher"
                      className="soleria-input soleria-input-compact"
                    />
                  </div>

                  {/* ── Row 2 ── A/C Code · Account name · Balance, inline label. */}
                  <label style={{ gridArea: 'aclbl' }} className="self-center text-[11px] font-semibold uppercase tracking-wider" >
                    A/C Code <span className="text-red-500 font-bold">*</span>
                  </label>

                  {/* Read-only — the code follows whichever account the name field selects. */}
                  <div style={{ gridArea: 'accode' }}>
                    <input
                      type="text"
                      value={selectedAccount?.code ?? ''}
                      disabled
                      readOnly
                      className="soleria-input soleria-input-compact bg-slate-100 text-slate-600 font-mono"
                    />
                  </div>

                  {/* The account picker itself. Tinted like the ref pic's own highlighted
                      description box — inline `style`, not a Tailwind colour utility, because
                      `.soleria-input` sets background/border-color as a plain class of equal
                      specificity that lands later in the sheet, so a Tailwind colour class on the
                      same element silently loses to it (verified: computed background stayed
                      #ffffff until this moved inline). Opens a centered SearchModal (pages_design.md §5) rather
                      than SearchableSelect's small anchored panel — Enter/Arrow Up/Down opens it.
                      RJ-03: also the ref target for the post-Done cursor return, being the first
                      field of the entry row. */}
                  <div style={{ gridArea: 'acname' }} className="min-w-0" ref={firstEntryFieldWrapRef}>
                    <div className="relative">
                      <input
                        ref={accountTriggerRef}
                        type="text"
                        data-field-nav="true"
                        disabled={isViewMode || detailFieldsLocked}
                        value={accountSearchText}
                        onChange={e => setAccountSearchText(e.target.value)}
                        onKeyDown={handleAccountTriggerKeyDown}
                        placeholder="Type an account name, or press Enter to search..."
                        className="soleria-input soleria-input-compact pr-8 font-semibold"
                        style={{ background: '#e6fffb', borderColor: '#7fd6cc', color: '#0f4f47' }}
                      />
                      <button
                        type="button"
                        disabled={isViewMode || detailFieldsLocked}
                        onClick={openAccountModal}
                        title="Browse all accounts"
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <ChevronDown size={14} />
                      </button>
                    </div>
                    <SearchModal
                      isOpen={isAccountModalOpen}
                      title="Select Account"
                      options={accountOptions}
                      value={baId}
                      onSelect={handleAccountSelect}
                      onClose={() => { setIsAccountModalOpen(false); setPreviewBaId(null); }}
                      onHighlightChange={val => setPreviewBaId(val ? Number(val) : null)}
                      searchPlaceholder="Search account..."
                      initialSearch={accountModalSeed}
                    />
                  </div>

                  {/* RJ-02: the selected account's live balance, in the ref pic's own right-hand
                      box on this row. Follows the HIGHLIGHTED account while the picker is open,
                      so it updates as the user arrow-keys the list, before committing to one. */}
                  <div style={{ gridArea: 'acbal' }} className="min-w-0">
                    <AccountBalanceTooltip
                      baId={previewBaId ?? (baId ? Number(baId) : null)}
                      refreshKey={balanceRefreshKey}
                      className="w-full justify-end"
                    />
                  </div>

                  {/* ── Row 3 ── Narration · Mode · Cheque No · Date on Cheque · Amount. */}
                  <label style={{ gridArea: 'narlbl' }} className="self-center text-[11px] font-semibold uppercase tracking-wider">
                    Narration
                  </label>
                  <div style={{ gridArea: 'narr' }}>
                    <input
                      type="text"
                      value={remarks}
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => setRemarks(e.target.value)}
                      placeholder="Enter narration..."
                      className="soleria-input soleria-input-compact"
                    />
                  </div>

                  {/* Payment mode is a real <select> now (per the user, 2026-08-31), not the old
                      three-button toggle — the ref pic shows a dropdown, and a native select also
                      gives G-01's Enter-walk a field it already recognizes for free. The letter
                      keys the user asked for are handled explicitly rather than left to the
                      browser's type-ahead: C moves Cash→Cheque (and back), O jumps to Online.
                      Both Cash and Cheque start with C, so a bare "first letter wins" rule could
                      never reach Cheque — hence the toggle. */}
                  <div style={{ gridArea: 'mode' }}>
                    <select
                      value={paymentMode}
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => selectPaymentMode(e.target.value as typeof PAYMENT_MODES[number])}
                      onKeyDown={handlePaymentModeKeyDown}
                      className="soleria-input soleria-input-compact cursor-pointer font-semibold"
                    >
                      {PAYMENT_MODES.map(pm => (
                        <option key={pm} value={pm}>{PAYMENT_MODE_LABELS[pm]}</option>
                      ))}
                    </select>
                  </div>

                  {/* CHEQUE only — skipped entirely in any other mode, leaving the cell empty so
                      Amount keeps its ref-pic position on the right. */}
                  {paymentMode === 'CHEQUE' && (
                    <div style={{ gridArea: 'chqno' }}>
                      <input
                        type="text"
                        value={chequeNo}
                        disabled={isViewMode || detailFieldsLocked}
                        onChange={e => setChequeNo(e.target.value)}
                        placeholder="Cheque No."
                        title="Cheque No."
                        className="soleria-input soleria-input-compact font-mono"
                      />
                    </div>
                  )}
                  {paymentMode === 'CHEQUE' && (
                    <div style={{ gridArea: 'chqdt' }}>
                      <input
                        type="date"
                        value={chequeDate}
                        disabled={isViewMode || detailFieldsLocked}
                        onChange={e => setChequeDate(e.target.value)}
                        title="Date on Cheque"
                        className="soleria-input soleria-input-compact"
                      />
                    </div>
                  )}

                  <div style={{ gridArea: 'amt' }}>
                    {/* Required per the client, 2026-09-14 (changes-14-09-26.md RP-02) — zero and
                        blank were already rejected at save time (buildPayload's own `amount <= 0`
                        check); this adds the visible marker matching every other required field's
                        convention. `min={1}` (not the usual `min={0}`) is deliberate: G-02's
                        keyboard focus-trap (`lib/fieldNav.ts#isRequiredAndEmpty`) reads native
                        `ValidityState.valid`, and a typed "0" only fails that check via
                        `rangeUnderflow` — `min={0}` would let it through the trap even though
                        save-time validation still rejects it. */}
                    <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-0.5">
                      Amount <span className="text-red-500 font-bold">*</span>
                    </label>
                    <input
                      type="number"
                      min={1}
                      required
                      value={amount || ''}
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => setAmount(Math.max(0, parseInt(e.target.value) || 0))}
                      placeholder="Amount"
                      title="Amount Received (PKR) — required"
                      className="soleria-input soleria-input-compact font-semibold font-mono text-right"
                    />
                  </div>

                  {/* ── Row 4 ── ONLINE only; not in the ref pic, placed by the user (2026-08-31)
                      on the same column lines as the rows above. Endorsed money never lands in one
                      of our accounts, so there is nothing to receive it into. */}
                  {paymentMode === 'ONLINE' && !isEndorsed && (
                    <label style={{ gridArea: 'onlbl' }} className="self-center text-[11px] font-semibold uppercase tracking-wider leading-tight">
                      Received Into <span className="text-red-500 font-bold">*</span>
                    </label>
                  )}
                  {paymentMode === 'ONLINE' && !isEndorsed && (
                    <div style={{ gridArea: 'rcvinto' }} className="min-w-0">
                      {bankOptions.length === 0 ? (
                        <div className="soleria-input soleria-input-compact text-rose-600 flex items-center font-semibold">
                          No business accounts yet — add one in Setup first
                        </div>
                      ) : (
                        <>
                          <div className="relative">
                            <input
                              ref={bankTriggerRef}
                              type="text"
                              data-field-nav="true"
                              required
                              disabled={isViewMode || detailFieldsLocked}
                              value={bankSearchText}
                              onChange={e => setBankSearchText(e.target.value)}
                              onKeyDown={handleBankTriggerKeyDown}
                              placeholder="Type an account name, or press Enter to search..."
                              className="soleria-input soleria-input-compact pr-8"
                            />
                            <button
                              type="button"
                              disabled={isViewMode || detailFieldsLocked}
                              onClick={openBankModal}
                              title="Browse all accounts"
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              <ChevronDown size={14} />
                            </button>
                          </div>
                          <SearchModal
                            isOpen={isBankModalOpen}
                            title="Received Into"
                            options={bankOptions}
                            value={bankId}
                            onSelect={handleBankSelect}
                            onClose={() => setIsBankModalOpen(false)}
                            searchPlaceholder="Search account..."
                            initialSearch={bankModalSeed}
                          />
                        </>
                      )}
                    </div>
                  )}
                  {paymentMode === 'ONLINE' && (
                    <div style={{ gridArea: 'refcode' }} className="flex items-center gap-2 min-w-0">
                      <label className="shrink-0 text-[11px] font-semibold uppercase tracking-wider">Ref. Code</label>
                      <input
                        type="text"
                        value={details}
                        disabled={isViewMode || detailFieldsLocked}
                        onChange={e => setDetails(e.target.value)}
                        placeholder="e.g. Alfa ref 980124"
                        title="Online Reference Code / Details"
                        className="soleria-input soleria-input-compact"
                      />
                    </div>
                  )}
                </div>

                {/* Fields with no box in the ref pic. Kept below the four ref rows rather than
                    squeezed into them, so rows 1-4 stay exactly as the user specified while none
                    of the existing behaviour is lost — "Drawn On" in particular is still written
                    to receipts.details and re-read when a cheque line is opened for edit, so
                    dropping its input would have made saved data uneditable. Same column template
                    as the rows above, so these still line up with them. */}
                {(paymentMode === 'CHEQUE' || (selectedCustomer && !isEndorsed)) && (
                  <div
                    className="grid gap-x-2 gap-y-1.5 pt-1.5 border-t"
                    style={{
                      borderColor: 'var(--border-table)',
                      gridTemplateColumns: '105px repeat(12, 1fr)',
                      gridTemplateAreas: `
                        "extlbl  extone  extone  extone  exttwo  exttwo  exttwo  exttwo  extthree extthree extthree extthree extthree"
                      `,
                    }}
                  >
                    {paymentMode === 'CHEQUE' && (
                      <>
                        <label style={{ gridArea: 'extlbl' }} className="self-center text-[11px] font-semibold uppercase tracking-wider leading-tight">
                          Recd. Date
                        </label>
                        <div style={{ gridArea: 'extone' }}>
                          <input
                            type="date"
                            value={chequeReceivedDate}
                            disabled={isViewMode || detailFieldsLocked}
                            onChange={e => setChequeReceivedDate(e.target.value)}
                            placeholder={date}
                            title="Cheque Received Date — defaults to the Date above if left blank"
                            className="soleria-input soleria-input-compact"
                          />
                        </div>
                        {/* A received cheque goes into Cheques in Hand, not a bank — the bank is
                            chosen later, when it is deposited — so there is no account to pick
                            here, only the customer's own drawing bank to record. */}
                        <div style={{ gridArea: 'exttwo' }} className="flex items-center gap-2 min-w-0">
                          <label className="shrink-0 text-[11px] font-semibold uppercase tracking-wider">Drawn On</label>
                          <input
                            type="text"
                            value={details}
                            disabled={isViewMode || detailFieldsLocked}
                            onChange={e => setDetails(e.target.value)}
                            placeholder="e.g. MCB Gulberg"
                            title="Drawn On — the customer's own bank. The cheque itself goes into Cheques in Hand until deposited."
                            className="soleria-input soleria-input-compact"
                          />
                        </div>
                      </>
                    )}
                    {/* Commission is payment-time trade discount to a CUSTOMER (§7) — meaningless
                        on money back from a director, employee, vendor or bank. */}
                    {selectedCustomer && !isEndorsed && (
                      <div style={{ gridArea: 'extthree' }} className="flex items-center gap-2 min-w-0">
                        <label className="shrink-0 text-[11px] font-semibold uppercase tracking-wider">Commission</label>
                        <input
                          type="number"
                          min={0}
                          value={commission || ''}
                          disabled={isViewMode || detailFieldsLocked}
                          onChange={e => setCommission(Math.max(0, parseInt(e.target.value) || 0))}
                          placeholder="Optional"
                          className="soleria-input soleria-input-compact font-semibold font-mono text-right"
                        />
                      </div>
                    )}
                  </div>
                )}

                {/* Endorse — the payer settles by paying one of OUR creditors instead of paying
                    us. Available on every payment mode; the mode itself becomes information about
                    how those two transacted, since none of it reaches our accounts. */}
                <div className="rounded-lg border px-2.5 py-1.5" style={{ borderColor: isEndorsed ? 'var(--brand-gold)' : 'var(--border-color)' }}>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isEndorsed}
                      disabled={isViewMode || detailFieldsLocked || (mode === 'edit' && receiptId != null)}
                      onChange={e => { setIsEndorsed(e.target.checked); if (!e.target.checked) setEndorseToBaId(''); }}
                      onKeyDown={handleEndorseCheckboxKeyDown}
                      onFocus={() => setIsEndorseFocused(true)}
                      onBlur={() => setIsEndorseFocused(false)}
                    />
                    <span className="text-[11px] font-bold text-slate-800">
                      Endorse this payment to another account
                    </span>
                    <span className="text-[10px] text-slate-500 leading-tight">
                      They pay someone you owe instead of paying you — nothing enters your cash, bank or cheque drawer.
                    </span>
                    {/* Matches handleEndorseCheckboxKeyDown: plain Enter finishes the receipt
                        (adds it to the voucher); Shift+Enter checks this box instead. Only shown
                        while the checkbox itself has focus. */}
                    {isEndorseFocused && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 border border-blue-200 text-[10px] font-semibold text-blue-700 shrink-0">
                        Shift+Enter to check · Enter adds the receipt
                      </span>
                    )}
                  </label>

                  {isEndorsed && (
                    <div className="mt-1.5 flex items-center gap-2" ref={endorseToWrapRef}>
                      <label className="shrink-0 text-[11px] font-semibold uppercase tracking-wider">
                        Pay To <span className="text-red-500 font-bold">*</span>
                      </label>
                      <div className="flex-1 min-w-0">
                        <SearchableSelect
                          options={businessAccounts.filter(a => String(a.ba_id) !== baId)
                            .map(a => ({
                              value: String(a.ba_id),
                              // searchText excludes the parent chart account name
                              // (changes-14-09-26.md G-09, per the client 2026-09-14).
                              label: `${a.name} (${a.code})${a.ac_name ? ` — ${a.ac_name}` : ''}`,
                              searchText: `${a.name} (${a.code})`,
                            }))}
                          value={endorseToBaId}
                          onChange={setEndorseToBaId}
                          onHighlightChange={val => setPreviewEndorseBaId(val ? Number(val) : null)}
                          placeholder="Search account to pay..."
                          disabled={isViewMode || detailFieldsLocked}
                          required
                        />
                      </div>
                      <AccountBalanceTooltip baId={previewEndorseBaId ?? (endorseToBaId ? Number(endorseToBaId) : null)} refreshKey={balanceRefreshKey} />
                    </div>
                  )}
                </div>

              </form>

              {/* ── RJ-03: the voucher's committed entry lines ──────────────────────────────────
                  Merged back into the SAME card as the entry form, not a separate box below it
                  (per the user, 2026-08-26 — a separate box just ate extra padding/border space
                  for no benefit; this way there's more room to actually show entries). The same
                  grid the client's screen shows, plus the Cheque/Online/Cash/Voucher totals in its
                  own footer, so a voucher can be read back at a glance before posting. Always
                  rendered — even with zero lines — matching Purchase's own articles box, which
                  shows its empty state ("No articles added yet...") rather than disappearing
                  entirely (per the user, 2026-08-26). */}
              <div className="mt-6 pt-5 border-t flex-1 min-h-0 flex flex-col" style={{ borderColor: 'var(--border-color)' }}>
                  <div className="flex items-center justify-between mb-3 shrink-0">
                    <h4 className="font-lora font-semibold text-slate-800">
                      Entries in this Voucher
                      <span className="ml-2 text-xs bg-slate-200 text-slate-600 px-2 py-0.5 rounded-full font-mono font-bold">
                        {voucherLines.length}
                      </span>
                    </h4>
                  </div>

                  {/* G-04: only this table scrolls — everything above (header, entry form) and
                      below (totals footer) stays fixed, per the client's own reference screenshot
                      (2026-09-15). */}
                  <div ref={linesScrollRef} className="overflow-auto flex-1 min-h-0">
                    <table className="w-full text-left border-collapse text-sm">
                      <thead>
                        <tr className="bg-slate-50 border-b text-xs font-semibold uppercase tracking-wider text-slate-500" style={{ borderColor: 'var(--border-color)' }}>
                          {/* G-05 (changes-14-09-26.md, 2026-09-15): narrow gutter for the ▶ row
                              pointer — unlabeled, matching the ref pic (ref-pics/batch2/jv2.0.jpeg). */}
                          <th className="sticky top-0 z-10 bg-slate-50 p-1" style={{ width: '18px' }} />
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5 pl-3">A/C Code</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5">Account Description</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5">Narration</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5">Cheque No</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-center">Type</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-right">Jamma</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-center">Status</th>
                          <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-center" data-no-print>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {voucherLines.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="p-6 text-center text-slate-400 text-sm">
                              No receipts added yet — fill the fields above and press Enter.
                            </td>
                          </tr>
                        ) : voucherLines.map(line => {
                          // "Editing" is the line currently pulled into the entry strip — no second
                          // piece of state to drift out of step with the form. "Selected" is the
                          // row a click picked for Edit/Edit Row (standard §5).
                          const isEndorsedLine = line.settlement_id != null;
                          const rowKey = lineKey(line);
                          const isSelected = rowKey != null && rowKey === selectedLineKey;
                          const isEditing = isEndorsedLine
                            ? mode === 'edit' && docKind === 'SETTLEMENT' && receiptId === line.settlement_id
                            : mode === 'edit' && docKind === 'RECEIPT'
                              && entryIsDraft && line.draft_id != null && receiptId === line.draft_id;
                          return (
                          <tr
                            key={isEndorsedLine ? `settlement_${line.settlement_id}` : (line.receipt_id ?? `draft_${line.draft_id}`)}
                            ref={el => { const k = lineKey(line); if (k != null) rowRefs.current[k] = el; }}
                            // A click only SELECTS the row (what Edit/Edit Row act on next), in every
                            // state, and never loads it for editing (standard §5, superseding
                            // G-08's "no highlight").
                            onClick={() => { if (rowKey != null) setSelectedLineKey(prev => prev === rowKey ? null : rowKey); }}
                            aria-selected={isSelected}
                            title={line.status === 'CONFIRMED' ? 'Unpost this voucher before editing that entry' : undefined}
                            className={`border-b cursor-pointer transition-colors border-l-4 ${
                              isEditing ? 'bg-blue-100 border-l-blue-600'
                                : isSelected ? 'bg-[#B08D57]/15 border-l-[#B08D57]'
                                : 'border-l-transparent hover:bg-slate-50/60'
                            }`}
                            style={{ borderColor: 'var(--border-table)' }}
                          >
                            {/* G-05: a pure position indicator — never a background/highlight, so
                                it can never be confused with G-08's edit highlight above. */}
                            <td className="p-1 text-center text-emerald-600" aria-hidden="true">
                              {lineKey(line) != null && lineKey(line) === lastEnteredLineId && '▶'}
                            </td>
                            <td className="p-2.5 pl-3 font-mono text-xs text-slate-600">{line.account_code || '—'}</td>
                            <td className="p-2.5 font-semibold text-slate-800">
                              {line.account_name}
                              {/* Endorsed: the payer paid this account directly — it never reached
                                  our cash, bank or cheque drawer. Said explicitly on the line. */}
                              {isEndorsedLine && (
                                <div className="mt-0.5 text-[11px] font-semibold text-violet-700">
                                  Endorsed → {line.endorse_to_name}
                                  {line.endorse_bounced_date && (
                                    <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-rose-100 text-rose-700">
                                      {line.endorse_bounce_type === 'RETURNED' ? 'Returned' : 'Bounced'} {formatDate(toDateInputValue(line.endorse_bounced_date))}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="p-2.5 text-slate-600 text-xs">{line.remarks || '—'}</td>
                            <td className="p-2.5 font-mono text-xs text-slate-600">{line.cheque_no || '—'}</td>
                            <td className="p-2.5 text-center text-xs font-semibold text-slate-700">
                              {isEndorsedLine ? (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-violet-100 text-violet-800">
                                  Endorsed{line.payment_mode ? ` · ${line.payment_mode}` : ''}
                                </span>
                              ) : line.payment_mode}
                            </td>
                            <td className="p-2.5 text-right font-mono font-semibold text-slate-900">
                              {formatCurrency(Number(line.amount))}
                            </td>
                            <td className="p-2.5 text-center">
                              {line.status === 'CONFIRMED' ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-100 text-emerald-800">Posted</span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-100 text-amber-900">Pending</span>
                              )}
                            </td>
                            <td className="p-2.5 text-center" data-no-print>
                              <div className="flex items-center justify-center gap-1.5">
                                {/* Both actions are unposted-only. A posted line has ledger entries;
                                    the backend rejects editing or deleting it, so showing the
                                    buttons would only produce an error. */}
                                {line.status === 'DRAFT' && (
                                  // Detail-scope interaction — locked while mid-correction of a
                                  // DIFFERENT line with Master selected (2026-08-31), same
                                  // mirror-image gate as the entry strip fields below.
                                  <RowActions
                                    onEdit={() => handleEditLine(line)}
                                    onDelete={() => {
                                      // The voucher's LAST entry: a voucher can't be empty, so
                                      // this deletes the whole voucher (standard §13).
                                      if (voucher && voucherLines.length === 1) {
                                        setEmptyingViaLastRow(true);
                                        setDeleteTarget({ kind: 'voucher', id: voucher.voucher_id, amount: Number(voucher.total_amount) });
                                        return;
                                      }
                                      setDeleteTarget(isEndorsedLine
                                        ? { kind: 'settlement', id: line.settlement_id as number, amount: Number(line.amount) }
                                        : line.draft_id != null
                                        ? { kind: 'draft', id: line.draft_id, amount: Number(line.amount) }
                                        : { kind: 'receipt', id: line.receipt_id as number, amount: Number(line.amount) });
                                    }}
                                    editTitle="Pull this entry back into the form to correct it"
                                    deleteTitle="Delete this entry (asks for your password)"
                                    editDisabledTitle="Select Detail to edit voucher entries"
                                    deleteDisabledTitle="Select Detail to delete voucher entries"
                                  />
                                )}
                              </div>
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* RJ-03: ref-pic's small boxed totals — Total Cheque/Online/Cash on the bottom
                      right plus a Total Amount field, matching Sale Bill's totals-row style
                      instead of the old inline footer text. */}
                  <div className="flex flex-wrap items-end justify-end gap-3 mt-3 pt-3 border-t shrink-0" style={{ borderColor: 'var(--border-table)' }}>
                    <div className="flex flex-col gap-0.5">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Total Cheque</label>
                      <input type="text" value={formatCurrency(Number(voucher?.total_cheque ?? 0))} disabled className="soleria-input soleria-input-compact bg-gray-100 text-gray-700 text-right font-mono font-semibold" style={{ width: '120px' }} />
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Total Online</label>
                      <input type="text" value={formatCurrency(Number(voucher?.total_online ?? 0))} disabled className="soleria-input soleria-input-compact bg-gray-100 text-gray-700 text-right font-mono font-semibold" style={{ width: '120px' }} />
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Total Cash</label>
                      <input type="text" value={formatCurrency(Number(voucher?.total_cash ?? 0))} disabled className="soleria-input soleria-input-compact bg-gray-100 text-gray-700 text-right font-mono font-semibold" style={{ width: '120px' }} />
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-violet-700">Total Endorsed</label>
                      <input type="text" value={formatCurrency(Number(voucher?.total_endorsed ?? 0))} disabled className="soleria-input soleria-input-compact bg-gray-100 text-gray-700 text-right font-mono font-semibold" style={{ width: '120px' }} />
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Total Amount</label>
                      <input
                        type="text"
                        value={formatCurrency(Number(voucher?.total_amount ?? 0))}
                        disabled
                        className="soleria-input soleria-input-compact text-right font-mono font-bold"
                        // Light bar, not the dark navy fill — matching the same fix applied to
                        // Reports Hub/Wage Run (per the user, 2026-09-03): the gold text is the
                        // established accent for "the important total" elsewhere in the app
                        // (Overall Trial Balance heading, other Grand Total rows), it just needs
                        // a light background instead of dark navy to actually read clearly.
                        style={{ width: '140px', color: 'var(--brand-gold)', background: '#ffffff', borderColor: 'var(--border-color)' }}
                      />
                    </div>
                  </div>

                  {/* Per-line outcome of the last Post/Un Post. Deliberately NOT auto-hidden on a
                      timer like the ordinary banner: a voucher can post 8 of 10 lines, and the two
                      that failed are the entire point of the message. */}
                  {voucherResult && voucherResult.data.failed.length > 0 && (
                    <div className="mt-4 p-3 rounded-lg bg-rose-50 border border-rose-200 shrink-0">
                      <p className="text-xs font-bold text-rose-900">
                        {/* Verb from the action that ran, and "the rest went through" only when
                            some entries actually did — see ExpensesPage for the same fix. */}
                        {voucherResult.data.failed.length} entr{voucherResult.data.failed.length === 1 ? 'y' : 'ies'}
                        {' '}could not be {voucherResult.action === 'post' ? 'posted' : 'unposted'}
                        {(voucherResult.action === 'post'
                          ? voucherResult.data.posted?.length
                          : voucherResult.data.unposted?.length) ? ' — the rest went through' : ''}.
                      </p>
                      <ul className="mt-1.5 space-y-1">
                        {voucherResult.data.failed.map(f => (
                          <li key={`${f.receipt_id ?? ''}-${(f as { settlement_id?: number }).settlement_id ?? ''}-${f.account_name ?? ''}`} className="text-xs text-rose-800">
                            <span className="font-semibold">{f.account_name || `#${f.receipt_id}`}</span>
                            {' '}({formatCurrency(Number(f.amount))}){' — '}{f.message}
                          </li>
                        ))}
                      </ul>
                      <button
                        type="button"
                        onClick={() => setVoucherResult(null)}
                        className="mt-2 text-xs text-slate-500 hover:text-slate-700 font-semibold"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
              </div>
            </div>
            </div>
          </div>
        )}

      </div>

      {olderVoucherCheck.modal}
      <ConfirmModal
        isOpen={duplicateCheque != null}
        title="Cheque already entered"
        body={<>{duplicateCheque?.message}<br /><br /><b>Save it anyway only if this is a different cheque.</b> The same cheque entered twice credits the customer twice.</>}
        confirmLabel="It's a different cheque — save"
        cancelLabel="Cancel"
        busy={duplicateChequeBusy}
        onCancel={() => setDuplicateCheque(null)}
        onConfirm={async () => {
          if (!duplicateCheque) return;
          setDuplicateChequeBusy(true);
          try { await duplicateCheque.confirm(); } finally { setDuplicateChequeBusy(false); setDuplicateCheque(null); }
        }}
      />

      <PasswordPromptModal
        isOpen={deleteTarget != null}
        onClose={() => { setDeleteTarget(null); setEmptyingViaLastRow(false); }}
        onSuccess={handleDeleteConfirmed}
        title="Delete Receipt"
        subtitle={deleteTarget ? (deleteTarget.kind === 'voucher'
          ? emptyingViaLastRow
            ? `That was the voucher's last entry — a voucher can't be empty, so deleting it removes the WHOLE voucher (${formatCurrency(deleteTarget.amount)}). It cannot be undone. Confirm your password.`
            : `This deletes the WHOLE voucher and every entry on it (${formatCurrency(deleteTarget.amount)}) — not a single entry. It cannot be undone. Confirm your password.`
          : `Confirm your password to permanently delete this ${formatCurrency(deleteTarget.amount)} ${deleteTarget.kind === 'settlement' ? 'endorsed' : 'receipt'} entry. This cannot be undone.`) : undefined}
      />

      {/* Find Voucher — jump to any voucher by C.Book No, date or remarks. */}
      {isFindOpen && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center z-50 animate-fadeIn" data-no-print>
          <div className="bg-white rounded-xl shadow-xl border p-6 w-full max-w-lg mx-4 animate-scaleUp max-h-[90vh] overflow-y-auto">
            <h3 className="font-lora font-bold text-lg text-slate-800 mb-4">Find Voucher</h3>
            <input
              type="text"
              value={findQuery}
              onChange={e => setFindQuery(e.target.value)}
              placeholder="C.Book No, date (YYYY-MM-DD) or remarks..."
              className="soleria-input w-full font-semibold mb-3"
              autoFocus
            />
            <ul className="max-h-72 overflow-y-auto border rounded-lg divide-y" style={{ borderColor: 'var(--border-color)' }}>
              {findResults.map(r => (
                <li
                  key={r.key}
                  onClick={() => handleFindSelect(r)}
                  className="px-3 py-2 text-xs cursor-pointer hover:bg-amber-50/60 flex items-center justify-between gap-2"
                >
                  <span className="font-mono font-semibold text-slate-700">{r.label}</span>
                  <span className="text-slate-400 truncate">{formatDate(r.date)} · {formatCurrency(r.amount)}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${r.isPosted ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
                    {r.isPosted ? 'posted' : 'unposted'}
                  </span>
                </li>
              ))}
              {findQuery.trim() && findResults.length === 0 && (
                <li className="px-3 py-3 text-xs text-slate-400 text-center">No matching vouchers.</li>
              )}
            </ul>
            <div className="flex justify-end mt-4">
              <button
                type="button"
                onClick={closeFindVoucher}
                className="px-4 py-2 border rounded-lg text-slate-600 hover:bg-slate-50 transition-colors text-sm font-semibold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </AppLayout>
  );
}
