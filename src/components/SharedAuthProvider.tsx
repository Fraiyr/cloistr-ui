/**
 * SharedAuthProvider - Cross-subdomain authentication provider
 *
 * Wraps the collab-common AuthProvider and adds cross-domain session sync.
 * Enables single sign-on across all *.cloistr.xyz services.
 *
 * Multi-identity: on load, fetches all keys from the signer, calls setKeys(),
 * mints a signer for the active key, and passes resolveSigner so setActiveKey()
 * can mint signers for non-active keys on demand.
 *
 * Key-switcher bootstrap and cookie/cross-tab logic lives in
 * src/lib/keySwitcher.ts (useKeySwitcherBootstrap) and is shared with
 * BackendAuthProvider so JWT apps get identical multi-identity behaviour.
 */

import { IdentityBoundary } from './IdentityBoundary.js';
import { getSignerUrl } from '../lib/runtimeConfig.js';
import { withSignerRetry, SignedOutError } from '../lib/signerRetry.js';
import { useEffect, useCallback, useRef, createContext, useContext, useMemo, ReactNode, useState} from 'react';
import {
  AuthProvider,
  useNostrAuth,
  useAuthHelpers,
  isNip07Supported,
} from '../auth/index.js';
import type { KeyIdentity, SignerInterface } from '../auth/index.js';
import {
  beginRestore,
  getSharedSession,
  hasSharedSession,
  isSignedOut,
  isCloistrDomain,
  type RestoreToken,
  type SharedSession,
} from '../lib/session.js';
import { useKeySwitcherBootstrap } from '../lib/keySwitcher.js';
import { planPageLoadRestore } from './authRestorePolicy.js';
import { useRelayReconnect } from '../lib/useRelayReconnect.js';
import { AuthPendingView, AuthRestoreGate } from './AuthRestoreGate.js';
import { StillSignedInNotice, useContinuedSignedOut, type HeldAccount } from './ContinuedSignedOut.js';
import { useSignerSessionHint } from '../lib/useSignerSessionHint.js';
import type { SignerSessionHint } from '../lib/useSignerSessionHint.js';
import { SignerReauthPrompt } from './SignerReauthPrompt.js';
import { ExtensionBar } from './ExtensionBar.js';
import { rememberExtension, type RememberedExtension } from '../lib/rememberExtension.js';
import { activeBunkerUrl, connectWithLockedKeyRecovery, probeSignerApi, shouldAdoptForReauth } from '../lib/signerReauth.js';
import { unsealSession } from '../lib/staySignedIn.js';
import { useSessionKeepAlive } from '../lib/useSessionKeepAlive.js';
import { useConnectionGuard } from '../lib/useConnectionGuard.js';
import { bindConnection, originOfConnection } from '../lib/connectionOrigin.js';

/**
 * Backstop for a genuinely hung SSO restore.
 *
 * DERIVED, not picked. The NIP-46 restore is TWO sequential relay handshakes:
 * bootstrapKeys → startNostrConnect waits up to CONNECT_TIMEOUT_MS (10s), and
 * the ack then triggers a second connectNip46 round-trip with the same ceiling.
 * The real worst case is therefore ~20s before anything has gone wrong.
 *
 * This was 12000, which is BELOW that ceiling — so on a slow or mobile network
 * the backstop fired mid-handshake and flipped the app to logged-out while a
 * perfectly valid session was still resolving. The comment beside it already
 * said the cap "must sit ABOVE the NIP-46 relay handshake ceiling"; the value
 * simply did not honour it.
 *
 * Measured on stash: "Connecting to your account…" at 8s and 16s, then the
 * signed-out landing page at 26s, on a valid session. Reported as logins not
 * persisting and as apps refusing a session established elsewhere.
 *
 * 30s = the 20s handshake ceiling plus margin, and matches @cloistr/auth's
 * BASE_TIMEOUT_MS for a NIP-46 request. The happy path never waits this long:
 * attemptAutoConnect's finally releases the gate as soon as bootstrapKeys
 * settles, success or failure. This only bounds a hang.
 */
const SSO_SAFETY_CAP_MS = 30000;

/**
 * The one decision that keeps being got wrong: is the user LOGGED OUT, or is
 * their signer merely UNREACHABLE?
 *
 * "session" = who you are (the shared .cloistr.xyz cookie). Only a genuine
 * expiry justifies asking for credentials.
 * "signer reachability" = can we reach their bunker over relays right now.
 * That is transient and must be retried, then surfaced as "try again".
 *
 * Conflating them is what let a relay hiccup render a login prompt over a
 * perfectly valid session — which to a non-technical user reads as "this app
 * randomly logs me out", and is fatal for a product holding their mail.
 *
 * Pure and exported so the rule is pinned by test rather than living inside a
 * component nobody can assert on.
 */
