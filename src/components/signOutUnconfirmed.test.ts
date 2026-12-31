/**
 * Signing out when the signer hangs or fails.
 *
 * The user menu waited for the signer's answer with no limit, and an error
 * answer looked like a plain success. Now sign-out is bounded, says when the
 * signer did not confirm, and no session is restored until it has.
 *
 * Real menu, providers and cookies. Only @cloistr/auth and the network are fake.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement as h, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };

const PK = 'ab'.repeat(32);
const PK_B = 'cd'.repeat(32);
const SIGNER = 'https://signer.cloistr.xyz';
const LOGOUT = `${SIGNER}/api/v1/users/session/logout`;
const SIGNED_OUT = { pubkey: null, activePubkey: null, keys: [], isConnected: false, isConnecting: false, isSwitching: false, method: null, error: null };
const SIGNED_IN = { ...SIGNED_OUT, pubkey: PK, activePubkey: PK, keys: [{ pubkey: PK, method: 'nip46' }], isConnected: true, method: 'nip46' };

// Read as LoginModal loads.
vi.hoisted(() => { (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential ??= class {}; });
const m = vi.hoisted(() => ({ auth: {} as Record<string, any>, startNostrConnect: null as any }));
// The page-load restore opens its own signer session.
vi.mock('@cloistr/auth', async (orig) => ({
  ...(await orig<typeof import('@cloistr/auth')>()),
  startNostrConnect: () => m.startNostrConnect(),
}));
vi.mock('../auth/index.js', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => children,
  useNostrAuth: () => m.auth,
  useAuthHelpers: () => ({ isAuthenticated: m.auth.authState.isConnected, isNip07Available: true }),
  isNip07Supported: () => true,
  isNip46Supported: () => true,
  isValidBunkerUrl: () => true,
  connectNip07: vi.fn(),
  connectNip46: vi.fn(),
}));
vi.mock('../lib/nip05.js', () => ({ useNip05: () => null, forgetNip05: () => {}, getDefaultIdentityDomain: () => 'cloistr.xyz' }));
vi.mock('../lib/useRelayReconnect.js', () => ({ useRelayReconnect: () => {} }));
vi.mock('./SignerReauthPrompt.js', () => ({ SignerReauthPrompt: () => null }));

import { __resetSignOuts } from '../lib/signOut.js';
import { __resetSignOutWatch } from '../lib/session.js';
import { UserMenu } from './UserMenu.js';
import { LoginModal } from './LoginModal.js';
import { SharedAuthProvider } from './SharedAuthProvider.js';
import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';

type Reply = () => Promise<Response>;
const reply = (status: number, body: unknown = {}): Reply =>
  () => Promise.resolve(new Response(JSON.stringify(body), { status }));
const hang: Reply = () => new Promise(() => {});
const offline: Reply = () => Promise.reject(new TypeError('Failed to fetch'));

let root: Root;
let container: HTMLDivElement;
let logoutReply: Reply;
let calls: Array<{ url: string; init?: RequestInit }>;

/** The keys a sign-out names are signOutAccount.test.ts's business. */
const path = (url: string) => url.split('?')[0];
const count = (url: string) => calls.filter((c) => path(c.url) === url).length;
const marker = () => /cloistr_signed_out=\w/.test(document.cookie);
const notice = () => document.getElementById('cloistr-signout-notice');
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const render = (node: ReactNode) => act(async () => { root.render(node); });
const button = (within: ParentNode, label: string) =>
  [...within.querySelectorAll('button')].find((b) => b.textContent === label)!;

/** A page load: same cookies and storage, nothing in memory. */
async function load(node: ReactNode) {
  act(() => root.unmount());
  notice()?.remove();
  m.auth.authState = SIGNED_OUT;
  m.auth.signer = null;
  m.startNostrConnect.mockClear();
  root = createRoot(container);
  await render(node);
  await advance(40_000);
}

