// @vitest-environment jsdom
/** The line about the Terms beside "Create an account": only where a site has switched it on. */
import { afterEach, describe, expect, it } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AuthProvider } from '@cloistr/auth';
import { LoginModal } from './LoginModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNER = 'https://signer.cloistr.xyz';
const TERMS = 'https://cloistr.xyz/terms';
const PRIVACY = 'https://cloistr.xyz/privacy';
const LINE = 'By creating an account you agree to the Terms and the Privacy page.';
const both = { terms: TERMS, privacy: PRIVACY };

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

function dialog(config: object, initialScreen: 'method' | 'signup') {
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER, baseDomain: 'cloistr.xyz', environment: 'production', ...config,
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(h(AuthProvider, null, h(LoginModal, { isOpen: true, onClose() {}, signerUrl: SIGNER, initialScreen }))));
  return document.querySelector('.cloistr-modal') as HTMLElement;
}
const line = (m: HTMLElement) => [...m.querySelectorAll('p')].find((p) => p.textContent === LINE);

describe.each(['method', 'signup'] as const)('on the %s screen', (screen) => {
  it.each([[true], ['true']])('switched on with %j: both links, in new tabs so that nothing typed is lost', (signupTerms) => {
    const links = [...line(dialog({ signupTerms, services: both }, screen))!.querySelectorAll('a')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Terms', TERMS], ['Privacy page', PRIVACY]]);
    links.forEach((a) => expect([a.target, a.rel]).toEqual(['_blank', 'noopener noreferrer']));
  });

  it.each<[string, object]>([
    ['by default', {}],
    ['with only the links set, as for the footer', { services: both }],
    ['switched off', { signupTerms: 'false', services: both }],
    ['without links, also on cloistr.xyz', { signupTerms: true }],
    ['without the Privacy page', { signupTerms: true, services: { terms: TERMS } }],
    ['without the Terms', { signupTerms: true, services: { privacy: PRIVACY } }],
    ['with a link that is not http(s)', { signupTerms: true, services: { ...both, terms: 'javascript:alert(1)' } }],
  ])('says nothing %s', (_what, config) => {
    const m = dialog(config, screen);
    expect(m.textContent).not.toContain('By creating an account');
    expect(m.querySelector('[aria-describedby="su-terms"]')).toBeNull();
  });
});

it('on the form a screen reader reads it with the button that creates the account', () => {
  const m = dialog({ signupTerms: true, services: both }, 'signup');
  const described = m.querySelector('button[type="submit"]')!.getAttribute('aria-describedby')!;
  expect(document.getElementById(described)).toBe(line(m));
});
