// @vitest-environment jsdom
/**
 * Sign out, then sign in again on the same page through the real Sign In
 * dialog inside the real SharedAuthProvider: its connect effect saves the
 * shared session (so other apps are signed in), and it is still there after a
 * reload. An old restore never writes the session back, whatever the sign-in
 * is doing.
 *
 * Fake: fetch, and the relay-level auth layer (a small store that flips to
 * connected the way @cloistr/auth does). Real: SharedAuthProvider, LoginModal,
 * lib/session, lib/signOut.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const { PK, OLD, URI } = vi.hoisted(() => ({
  PK: 'ab'.repeat(32),
  OLD: 'cd'.repeat(32),
  URI: 'nostrconnect://' + 'ef'.repeat(32) + '?relay=wss%3A%2F%2Frelay.test&secret=s3cret',
}));

// ── The relay-level auth layer, as a store every useNostrAuth() call shares ──
type AuthState = { isConnecting: boolean; isConnected: boolean; pubkey: string | null; activePubkey: string | null; method: string | null; keys: unknown[]; isSwitching: boolean; error: string | null };
const off: AuthState = { isConnecting: false, isConnected: false, pubkey: null, activePubkey: null, method: null, keys: [], isSwitching: false, error: null };
const store = vi.hoisted(() => ({ state: null as unknown as AuthState, listeners: new Set<() => void>() }));
function setAuth(patch: Partial<AuthState>) {
  store.state = { ...store.state, ...patch };
  store.listeners.forEach((l) => l());
}
const connected = (method: string) => setAuth({ isConnected: true, pubkey: PK, activePubkey: PK, method, error: null });
interface Attempt { approve(): void; fail(m: string): void }
let attempts: Attempt[] = [];

vi.mock('../auth/index.js', () => {
  const subscribe = (l: () => void) => {
    store.listeners.add(l);
    return () => store.listeners.delete(l);
  };
  const connectViaNostrConnect = async (_p: unknown, onUri: (uri: string, s: unknown) => void) => {
    setAuth({ error: null });
    let approve!: () => void;
    let fail!: (e: Error) => void;
    const approved = new Promise<void>((res, rej) => ((approve = res), (fail = rej)));
    approved.catch(() => {});
    attempts.push({ approve: () => approve(), fail: (m) => fail(new Error(m)) });
    onUri(URI, { approved, cancel: () => fail(new Error('Cancelled')) });
    try {
      await approved;
      connected('nip46');
    } catch (e) {
      setAuth({ error: (e as Error).message });
    }
  };
  return {
    AuthProvider: ({ children }: { children: unknown }) => children,
    useNostrAuth: () => {
      const authState = useSyncExternalStore(subscribe, () => store.state);
      return {
        authState,
        signer: null,
        disconnect: () => setAuth({ ...off }),
        setActiveKey: vi.fn(),
        registerKey: vi.fn(),
        setKeys: vi.fn(),
        bootstrapKeys: vi.fn().mockResolvedValue(false),
        connectNip07: async () => connected('nip07'),
        connectNip46: async () => connected('nip46'),
        connectViaNostrConnect,
      };
    },
    useAuthHelpers: () => ({ isAuthenticated: store.state.isConnected, isNip07Available: true }),
    isNip07Supported: () => true,
    isValidBunkerUrl: (u: string) => u.startsWith('bunker://'),
  };
});
vi.mock('qrcode', () => ({ default: { toCanvas: () => Promise.resolve() }, toCanvas: () => Promise.resolve() }));
vi.mock('../lib/approveAfterListening.js', () => ({
  approveAfterListening: async (_s: unknown, go: () => Promise<Response>) => go(),
}));
vi.mock('../lib/keySwitcher.js', () => ({
  useKeySwitcherBootstrap: () => ({
    resolveSigner: vi.fn(),
    bootstrapKeys: vi.fn().mockResolvedValue(false),
    pin: { pinnedPubkey: null, setPinnedPubkey: vi.fn(), clearPin: vi.fn() },
    isResolving: false,
    setIsResolving: vi.fn(),
    mintSignerForKey: vi.fn(),
    adoptSignerForReauth: vi.fn(),
  }),
}));
vi.mock('../lib/useRelayReconnect.js', () => ({ useRelayReconnect: () => {} }));
vi.mock('../lib/useSessionKeepAlive.js', () => ({ useSessionKeepAlive: () => {} }));
vi.mock('../lib/useSignerSessionHint.js', () => ({ useSignerSessionHint: () => null }));
vi.mock('./SignerReauthPrompt.js', () => ({ SignerReauthPrompt: () => null }));
vi.mock('./AuthRestoreGate.js', () => ({ AuthRestoreGate: () => null, AuthPendingView: () => null }));
vi.mock('../lib/staySignedIn.js', () => ({
  fetchStaySignedInOptions: () => Promise.resolve(null),
  stayFieldsForLogin: () => ({}),
  describeGrant: () => null,
  unsealSession: () => Promise.resolve(null),
  STAY_LABELS: {},
}));

import { SharedAuthProvider } from './SharedAuthProvider.js';
import { LoginModal } from './LoginModal.js';
import { useNostrAuth } from '../auth/index.js';
import * as session from '../lib/session.js';
import { endSignerSession } from '../lib/signOut.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };

const SIGNER = 'https://signer.cloistr.xyz';
const BUNKER = 'bunker://' + '12'.repeat(32) + '?relay=wss%3A%2F%2Frelay.test';
let loginStatus = 200;
let approvalStatus = 200;
let root: Root;
const onClose = vi.fn();

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));

beforeEach(async () => {
  store.state = { ...off };
  attempts = [];
  loginStatus = 200;
  approvalStatus = 200;
  onClose.mockClear();
  (window as unknown as { __CLOISTR_CONFIG__: object }).__CLOISTR_CONFIG__ = {
    signerUrl: SIGNER,
    baseDomain: 'cloistr.xyz',
    environment: 'production',
  };
  document.cookie.split(';').forEach((c) => {
    const n = c.split('=')[0].trim();
    if (n) document.cookie = `${n}=; domain=.cloistr.xyz; path=/; max-age=0`;
  });
  localStorage.clear();
  session.__resetSignOutWatch();
  const res = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/api/v1/session')) return res({ authenticated: false });
      if (u.endsWith('/users/login')) return loginStatus === 200 ? res({ token: 'tok', user: {} }) : res({ error: 'Wrong password' }, loginStatus);
      if (u.endsWith('/users/register')) return res({});
      if (u.endsWith('/keys')) return res([{ id: 'k1', is_primary: true }]);
      if (u.endsWith('/nostrconnect')) return res({}, approvalStatus);
      return res({});
    }),
  );
  // A page that had a session, a restore that read it, then a sign-out.
  session.saveSharedSession({ method: 'nip46', pubkey: OLD });
  session.getSharedSession();
  await endSignerSession(SIGNER);
  expect(session.getSharedSession()).toBeNull();

  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      h(SharedAuthProvider, {
        autoConnect: false,
        signerUrl: SIGNER,
        children: h(LoginModal, { isOpen: true, onClose, signerUrl: SIGNER }),
      }),
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const button = (text: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const flush = () => act(async () => {});
function type(id: string, v: string) {
  const el = modal().querySelector<HTMLInputElement>(`#${id}`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    modal().querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await flush();
}
async function passwordSignIn() {
  act(() => button('Sign in').click());
  type('lf-username', 'alice');
  type('lf-password', 'correct horse');
  await submit();
}
async function savedAndSurvivesReload(method: string) {
  await flush();
  expect(session.getSharedSession(), 'shared session saved').toMatchObject({ method, pubkey: PK });
  vi.resetModules();
  const fresh = await import('../lib/session.js');
  expect(fresh.getSharedSession()?.pubkey, 'after a reload').toBe(PK);
}
/** An old restore, begun before the sign-out, finishing now. */
const oldRestoreSaves = () => session.saveSharedSession({ method: 'nip46', pubkey: OLD });

