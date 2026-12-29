// @vitest-environment jsdom
/**
 * The notification bell is part of the shared header in every app, signed-in
 * only, and works without an unread count.
 *
 * Before: the Header drew the bell only under a NotificationProvider, and only
 * Space mounted one, so Mail, Stash, Tasks, Vault, Me, Discover and the signer
 * had no bell. A provider had to pass a number (unreadCount was required), and
 * Tasks keeps none. The bell also showed while signed out.
 *
 * Now: signed in with no provider, the bell links to Space's notifications
 * page on this site, with no badge. A provider still overrides it (Space: its
 * mention count and in-app link), and its count is optional.
 *
 * Also: the app menu calls Stash "Stash", as the app and the front page do
 * (it said "Files"). The service id stays "files", which apps pass as
 * activeServiceId.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createElement as h, act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { Header } from './Header.js';
import { NotificationProvider, type NotificationState } from './NotificationProvider.js';
import { NotificationBell } from './NotificationBell.js';
import { ThemeProvider } from './ThemeProvider.js';
import { defaultServices } from '../lib/service-data.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUBKEY = 'a'.repeat(64);

function setSite(baseDomain: string, environment = 'production') {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: `https://signer.${baseDomain}`,
    baseDomain,
    environment,
  };
}

let roots: Root[] = [];
beforeEach(() => setSite('cloistr.xyz'));
afterEach(() => {
  act(() => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = '';
});

function mount(el: ReactElement): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(h(ThemeProvider, null, h(AuthProvider, null, el))));
  return host;
}

const signedIn = { authenticated: true, pubkey: PUBKEY, onLogout: () => {} };
const signedOut = { authenticated: false, onSignIn: () => {} };
const bell = (host: HTMLElement) => host.querySelector('.cloistr-notification-bell') as HTMLElement | null;
const withProvider = (value: NotificationState, el: ReactElement) =>
  h(NotificationProvider, { value, children: el });

describe('shared header bell', () => {
  it('signed in, with no provider: links to Space notifications, no badge', () => {
    const el = bell(mount(h(Header, { auth: signedIn, activeServiceId: 'tasks' })));
    expect(el).not.toBeNull();
    expect(el!.tagName).toBe('A');
    expect(el!.getAttribute('href')).toBe('https://space.cloistr.xyz/notifications');
    expect(el!.getAttribute('aria-label')).toBe('Notifications');
    expect(el!.querySelector('.cloistr-notification-badge')).toBeNull();
  });

  it('follows the site: staging links to staging Space', () => {
    setSite('staging.cloistr.xyz', 'staging');
    const el = bell(mount(h(Header, { auth: signedIn })));
    expect(el!.getAttribute('href')).toBe('https://space.staging.cloistr.xyz/notifications');
  });

  it('no auth prop and no Nostr session: no bell', () => {
    expect(bell(mount(h(Header, {})))).toBeNull();
  });

  it('signed out: no bell, with or without a provider', () => {
    expect(bell(mount(h(Header, { auth: signedOut })))).toBeNull();
    expect(
      bell(mount(withProvider({ unreadCount: 4, href: '/notifications' }, h(Header, { auth: signedOut })))),
    ).toBeNull();
  });

  it("signed in under a provider: the provider's count and link win (Space unchanged)", () => {
    const el = bell(
      mount(withProvider({ unreadCount: 4, href: '/notifications' }, h(Header, { auth: signedIn }))),
    );
    expect(el!.getAttribute('href')).toBe('/notifications');
    expect(el!.getAttribute('aria-label')).toBe('4 unread notifications');
    expect(el!.querySelector('.cloistr-notification-badge')?.textContent).toBe('4');
  });

  it('a provider may leave out the count: plain bell, no badge', () => {
    const host = mount(withProvider({ href: '/inbox' }, h(NotificationBell)));
    const el = bell(host)!;
    expect(el.getAttribute('href')).toBe('/inbox');
    expect(el.getAttribute('aria-label')).toBe('Notifications');
    expect(el.querySelector('.cloistr-notification-badge')).toBeNull();
  });

  it('there is exactly one bell in the header', () => {
    const host = mount(h(Header, { auth: signedIn }));
    expect(host.querySelectorAll('.cloistr-notification-bell')).toHaveLength(1);
  });
});

describe('app menu', () => {
  it('calls Stash "Stash", keeping the files id and the stash address', () => {
    const stash = defaultServices.find((s) => s.url === 'https://stash.cloistr.xyz');
    expect(stash).toEqual({ id: 'files', name: 'Stash', url: 'https://stash.cloistr.xyz' });
    expect(defaultServices.some((s) => s.name === 'Files')).toBe(false);
  });
});
