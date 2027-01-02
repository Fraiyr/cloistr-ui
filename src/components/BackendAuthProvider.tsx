/**
 * BackendAuthProvider - Authentication for apps with backend JWT tokens
 *
 * Combines Nostr authentication (NIP-07/NIP-46) with JWT token management.
 * Use this for apps that have a backend requiring JWT auth (like cloistr-mail).
 *
 * Flow:
 * 1. User authenticates with Nostr (via collab-common)
 * 2. Signed challenge sent to backend
 * 3. Backend verifies signature, issues JWT token
 * 4. JWT used for all subsequent API calls
 * 5. Token auto-refreshed before expiry
 *
 * Multi-identity / key-switcher:
 * BackendAuthProvider now runs the same useKeySwitcherBootstrap hook that
 * SharedAuthProvider uses.  On load it fetches /api/v1/keys, populates
 * authState.keys, mints the active signer and propagates active-key changes
 * via the .cloistr.xyz cookie so the Header key-switcher works identically
 * in JWT apps.  Switching a key triggers the app's own re-auth (e.g. mail's
 * useActiveKeyReScope) via the normal setActiveKey path.
 *
 * SharedSessionContext / pin:
 * BackendAuthProvider also provides a SharedSessionContext so UserMenu's pin
 * UI works without modification.  The context value mirrors the one emitted
 * by SharedAuthProvider (same shape).
 */

import { isKeyLockedError } from '../lib/signerReauth.js';
import { SignedOutError, withSignerRetry } from '../lib/signerRetry.js';
import { IdentityBoundary } from './IdentityBoundary.js';
import { StillSignedInNotice, useContinuedSignedOut } from './ContinuedSignedOut.js';
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  type ReactNode,
} from 'react';
import { nip19, type UnsignedEvent, type Event as NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { getSignerUrl } from '../lib/runtimeConfig.js';
import {
  AuthProvider,
  connectNip07,
  connectNip46,
  isNip07Supported,
  useNostrAuth,
  type SignerInterface,
  type KeyIdentity,
} from '../auth/index.js';
import {
  saveSharedSession,
  clearSharedSession,
  getSharedSession,
  isCloistrDomain,
  renewSession,
  hasSharedSession,
  isSignedOut,
  beginSignIn,
  beginRestore,
  checkSharedSave,
  signedOutAt,
  endsConnection,
} from '../lib/session.js';
import type { SharedSession, SaveOrigin } from '../lib/session.js';
import { claimConnection, originOfConnection } from '../lib/connectionOrigin.js';
import { useConnectionGuard } from '../lib/useConnectionGuard.js';
import { onSignedOutElsewhere } from '../lib/signedOutElsewhere.js';
import { forgetPairing, savePairing } from '../lib/bunkerPairing.js';
import { activeBunkerUrl } from '../lib/signerReauth.js';
import { forgetTokenAge, noteTokenRenewed, noteTokenSaved, tokenSavedAt } from '../lib/tokenAge.js';
import { useKeySwitcherBootstrap } from '../lib/keySwitcher.js';
import { endSignerSession, signedInWithoutSignerSession, signerAlreadyAsked, someoneElseSignedIn } from '../lib/signOut.js';
import {
  fetchWithTimeout,
  isExpired,
  msUntil,
  refusesSession,
  retryDelay,
  withRefreshLock,
} from '../lib/tokenRefresh.js';
import { SharedSessionContext, decideRestoreView } from './SharedAuthProvider.js';
import { useSignerSessionHint } from '../lib/useSignerSessionHint.js';
import { planPageLoadRestore } from './authRestorePolicy.js';
import { AuthPendingView, AuthRestoreGate } from './AuthRestoreGate.js';

/**
 * What came of trying to renew the token:
 *  - renewed: there is a usable token in storage
 *  - unavailable: the server could not say; session kept, a retry is scheduled
 *  - ended: there is no session any more
 */
type RenewOutcome = 'renewed' | 'unavailable' | 'ended';

/** setTimeout fires at once for anything longer than this. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// ============================================
// Types
// ============================================

export interface BackendAuthConfig {
  /** API base URL (default: '/api') */
  apiBase?: string;
  /** Challenge endpoint path (default: '/auth/challenge') */
  challengeEndpoint?: string;
  /** Verify endpoint path (default: '/auth/verify') */
  verifyEndpoint?: string;
  /** Token refresh endpoint path (default: '/auth/refresh') */
  refreshEndpoint?: string;
  /** Token info endpoint path (default: '/auth/token-info') */
  tokenInfoEndpoint?: string;
  /** Minutes before expiry to refresh token (default: 2) */
  refreshBeforeExpiryMinutes?: number;
  /**
   * Signer origin used for the cross-subdomain SSO probe and key-list bootstrap
   * (default: 'https://signer.cloistr.xyz'). Overridable so self-hosters on
   * their own domain work with no code change.
   */
  signerUrl?: string;
}

export interface BackendUser {
  pubkey: string;
  [key: string]: unknown;
}

export interface BackendAuthState {
  /** Current user info from backend */
  user: BackendUser | null;
  /** Current JWT token */
  token: string | null;
  /** Token expiry timestamp */
  tokenExpiry: string | null;
  /** Whether auth is loading/initializing */
  loading: boolean;
  /** Whether NIP-07 extension is available */
  extensionAvailable: boolean;
  /** Current auth error message */
  authError: string | null;
}

export interface BackendAuthContextValue extends BackendAuthState {
  /** Login with NIP-07 browser extension */
  loginWithExtension: () => Promise<void>;
  /** Login with NIP-46 bunker URL */
  loginWithBunker: (bunkerUrl: string) => Promise<void>;
  /** Logout and clear all auth state */
  logout: () => void;
  /** Check if user is authenticated */
  isAuthenticated: () => boolean;
  /** Get authorization headers for API calls */
  getAuthHeaders: () => Record<string, string>;
  /** Make authenticated API call with auto-refresh */
  apiCall: <T = unknown>(url: string, options?: RequestInit) => Promise<T>;
  /** Format pubkey as npub (truncated) */
  formatPubkey: (pubkey: string) => string;
}

