// @vitest-environment jsdom
/**
 * Passkey and Lightning, each with and without the consent step (the
 * signer's session exists after them, so the dialog connects through it):
 * the first sign-in works, then sign out and sign in again on the same page.
 * WebAuthn, the wallet (status polling) and the signer are faked at the
 * browser's edge. Then the ways each can stop short.
 *
 * Fake: fetch, and the relay-level auth layer (a small store that flips to
 * connected the way @cloistr/auth does). Real: SharedAuthProvider, LoginModal,
 * lib/session, lib/signOut.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.hoisted(() => {
  // LoginModal reads this at import: passkeys are offered where WebAuthn exists.
  (globalThis as unknown as { PublicKeyCredential: unknown }).PublicKeyCredential = class {};
});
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
import * as session from '../lib/session.js';
import { endSignerSession } from '../lib/signOut.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };

const SIGNER = 'https://signer.cloistr.xyz';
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
  await mountDialog(1);
});

async function mountDialog(key: number) {
  await act(async () =>
    root.render(
      h(SharedAuthProvider, {
        autoConnect: false,
        signerUrl: SIGNER,
        children: h(LoginModal, { key, isOpen: true, onClose, signerUrl: SIGNER }),
      }),
    ),
  );
}

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const modal = () => document.querySelector('.cloistr-modal') as HTMLElement;
const button = (text: string) =>
  [...modal().querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const flush = () => act(async () => {});
async function savedAndSurvivesReload(method: string) {
  await flush();
  expect(session.getSharedSession(), 'shared session saved').toMatchObject({ method, pubkey: PK });
  vi.resetModules();
  const fresh = await import('../lib/session.js');
  expect(fresh.getSharedSession()?.pubkey, 'after a reload').toBe(PK);
}
/** An old restore, begun before the sign-out, finishing now. */
const oldRestoreSaves = () => session.saveSharedSession({ method: 'nip46', pubkey: OLD });


// ── The browser's edge: WebAuthn, the wallet, the signer ──────────────────
let consentRequired = false;
let confirmAccount = false;
let lightningExpired = false;
let passkeyDismissed = false;
let connectFails = false;
function signerWithSession() {
  const base = globalThis.fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
  const res = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/v1/session')) return res({ authenticated: true });
      if (u.endsWith('/users/passkey/login/begin')) return res({ publicKey: { challenge: 'AAAA' }, session_id: 'pk' });
      if (u.endsWith('/users/passkey/login/finish')) return res({ ok: true });
      if (u.endsWith('/users/lightning/challenge')) return res({ lnurl: 'LNURL1TEST', k1: 'k', session_id: 'ln' });
      if (u.includes('/users/lightning/status')) {
        if (lightningExpired) return res({ status: 'expired' }, 400);
        return confirmAccount ? res({ success: false, status: 'confirm_account', username: 'alice' }) : res({ success: true });
      }
      if (u.endsWith('/users/lightning/confirm')) return res({ ok: true });
      if (u.endsWith('/nostrconnect/session')) {
        if (connectFails) {
          attempts[attempts.length - 1].fail('Timed out');
          return res({ error: 'Timed out' }, 504);
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { consent?: boolean };
        if (consentRequired && !body.consent) return res({ consent_required: true, app_id: 'tasks', app_name: 'Tasks' });
        attempts[attempts.length - 1].approve();
        return res({ success: true });
      }
      return base(url, init);
    }),
  );
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: {
      get: async () => passkeyDismissed ? Promise.reject(Object.assign(new Error('dismissed'), { name: 'NotAllowedError' })) : ({
        id: 'cred',
        rawId: new ArrayBuffer(4),
        type: 'public-key',
        response: {
          authenticatorData: new ArrayBuffer(4),
          clientDataJSON: new ArrayBuffer(4),
          signature: new ArrayBuffer(4),
          userHandle: null,
        },
      }),
    },
  });
}

