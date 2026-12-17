import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { formatCurrency, useApp } from '@/context/AppContext';
import { exportRowsToExcel } from '@/lib/export';
import AppLayout from '@/components/AppLayout';
import DocumentToolbar from '@/components/DocumentToolbar';
import RowActions from '@/components/RowActions';
import SearchModal, { unchangedPick } from '@/components/SearchModal';
import * as api from '@/lib/api';
import type {
  VendorRow, BankAccountRow, BusinessAccountRow, ChequeRow, ChequeAllocationRow,
  ExpenseCreateInput, ExpensePaymentMode,
  ExpenseVoucherRow, VoucherActionResult, DeletedNumberRow
} from '@/lib/api';
import { focusNextField } from '@/lib/fieldNav';
import { usePersistentField, useClearPageDraft, useNewDocGate } from '@/hooks/usePersistentField';
import { useBrowseFilterFollowsDocument } from '@/hooks/useBrowseFilterFollowsDocument';
import { useOlderVoucherCheck, localToday } from '@/hooks/useOlderVoucherCheck';
import { useLatestOnly } from '@/hooks/useLatestOnly';
import { ChevronDown } from 'lucide-react';
import PasswordPromptModal from '@/components/PasswordPromptModal';
import WeeklyExpensesTab from '@/components/WeeklyExpensesTab';
import MonthlyExpensesTab from '@/components/MonthlyExpensesTab';
import OverallExpensesTab from '@/components/OverallExpensesTab';
import AccountBalanceTooltip from '@/components/AccountBalanceTooltip';
import ConfirmModal from '@/components/ConfirmModal';
import PageToasts from '@/components/PageToasts';
import { toDateInputValue, formatDate, asNavEntries } from '@/lib/utils';
import EditScopeRadios from '@/components/EditScopeRadios';
import { useAutoEditScope } from '@/hooks/useAutoEditScope';
import { useEscapeToClose } from '@/hooks/useEscapeToClose';
import { useDataVersion } from '@/hooks/useDataVersion';
import { useScrollLinesToEnd } from '@/hooks/useScrollLinesToEnd';

const today = () => new Date().toISOString().split('T')[0];

// Cheques still in the drawer with value left — a fully-endorsed, cleared, bounced,
// or returned-to-sender cheque must not appear in the endorsement picker.
const NON_TERMINAL_CHEQUE_STATUS = new Set(['PENDING', 'DEPOSITED', 'ENDORSED', 'PARTIALLY_ENDORSED']);

