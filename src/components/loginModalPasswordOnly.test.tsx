// @vitest-environment jsdom
/** A "confirm it is you" step: password only, and the caller hears success or cancel, never both. */
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
vi.mock('../auth/index.js', () => ({
  useNostrAuth: () => ({ authState: { isConnected: true, isConnecting: false, pubkey: 'ab'.repeat(32), keys: [], error: null } }),
  useAuthHelpers: () => ({ isNip07Available: true }),
  isValidBunkerUrl: () => false,
}));
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
import { LoginModal, type SessionData } from './LoginModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let heard: string[];
let onSession: (data: SessionData) => void | Promise<void>;
let loginStatus: number;
let sent: Record<string, unknown>;

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const button = (label: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const escape = () =>
  act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
async function signIn() {
  for (const [id, v] of [['lf-username', 'alice'], ['lf-password', 'correct horse']]) {
    const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}

beforeEach(async () => {
  heard = [];
  loginStatus = 200;
  onSession = (d) => void heard.push(`session of ${d.username}`);
  (window as unknown as Record<string, unknown>).__CLOISTR_CONFIG__ = {
    signerUrl: 'https://signer.test',
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/options')) return res({ sealer: 'vault', choices: ['session', '30d'], split: false });
    if (url.endsWith('/users/login')) {
      sent = JSON.parse(String(init?.body));
      return loginStatus === 200 ? res({ token: 't', user: { id: 'u' } }) : res({ error: 'Wrong password' }, loginStatus);
    }
    return res({});
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      h(LoginModal, {
        isOpen: true,
        mode: 'session',
        passwordOnly: true,
        signerUrl: 'https://signer.test',
        onSession: (d) => onSession(d),
        onCancel: () => void heard.push('cancel'),
        onClose: () => void heard.push('close'),
      }),
    ),
  );
  await flush();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('offers the password and nothing else', () => {
  expect(modal().querySelector('#lf-password')).not.toBeNull();
  const buttons = [...modal().querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim());
  expect(buttons).toEqual(['Close', 'Cancel', 'Log In']);
  expect(modal().querySelector('#lf-stay')).toBeNull();
});

it('success: the session, no cancel', async () => {
  await signIn();
  expect(heard).toEqual(['session of alice', 'close']);
  expect(sent).toEqual({ username: 'alice', password: 'correct horse' });
});

it('cancel, by the button and by Escape', async () => {
  await act(async () => button('Cancel').click());
  expect(heard).toEqual(['cancel', 'close']);
  heard = [];
  await escape();
  expect(heard).toEqual(['cancel', 'close']);
});

it('a wrong password: neither, and it can be tried again', async () => {
  loginStatus = 401;
  await signIn();
  expect(heard).toEqual([]);
  expect(modal().textContent).toContain('Wrong password');
  loginStatus = 200;
  await signIn();
  expect(heard).toEqual(['session of alice', 'close']);
});

it('Escape while the caller is still working with the session is no cancel', async () => {
  let done!: () => void;
  onSession = () => new Promise<void>((r) => (done = r));
  await signIn();
  await escape();
  expect(heard).toEqual(['close']);
  done();
  await flush();
  expect(heard).not.toContain('cancel');
});

it('the caller could not use the session: said so, and closing is a cancel again', async () => {
  onSession = () => Promise.reject(new Error('That is another account'));
  await signIn();
  expect(modal().textContent).toContain('That is another account');
  await escape();
  expect(heard).toEqual(['cancel', 'close']);
});
