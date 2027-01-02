// @vitest-environment jsdom
/**
 * A page has one <main>, and its header and footer are outside it: screen
 * readers jump to it. AppShell had one of its own around everything, so Stash,
 * Docs, Sheets and Slides had two inside each other, and in Mail and Space the
 * header and footer were part of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AppShell } from './AppShell.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const show = (page: ReactNode) => act(() => root.render(page));
const mains = () => [...host.querySelectorAll('main, [role=main]')];

describe('AppShell and the main area of a page', () => {
  it('around the shell: the app has one, with none inside it', () => {
    show(h('main', null, h(AppShell, { serviceId: 'stash' } as never, h('p', null, 'files'))));
    expect(mains()).toHaveLength(1);
    expect(mains()[0].textContent).toContain('files');
  });

  it('inside the shell: the header and the footer stay out of it', () => {
    show(
      h(AppShell, { serviceId: 'email', nav: h('a', { href: '/' }, 'Inbox') } as never,
        h('header', null, 'top'), h('main', null, 'letters'), h('footer', null, 'bottom')),
    );
    expect(mains()).toHaveLength(1);
    expect(mains()[0].textContent).toBe('letters');
    expect(host.querySelector('header')!.closest('main')).toBeNull();
    expect(host.querySelector('footer')!.closest('main')).toBeNull();
  });
});
