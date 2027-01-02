// @vitest-environment jsdom
/** An account without a Nostr key (Vault, e-mail only) has a menu too. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const someone = vi.hoisted(() => ({ pubkey: 'ab'.repeat(32) }));
vi.mock('../auth/index.js', () => ({
  // Somebody else is connected on this page with a key.
  useNostrAuth: () => ({
    authState: { isConnected: true, pubkey: someone.pubkey, activePubkey: someone.pubkey, method: 'nip46', keys: [{ pubkey: someone.pubkey, name: 'else' }] },
    disconnect: vi.fn(), setActiveKey: vi.fn(),
  }),
}));
vi.mock('./SharedAuthProvider.js', () => ({ useSharedSessionMaybe: () => null }));
vi.mock('./ServiceMenu.js', () => ({ ServiceMenu: () => null }));
vi.mock('./NotificationBell.js', () => ({ NotificationBell: () => null }));
vi.mock('./LoginModal.js', () => ({ LoginModal: () => null }));
import { Header } from './Header.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const asked = vi.fn(async () => new Response('{}'));
beforeEach(() => {
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = { signerUrl: 'https://signer.cloistr.xyz', baseDomain: 'cloistr.xyz', environment: 'production' };
  asked.mockClear();
  vi.stubGlobal('fetch', asked);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const trigger = () => document.querySelector<HTMLButtonElement>('.cloistr-user-menu-trigger')!;
const items = () => [...document.querySelectorAll('[role=menuitem]')].map((e) => e.textContent);
const press = (t: string) =>
  act(async () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find((e) => e.textContent === t)!.click());

it('shows who it is, Settings and Sign Out, and nothing of whoever has a key here', async () => {
  const onLogout = vi.fn(), onSettings = vi.fn();
  act(() => root.render(h(Header, { auth: { authenticated: true, name: 'anna@example.org', onLogout, onSettings } })));
  asked.mockClear();
  expect(trigger().getAttribute('aria-label')).toBe('Account menu for anna@example.org');
  expect(trigger().textContent).toBe('AN');
  act(() => trigger().click());
  expect(items()).toEqual(['Settings', 'Sign Out']);
  expect(document.querySelector('.cloistr-user-menu-header')!.textContent).toBe('anna@example.org');
  await press('Settings');
  expect(onSettings).toHaveBeenCalledTimes(1);
  act(() => trigger().click());
  await press('Sign Out');
  expect(onLogout).toHaveBeenCalledTimes(1);
  expect(asked, 'the session at the signer is not theirs to end').not.toHaveBeenCalled();
});

it('with a key the menu is as it was', () => {
  act(() => root.render(h(Header, { auth: { authenticated: true, pubkey: someone.pubkey, name: 'ignored' } })));
  act(() => trigger().click());
  expect(items()).toEqual(['Add account (soon)', 'Profile', 'Settings', 'Sign Out']);
  expect(document.querySelector('.cloistr-user-menu-header')!.textContent).toContain('Bunker');
});
