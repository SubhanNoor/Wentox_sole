import { useLayoutEffect, useRef } from 'react';

// A list page that opens one account/person in place (Business Ledger, Overall Trail, Vendor
// Report, ...) and has a "Back to list" button. Per the user (2026-12-09): coming back must put the
// list where it was left, not at the top. Opening the detail starts it at the top.
//
// The page scrolls inside AppLayout's <main class="app-main">, not the window. Its scrollTop is
// remembered on every scroll while the list is showing — reading it at the switch would be too
// late, since the shorter detail view has already clamped it by then. Going back, the list may
// still be loading (Vendor Report refetches its summary), so the restore retries for ~1.5s until
// the page is tall enough, and gives up as soon as the user scrolls it themselves.
export function useListScrollRestore(detailOpen: boolean) {
  const saved = useRef(0);
  const detailRef = useRef(detailOpen);
  const first = useRef(true);

  useLayoutEffect(() => {
    const main = document.querySelector<HTMLElement>('.app-main');
    if (!main) return;
    const onScroll = () => { if (!detailRef.current) saved.current = main.scrollTop; };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => main.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    detailRef.current = detailOpen;
    if (first.current) { first.current = false; return; }
    const main = document.querySelector<HTMLElement>('.app-main');
    if (!main) return;
    if (detailOpen) { main.scrollTop = 0; return; }

    const target = saved.current;
    if (target <= 0) { main.scrollTop = 0; return; }
    let frame = 0;
    let userMoved = false;
    const stop = () => { userMoved = true; };
    main.addEventListener('wheel', stop, { passive: true });
    main.addEventListener('keydown', stop);
    main.addEventListener('pointerdown', stop);
    const deadline = performance.now() + 1500;
    const tryRestore = () => {
      if (userMoved || detailRef.current) return cleanup();
      main.scrollTop = target;
      if (main.scrollTop >= target - 1 || performance.now() > deadline) return cleanup();
      frame = requestAnimationFrame(tryRestore);
    };
    function cleanup() {
      main!.removeEventListener('wheel', stop);
      main!.removeEventListener('keydown', stop);
      main!.removeEventListener('pointerdown', stop);
    }
    tryRestore();
    return () => { cancelAnimationFrame(frame); cleanup(); };
  }, [detailOpen]);
}
