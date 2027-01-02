// @vitest-environment jsdom
/**
 * The Sign In dialog behaves as a dialog for keyboard and screen-reader users
 * (found by cloistr-tooling's walk): it is announced as a modal dialog named by
 * its title, focus moves into it and cannot leave it with Tab, Escape closes
 * it, and closing returns focus to whatever had it before.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { LoginModal } from './LoginModal.js';
import { Modal } from './Modal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNER = 'https://signer.cloistr.xyz';

beforeAll(() => {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

/** A page with a button that opens the dialog; returns controls for it. */
function page() {
  const opener = document.createElement('button');
  opener.textContent = 'Sign In';
  document.body.appendChild(opener);
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const onClose = vi.fn();
  const render = (isOpen: boolean) =>
    act(() => root!.render(h(AuthProvider, null, h(LoginModal, { isOpen, onClose, signerUrl: SIGNER }))));
  render(false);
  opener.focus();
  return { opener, onClose, render };
}

const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement | null;
const inDialog = () => !!dialog()?.contains(document.activeElement);
const focusables = () =>
  [...dialog()!.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select, textarea')];
const key = (k: string, init: KeyboardEventInit = {}) => {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};

describe('the Sign In dialog as a dialog', () => {
  it('is announced as a modal dialog, named by its title', () => {
    const p = page();
    p.render(true);
    const d = dialog();
    expect(d, 'an element with role="dialog"').toBeTruthy();
    expect(d!.getAttribute('aria-modal')).toBe('true');
    const id = d!.getAttribute('aria-labelledby');
    expect(id, 'aria-labelledby').toBeTruthy();
    expect(document.getElementById(id!)!.textContent).toBe(d!.querySelector('h2')!.textContent);
  });

  it('takes focus when it opens', () => {
    const p = page();
    expect(document.activeElement).toBe(p.opener);
    p.render(true);
    expect(inDialog(), 'focus inside the dialog').toBe(true);
  });

  it('keeps Tab inside: from the last control to the first, and Shift+Tab back', () => {
    const p = page();
    p.render(true);
    const f = focusables();
    expect(f.length).toBeGreaterThan(1);
    f[f.length - 1].focus();
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(f[0]);
    expect(key('Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(f[f.length - 1]);
  });

  it('keeps focus inside when the screen changes under it', () => {
    const p = page();
    p.render(true);
    const create = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create an account')!;
    create.focus();
    act(() => create.click());
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Create your account');
    expect(inDialog(), 'focus inside the dialog after the screen changed').toBe(true);
  });

  it('closes on Escape', () => {
    const p = page();
    p.render(true);
    key('Escape');
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('gives focus back to what had it when it closes', () => {
    const p = page();
    p.render(true);
    expect(inDialog()).toBe(true);
    p.render(false);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(p.opener);
  });

  it('does nothing with Escape while closed', () => {
    const p = page();
    key('Escape');
    expect(p.onClose).not.toHaveBeenCalled();
  });
});

it('opened together with a Modal around it, it is the top one: Escape closes it first', () => {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const [modal, login] = [vi.fn(), vi.fn()];
  act(() => root!.render(h(AuthProvider, null,
    h(Modal, { isOpen: true, onClose: modal, title: 'Around', children: h(LoginModal, { isOpen: true, onClose: login, signerUrl: SIGNER }) }))));
  key('Escape');
  expect([login.mock.calls.length, modal.mock.calls.length]).toEqual([1, 0]);
});