export type RestoreOutcome = 'connected' | 'signer-unreachable' | 'logged-out';

/**
 * Should the provider show the "Signing you in securely" gate?
 *
 * The gate holds whenever a shared session exists, we are on a cloistr domain,
 * and the signer restore has not reached a definitive outcome yet. It does NOT
 * check isAuthenticated (the backend JWT or signer connection), because the
 * backend token can be valid while the signer reconnect is still running, and
 * dropping the gate in that state lets the app flash a login screen over a
 * perfectly valid session. Exported and pure so the rule is pinned by test.
 */
export function shouldGateRestore(opts: {
  restoreSettled: boolean;
  hasSharedSession: boolean;
  isCloistrDomain: boolean;
}): boolean {
  return !opts.restoreSettled && opts.hasSharedSession && opts.isCloistrDomain;
}

/**
 * What the provider renders on load: the app, the "signing you in" gate, or a
 * neutral pending view.
 *
 * shouldGateRestore only sees the shared JS-readable cookies. With none, the
 * signer may still hold a session (HttpOnly, so invisible to page code), and
 * rendering the app would show the signed-out page until the restore lands.
 * So on a cloistr domain with no shared cookie, hold a neutral view until the
 * signer session hint answers: 'signed-in' raises the normal gate, anything
 * else renders the app. The hint is capped at ~1s, so an anonymous visitor
 * waits one fast request at most.
 */
export function decideRestoreView(opts: {
  restoreSettled: boolean;
  hasSharedSession: boolean;
  isCloistrDomain: boolean;
  signerHint: SignerSessionHint;
}): 'children' | 'gate' | 'pending' {
  if (shouldGateRestore(opts)) return 'gate';
  if (opts.restoreSettled || !opts.isCloistrDomain) return 'children';
  if (opts.signerHint === 'pending') return 'pending';
  if (opts.signerHint === 'signed-in') return 'gate';
  return 'children';
}

export function classifyRestoreOutcome(opts: {
  connected: boolean;
  hasSession: boolean;
  /**
   * The signer answered 409 key_locked — the replica serving the request did
   * not hold this user's unlocked key.
   *
   * On its own this is NOT a credential prompt: classifying it here still
   * yields 'signer-unreachable'. Operator, 2026-08-25: "when the connection
   * times out, that's not a need to reenter credentials, I can reload the page
   * for a fresh try without them."
   *
   * What changed (operator ruling 2026-10-12): the signer now forwards a
   * session request to whichever replica holds the key, so key_locked means NO
   * replica holds it (typically after a signer deploy), and a reload cannot
   * help. SessionSyncInner therefore retries once silently and, only if the
   * signer API is healthy and the key is still locked, asks the user to sign in
   * again (SignerReauthPrompt). An unreachable signer still never does.
   */
  keyLocked?: boolean;
}): RestoreOutcome {
  if (opts.connected) return 'connected';
  // A session we could not use is NOT a logged-out session — whether the cause
  // was a dead socket or a replica without the key.
  return opts.hasSession || opts.keyLocked ? 'signer-unreachable' : 'logged-out';
}

