/** Search box on the Receipts / Payments records tabs: every typed word must appear in at least one
 * of the record's fields (account name/code, details, remarks, the voucher's own remarks), in any
 * order and any case. An empty search matches everything. */
export function matchesRecordSearch(query: string, fields: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = fields.filter(Boolean).join('\n').toLowerCase();
  return words.every(w => haystack.includes(w));
}

/** Records-list order (per the user, 2026-12-29): by date, oldest first; same day → by number.
 * Dates are compared as their YYYY-MM-DD prefix; a record with no date sorts last. */
export function byDateThenNo(a: { date?: string | null; no?: number | null }, b: { date?: string | null; no?: number | null }): number {
  const da = (a.date ?? '').slice(0, 10) || '9999-99-99';
  const db = (b.date ?? '').slice(0, 10) || '9999-99-99';
  if (da !== db) return da < db ? -1 : 1;
  return (a.no ?? 0) - (b.no ?? 0);
}
