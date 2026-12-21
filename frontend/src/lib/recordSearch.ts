/** Search box on the Receipts / Payments records tabs: every typed word must appear in at least one
 * of the record's fields (account name/code, details, remarks, the voucher's own remarks), in any
 * order and any case. An empty search matches everything. */
export function matchesRecordSearch(query: string, fields: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = fields.filter(Boolean).join('\n').toLowerCase();
  return words.every(w => haystack.includes(w));
}