describe('signing in again on the same page, Sign In dialog', () => {
  it('with a browser extension', async () => {
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Browser extension').click());
    await savedAndSurvivesReload('nip07');
  });

  it('with a remote signer (bunker address)', async () => {
    act(() => button('Other ways to sign in').click());
    act(() => button('Remote signer').click());
    type('bunker-url', BUNKER);
    await submit();
    await savedAndSurvivesReload('nip46');
  });

  it('with a password (the signer approves the connect link)', async () => {
    await passwordSignIn();
    await act(async () => attempts[0].approve());
    await savedAndSurvivesReload('nip46');
  });

  it('with a connect link approved in another signer app after the automatic approval failed', async () => {
    approvalStatus = 500;
    await passwordSignIn();
    expect(modal().textContent).toContain("Signing in didn't finish.");
    await act(async () => attempts[0].approve()); // approved on another device
    await savedAndSurvivesReload('nip46');
  });

  it('by creating an account', async () => {
    act(() => button('Create an account').click());
    type('su-username', 'alice');
    type('su-password', 'correct horse battery');
    type('su-password-confirm', 'correct horse battery');
    await submit();
    await act(async () => attempts[0].approve());
    await savedAndSurvivesReload('nip46');
  });
});

it('the page that holds the dialog goes as it connects: the sign-in still counts afterwards', async () => {
  // As an app's own /login page does: signed in, it is not rendered any more.
  const begun = vi.spyOn(session, 'beginSignIn');
  const LoginPage = () => (useNostrAuth().authState.isConnected ? null : h(LoginModal, { isOpen: true, onClose, signerUrl: SIGNER }));
  await act(async () =>
    root.render(h(SharedAuthProvider, { autoConnect: false, signerUrl: SIGNER, children: h(LoginPage) })),
  );
  act(() => button('Other ways to sign in').click());
  await act(async () => button('Browser extension').click());
  await flush();
  expect(modal()).toBeNull();
  const signIn = begun.mock.results[begun.mock.results.length - 1].value as session.SignInAttempt;
  expect(session.checkSharedSave({ method: 'nip07', pubkey: PK }, { signIn })).toBe('ok');
  begun.mockRestore();
});