// ============================================
// Context
// ============================================

const BackendAuthContext = createContext<BackendAuthContextValue | null>(null);

/**
 * Hook to access backend auth context
 */
export function useBackendAuth(): BackendAuthContextValue {
  const context = useContext(BackendAuthContext);
  if (!context) {
    throw new Error('useBackendAuth must be used within BackendAuthProvider');
  }
  return context;
}

// ============================================
// Provider Props
// ============================================

export interface BackendAuthProviderProps {
  children: ReactNode;
  /** Backend auth configuration */
  config?: BackendAuthConfig;
  /**
   * Start the app's content anew when one person replaces another (an account
   * switch, or a sign-in as someone else), so nothing of the first person stays
   * on the page. Default false. Save unfinished work with
   * `useBeforeIdentityChange` first: this throws the page's state away. Caches
   * and stores outside React, and anything above this provider, are the app's
   * to clear (`useIdentityChange`).
   */
  remountOnIdentityChange?: boolean;
}

// ============================================
// Inner Provider (with access to Nostr auth context)
// ============================================

interface InnerProviderProps {
  children: ReactNode;
  config: Required<BackendAuthConfig>;
  /**
   * Ref owned by the outer BackendAuthProvider.  The inner component writes
   * the keySwitcher-derived resolveSigner into it so the outer AuthProvider
   * receives an up-to-date closure without re-mounting.
   */
  resolveSignerRef: React.MutableRefObject<
    ((identity: KeyIdentity) => Promise<SignerInterface>) | undefined
  >;
  remountOnIdentityChange?: boolean;
}