export interface SharedAuthProviderProps {
  children: ReactNode;
  /**
   * Whether to automatically connect if a shared session exists.
   * Default: true
   */
  autoConnect?: boolean;
  /**
   * Callback when auto-connect completes (success or failure)
   */
  onAutoConnectComplete?: (success: boolean, pubkey?: string) => void;
  /**
   * Signer (IdP) base URL used to resolve the shared `.cloistr.xyz` session on
   * load. Default: https://signer.cloistr.xyz
   */
  signerUrl?: string;
  /**
   * Start the app's content anew when one person replaces another (an account
   * switch, or a sign-in as someone else), so nothing of the first person stays
   * on the page. Default false. Save unfinished work with
   * `useBeforeIdentityChange` first: this throws the page's state away. Caches
   * and stores outside React, and anything above this provider, are the app's
   * to clear (`useIdentityChange`).
   */
  remountOnIdentityChange?: boolean;
  /**
   * `false`: never show "Signing you in securely" in place of the app. For an
   * app that can show something useful by itself while the signer is being
   * reached, such as one with a valid token of its own. Default true.
   *
   * The app then decides, from `useSharedSession()`:
   * - Until `restoreSettled` is true the person is not known to be signed out. Do
   *   not show a signed-out page or a sign-in form. Not `isResolving`: it can
   *   turn false a moment before the connection shows.
   * - `signerUnreachable` is not signed out either: offer `retrySignerConnect()`.
   * - Show data by the app's own token only if that token's person is the one in
   *   `getSharedSession()`. Otherwise it may be someone else's. Look again
   *   whenever that may have changed: when the page is shown or gets the focus,
   *   and on `useIdentityChange`.
   * - And only if nobody has signed out since the token was saved:
   *   `signedOutAt()` on opening, `onSignedOutElsewhere()` while it is open.
   * - Nothing can be signed until `authState.isConnected`.
   */
  gate?: boolean;
  /**
   * Keep an extension sign-in across a page load. Default false: the person is
   * signed out on every reload, and can come back with a click. Needs
   * @cloistr/auth 2.1.
   *
   * The page shows them as signed in and does NOT ask the extension: not on
   * loading, and not for anything the app does by itself. Such a call fails with
   * `NEEDS_CLICK`, and a bar offers "Continue with your extension". A call goes
   * through only within a few seconds after a click or key press, anywhere on the
   * page: so what the app does by itself just after one reaches the extension
   * too. Before turning it on:
   * - Show nothing private, such as a cache, while `extensionAsleep` is true. Who
   *   is signed in is only remembered until the extension has answered.
   * - Load again what failed with `NEEDS_CLICK` once `extensionAsleep` turns
   *   false, and do not show it as an error.
   * - Sign nothing for what is public: each such call brings up the bar.
   */
  rememberExtension?: boolean;
}

/**
 * Context for shared session state
 */
interface SharedSessionContextValue {
  /** Whether a shared session cookie exists */
  hasSharedSession: boolean;
  /** Get the shared session data */
  getSharedSession: () => SharedSession | null;
  /** Whether running on a cloistr.xyz domain */
  isCloistrDomain: boolean;
  /**
   * True while the on-load SSO restore, or a "Try again", is in flight: for a
   * "signing you in" indicator. To decide that the user is signed out, or to
   * redirect to a login screen, wait for `restoreSettled` instead.
   */
  isResolving: boolean;
  /**
   * True once the page-load signer restore has reached a definitive outcome:
   * the signer connected, or the restore failed (unreachable, logged out,
   * safety cap). False from mount until that point.
   *
   * Gate on this instead of combining isResolving/isConnecting/isConnected:
   * those flags update in different React contexts and there is a render gap
   * between them where the gate drops while the signer is still settling.
   */
  restoreSettled: boolean;
  /**
   * The session is VALID but the signer could not be reached, after bounded
   * retries. Apps MUST render the recovery screen for this, never a login
   * prompt: session validity and signer reachability are different things, and
   * conflating them is what made a relay hiccup look like "this app randomly
   * logged me out".
   */
  signerUnreachable: boolean;
  /** Retry the signer connect. Backs the recovery screen's "Try again". */
  retrySignerConnect: () => Promise<boolean>;
  /**
   * The user's last method was the extension and one is installed, so the login
   * UI should put it front and centre.
   *
   * It is an OFFER, never an action: restore does not touch window.nostr, since
   * reading it prompts and a page load is not user intent. See
   * authRestorePolicy.ts.
   */
  offerExtension: boolean;
  /**
   * With `rememberExtension`: signed in by an extension that has not been asked
   * since the page was loaded. Turns false once it has answered.
   */
  extensionAsleep: boolean;
  /**
   * Per-tab pin utilities. The pin overrides the global active key for this tab
   * only (stored in sessionStorage, not propagated via cookie).
   */
  pin: {
    /** Currently pinned pubkey for this tab, or null */
    pinnedPubkey: string | null;
    /** Pin a pubkey to this tab and switch locally (no global cookie write) */
    setPinnedPubkey: (pubkey: string) => void;
    /** Clear the per-tab pin */
    clearPin: () => void;
  };
}

const SharedSessionContext = createContext<SharedSessionContextValue | null>(null);

export { SharedSessionContext };

/**
 * Hook to access shared session utilities
 */
export function useSharedSession(): SharedSessionContextValue {
  const context = useContext(SharedSessionContext);
  if (!context) {
    throw new Error('useSharedSession must be used within SharedAuthProvider');
  }
  return context;
}

