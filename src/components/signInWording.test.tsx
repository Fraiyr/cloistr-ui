// @vitest-environment jsdom
/**
 * The Sign In dialog says what each choice is, and a page such as the signer's
 * /register can open it straight on "Create your account".
 *
 * Wording agreed with cloistr-orchestrator (2026-12-29). The import-key line
 * matters most: pasting an nsec there hands the private key to Cloistr's
 * signer (import_nsec), and the form used to say nothing about it.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { createElement as h, act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { LoginModal, type LoginModalProps } from './LoginModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNER = 'https://signer.cloistr.xyz';
const IMPORT_KEY_NOTE =
  "Cloistr's signer will keep this key and sign with it for you. Only paste it if you want that.";

beforeAll(() => {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
});

let roots: Root[] = [];
afterEach(() => {
  act(() => roots.forEach((r) => r.unmount()));
  roots = [];
  document.body.innerHTML = '';
});

function render(el: ReactElement): Root {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(h(AuthProvider, null, el)));
  return root;
}

function dialog(props: Partial<LoginModalProps> = {}) {
  render(h(LoginModal, { isOpen: true, onClose() {}, signerUrl: SIGNER, ...props }));
  return document.querySelector('.cloistr-modal') as HTMLElement;
}

const button = (m: HTMLElement, text: string) => {
  const b = [...m.querySelectorAll('button')].find((x) => x.textContent === text);
  expect(b, `button "${text}"`).toBeTruthy();
  return b as HTMLButtonElement;
};

/** The muted line straight after a button, which says what it is. */
const noteAfter = (b: Element) => {
  const n = b.nextElementSibling;
  expect(n?.className, `note after "${b.textContent}"`).toBe('cloistr-login-option-note');
  return n!.textContent!.replace(/\s+/g, ' ').trim();
};

const text = (el: Element) => el.textContent!.replace(/\s+/g, ' ').trim();

describe('the sign-in choice', () => {
  it('is titled "Sign in or create an account"', () => {
    expect(dialog().querySelector('h2')!.textContent).toBe('Sign in or create an account');
  });

  it('offers "Sign in" then "Create an account", each with a line saying what it is', () => {
    const m = dialog();
    const choices = [...m.querySelectorAll('.cloistr-login-options > button')];
    expect(choices.map((b) => b.textContent)).toEqual(['Sign in', 'Create an account']);
    expect(noteAfter(choices[0])).toBe('With your Cloistr username and password.');
    expect(noteAfter(choices[1])).toBe(
      "Pick a username and password. We make your Nostr key and keep it in Cloistr's signer, so it works in every Cloistr app.",
    );
  });

  it('"Create an account" is a real secondary button, not a ghost button that reads as text', () => {
    const b = button(dialog(), 'Create an account');
    expect(b.className).toBe('cloistr-btn cloistr-btn-secondary');
  });

  it('the other ways to sign in are named plainly and explained', () => {
    const m = dialog();
    act(() => button(m, 'Other ways to sign in').click());
    expect(button(m, 'Fewer ways to sign in').getAttribute('aria-expanded')).toBe('true');
    expect(noteAfter(button(m, 'Remote signer'))).toBe(
      'Paste a bunker:// link from a signer app such as Amber or nsec.app.',
    );
    expect(noteAfter(button(m, 'Lightning wallet'))).toBe(
      'Scan a code with a wallet that supports LNURL-auth.',
    );
    // Passkey and Browser extension appear only where the browser has them,
    // which jsdom does not; their wording is checked against the source.
    expect(m.textContent).not.toMatch(/NIP-07|NIP-46|Bunker URL/);
  });

  it('passkey and browser extension wording, shown where the browser supports them', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, 'LoginModal.tsx'), 'utf8').replace(/\s+/g, ' ');
    expect(src).toContain("'Browser extension'");
    expect(src).toContain('A Nostr extension such as Alby or nos2x signs for you.');
    expect(src).toContain('The fingerprint, face or PIN you set up for Cloistr on this device.');
    expect(src).not.toContain('Browser Extension (NIP-07)');
  });

  it('the remote signer screen is titled "Remote signer"', () => {
    const m = dialog();
    act(() => button(m, 'Other ways to sign in').click());
    act(() => button(m, 'Remote signer').click());
    expect(m.querySelector('h2')!.textContent).toBe('Remote signer');
  });
});

describe('creating an account', () => {
  function signup() {
    const m = dialog();
    act(() => button(m, 'Create an account').click());
    return m;
  }

  it('is titled "Create your account" and says what happens', () => {
    const m = signup();
    expect(m.querySelector('h2')!.textContent).toBe('Create your account');
    expect(text(m.querySelector('.cloistr-signup-form > .cloistr-login-help')!)).toBe(
      'Pick a username and password. We make your Nostr key for you.',
    );
  });

  it('"I already have a Nostr key" says the signer will keep the pasted key', () => {
    const m = signup();
    expect(m.textContent).not.toContain(IMPORT_KEY_NOTE);
    act(() => button(m, 'I already have a Nostr key').click());
    expect(m.querySelector('#su-import-nsec')).toBeTruthy();
    expect(text(m.querySelector('.cloistr-import-key-note')!)).toBe(IMPORT_KEY_NOTE);
    // The note sits right under the key field, before anything else.
    expect(m.querySelector('#su-import-nsec')!.nextElementSibling!.className).toContain(
      'cloistr-import-key-note',
    );
  });
});

describe('initialScreen', () => {
  it("'signup' opens straight on Create your account, and Back goes to the sign-in choice", () => {
    const m = dialog({ initialScreen: 'signup' });
    expect(m.querySelector('h2')!.textContent).toBe('Create your account');
    act(() => button(m, 'Back').click());
    expect(m.querySelector('h2')!.textContent).toBe('Sign in or create an account');
  });

  it("'signup' starts every opening there, not only the first", () => {
    const props = { onClose() {}, signerUrl: SIGNER, initialScreen: 'signup' as const };
    const root = render(h(LoginModal, { ...props, isOpen: true }));
    act(() => button(document.querySelector('.cloistr-modal')!, 'Back').click());
    act(() => root.render(h(AuthProvider, null, h(LoginModal, { ...props, isOpen: false }))));
    act(() => root.render(h(AuthProvider, null, h(LoginModal, { ...props, isOpen: true }))));
    expect(document.querySelector('.cloistr-modal h2')!.textContent).toBe('Create your account');
  });

  it('left out, the dialog opens on the sign-in choice and keeps its screen across openings, as before', () => {
    const props = { onClose() {}, signerUrl: SIGNER };
    const root = render(h(LoginModal, { ...props, isOpen: true }));
    expect(document.querySelector('.cloistr-modal h2')!.textContent).toBe('Sign in or create an account');
    act(() => button(document.querySelector('.cloistr-modal')!, 'Create an account').click());
    act(() => root.render(h(AuthProvider, null, h(LoginModal, { ...props, isOpen: false }))));
    act(() => root.render(h(AuthProvider, null, h(LoginModal, { ...props, isOpen: true }))));
    expect(document.querySelector('.cloistr-modal h2')!.textContent).toBe('Create your account');
  });
});