function BackendAuthInner({ children, config, resolveSignerRef, remountOnIdentityChange = false }: InnerProviderProps) {

  // State
  const [user, setUser] = useState<BackendUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [tokenExpiry, setTokenExpiry] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [extensionAvailable, setExtensionAvailable] = useState(false);
  // "Your last sign-in here used an extension" — a hint for the login UI, not a
  // trigger. Restore never touches window.nostr; see authRestorePolicy.ts.
  const [offerExtension, setOfferExtension] = useState(false);
  const [restoreSettled, setRestoreSettled] = useState(false);
  // The signer could not say whether this person is signed in. That is not
  // signed out: say so, and offer to try again, until they choose to go on.
  const [couldNotCheck, setCouldNotCheck] = useState(false);
  const signerHint = useSignerSessionHint(
    config.signerUrl,
    isCloistrDomain() && !hasSharedSession() && !isSignedOut(),
  );
  const [authError, setAuthError] = useState<string | null>(null);

  // The ONE timer: the next scheduled refresh, or the next retry.
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(false);
  const failuresRef = useRef(0);
  // The token and user this page last held. They outlive the state on expiry,
  // so a session that recovers does not have to look the user up again.
  const tokenRef = useRef<string | null>(null);
  const userRef = useRef<BackendUser | null>(null);
  const renewInFlightRef = useRef<{ token: string; outcome: Promise<RenewOutcome> } | null>(null);
  // Bumped when the user signs out, so a sign-in still in flight is dropped.
  const signOutCountRef = useRef(0);

  // Cross-subdomain SSO: the @cloistr/auth context exposes the live signer
  // once the key-list bootstrap (via bootstrapKeys below) mints it.
  const { signer: ssoSigner, connectNip07: connectNip07Ctx, authState, disconnect } = useNostrAuth();
  const disconnectRef = useRef(disconnect);
  disconnectRef.current = disconnect;
  const ssoSignerRef = useRef(ssoSigner);
  ssoSignerRef.current = ssoSigner;
  // The signer already used for, or barred from, a sign-in to this backend.
  // Per signer, not once per page: signing in again brings a new one.
  const exchangedSignerRef = useRef<SignerInterface | null>(null);
  // While an exchange runs: the signOutCountRef value it started under.
  const exchangeBusyRef = useRef<number | null>(null);
  const [ssoExchangeRound, setSsoExchangeRound] = useState(0);
  const signerMethodRef = useRef(authState?.method);
  signerMethodRef.current = authState?.method;
  const authStateRef = useRef(authState);
  authStateRef.current = authState;

  // Key-switcher bootstrap: populates authState.keys, mints the active signer,
  // syncs the active-key cookie, and handles cross-tab propagation — identical
  // to the behaviour in SharedAuthProvider.  This is the SINGLE source of truth
  // for that logic (shared with SharedAuthProvider via keySwitcher.ts).
  const { resolveSigner, bootstrapKeys, pin, isResolving, setIsResolving } =
    useKeySwitcherBootstrap(config.signerUrl, true);

  // Wire the keySwitcher resolveSigner into the outer AuthProvider ref so that
  // setActiveKey() can mint signers for non-active keys on demand.
  useEffect(() => {
    resolveSignerRef.current = resolveSigner;
  }, [resolveSignerRef, resolveSigner]);

  // A connection a sign-out or Cancel has overtaken is dropped. Before the
  // exchange effect below, which asks where the signer came from. The shared
  // session is saved by the exchange, not with the connection.
  //
  // `account`: after a reload the app may show someone by its own token alone.
  const signOutHereRef = useRef<() => void>(() => {});
  const signedOutChoice = useContinuedSignedOut();
  const { letGoHere } = useConnectionGuard({
    ownsSharedSession: false,
    signerUrl: config.signerUrl,
    account: token ? user?.pubkey : null,
    onSignedOutElsewhere: () => signOutHereRef.current(),
    onSomeoneElseAtSigner: signedOutChoice.offer,
  });

  const { chosen: goesOnSignedOut, choose: goOnSignedOut, chooseOnUse, reset: endSignedOutChoice, hold } = signedOutChoice;

  // ==========================================
  // Utilities
  // ==========================================

  const formatPubkey = useCallback((pubkey: string): string => {
    try {
      const npub = nip19.npubEncode(pubkey);
      return `${npub.slice(0, 8)}...${npub.slice(-4)}`;
    } catch {
      return `${pubkey.slice(0, 8)}...${pubkey.slice(-4)}`;
    }
  }, []);

  const stopTimer = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = null;
  }, []);

  /** Show nobody signed in on this page. What is stored stays. */
  const clearPage = useCallback(() => {
    stopTimer();
    failuresRef.current = 0;
    tokenRef.current = null;
    userRef.current = null;
    setUser(null);
    setToken(null);
    setTokenExpiry(null);
    setAuthError(null);
  }, [stopTimer]);

  /** The signed-in person's keys, as far as this page knows them. */
  const ownKeys = useCallback(() => (authStateRef.current?.keys ?? []).map((k) => k.pubkey), []);

  /** Forget this app's token. The shared Cloistr session is left alone. */
  const dropToken = useCallback(() => {
    clearPage();
    localStorage.removeItem('access_token');
    localStorage.removeItem('token_expiry');
    localStorage.removeItem('user_pubkey');
    forgetTokenAge();
  }, [clearPage]);

  /**
   * Sign out, including the session shared with every other Cloistr app. Only
   * for the user's own sign-out or the server refusing the session: never for
   * a failure that says nothing about it. If somebody else has signed in since,
   * the shared session is theirs and stays.
   */
  const clearAuth = useCallback(() => {
    const theirs = someoneElseSignedIn(userRef.current?.pubkey, ownKeys());
    dropToken();
    if (theirs) return;
    clearSharedSession();
    forgetPairing();
  }, [dropToken, ownKeys]);

  /** The user signed out: nothing already in flight may sign them back in. */
  const blockSignIn = useCallback(() => {
    signOutCountRef.current += 1;
    exchangedSignerRef.current = ssoSignerRef.current;
    // A live signer connection would let a key switch sign the user back in.
    void disconnectRef.current();
  }, []);

  // ==========================================
  // Token Management
  // ==========================================

  // The timer calls whatever the latest render defined (see below).
  const resumeRef = useRef<() => void>(() => {});

  const setTimer = useCallback((delay: number) => {
    stopTimer();
    if (!mountedRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      resumeRef.current();
    }, Math.min(delay, MAX_TIMEOUT_MS));
  }, [stopTimer]);

  /** Stop presenting an expired token as a sign-in. What is stored stays. */
  const expireToken = useCallback(() => {
    // An extension prompts the moment it is used, so it is never asked to sign
    // in again without the user.
    if (signerMethodRef.current === 'nip07') exchangedSignerRef.current = ssoSignerRef.current;
    setUser(null);
    setToken(null);
    setTokenExpiry(null);
  }, []);

  /** The server could not say. Keep everything and try again later. */
  const retryLater = useCallback(() => {
    failuresRef.current += 1;
    let delay = retryDelay(failuresRef.current);
    const expiry = localStorage.getItem('token_expiry');
    if (isExpired(expiry)) expireToken();
    // Wake at the expiry, so the token stops counting as valid on time.
    else if (expiry) delay = Math.min(delay, msUntil(expiry) || delay);
    setTimer(delay);
  }, [expireToken, setTimer]);

  const scheduleTokenRefresh = useCallback((expiryTime: string) => {
    const left = msUntil(expiryTime);
    if (Number.isNaN(left)) return stopTimer();
    if (left <= 0) return retryLater();
    const early = left - config.refreshBeforeExpiryMinutes * 60 * 1000;
    setTimer(Math.max(early > 0 ? Math.min(early, left / 2) : left / 2, 1000));
  }, [config.refreshBeforeExpiryMinutes, retryLater, setTimer, stopTimer]);

  /** Show `newToken` (already in storage) as the signed-in session. */
  const showSession = useCallback((newToken: string, expiry: string, newUser: BackendUser) => {
    failuresRef.current = 0;
    tokenRef.current = newToken;
    userRef.current = newUser;
    setUser(newUser);
    setToken(newToken);
    setTokenExpiry(expiry);
    scheduleTokenRefresh(expiry);
  }, [scheduleTokenRefresh]);

  /** The token is gone from storage: signed out here, or in another tab. */
  const tokenGone = useCallback(() => {
    if (tokenRef.current) blockSignIn();
    dropToken();
  }, [blockSignIn, dropToken]);

  const validateRef = useRef<() => Promise<boolean>>(async () => false);

  /**
   * An answer came back for a token that is no longer the stored one, so it
   * says nothing about the current session. Follow what is stored instead.
   */
  const followStorage = useCallback(async (): Promise<RenewOutcome> => {
    const current = localStorage.getItem('access_token');
    if (!current) {
      tokenGone();
      return 'ended';
    }
    if (current === tokenRef.current || (await validateRef.current())) return 'renewed';
    return localStorage.getItem('access_token') ? 'unavailable' : 'ended';
  }, [tokenGone]);

  const refreshToken = useCallback((): Promise<RenewOutcome> => {
    const currentToken = localStorage.getItem('access_token');
    if (!currentToken) {
      tokenGone();
      return Promise.resolve('ended');
    }
    // Callers share one request: backends rotate the token, so a second one
    // would be refused and end the session.
    if (renewInFlightRef.current?.token === currentToken) return renewInFlightRef.current.outcome;

    const renew = async (): Promise<RenewOutcome> => {
      // Another tab refreshed, or signed out, while this one waited its turn.
      if (localStorage.getItem('access_token') !== currentToken) return followStorage();

      let refused = false;
      let data: { access_token: string; expires_at: string } | null = null;
      try {
        const response = await fetchWithTimeout(`${config.apiBase}${config.refreshEndpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${currentToken}`,
          },
        });
        refused = refusesSession(response.status);
        if (response.ok) {
          const body = await response.json();
          if (body?.access_token && body.expires_at) data = body;
        }
      } catch {
        // Offline, dropped connection, or a body that is not JSON.
      }

      if (localStorage.getItem('access_token') !== currentToken) return followStorage();

      if (refused) {
        if (!isExpired(localStorage.getItem('token_expiry'))) {
          clearAuth();
          return 'ended';
        }
        // Backends refuse an expired token whatever the state of the session,
        // so after a long outage this is expected. Drop the token, keep the
        // shared session, and sign in again through the signer if it is there.
        dropToken();
        if (signerMethodRef.current !== 'nip07' && exchangeBusyRef.current === null) {
          exchangedSignerRef.current = null;
          setSsoExchangeRound((n) => n + 1);
        }
        return 'ended';
      }

      if (!data) {
        retryLater();
        return 'unavailable';
      }

      noteTokenRenewed(currentToken, data.access_token);
      localStorage.setItem('access_token', data.access_token);
      localStorage.setItem('token_expiry', data.expires_at);
      // Auto-renew SSO cookies on token refresh
      renewSession();

      if (userRef.current) showSession(data.access_token, data.expires_at, userRef.current);
      else await validateRef.current();
      return 'renewed';
    };

    const outcome = withRefreshLock(renew).finally(() => {
      if (renewInFlightRef.current?.outcome === outcome) renewInFlightRef.current = null;
    });
    renewInFlightRef.current = { token: currentToken, outcome };
    return outcome;
  }, [config.apiBase, config.refreshEndpoint, clearAuth, dropToken, followStorage, retryLater, tokenGone, showSession]);

  const validateToken = useCallback(async (): Promise<boolean> => {
    const storedToken = localStorage.getItem('access_token');
    const storedExpiry = localStorage.getItem('token_expiry');

    // Nothing to validate is not a sign-out: the shared session may be about
    // to sign this app in.
    if (!storedToken || !storedExpiry) {
      dropToken();
      return false;
    }

    // Signed out in another app after this sign-in, while this one was closed.
    if (signedOutAt() > tokenSavedAt(storedToken)) {
      dropToken();
      return false;
    }

    if (isExpired(storedExpiry)) {
      expireToken();
      void refreshToken();
      return false;
    }

    let refused = false;
    let storedUser: BackendUser | null = null;
    try {
      const response = await fetch(`${config.apiBase}${config.tokenInfoEndpoint}`, {
        headers: {
          Authorization: `Bearer ${storedToken}`,
        },
      });
      refused = refusesSession(response.status);
      if (response.ok) storedUser = (await response.json())?.user ?? null;
    } catch {
      // As in refreshToken: no answer is not a refusal.
    }

    if (localStorage.getItem('access_token') !== storedToken) {
      return (await followStorage()) === 'renewed';
    }
    if (refused) {
      clearAuth();
      return false;
    }
    if (!storedUser) {
      retryLater();
      return false;
    }
    // They went on signed out while this was being asked. The token stays, for
    // the reload the page offers.
    if (hold({ pubkey: storedUser.pubkey })) return false;
    showSession(storedToken, storedExpiry, storedUser);
    return true;
  }, [config.apiBase, config.tokenInfoEndpoint, clearAuth, dropToken, expireToken, followStorage, refreshToken, retryLater, showSession, hold]);

  validateRef.current = validateToken;
  resumeRef.current = () => {
    // Another tab has already refreshed: use its token instead of rotating again.
    if (tokenRef.current && localStorage.getItem('access_token') !== tokenRef.current) {
      void followStorage();
      return;
    }
    const expired = isExpired(localStorage.getItem('token_expiry'));
    if (expired) expireToken();
    // No user yet: the page loaded during an outage and is still validating.
    void (userRef.current || expired ? refreshToken() : validateToken());
  };

  // ==========================================
  // Authentication
  // ==========================================

  const performBackendAuth = useCallback(
    // `origin`: where the shared-session save comes from (lib/session.ts).
    // `how`: how the person signed in, for the other apps.
    async (signer: SignerInterface, origin: SaveOrigin, how: Omit<SharedSession, 'pubkey'>) => {
      const signOuts = signOutCountRef.current;
      const pubkey = await signer.getPublicKey();
      // Signed out (here or in another tab), cancelled, or replaced by another
      // sign-in since this one began: sign in to nothing.
      const stopIfOvertaken = (as: string) => {
        if (
          signOutCountRef.current === signOuts &&
          !endsConnection(checkSharedSave({ method: 'nip07', pubkey: as }, origin))
        ) return;
        if (ssoSignerRef.current === signer) void disconnectRef.current();
        throw new Error('Signed out before sign-in finished');
      };
      stopIfOvertaken(pubkey);

      // Get challenge from backend
      const challengeResponse = await fetch(`${config.apiBase}${config.challengeEndpoint}`);
      if (!challengeResponse.ok) {
        throw new Error('Failed to get challenge from server');
      }
      const { challenge, nonce } = await challengeResponse.json();

      // A sign-in names the address it is for: the one the browser posts it to.
      const verifyUrl = `${config.apiBase}${config.verifyEndpoint}`;
      const verifyAddress = new URL(verifyUrl, document.baseURI).href;

      // Create auth event (NIP-98 style)
      const unsignedEvent: UnsignedEvent = {
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['u', verifyAddress],
          ['method', 'POST'],
          ['challenge', challenge],
          ['nonce', nonce],
        ],
        content: JSON.stringify({ challenge, nonce }),
        pubkey,
      };

      // Sign event
      const signedEvent: NostrEvent = await signer.signEvent(unsignedEvent);

      // Verify signature locally
      if (!verifyEvent(signedEvent)) {
        throw new Error('Invalid signature');
      }

      // Send to backend for verification
      const verifyResponse = await fetch(verifyUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signedEvent }),
      });

      if (!verifyResponse.ok) {
        const error = await verifyResponse.json().catch(() => ({}));
        throw new Error(
          (error as { error?: string }).error || 'Authentication failed',
        );
      }

      const authResult = await verifyResponse.json();

      stopIfOvertaken(authResult.user.pubkey);
      // They have begun to use the page signed out (ContinuedSignedOut.tsx).
      if (!('signIn' in origin) && hold({ pubkey: authResult.user.pubkey })) {
        letGoHere();
        throw new Error('Went on signed out before sign-in finished');
      }

      // Store auth data
      noteTokenSaved(authResult.access_token);
      localStorage.setItem('access_token', authResult.access_token);
      localStorage.setItem('token_expiry', authResult.expires_at);
      localStorage.setItem('user_pubkey', authResult.user.pubkey);

      showSession(authResult.access_token, authResult.expires_at, authResult.user);

      // Save to shared session for SSO
      saveSharedSession(
        {
          ...how,
          pubkey: authResult.user.pubkey,
        },
        origin,
      );
    },
    [config.apiBase, config.challengeEndpoint, config.verifyEndpoint, showSession, hold, letGoHere]
  );

  const loginWithExtension = useCallback(async () => {
    // Its saves carry this attempt (lib/session.ts beginSignIn), and so does
    // the connection connectNip07Ctx makes.
    const attempt = beginSignIn();
    const claim = claimConnection(attempt, { method: 'nip07' });
    setLoading(true);
    setAuthError(null);

    try {
      // Use the auth context's connectNip07 so the pubkey lands in authState
      // (keys list, activePubkey, cookie sync) — required for the key-switcher.
      // Then perform the backend JWT exchange directly with a fresh extension signer.
      await connectNip07Ctx();
      const signer = await connectNip07();
      await performBackendAuth(signer, { signIn: attempt }, { method: 'nip07' });
      signedInWithoutSignerSession(config.signerUrl);
      attempt.done();
    } catch (error) {
      claim.release();
      attempt.abandon();
      const message = error instanceof Error ? error.message : 'Login failed';
      setAuthError(message);
      throw error;
    } finally {
      setLoading(false);
    }
  }, [config.signerUrl, connectNip07Ctx, performBackendAuth]);

  const loginWithBunker = useCallback(
    async (bunkerUrl: string) => {
      const attempt = beginSignIn();
      setLoading(true);
      setAuthError(null);

      try {
        const signer = await connectNip46({ bunkerUrl });
        // The key from the signer itself: `user` in this callback is from the
        // render that created it, null on a first sign-in, which saved an
        // empty pubkey and so no shared session at all.
        const pubkey = await signer.getPublicKey();
        await performBackendAuth(signer, { signIn: attempt }, { method: 'nip46', bunkerUrl });
        savePairing(bunkerUrl, pubkey, signer);
        signedInWithoutSignerSession(config.signerUrl);
        attempt.done();
      } catch (error) {
        attempt.abandon();
        const message = error instanceof Error ? error.message : 'Bunker login failed';
        setAuthError(message);
        throw error;
      } finally {
        setLoading(false);
      }
    },
    [config.signerUrl, performBackendAuth]
  );

  /**
   * Sign out everywhere, not just here.
   *
   * Clearing local state and the shared .cloistr.xyz cookie is NOT a sign-out.
   * Every app holds its own JWT in its OWN origin's localStorage, and no origin
   * can clear another's. So signing out of mail.cloistr.xyz left the token at
   * signer.cloistr.xyz untouched, and opening the signer showed you still
   * signed in — its initAuth trusts that local token before it ever looks at
   * the shared cookie.
   *
   * The only thing that can revoke a token issued to a different origin is the
   * server. The signer's POST /api/v1/users/session/logout ends this
   * browser's shared session without revoking app consents or touching other
   * devices. "Sign out everywhere" stays in the signer's Settings page.
   *
   * Fire-and-forget on purpose. The local sign-out happens IMMEDIATELY and
   * unconditionally — if the signer is unreachable, the user must still be able
   * to sign out of the app in front of them. A sign-out button that can fail is
   * worse than one whose remote half is best-effort.
   */
  const logout = useCallback(() => {
    const account = userRef.current?.pubkey;
    const keys = ownKeys();
    const theirs = someoneElseSignedIn(account, keys);
    blockSignIn();
    // Reports to the user if the signer does not confirm. Skipped when the user
    // menu has just done it.
    if (config.signerUrl && !signerAlreadyAsked()) void endSignerSession(config.signerUrl, account, keys);
    // Another tab of this app may hold the new person's token in the same storage.
    if (theirs) signOutHereRef.current();
    else clearAuth();
  }, [blockSignIn, clearAuth, config.signerUrl, ownKeys]);

  const isAuthenticated = useCallback(() => {
    return !!token && !!user && !isExpired(tokenExpiry);
  }, [token, tokenExpiry, user]);

  // ==========================================
  // API Call Helper
  // ==========================================

  const getAuthHeaders = useCallback((): Record<string, string> => {
    if (!token || isExpired(tokenExpiry)) return {};
    return { Authorization: `Bearer ${token}` };
  }, [token, tokenExpiry]);

  const apiCall = useCallback(
    async <T = unknown>(url: string, options: RequestInit = {}): Promise<T> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string>),
        ...getAuthHeaders(),
      };

      let response = await fetch(`${config.apiBase}${url}`, {
        ...options,
        headers,
      });

      // Another tab of this app shares the storage. If someone else has signed
      // in there, this person's request must not go out again as theirs.
      const me = user?.pubkey;
      const stopIfSomeoneElse = () => {
        const owner = localStorage.getItem('user_pubkey');
        if (me && owner && owner !== me) {
          throw new Error('Someone else is signed in now, so this was not sent again.');
        }
      };

      // Handle 401/403 - try refresh and retry. A 403 may be an expired token
      // or a missing permission, and only the retry can tell. A lasting 403 is
      // about the request, so it fails the call and not the session.
      if (refusesSession(response.status)) {
        const forbidden = response.status === 403 ? response.clone() : null;
        const errorData = await response.json().catch(() => ({}));
        stopIfSomeoneElse();
        const storedToken = localStorage.getItem('access_token');
        const refusedToken = headers.Authorization?.replace(/^Bearer /, '');

        if (
          (errorData as { action?: string }).action === 'login_required' &&
          (!storedToken || storedToken === refusedToken)
        ) {
          if (storedToken) clearAuth();
          throw new Error('Session expired. Please log in again.');
        }

        // Renew, unless that already happened while this call was in flight.
        const alreadyRenewed = !!refusedToken && !!storedToken && storedToken !== refusedToken;
        const outcome = alreadyRenewed ? 'renewed' : await refreshToken();
        if (outcome === 'ended') {
          throw new Error('Session expired. Please log in again.');
        }
        if (outcome === 'unavailable' && !forbidden) {
          throw new Error('Your session could not be renewed right now. Please try again.');
        }

        if (outcome === 'unavailable') {
          response = forbidden!;
        } else {
          // Retry with the new token. Read from storage: this closure still has
          // the old one.
          stopIfSomeoneElse();
          const newToken = localStorage.getItem('access_token');
          response = await fetch(`${config.apiBase}${url}`, {
            ...options,
            headers: { ...headers, Authorization: `Bearer ${newToken}` },
          });

          if (response.status === 401) {
            if (newToken && localStorage.getItem('access_token') === newToken) clearAuth();
            throw new Error('Session expired. Please log in again.');
          }
        }
      }

      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Request failed' }));
        throw new Error(
          (error as { error?: string; message?: string }).error ||
            (error as { message?: string }).message ||
            'Request failed',
        );
      }

      return response.json();
    },
    [config.apiBase, getAuthHeaders, clearAuth, refreshToken, user]
  );

  // A sign-out in another app, or in another tab of this one, while this page is
  // open. The signer was asked there; here only this page signs out. The guard
  // above calls the same when someone else has signed in.
  //
  // Another tab of this app shares the storage and may have signed in anew
  // since: its token is not this page's to delete. Unless it is a renewed token
  // of someone who is no longer the one signed in to Cloistr: left behind, it
  // would open their account again on the next visit.
  signOutHereRef.current = () => {
    const stored = localStorage.getItem('access_token');
    const owner = localStorage.getItem('user_pubkey');
    const signedIn = getSharedSession()?.pubkey;
    const ended =
      !stored ||
      stored === tokenRef.current ||
      signedOutAt() > tokenSavedAt(stored) ||
      (!!owner && !!signedIn && owner !== signedIn);
    blockSignIn();
    if (ended) dropToken();
    else clearPage();
  };
  useEffect(() => {
    if (!token) return;
    return onSignedOutElsewhere(
      () => {
        const held = localStorage.getItem('access_token');
        return held ? tokenSavedAt(held) : null;
      },
      () => signOutHereRef.current(),
    );
  }, [token]);

  // ==========================================
  // Initialization
  // ==========================================

  // Before initAuth, so its timers are allowed. After unmount none may start,
  // even from an answer that is still on its way.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTimer();
    };
  }, [stopTimer]);

  useEffect(() => {
    const initAuth = async () => {
      setLoading(true);

      // Check for NIP-07 extension
      setExtensionAvailable(isNip07Supported());

      // Try to validate existing token
      const hasValidToken = await validateToken();

      // NO auto-login through the extension.
      //
      // This branch used to call connectNip07() whenever the sticky
      // `cloistr_auth_method` cookie said nip07 — first, before anything else,
      // and then `return`, which ALSO skipped the signer-session bootstrap
      // below. On a browser that had signed in with an extension once, that
      // made every load open an extension prompt and made the signer session
      // unreachable forever, so dismissing the prompt left no way in at all.
      //
      // window.nostr prompts the moment it is read, and a page load is not user
      // intent. The extension is now offered by the login UI as a button. See
      // authRestorePolicy.ts.
      if (!hasValidToken && isCloistrDomain()) {
        const session = getSharedSession();
        setOfferExtension(
          planPageLoadRestore({
            method: session?.method,
            onCloistrDomain: true,
            nip07Available: isNip07Supported(),
          }).offerExtensionInLoginUi,
        );
      }

      setLoading(false);
    };

    initAuth();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validateToken]);

  // Key-list bootstrap: call the shared bootstrapKeys() so authState.keys is
  // populated and the cookie + cross-tab sync is live.  On success the ssoSigner
  // effect below picks up the minted signer and drives the backend JWT exchange.
  // Runs for EVERY session method — see the note in the gate below.
  const bootstrapAttempted = useRef(false);
  // Its own, not the effect's below: that runs again when bootstrapKeys changes
  // during the restore, and took the limit away with it.
  const safetyCapRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(safetyCapRef.current), []);
  useEffect(() => {
    if (restoreSettled) clearTimeout(safetyCapRef.current);
  }, [restoreSettled]);
  useEffect(() => {
    const session = getSharedSession();

    // ALREADY RUNNING: leave the gate alone.
    //
    // This effect re-runs whenever `bootstrapKeys` changes identity. The old
    // code lumped "already attempted" in with the genuine no-restore cases and
    // called setIsResolving(false), which RELEASED THE GATE WHILE THE FIRST
    // BOOTSTRAP WAS STILL IN FLIGHT. The app then rendered logged-out, redirected
    // to /login, and only landed on /inbox once the restore finally resolved.
    //
    // Measured on mail: /login at t=3s, /inbox at t=6s, on an account with a
    // perfectly valid session. Reported as "signing you in securely doesn't
    // work" and as logins not persisting — the session was fine, the gate just
    // let go too early.
    //
    // Releasing here is only correct when no restore will be attempted at all.
    if (bootstrapAttempted.current) return;

    // Deliberately NOT skipped for nip07 sessions any more. Skipping was what
    // made the sticky method cookie a one-way door: the one path that could
    // restore a real signer session was never tried on the browsers that most
    // needed it. bootstrapKeys() returns false harmlessly when there is no
    // signer-session cookie, so the cost of trying is one request.
    if (!planPageLoadRestore({
      method: session?.method,
      onCloistrDomain: isCloistrDomain(),
      nip07Available: false,
    }).attemptSignerSession) {
      setRestoreSettled(true);
      setIsResolving(false);
      return;
    }
    bootstrapAttempted.current = true;

    // Safety cap: bound restoreSettled so the gate cannot hold forever if the
    // bootstrap or backend exchange hangs. Same 30s window as
    // SharedAuthProvider's SSO_SAFETY_CAP_MS. Cleared on any normal resolution.
    safetyCapRef.current = setTimeout(() => {
      setRestoreSettled(true);
      setIsResolving(false);
      if (tokenRef.current || goesOnSignedOut()) return;
      if (hasSharedSession()) setCouldNotCheck(true);
      else chooseOnUse(); // the app is shown, signed out
    }, 30_000);

    // As SharedAuthProvider does: one failure is nearly always a passing one.
    withSignerRetry(() => bootstrapKeys(hold), { attempts: 3, baseDelayMs: 600, maxDelayMs: 2500 }).then((ok) => {
      if (!ok) { clearTimeout(safetyCapRef.current); setRestoreSettled(true); setIsResolving(false); }
      // If ok, the ssoSigner effect fires once the signer is registered and
      // releases isResolving after the backend exchange. safetyCap bounds
      // the whole flow (bootstrap + backend JWT exchange).
    }).catch((error: unknown) => {
      clearTimeout(safetyCapRef.current);
      // A locked key needs their password, so the app's sign-in is right there.
      // Nor over the page of someone who went on signed out.
      if (
        !(error instanceof SignedOutError) &&
        !isKeyLockedError(error) &&
        hasSharedSession() &&
        !goesOnSignedOut()
      ) {
        setCouldNotCheck(true);
      }
      setRestoreSettled(true);
      setIsResolving(false);
    });

  }, [bootstrapKeys, setIsResolving, hold, goesOnSignedOut, chooseOnUse]);

  // Once bootstrap (or any other path) yields a live signer, exchange it for
  // the backend JWT.
  useEffect(() => {
    if (!ssoSigner || token || ssoSigner === exchangedSignerRef.current) return;
    const signOuts = signOutCountRef.current;
    // One at a time. One from before a sign-out does not count: it is dropped.
    if (exchangeBusyRef.current === signOuts) return;
    exchangedSignerRef.current = ssoSigner;
    exchangeBusyRef.current = signOuts;
    // The restore or sign-in that made this connection, from its beginning. One
    // from anywhere else (a key switch) counts as a restore beginning now.
    const origin = originOfConnection(ssoSigner) ?? { restore: beginRestore() };
    const { method, keys, pubkey } = authStateRef.current ?? {};
    performBackendAuth(ssoSigner, origin, {
      method: method ?? 'nip46',
      bunkerUrl: method === 'nip46' ? activeBunkerUrl(keys, pubkey) : undefined,
    }).catch(() => {
      // Allow a retry on a later change (e.g. manual re-attempt), but not with
      // a signer the user has signed out of.
      if (signOutCountRef.current === signOuts) exchangedSignerRef.current = null;
    }).finally(() => {
      if (exchangeBusyRef.current === signOuts) exchangeBusyRef.current = null;
      // The signer changed while this ran: look again.
      if (ssoSignerRef.current !== ssoSigner) setSsoExchangeRound((n) => n + 1);
      setRestoreSettled(true);
      setIsResolving(false);
    });
  }, [ssoSigner, token, ssoExchangeRound, performBackendAuth, setIsResolving]);

  // Settle immediately when the backend already has a valid JWT. Covers the
  // path where bootstrapKeys(true) succeeds but the ssoSigner exchange is
  // skipped because initAuth already validated a stored token.
  useEffect(() => {
    if (token) setRestoreSettled(true);
    if (token) endSignedOutChoice();
  }, [token, endSignedOutChoice]);

  // The person would rather not wait. The session stays, but whatever is still
  // on its way does not take the page over (ContinuedSignedOut.tsx).
  const stopWaiting = useCallback(() => {
    goOnSignedOut();
    setCouldNotCheck(false);
    const known = authStateRef.current;
    if (known?.isConnected && known.pubkey) {
      // The signer has answered; this app's own server has not. Drop that sign-in.
      hold({ pubkey: known.pubkey });
      signOutCountRef.current += 1;
      exchangedSignerRef.current = ssoSignerRef.current;
      letGoHere();
    }
    setRestoreSettled(true);
    setIsResolving(false);
  }, [goOnSignedOut, hold, letGoHere, setIsResolving]);

  // ==========================================
  // SharedSessionContext value (mirrors SharedAuthProvider)
  // ==========================================

  const pinValue = useMemo(() => ({
    pinnedPubkey: pin.pinnedPubkey,
    setPinnedPubkey: pin.setPinnedPubkey,
    clearPin: pin.clearPin,
  }), [pin.pinnedPubkey, pin.setPinnedPubkey, pin.clearPin]);

  const sharedSessionValue = useMemo(() => ({
    hasSharedSession: hasSharedSession(),
    getSharedSession: (): SharedSession | null => getSharedSession(),
    isCloistrDomain: isCloistrDomain(),
    isResolving,
    restoreSettled,
    // This provider has no signer bootstrap of its own; it is never the source
    // of an unreachable-signer state.
    signerUnreachable: false,
    retrySignerConnect: async () => false,
    offerExtension,
    // This app has a token of its own, which a reload keeps.
    extensionAsleep: false,
    pin: pinValue,
  }), [isResolving, restoreSettled, pinValue, offerExtension]);

  // ==========================================
  // Context Value
  // ==========================================

  const value = useMemo<BackendAuthContextValue>(
    () => ({
      user,
      token,
      tokenExpiry,
      loading,
      extensionAvailable,
      authError,
      loginWithExtension,
      loginWithBunker,
      logout,
      isAuthenticated,
      getAuthHeaders,
      apiCall,
      formatPubkey,
    }),
    [
      user,
      token,
      tokenExpiry,
      loading,
      extensionAvailable,
      authError,
      loginWithExtension,
      loginWithBunker,
      logout,
      isAuthenticated,
      getAuthHeaders,
      apiCall,
      formatPubkey,
    ]
  );

  // Gate the app behind the SAME "Signing you in securely" view SharedAuthProvider
  // uses. Added 2026-08-17.
  //
  // This provider previously rendered `children` straight through with no gate,
  // so every backend-auth app invented its own placeholder — cloistr-email showed
  // a bare "Loading...". Reported on mail.cloistr.xyz: the silent SSO ran on page
  // load, failed, and the user saw neither the fleet's gate nor any explanation,
  // making mail look like a different product with a different sign-in.
  //
  // Condition mirrors SharedAuthProvider's `restoringSession`: only gate while
  // the on-load restore is genuinely in flight, only when logged out, and only
  // on a cloistr.xyz domain (elsewhere there is no shared session to restore, so
  // gating would just stall the app behind a spinner that can never resolve).
  const restoreView = decideRestoreView({
    restoreSettled,
    hasSharedSession: hasSharedSession(),
    isCloistrDomain: isCloistrDomain(),
    signerHint,
  });

  return (
    <SharedSessionContext.Provider value={sharedSessionValue}>
      <BackendAuthContext.Provider value={value}>
        {restoreView === 'pending' ? (
          <main><AuthPendingView /></main>
        ) : restoreView === 'gate' ? (
          <main><AuthRestoreGate onContinue={stopWaiting} /></main>
        ) : couldNotCheck && !user && hasSharedSession() ? (
          <main>
            <AuthRestoreGate
              error="We could not finish signing you in. You have not been signed out."
              onContinue={stopWaiting}
            />
          </main>
        ) : (
          // By the app's own login: what the page shows belongs to its token.
          <IdentityBoundary person={user?.pubkey ?? null} remount={remountOnIdentityChange}>
            {children}
          </IdentityBoundary>
        )}
        {signedOutChoice.held && !user && (
          <StillSignedInNotice
            account={signedOutChoice.held}
            signerUrl={config.signerUrl}
            onDismiss={signedOutChoice.dismiss}
          />
        )}
      </BackendAuthContext.Provider>
    </SharedSessionContext.Provider>
  );
}

