// @vitest-environment jsdom
/**
 * Every control in the shared header, footer and Sign In dialog has a hit area
 * of at least 44x44 px (WCAG 2.5.5 / Apple HIG), the purple buttons have a
 * focus ring that can be seen, and the dialog no longer links to the signer's
 * home page as a second way to sign up.
 *
 * Before this change, measured at 390 px in Chromium: logo link 104x26, Apps
 * 36x36, Sign In 78x39, user menu 46x38, footer links 16 tall, dialog close
 * 14x24, "Other login methods" 24 tall, theme toggle 41x29. The focus ring on .cloistr-btn was the browser default (3px
 * white), invisible on the light theme.
 *
 * jsdom applies the real stylesheet's cascade to getComputedStyle but does no
 * layout, so these tests check the declared minimums; the real-browser numbers
 * are in the merge request.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createElement as h, act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AuthProvider } from '@cloistr/auth';
import { Header } from './Header.js';
import { Footer } from './Footer.js';
import { LoginModal } from './LoginModal.js';
import { ThemeProvider } from './ThemeProvider.js';
import { ThemeToggle } from './ThemeToggle.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MIN = 44;
const SIGNER = 'https://signer.cloistr.xyz';
const css = (f: string) => readFileSync(resolve(__dirname, '../styles', f), 'utf8');

beforeAll(() => {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  const style = document.createElement('style');
  style.textContent = css('variables.css') + '\n' + css('components.css');
  document.head.appendChild(style);
});

let roots: Root[] = [];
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

/** px value of a computed length; jsdom leaves rem unconverted, 1rem = 16px. */
function px(v: string): number {
  if (v.endsWith('rem')) return parseFloat(v) * 16;
  if (v.endsWith('px')) return parseFloat(v);
  return 0;
}

/** The smallest box the element can have: its min/height and min/width. */
function hitArea(el: Element) {
  const s = getComputedStyle(el);
  const border = s.boxSizing === 'border-box';
  return {
    w: Math.max(px(s.minWidth), px(s.width)),
    h: Math.max(px(s.minHeight), px(s.height)),
    border,
  };
}

function expectHitArea(el: Element | null, what: string) {
  expect(el, `${what} must render`).toBeTruthy();
  const a = hitArea(el!);
  expect(a.border, `${what}: box-sizing must be border-box so padding counts inside the minimum`).toBe(true);
  expect(a.h, `${what}: height`).toBeGreaterThanOrEqual(MIN);
  expect(a.w, `${what}: width`).toBeGreaterThanOrEqual(MIN);
}

describe('header controls have a 44 px hit area', () => {
  it('signed out: logo link, Apps and Sign In', () => {
    const host = mount(h(Header));
    expectHitArea(host.querySelector('.cloistr-header-logo'), 'logo link');
    expectHitArea(host.querySelector('.cloistr-apps-trigger'), 'Apps');
    // A text button: its label makes it wide (78 px), so only height needs a minimum.
    const signIn = host.querySelector('.cloistr-header-right > button.cloistr-btn');
    expect(signIn?.textContent).toBe('Sign In');
    expect(getComputedStyle(signIn!).boxSizing).toBe('border-box');
    expect(hitArea(signIn!).h, 'Sign In: height').toBeGreaterThanOrEqual(MIN);
  });

  it('signed in: the user menu', () => {
    const host = mount(
      h(Header, { auth: { authenticated: true, pubkey: 'a'.repeat(64), onLogout() {}, onSignIn() {} } }),
    );
    expectHitArea(host.querySelector('.cloistr-user-menu-trigger'), 'user menu');
  });

  it('the theme toggle', () => {
    const host = mount(h(ThemeToggle));
    expectHitArea(host.querySelector('button'), 'theme toggle');
  });

  it('the Apps panel theme buttons', () => {
    const host = mount(h(Header));
    act(() => (host.querySelector('.cloistr-apps-trigger') as HTMLElement).click());
    const btns = document.querySelectorAll('.cloistr-apps-theme-btn');
    expect(btns.length).toBe(3);
    btns.forEach((b) => expect(hitArea(b).h, 'theme option height').toBeGreaterThanOrEqual(MIN));
  });
});

describe('footer links have a 44 px hit area', () => {
  it('Privacy, Terms and Source', () => {
    const host = mount(h(Footer));
    const links = host.querySelectorAll('.cloistr-footer-link');
    expect([...links].map((l) => l.textContent)).toEqual(['Privacy', 'Terms', 'Source']);
    links.forEach((l) => expectHitArea(l, `footer ${l.textContent}`));
  });
});

describe('Sign In dialog', () => {
  function open() {
    mount(h(LoginModal, { isOpen: true, onClose() {}, signerUrl: SIGNER }));
    return document.querySelector('.cloistr-modal') as HTMLElement;
  }

  it('close button, method buttons and "Other login methods" have a 44 px hit area', () => {
    const m = open();
    expectHitArea(m.querySelector('.cloistr-modal-close'), 'close');
    m.querySelectorAll('.cloistr-login-options > button').forEach((b) =>
      expect(hitArea(b).h, b.textContent!).toBeGreaterThanOrEqual(MIN),
    );
    expect(hitArea(m.querySelector('.cloistr-login-more-toggle')!).h).toBeGreaterThanOrEqual(MIN);
  });

  it('has no "Get started at signer" link: creating an account here is the one sign-up path', () => {
    // On signer.cloistr.xyz itself that link pointed at the page you were on,
    // and elsewhere it led to the same form as "New here? Create an account".
    const m = open();
    expect(m.textContent).not.toContain('Get started at');
    expect(m.textContent).not.toContain("Don't have a Nostr identity?");
    const hrefs = [...m.querySelectorAll('a')].map((x) => x.getAttribute('href'));
    expect(hrefs).not.toContain(SIGNER);
  });

  it('the sign-in choices themselves are unchanged', () => {
    const m = open();
    expect([...m.querySelectorAll('.cloistr-login-options > button')].map((b) => b.textContent)).toEqual([
      'Sign in with Cloistr',
      'New here? Create an account',
    ]);
    expect(m.querySelector('h2')!.textContent).toBe('Sign In');
  });
});

describe('the purple buttons have a visible keyboard focus ring', () => {
  const rule = (sel: string) => {
    const m = new RegExp(`(^|\\n)${sel.replace(/[.:]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css('components.css'));
    return m ? m[2] : null;
  };

  it('.cloistr-btn:focus-visible draws a 2 px ring in --cloistr-primary-text, offset from the button', () => {
    // The ring sits on the page background, so it uses the token that is
    // AA text on that background in both themes (#7c3aed on white, #966bf5
    // on #0f0f0f), never the white browser default.
    const r = rule('.cloistr-btn:focus-visible');
    expect(r, '.cloistr-btn:focus-visible rule must exist').toBeTruthy();
    expect(r).toMatch(/outline:\s*2px solid var\(--cloistr-primary-text\)/);
    expect(r).toMatch(/outline-offset:\s*2px/);
  });

  it('the header, footer and dialog links and icon buttons get the same ring', () => {
    for (const sel of [
      '.cloistr-header-logo:focus-visible',
      '.cloistr-apps-trigger:focus-visible',
      '.cloistr-footer-link:focus-visible',
      '.cloistr-modal-close:focus-visible',
      '.cloistr-login-more-toggle:focus-visible',
      '.cloistr-apps-theme-btn:focus-visible',
      '.cloistr-user-menu-trigger:focus-visible',
    ]) {
      expect(css('components.css'), sel).toContain(sel);
    }
  });
});
