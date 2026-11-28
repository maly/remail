import { useRef } from 'react';

// Our dialogs and sheets are opened from state (no Radix Trigger), so on close Radix has no trigger to return focus to
// and it lands on <body>: a keyboard or screen-reader reader loses their place in a long edition. The content
// remembers the element that had focus when it mounted and returns focus there on close, if it is still in the page.
export function useReturnFocus(onCloseAutoFocus?: (e: Event) => void): (e: Event) => void {
  const opener = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : null,
  );
  return (e: Event) => {
    onCloseAutoFocus?.(e);
    if (e.defaultPrevented) return;
    const el = opener.current;
    if (el && el.isConnected) {
      e.preventDefault();
      el.focus({ preventScroll: true });
    }
  };
}