// ============================================
// Main Provider
// ============================================

// signerUrl is deliberately NOT here: it comes from the runtime config, which
// fails closed (throws) when absent. Read at module load, that made merely
// importing @cloistr/ui throw anywhere without a config, including every
// consuming app's unit tests. It is read when the provider renders instead.
const DEFAULT_CONFIG: Omit<Required<BackendAuthConfig>, 'signerUrl'> = {
  apiBase: '/api',
  challengeEndpoint: '/auth/challenge',
  verifyEndpoint: '/auth/verify',
  refreshEndpoint: '/auth/refresh',
  tokenInfoEndpoint: '/auth/token-info',
  refreshBeforeExpiryMinutes: 2,
};

/**
 * BackendAuthProvider - Authentication for apps with backend JWT tokens
 *
 * @example
 * ```tsx
 * function App() {
 *   return (
 *     <BackendAuthProvider config={{ apiBase: '/api' }}>
 *       <YourApp />
 *     </BackendAuthProvider>
 *   );
 * }
 *
 * function YourComponent() {
 *   const { user, loginWithExtension, apiCall, isAuthenticated } = useBackendAuth();
 *
 *   const fetchData = async () => {
 *     const data = await apiCall('/tasks');
 *     console.log(data);
 *   };
 *
 *   if (!isAuthenticated()) {
 *     return <button onClick={loginWithExtension}>Login</button>;
 *   }
 *
 *   return <div>Welcome, {user?.pubkey}</div>;
 * }
 * ```
 */
