// Report row selection (per the user, 2026-12-22 — as in the old software): clicking a body row of
// any report table — the report drawn on its page (.excel-print-table) or the print preview's
// sheets — outlines it in blue; clicking it again clears it, clicking another moves it, Up/Down move
// it within the same report. Installed once for the whole app (main.tsx), so every report gets it.
//
// The outline is a class on the row only (styled in index.css, hidden in print). It never reaches
// the print preview's hidden master copy, which is what actually prints/exports. Typing anywhere
// clears it: a search re-renders the rows, and a reused row element would otherwise carry the
// outline onto a different record.

const ROW = 'table.excel-print-table tbody tr, .report-preview-sheet tbody tr';
const SELECTED = 'report-row-selected';
const PRINT_MASTER = '#report-modal-print-content';

function clearSelection() {
  document.querySelectorAll(`tr.${SELECTED}`).forEach(r => r.classList.remove(SELECTED));
}

function select(row: HTMLTableRowElement) {
  clearSelection();
  row.classList.add(SELECTED);
  row.scrollIntoView({ block: 'nearest' });
}

// The rows the arrows walk: the whole preview (it spans page sheets), or the row's own table.
function rowsAround(row: HTMLTableRowElement): HTMLTableRowElement[] {
  const preview = row.closest('.report-modal-scroll-wrapper');
  if (preview) return Array.from(preview.querySelectorAll<HTMLTableRowElement>('.report-preview-sheet tbody tr'));
  const table = row.closest('table');
  return table ? Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr')) : [row];
}

const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export function installReportRowSelect() {
  document.addEventListener('click', (e) => {
    const target = e.target as Element | null;
    const row = target?.closest?.(ROW) as HTMLTableRowElement | null;
    if (!row || row.closest(PRINT_MASTER)) return;
    if (row.classList.contains(SELECTED)) clearSelection();
    else select(row);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || isTyping(e.target)) return;
    const current = document.querySelector<HTMLTableRowElement>(`tr.${SELECTED}`);
    if (!current || !current.isConnected) return; // nothing selected: arrows scroll as usual
    const rows = rowsAround(current);
    const at = rows.indexOf(current);
    if (at < 0) return;
    e.preventDefault();
    select(rows[Math.min(rows.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]);
  });

  document.addEventListener('input', clearSelection, true);
}
