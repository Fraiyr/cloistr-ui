/**
 * Tests that bootstrapKeys classifies signer HTTP responses correctly:
 * - 401/403 → returns false (not authenticated, not an error)
 * - 500/502/503/429 → throws CONNECTION_FAILED (server error, retryable)
 * - network error → throws CONNECTION_FAILED (retryable)
 *
 * Without the !keysRes.ok guard, 502/503/429/500 fell through to
 * signerKeys.length === 0 → return false, which meant a signed-in user
 * hitting a signer roll landed signed-out with no retry and no recovery
 * screen.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';

vi.mock('../auth/index.js', () => ({
  useNostrAuth: () => ({
    authState: {
      keys: [],
      isConnected: false,
      pubkey: null,
      method: null,
      activePubkey: null,
      isSwitching: false,
    },
    signer: null,
    setKeys: vi.fn(),
    setActiveKey: vi.fn(),
    connectNip46: vi.fn().mockResolvedValue(null),
    connectNip07: vi.fn(),
    registerKey: vi.fn(),
  }),
  connectNip07: vi.fn(),
  isNip07Supported: () => false,
}));

/** Who the shared cookie names. */
let shared: { method: 'nip46'; pubkey: string } | null = null;

vi.mock('./session.js', () => ({
  beginSignIn: () => ({ done() {}, abandon() {} }),
  beginRestore: () => ({ at: 0, marked: false, held: null }),
  checkSharedSave: () => 'ok',
  endsConnection: () => false,
  noteSignOut: () => {},
  watchForSignOut: () => () => true,
  isSignedOut: () => false,
  signedOutWhose: () => null,
  clearSignedOut: () => {},
  isCloistrDomain: () => true,
  getActivePubkeyCookie: () => null,
  getSharedSession: () => shared,
  setActivePubkeyCookie: vi.fn(),
}));

vi.mock('./signerReauth.js', async (orig) => ({
  // The real session-first key fetch: its classification is what's under test.
  fetchSignerKeysIfSignedIn: (await orig<typeof import('./signerReauth.js')>()).fetchSignerKeysIfSignedIn,
  wrapSignerWithReauth: vi.fn(),
  probeSignerApi: vi.fn().mockResolvedValue(true),
  isKeyLockedError: () => false,
  noteSignerKeys: () => {},
  cloistrKeyIdFor: vi.fn(),
  KEY_LOCKED: 'KEY_LOCKED',
}));

vi.mock('./staySignedIn.js', () => ({
  unsealSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@cloistr/auth', () => ({
  startNostrConnect: vi.fn(),
}));

import { useKeySwitcherBootstrap } from './keySwitcher.js';

let capturedBootstrapKeys: (() => Promise<boolean>) | null = null;

function Capture() {
  const hook = useKeySwitcherBootstrap('https://signer.test', false);
  capturedBootstrapKeys = hook.bootstrapKeys;
  return null;
}

describe.each([
  ['nobody in the shared cookie', null],
  ['someone in the shared cookie', { method: 'nip46', pubkey: 'ab'.repeat(32) }],
] as const)('bootstrapKeys response classification, %s', (_who, named) => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    capturedBootstrapKeys = null;
    shared = named;
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    container = document.createElement('div');
    root = createRoot(container);
    act(() => {
      root.render(createElement(Capture));
    });
    expect(capturedBootstrapKeys).not.toBeNull();
  });

  afterEach(() => {
    root.unmount();
    vi.unstubAllGlobals();
  });

  // The session probe says someone is signed in, so the keys response is the
  // one being classified.
  const signedInThenKeys = (keys: () => Promise<unknown>) =>
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/api/v1/session')
        ? Promise.resolve({ ok: true, status: 200, json: async () => ({ authenticated: true }) })
        : keys());

  it('signed out: returns false, and asks for the keys only if the cookie names someone (0.50.6)', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ authenticated: false }) });
    await expect(capturedBootstrapKeys!()).resolves.toBe(false);
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.endsWith('/api/v1/keys'))).toBe(named !== null);
  });

  it('does not wait for the session before asking for the keys, if the cookie names someone', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    void capturedBootstrapKeys!();
    const urls = fetchMock.mock.calls.map((c) => (c[0] as string).replace('https://signer.test', ''));
    expect(urls).toEqual(named ? ['/api/v1/session', '/api/v1/keys'] : ['/api/v1/session']);
  });

  it('401 returns false (not authenticated)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 401 }));
    await expect(capturedBootstrapKeys!()).resolves.toBe(false);
  });

  it('403 returns false (not authenticated)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 403 }));
    await expect(capturedBootstrapKeys!()).resolves.toBe(false);
  });

  it('502 throws CONNECTION_FAILED (retryable server error)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 502 }));
    try {
      await capturedBootstrapKeys!();
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('CONNECTION_FAILED');
      expect(err.message).toContain('502');
    }
  });

  it('503 throws CONNECTION_FAILED (retryable server error)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 503 }));
    try {
      await capturedBootstrapKeys!();
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('CONNECTION_FAILED');
      expect(err.message).toContain('503');
    }
  });

  it('429 throws CONNECTION_FAILED (retryable server error)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 429 }));
    try {
      await capturedBootstrapKeys!();
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('CONNECTION_FAILED');
      expect(err.message).toContain('429');
    }
  });

  it('500 throws CONNECTION_FAILED (retryable server error)', async () => {
    signedInThenKeys(async () => ({ ok: false, status: 500 }));
    try {
      await capturedBootstrapKeys!();
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('CONNECTION_FAILED');
      expect(err.message).toContain('500');
    }
  });

  it('network error throws CONNECTION_FAILED', async () => {
    signedInThenKeys(async () => { throw new Error('network failed'); });
    try {
      await capturedBootstrapKeys!();
      expect.fail('should have thrown');
    } catch (err: any) {
      expect(err.code).toBe('CONNECTION_FAILED');
    }
  });
});
