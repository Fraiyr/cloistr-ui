// @vitest-environment jsdom
/**
 * The Sign In dialog's connecting step (found by cloistr-tooling's walk):
 *
 * - It showed "Nostrconnect URI: nostrconnect://…&secret=…" and "Copy URI" to
 *   everyone. That is the one-time connect secret on screen, and an ordinary
 *   person never needs it. Now the link sits behind "Advanced: use another
 *   signer app", and even there the secret is masked; Copy still copies the
 *   real link.
 * - When the step failed or timed out it kept saying "Connecting your
 *   identity…" under the error. Now it says signing in didn't finish, with a
 *   Try again that re-runs the step.
 * - The close (X) button closes the dialog (a dialog that opened by itself on
 *   load in Tasks could not be closed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));

const authStateMock = {
  isConnecting: false,
  isConnected: false,
  pubkey: null as string | null,
  method: null as string | null,
  keys: [] as unknown[],
  error: null as string | null,
};

const SECRET = 'S3CR3Tvalue0123456789';
const URI = `nostrconnect://a1b2c3?relay=wss%3A%2F%2Frelay.test&secret=${SECRET}&name=Test`;

type OnUri = (uri: string, session: { cancel: () => void }) => Promise<void> | void;
/** What the fake connect step does after handing over the link. */
let connectOutcome: 'hang' | 'fail' = 'hang';
const connectViaNostrConnect = vi.fn(async (_p: unknown, onUri: OnUri) => {
  // As @cloistr/auth does: starting a connect (its CONNECTING action) clears the last error.
  authStateMock.error = null;
  await onUri(URI, { cancel: () => {} });
  if (connectOutcome === 'fail') {
    authStateMock.error = 'Connection timed out';
    return false;
  }
  return new Promise<boolean>(() => {});
});

vi.mock('../auth/index.js', () => ({
  useNostrAuth: () => ({
    authState: authStateMock,
    signer: null,
    registerKey: vi.fn(),
    setKeys: vi.fn(),
    setActiveKey: vi.fn(),
    connectNip46: vi.fn(),
    connectNip07: vi.fn(),
    bootstrapKeys: vi.fn().mockResolvedValue(false),
    connectViaNostrConnect,
  }),
  useAuthHelpers: () => ({ isAuthenticated: false, isNip07Available: false }),
  isNip07Supported: () => false,
  isValidBunkerUrl: () => false,
}));
vi.mock('../lib/username.js', () => ({ isValidHumanName: () => true }));
vi.mock('../lib/approveAfterListening.js', () => ({
  approveAfterListening: vi.fn(async (_s: unknown, go: () => Promise<Response>) => go()),
}));
vi.mock('../lib/runtimeConfig.js', () => ({
  getSignerUrl: () => 'https://signer.test',
  getSignerHostname: () => 'signer.test',
}));
vi.mock('../lib/staySignedIn.js', () => ({
  fetchStaySignedInOptions: () => Promise.resolve(null),
  stayFieldsForLogin: () => ({}),
  describeGrant: () => '',
  STAY_LABELS: {},
}));

import { LoginModal } from './LoginModal.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: () => Promise.resolve(body), headers: new Headers() }) as unknown as Response;

let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let onClose: ReturnType<typeof vi.fn>;
let clipboard: string[];

beforeEach(() => {
  authStateMock.error = null;
  connectOutcome = 'hang';
  connectViaNostrConnect.mockClear();
  fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/users/login')) return ok({ token: 'tok', user: {} });
    if (url.endsWith('/keys')) return ok([{ id: 'k1', is_primary: true }]);
    return ok({});
  });
  vi.stubGlobal('fetch', fetchMock);
  clipboard = [];
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: (t: string) => { clipboard.push(t); return Promise.resolve(); } },
    configurable: true,
  });
  onClose = vi.fn();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(h(LoginModal, { isOpen: true, onClose })));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const button = (text: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

/** Sign in with a password; stops on the connecting step. */
async function signInWithPassword() {
  act(() => button('Sign in')!.click());
  const set = (id: string, v: string) => {
    const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  set('lf-username', 'alice');
  set('lf-password', 'correct horse');
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

const logins = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/users/login')).length;

describe('the connecting step', () => {
  it('never shows the connect secret, and keeps the link behind "Advanced: use another signer app"', async () => {
    await signInWithPassword();
    expect(modal().textContent).toContain('Connecting your identity');
    expect(modal().innerHTML).not.toContain(SECRET);
    expect(modal().textContent).not.toMatch(/Nostrconnect URI|Copy URI/);

    const details = modal().querySelector('details.cloistr-connect-advanced') as HTMLDetailsElement;
    expect(details, 'the advanced disclosure').toBeTruthy();
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('Advanced: use another signer app');

    details.open = true;
    const code = details.querySelector('code')!.textContent!;
    expect(code).toContain('nostrconnect://a1b2c3');
    expect(code).not.toContain(SECRET);
    expect(code).toMatch(/secret=•+/);

    // Copy hands over the real link, secret included: that is what a signer app needs.
    const copy = [...details.querySelectorAll('button')].find((b) => /^Copy/.test(b.textContent!))!;
    act(() => copy.click());
    expect(clipboard).toEqual([URI]);
  });

  it('when it fails, says so plainly and Try again re-runs it', async () => {
    connectOutcome = 'fail';
    await signInWithPassword();
    expect(modal().textContent).toContain("Signing in didn't finish.");
    expect(modal().textContent).not.toContain('Connecting your identity');
    expect(modal().innerHTML).not.toContain(SECRET);
    expect(logins()).toBe(1);
    expect(connectViaNostrConnect).toHaveBeenCalledTimes(1);

    connectOutcome = 'hang';
    await act(async () => {
      button('Try again')!.click();
    });
    await act(async () => {});
    expect(logins()).toBe(2);
    expect(connectViaNostrConnect).toHaveBeenCalledTimes(2);
    expect(modal().textContent).toContain('Connecting your identity');
  });
});

describe('closing', () => {
  it('the X button closes the dialog', () => {
    act(() => (modal().querySelector('.cloistr-modal-close') as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
