import type { MouseEvent } from 'react';

/**
 * "Skip to content": the first thing Tab reaches, seen only while it has the
 * focus. Header shows it, so every app has it and none needs one of its own.
 *
 * It goes to the page's <main>, looked up when pressed, as an app may show its
 * page later than its header. Without one it goes to what follows the header.
 */
export function SkipLink() {
  const skip = (e: MouseEvent<HTMLAnchorElement>) => {
    // Not a real jump: the address is the app's, and may hold its own fragment.
    e.preventDefault();
    const target =
      document.querySelector<HTMLElement>('main, [role="main"]') ??
      (e.currentTarget.closest('header')?.nextElementSibling as HTMLElement | null);
    if (!target) return;
    // Focusable by script only; without this the focus would stay on the link.
    if (!target.hasAttribute('tabindex')) target.tabIndex = -1;
    target.focus();
  };
  return (
    <a href="#main" className="cloistr-skip-link" onClick={skip}>
      Skip to content
    </a>
  );
}