/**
 * Hook to access shared session utilities without throwing.
 * Returns null when used outside SharedAuthProvider (e.g. bare AuthProvider apps).
 */
export function useSharedSessionMaybe(): SharedSessionContextValue | null {
  return useContext(SharedSessionContext);
}

/**
 * Inner component that handles session sync after auth context is available.
 *
 * It also wires up the resolveSigner function into the ref that SharedAuthProvider
 * passes to AuthProvider — this is the only way to give AuthProvider a signer-mint
 * callback that itself needs the auth context (connectViaNostrConnect).
 */
function SessionSyncInner({
  children,
  autoConnect,
  onAutoConnectComplete,
  signerUrl: signerUrlProp,
  resolveSignerRef,
  remountOnIdentityChange = false,
  gate = true,
  rememberExtension: remembers = false,
}: SharedAuthProviderProps & {
  resolveSignerRef: React.MutableRefObject<((identity: KeyIdentity) => Promise<SignerInterface>) | undefined>;
}) {
  const signerUrl = signerUrlProp || getSignerUrl();
  const { authState, signer, registerKey } = useNostrAuth();
  const { isAuthenticated } = useAuthHelpers();
  const autoConnectAttempted = useRef(false);
  const prevIsConnectingRef = useRef(authState.isConnecting);

  // Re-sign-in for a signer session that has really ended (see
  // lib/signerReauth.ts). Every caller waiting on it joins the same prompt.
  const [reauthOpen, setReauthOpen] = useState(false);
  const reauthWaiters = useRef<Array<{ resolve: () => void; reject: (e: Error) => void }>>([]);
  const requestReauth = useCallback(
    () =>
      new Promise<void>((resolve, reject) => {
        reauthWaiters.current.push({ resolve, reject });
        setReauthOpen(true);
      }),
    [],
  );
  const settleReauth = useCallback((signedIn: boolean) => {
    const waiters = reauthWaiters.current;
    reauthWaiters.current = [];
    setReauthOpen(false);
    for (const w of waiters) {
      if (signedIn) w.resolve();
      else w.reject(new Error('re-sign-in declined'));
    }
  }, []);

  // Part 4 of the signer-resilience design: reconnect relay WebSockets when
  // the page regains visibility (phone app-switcher, file picker, screen lock)
  // or the network comes back online — before the user next acts. Apps using
  // SharedAuthProvider get this automatically with no extra mount required.
  useRelayReconnect();

  // Sliding "until I sign out" sessions renew on use; keep an open tab using
  // it (see lib/useSessionKeepAlive.ts).
  // Not after an unconfirmed sign-out: that session is meant to end.
  useSessionKeepAlive(signerUrl, isAuthenticated && isCloistrDomain() && !isSignedOut());

  // All multi-identity / cookie / cross-tab logic lives here.
  const {
    mintSignerForKey: _mintSignerForKey,
    resolveSigner,
    bootstrapKeys,
    isResolving,
    setIsResolving,
    pin,
    adoptSignerForReauth,
  } = useKeySwitcherBootstrap(signerUrl, autoConnect !== false && hasSharedSession(), { requestReauth });

  // Keep the ref up-to-date so AuthProvider always calls the current closure
  useEffect(() => {
    resolveSignerRef.current = resolveSigner;
  }, [resolveSignerRef, resolveSigner]);

  // A session opened through the sign-in form arrives RAW: only the page-load
  // restore wrapped its signers, so a user who signed in and kept working got a
  // bare timeout after the next signer deploy (measured live 2026-10-12). Give
  // it the same recovery. Same pubkey and method, so no identity-change event
  // fires. Read through refs: registerKey changes identity whenever the key
  // list does, and re-running mid-fetch would drop the adoption.
  const hasRememberedBunker = () => {
    try {
      // @cloistr/auth's storage key for a bunker connection (context.js).
      return !!window.localStorage.getItem('cloistr:auth:bunkerUrl');
    } catch {
      return false;
    }
  };
  const adoptRef = useRef(adoptSignerForReauth);
  adoptRef.current = adoptSignerForReauth;
  const registerKeyRef = useRef(registerKey);
  registerKeyRef.current = registerKey;
  useEffect(() => {
    if (
      !shouldAdoptForReauth({
        signer,
        isConnected: !!authState.isConnected,
        method: authState.method,
        pubkey: authState.pubkey,
        onCloistrDomain: isCloistrDomain(),
        bunkerUrl: activeBunkerUrl(authState.keys, authState.pubkey),
        rememberedBunker: hasRememberedBunker(),
      })
    ) {
      return;
    }
    const pubkey = authState.pubkey as string;
    let live = true;
    void adoptRef.current(signer!, pubkey).then((wrapped) => {
      // Only if the session is still the one we looked up.
      if (!live || !wrapped) return;
      const origin = originOfConnection(signer);
      if (origin) bindConnection(wrapped, origin, true);
      registerKeyRef.current({ pubkey, method: 'nip46' }, wrapped, { activate: true });
    });
    return () => {
      live = false;
    };
  }, [signer, authState.isConnected, authState.method, authState.pubkey, authState.keys]);

  // Saves the shared session with each new connection, refuses one that a
  // sign-out or Cancel has overtaken, and clears it on disconnect.
  const signedOutChoice = useContinuedSignedOut();
  useConnectionGuard({ ownsSharedSession: true, signerUrl, onSomeoneElseAtSigner: signedOutChoice.offer });
  const { chosen: goesOnSignedOut, choose: goOnSignedOut, chooseOnUse, reset: endSignedOutChoice, hold } = signedOutChoice;

  /**
   * SSO bootstrap: resolve the shared `.cloistr.xyz` signer session on load.
   * Delegates the key-list + signer mint to bootstrapKeys() from the shared hook.
   */
  const attemptSsoConnect = useCallback(async (hold?: (account: HeldAccount) => boolean): Promise<boolean> => {
    // Bounded retry with backoff and full jitter. A NIP-46 connect failing once
    // is almost always transient — a relay socket that died while the phone was
    // backgrounded — and the previous code gave up after ONE attempt and handed
    // the app a "not connected", which rendered a login prompt over a perfectly
    // valid session.
    //
    // ~3 attempts inside the safety cap, so the user reaches a decision in a few
    // seconds instead of staring at a spinner for 30.
    return withSignerRetry(async () => {
      // bootstrapKeys returns false when the user is not authenticated (401)
      // or has no keys. It throws for actual connection failures.
      return await bootstrapKeys(hold);
    }, { attempts: 3, baseDelayMs: 600, maxDelayMs: 2500 });
  }, [bootstrapKeys]);

  /**
   * attemptSsoConnect, plus recovery when the key is locked (see
   * connectWithLockedKeyRecovery). Any other failure is rethrown unchanged.
   */
  const connectWithRecovery = useCallback(
    (hold?: (account: HeldAccount) => boolean) =>
      connectWithLockedKeyRecovery({
        connect: () => attemptSsoConnect(hold),
        probe: () => probeSignerApi(signerUrl),
        unseal: () => unsealSession(signerUrl),
        // No sign-in prompt over the page of someone who went on signed out.
        requestReauth: () =>
          hold && goesOnSignedOut() ? Promise.reject(new Error('continued signed out')) : requestReauth(),
      }),
    [attemptSsoConnect, requestReauth, signerUrl, goesOnSignedOut],
  );

  const [signerUnreachable, setSignerUnreachable] = useState(false);
  const [offerExtension, setOfferExtension] = useState(false);
  const [restoreSettled, setRestoreSettled] = useState(false);
  const signerHint = useSignerSessionHint(
    signerUrl,
    autoConnect !== false && isCloistrDomain() && !hasSharedSession() && !isSignedOut(),
  );

  // A restore given up because the person signed out, or signed in another way
  // meanwhile, says nothing about reaching their signer.
  const connectedRef = useRef(authState.isConnected);
  connectedRef.current = authState.isConnected;

  const [retrying, setRetrying] = useState(false);
  const retryRun = useRef(0);
  const reauthOpenRef = useRef(false);
  reauthOpenRef.current = reauthOpen;
  const retrySignerConnect = useCallback(async (): Promise<boolean> => {
    const run = ++retryRun.current;
    const current = () => run === retryRun.current;
    setSignerUnreachable(false);
    endSignedOutChoice();
    // The restore does not raise authState.isConnecting (it connects the page
    // only once it has been checked), and "Try again" must show it is working.
    setRetrying(true);

    // Capped as the page-load restore is: a signer can accept the connection
    // and never answer. Not while the person is being asked to sign in again.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<'capped'>((resolve) => {
      const arm = () => {
        timer = setTimeout(() => (reauthOpenRef.current ? arm() : resolve('capped')), SSO_SAFETY_CAP_MS);
      };
      arm();
    });
    const attempt = connectWithRecovery().then(
      (ok) => {
        // Also when it answers after the cap: it is reachable after all.
        if (ok) setSignerUnreachable(false);
        return { ok, unreachable: !ok };
      },
      (error: unknown) => ({ ok: false, unreachable: !(error instanceof SignedOutError) }),
    );
    const result = await Promise.race([attempt, capped]);
    clearTimeout(timer);
    const { ok, unreachable } = result === 'capped' ? { ok: false, unreachable: true } : result;
    // A newer retry has taken over: its outcome counts, not this one's.
    if (current()) {
      if (unreachable && !connectedRef.current) setSignerUnreachable(true);
      setRetrying(false);
    }
    return ok;
  }, [connectWithRecovery, endSignedOutChoice]);

  // restoreSettled: true once the signer is connected or the restore
  // definitely failed. Covers the React render gap between isResolving
  // clearing and authState.isConnected propagating.
  useEffect(() => {
    if (!authState.isConnected) return;
    setRestoreSettled(true);
    endSignedOutChoice();
  }, [authState.isConnected, endSignedOutChoice]);

  /** The page-load restore is running; it says itself how it ended. */
  const restoring = useRef(false);

  useEffect(() => {
    const wasConnecting = prevIsConnectingRef.current;
    prevIsConnectingRef.current = authState.isConnecting;
    // A sign-in that failed says nothing about a restore still under way, nor
    // about the signer of someone who went on signed out.
    if (wasConnecting && !authState.isConnecting && !authState.isConnected && !restoring.current) {
      if (hasSharedSession() && !goesOnSignedOut()) setSignerUnreachable(true);
      setRestoreSettled(true);
    }
  }, [authState.isConnecting, authState.isConnected, goesOnSignedOut]);

  // The person would rather not wait. The session stays, and the restore may
  // still finish, but it does not take the page over (ContinuedSignedOut.tsx).
  const stopWaiting = useCallback(() => {
    goOnSignedOut();
    setRestoreSettled(true);
    setIsResolving(false);
  }, [goOnSignedOut, setIsResolving]);

  const [remembered, setRemembered] = useState<RememberedExtension | null>(null);
  const [extensionAsleep, setExtensionAsleep] = useState(false);
  const [extensionNeeded, setExtensionNeeded] = useState(false);
  /** Show who signed in with the extension. It is not asked. True if they are shown, or held. */
  const showRemembered = useCallback((restore: RestoreToken): boolean => {
    const session = getSharedSession();
    if (!remembers || session?.method !== 'nip07') return false;
    // Somebody else has signed in since the page began to look. A sign-out since
    // then is useConnectionGuard's to see, by the origin bound below.
    if (restore.held?.pubkey !== session.pubkey) return false;
    if (hold({ pubkey: session.pubkey })) return true;
    const extension = rememberExtension(session.pubkey);
    if (!extension) return false;
    bindConnection(extension, { restore });
    setRemembered(extension);
    setExtensionAsleep(true);
    // Before the app can see it: it may need a signature as it first renders.
    extension.onNeedsClick(() => setExtensionNeeded(true));
    void extension.whenAwake.then(() => setExtensionAsleep(false));
    registerKeyRef.current({ pubkey: session.pubkey, method: 'nip07' }, extension, { activate: true });
    return true;
  }, [remembers, hold]);

  const attemptAutoConnect = useCallback(async () => {
    // This function changes while the restore runs, and is then called again.
    // The restore clears isResolving itself when it ends.
    if (restoring.current && !isAuthenticated) return;
    if (autoConnectAttempted.current || isAuthenticated || authState.isConnecting) {
      setIsResolving(false);
      return;
    }
    autoConnectAttempted.current = true;
    restoring.current = true;

    try {
      // Check the shared session cookie first to detect NIP-07 sessions before
      // attempting any signer-session bootstrap.
      const session = getSharedSession();
      const began = beginRestore();

      // The extension is NOT reachable from this code path at all.
      //
      // `cloistr_auth_method` is sticky: one extension sign-in pins the cookie
      // to "nip07" for 30 days across every *.cloistr.xyz app. This branch used
      // to answer that by calling connectNip07() whenever the silent path
      // failed — and connectNip07() touches window.nostr, which makes Alby or
      // nos2x prompt the instant it is read.
      //
      // On a browser that has never established a signer session — which is
      // precisely a browser where you once chose "extension" — the silent path
      // CANNOT succeed, so that fallback fired on every single load, and
      // dismissing it left the user with no way in.
      //
      // Operator, 2026-08-25: "I logged in ONE TIME with the extension and now
      // the default behavior is force extension login and when I exit that,
      // fail login altogether."
      //
      // keySwitcher already states the rule this restores ("NEVER auto-switch
      // INTO a NIP-07 key"): an extension is a USER-PRESENT signer and may only
      // be invoked by explicit intent. A page load is not intent. So the plan
      // below only ever decides whether to OFFER it in the login UI.
      const plan = planPageLoadRestore({
        method: session?.method,
        onCloistrDomain: isCloistrDomain(),
        nip07Available: isNip07Supported(),
      });
      setOfferExtension(plan.offerExtensionInLoginUi);

      // 1. SSO first: silent reconnect via the signer session (NIP-46 / nostrconnect).
      try {
        if (await connectWithRecovery(hold)) {
          setSignerUnreachable(false);
          onAutoConnectComplete?.(true);
          return;
        }
      } catch (error) {
        // Their key is in the extension: they do not need the signer.
        if (!(error instanceof SignedOutError) && showRemembered(began)) {
          setRestoreSettled(true);
          onAutoConnectComplete?.(true);
          return;
        }
        console.warn('SSO bootstrap failed after retries:', error);
        // NOTE: a locked key was already handled inside connectWithRecovery
        // (silent retry, then a re-sign-in prompt only if the signer is
        // healthy). Reaching here means the signer was unreachable, or the
        // user declined to sign in now: both get the retry and the "try
        // again" screen, never a credential prompt.
        //
        // No extension call on this path — see the note above.
        //
        // A shared session cookie means the user IS signed in; we simply could
        // not reach their signer. Surfacing that as "not connected" is what
        // produced a credential prompt over a valid session. Flag it instead so
        // the app renders recovery, and do NOT report a failed auto-connect.
        const signedOut = error instanceof SignedOutError;
        if (
          !signedOut &&
          !goesOnSignedOut() &&
          classifyRestoreOutcome({ connected: connectedRef.current, hasSession: !!session }) === 'signer-unreachable'
        ) {
          setSignerUnreachable(true);
          setRestoreSettled(true);
          return;
        }
      }

      if (showRemembered(began)) {
        setRestoreSettled(true);
        onAutoConnectComplete?.(true);
        return;
      }

      // 2. Legacy fallback: check if a shared session cookie exists. On non-cloistr
      // origins (dev/test) we can't drive the nostrconnect flow, so we report
      // not-connected and let the app show its login UI.
      setRestoreSettled(true);
      onAutoConnectComplete?.(false, session?.pubkey);
    } finally {
      // Restore settled (success OR failure) — release the login gate.
      restoring.current = false;
      setIsResolving(false);
    }
  }, [isAuthenticated, authState.isConnecting, connectWithRecovery, onAutoConnectComplete, setIsResolving, goesOnSignedOut, hold, showRemembered]);

  // Safety cap in its own effect so it cannot restart when attemptAutoConnect
  // changes identity during the restore handshake. Its dependencies
  // are all stable, so this fires once on mount.
  useEffect(() => {
    if (autoConnect === false) return;
    const safety = setTimeout(() => {
      if (restoring.current && !connectedRef.current && !goesOnSignedOut()) chooseOnUse();
      setRestoreSettled(true);
      setIsResolving(false);
    }, SSO_SAFETY_CAP_MS);
    return () => clearTimeout(safety);
  }, [autoConnect, setIsResolving, goesOnSignedOut, chooseOnUse]);

  useEffect(() => {
    if (autoConnect === false) {
      setRestoreSettled(true);
      setIsResolving(false);
      return;
    }
    const timeout = setTimeout(attemptAutoConnect, 100);
    return () => clearTimeout(timeout);
  }, [autoConnect, attemptAutoConnect, setIsResolving]);

  /**
   * Context value for shared session utilities
   */
  const pinValue = useMemo(() => ({
    pinnedPubkey: pin.pinnedPubkey,
    setPinnedPubkey: pin.setPinnedPubkey,
    clearPin: pin.clearPin,
  }), [pin.pinnedPubkey, pin.setPinnedPubkey, pin.clearPin]);

  const sharedSessionValue: SharedSessionContextValue = useMemo(() => ({
    hasSharedSession: hasSharedSession(),
    getSharedSession,
    isCloistrDomain: isCloistrDomain(),
    isResolving: isResolving || retrying,
    restoreSettled,
    signerUnreachable,
    retrySignerConnect,
    offerExtension,
    extensionAsleep: extensionAsleep && !!remembered && signer === remembered,
    pin: pinValue,
  }), [extensionAsleep, remembered, signer, isResolving, retrying, restoreSettled, signerUnreachable, retrySignerConnect, offerExtension, pinValue]);

  // Central login-race guard: hold the app's first render while the signer
  // restore has not settled. Does not check isAuthenticated (the JWT or the
  // signer connection) because a returning user with a still-valid backend
  // token must still wait for the signer to reconnect. Uses restoreSettled
  // instead of isResolving/isConnecting, which update in different React
  // contexts and have a render gap where the gate drops for one frame.
  const restoreView = !gate ? 'children' : decideRestoreView({
    restoreSettled,
    hasSharedSession: hasSharedSession(),
    isCloistrDomain: isCloistrDomain(),
    signerHint,
  });

  return (
    <SharedSessionContext.Provider value={sharedSessionValue}>
      {restoreView === 'pending' ? (
        <AuthPendingView />
      ) : restoreView === 'gate' ? (
        // Shared "signing you in" view shown while the silent SSO restore runs
        // (bounded by the 3s cap). Gives every SharedAuthProvider app a single,
        // consistent login-in-progress affordance instead of a blank flash or a
        // raw nostrconnect modal.
        //
        // Extracted to AuthRestoreGate 2026-08-17 so BackendAuthProvider renders
        // the IDENTICAL view. It previously had no gate at all, which is why
        // mail.cloistr.xyz showed a bare "Loading..." and looked like a
        // different product from the rest of the suite.
        <AuthRestoreGate onContinue={stopWaiting} />
      ) : (
        <IdentityBoundary
          person={authState.isConnected ? authState.activePubkey : null}
          remount={remountOnIdentityChange}
        >
          {children}
        </IdentityBoundary>
      )}
      {remembered && extensionNeeded && extensionAsleep && authState.isConnected && signer === remembered && (
        <ExtensionBar key={authState.pubkey} extension={remembered} />
      )}
      {signedOutChoice.held && !authState.isConnected && (
        <StillSignedInNotice account={signedOutChoice.held} signerUrl={signerUrl} onDismiss={signedOutChoice.dismiss} />
      )}
      {/* Outside the gate on purpose: a locked key found during the on-load
          restore must be able to ask while the gate is still up. */}
      <SignerReauthPrompt
        isOpen={reauthOpen}
        signerUrl={signerUrl}
        onSignedIn={() => settleReauth(true)}
        onDismiss={() => settleReauth(false)}
      />
    </SharedSessionContext.Provider>
  );
}

