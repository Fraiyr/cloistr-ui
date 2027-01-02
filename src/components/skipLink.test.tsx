// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SkipLink } from './SkipLink.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../auth/index.js', () => ({ useNostrAuth: () => ({ authState: { isConnected: false } }) }));
vi.mock('./ServiceMenu.js', () => ({ ServiceMenu: () => h('button', null, 'Apps') }));
vi.mock('./UserMenu.js', () => ({ UserMenu: () => null }));
vi.mock('./NotificationBell.js', () => ({ NotificationBell: () => null }));
vi.mock('./LoginModal.js', () => ({ LoginModal: () => null }));
import { Header } from './Header.js';

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  history.replaceState(null, '', '/files#docs/7');
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = { signerUrl: 'https://signer.cloistr.xyz', baseDomain: 'cloistr.xyz', environment: 'production' };
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = (...page: ReactNode[]) => act(() => root.render(h('div', null, ...page)));
const press = () => act(() => host.querySelector<HTMLElement>('.cloistr-skip-link')!.click());

describe('Skip to content', () => {
  it('is the first thing Tab reaches in the shared header', () => {
    show(h(Header, {}), h('main', null, 'page'));
    const first = host.querySelector('a[href], button, input, [tabindex]')!;
    expect([first.className, first.textContent]).toEqual(['cloistr-skip-link', 'Skip to content']);
  });

  it('moves the focus to the main area, and leaves the address alone', () => {
    show(h('header', null, h(SkipLink)), h('main', null, 'page'));
    press();
    expect(document.activeElement).toBe(host.querySelector('main'));
    expect(location.hash).toBe('#docs/7');
  });

  it('finds a page that came after the header', () => {
    show(h('header', null, h(SkipLink)));
    show(h('header', null, h(SkipLink)), h('main', { tabIndex: 0 }, 'page'));
    press();
    expect(document.activeElement).toBe(host.querySelector('main'));
    expect(host.querySelector('main')!.tabIndex).toBe(0);
  });

  it('without a main area goes to what follows the header', () => {
    show(h('header', null, h(SkipLink)), h('div', { id: 'page' }, 'page'));
    press();
    expect(document.activeElement!.id).toBe('page');
  });
});
