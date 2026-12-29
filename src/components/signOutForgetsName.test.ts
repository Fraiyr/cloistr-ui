// @vitest-environment jsdom
/**
 * Signing out clears the remembered address for that key (0.57.1 remembers it
 * across reloads). Without this, a shared computer would keep one entry per
 * key that ever signed in: a list of who used it. Found in cloistr-pr's review.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createElement, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';

// Suppress "not configured to support act" warnings in jsdom.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { SIGNER_URL, PER_SESSION, ACCOUNT_WIDE, TEST_PUBKEY } = vi.hoisted(() => {
  const SIGNER_URL = 'https://signer.test';
  return {
    SIGNER_URL,
    PER_SESSION: `${SIGNER_URL}/api/v1/users/session/logout`,
    ACCOUNT_WIDE: `${SIGNER_URL}/api/v1/users/logout`,
    TEST_PUBKEY:
      'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  };
});

// ── Mocks (hoisted; order does not matter) ─────────────────────────────────

vi.mock('../auth/index.js', () => ({
  AuthProvider: ({ children }: { children: any }) => children,
  useNostrAuth: () => ({
    authState: {
      isConnecting: false,
      isConnected: true,
      pubkey: TEST_PUBKEY,
      activePubkey: TEST_PUBKEY,
      method: 'nip46',
      keys: [],
      isSwitching: false,
    },
    disconnect: vi.fn(),
    setActiveKey: vi.fn(),
    signer: null,
    registerKey: vi.fn(),
    setKeys: vi.fn(),
    connectNip46: vi.fn(),
    connectNip07: vi.fn(),
    bootstrapKeys: vi.fn().mockResolvedValue(false),
    connectViaNostrConnect: vi.fn().mockResolvedValue(false),
  }),
  useAuthHelpers: () => ({
    isAuthenticated: true,
    isNip07Available: false,
  }),
  isNip07Supported: () => false,
  connectNip07: vi.fn(),
  connectNip46: vi.fn(),
}));

vi.mock('./SharedAuthProvider.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const React = require('react');
  return {
    useSharedSessionMaybe: () => null,
    SharedSessionContext: React.createContext(null),
    shouldGateRestore: () => false,
    decideRestoreView: () => 'children',
  };
});

vi.mock('../lib/overlayAnchor.js', () => ({
  anchorBelow: () => ({ top: 50, right: 10 }),
}));

// The real storage helpers; only the lookup hook is stubbed (no network).
vi.mock('../lib/nip05.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/nip05.js')>()),
  useNip05: () => 'test@cloistr.xyz',
}));

vi.mock('../lib/runtimeConfig.js', () => ({
  getSignerUrl: () => SIGNER_URL,
}));

vi.mock('./SettingsModal.js', () => ({
  default: () => null,
}));

vi.mock('nostr-tools', () => ({
  nip19: { npubEncode: (hex: string) => `npub1${hex.slice(0, 58)}` },
}));

vi.mock('nostr-tools/pure', () => ({
  verifyEvent: () => true,
}));

vi.mock('../lib/session.js', () => ({
  noteSignIn: () => {},
  noteSignOut: () => {},
  watchForSignOut: () => () => true,
  saveSharedSession: vi.fn(),
  clearSharedSession: vi.fn(),
  getSharedSession: () => null,
  isCloistrDomain: () => false,
  renewSession: vi.fn(),
  hasSharedSession: () => false,
  isSignedOut: () => false,
  markSignedOut: () => {},
  clearSignedOut: () => {},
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

vi.mock('./authRestorePolicy.js', () => ({
  planPageLoadRestore: () => ({ offerExtensionInLoginUi: false }),
}));

vi.mock('./AuthRestoreGate.js', () => ({
  AuthRestoreGate: () => null,
  AuthPendingView: () => null,
}));

// ── Imports (resolved against mocks) ───────────────────────────────────────

import { UserMenu } from './UserMenu.js';
import { rememberedNip05 } from '../lib/nip05.js';

const OTHER = 'cd'.repeat(32);
const KEY = (pk: string) => `cloistr-ui:nip05:${pk}`;

describe('sign-out forgets the remembered address for that key', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    localStorage.clear();
    localStorage.setItem(KEY(TEST_PUBKEY), 'alice@cloistr.xyz');
    localStorage.setItem(KEY(OTHER), 'bob@cloistr.xyz');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function signOut(props: Record<string, unknown>) {
    await act(async () => {
      root.render(createElement(UserMenu, { signerUrl: SIGNER_URL, ...props }));
    });
    await act(async () => {
      (container.querySelector('.cloistr-user-menu-trigger') as HTMLButtonElement).click();
    });
    await act(async () => {
      (document.body.querySelector('.cloistr-user-menu-logout') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
  }

  it('Sign Out clears the signed-in key\'s entry, and only that one', async () => {
    expect(rememberedNip05(TEST_PUBKEY)).toBe('alice@cloistr.xyz');
    await signOut({});
    expect(localStorage.getItem(KEY(TEST_PUBKEY))).toBeNull();
    expect(rememberedNip05(TEST_PUBKEY)).toBeNull();
    // Another account on this browser is not this sign-out's business.
    expect(localStorage.getItem(KEY(OTHER))).toBe('bob@cloistr.xyz');
  });

  it('a backend-auth app (pubkey passed in, as Tasks does) clears that key', async () => {
    await signOut({ pubkey: OTHER, onLogout: () => {} });
    expect(localStorage.getItem(KEY(OTHER))).toBeNull();
    expect(localStorage.getItem(KEY(TEST_PUBKEY))).toBe('alice@cloistr.xyz');
  });
});