export default function ExpensesPage() {
  // Re-runs the loads below when another window saves something (live update, 2026-10-15).
  const dataVersion = useDataVersion();
  const { dispatch } = useApp();
  // New button + "cursor waits on New" (per the user, 2026-09-18): after a Post / Post All, and
  // whenever the form drops to the locked blank (useNewDocGate's awaitingNew), focus goes to New so
  // Enter starts the next document. Two frames, so a reset's own focus-first-field attempt (queued
  // first, and a no-op on the locked form) never wins. Declared first — Post handlers use it.
  const newButtonRef = useRef<HTMLButtonElement>(null);
  const focusNewButton = () => requestAnimationFrame(() => requestAnimationFrame(() => newButtonRef.current?.focus()));
  // Navigation / Tabs State
  const [activeTab, setActiveTab] = useState<'entry' | 'weekly' | 'monthly' | 'overall'>('entry');

  // ── Real lookup / list data ──
  const [vendors, setVendors] = useState<VendorRow[]>([]);
  const [businessAccounts, setBusinessAccounts] = useState<BusinessAccountRow[]>([]);
  const [banks, setBanks] = useState<BankAccountRow[]>([]);
  const [cheques, setCheques] = useState<ChequeRow[]>([]);
  const [allocationsByReceipt, setAllocationsByReceipt] = useState<Record<number, ChequeAllocationRow[]>>({});
  const [lookupError, setLookupError] = useState('');

  const refreshCheques = useCallback(async () => {
    const res = await api.cheques.list();
    if (res.ok) {
      setCheques(res.data);
      const entries = await Promise.all(
        res.data.map(async c => {
          const allocRes = await api.cheques.allocationsForReceipt(c.receipt_id);
          return [c.receipt_id, allocRes.ok ? allocRes.data : []] as const;
        })
      );
      setAllocationsByReceipt(Object.fromEntries(entries));
    } else {
      setLookupError('Failed to load cheques: ' + res.error.message);
    }
  }, []);

  // Every voucher ever created (list() rows — no `lines`), for First/Previous/Next/Last record
  // navigation (frontend/pages_design.md §3), the System Voucher No. "next" preview, and the
  // Pending Posting panel below (which lists VOUCHERS, not individual draft expenses — posting
  // status belongs to the whole voucher, same correction made on Receipts).
  const [allVouchers, setAllVouchers] = useState<ExpenseVoucherRow[]>([]);
  const refreshAllVouchers = useCallback(async () => {
    const res = await api.expenseVouchers.list({});
    if (res.ok) setAllVouchers(res.data);
    return res.ok ? res.data : null;
  }, []);

  useEffect(() => {
    (async () => {
      // excludeClosed per the user (2026-09-17): a deleted (closed) account must not be
      // selectable when picking who to pay, on top of no longer appearing in Setup's own list.
      const [v, ba, bk] = await Promise.all([
        api.listVendors(), api.listBusinessAccounts({ excludeClosed: true }), api.bankAccounts.list()
      ]);
      const failures: string[] = [];
      if (v.ok) setVendors(v.data); else failures.push(v.error.message);
      if (ba.ok) setBusinessAccounts(ba.data); else failures.push(ba.error.message);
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
    refreshCheques();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshAllVouchers, refreshCheques, dataVersion]);

  // Every Payment voucher_no currently sitting as a deleted gap — merged into the browse lists
  // below so First/Prev/Next/Last can show "#N — Deleted" as an actual stop. Unlike Sale Bill etc.,
  // a deleted voucher_no CAN be reused by a later voucher (see expenseVouchers.service.js#create()'s
  // unrecord() call), so this list can shrink again on its own, not just grow.
  const [deletedNumbers, setDeletedNumbers] = useState<DeletedNumberRow[]>([]);
  const refreshDeletedNumbers = useCallback(async () => {
    const res = await api.expenseVouchers.listDeletedNumbers();
    if (res.ok) setDeletedNumbers(res.data);
  }, []);
  useEffect(() => { refreshDeletedNumbers(); }, [refreshDeletedNumbers, dataVersion]);

  // ── Real-expense form (mirrors ReceiptsPage.tsx's mode structure) ──
  // Persisted with the rest of the draft (2026-08-31): if the strip was mid-correction of an
  // existing line when the page was left, coming back with mode reset to 'new' would commit that
  // correction as a SECOND line instead of updating the original (commitEntryLine routes on
  // mode/expenseId/entryIsDraft together), and a page restored into 'view' hides Done entirely.
  const [mode, setMode] = usePersistentField<'new' | 'edit' | 'view'>('expenses', 'mode', 'new');
  // The posted/unposted/System No. rule (per the user, 2026-09-18) — see useNewDocGate for all of
  // it. hasPageDraftAtMount gates the auto-open further down (only genuine unsaved typing skips
  // it); hasClickedNew gates the No. preview and the awaitingNew lock; only New calls markNewClicked.
  const { hasRealDraftAtMount: hasPageDraftAtMount, hasClickedNew, setHasClickedNew, markNewClicked } =
    useNewDocGate('expenses', ['baId', 'amount', 'details', 'remarks', 'voucherRemarks', 'issuedChequeNo', 'chequeId']);
  // Master/Detail edit-scope radio (left-side widget, below), mirroring ReceiptsPage's own —
  // which half becomes editable while an existing (unposted) line is pulled back into the strip
  // via handleEditLine: Master unlocks only the voucher header (Date/Remarks), Detail unlocks
  // only the entry strip and the entries table's Edit/Delete. Only bites once mode is actually
  // 'edit'; reset to 'master' on New/loading a voucher so a stale scope never carries over, per
  // the user 2026-08-31.
  // Persisted, not plain useState: mode/svId/status already are, for the exact reason —
  // losing track of state across a page switch. editScope was the one piece left out, so
  // returning to an in-progress 'edit' draft always reset it to 'master', locking the
  // Detail half (entry strip + grid) shut even when that's what had been unlocked and typed
  // into — reported by the user (2026-09-04) as "all the buttons are disable except New".
  const [editScope, setEditScope] = usePersistentField<'master' | 'detail'>('expenses', 'editScope', 'master');
  // Keeps the radios pointing at whichever half is being worked in — see the hook.
  const autoEditScope = useAutoEditScope(setEditScope);
  // Which half Edit (or New, for an entry) has actually UNLOCKED — separate from the radio, which
  // only picks what New/Edit act on and can never unlock anything by itself (standard §6, ported
  // from the Journal Voucher 2026-10-06). null = nothing unlocked.
  const [editTarget, setEditTarget] = usePersistentField<'master' | 'detail' | null>('expenses', 'editTarget', null);
  // The row a click SELECTED (draft_id) — what Edit/Edit Row act on next. Separate from the entry
  // pulled into the strip for editing (standard §5).
  const [selectedLineId, setSelectedLineId] = useState<number | null>(null);
  // First/Previous/Next/Last + Posted/Unposted dropdown, mirroring Receipts. `navFilter` is a REAL
  // data filter and the buttons page through whole VOUCHERS: 'posted' walks fully-posted ones,
  // 'unposted' walks those still awaiting posting (UNPOSTED or PARTIAL). Changed 2026-08-27 on the
  // user's instruction, alongside removing the left-hand Pending Posting panel — see Receipts'
  // own comment for the full history.
  //
  // Unposted is the default (per the user, 2026-08-30): that's the working mode you add and post
  // new vouchers from. Posted is purely a browse mode over already-posted vouchers (First/Prev./
  // Next/Last + Unpost).
  const [navFilter, setNavFilter] = useState<'posted' | 'unposted'>('unposted');
  // Persisted with mode above — together these three say WHICH line the strip is correcting, and
  // all three have to survive a page switch or the correction is committed as a new line instead.
  const [expenseId, setExpenseId] = usePersistentField<number | null>('expenses', 'expenseId', null);
  // Which table `expenseId` points into. An unposted expense now lives in dbo.draft_expenses and a
  // posted one in dbo.expenses, so the id alone is ambiguous — this says which id space it is in.
  const [entryIsDraft, setEntryIsDraft] = usePersistentField('expenses', 'entryIsDraft', false);
  // In-progress entry-row fields persist across switching pages AND an app restart
  // (usePersistentField — see src/hooks/usePersistentField.ts). `voucher` itself is the one thing
  // deliberately NOT persisted: its committed lines are server state (each is saved the moment it
  // is committed), so it is re-fetched by id on mount instead — see openVoucherId below.
  const clearExpensesDraft = useClearPageDraft('expenses');
  const [date, setDate] = usePersistentField('expenses', 'date', today());
  const [baId, setBaId] = usePersistentField('expenses', 'baId', '');
  // RJ-02/PN-01: previewed account while arrow-keying through the picker, for the live balance tooltip.
  const [previewBaId, setPreviewBaId] = useState<number | null>(null);

  // PN-01/RJ-06: delete an expense entry, password-gated.
  type PendingDelete = { kind: 'draft' | 'expense' | 'voucher'; id: number; amount: number };
  const [deleteTarget, setDeleteTarget] = useState<PendingDelete | null>(null);
  // True when the whole-voucher delete was reached by deleting its LAST entry — a voucher can't be
  // empty (standard §13). Only changes the prompt's wording.
  const [emptyingViaLastRow, setEmptyingViaLastRow] = useState(false);
  // G-05 (changes-14-09-26.md, 2026-09-15): the line most recently ADDED or UPDATED via Done — a
  // pure position indicator (the ▶ gutter marker below), never a selection. Keyed by
  // `line.draft_id` (this grid's own row identity for an unposted line), not an array index —
  // `commitEntryLine`'s result hands back the committed line's own id, and this grid's row order
  // isn't append-only the way the other pages' local arrays are (voucherLines comes back fresh
  // from the server on every refresh).
  const [lastEnteredLineId, setLastEnteredLineId] = useState<number | null>(null);
  const rowRefs = useRef<Record<number, HTMLTableRowElement | null>>({});
  useEffect(() => {
    if (lastEnteredLineId != null) rowRefs.current[lastEnteredLineId]?.scrollIntoView({ block: 'nearest' });
  }, [lastEnteredLineId]);
  const handleDeleteConfirmed = async (password: string) => {
    if (!deleteTarget) return;
    const res = deleteTarget.kind === 'draft'
      ? await api.draftExpenses.remove(deleteTarget.id, password)
      : deleteTarget.kind === 'voucher'
        ? await api.expenseVouchers.remove(deleteTarget.id, password)
        : await api.expenses.remove(deleteTarget.id, password);
    setDeleteTarget(null);
    if (!res.ok) return fail('Failed to delete: ' + res.error.message);
    flash(deleteTarget.kind === 'voucher' ? 'Voucher deleted.' : 'Expense deleted.');
    refreshAllVouchers();
    // Only a whole-voucher delete touches voucher_no — a single line's deletion never does.
    if (deleteTarget.kind === 'voucher') refreshDeletedNumbers();
    setBalanceRefreshKey(k => k + 1);
    // The whole voucher on screen was deleted: open the most recent remaining unposted one (or the
    // blank locked form when none are left), exactly as picking Unposted does (per the user, 2026-11-22).
    if (deleteTarget.kind === 'voucher' && voucher?.voucher_id === deleteTarget.id) await handleNavFilterChange('unposted');
    else if (voucher) await refreshVoucher(voucher.voucher_id);
    // G-05: a deleted pointer row hands ▶ to the row that takes its place (or the new last row).
    if (deleteTarget.kind !== 'voucher' && deleteTarget.id === lastEnteredLineId) {
      const at = voucherLines.findIndex(l => l.draft_id === deleteTarget.id);
      const rest = voucherLines.filter(l => l.draft_id !== deleteTarget.id);
      setLastEnteredLineId(rest.length ? (rest[Math.min(at, rest.length - 1)].draft_id ?? null) : null);
    }
    setSelectedLineId(null);
    setEmptyingViaLastRow(false);
  };
  // Bumped after anything that posts, so the balance panel re-reads instead of showing a stale figure.
  const [balanceRefreshKey, setBalanceRefreshKey] = useState(0);
  const [amount, setAmount] = usePersistentField('expenses', 'amount', 0);
  const [paymentMode, setPaymentMode] = usePersistentField<ExpensePaymentMode>('expenses', 'paymentMode', 'CASH');
  const [bankId, setBankId] = usePersistentField('expenses', 'bankId', '');
  const [chequeId, setChequeId] = usePersistentField('expenses', 'chequeId', '');
  const [issuedChequeNo, setIssuedChequeNo] = usePersistentField('expenses', 'issuedChequeNo', '');
  const [issuedChequeDate, setIssuedChequeDate] = usePersistentField('expenses', 'issuedChequeDate', '');
  const [details, setDetails] = usePersistentField('expenses', 'details', '');
  const [remarks, setRemarks] = usePersistentField('expenses', 'remarks', '');
  const [isSourceAccountModalOpen, setIsSourceAccountModalOpen] = useState(false);

  // ── PN-01: the open voucher ──────────────────────────────────────────────────────────────────
  // A run of payments is entered as ONE voucher with many entry lines, each line free to name its
  // own account, posted in a single action. Mirrors RJ-03 on the Receipts screen.
  //
  // Created LAZILY, on the first Done — voucher_no ("C.Book No") is allocated MAX+1, so creating one
  // when the page opens would burn a number every time somebody merely visited and walked away.
  const [voucher, setVoucher] = useState<ExpenseVoucherRow | null>(null);
  // Dropdown follows whatever document is on screen — see the hook for why.
  useBrowseFilterFollowsDocument(voucher?.voucher_id, voucher?.status === 'POSTED', setNavFilter);
  const [voucherRemarks, setVoucherRemarks] = usePersistentField('expenses', 'voucherRemarks', '');
  const [voucherBusy, setVoucherBusy] = useState(false);
  const olderVoucherCheck = useOlderVoucherCheck();
  // The ACTION is stored with the result, not inferred from it. When every line fails, both the
  // `posted` and `unposted` arrays come back empty, so inferring picks the wrong verb — which is
  // exactly the bug this replaces ("could not be posted" shown after pressing Unpost).
  const [voucherResult, setVoucherResult] = useState<
    { action: 'post' | 'unpost'; data: VoucherActionResult<'expense_id', ExpenseVoucherRow> } | null
  >(null);
  // Unposting a voucher that paid with an endorsed cheque also reverses that endorsement — stated
  // and confirmed before it happens, since it changes a cheque's disposition (per the user,
  // 2026-08-31: doing it via Cheque -> Returns first was "too hectic").
  const [confirmEndorsementUnpost, setConfirmEndorsementUnpost] = useState(false);

  // `voucher` itself is plain useState (re-fetched from the server, never something to hand-persist
  // — see refreshVoucher's own comment), so it was empty again every time this page remounted after
  // switching away and back — the entry strip's own fields (Date/Remarks/baId/amount/...) restored
  // fine via usePersistentField, but the "Entries in this Voucher" table went blank because nothing
  // remembered WHICH voucher was open, even though every line already committed was still safely
  // saved server-side. Reported by the user (2026-08-31) as "added an entry, then it vanished" —
  // only ever mirrors voucher.voucher_id, so it survives the remount and the effect below re-fetches
  // the real voucher from it.
  const [openVoucherId, setOpenVoucherId] = usePersistentField<number | null>('expenses', 'openVoucherId', null);
  useEffect(() => { setOpenVoucherId(voucher?.voucher_id ?? null); }, [voucher, setOpenVoucherId]);


  // Alerts
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');


  const flash = (m: string) => { setSuccessMsg(m); setTimeout(() => setSuccessMsg(''), 3500); };
  const fail = (m: string) => { setErrorMsg(m); setTimeout(() => setErrorMsg(''), 5000); };

  const isViewMode = mode === 'view';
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
  // is actually visible while unlocked; committed via commitHeaderEdit() (expenseVouchers.update()),
  // the toolbar's Update button routes there instead of commitEntryLine() while this is true.
  const isHeaderEditing = mode === 'edit' && editTarget === 'master';
  // Same rule as the Journal Voucher toolbar (per the user, 2026-11-11): Save/Done are live only
  // when there is something valid to save — never on the locked blank before New, never on an
  // empty entry row. The header edit needs its date; an entry needs its account and amount. The
  // finer per-mode checks still run when the entry is saved.
  const canSaveEntry = !isViewMode && !awaitingNew && (isHeaderEditing ? !!date : !!baId && amount > 0);
  const voucherLines = voucher?.lines ?? [];
  // Opening a saved voucher shows its LAST lines (document_page_standard.md §5).
  const linesScrollRef = useScrollLinesToEnd(voucher?.voucher_id, voucherLines.length);

  // PN-01: ref target for the post-Done cursor return — the first field of the entry row. The form
  // never unmounts between lines, so the app-wide G-01 auto-focus never re-fires and focus has to be
  // asked for.
  //
  // The selector is `[data-field-nav]`, NOT `button[data-field-nav]`: the account field used to be a
  // SearchableSelect (button trigger) but is a typable <input> + SearchModal now, so the button-only
  // selector matched nothing and focus fell through to Amount — reported directly by the user.
  const firstEntryFieldWrapRef = useRef<HTMLDivElement>(null);
  const focusFirstEntryField = () => requestAnimationFrame(() => {
    firstEntryFieldWrapRef.current?.querySelector<HTMLElement>('[data-field-nav]')?.focus();
  });

  const refreshVoucher = async (voucherId: number) => {
    // Re-read rather than patching local state: the derived status and per-mode totals are computed
    // on the server from the lines, so a local edit would duplicate that arithmetic and could
    // disagree with it.
    const res = await api.expenseVouchers.get(voucherId);
    if (res.ok) setVoucher(res.data);
    else fail('Failed to reload voucher: ' + res.error.message);
  };

  // Restoring the open voucher on mount is part of the one opening step further down (see
  // didAutoOpenRef), not an effect of its own: the two used to race, and whichever finished last won.

  // CHEQUE_ISSUED stays bank-only: an issued cheque is drawn on a real bank's cheque book, so a
  // non-bank account has no meaning there (the backend enforces the same rule).
  const bankOnlyOptions = useMemo(
    () => banks.filter(b => b.is_active).map(b => ({ value: String(b.bank_id), label: b.name })),
    [banks]
  );

  // ONLINE can settle against ANY business account (migration 028, per the user 2026-08-30).
  // Keyed by ba_id and sent as online_ba_id; bank_id is untouched on rows already recorded.
  const onlineAccountOptions = useMemo(
    // searchText excludes the parent chart account name (changes-14-09-26.md G-09, per the client
    // 2026-09-14 — typing the parent's name must not surface every account under it).
    () => businessAccounts.map(b => ({
      value: String(b.ba_id),
      label: `${b.name} (${b.code})${b.ac_name ? ` — ${b.ac_name}` : ''}`,
      searchText: `${b.name} (${b.code})`,
    })),
    [businessAccounts]
  );

  // The single Paid-From field swaps its list on payment mode — and because the two lists are keyed
  // by DIFFERENT ids (bank_id vs ba_id), `bankId` means different things per mode. Both the payload
  // and the line-loader below branch on the same condition, so the two never get crossed.
  const bankOptions = paymentMode === 'ONLINE' ? onlineAccountOptions : bankOnlyOptions;

  // Combined vendor + any-other-business-account picker. A vendor's own ba_id is a
  // business account too, so listBusinessAccounts() already covers it — options are
  // keyed by ba_id, with vendor-linked accounts given a distinguishing label.
  const accountOptions = useMemo(() => {
    return businessAccounts.map(ba => {
      const vendor = vendors.find(v => v.ba_id === ba.ba_id);
      const ownName = vendor ? `${vendor.name} (Vendor)` : `${ba.name} (${ba.code})`;
      return {
        value: String(ba.ba_id),
        // Business accounts show their PARENT chart account inline, appended to the same field with an em-dash rather than in a field of its own (2026-08-30, per the user). Matches how ReceiptsPage's own account picker already reads. `ac_name` is joined in by businessAccounts.repository.js's list().
        // searchText excludes the parent chart account name (changes-14-09-26.md G-09, per the
        // client 2026-09-14 — typing the parent's name must not surface every account under it).
        label: ownName + (ba.ac_name ? ` — ${ba.ac_name}` : ''),
        searchText: ownName,
      };
    });
  }, [businessAccounts, vendors]);

  const selectedBa = useMemo(
    () => businessAccounts.find(b => b.ba_id === Number(baId)),
    [baId, businessAccounts]
  );

  // Vendor payments are Expense entries where the selected account's parent chart
  // account is "VENDORS ACCOUNTS" (210001) — no separate transaction page, this is
  // purely a UI-level distinction that feeds the Vendor Report.
  const isVendorPayment = selectedBa?.ac_code === '210001';
  const linkedVendor = useMemo(() => {
    if (!isVendorPayment || !selectedBa) return undefined;
    return vendors.find(v => v.ba_id === selectedBa.ba_id);
  }, [isVendorPayment, selectedBa, vendors]);

  // Account field opens a centered "find" modal (SearchModal) instead of SearchableSelect's small
  // anchored panel — see frontend/pages_design.md §5. It's a real, typable <input> (same pattern
  // as Purchase's Vendor field / Receipts' Account field, 2026-08-27): type an account name/city
  // and press Enter (or Arrow Up/Down for the full list) to open the modal seeded with what's
  // typed, and keep searching inside it. The small chevron button alongside it still opens the
  // full list blank, for a plain click with nothing typed. RJ-02's live balance preview still
  // works via SearchModal's own onHighlightChange. Committing an account closes the modal, updates
  // the displayed text to the picked account's label (see the sync effect below), and advances
  // focus via the app's G-01 rule.
  const accountTriggerRef = useRef<HTMLInputElement>(null);
  const [isAccountModalOpen, setIsAccountModalOpen] = useState(false);
  const [accountSearchText, setAccountSearchText] = useState('');
  // Seeds the modal's search box when opened via Enter on the typed input (blank when opened via
  // the chevron button or Arrow Up/Down instead).
  const [accountModalSeed, setAccountModalSeed] = useState('');

  // Keeps the input's displayed text in sync with whatever baId actually is — see Receipts' own
  // identical effect for why this only runs on selection changes, never fighting mid-type.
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

  function unallocatedFor(c: ChequeRow): number {
    if (c.cheque_status === 'BOUNCED' || c.cheque_status === 'RETURNED' || c.cheque_status === 'CLEARED') return 0;
    const active = (allocationsByReceipt[c.receipt_id] || []).filter(a => a.status === 'ACTIVE');
    const allocated = active.reduce((s, a) => s + a.amount, 0);
    return Math.max(0, (c.receipt_amount ?? 0) - allocated);
  }

  const selectedCheque = useMemo(
    () => cheques.find(c => c.cheque_id === Number(chequeId)),
    [chequeId, cheques]
  );

  const endorsableCheques = useMemo(() => {
    const list = cheques
      .filter(c => NON_TERMINAL_CHEQUE_STATUS.has(c.cheque_status))
      .map(c => ({ cheque: c, left: unallocatedFor(c) }))
      .filter(x => x.left > 0)
      .map(x => ({
        value: String(x.cheque.cheque_id),
        label: `${x.cheque.cheque_no} — ${formatCurrency(x.left)} left`
      }));
    if (chequeId && !list.some(o => o.value === chequeId) && selectedCheque) {
      list.unshift({ value: chequeId, label: `${selectedCheque.cheque_no} (${selectedCheque.cheque_status})` });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cheques, allocationsByReceipt, chequeId, selectedCheque]);

  // Paid-From / Bank Account field for Online / Cheques — typable input + SearchModal pop up on Enter
  const sourceAccountTriggerRef = useRef<HTMLInputElement>(null);
  const [sourceAccountSearchText, setSourceAccountSearchText] = useState('');
  const [sourceAccountModalSeed, setSourceAccountModalSeed] = useState('');

  useEffect(() => {
    if (paymentMode === 'CHEQUE_ENDORSED') {
      const opt = endorsableCheques.find(o => o.value === chequeId);
      setSourceAccountSearchText(opt?.label ?? '');
    } else {
      const opt = bankOptions.find(o => o.value === bankId);
      setSourceAccountSearchText(opt?.label ?? '');
    }
  }, [bankId, chequeId, paymentMode, bankOptions, endorsableCheques]);

  const openSourceAccountModal = () => {
    if (isViewMode || detailFieldsLocked) return;
    setSourceAccountModalSeed('');
    setIsSourceAccountModalOpen(true);
  };

  function handleSourceAccountTriggerKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      openSourceAccountModal();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      // Still showing the picked account: move on, never reopening the list searching its full label
      // (which matches nothing — labels carry the parent account name). Typed text opens the list.
      const direct = paymentMode === 'CHEQUE_ENDORSED'
        ? unchangedPick(chequeId, endorsableCheques.find(o => o.value === chequeId)?.label, sourceAccountSearchText)
        : unchangedPick(bankId, bankOptions.find(o => o.value === bankId)?.label, sourceAccountSearchText);
      if (direct) { selectSourceAccount(direct); return; }
      setSourceAccountModalSeed(sourceAccountSearchText);
      setIsSourceAccountModalOpen(true);
    }
  }

  // The source-account modal's pick, shared with the trigger's direct-match Enter above.
  function selectSourceAccount(val: string) {
    if (paymentMode === 'CHEQUE_ENDORSED') {
      handleSelectEndorsedCheque(val);
    } else {
      setBankId(val);
    }
    setIsSourceAccountModalOpen(false);
    requestAnimationFrame(() => focusNextField(sourceAccountTriggerRef.current));
  }

  const resetModeFields = () => {
    setBankId('');
    setChequeId('');
    setIssuedChequeNo('');
    setIssuedChequeDate('');
  };

  const selectPaymentMode = (m: ExpensePaymentMode) => {
    setPaymentMode(m);
    resetModeFields();
    if (m === 'CASH') setDetails('');
  };

  const handleSelectEndorsedCheque = (chequeVal: string) => {
    setChequeId(chequeVal);
    const found = cheques.find(c => String(c.cheque_id) === chequeVal);
    if (found) {
      if (found.cheque_no) setIssuedChequeNo(found.cheque_no);
      if (found.cheque_date) setIssuedChequeDate(found.cheque_date);
    }
  };

  // Payment Mode dropdown keydown handler:
  // Pressing 'c' / 'C' cycles through Cash -> Cheque -> Cheque Endorsement -> Cash
  // Pressing 'o' / 'O' selects Online
  function handlePaymentModeKeyDown(e: React.KeyboardEvent<HTMLSelectElement>) {
    if (isViewMode || detailFieldsLocked) return;
    const key = e.key.toLowerCase();

    if (key === 'c') {
      e.preventDefault();
      e.stopPropagation();
      if (paymentMode === 'CASH') {
        selectPaymentMode('CHEQUE_ISSUED');
      } else if (paymentMode === 'CHEQUE_ISSUED') {
        selectPaymentMode('CHEQUE_ENDORSED');
      } else if (paymentMode === 'CHEQUE_ENDORSED') {
        selectPaymentMode('CASH');
      } else {
        selectPaymentMode('CASH');
      }
    } else if (key === 'o') {
      e.preventDefault();
      e.stopPropagation();
      selectPaymentMode('ONLINE');
    }
  }

  const handleNew = () => {
    setMode('new');
    setHasClickedNew(false);
    setEditScope('master'); // a blank voucher starts scoped to Master, same as any freshly loaded one
    setEditTarget(null);
    setSelectedLineId(null);
    setExpenseId(null);
    setEntryIsDraft(false);
    setDate(today());
    setBaId('');
    setPreviewBaId(null);
    setAmount(0);
    setPaymentMode('CASH');
    resetModeFields();
    setDetails('');
    setRemarks('');
    setErrorMsg('');
    clearExpensesDraft();
    setLastEnteredLineId(null);
  };

  // "New Voucher" focuses Date, matching PurchasePage's startNewPurchase (frontend/pages_design.md §2).
  const firstFieldRef = useRef<HTMLInputElement>(null);

  const buildPayload = (): ExpenseCreateInput | null => {
    if (!date) { setErrorMsg('Please pick a date.'); return null; }
    if (!baId) { setErrorMsg('Please select an account to pay.'); return null; }
    if (amount <= 0) { setErrorMsg('Amount must be greater than 0.'); return null; }
    if ((paymentMode === 'ONLINE' || paymentMode === 'CHEQUE_ISSUED') && !bankId) {
      setErrorMsg('Select which bank account this payment leaves.'); return null;
    }
    if (paymentMode === 'CHEQUE_ISSUED') {
      if (!issuedChequeNo.trim()) { setErrorMsg('Enter the cheque number.'); return null; }
      if (!issuedChequeDate) { setErrorMsg('Enter the date on the cheque.'); return null; }
    }
    if (paymentMode === 'CHEQUE_ENDORSED') {
      if (!chequeId) { setErrorMsg('Pick which received cheque is being handed over.'); return null; }
      const left = selectedCheque ? unallocatedFor(selectedCheque) : 0;
      if (amount > left) {
        setErrorMsg(`That cheque only has ${formatCurrency(left)} left unallocated.`);
        return null;
      }
    }

    const vendor = vendors.find(v => v.ba_id === Number(baId));

    return {
      expense_date: date,
      amount,
      payment_mode: paymentMode,
      vendor_id: vendor ? vendor.vendor_id : undefined,
      ba_id: vendor ? undefined : Number(baId),
      details: details.trim() || undefined,
      remarks: remarks.trim() || undefined,
      bank_id: paymentMode === 'CHEQUE_ISSUED' ? Number(bankId) : undefined,
      online_ba_id: paymentMode === 'ONLINE' ? Number(bankId) : undefined,
      cheque_id: paymentMode === 'CHEQUE_ENDORSED' ? Number(chequeId) : undefined,
      issued_cheque_no: (paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED') && issuedChequeNo.trim() ? issuedChequeNo.trim() : undefined,
      issued_cheque_date: (paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED') && issuedChequeDate ? issuedChequeDate : undefined
    };
  };

  // PN-01: clears the entry row only — the voucher, its committed lines and the header date stay
  // put, because the next thing typed is the next line of the SAME voucher. Distinct from
  // handleNew(), which abandons the whole voucher.
  const clearEntryRow = () => {
    setMode('new');
    setEditTarget(null);
    setExpenseId(null);
    setEntryIsDraft(false);
    setBaId('');
    setPreviewBaId(null);
    setAmount(0);
    setPaymentMode('CASH');
    resetModeFields();
    setDetails('');
    setRemarks('');
    setErrorMsg('');
    clearExpensesDraft();
    focusFirstEntryField();
  };

  // Saves the voucher header (Date/Remarks) edited via Edit + Master scope — the gap flagged
  // when that button was added (2026-08-31): unlocking the fields alone doesn't persist anything,
  // expenseVouchers.update() was never actually called from here. Mirrors commitEntryLine's own
  // return-a-boolean/set-errorMsg-on-failure shape so the Update button can treat both the same way.
  const commitHeaderEdit = async (): Promise<boolean> => {
    if (!voucher) return false;
    if (!date) { fail('Please pick a date.'); return false; }
    const res = await api.expenseVouchers.update(voucher.voucher_id, {
      voucher_date: date,
      remarks: voucherRemarks.trim() || undefined,
    });
    if (!res.ok) { fail('Failed to update voucher: ' + res.error.message); return false; }
    await refreshVoucher(voucher.voucher_id);
    refreshAllVouchers();
    flash('Voucher header updated.');
    return true;
  };

  // Commits the entry strip as one line of the open voucher, opening the voucher on first use
  // (see the `voucher` state note). Returns whether it succeeded — buildPayload/the save call
  // already set errorMsg on failure, so callers just bail out without their own message.
  const commitEntryLine = async (): Promise<boolean> => {
    const payload = buildPayload();
    if (!payload) return false;

    // Backstop for the awaitingNew lock — a new voucher (and its number) only after New.
    if (!voucher && !hasClickedNew) { setErrorMsg('Click New Voucher to start a voucher first.'); return false; }
    // An entry takes its VOUCHER's date, so it may never be saved while the header shows another
    // date mid-edit (2026-12-16: the client saw 9 Dec in the header over a 7 Dec voucher).
    if (voucher && isHeaderEditing) { setErrorMsg('Finish the header edit first (Update or Cancel), then add the entry.'); return false; }
    const isNewLine = !(mode === 'edit' && expenseId != null && entryIsDraft);
    const choice = isNewLine && voucher
      ? await olderVoucherCheck.ask({ id: voucher.voucher_id, no: voucher.voucher_no, date: voucher.voucher_date })
      : 'add';
    if (choice === 'cancel') return false;
    let openVoucher = choice === 'new' ? null : voucher;
    if (!openVoucher) {
      // "New voucher for today" from the older-voucher question: dated today, its own remarks.
      const voucherDate = choice === 'new' ? localToday() : date;
      const created = await api.expenseVouchers.create({
        voucher_date: voucherDate,
        remarks: choice === 'new' ? undefined : (voucherRemarks.trim() || undefined),
      });
      if (!created.ok) { fail('Failed to open voucher: ' + created.error.message); return false; }
      openVoucher = created.data;
      if (choice === 'new') { setDate(voucherDate); setVoucherRemarks(''); }
    }

    // Every line carries the voucher's own date — the header owns the date on this screen.
    const linePayload = { ...payload, expense_date: openVoucher.voucher_date, voucher_id: openVoucher.voucher_id };

    // A voucher line is saved UNPOSTED, so it goes into dbo.draft_expenses — the real expenses
    // table only ever holds posted documents now. Posting the voucher is what moves each line
    // across (draftExpenses.confirm), and unposting moves it back.
    const result = mode === 'edit' && expenseId != null && entryIsDraft
      ? await api.draftExpenses.update(expenseId, linePayload)
      : await api.draftExpenses.create(linePayload);

    if (!result.ok) { fail('Failed to save entry: ' + result.error.message); return false; }

    const wasEdit = mode === 'edit';
    const paidVendor = isVendorPayment ? linkedVendor?.name : null;
    await refreshVoucher(openVoucher.voucher_id);
    // G-05: set once the committed line is actually visible in the refreshed grid, so the ▶ and
    // the scroll-into-view land together.
    setLastEnteredLineId(result.data.draft_id);
    refreshAllVouchers(); // a first line on a fresh entry just created a new voucher
    flash(
      wasEdit ? 'Entry updated.'
        : paidVendor ? `Payment to ${paidVendor} added to the voucher.`
          : 'Entry added to the voucher.'
    );
    setBalanceRefreshKey(k => k + 1);
    refreshCheques();
    return true;
  };

  // PN-01: Enter on any entry field submits the form — commits the line and re-arms the strip for
  // the NEXT entry on the SAME voucher.
  const handleEntrySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!(await commitEntryLine())) return;
    clearEntryRow();
  };

  // The toolbar's Done: finish the voucher. It never adds the entry being typed — only Enter (or
  // Save) does — so that is thrown away, and a line being edited keeps its old values (per the
  // user, 2026-11-25). Stays on the voucher, read-only, with Post ready (per the user, 2026-09-07).
  const handleFinish = () => {
    clearEntryRow();
    if (!voucher || voucherLines.length === 0) {
      setErrorMsg('Not saved to Unposted — there are no entries. Add one with Enter first.');
      return;
    }
    flash(`Voucher saved — ${voucherLines.length} ${voucherLines.length === 1 ? 'entry' : 'entries'}. Press Post to send it to the ledger.`);
    setMode('view');
    setEditTarget(null);
    focusNewButton();
  };

  // PN-01: post every line of the voucher in one action. Each line posts in its own transaction on
  // the backend, so this can come back partly done — `failed` is read and shown per line rather than
  // treating a resolved call as success.
  const handlePostVoucher = async () => {
    if (!voucher) return;
    setVoucherBusy(true);
    setVoucherResult(null);
    const res = await api.expenseVouchers.post(voucher.voucher_id);
    setVoucherBusy(false);

    if (!res.ok) { fail('Failed to post voucher: ' + res.error.message); return; }
    setVoucherResult({ action: 'post', data: res.data });
    setVoucher(res.data.voucher);
    setBalanceRefreshKey(k => k + 1);
    // A CHEQUE_ENDORSED line allocates against a received cheque when it posts, so the endorsement
    // picker has to re-read or it keeps offering value that is already spent.
    refreshCheques();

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

  // Does the voucher pay anyone with a cheque endorsed to them? Such a line cannot be unposted on
  // its own — its money movement lives in a cheque allocation, not in the expense — so unposting
  // has to reverse that allocation as well, and the operator is told before it happens.
  const hasEndorsedLine = (voucher?.lines ?? []).some(
    l => l.payment_mode === 'CHEQUE_ENDORSED' && l.status === 'CONFIRMED',
  );

  const runUnpostVoucher = async (reverseEndorsement: boolean) => {
    if (!voucher) return;
    setVoucherBusy(true);
    setVoucherResult(null);
    const res = await api.expenseVouchers.unpost(voucher.voucher_id, reverseEndorsement);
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
    refreshCheques(); // unposting releases any cheque allocation the lines held
    if (res.data.failed.length === 0) flash(`Voucher ${voucher.voucher_no} unposted.`);
    // It's not fully posted any more, so the window follows it back to the Unposted view (per the
    // user, 2026-08-30) rather than staying on Posted looking at a voucher that no longer belongs
    // there.
    setNavFilter('unposted');
  };

  // What the Unpost button calls. Straight through for the ordinary voucher — no dialog for the
  // common case — and only stops to confirm when a cheque disposition is about to be undone too.
  const handleUnpostVoucher = async () => {
    if (!voucher) return;
    if (hasEndorsedLine) { setConfirmEndorsementUnpost(true); return; }
    await runUnpostVoucher(false);
  };

  // PN-01: abandon the voucher on screen and start a blank one. Nothing is deleted — an unposted
  // voucher with lines still exists and is reachable from the Pending Posting panel.
  //
  // With Detail scope selected on an already-open, unposted voucher, New means "add another line
  // to THIS voucher" instead — clearEntryRow() is the exact existing "ready for the next line"
  // reset (used after committing a line), so this reuses it rather than abandoning the voucher.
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
    handleNew(); // one definition of "a blank entry row", and it resets the date too
    requestAnimationFrame(() => firstFieldRef.current?.focus());
  };

  // PN-01: pull a committed line back into the entry row to correct it. Unposted lines only — a
  // posted line has ledger entries and expenses:update rejects it outright.
  const handleEditLine = (line: api.ExpenseVoucherLineRow) => {
    if (line.status === 'CONFIRMED' || line.draft_id == null) {
      fail('Unpost this voucher before editing that entry.');
      return;
    }
    setMode('edit');
    setEditTarget('detail'); // editing an entry unlocks the Detail half only (standard §6)
    setSelectedLineId(null);
    // An unposted line lives in draft_expenses, so the id the entry row carries while editing is a
    // draft_id — handleDone routes on entryIsDraft to know which table to write back to.
    setEntryIsDraft(true);
    setExpenseId(line.draft_id);
    setBaId(String(line.ba_id));
    setPreviewBaId(line.ba_id);
    setAmount(Number(line.amount));
    setPaymentMode(line.payment_mode);
    // ONLINE prefers online_ba_id; a pre-028 ONLINE row only has bank_id, so map it through to
    // that bank's own linked business account, since the ONLINE list is keyed by ba_id.
    // CHEQUE_ISSUED keeps using bank_id directly — its list is still banks.
    setBankId(
      line.payment_mode === 'ONLINE'
        ? (line.online_ba_id != null
          ? String(line.online_ba_id)
          : (line.bank_id != null ? String(banks.find(b => b.bank_id === line.bank_id)?.ba_id ?? '') : ''))
        : (line.bank_id != null ? String(line.bank_id) : '')
    );
    setChequeId(line.cheque_id != null ? String(line.cheque_id) : '');
    setIssuedChequeNo(line.issued_cheque_no || '');
    setIssuedChequeDate(toDateInputValue(line.issued_cheque_date));
    setDetails(line.details || '');
    setRemarks(line.remarks || '');
    setErrorMsg('');
    focusFirstEntryField();
  };

  // Voucher-level navigation (2026-08-27, per the user: "match Sale Bill — page through whole
  // vouchers"). Both lists oldest-first, so First = earliest voucher, Last = most recent.
  const navPostedVouchers = useMemo(
    () => [...allVouchers].filter(v => v.status === 'POSTED')
      .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no),
    [allVouchers]
  );
  const navUnpostedVouchers = useMemo(
    () => [...allVouchers].filter(v => v.status !== 'POSTED')
      .sort((a, b) => a.voucher_date.localeCompare(b.voucher_date) || a.voucher_no - b.voucher_no),
    [allVouchers]
  );
  // The browse lists — real vouchers only, in the date order above. Deleted numbers are skipped,
  // not browse stops (per the user, 2026-10-06, same as the Journal Voucher).
  const navPostedList = useMemo(
    () => asNavEntries(navPostedVouchers.map(v => ({ ...v, system_no: v.voucher_no }))),
    [navPostedVouchers],
  );
  const navUnpostedList = useMemo(
    () => asNavEntries(navUnpostedVouchers.map(v => ({ ...v, system_no: v.voucher_no }))),
    [navUnpostedVouchers],
  );
  const navList = navFilter === 'posted' ? navPostedList : navUnpostedList;

  // -1 when the voucher on screen isn't in the ACTIVE list — handlers treat that as "start over".
  const derivedNavIndex = voucher == null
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
    openVoucherInEntry(entry.row.voucher_id);
  };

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
  const findResults = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    return [...navPostedVouchers, ...navUnpostedVouchers]
      .filter(v =>
        String(v.voucher_no).includes(q) ||
        v.voucher_date.toLowerCase().includes(q) ||
        (v.remarks || '').toLowerCase().includes(q))
      .slice(0, 30);
  }, [findQuery, navPostedVouchers, navUnpostedVouchers]);

  const handleFindSelect = (v: { voucher_id: number; status: string }) => {
    setIsFindOpen(false);
    setFindQuery('');
    // Point the dropdown at the list this voucher actually belongs to, so First/Prev./Next/Last
    // keep working relative to where you just landed.
    setNavFilter(v.status === 'POSTED' ? 'posted' : 'unposted');
    openVoucherInEntry(v.voucher_id);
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

  // Preview of the System Voucher No. a brand-new voucher will get: the highest number ever used,
  // live OR deleted, + 1 — voucher_no comes from a NO CACHE sequence and a deleted number is never
  // reused (per the user, 2026-10-06; it used to be MAX(voucher_no)+1, which re-issued a deleted
  // newest number). Only a preview — the real number is allocated by expenseVouchers.create(). Shown only
  // after New (useNewDocGate).
  const nextVoucherNo = useMemo(
    () => Math.max(0, ...allVouchers.map(v => v.voucher_no), ...deletedNumbers.map(d => d.system_no)) + 1,
    [allVouchers, deletedNumbers]
  );

  // Opens a voucher straight into the read-only view on the Expense Entry tab (its own lines +
  // totals below) — same shape as PurchasePage's loadPurchaseRow. Used by the Pending Posting
  // sidebar AND by the Weekly/Monthly/Overall records tabs after unposting a voucher there.
  const openVoucherInEntry = async (voucherId: number) => {
    const res = await api.expenseVouchers.get(voucherId);
    if (!res.ok) { fail('Failed to load voucher: ' + res.error.message); return; }
    handleNew(); // resets every entry field AND the date — do this first, then override below
    setVoucher(res.data);
    setVoucherResult(null);
    setDate(res.data.voucher_date);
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
  // loading a specific voucher, etc.) must leave it blank. `handleNew()` itself always resets this
  // to false; only the New Voucher button's own onClick sets it true, right after calling
  // `startNewVoucher()` (which itself calls `handleNew()`).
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
        const res = await api.expenseVouchers.get(openVoucherId);
        if (res.ok && res.data.status !== 'POSTED') { setVoucher(res.data); return; }
      }
      await handleNavFilterChange('unposted', { auto: true });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Passed down to the records tabs: unposting a voucher there switches back to Expense Entry and
  // loads that same voucher on screen.
  const handleVoucherUnpostedElsewhere = async (voucherId: number) => {
    setActiveTab('entry');
    await openVoucherInEntry(voucherId);
    await refreshAllVouchers();
  };

  // Pending Posting panel (left sidebar) — same layout as PurchasePage/Receipts, listing VOUCHERS,
  // not individual draft expenses: a voucher is posted or unposted as a WHOLE. Post one specific
  // voucher, delete one (password-gated, whole voucher — only while entirely UNPOSTED), or Post
  // All. No confirmAll()-equivalent exists for whole vouchers on the backend — Post All here is a
  // client-side loop over expenseVouchers.post(), one voucher at a time.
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
      const res = await api.expenseVouchers.post(v.voucher_id);
      if (res.ok) posted.push({ voucher_id: v.voucher_id });
      else failed.push({ voucher_id: v.voucher_id, message: res.error.message });
    }
    setPostAllVouchersBusy(false);
    setPostAllVouchersResult({ posted, failed, attempted: navUnpostedVouchers.length });
    refreshAllVouchers();
    refreshCheques();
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

  // Deletes the voucher currently on screen (password-gated). Was a per-row button in the removed
  // Pending Posting panel; a toolbar action now, so it targets the open voucher. Backend rejects
  // deleting a PARTIAL voucher, hence the UNPOSTED-only gate on the button.
  // True while a committed line is pulled into the entry strip — i.e. a row is selected.

  // Toolbar Delete targets the SELECTED ENTRY when a row is selected, the whole voucher otherwise —
  // the rule Purchase/Sale Bill/Stock Voucher already follow, brought here so the toolbar means the
  // same thing on every voucher page (per the user, 2026-09-01). Both paths keep the password
  // prompt, which is also what names which of the two is about to happen.
  // Toolbar Delete ALWAYS deletes the whole document now (per the user, 2026-09-20: a new user
  // could not know a row had to be deselected first). Deleting a single row is the row's own
  // Delete button in the grid — one meaning per button.
  const handleDeleteVoucherClick = () => {
    if (!voucher) return;
    setDeleteTarget({ kind: 'voucher', id: voucher.voucher_id, amount: Number(voucher.total_amount) });
  };

  const accountName = useCallback((id: number) => {
    const ba = businessAccounts.find(b => b.ba_id === id);
    if (!ba) return 'Unknown Account';
    const vendor = vendors.find(v => v.ba_id === id);
    return vendor ? vendor.name : ba.name;
  }, [businessAccounts, vendors]);

  // Sub-tab switcher — lives in the top header bar next to the page title (AppLayout's
  // headerAction slot), same treatment as Sale Bill/Sale Return/Receipts.
  const tabBar = (
    <div className="flex flex-wrap gap-1.5" data-no-print>
      <button
        onClick={() => setActiveTab('entry')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all ${activeTab === 'entry'
          ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
      >
        Expense Entry
      </button>
      <button
        onClick={() => setActiveTab('weekly')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all ${activeTab === 'weekly'
          ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
      >
        Weekly Records
      </button>
      <button
        onClick={() => setActiveTab('monthly')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all ${activeTab === 'monthly'
          ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
      >
        Monthly Records
      </button>
      <button
        onClick={() => setActiveTab('overall')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-all ${activeTab === 'overall'
          ? 'bg-[#111c2a] text-[#B08D57] shadow-sm'
          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
          }`}
      >
        Overall Records
      </button>
    </div>
  );

  // G-04 (changes-14-09-26.md, 2026-09-15): the entry card fills whatever vertical space is left
  // in the viewport below it (mirrors SaleBillPage/ReceiptsPage) — the entries table (flex-1
  // inside it) grows into that space and the outer app window never scrolls, only the table does.
  // Measured via getBoundingClientRect rather than a CSS calc() of fixed chrome heights, since the
  // banners/tab bar above this card change height dynamically.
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
    <AppLayout pageTitle="Expenses / Kharch Entry" headerAction={tabBar}>
      <div className="mx-auto" style={{ maxWidth: 1200 }}>

        {/* Tab Content */}
        {activeTab === 'weekly' && <WeeklyExpensesTab onVoucherUnposted={handleVoucherUnpostedElsewhere} />}
        {activeTab === 'monthly' && <MonthlyExpensesTab onVoucherUnposted={handleVoucherUnpostedElsewhere} />}
        {activeTab === 'overall' && <OverallExpensesTab onVoucherUnposted={handleVoucherUnpostedElsewhere} />}

        {activeTab === 'entry' && (
          <div className="max-w-5xl mx-auto animate-fadeIn" {...autoEditScope}>

            {/* Master/Detail edit-scope — two bare radios on the LEFT SIDE of the page, outside
                the toolbar row (per the user, 2026-08-31), mirroring Receipts' own; the card box
                around them was dropped 2026-09-03, and they keep that column's old width so the
                centre card doesn't move. Whichever radio is selected decides what becomes editable while an existing draft
                line is pulled back into the strip: Master unlocks only the header (Date/Remarks),
                Detail unlocks only the entry strip and the entries table's Edit/Delete — see
                masterFieldsLocked/detailFieldsLocked above. Both radios stay enabled always; they
                only have any effect once mode is 'edit'. */}
            <div className="relative">

            {/* The left-hand "Pending Posting" panel that used to live here was removed
                226-08-27 at the user's request, same as Receipts: Payments should read like Sale
                Bill, with the voucher and its entries in the main area rather than as cards off
                to one side. Reaching another pending voucher is now the toolbar's
                First/Prev./Next/Last, with the Posted/Unposted dropdown choosing which list —
                and "Post All" moved into that same toolbar. */}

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

            {/* Toolbar — restyled per frontend/pages_design.md §1: small square icon-over-label
                buttons instead of pill-shaped colored ones, matching Purchase/Purchase Return/
                Receipts. Done/Update is a plain button now, not a form submit — Enter (the form's
                own onSubmit) and Done diverge on purpose, see their own comments above. */}
            <div className="flex items-center flex-nowrap overflow-x-auto justify-between gap-2 mb-1 p-1.5 rounded-xl border" style={{ background: '#ffffff', borderColor: 'var(--border-color)' }} data-no-print>
          <DocumentToolbar
            newAction={{ onClick: () => { startNewVoucher(); markNewClicked(); }, title: 'New Voucher', ref: newButtonRef }}
            remove={{
              onClick: handleDeleteVoucherClick,
              disabled: !voucher || voucher.status !== 'UNPOSTED',
              title: 'Delete this whole voucher — every entry on it goes too (asks for your password)',
            }}
            editRow={{
              onClick: () => {
                const line = voucherLines.find(l => l.draft_id === selectedLineId);
                if (line) handleEditLine(line);
              },
              disabled: !voucher || voucher.status === 'POSTED' || selectedLineId == null,
              title: 'Edit the selected entry',
            }}
            edit={{
              // Master unlocks the header only; Detail edits the selected entry, same job as Edit
              // Row and the row's ✏. Live while editing — the only way to move the unlock (§6).
              onClick: () => {
                if (!voucher || voucher.status === 'POSTED') return;
                if (editScope === 'detail') {
                  const line = voucherLines.find(l => l.draft_id === selectedLineId);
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
              disabled: !voucher || voucher.status === 'POSTED',
              title: editScope === 'detail' ? 'Edit the selected entry' : 'Edit the header fields',
            }}
            save={{
              onClick: async () => {
                if (isHeaderEditing) {
                  if (await commitHeaderEdit()) clearEntryRow();
                } else if (await commitEntryLine()) {
                  clearEntryRow();
                }
              },
              disabled: !canSaveEntry,
              title: 'Save this entry into the voucher',
            }}
            done={{
              onClick: async () => {
                if (isHeaderEditing) {
                  if (await commitHeaderEdit()) clearEntryRow();
                } else {
                  handleFinish();
                }
              },
              disabled: isHeaderEditing ? !canSaveEntry : isViewMode || awaitingNew,
              title: isHeaderEditing ? 'Update Voucher Header' : 'Done — finish this voucher, then Post it',
            }}
            // Cancel drops the unsaved correction and reloads the saved voucher, read-only (§6).
            cancel={{ onClick: async () => { if (voucher) await openVoucherInEntry(voucher.voucher_id); else clearEntryRow(); }, disabled: mode !== 'edit', title: 'Cancel Edit' }}
            first={{ onClick: handleNavFirst, disabled: navList.length === 0 }}
            prev={{ onClick: handleNavPrevious, disabled: !canNavPrevious, title: 'Previous' }}
            next={{ onClick: handleNavNext, disabled: !canNavNext }}
            last={{ onClick: handleNavLast, disabled: navList.length === 0 }}
            // Post, Un Post, Print, PDF and Excel act on the SAVED voucher, read-only — exactly the JV's
            // rule (per the user, 2026-11-13). After the last entry, Done makes the voucher
            // read-only (handleFinish, throwing away anything still in the entry row), then Post.
            print={{ onClick: () => window.print(), disabled: !isViewMode || !voucher }}
            find={{ onClick: () => setIsFindOpen(true) }}
            unpost={{ onClick: handleUnpostVoucher, disabled: !isViewMode || !voucher || voucherLines.length === 0 || voucher.status === 'UNPOSTED' || voucherBusy, title: 'Unpost Voucher' }}
            post={{ onClick: async () => { await handlePostVoucher(); focusNewButton(); }, disabled: !isViewMode || !voucher || voucherLines.length === 0 || voucher.status === 'POSTED' || voucherBusy, title: 'Post Voucher' }}
            exit={{ onClick: async () => { if (!(await api.closeThisWindow())) dispatch({ type: 'NAVIGATE', page: 'home' }); } }}
            saveAndPost={{ disabled: true, title: 'Not used here — each entry is saved as you add it; press Post when the voucher is complete' }}
            postAll={{ onClick: async () => { await handlePostAllVouchers(); focusNewButton(); }, disabled: navUnpostedVouchers.length === 0 || postAllVouchersBusy || navFilter === 'posted', title: `Post All (${navUnpostedVouchers.length})` }}
            pdf={{ onClick: () => window.print(), disabled: !isViewMode || !voucher, title: 'Export PDF — choose "Save as PDF" in the print dialog' }}
            excel={{
              onClick: () => exportRowsToExcel(
                `expenses-voucher-${voucher?.voucher_no ?? ''}`,
                ['Account', 'Details', 'Amount'],
                voucherLines.map(l => [l.account_name ?? '', l.details ?? '', Number(l.amount)]),
              ),
              disabled: !isViewMode || !voucher || voucherLines.length === 0,
              title: 'Export Excel',
            }}
          />

              {/* Unposted (default) = add/post new vouchers; Posted = browse already-posted ones
                  (per the user, 2026-08-30). */}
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

              {/* Post All's outcome — stays until dismissed, since the failures are the point.
                  Previously lived in the removed Pending Posting panel. */}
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
            <EditScopeRadios name="expense-edit-scope" value={editScope} onChange={setEditScope} />



            {/* Entry Form Card */}
            <div
              ref={entryCardRef}
              className="card-white p-6 md:p-8 bg-white border border-slate-200 rounded-xl shadow-sm flex flex-col"
              data-no-print
              data-edit-scope="detail"
              style={{ position: 'relative', height: entryCardHeight ?? undefined }}
            >

              <form id="expense-entry-form" onSubmit={handleEntrySubmit} className="flex flex-col gap-4 shrink-0">
                {/* Hidden submit target for the app-wide G-01 rule (see fieldNav.ts#findSubmitButton)
                    — it looks for a type="submit" button to click when Enter lands on the form's
                    last field, so Enter can commit-this-line-and-stay-open (handleEntrySubmit) even
                    though the visible Done/Update button below is a plain type="button" with its
                    own, different click behavior (finish the whole voucher). */}
                <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
                {/* Row 1 — Date, System Voucher No. (C.Book No), Remarks */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4" data-edit-scope="master">
                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">Date</label>
                    <input
                      ref={firstFieldRef}
                      type="date"
                      value={voucher && !isHeaderEditing ? voucher.voucher_date : date}
                      disabled={masterFieldsLocked}
                      onChange={e => setDate(e.target.value)}
                      className="soleria-input py-1.5 text-xs font-semibold"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">System Voucher No. (C.Book No)</label>
                    <input
                      type="text"
                      value={voucher ? `#${voucher.voucher_no}` : hasClickedNew ? `#${nextVoucherNo}` : ''}
                      disabled
                      readOnly
                      className="soleria-input py-1.5 text-xs bg-slate-100 text-slate-500 font-mono"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">Remarks</label>
                    <input
                      type="text"
                      value={voucher && !isHeaderEditing ? (voucher.remarks ?? '') : voucherRemarks}
                      disabled={masterFieldsLocked}
                      onChange={e => setVoucherRemarks(e.target.value)}
                      placeholder="Applies to the whole voucher (each payment has its own narration below)"
                      className="soleria-input py-1.5 text-xs"
                    />
                  </div>
                </div>

                {/* Row 2 — Select Account & Narration in the SAME line */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">
                      Select Account (Who to Pay) <span className="text-red-500 font-bold">*</span>
                    </label>
                    <div className="relative" ref={firstEntryFieldWrapRef}>
                      <input
                        ref={accountTriggerRef}
                        type="text"
                        data-field-nav="true"
                        disabled={isViewMode || detailFieldsLocked}
                        value={accountSearchText}
                        onChange={e => setAccountSearchText(e.target.value)}
                        onKeyDown={handleAccountTriggerKeyDown}
                        placeholder="Type an account name, or press Enter to search..."
                        className="soleria-input py-1 pr-9 text-xs font-medium"
                      />
                      <button
                        type="button"
                        disabled={isViewMode || detailFieldsLocked}
                        onClick={openAccountModal}
                        title="Browse all accounts"
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <ChevronDown size={16} />
                      </button>
                      <SearchModal
                        isOpen={isAccountModalOpen}
                        title="Select Account"
                        options={accountOptions}
                        value={baId}
                        onSelect={handleAccountSelect}
                        onClose={() => { setIsAccountModalOpen(false); setPreviewBaId(null); }}
                        onHighlightChange={val => setPreviewBaId(val ? Number(val) : null)}
                        searchPlaceholder="Search account by name..."
                        initialSearch={accountModalSeed}
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">Narration</label>
                    <input
                      type="text"
                      value={remarks}
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => setRemarks(e.target.value)}
                      placeholder="Enter narration..."
                      className="soleria-input py-1 text-xs"
                    />
                  </div>
                </div>

                {/* Row 3 — Payment Method Dropdown, Cheque No, Cheque Date, Amount Paid (Always shown by default) */}
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">Payment Method</label>
                    <select
                      value={paymentMode}
                      data-field-nav="true"
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => selectPaymentMode(e.target.value as ExpensePaymentMode)}
                      onKeyDown={handlePaymentModeKeyDown}
                      className="soleria-input py-1 text-xs font-semibold cursor-pointer"
                      title="Press 'c' to cycle Cash -> Cheque -> Cheque Endorsement, or 'o' for Online"
                    >
                      <option value="CASH">Cash</option>
                      <option value="CHEQUE_ISSUED">Cheque</option>
                      <option value="CHEQUE_ENDORSED">Cheque Endorsement</option>
                      <option value="ONLINE">Online</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">
                      Cheque No. {(paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED') && <span className="text-red-500 font-bold">*</span>}
                    </label>
                    <input
                      type="text"
                      required={paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED'}
                      value={issuedChequeNo}
                      disabled={isViewMode || detailFieldsLocked || (paymentMode !== 'CHEQUE_ISSUED' && paymentMode !== 'CHEQUE_ENDORSED')}
                      onChange={e => setIssuedChequeNo(e.target.value)}
                      placeholder="e.g. 109283"
                      className="soleria-input py-1 text-xs font-mono disabled:bg-slate-100/60 disabled:text-slate-400"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-900 mb-1">
                      Cheque Date {(paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED') && <span className="text-red-500 font-bold">*</span>}
                    </label>
                    <input
                      type="date"
                      required={paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED'}
                      value={issuedChequeDate}
                      disabled={isViewMode || detailFieldsLocked || (paymentMode !== 'CHEQUE_ISSUED' && paymentMode !== 'CHEQUE_ENDORSED')}
                      onChange={e => setIssuedChequeDate(e.target.value)}
                      className="soleria-input py-1 text-xs disabled:bg-slate-100/60 disabled:text-slate-400"
                    />
                  </div>

                  <div>
                    {/* Required per the client, 2026-09-14 (changes-14-09-26.md RP-02: "confirm
                        the same on the payment page") — zero and blank were already rejected at
                        save time (buildPayload's own `amount <= 0` check); this adds the visible
                        marker matching every other required field's convention. `min={1}` (not the
                        usual `min={0}`) is deliberate: G-02's keyboard focus-trap
                        (`lib/fieldNav.ts#isRequiredAndEmpty`) reads native `ValidityState.valid`,
                        and a typed "0" only fails that check via `rangeUnderflow` — `min={0}` would
                        let it through the trap even though save-time validation still rejects it. */}
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <label className="block text-xs font-bold text-slate-900 truncate">Amount Paid (PKR) <span className="text-red-500 font-bold">*</span></label>
                      {baId && (
                        <div className="flex items-center gap-1 text-[11px] font-medium text-slate-500 shrink-0">
                          <AccountBalanceTooltip baId={previewBaId ?? Number(baId)} refreshKey={balanceRefreshKey} hideLabel className="py-0 px-1 text-[10px] shadow-none border-none bg-transparent" />
                        </div>
                      )}
                    </div>
                    <input
                      type="number"
                      min={1}
                      required
                      value={amount || ''}
                      disabled={isViewMode || detailFieldsLocked}
                      onChange={e => setAmount(Math.max(0, parseInt(e.target.value) || 0))}
                      placeholder="Enter amount..."
                      className="soleria-input py-1 text-xs font-semibold font-mono"
                    />
                  </div>
                </div>

                {/* Row 4 — Paid-From Bank/Cheque Account & Optional Notes in the SAME line */}
                {(paymentMode === 'ONLINE' || paymentMode === 'CHEQUE_ISSUED' || paymentMode === 'CHEQUE_ENDORSED') && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-bold text-slate-900 mb-1">
                        {paymentMode === 'ONLINE'
                          ? 'Paid From Account'
                          : paymentMode === 'CHEQUE_ISSUED'
                            ? 'Paid From Bank Account'
                            : 'Select Cheque to Endorse'} <span className="text-red-500 font-bold">*</span>
                      </label>
                      <div className="relative">
                        <input
                          ref={sourceAccountTriggerRef}
                          type="text"
                          data-field-nav="true"
                          disabled={isViewMode || detailFieldsLocked}
                          value={sourceAccountSearchText}
                          onChange={e => setSourceAccountSearchText(e.target.value)}
                          onKeyDown={handleSourceAccountTriggerKeyDown}
                          placeholder={
                            paymentMode === 'CHEQUE_ENDORSED'
                              ? 'Type cheque no or press Enter to search...'
                              : 'Type bank/account name or press Enter to search...'
                          }
                          className="soleria-input py-1 pr-9 text-xs font-medium"
                        />
                        <button
                          type="button"
                          disabled={isViewMode || detailFieldsLocked}
                          onClick={openSourceAccountModal}
                          title="Browse all accounts/cheques"
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                        >
                          <ChevronDown size={16} />
                        </button>
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-900 mb-1">
                        {paymentMode === 'ONLINE' ? 'Online Reference Code / Details' : 'Details / Optional Notes'}
                      </label>
                      <input
                        type="text"
                        value={details}
                        disabled={isViewMode || detailFieldsLocked}
                        onChange={e => setDetails(e.target.value)}
                        placeholder={paymentMode === 'ONLINE' ? 'e.g. Alfa ref 980124' : 'Optional notes...'}
                        className="soleria-input py-1 text-xs"
                      />
                    </div>
                  </div>
                )}

                <SearchModal
                  isOpen={isSourceAccountModalOpen}
                  title={
                    paymentMode === 'ONLINE'
                      ? 'Select Paid-From Account'
                      : paymentMode === 'CHEQUE_ISSUED'
                        ? 'Select Drawn-On Bank Account'
                        : 'Select Cheque to Endorse'
                  }
                  options={paymentMode === 'CHEQUE_ENDORSED' ? endorsableCheques : bankOptions}
                  value={paymentMode === 'CHEQUE_ENDORSED' ? chequeId : bankId}
                  onSelect={selectSourceAccount}
                  onClose={() => setIsSourceAccountModalOpen(false)}
                  searchPlaceholder={
                    paymentMode === 'CHEQUE_ENDORSED'
                      ? 'Search cheque number or status...'
                      : 'Search account or bank name...'
                  }
                  initialSearch={sourceAccountModalSeed}
                />
              </form>

              {/* ── PN-01: the voucher's committed entry lines ──────────────────────────────────
                  Merged into the SAME card as the entry form, not a separate box below it — more
                  room to actually show entries. Always rendered — even with zero lines — matching
                  Purchase's own articles box, which shows its empty state ("No articles added
                  yet...") rather than disappearing entirely (per the user, 2026-08-26). */}
              <div className="mt-6 pt-5 border-t flex-1 min-h-0 flex flex-col" style={{ borderColor: 'var(--border-color)' }}>
                <h4 className="font-lora font-semibold text-slate-800 mb-3 shrink-0">
                  Entries in this Voucher
                  <span className="ml-2 text-xs bg-slate-200 text-slate-600 px-2 py-0.5 rounded-full font-mono font-bold">
                    {voucherLines.length}
                  </span>
                </h4>

                {/* G-04 (changes-14-09-26.md, 2026-09-15): only this table scrolls — everything
                    above (header, entry form) and below (totals footer) stays fixed, per the
                    client's own reference screenshot. */}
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
                        <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-right">Naam</th>
                        <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-center">Status</th>
                        <th className="sticky top-0 z-10 bg-slate-50 p-2.5 text-center" data-no-print>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {voucherLines.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="p-6 text-center text-slate-400 text-sm">
                            No payments added yet — fill the fields above and press Enter.
                          </td>
                        </tr>
                      ) : voucherLines.map(line => {
                        // "Editing" is the line currently pulled into the entry strip — no second
                        // piece of state to drift out of step with the form. "Selected" is the
                        // row a click picked for Edit/Edit Row (standard §5).
                        const isEditing = mode === 'edit' && entryIsDraft
                          && line.draft_id != null && expenseId === line.draft_id;
                        const isSelected = line.draft_id != null && line.draft_id === selectedLineId;
                        return (
                        <tr
                          // An unposted line has no expense_id yet (it lives in draft_expenses), so
                          // keying on expense_id alone gave every unposted row the same key — React
                          // then left old rows on screen after the voucher changed (count 0, totals 0,
                          // rows still showing; client screenshot 2026-12-16). Same shape as Receipts.
                          key={line.expense_id != null ? `e${line.expense_id}` : `d${line.draft_id}`}
                          ref={el => { if (line.draft_id != null) rowRefs.current[line.draft_id] = el; }}
                          // A click only SELECTS the row (what Edit/Edit Row act on next), in every
                          // state, and never loads it for editing (standard §5, superseding G-08's
                          // "no highlight").
                          onClick={() => { if (line.draft_id != null) setSelectedLineId(prev => prev === line.draft_id ? null : line.draft_id); }}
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
                            {line.draft_id != null && line.draft_id === lastEnteredLineId && '▶'}
                          </td>
                          <td className="p-2.5 pl-3 font-mono text-xs text-slate-600">{line.account_code || '—'}</td>
                          <td className="p-2.5 font-semibold text-slate-800">{line.account_name || accountName(line.ba_id)}</td>
                          <td className="p-2.5 text-slate-600 text-xs">{line.remarks || '—'}</td>
                          {/* A line is paid by a cheque WE wrote (issued_cheque_no) or one we
                                received and handed on (endorsed_cheque_no) — never both. */}
                          <td className="p-2.5 font-mono text-xs text-slate-600">
                            {line.issued_cheque_no || line.endorsed_cheque_no || '—'}
                          </td>
                          <td className="p-2.5 text-center text-xs font-semibold text-slate-700">{line.payment_mode}</td>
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
                              {line.status === 'DRAFT' && (
                                // Detail-scope interaction — locked while mid-correction of a
                                // DIFFERENT line with Master selected (2026-08-31), same
                                // mirror-image gate as the entry strip fields above.
                                <RowActions
                                  onEdit={() => handleEditLine(line)}
                                  onDelete={() => {
                                    // The voucher's LAST entry: a voucher can't be empty, so this
                                    // deletes the whole voucher (standard §13).
                                    if (voucher && voucherLines.length === 1) {
                                      setEmptyingViaLastRow(true);
                                      setDeleteTarget({ kind: 'voucher', id: voucher.voucher_id, amount: Number(voucher.total_amount) });
                                      return;
                                    }
                                    setDeleteTarget(line.draft_id != null
                                      ? { kind: 'draft', id: line.draft_id, amount: Number(line.amount) }
                                      : { kind: 'expense', id: line.expense_id as number, amount: Number(line.amount) });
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

                {/* PN-03: ref-pic's small boxed totals — Total Cheque/Online/Cash on the bottom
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
                    <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Total Amount</label>
                    <input
                      type="text"
                      value={formatCurrency(Number(voucher?.total_amount ?? 0))}
                      disabled
                      className="soleria-input soleria-input-compact text-right font-mono font-bold"
                      // Light bar, not the dark navy fill — same fix as Reports Hub/Wage Run/
                      // Receipts (per the user, 2026-09-03).
                      style={{ width: '140px', color: 'var(--brand-gold)', background: '#ffffff', borderColor: 'var(--border-color)' }}
                    />
                  </div>
                </div>

                {voucherResult && voucherResult.data.failed.length > 0 && (
                  <div className="mt-4 p-3 rounded-lg bg-rose-50 border border-rose-200 shrink-0">
                    <p className="text-xs font-bold text-rose-900">
                      {/* Verb from the action that actually ran, and the "rest went through"
                          clause only when some entries really did — it read "could not be posted
                          — the rest went through" after an Unpost of a single-line voucher whose
                          only entry failed, which was wrong twice over. */}
                      {voucherResult.data.failed.length} entr{voucherResult.data.failed.length === 1 ? 'y' : 'ies'}
                      {' '}could not be {voucherResult.action === 'post' ? 'posted' : 'unposted'}
                      {(voucherResult.action === 'post'
                        ? voucherResult.data.posted?.length
                        : voucherResult.data.unposted?.length) ? ' — the rest went through' : ''}.
                    </p>
                    <ul className="mt-1.5 space-y-1">
                      {voucherResult.data.failed.map((f, i) => (
                        <li key={`${f.expense_id ?? ''}-${i}`} className="text-xs text-rose-800">
                          <span className="font-semibold">{f.account_name || `#${f.expense_id}`}</span>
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

      {/* Unposting a voucher that paid with an endorsed cheque necessarily reverses that
          endorsement — the money movement belongs to the allocation, not the expense, so undoing
          one without the other would leave the cheque spent against an unposted document. Said
          plainly here rather than done silently. */}
      {olderVoucherCheck.modal}
      <ConfirmModal
        isOpen={confirmEndorsementUnpost}
        title="This also reverses a cheque endorsement"
        body={(
          <>
            A line on this voucher pays with a cheque <strong>endorsed over to that account</strong>.
            Unposting will reverse that endorsement, putting the cheque back in
            {' '}<strong>Cheques in Hand</strong> and free to use again.
            <span className="block mt-1.5 text-xs text-slate-500">
              The endorsement and its reversal both stay in the ledger, so the history is kept.
            </span>
          </>
        )}
        confirmLabel="Reverse & unpost"
        busy={voucherBusy}
        onCancel={() => setConfirmEndorsementUnpost(false)}
        onConfirm={async () => {
          setConfirmEndorsementUnpost(false);
          await runUnpostVoucher(true);
        }}
      />

      <PasswordPromptModal
        isOpen={deleteTarget != null}
        onClose={() => { setDeleteTarget(null); setEmptyingViaLastRow(false); }}
        onSuccess={handleDeleteConfirmed}
        title="Delete Expense"
        subtitle={deleteTarget ? (deleteTarget.kind === 'voucher'
          ? emptyingViaLastRow
            ? `That was the voucher's last entry — a voucher can't be empty, so deleting it removes the WHOLE voucher (${formatCurrency(deleteTarget.amount)}). It cannot be undone. Confirm your password.`
            : `This deletes the WHOLE voucher and every entry on it (${formatCurrency(deleteTarget.amount)}) — not a single entry. It cannot be undone. Confirm your password.`
          : `Confirm your password to permanently delete this ${formatCurrency(deleteTarget.amount)} expense entry. This cannot be undone.`) : undefined}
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
              {findResults.map(v => (
                <li
                  key={v.voucher_id}
                  onClick={() => handleFindSelect(v)}
                  className="px-3 py-2 text-xs cursor-pointer hover:bg-amber-50/60 flex items-center justify-between gap-2"
                >
                  <span className="font-mono font-semibold text-slate-700">#{v.voucher_no}</span>
                  <span className="text-slate-400 truncate">{formatDate(v.voucher_date)} · {formatCurrency(Number(v.total_amount))}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${v.status === 'POSTED' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
                    {v.status === 'POSTED' ? 'posted' : 'unposted'}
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
