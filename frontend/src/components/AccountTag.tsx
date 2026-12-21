// Account shown on the Receipts / Payments records tabs: the code next to the name, so two accounts
// with the same name can be told apart (per the user, 2026-12-21).

export interface AccountRef { code?: string | null; name?: string | null }

export function AccountTag({ code, name }: AccountRef) {
  return (
    <span className="inline-flex items-baseline gap-1.5 min-w-0">
      {code && <span className="font-mono text-[10px] font-semibold text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded shrink-0">{code}</span>}
      <span className="font-medium text-slate-700 truncate">{name || '-'}</span>
    </span>
  );
}

/** The distinct accounts of a voucher's lines, in line order; the first `max` are listed, the rest
 * counted ("+N more"). */
export function AccountList({ accounts, max = 3 }: { accounts: AccountRef[]; max?: number }) {
  const seen = new Set<string>();
  const unique = accounts.filter(a => {
    const key = `${a.code ?? ''}|${a.name ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (unique.length === 0) return <span className="text-slate-400">-</span>;
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      {unique.slice(0, max).map(a => <AccountTag key={`${a.code}|${a.name}`} {...a} />)}
      {unique.length > max && <span className="text-[11px] text-slate-400 font-semibold">+{unique.length - max} more</span>}
    </div>
  );
}

/** Narrations on a records row: the voucher's own remarks, then each line's details/remarks, with
 * duplicates dropped; the first `max` are listed, the rest counted ("+N more"). */
export function NarrationList({ items, max = 3 }: { items: (string | null | undefined)[]; max?: number }) {
  const unique = [...new Set(items.map(t => (t ?? '').trim()).filter(Boolean))];
  if (unique.length === 0) return <span className="text-slate-400">-</span>;
  return (
    <div className="flex flex-col gap-0.5 text-xs text-slate-500">
      {unique.slice(0, max).map(t => <span key={t} className="truncate max-w-[22rem]" title={t}>{t}</span>)}
      {unique.length > max && <span className="text-[11px] text-slate-400 font-semibold">+{unique.length - max} more</span>}
    </div>
  );
}

/** Joins a line's details and remarks into one narration ("details · remarks"). */
export const lineNarration = (details?: string | null, remarks?: string | null) =>
  [details, remarks].map(t => (t ?? '').trim()).filter(Boolean).join(' · ');
