// @vitest-environment jsdom
/**
 * Sign out, then sign in again on the same page through the real
 * BackendAuthProvider: the shared session is saved (so other apps are signed
 * in) and is still there after a reload. A failed sign-in does not let an old
 * restore write the session back.
 *
 * Only the network and the signers are fake: fetch, the extension and bunker
 * signers, and signature checking. session.ts and signOut.ts are real.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createElement as h, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const { PK, OLD } = vi.hoisted(() => ({ PK: 'ab'.repeat(32), OLD: 'cd'.repeat(32) }));

const fakeSigner = {
  getPublicKey: () => Promise.resolve(PK),
  signEvent: (e: object) => Promise.resolve({ ...e, id: 'id', sig: 'sig' }),
};

vi.mock('../auth/index.js', () => ({
  AuthProvider: ({ children }: { children: unknown }) => children,
  useNostrAuth: () => ({
    authState: { isConnecting: false, isConnected: false, pubkey: null, activePubkey: null, method: null, keys: [], isSwitching: false },
    disconnect: vi.fn(),
    setActiveKey: vi.fn(),
    signer: null,
    registerKey: vi.fn(),
    setKeys: vi.fn(),
    connectNip46: vi.fn(),
    connectNip07: vi.fn().mockResolvedValue(undefined),
    bootstrapKeys: vi.fn().mockResolvedValue(false),
    connectViaNostrConnect: vi.fn().mockResolvedValue(false),
  }),
  useAuthHelpers: () => ({ isAuthenticated: false, isNip07Available: true }),
  isNip07Supported: () => true,
  connectNip07: vi.fn(() => Promise.resolve(fakeSigner)),
  connectNip46: vi.fn(() => Promise.resolve(fakeSigner)),
}));
vi.mock('nostr-tools/pure', () => ({ verifyEvent: () => true }));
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
vi.mock('./authRestorePolicy.js', () => ({ planPageLoadRestore: () => ({ offerExtensionInLoginUi: false }) }));
vi.mock('./AuthRestoreGate.js', () => ({ AuthRestoreGate: () => null, AuthPendingView: () => null }));

import { BackendAuthProvider, useBackendAuth } from './BackendAuthProvider.js';
import * as session from '../lib/session.js';
import { endSignerSession } from '../lib/signOut.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
declare const jsdom: { reconfigure(o: { url: string }): void };

const SIGNER = 'https://signer.cloistr.xyz';
const BUNKER = 'bunker://' + 'ef'.repeat(32) + '?relay=wss%3A%2F%2Frelay.test';
let verifyStatus = 200;

beforeAll(() => jsdom.reconfigure({ url: 'https://tasks.cloistr.xyz/' }));

let root: Root;
let auth: ReturnType<typeof useBackendAuth>;
function Grab() {
  auth = useBackendAuth();
  return null;
}

beforeEach(async () => {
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
  verifyStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      if (u.endsWith('/auth/challenge')) return new Response(JSON.stringify({ challenge: 'c', nonce: 'n' }));
      if (u.endsWith('/auth/verify')) {
        return verifyStatus === 200
          ? new Response(JSON.stringify({ access_token: 't', expires_at: new Date(Date.now() + 3600e3).toISOString(), user: { pubkey: PK } }))
          : new Response(JSON.stringify({ error: 'nope' }), { status: verifyStatus });
      }
      return new Response(JSON.stringify({}));
    }),
  );
  // A page that had a session, a restore that read it, then a sign-out.
  session.saveSharedSession({ method: 'nip07', pubkey: OLD });
  session.getSharedSession();
  await endSignerSession(SIGNER);
  expect(session.getSharedSession()).toBeNull();

  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(h(BackendAuthProvider, { config: { signerUrl: SIGNER }, children: h(Grab) })));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function afterReload() {
  vi.resetModules();
  const fresh = await import('../lib/session.js');
  return fresh.getSharedSession();
}

describe('signing in again on the same page, BackendAuthProvider', () => {
  it('with an extension: the shared session is saved and survives a reload', async () => {
    await act(async () => auth.loginWithExtension());
    expect(session.getSharedSession()).toMatchObject({ method: 'nip07', pubkey: PK });
    expect((await afterReload())?.pubkey).toBe(PK);
  });

  it('with a bunker address: the shared session is saved with the key and survives a reload', async () => {
    await act(async () => auth.loginWithBunker(BUNKER));
    expect(session.getSharedSession()).toMatchObject({ method: 'nip46', pubkey: PK, bunkerUrl: BUNKER });
    expect((await afterReload())?.pubkey).toBe(PK);
  });

  it('an extension sign-in that fails does not let an old restore write the session back', async () => {
    verifyStatus = 500;
    await act(async () => {
      await auth.loginWithExtension().catch(() => {});
    });
    expect(session.saveSharedSession({ method: 'nip07', pubkey: OLD }), 'the old restore').toBe(false);
    expect(session.getSharedSession()).toBeNull();
  });
});