/** Signed out, and the signer did not confirm it. */
async function unconfirmedSignOut() {
  logoutReply = reply(502);
  await render(h(UserMenu));
  await clickSignOut();
  await advance(5_000);
  expect(marker()).toBe(true);
}

const find = (re: RegExp) => [...document.querySelectorAll('button')].find((b) => re.test(b.textContent ?? ''));

/** Sign in with a browser extension (key PK_B), through the real sign-in window. */
async function signInWithExtension() {
  m.auth.connectNip07 = vi.fn(async () => {
    m.auth.authState = { ...SIGNED_IN, pubkey: PK_B, activePubkey: PK_B, keys: [{ pubkey: PK_B, method: 'nip07' }], method: 'nip07' };
    document.cookie = `cloistr_auth_method=nip07; domain=.cloistr.xyz; path=/; secure`;
    document.cookie = `cloistr_auth_pubkey=${PK_B}; domain=.cloistr.xyz; path=/; secure`;
  });
  if (!find(/extension/i)) await act(async () => find(/other ways to sign in/i)!.click());
  await act(async () => find(/extension/i)!.click());
  expect(m.auth.connectNip07).toHaveBeenCalled();
  await advance(0);
}

/** Sign in to the signer with a password, through the same window. */
async function signInWithPassword() {
  if (!document.querySelector('input[type=password]')) await act(async () => find(/^sign in$/i)!.click());
  const form = document.querySelector('input[type=password]')!.closest('form')!;
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(count(`${SIGNER}/api/v1/users/login`)).toBe(1);
  await advance(0);
}

async function clickSignOut() {
  await act(async () => container.querySelector<HTMLButtonElement>('.cloistr-user-menu-trigger')!.click());
  const item = document.querySelector<HTMLButtonElement>('.cloistr-user-menu-logout')!;
  await act(async () => item.click());
  return item;
}