async function settle() {
  for (let i = 0; i < 6; i++) await flush();
}
async function approveConsentIfAsked() {
  await settle();
  if (consentRequired) {
    expect(modal().textContent, 'the consent step').toContain('Tasks');
    await act(async () => button('Approve').click());
    await settle();
  }
}

async function passkey() {
  act(() => button('Other ways to sign in').click());
  await act(async () => button('Passkey').click());
  await approveConsentIfAsked();
}

async function lightning() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Lightning wallet').click());
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(2000); // the wallet signed; the dialog's next poll sees it
    });
    await settle();
    if (confirmAccount) {
      const yes = [...modal().querySelectorAll('.cloistr-lightning-confirm button')][0] as HTMLButtonElement;
      await act(async () => yes.click());
      await settle();
    }
    await approveConsentIfAsked();
  } finally {
    vi.useRealTimers();
  }
}

/** Sign in, sign out, sign in again on the same page. */
async function inOutIn(signIn: () => Promise<void>) {
  signerWithSession();
  await signIn();
  expect(session.getSharedSession(), 'first sign-in saved').toMatchObject({ pubkey: PK });

  await act(async () => {
    await endSignerSession(SIGNER);
    store.state = { ...off };
    store.listeners.forEach((l) => l());
  });
  expect(session.getSharedSession(), 'signed out').toBeNull();

  await mountDialog(2);
  await signIn();
  await savedAndSurvivesReload('nip46');
}

beforeEach(() => {
  consentRequired = false;
  confirmAccount = false;
  lightningExpired = false;
  passkeyDismissed = false;
  connectFails = false;
});

describe('passkey', () => {
  it('signs in, out, and in again; the session is saved and survives a reload', () => inOutIn(passkey));
  it('the same when the app asks for consent', async () => {
    consentRequired = true;
    await inOutIn(passkey);
  });
});

describe('Lightning wallet', () => {
  it('signs in, out, and in again; the session is saved and survives a reload', () => inOutIn(lightning));
  it('the same with the confirm-account step and consent', async () => {
    confirmAccount = true;
    consentRequired = true;
    await inOutIn(lightning);
  });
});

describe('an existing signer session (Try again after the connect failed: no credentials asked)', () => {
  const tryAgain = async () => {
    connectFails = true;
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Passkey').click());
    await settle();
    expect(session.getSharedSession()).toBeNull();
    connectFails = false;
    await act(async () => button('Try again').click());
    await approveConsentIfAsked();
  };
  it('signs in, out, and in again', () => inOutIn(tryAgain));
  it('the same when the app asks for consent', async () => {
    consentRequired = true;
    await inOutIn(tryAgain);
  });
});

describe('stopping short', () => {
  const notSignedIn = async () => {
    await settle();
    expect(store.state.isConnected).toBe(false);
    expect(session.getSharedSession()).toBeNull();
    expect(oldRestoreSaves(), 'the old restore').toBe(false);
  };
  /** Up to the consent step, then refuse. */
  const refuseConsent = async () => {
    consentRequired = true;
    signerWithSession();
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Passkey').click());
    await settle();
    expect(modal().textContent).toContain('Tasks');
    await act(async () => button('Cancel').click());
  };

  it('consent refused: not signed in, and a late approval of the same link changes nothing', async () => {
    await refuseConsent();
    await act(async () => attempts[0].approve());
    await notSignedIn();
  });

  it('consent refused once, then approved on a second try', async () => {
    await refuseConsent();
    await passkey();
    await savedAndSurvivesReload('nip46');
  });

  it('passkey prompt dismissed: not signed in, and it works on the next try', async () => {
    passkeyDismissed = true;
    signerWithSession();
    act(() => button('Other ways to sign in').click());
    await act(async () => button('Passkey').click());
    await notSignedIn();
    passkeyDismissed = false;
    await act(async () => button('Passkey').click());
    await settle();
    await savedAndSurvivesReload('nip46');
  });

  it('Lightning code expired: says so, not signed in', async () => {
    lightningExpired = true;
    signerWithSession();
    await lightning();
    expect(modal().textContent).toContain('expired');
    await notSignedIn();
  });
});
