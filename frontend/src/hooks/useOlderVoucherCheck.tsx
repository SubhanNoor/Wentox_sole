import { useRef, useState } from 'react';
import ConfirmModal from '@/components/ConfirmModal';
import { formatDate } from '@/lib/utils';

/**
 * Asks before a NEW entry goes into a voucher dated before today (per the user, 2026-12-16).
 *
 * WHY: an entry always takes its voucher's date. On 9 Dec the client typed that day's payments into
 * the newest unposted voucher — #139, dated 7 Dec and left unposted overnight — so they were posted
 * as 7 Dec, and then entered again on a fresh 9 Dec voucher (paid twice in the books). Nothing on
 * screen said the entries were landing on an older day.
 *
 * Asked once per voucher per visit: after "Add to #N", later entries on that voucher go straight in.
 * The default choice (Enter) is a new voucher for today, since continuing is what went wrong.
 *
 * ask() resolves 'add' (add to the voucher on screen), 'new' (the caller starts a voucher dated
 * today and puts the entry there) or 'cancel' (nothing is saved; the typed entry stays).
 */
export type OlderVoucherChoice = 'add' | 'new' | 'cancel';

/** Today on this PC's own clock, YYYY-MM-DD — not UTC, which is still yesterday before 5 am here. */
export function localToday(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function useOlderVoucherCheck() {
  const [pending, setPending] = useState<{ no: number | string; date: string; resolve: (c: OlderVoucherChoice) => void } | null>(null);
  const acknowledged = useRef<number | null>(null);

  /** Resolves 'add' straight away when there is nothing to ask. */
  const ask = (voucher: { id: number; no: number | string; date: string } | null): Promise<OlderVoucherChoice> => {
    if (!voucher) return Promise.resolve('add');
    const day = String(voucher.date).slice(0, 10);
    if (day >= localToday() || acknowledged.current === voucher.id) return Promise.resolve('add');
    return new Promise((resolve) => setPending({
      no: voucher.no,
      date: day,
      resolve: (choice) => {
        if (choice === 'add') acknowledged.current = voucher.id;
        resolve(choice);
      },
    }));
  };

  const answer = (choice: OlderVoucherChoice) => {
    pending?.resolve(choice);
    setPending(null);
  };

  const modal = (
    <ConfirmModal
      isOpen={pending != null}
      title="This voucher is from an earlier day"
      body={pending && (
        <>
          You are adding to voucher <strong>#{pending.no}</strong> dated <strong>{formatDate(pending.date)}</strong>.
          {' '}Today is <strong>{formatDate(localToday())}</strong>. Entries take the voucher&apos;s date.
        </>
      )}
      confirmLabel="New voucher for today"
      extra={pending ? { label: `Add to #${pending.no}`, onClick: () => answer('add') } : undefined}
      onConfirm={() => answer('new')}
      onCancel={() => answer('cancel')}
    />
  );

  return { ask, modal };
}