beforeEach(() => {
  __resetSignOuts();
  __resetSignOutWatch();
  vi.useFakeTimers();
  jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' });
  (window as any).__CLOISTR_CONFIG__ = { signerUrl: SIGNER };
  m.auth = {
    authState: SIGNED_IN,
    signer: null,
    disconnect: vi.fn(async () => { m.auth.authState = SIGNED_OUT; m.auth.signer = null; }),
    connectViaNostrConnect: vi.fn(async () => { throw new Error('no relay in this test'); }),
    setActiveKey: vi.fn(), setKeys: vi.fn(), registerKey: vi.fn(), connectNip07: vi.fn(), connectNip46: vi.fn(),
  };
  m.startNostrConnect = vi.fn(() => { throw new Error('no relay in this test'); });
  calls = [];
  logoutReply = reply(200);
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (path(url) === LOGOUT) return logoutReply();
    if (url === `${SIGNER}/api/v1/users/login`) return reply(200, { token: 'signer-token' })();
    // The signer still holds this browser's session.
    if (url === `${SIGNER}/api/v1/session`) return reply(200, { authenticated: true })();
    if (url === `${SIGNER}/api/v1/keys`) return reply(200, { keys: [{ id: 'k1', pubkey: PK, is_primary: true }] })();
    return reply(404)();
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  for (const c of document.cookie.split('; ')) {
    document.cookie = `${c.split('=')[0]}=; domain=.cloistr.xyz; path=/; max-age=0`;
  }
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const FAILURES: Array<[string, Reply]> = [
  ['hangs', hang], ['answers 500', reply(500)], ['answers 502', reply(502)], ['cannot be reached', offline],
];

describe('user menu', () => {
  it.each(FAILURES)('signer %s: signs out within 5 seconds and says what is not known', async (_, answer) => {
    logoutReply = answer;
    await render(h(UserMenu));
    await clickSignOut();
    await advance(5_000);
    expect(m.auth.disconnect).toHaveBeenCalledTimes(1);
    expect(notice()?.getAttribute('role')).toBe('alert');
    expect(notice()?.textContent).toMatch(/did not confirm.*Other apps or devices may still be signed in/);
  });

  it.each(FAILURES)("signer %s: the app's own sign-out runs", async (_, answer) => {
    logoutReply = answer;
    const onLogout = vi.fn();
    await render(h(UserMenu, { pubkey: PK, onLogout }));
    await clickSignOut();
    await advance(5_000);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('signer confirms: signs out at once, with no notice', async () => {
    await render(h(UserMenu));
    await clickSignOut();
    await advance(0);
    expect(m.auth.disconnect).toHaveBeenCalledTimes(1);
    expect(notice()).toBeNull();
  });

  it('the request outlives the page, and is not cancelled at the limit', async () => {
    logoutReply = hang;
    await render(h(UserMenu));
    await clickSignOut();
    await advance(6_000);
    const { init } = calls.find((c) => path(c.url) === LOGOUT)!;
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', keepalive: true });
    expect(init!.signal?.aborted ?? false).toBe(false);
  });

  it('signs out of the app at once, before the signer answers', async () => {
    logoutReply = hang;
    document.cookie = 'cloistr_auth_method=nip46; domain=.cloistr.xyz; path=/; secure';
    document.cookie = `cloistr_auth_pubkey=${PK}; domain=.cloistr.xyz; path=/; secure`;
    let cookiesThen = '';
    const onLogout = vi.fn(() => { cookiesThen = document.cookie; });
    await render(h(UserMenu, { pubkey: PK, onLogout }));
    await clickSignOut(); // no time passes
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(count(LOGOUT), 'the signer was asked').toBe(1);
    // An app that changes page in its sign-out: the next page must find this.
    expect(cookiesThen).toContain(`cloistr_signed_out=${PK}`);
    expect(cookiesThen).not.toContain('cloistr_auth_pubkey');
    await advance(5_000);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(notice()).not.toBeNull();
  });

  it("an app's sign-out that throws does not stop the rest", async () => {
    logoutReply = reply(502);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(h(UserMenu, { pubkey: PK, onLogout: () => { throw new Error('app bug'); } }));
    await clickSignOut();
    await advance(0);
    expect(marker()).toBe(true);
    expect(notice()).not.toBeNull();
  });

  it('a second click while waiting does nothing', async () => {
    logoutReply = hang;
    const onLogout = vi.fn(); // an app whose menu is still there
    await render(h(UserMenu, { pubkey: PK, onLogout }));
    const item = await clickSignOut();
    await act(async () => item.click());
    expect(container.querySelector<HTMLButtonElement>('.cloistr-user-menu-trigger')!.disabled).toBe(true);
    await advance(5_000);
    expect(count(LOGOUT)).toBe(1);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});

describe('the notice', () => {
  async function unconfirmed() {
    logoutReply = reply(502);
    await render(h(UserMenu));
    await clickSignOut();
    await advance(0);
    expect(notice()).not.toBeNull();
  }

  it('goes when a late confirmation arrives', async () => {
    let answer!: (r: Response) => void;
    logoutReply = () => new Promise((resolve) => { answer = resolve; });
    await render(h(UserMenu));
    await clickSignOut();
    await advance(5_000);
    expect(notice()).not.toBeNull();
    answer(new Response('{}'));
    await advance(0);
    expect(notice()).toBeNull();
  });

  it('can ask the signer again', async () => {
    await unconfirmed();
    logoutReply = reply(200);
    await act(async () => button(notice()!, 'Try again').click());
    await advance(0);
    expect(count(LOGOUT)).toBe(2);
    expect(notice()).toBeNull();
  });

  it('survives a page load until it is dismissed', async () => {
    await unconfirmed();
    await load(h(SharedAuthProvider, null, 'app'));
    expect(notice()).not.toBeNull();
    act(() => button(notice()!, 'Dismiss').click());
    expect(notice()).toBeNull();
    await load(h(SharedAuthProvider, null, 'app'));
    expect(notice()).toBeNull();
  });
});

describe('the page changes before the signer has answered', () => {
  const leaveWhileWaiting = async (then: Reply) => {
    logoutReply = hang;
    await render(h(UserMenu));
    await clickSignOut();
    logoutReply = then;
    await load(h(SharedAuthProvider, null, 'app'));
  };

  it('the next page stays signed out, and says so if the signer still does not confirm', async () => {
    await leaveWhileWaiting(reply(502));
    expect(m.startNostrConnect).not.toHaveBeenCalled();
    expect(notice()?.textContent).toMatch(/did not confirm/);
    await load(h(SharedAuthProvider, null, 'app'));
    expect(notice(), 'until it is dismissed').not.toBeNull();
  });

  it('the next page says nothing when the signer confirms there', async () => {
    await leaveWhileWaiting(reply(200));
    expect(notice()).toBeNull();
    expect(marker()).toBe(false);
  });
});

describe.each([
  ['SharedAuthProvider', () => h(SharedAuthProvider, null, 'app')],
  ['BackendAuthProvider', () => h(BackendAuthProvider, null, 'app')],
])('%s on the next page load', (_, app) => {
  it('restores the signer session when nobody signed out (control)', async () => {
    await load(app());
    expect(m.startNostrConnect).toHaveBeenCalled();
  });

  it.each(FAILURES)('does not sign the user back in after the signer %s', async (__, answer) => {
    logoutReply = answer;
    await render(h(UserMenu));
    await clickSignOut();
    await advance(5_000);
    await load(app());
    expect(m.startNostrConnect).not.toHaveBeenCalled();
    expect(container.textContent).toBe('app');
  });

  it('also when the page closed before the signer answered', async () => {
    logoutReply = hang;
    await render(h(UserMenu));
    await clickSignOut();
    await load(app());
    expect(m.startNostrConnect).not.toHaveBeenCalled();
  });

  it('restores again once a password sign-in has replaced the session', async () => {
    await unconfirmedSignOut();
    await load(h('div', null, app(), h(LoginModal, { isOpen: true, onClose: () => {} })));
    await signInWithPassword();
    expect(marker()).toBe(false);
    await load(app());
    expect(m.startNostrConnect).toHaveBeenCalled();
  });

  it('an extension sign-in does not lift it: nothing is restored on later loads', async () => {
    await unconfirmedSignOut();
    await load(h('div', null, app(), h(LoginModal, { isOpen: true, onClose: () => {} })));
    await signInWithExtension();
    expect(marker()).toBe(true);
    expect(notice()).toBeNull();
    for (let i = 0; i < 2; i++) {
      await load(app());
      expect(m.startNostrConnect).not.toHaveBeenCalled();
      expect(marker()).toBe(true);
    }
    // The extension sign-in is untouched.
    expect(document.cookie).toContain(`cloistr_auth_pubkey=${PK_B}`);
  });

  it('asks the signer again on page load, and stops once it confirms', async () => {
    await unconfirmedSignOut();
    let before = count(LOGOUT);
    await load(app());
    expect(count(LOGOUT)).toBe(before + 1);
    expect(marker()).toBe(true);
    logoutReply = reply(200);
    await load(app());
    expect(marker()).toBe(false);
    expect(notice()).toBeNull();
    before = count(LOGOUT);
    await load(app());
    expect(count(LOGOUT)).toBe(before);
  });

  it('restores again after a confirmed sign-out and a sign-in elsewhere', async () => {
    await render(h(UserMenu));
    await clickSignOut();
    await advance(0);
    await load(app());
    expect(m.startNostrConnect).toHaveBeenCalled();
  });
});

describe('the sign-in window, without one of our providers', () => {
  const page = () => h(LoginModal, { isOpen: true, onClose: () => {} });

  it('a password sign-in clears the marker', async () => {
    await unconfirmedSignOut();
    await render(page());
    await signInWithPassword();
    expect(marker()).toBe(false);
  });

  it('an extension sign-in keeps it, and asks the signer again', async () => {
    await unconfirmedSignOut();
    await render(page());
    const before = count(LOGOUT);
    await signInWithExtension();
    expect(count(LOGOUT)).toBe(before + 1);
    expect(marker()).toBe(true);
  });

  it('an extension sign-in clears it once the signer confirms, and is itself untouched', async () => {
    await unconfirmedSignOut();
    await render(page());
    logoutReply = reply(200);
    await signInWithExtension();
    expect(marker()).toBe(false);
    expect(document.cookie).toContain(`cloistr_auth_pubkey=${PK_B}`);
    expect(m.auth.authState.pubkey).toBe(PK_B);
  });

  // Found on production by cloistr-address: signed in again 0.1 s after signing out,
  // and the late answer to the sign-out took the new session's cookie away.
  describe('a sign-out still under way', () => {
    const LOGIN = `${SIGNER}/api/v1/users/login`;
    const finishing = () => /Finishing your sign-out/.test(document.body.textContent ?? '');
    let answer: (r: Response) => void;
    const submit = async () => {
      if (!document.querySelector('input[type=password]')) await act(async () => find(/^sign in$/i)!.click());
      const form = document.querySelector('input[type=password]')!.closest('form')!;
      await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    };
    beforeEach(async () => {
      logoutReply = () => new Promise((resolve) => { answer = resolve; });
      await render(h(UserMenu));
      await clickSignOut();
      await render(page());
    });

    it('a password sign-in waits for its answer, and says so', async () => {
      await submit();
      await advance(1_000);
      expect([count(LOGIN), finishing()]).toEqual([0, true]);
      expect(calls.find((c) => path(c.url) === LOGOUT)!.init!.signal, 'never aborted').toBeUndefined();
      answer(new Response('{}'));
      await advance(100);
      expect([count(LOGIN), finishing()]).toEqual([1, false]);
    });

    it('it does not wait for ever, and the late answer changes nothing here', async () => {
      await submit();
      await advance(7_000);
      expect(count(LOGIN)).toBe(0);
      await advance(1_100);
      expect([count(LOGIN), marker()]).toEqual([1, false]);
      document.cookie = 'cloistr_signed_out=1; domain=.cloistr.xyz; path=/; secure'; // a later sign-out's
      answer(new Response('{}'));
      await advance(100);
      expect(marker()).toBe(true);
    });

    it('closed while it waits: nothing is sent', async () => {
      await submit();
      await render(h(LoginModal, { isOpen: false, onClose: () => {} }));
      answer(new Response('{}'));
      await advance(10_000);
      expect(count(LOGIN)).toBe(0);
    });

    it.each([
      ['a passkey', /passkey/i, '/users/passkey/login/begin'],
      ['Lightning', /lightning/i, '/users/lightning/challenge'],
    ])('%s waits too', async (_what, name, url) => {
      await render(h(LoginModal, { key: 'anew', isOpen: true, onClose: () => {} }));
      await act(async () => find(/other ways to sign in/i)!.click());
      await act(async () => find(name)!.click());
      await advance(1_000);
      expect([count(`${SIGNER}/api/v1${url}`), finishing()]).toEqual([0, true]);
      answer(new Response('{}'));
      await advance(100);
      expect(count(`${SIGNER}/api/v1${url}`)).toBe(1);
    });
  });

  it.each([
    ['answered meanwhile', true, 1_100, 0],
    ['never answered', false, 8_100, 0],
    ['stamped by a clock that runs ahead', false, 8_100, 6_000],
  ])('a sign-out under way in another tab, %s: the sign-in waits', async (_what, answered, until, ahead) => {
    document.cookie = 'cloistr_signed_out=1; domain=.cloistr.xyz; path=/; secure';
    document.cookie = `cloistr_signed_out_at=${Date.now() + ahead}; domain=.cloistr.xyz; path=/; secure`;
    await render(page());
    await act(async () => find(/^sign in$/i)!.click());
    const form = document.querySelector('input[type=password]')!.closest('form')!;
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await advance(1_000);
    expect(count(`${SIGNER}/api/v1/users/login`)).toBe(0);
    if (answered) document.cookie = 'cloistr_signed_out=; domain=.cloistr.xyz; path=/; max-age=0';
    await advance(until - 1_000);
    expect(count(`${SIGNER}/api/v1/users/login`)).toBe(1);
  });

  it('a sign-out here that failed is not waited for', async () => {
    await unconfirmedSignOut();
    await render(page());
    await signInWithPassword(); // sent at once, or it fails
  });
});

it('an extension session does not renew a signer session that should end', async () => {
  const ME = `${SIGNER}/api/v1/users/me`;
  m.auth.authState = { ...SIGNED_IN, method: 'nip07' };
  await render(h(SharedAuthProvider, null, 'app'));
  expect(count(ME)).toBe(1); // control
  await unconfirmedSignOut();
  act(() => root.unmount());
  root = createRoot(container);
  m.auth.authState = { ...SIGNED_IN, method: 'nip07' };
  await render(h(SharedAuthProvider, null, 'app'));
  expect(count(ME)).toBe(1);
});

describe('a restore still running when the user signs out', () => {
  it('is dropped, and does not count as signing in', async () => {
    let connected!: (signer: unknown) => void;
    const cancel = vi.fn();
    m.auth.authState = SIGNED_OUT;
    const approved = new Promise((r) => { connected = r; });
    m.startNostrConnect = vi.fn(() => ({ uri: 'nostrconnect://x', approved, cancel }));
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.endsWith('/nostrconnect/session') ? reply(200, { success: true })() : base(url, init));
    const app = () => h(BackendAuthProvider, null, h(UserMenu, { pubkey: PK, onLogout: () => {} }));
    await render(app());
    await advance(31_000); // past the gate: the app is on screen, the restore is not done
    logoutReply = reply(502);
    await clickSignOut();
    await advance(0);
    expect(cancel).toHaveBeenCalled();
    const signer = { getPublicKey: async () => PK, disconnect: vi.fn() };
    connected(signer); // it had already got through
    await advance(0);
    expect(m.auth.registerKey).not.toHaveBeenCalled();
    expect(signer.disconnect, 'its connection is closed').toHaveBeenCalled();
    expect(document.cookie).toContain(`cloistr_signed_out=${PK}`);
  });
});

describe('BackendAuthProvider.logout()', () => {
  let logout: () => void;
  const Probe = () => { logout = useBackendAuth().logout; return null; };

  it('called on its own: signs out at once, and reports a signer that fails', async () => {
    logoutReply = reply(502);
    await load(h(BackendAuthProvider, null, h(Probe)));
    localStorage.setItem('access_token', 'T');
    act(() => logout());
    expect(localStorage.getItem('access_token')).toBeNull();
    expect(m.auth.disconnect).toHaveBeenCalled();
    await advance(0);
    expect(notice()).not.toBeNull();
  });

  it('never sends the app token to the signer', async () => {
    await load(h(BackendAuthProvider, null, h(Probe)));
    localStorage.setItem('access_token', 'APP-TOKEN');
    act(() => logout());
    await advance(0);
    expect(count(LOGOUT)).toBe(1);
    for (const c of calls.filter(({ url }) => url.startsWith(SIGNER))) {
      expect(JSON.stringify([...new Headers(c.init?.headers)])).not.toMatch(/authorization|APP-TOKEN/i);
      expect(String(c.init?.body ?? '')).not.toContain('APP-TOKEN');
    }
  });

  it('called from the user menu: the signer is asked once', async () => {
    await load(h(BackendAuthProvider, null, h(Probe), h(UserMenu, { pubkey: PK, onLogout: () => logout() })));
    await clickSignOut();
    await advance(0);
    expect(count(LOGOUT)).toBe(1);
  });
});