/**
 * SharedAuthProvider component
 *
 * Drop-in replacement for AuthProvider that adds cross-subdomain session sync.
 * Use this instead of AuthProvider directly to enable single sign-on.
 *
 * @example
 * ```tsx
 * function App() {
 *   return (
 *     <SharedAuthProvider>
 *       <YourApp />
 *     </SharedAuthProvider>
 *   );
 * }
 * ```
 */
export function SharedAuthProvider({
  children,
  autoConnect = true,
  onAutoConnectComplete,
  signerUrl,
  remountOnIdentityChange,
  gate,
  rememberExtension,
}: SharedAuthProviderProps) {
  // resolveSigner is built inside SessionSyncInner (needs connectViaNostrConnect
  // from the auth context). We hoist it into a stable ref so AuthProvider receives
  // a stable function reference while still calling the current closure.
  const resolveSignerRef = useRef<((identity: KeyIdentity) => Promise<SignerInterface>) | undefined>(undefined);

  const resolveSignerProp = useCallback(
    (identity: KeyIdentity): Promise<SignerInterface> => {
      if (!resolveSignerRef.current) {
        return Promise.reject(new Error('resolveSigner not yet initialized'));
      }
      return resolveSignerRef.current(identity);
    },
    [],
  );

  // autoRestore is intentionally FALSE: SessionSyncInner owns the single
  // restore path (SSO-first, then legacy localStorage). Leaving the inner
  // @cloistr/auth autoRestore on would race a second connectNip07() → the
  // extension re-prompt bug the unified-auth work is fixing.
  return (
    <AuthProvider autoRestore={false} resolveSigner={resolveSignerProp}>
      <SessionSyncInner
        autoConnect={autoConnect}
        onAutoConnectComplete={onAutoConnectComplete}
        signerUrl={signerUrl}
        resolveSignerRef={resolveSignerRef}
        remountOnIdentityChange={remountOnIdentityChange}
        gate={gate}
        rememberExtension={rememberExtension}
      >
        {children}
      </SessionSyncInner>
    </AuthProvider>
  );
}