describe('a sign-in given up does not let an old restore back in', () => {
  it('a wrong password', async () => {
    loginStatus = 401;
    await passwordSignIn();
    expect(oldRestoreSaves()).toBe(false);
    expect(session.getSharedSession()).toBeNull();
  });

  it('Cancel while connecting', async () => {
    await passwordSignIn();
    await act(async () => button('Cancel').click());
    expect(oldRestoreSaves()).toBe(false);
  });

  it('nor while it is still under way', async () => {
    await passwordSignIn();
    expect(oldRestoreSaves()).toBe(false);
    await act(async () => attempts[0].approve());
    expect(oldRestoreSaves()).toBe(false);
    await savedAndSurvivesReload('nip46');
  });

  it('connecting timed out, then the extension accepted, then Escape: the good session stays', async () => {
    await passwordSignIn();
    await act(async () => attempts[0].fail('Timed out'));
    await act(async () => button('Cancel').click());
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Browser extension').click());
    await flush();
    expect(onClose, 'the dialog closes itself').toHaveBeenCalledTimes(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await savedAndSurvivesReload('nip07');
  });

  it('an invalid bunker address', async () => {
    act(() => button('Other ways to sign in').click());
    act(() => button('Remote signer').click());
    type('bunker-url', 'nonsense');
    await submit();
    expect(oldRestoreSaves()).toBe(false);
  });
});