export function BackendAuthProvider({ children, config, remountOnIdentityChange }: BackendAuthProviderProps) {
  const mergedConfig: Required<BackendAuthConfig> = {
    ...DEFAULT_CONFIG,
    ...config,
    signerUrl: config?.signerUrl || getSignerUrl(),
  };

  // Hoist resolveSigner into a stable ref so AuthProvider receives a stable
  // function reference while BackendAuthInner's closure stays up-to-date.
  // Mirrors the identical pattern in SharedAuthProvider.
  const resolveSignerRef = useRef<
    ((identity: KeyIdentity) => Promise<SignerInterface>) | undefined
  >(undefined);

  const resolveSignerProp = useCallback(
    (identity: KeyIdentity): Promise<SignerInterface> => {
      if (!resolveSignerRef.current) {
        return Promise.reject(new Error('resolveSigner not yet initialized'));
      }
      return resolveSignerRef.current(identity);
    },
    [],
  );

  return (
    <AuthProvider autoRestore={false} resolveSigner={resolveSignerProp}>
      <BackendAuthInner
        config={mergedConfig}
        resolveSignerRef={resolveSignerRef}
        remountOnIdentityChange={remountOnIdentityChange}
      >
        {children}
      </BackendAuthInner>
    </AuthProvider>
  );
}
