import { useEffect } from 'react';

// Radix puts react-remove-scroll on its Overlay, and that injects a <style> element, which the engine CSP
// (no 'unsafe-inline' for styles) blocks. Our dialogs therefore render a plain overlay and lock scrolling with a class.
let locks = 0;
export function useScrollLock(): void {
  useEffect(() => {
    locks++;
    document.documentElement.classList.add('scroll-locked');
    return () => {
      locks--;
      if (locks === 0) document.documentElement.classList.remove('scroll-locked');
    };
  }, []);
}
