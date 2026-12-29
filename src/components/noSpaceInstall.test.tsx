// @vitest-environment jsdom
/**
 * An install with no Space says so with an empty override:
 *
 *     window.__CLOISTR_CONFIG__ = { ..., services: { space: '' } }
 *
 * Then the app menu has no Space tile, and the shared bell (which, with no
 * NotificationProvider, links to Space's notifications page) is not drawn, so
 * nothing points at a Space that does not exist. An app's own provider still
 * draws its bell. The same empty value hides any other service's tile.
 *
 * Before: an empty value was dropped like any non-URL, so the default address
 * was used and the tile and bell pointed at space.<base domain>.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement as h, act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { Header } from './Header.js';
import { NotificationProvider } from './NotificationProvider.js';
import { ThemeProvider } from './ThemeProvider.js';
import { resolveServices } from '../lib/services.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const signedIn = { authenticated: true, pubkey: 'a'.repeat(64), onLogout: () => {} };

function install(services?: Record<string, string>) {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: 'https://signer.example.org',
    baseDomain: 'example.org',
    environment: 'production',
    ...(services ? { services } : {}),
  };
}

let roots: Root[] = [];
beforeEach(() => install());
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

/** The app menu's tiles by name, after opening it. */
function tiles(host: HTMLElement): Record<string, string> {
  act(() => host.querySelector<HTMLButtonElement>('.cloistr-apps-trigger')!.click());
  const out: Record<string, string> = {};
  document.querySelectorAll<HTMLAnchorElement>('.cloistr-apps-tile').forEach((a) => {
    out[a.title] = a.getAttribute('href')!;
  });
  return out;
}

const bell = (host: HTMLElement) => host.querySelector('.cloistr-notification-bell');

describe('no Space on this install (services.space is empty)', () => {
  it('without the setting: Space tile and bell point at space.<base domain>', () => {
    const host = mount(h(Header, { auth: signedIn }));
    expect(bell(host)!.getAttribute('href')).toBe('https://space.example.org/notifications');
    expect(tiles(host).Space).toBe('https://space.example.org');
  });

  it('the app menu has no Space tile, and the other tiles are unchanged', () => {
    install({ space: '' });
    const t = tiles(mount(h(Header, { auth: signedIn })));
    expect(t.Space).toBeUndefined();
    expect(t.Stash).toBe('https://stash.example.org');
    expect(t.Email).toBe('https://mail.example.org');
  });

  it('signed in with no provider: no bell', () => {
    install({ space: '' });
    expect(bell(mount(h(Header, { auth: signedIn })))).toBeNull();
  });

  it("an app's own provider still draws its bell", () => {
    install({ space: '' });
    const host = mount(
      h(NotificationProvider, { value: { href: '/inbox' }, children: h(Header, { auth: signedIn }) }),
    );
    expect(bell(host)!.getAttribute('href')).toBe('/inbox');
  });

  it('whitespace counts as empty', () => {
    install({ space: '   ' });
    expect(bell(mount(h(Header, { auth: signedIn })))).toBeNull();
  });

  it('resolveServices leaves it out too', () => {
    install({ space: '' });
    expect(resolveServices().map((s) => s.id)).not.toContain('space');
  });

  it('an empty value hides any service tile, e.g. Vault', () => {
    install({ vault: '' });
    const t = tiles(mount(h(Header, { auth: signedIn })));
    expect(t.Vault).toBeUndefined();
    expect(t.Space).toBe('https://space.example.org');
  });
});
