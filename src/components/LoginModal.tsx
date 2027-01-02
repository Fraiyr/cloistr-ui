import React, { useState, useRef, useEffect, useId } from 'react';
import { ownApp } from '../lib/ownApp.js';
import { beginSignIn, getSharedSession, type SignInAttempt } from '../lib/session.js';
import { whenSessionMayHaveChanged } from '../lib/signedOutElsewhere.js';
import { LINK_REFUSED, signerRefused } from '../lib/bunkerAddress.js';
import { claimConnection } from '../lib/connectionOrigin.js';
import QRCode from 'qrcode';
import type { NostrConnectSession } from '@cloistr/auth';
import {
  signOutsEnded,
  signOutUnderWay,
  signedInWithoutSignerSession,
  signerSessionReplaced,
} from '../lib/signOut.js';
import { useNostrAuth, useAuthHelpers, isValidBunkerUrl } from '../auth/index.js';
import { isValidHumanName } from '../lib/username.js';
import { approveAfterListening } from '../lib/approveAfterListening.js';
import { getSignerUrl, getSignupTerms } from '../lib/runtimeConfig.js';
import { fetchStaySignedInOptions, stayFieldsForLogin, describeGrant, STAY_LABELS } from '../lib/staySignedIn.js';
import type { StayChoice, StayGrant, StaySignedInOptions } from '../lib/staySignedIn.js';

/** Data passed to onSession callback in session mode */
export interface SessionData {
  token: string;
  expiresAt: string;
  user: unknown;
  /** Cleartext password — needed for FROST share-storage unlock on the signer */
  password: string;
  username: string;
}

export interface LoginModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback when modal should close */
  onClose: () => void;
  /** Custom signer URL (defaults to signer.cloistr.xyz) */
  signerUrl?: string;
  /**
   * Mode: 'connect' (default) performs the full nostrconnect flow after login.
   * 'session' stops after password auth and calls onSession — used by the signer
   * which needs a JWT session, not a Nostr connect.
   */
  mode?: 'connect' | 'session';
  /** Called in session mode on successful password login or signup */
  onSession?: (data: SessionData) => void | Promise<void>;
  /**
   * The screen the dialog opens on. 'method' (the default) is the choice
   * between signing in and creating an account; 'signup' opens straight on
   * "Create your account", for a page such as the signer's /register.
   */
  initialScreen?: 'method' | 'signup';
}

/**
 * A nostrconnect:// link with its one-time secret masked, for display. The
 * real link (secret included) is only ever copied, never shown.
 */
export function maskConnectSecret(uri: string): string {
  return uri.replace(/([?&]secret=)[^&]*/i, '$1••••••');
}

type Screen = 'method' | 'bunker' | 'login' | 'code' | 'signup' | 'pending' | 'consent' | 'lightning' | 'lightning-confirm' | 'granted';

/**
 * Login modal with NIP-07, NIP-46, password login, Lightning login, and signup options.
 * Every sub-state (bunker, login, signup, pending, consent, lightning) has Back/Cancel
 * to return to method selection.
 *
 * "Login With Cloistr" is SSO-aware: when an active signer session cookie
 * exists, nostrconnect is auto-approved (or first-time consent is requested)
 * via POST /api/v1/nostrconnect/session. Falls back to manual URI-paste when
 * no session is present.
 *
 * IMPORTANT: every fetch to the signer uses credentials:'include' so the
 * parent-domain .cloistr.xyz session cookie is both sent and received.
 */
// ── WebAuthn base64url helpers (browser ArrayBuffer ⇄ base64url) ────────────
function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function base64UrlToArrayBuffer(base64url: string): ArrayBuffer {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(base64 + padding);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// Passkeys are available only where the WebAuthn API exists.
const isPasskeyAvailable =
  typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined';

// ── Lightning QR canvas sub-component ────────────────────────────────────────
// Renders the bech32 LNURL as a QR code into a <canvas> via qrcode.toCanvas.
// Isolated so the useEffect has a clean, minimal scope.
interface LightningQrProps {
  lnurl: string;
}

function LightningQr({ lnurl }: LightningQrProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    QRCode.toCanvas(canvasRef.current, lnurl, {
      width: 220,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {
      // Silently ignore render errors; the text link fallback is always present.
    });
  }, [lnurl]);

  return <canvas ref={canvasRef} className="cloistr-lightning-qr" />;
}

/** Nothing unless the site has switched it on (see getSignupTerms). New tabs: what was typed stays. */
function SignupTerms({ id, className }: { id?: string; className: string }) {
  const pages = getSignupTerms();
  if (!pages) return null;
  const link = (href: string, label: string) => (
    <a href={href} target="_blank" rel="noopener noreferrer">{label}</a>
  );
  return (
    <p id={id} className={className}>
      By creating an account you agree to the {link(pages.terms, 'Terms')} and the {link(pages.privacy, 'Privacy page')}.
    </p>
  );
}

type Outcome = { ok: boolean; error: string | null };

interface Credentials {
  username: string;
  password: string;
}

/** A sign-in code as the signer wants it: apps show "123 456", recovery codes are small letters. */
const cleanCode = (typed: string) => typed.replace(/[\s-]/g, '').toLowerCase();

/**
 * Whether a code can be right: 6 numbers from the app, or a recovery code of 16
 * signs. The signer counts every wrong one toward a lockout, so no other is sent.
 */
const canBeCode = (code: string, recovery: boolean) => (recovery ? /^[0-9a-f]{16}$/ : /^[0-9]{6}$/).test(code);

/**
 * What the dialog shows and what was typed exists only while it is open: the
 * next opening may be another person's, and must start on the first screen with
 * empty fields, however it was closed.
 */
export function LoginModal(props: LoginModalProps) {
  const { isOpen } = props;
  const { authState } = useNostrAuth();

  // The sign-in the person started here, until it works or is given up. Its
  // saves carry it (lib/session.ts beginSignIn).
  const signInRef = useRef<SignInAttempt | null>(null);
  // Here, not in the dialog: an app may close it in the very render that
  // connects, and the dialog never renders again to see that.
  const connectedRef = useRef(false);
  connectedRef.current = !!authState.isConnected;

  // Whether a connect that has just returned worked. The auth layer's
  // connectNip07 and connectNip46 report a failure (a refused extension prompt)
  // only through authState, and the copy a handler holds is from before the
  // call. So render again and read it then. Here, because the app may close the
  // dialog as soon as it is connected.
  const outcomeWaiters = useRef<Array<(r: Outcome) => void>>([]);
  const [outcomeAsked, askOutcome] = useState(0);
  useEffect(() => {
    const waiting = outcomeWaiters.current;
    outcomeWaiters.current = [];
    const error = authState.error ?? null;
    waiting.forEach((resolve) => resolve({ ok: !!authState.isConnected && !error, error }));
    // Only when asked: authState is read as of that render.
  }, [outcomeAsked]);
  const connectOutcome = () =>
    new Promise<Outcome>((resolve) => {
      outcomeWaiters.current.push(resolve);
      askOutcome((n) => n + 1);
    });

  // Someone else signed in, or out, in another tab while it was open: start
  // anew. Not for this page's own sign-in, nor while one is under way.
  const [round, setRound] = useState(0);
  const mine = useRef<string | null>(null);
  mine.current = authState.pubkey ?? null;
  useEffect(() => {
    if (!isOpen) return;
    let person = sharedPerson();
    return whenSessionMayHaveChanged(() => {
      const now = sharedPerson();
      if (now === person || signInRef.current) return;
      person = now;
      if (now === null || now !== mine.current) setRound((n) => n + 1);
    });
  }, [isOpen]);

  if (!isOpen) return null;
  return <LoginDialog key={round} {...props} signInRef={signInRef} connectedRef={connectedRef} connectOutcome={connectOutcome} />;
}

function sharedPerson(): string | null {
  try {
    return getSharedSession()?.pubkey ?? null;
  } catch {
    return null;
  }
}

interface LoginDialogProps extends Omit<LoginModalProps, 'isOpen'> {
  signInRef: React.MutableRefObject<SignInAttempt | null>;
  connectedRef: React.MutableRefObject<boolean>;
  connectOutcome: () => Promise<Outcome>;
}

/** One opening of the dialog. */
function LoginDialog({ onClose, signerUrl: signerUrlProp, mode = 'connect', onSession, initialScreen, signInRef, connectedRef, connectOutcome }: LoginDialogProps) {
  const signerUrl = signerUrlProp || getSignerUrl();
  const { connectNip07, connectNip46, connectViaNostrConnect, authState } = useNostrAuth();
  const { isNip07Available } = useAuthHelpers();

  // Navigation
  const [screen, setScreen] = useState<Screen>(initialScreen ?? 'method');
  // authState.error outlives the dialog: only one from this opening is shown.
  const [tried, setTried] = useState(false);

  // The app closed or removed the dialog itself: it worked if the page is
  // connected (apps close on that), otherwise it was given up.
  const settleSignIn = () => {
    if (connectedRef.current) signInRef.current?.done();
    else signInRef.current?.abandon();
    signInRef.current = null;
  };
  useEffect(
    () => () => {
      settleSignIn();
      attemptRef.current++; // what is still on its way may not close the next opening
    },
    [],
  );

  // A real modal dialog: focus moves in when it opens, Tab stays inside,
  // Escape closes it, and closing gives focus back to what had it before.
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // What Escape does: set below to `dismiss` once the dialog is open.
  const dismissRef = useRef(onClose);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissRef.current();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (before && before.isConnected) before.focus();
    };
  }, []);
  // A screen change can remove the focused control; keep focus in the dialog.
  useEffect(() => {
    const d = dialogRef.current;
    if (d && !d.contains(document.activeElement)) d.focus();
  }, [screen]);
  const trapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !dialogRef.current) return;
    const f = [...dialogRef.current.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )];
    if (f.length === 0) return;
    const first = f[0];
    const last = f[f.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };
  // Progressive disclosure: keep the method screen normie-simple (password +
  // "Login With Cloistr"); advanced methods (extension, bunker, passkey,
  // lightning) live behind an "Other login methods" toggle.
  const [showAdvanced, setShowAdvanced] = useState(false);
  // true = "Login With Cloistr" manual fallback (no session; user pastes URI)
  const [pendingIsManual, setPendingIsManual] = useState(false);

  // Shared pending state (nostrconnect URI)
  const [nostrConnectUri, setNostrConnectUri] = useState<string | null>(null);
  // Re-runs whatever started the connecting step, for its Try again.
  const retryRef = useRef<(() => Promise<void>) | null>(null);
  // Every connect attempt takes a number. A result that arrives after a newer
  // attempt started, or after Cancel, belongs to an attempt nobody is waiting
  // for: it must not close the dialog, show an error, or clear a new sign-in.
  const attemptRef = useRef(0);
  const live = (attempt: number) => attempt === attemptRef.current;
  // One Try again at a time: a second click while one runs does nothing.
  const retryingRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  // Copying the link can fail (clipboard refused). Then say so, open Advanced
  // and offer to show the full link so it can be copied by hand.
  const [copyFailed, setCopyFailed] = useState(false);
  const [showFullLink, setShowFullLink] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  // Bunker form
  const [bunkerUrl, setBunkerUrl] = useState('');

  // Password login form (existing accounts)
  const [lf, setLf] = useState({ username: '', password: '' });
  const [lfBusy, setLfBusy] = useState(false);

  // Second step for an account with two-factor sign-in: the signer accepted
  // the password and asks for a code. It is sent with the password once more.
  const [code, setCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState(false);
  const codeForRef = useRef<Credentials | null>(null);
  const codeFieldRef = useRef<HTMLInputElement>(null);
  // The code is the only thing to do on its screen, so the field has the focus,
  // also after a wrong code.
  useEffect(() => {
    if (screen === 'code' && !lfBusy) codeFieldRef.current?.focus();
  }, [screen, recoveryCode, lfBusy]);

  // "Stay signed in" (lib/staySignedIn.ts). Null options = a signer without
  // the feature: the form renders exactly as before and sends no new fields.
  // Defaults to "this session only": staying signed in is opt-in.
  const [stayOptions, setStayOptions] = useState<StaySignedInOptions | null>(null);
  const [stayChoice, setStayChoice] = useState<StayChoice>('session');
  const [staySplit, setStaySplit] = useState(false);
  const [grantNote, setGrantNote] = useState<{ text: string; reduced: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    void fetchStaySignedInOptions(signerUrl).then((o) => {
      if (live) setStayOptions(o);
    });
    return () => {
      live = false;
    };
  }, [signerUrl]);

  // Signup form
  const [su, setSu] = useState({
    username: '', password: '', passwordConfirm: '', importNsec: '', showImportKey: false, inviteCode: '',
  });
  const [suBusy, setSuBusy] = useState(false);
  const [suStatus, setSuStatus] = useState<string | null>(null);

  // Consent screen (first-time SSO per-app consent)
  const [consentAppName, setConsentAppName] = useState<string | null>(null);
  const [consentAppId, setConsentAppId] = useState<string | null>(null);
  const [consentUri, setConsentUri] = useState<string | null>(null);
  const [consentKeyId, setConsentKeyId] = useState<string | null>(null);
  const [consentBusy, setConsentBusy] = useState(false);

  // Lightning login state
  const [lightningLnurl, setLightningLnurl] = useState<string | null>(null);
  const [lightningCopied, setLightningCopied] = useState(false);
  const lightningPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [lightningSessionId, setLightningSessionId] = useState<string | null>(null);
  const [lightningConfirmUsername, setLightningConfirmUsername] = useState<string | null>(null);
  const [lightningConfirmBusy, setLightningConfirmBusy] = useState(false);

  // Local error (form-level; distinct from authState.error which is auth-layer)
  const [localError, setLocalError] = useState<string | null>(null);
  // Ref to the active nostrconnect session so goBack() can abort it.
  const nostrConnectSessionRef = useRef<{ cancel(): void } | null>(null);

  // ── Lightning poll cleanup on unmount ─────────────────────────────────────
  useEffect(() => {
    return () => {
      if (lightningPollRef.current !== null) {
        clearInterval(lightningPollRef.current);
        lightningPollRef.current = null;
      }
    };
  }, []);

  // ── Navigation ────────────────────────────────────────────────────────────

  const stopLightningPoll = () => {
    if (lightningPollRef.current !== null) {
      clearInterval(lightningPollRef.current);
      lightningPollRef.current = null;
    }
  };

  const abandonSignIn = () => {
    signInRef.current?.abandon();
    signInRef.current = null;
  };

  /** End the sign-in under way: its session is cancelled and its late results ignored. */
  const endAttempt = () => {
    abandonSignIn();
    nostrConnectSessionRef.current?.cancel();
    nostrConnectSessionRef.current = null;
    attemptRef.current++;
    retryRef.current = null;
  };

  /**
   * The person starts a sign-in: a button, a form, Try again. Replaces any
   * earlier one. Its later steps (the connect after a passkey or Lightning,
   * Approve on the consent screen) continue it and must NOT call this: it
   * cancels the open connect link, which may be the one being approved.
   */
  const startSignIn = (): SignInAttempt => {
    endAttempt();
    setTried(true);
    return (signInRef.current = beginSignIn());
  };
  /** False once this sign-in was cancelled or replaced: its late answers count for nothing. */
  const current = (signIn: SignInAttempt | null) => signIn !== null && signInRef.current === signIn;

  // The person signed out a moment ago and the signer has not finished. Its answer
  // would take the new session away too, so nothing is sent before it.
  const [finishingSignOut, setFinishingSignOut] = useState(false);
  /** False if the sign-in was given up meanwhile. */
  const afterSignOut = async (signIn: SignInAttempt | null): Promise<boolean> => {
    if (signOutUnderWay()) {
      setFinishingSignOut(true);
      await signOutsEnded();
      setFinishingSignOut(false);
    }
    return current(signIn);
  };

  /** It worked. A connection still on its way may land and save after this. */
  const signInDone = () => {
    signInRef.current?.done();
    signInRef.current = null;
  };
  const finish = () => {
    signInDone();
    onClose();
  };

  const goBack = () => {
    endAttempt();
    setCopyFailed(false);
    setShowFullLink(false);
    setAdvancedOpen(false);
    stopLightningPoll();
    setScreen('method');
    setBunkerUrl('');
    setLf({ username: '', password: '' });
    setLfBusy(false);
    setCode('');
    setRecoveryCode(false);
    codeForRef.current = null;
    setStayChoice('session');
    setStaySplit(false);
    setGrantNote(null);
    setSu({ username: '', password: '', passwordConfirm: '', importNsec: '', showImportKey: false, inviteCode: '' });
    setSuBusy(false);
    setSuStatus(null);
    setNostrConnectUri(null);
    setCopied(false);
    setLocalError(null);
    setShowAdvanced(false);
    setPendingIsManual(false);
    setConsentAppName(null);
    setConsentAppId(null);
    setConsentUri(null);
    setConsentKeyId(null);
    setConsentBusy(false);
    setLightningLnurl(null);
    setLightningCopied(false);
    setLightningSessionId(null);
    setLightningConfirmUsername(null);
  };

  // Closing (X, Escape, a click outside) ends a sign-in under way exactly as
  // Cancel does.
  const dismiss = () => {
    goBack();
    onClose();
  };
  dismissRef.current = dismiss;

  // ── Auth handlers ─────────────────────────────────────────────────────────

  /**
   * connectViaNostrConnect, answering whether this attempt's own session was
   * approved. The hook reports failure only through authState, and the copy of
   * authState this render holds is from before the attempt, so it cannot tell.
   */
  const connectConfirmed = async (
    onUri: (uri: string, session: NostrConnectSession) => void | Promise<void>,
  ): Promise<boolean> => {
    let approved: Promise<unknown> | null = null;
    // The connection this makes belongs to the sign-in under way, whatever
    // else finishes meanwhile, and even if that sign-in is given up first.
    const claim =
      signInRef.current && claimConnection(signInRef.current, { method: 'nip46', untilApproved: true });
    await connectViaNostrConnect(ownApp(), (uri, session) => {
      approved = session.approved;
      session.approved.then(
        (signer) => claim?.approved(signer),
        () => claim?.release(),
      );
      void onUri(uri, session);
    });
    if (!approved) return false;
    return (approved as Promise<unknown>).then(() => true, () => false);
  };

  /**
   * Take a connect's session for this attempt and show the connecting step. A
   * connect that starts after Cancel or after a newer attempt belongs to nobody:
   * its session is cancelled and the screen is left alone. False means stop.
   */
  const adoptSession = (attempt: number, uri: string, session: NostrConnectSession): boolean => {
    if (!live(attempt)) {
      session.cancel();
      return false;
    }
    nostrConnectSessionRef.current = session;
    setNostrConnectUri(uri);
    setScreen('pending');
    return true;
  };

  /** An extension or bunker connect, which reports a failure only through authState. */
  const connectDirectly = async (
    kind: { method: 'nip07' | 'nip46'; bunkerUrl?: string },
    connect: () => Promise<unknown>,
  ) => {
    const signIn = startSignIn();
    const claim = claimConnection(signIn, kind);
    await connect();
    const { ok, error } = await connectOutcome();
    if (!ok) {
      claim.release();
      if (!current(signIn)) return;
      abandonSignIn(); // refused or failed: the dialog stays, with the reason
      if (kind.method === 'nip46' && signerRefused(error)) setLocalError(LINK_REFUSED);
      return;
    }
    if (!current(signIn)) return; // accepted after Cancel: the provider lets go of it
    signedInWithoutSignerSession(signerUrl);
    finish();
  };

  const handleNip07 = async () => {
    setLocalError(null);
    await connectDirectly({ method: 'nip07' }, () => connectNip07());
  };

  const handleBunkerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!isValidBunkerUrl(bunkerUrl)) return;
    await connectDirectly({ method: 'nip46', bunkerUrl }, () => connectNip46({ bunkerUrl }));
  };


  // "Login With Cloistr": SSO-aware nostrconnect flow.
  //
  // 1. Probe for an active session via GET /api/v1/session (always 200, never 401).
  //    - {authenticated:true} → session exists → fetch keys for keyId.
  //    - {authenticated:false} or error → no session → fall back to manual URI-paste.
  // 2. Auto-approval: generate nostrconnect URI, POST /api/v1/nostrconnect/session.
  //    - {success:true}          → silently signed in, onClose().
  //    - {consent_required:true} → show consent screen for first-time app approval.
  //    - 401                     → session expired mid-flight → show manual paste.
  //    - error                   → surface error message.
  const handleLoginWithCloistr = async () => {
    startSignIn();
    await continueWithCloistr();
  };

  /** The same for a sign-in already under way (after a passkey or Lightning). */
  const continueWithCloistr = async () => {
    const attempt = ++attemptRef.current;
    retryRef.current = () => handleLoginWithCloistr();
    await loginWithCloistrAttempt(attempt);
  };

  const loginWithCloistrAttempt = async (attempt: number) => {
    if (live(attempt)) setLocalError(null);
    setNostrConnectUri(null);
    setCopied(false);

    // Session mode (the signer's own console): this helper is only reached as
    // the post-cookie tail of passkey/lightning here. The credential already
    // set the signer's .cloistr.xyz session, so just close — the signer's own
    // auth resolves from the session. (Never fall back to a browser extension.)
    if (mode === 'session') {
      finish();
      return;
    }

    // 1. Side-effect-free session probe (always 200, never logs a 401).
    let sessionKeyId: string | null = null;
    try {
      const probeRes = await fetch(`${signerUrl}/api/v1/session`, {
        credentials: 'include',
      });
      if (probeRes.ok) {
        const probe = (await probeRes.json()) as { authenticated?: boolean };
        if (probe.authenticated) {
          // Session confirmed — fetch keys only when authenticated so a
          // signed-out page never triggers a console 401.
          const keysRes = await fetch(`${signerUrl}/api/v1/keys`, {
            credentials: 'include',
          });
          if (keysRes.ok) {
            const keysBody = (await keysRes.json()) as unknown;
            const keys = Array.isArray(keysBody)
              ? keysBody
              : ((keysBody as { keys?: Array<{ id: string }> }).keys ?? []);
            if (keys.length) {
              const pk = (keys as Array<{ id: string; is_primary?: boolean }>).find(k => k.is_primary) ?? keys[0];
              sessionKeyId = (pk as { id: string }).id;
            }
          }
        }
      }
    } catch {
      // Network error → fall back to manual
    }

    if (!sessionKeyId) {
      // No active session — show the existing manual URI-paste flow unchanged
      setPendingIsManual(true);
      const ok = await connectConfirmed((uri, session) => {
        adoptSession(attempt, uri, session);
      });
      if (ok && live(attempt)) finish();
      return;
    }

    // 2. Active session found — generate URI and attempt session connect
    setPendingIsManual(false);
    const capturedKeyId = sessionKeyId;
    const ok = await connectConfirmed(async (uri, session) => {
      if (!adoptSession(attempt, uri, session)) return;
      try {
        const sessionRes = await approveAfterListening(session, () => fetch(`${signerUrl}/api/v1/nostrconnect/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ uri, key_id: capturedKeyId }),
        }));
        if (sessionRes.status === 401) {
          // Session expired between the probe and now — show manual paste
          if (live(attempt)) setPendingIsManual(true);
          return;
        }
        if (!sessionRes.ok) {
          const b = await sessionRes.json().catch(() => ({}));
          if (live(attempt)) setLocalError((b as { error?: string }).error ?? 'Session connect failed');
          return;
        }
        const body = (await sessionRes.json()) as {
          success?: boolean;
          consent_required?: boolean;
          app_id?: string;
          app_name?: string;
        };
        if (!live(attempt)) return;
        if (body.consent_required) {
          setConsentAppName(body.app_name ?? 'this app');
          setConsentAppId(body.app_id ?? null);
          setConsentUri(uri);
          setConsentKeyId(capturedKeyId);
          setScreen('consent');
        } else if (body.success) {
          // SSO win — signed in silently
          if (live(attempt)) finish();
        }
      } catch {
        if (live(attempt)) setLocalError('Network error during session connect');
      }
    });
    if (ok && live(attempt)) finish();
  };

  // Passkey (WebAuthn) discoverable login. Authenticates the account, which
  // sets the shared .cloistr.xyz cookie; the SSO tail (handleLoginWithCloistr)
  // then resolves the signing key + auto-approves nostrconnect — identical to
  // the password path, no key material handled client-side.
  const handlePasskeyLogin = async () => {
    setLocalError(null);
    if (!isPasskeyAvailable) {
      setLocalError('Passkeys are not supported in this browser');
      return;
    }
    const signIn = startSignIn();
    if (!(await afterSignOut(signIn))) return;
    try {
      const api = `${signerUrl}/api/v1`;
      const beginRes = await fetch(`${api}/users/passkey/login/begin`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!beginRes.ok) throw new Error('Could not start passkey login');
      const { publicKey, session_id: sessionId } = (await beginRes.json()) as {
        publicKey: PublicKeyCredentialRequestOptions & { challenge: string; allowCredentials?: Array<{ id: string }> };
        session_id: string;
      };

      // Decode base64url fields the browser needs as ArrayBuffers.
      const requestOptions: PublicKeyCredentialRequestOptions = {
        ...publicKey,
        challenge: base64UrlToArrayBuffer(publicKey.challenge as unknown as string),
        allowCredentials: publicKey.allowCredentials?.map((c) => ({
          ...(c as PublicKeyCredentialDescriptor),
          id: base64UrlToArrayBuffer((c as unknown as { id: string }).id),
        })),
      };

      const credential = (await navigator.credentials.get({
        publicKey: requestOptions,
        mediation: 'optional',
      })) as PublicKeyCredential | null;
      if (!current(signIn)) return;
      if (!credential) throw new Error('No passkey selected');

      const resp = credential.response as AuthenticatorAssertionResponse;
      const finishRes = await fetch(`${api}/users/passkey/login/finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          session_id: sessionId,
          id: credential.id,
          rawId: arrayBufferToBase64Url(credential.rawId),
          type: credential.type,
          response: {
            authenticatorData: arrayBufferToBase64Url(resp.authenticatorData),
            clientDataJSON: arrayBufferToBase64Url(resp.clientDataJSON),
            signature: arrayBufferToBase64Url(resp.signature),
            userHandle: resp.userHandle ? arrayBufferToBase64Url(resp.userHandle) : null,
          },
        }),
      });
      if (!finishRes.ok) {
        const b = await finishRes.json().catch(() => ({}));
        throw new Error((b as { error?: string }).error ?? 'Passkey login failed');
      }

      signerSessionReplaced();
      if (!current(signIn)) return;
      // Cookie is set. In session mode the caller resolves auth itself; in
      // connect mode reuse the SSO path to finish the nostrconnect handshake.
      if (mode === 'session') {
        finish();
        return;
      }
      await continueWithCloistr();
    } catch (err) {
      if (!current(signIn)) return;
      abandonSignIn();
      // User cancelling the passkey prompt throws NotAllowedError — treat as a
      // quiet no-op rather than a scary error.
      if ((err as Error).name === 'NotAllowedError') return;
      setLocalError((err as Error).message);
    }
  };

  const startLightningStatusPoll = (capturedSessionId: string) => {
    stopLightningPoll();
    const signIn = signInRef.current;
    const api = `${signerUrl}/api/v1`;
    const interval = setInterval(() => {
      void (async () => {
        try {
          const statusRes = await fetch(
            `${api}/users/lightning/status?session_id=${encodeURIComponent(capturedSessionId)}`,
            { credentials: 'include' },
          );
          if (!current(signIn)) return; // cancelled while this poll was out
          if (!statusRes.ok) {
            const b = await statusRes.json().catch(() => ({}));
            const status = (b as { status?: string }).status;
            stopLightningPoll();
            setLocalError(
              status === 'expired'
                ? 'QR code expired — try again'
                : statusRes.status === 400 && status === 'unlinked'
                  ? 'Sign-in stopped. That wallet key is no longer linked to the account it was signing in to.'
                  : 'Lightning login failed',
            );
            return;
          }
          const body = (await statusRes.json()) as { success: boolean; status?: string; username?: string };
          if (!body.success) {
            if (body.status === 'confirm_account' && body.username) {
              stopLightningPoll();
              setLightningConfirmUsername(body.username);
              setScreen('lightning-confirm');
            }
            return;
          }
          stopLightningPoll();
          signerSessionReplaced();
          if (mode === 'session') {
            finish();
            return;
          }
          await continueWithCloistr();
        } catch {
          // transient network error — keep polling
        }
      })();
    }, 2000);
    lightningPollRef.current = interval;
  };

  // Lightning (LNURL-auth) login.
  // 1. POST /users/lightning/challenge → get lnurl + session_id
  // 2. Show QR + link for wallet to scan/open
  // 3. Poll GET /users/lightning/status?session_id=<id> every 2s
  //    - pending  → keep polling
  //    - success  → cookie is set; run SSO tail (or onClose in session mode)
  //    - expired  → stop, show inline error
  const handleLightningStart = async () => {
    const signIn = startSignIn();
    stopLightningPoll();
    setLocalError(null);
    if (!(await afterSignOut(signIn))) return;
    try {
      const api = `${signerUrl}/api/v1`;
      const challengeRes = await fetch(`${api}/users/lightning/challenge`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!challengeRes.ok) {
        const b = await challengeRes.json().catch(() => ({}));
        throw new Error((b as { error?: string }).error ?? 'Could not start Lightning login');
      }
      const { lnurl, session_id: sessionId } = (await challengeRes.json()) as {
        lnurl: string;
        k1: string;
        session_id: string;
      };

      if (!current(signIn)) return;
      setLightningLnurl(lnurl);
      setLightningCopied(false);
      setLightningSessionId(sessionId);
      setScreen('lightning');

      startLightningStatusPoll(sessionId);
    } catch (err) {
      if (current(signIn)) setLocalError((err as Error).message);
    }
  };

  // Lightning link-CSRF defence: the signer flags an unconfirmed wallet key
  // so the victim can reject a bind to the attacker's account.
  const handleLightningConfirm = async (confirm: boolean) => {
    if (!lightningSessionId || lightningConfirmBusy) return;
    const signIn = signInRef.current; // a later step of the same sign-in
    setLocalError(null);
    setLightningConfirmBusy(true);
    try {
      const api = `${signerUrl}/api/v1`;
      const res = await fetch(`${api}/users/lightning/confirm`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: lightningSessionId, confirm }),
      });
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as { status?: string; error?: string };
        // A failed confirm ends the flow; it never resumes the status poll.
        // If the key was moved between the prompt and a No, the signer
        // answered 409 not_required, and resuming the poll signed the user
        // into that account (cloistr-audit on !75, note 20287).
        if (res.status === 409) {
          setLocalError(
            confirm
              ? 'Sign-in could not be confirmed. Please try again.'
              : 'That wallet key was removed from that account.',
          );
          setScreen('method');
          return;
        }
        // The signer refuses when the key is gone or now belongs to another
        // account. "No longer linked" is true of both.
        if (res.status === 400 && b.status === 'unlinked') {
          setLocalError(
            confirm
              ? 'Sign-in stopped. That wallet key is no longer linked to that account.'
              : 'Sign-in cancelled. That wallet key is no longer linked to that account.',
          );
          setScreen('method');
          return;
        }
        if (!confirm) {
          setLocalError('Sign-in cancelled. The wallet could not be unlinked from that account; please try again later.');
          setScreen('method');
          return;
        }
        if (res.status === 400 && b.status === 'expired') {
          setLocalError('Session expired — try again');
          setScreen('method');
          return;
        }
        throw new Error(b.error ?? 'Confirmation failed');
      }
      if (confirm) {
        signerSessionReplaced();
        if (!current(signIn)) return;
        if (mode === 'session') {
          finish();
          return;
        }
        await continueWithCloistr();
      } else {
        setLocalError('That wallet key was removed from that account.');
        setScreen('method');
      }
    } catch (err) {
      setLocalError((err as Error).message);
      setScreen('method');
    } finally {
      setLightningConfirmBusy(false);
    }
  };

  const copyLightningUri = () => {
    if (lightningLnurl && typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(`lightning:${lightningLnurl}`).catch(() => {
        // clipboard write rejected (non-secure context, permissions) — ignore
      });
      setLightningCopied(true);
    }
  };

  // Consent approval: re-POST to /nostrconnect/session with consent:true.
  // Continues the sign-in under way: no startSignIn, which must not touch the
  // connect session this approves.
  const handleConsentApprove = async () => {
    if (!consentUri || !consentKeyId) return;
    const signIn = signInRef.current;
    setConsentBusy(true);
    setLocalError(null);
    try {
      const sessionRes = await fetch(`${signerUrl}/api/v1/nostrconnect/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ uri: consentUri, key_id: consentKeyId, consent: true }),
      });
      if (!current(signIn)) return; // cancelled meanwhile
      if (!sessionRes.ok) {
        const b = await sessionRes.json().catch(() => ({}));
        setLocalError((b as { error?: string }).error ?? 'Approval failed');
        return;
      }
      const body = (await sessionRes.json()) as { success?: boolean };
      if (body.success) {
        finish();
      } else {
        setLocalError('Approval did not succeed');
      }
    } catch {
      if (current(signIn)) setLocalError('Network error during consent approval');
    } finally {
      setConsentBusy(false);
    }
  };

  // Password login for existing Cloistr accounts.
  // In 'session' mode: returns the JWT to the caller via onSession().
  // In 'connect' mode: POST /users/login → GET /keys → connectViaNostrConnect auto-approved.
  // An account with two-factor sign-in gets no token for the password alone:
  // the 'code' screen then calls this again with mfaCode.
  const handleLogin = async (e?: React.FormEvent, creds?: Credentials, mfaCode?: string) => {
    e?.preventDefault();
    const signIn = startSignIn();
    const c = creds ?? { username: lf.username, password: lf.password };
    const attempt = ++attemptRef.current;
    // Without the code: it may have expired by then, and a recovery code is used
    // up. The signer asks for a new one.
    retryRef.current = () => handleLogin(undefined, c);
    setLocalError(null);
    setLfBusy(true);
    try {
      const api = `${signerUrl}/api/v1`;

      if (!(await afterSignOut(signIn))) return;
      const loginRes = await fetch(`${api}/users/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          username: c.username,
          password: c.password,
          ...(mfaCode ? { mfa_code: mfaCode } : {}),
          ...stayFieldsForLogin(stayOptions, stayChoice, staySplit),
        }),
      });
      if (!loginRes.ok) {
        const b = (await loginRes.json().catch(() => ({}))) as { error?: string; code?: string };
        // Right, but each code signs in once. The signer's own words say what to do.
        if (mfaCode && b.code === 'mfa_code_used' && live(attempt)) setCode('');
        if (mfaCode && loginRes.status === 401 && b.error === 'invalid MFA code') {
          if (live(attempt)) setCode('');
          throw new Error(
            recoveryCode
              ? "That recovery code didn't work. Each one works only once."
              : "That code didn't work. Enter the one your authenticator app shows now.",
          );
        }
        throw new Error(b.error || `Login failed (${loginRes.status})`);
      }
      const loginBody = (await loginRes.json()) as {
        token?: string;
        expires_at?: string;
        user?: unknown;
        mfa_required?: boolean;
        stay_signed_in?: StayGrant;
      };
      const token = loginBody.token;
      if (!token && loginBody.mfa_required) {
        if (!live(attempt)) return;
        codeForRef.current = c;
        setCode('');
        setRecoveryCode(false);
        setScreen('code');
        return;
      }
      if (!token) throw new Error('Login response missing token');
      signerSessionReplaced();
      if (!live(attempt)) return; // cancelled while the signer was checking
      // Only worth a screen when the user asked for more than this session:
      // tell them what they actually got (the signer may grant less).
      const grant =
        stayOptions && stayChoice !== 'session' ? describeGrant(loginBody.stay_signed_in, stayChoice) : null;

      if (mode === 'session') {
        await onSession?.({
          token,
          expiresAt: loginBody.expires_at ?? '',
          user: loginBody.user ?? null,
          password: c.password,
          username: c.username,
        });
        finish();
        return;
      }

      // 'connect' mode: continue with keys + nostrconnect
      const keysRes = await fetch(`${api}/keys`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
      });
      if (!keysRes.ok) throw new Error('Failed to fetch signing keys');
      const keysBody = (await keysRes.json()) as unknown;
      const keys = Array.isArray(keysBody)
        ? keysBody
        : ((keysBody as { keys?: Array<{ id: string }> }).keys ?? []);
      if (!keys.length) throw new Error('No signing key found for this account');
      // Prefer the key marked as primary; fall back to keys[0] only for
      // legacy accounts that pre-date the is_primary field on the API.
      const primaryKey = (keys as Array<{ id: string; is_primary?: boolean }>).find(k => k.is_primary) ?? keys[0];
      const keyId = (primaryKey as { id: string }).id;

      setPendingIsManual(false);
      const ok = await connectConfirmed(async (uri, session) => {
        if (!adoptSession(attempt, uri, session)) return;
        try {
          const approveRes = await approveAfterListening(session, () => fetch(`${api}/nostrconnect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            credentials: 'include',
            body: JSON.stringify({ uri, key_id: keyId }),
          }));
          if (!approveRes.ok) {
            const b = await approveRes.json().catch(() => ({}));
            if (live(attempt)) setLocalError((b as { error?: string }).error ?? 'Approval failed');
          }
        } catch {
          if (live(attempt)) setLocalError('Network error during approval');
        }
      });

      if (!live(attempt)) return;
      if (ok) {
        if (grant) {
          signInDone();
          setGrantNote(grant);
          setScreen('granted');
        } else {
          finish();
        }
      }
    } catch (err) {
      if (live(attempt)) setLocalError((err as Error).message);
    } finally {
      setLfBusy(false);
    }
  };

  const handleCode = (e: React.FormEvent) => {
    e.preventDefault();
    const sent = cleanCode(code);
    if (!codeForRef.current || !canBeCode(sent, recoveryCode)) return;
    void handleLogin(undefined, codeForRef.current, sent);
  };

  // Signup: register → login (credentials:'include' → session cookie).
  // In 'session' mode: returns the JWT to the caller via onSession().
  // In 'connect' mode: → GET /keys → connectViaNostrConnect auto-approved.
  // Supports optional import_nsec for users who already have a Nostr key.
  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (su.password !== su.passwordConfirm) {
      setLocalError('Passwords do not match');
      return;
    }
    const signIn = startSignIn();
    setSuBusy(true);
    try {
      const api = `${signerUrl}/api/v1`;

      setSuStatus('Creating your account…');
      const regBody: Record<string, string> = { username: su.username, password: su.password };
      if (su.showImportKey && su.importNsec) regBody.import_nsec = su.importNsec;
      if (mode === 'session' && su.inviteCode.trim()) regBody.invite_code = su.inviteCode.trim();
      const reg = await fetch(`${api}/users/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(regBody),
      });
      if (!reg.ok) {
        const b = await reg.json().catch(() => ({}));
        throw new Error((b as { error?: string }).error || `Registration failed (${reg.status})`);
      }

      setSuStatus('Signing you in…');
      if (!(await afterSignOut(signIn))) return;
      const login = await fetch(`${api}/users/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ username: su.username, password: su.password }),
      });
      if (!login.ok) throw new Error('Account created, but auto sign-in failed — try signing in.');
      signerSessionReplaced();
      const loginBody = (await login.json()) as { token?: string; expires_at?: string; user?: unknown };
      const token = loginBody.token;
      if (!token) throw new Error('Login response missing token');
      if (!current(signIn)) return;

      if (mode === 'session') {
        await onSession?.({
          token,
          expiresAt: loginBody.expires_at ?? '',
          user: loginBody.user ?? null,
          password: su.password,
          username: su.username,
        });
        finish();
        return;
      }

      // 'connect' mode: continue with keys + nostrconnect
      const keysRes = await fetch(`${api}/keys`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
      });
      const keysBody = (await keysRes.json()) as unknown;
      const keys = Array.isArray(keysBody)
        ? keysBody
        : ((keysBody as { keys?: Array<{ id: string }> }).keys ?? []);
      if (!keys.length) throw new Error('No signing key was created for the account');
      // New registrations always have exactly one key and it is primary, but
      // use the same primary-key selection so the logic is consistent and
      // handles any future edge cases (e.g. import_nsec on a pre-existing account).
      const signupPrimaryKey = (keys as Array<{ id: string; is_primary?: boolean }>).find(k => k.is_primary) ?? keys[0];
      const keyId = (signupPrimaryKey as { id: string }).id;

      setSuStatus('Connecting your new identity…');
      // The account exists now: trying again means signing in with it.
      const created = { username: su.username, password: su.password };
      retryRef.current = () => handleLogin(undefined, created);
      const attempt = ++attemptRef.current;
      setPendingIsManual(false);
      const ok = await connectConfirmed(async (uri, session) => {
        if (!adoptSession(attempt, uri, session)) return;
        try {
          const approveRes = await approveAfterListening(session, () => fetch(`${api}/nostrconnect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            credentials: 'include',
            body: JSON.stringify({ uri, key_id: keyId }),
          }));
          if (!approveRes.ok) {
            const b = await approveRes.json().catch(() => ({}));
            if (live(attempt)) setLocalError((b as { error?: string }).error ?? 'Approval failed');
          }
        } catch {
          if (live(attempt)) setLocalError('Network error during approval');
        }
      });

      if (ok && live(attempt)) finish();
    } catch (err) {
      if (current(signIn)) setLocalError((err as Error).message);
    } finally {
      setSuBusy(false);
      setSuStatus(null);
    }
  };

  const copyUri = async () => {
    if (!nostrConnectUri) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(nostrConnectUri);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
      setAdvancedOpen(true);
    }
  };

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) dismiss();
  };

  // The code step comes before any connect: an error there is an earlier attempt's.
  const displayError = localError ?? (tried && screen !== 'code' ? authState.error : null);

  const titleMap: Record<Screen, string> = {
    method: 'Sign in or create an account',
    bunker: 'Remote signer',
    login: 'Sign in with Cloistr',
    code: 'Enter your sign-in code',
    signup: 'Create your account',
    pending: 'Connecting…',
    consent: 'Confirm Access',
    lightning: 'Sign in with Lightning',
    'lightning-confirm': 'Confirm Account',
    granted: 'Signed in',
  };

  return (
    <div className="cloistr-modal-backdrop" onClick={handleBackdropClick}>
      <div
        className="cloistr-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <div className="cloistr-modal-header">
          <h2 id={titleId}>{titleMap[screen]}</h2>
          <button className="cloistr-modal-close" onClick={dismiss} aria-label="Close">
            ×
          </button>
        </div>

        <div className="cloistr-modal-content">
          {displayError && (
            <div className="cloistr-error" role={screen === 'code' ? 'alert' : undefined}>{displayError}</div>
          )}
          {finishingSignOut && <p className="cloistr-login-finishing" role="status">Finishing your sign-out…</p>}

          {/* ── Method selection ───────────────────────────────────────────── */}
          {screen === 'method' && (
            <>
              {/* Primary method: "Sign in" IS username/password —
                  the same Cloistr account everywhere. Extension / bunker /
                  passkey / lightning are separate options under "Other login
                  methods". (Same in session mode: the signer's own login is
                  also un/pw via this button.) */}
              <div className="cloistr-login-options">
                <button
                  className="cloistr-btn cloistr-btn-primary"
                  onClick={() => { setLocalError(null); setScreen('login'); }}
                  disabled={authState.isConnecting}
                >
                  Sign in
                </button>
                <p className="cloistr-login-option-note">With your Cloistr username and password.</p>
                <button
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={() => { setLocalError(null); setScreen('signup'); }}
                  disabled={authState.isConnecting}
                >
                  Create an account
                </button>
                <p className="cloistr-login-option-note">
                  Pick a username and password. We make your Nostr key and keep it in
                  Cloistr&apos;s signer, so it works in every Cloistr app.
                </p>
                <SignupTerms className="cloistr-login-option-note" />
              </div>

              {/* Advanced methods — progressive disclosure so the default view
                  stays uncluttered for non-technical users. */}
              <button
                type="button"
                className="cloistr-login-more-toggle"
                aria-expanded={showAdvanced}
                onClick={() => { setLocalError(null); setShowAdvanced((v) => !v); }}
                disabled={authState.isConnecting}
              >
                {showAdvanced ? 'Fewer ways to sign in' : 'Other ways to sign in'}
              </button>
              {showAdvanced && (
                <div className="cloistr-login-options cloistr-login-options-advanced">
                  {isPasskeyAvailable && (
                    <button
                      className="cloistr-btn cloistr-btn-secondary"
                      onClick={handlePasskeyLogin}
                      disabled={authState.isConnecting}
                    >
                      Passkey
                    </button>
                  )}
                  {isPasskeyAvailable && (
                    <p className="cloistr-login-option-note">
                      The fingerprint, face or PIN you set up for Cloistr on this device.
                    </p>
                  )}
                  {isNip07Available && (
                    <button
                      className="cloistr-btn cloistr-btn-secondary"
                      onClick={handleNip07}
                      disabled={authState.isConnecting}
                    >
                      {authState.isConnecting ? 'Connecting...' : 'Browser extension'}
                    </button>
                  )}
                  {isNip07Available && (
                    <p className="cloistr-login-option-note">
                      A Nostr extension such as Alby or nos2x signs for you.
                    </p>
                  )}
                  <button
                    className="cloistr-btn cloistr-btn-secondary"
                    onClick={() => { setLocalError(null); setScreen('bunker'); }}
                    disabled={authState.isConnecting}
                  >
                    Remote signer
                  </button>
                  <p className="cloistr-login-option-note">
                    Paste a bunker:// link from a signer app such as Amber or nsec.app.
                  </p>
                  <button
                    className="cloistr-btn cloistr-btn-secondary"
                    onClick={handleLightningStart}
                    disabled={authState.isConnecting}
                  >
                    Lightning wallet
                  </button>
                  <p className="cloistr-login-option-note">
                    Scan a code with a wallet that supports LNURL-auth.
                  </p>
                </div>
              )}

              {/* No "Get started at <signer>" link: it led to the same form as
                  "New here? Create an account" on another site (and, on the
                  signer itself, to the page you were on). That button is the
                  one sign-up path. */}
            </>
          )}

          {/* ── Bunker form ────────────────────────────────────────────────── */}
          {screen === 'bunker' && (
            <form onSubmit={handleBunkerSubmit} className="cloistr-bunker-form">
              <label htmlFor="bunker-url">Bunker URL</label>
              <input
                id="bunker-url"
                // A bunker:// link carries its secret: keep it off the screen.
                type="password"
                value={bunkerUrl}
                onChange={(e) => setBunkerUrl(e.target.value)}
                placeholder="bunker://..."
                className="cloistr-input"
              />
              <div className="cloistr-form-actions">
                <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={goBack}>
                  Back
                </button>
                <button
                  type="submit"
                  className="cloistr-btn cloistr-btn-primary"
                  disabled={!isValidBunkerUrl(bunkerUrl) || authState.isConnecting}
                >
                  {authState.isConnecting ? 'Connecting...' : 'Connect'}
                </button>
              </div>
            </form>
          )}

          {/* ── Password login (existing accounts) ────────────────────────── */}
          {screen === 'login' && (
            <form onSubmit={handleLogin} className="cloistr-login-form">
              <label htmlFor="lf-username">Username</label>
              <input
                id="lf-username"
                type="text"
                value={lf.username}
                onChange={(e) => setLf(f => ({ ...f, username: e.target.value }))}
                autoComplete="username"
                className="cloistr-input"
              />
              <label htmlFor="lf-password">Password</label>
              <input
                id="lf-password"
                type="password"
                value={lf.password}
                onChange={(e) => setLf(f => ({ ...f, password: e.target.value }))}
                autoComplete="current-password"
                className="cloistr-input"
              />
              {stayOptions && (
                <>
                  <label htmlFor="lf-stay">Stay signed in</label>
                  <select
                    id="lf-stay"
                    className="cloistr-input"
                    value={stayChoice}
                    onChange={(e) => setStayChoice(e.target.value as StayChoice)}
                  >
                    {stayOptions.choices.map((c) => (
                      <option key={c} value={c}>
                        {STAY_LABELS[c]}
                      </option>
                    ))}
                  </select>
                  {stayOptions.split && stayChoice !== 'session' && stayOptions.split_choices.includes(stayChoice) && (
                    <label className="cloistr-login-help" htmlFor="lf-stay-split">
                      <input
                        id="lf-stay-split"
                        type="checkbox"
                        checked={staySplit}
                        onChange={(e) => setStaySplit(e.target.checked)}
                      />{' '}
                      Only this browser can keep me signed in. Safer if Cloistr's servers are ever
                      compromised, but clearing this browser's data means signing in again.
                    </label>
                  )}
                </>
              )}
              <div className="cloistr-form-actions">
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={goBack}
                  disabled={lfBusy}
                >
                  Back
                </button>
                <button
                  type="submit"
                  className="cloistr-btn cloistr-btn-primary"
                  disabled={!lf.username || !lf.password || lfBusy || authState.isConnecting}
                >
                  {lfBusy || authState.isConnecting ? 'Connecting...' : 'Log In'}
                </button>
              </div>
            </form>
          )}

          {/* ── Two-factor code, after the password ────────────────────────── */}
          {screen === 'code' && (
            <form onSubmit={handleCode} className="cloistr-login-form">
              <p id="lf-code-help" className="cloistr-login-help">
                {recoveryCode
                  ? 'One of the codes you saved when you turned on two-factor sign-in. Each works once.'
                  : 'Your account has two-factor sign-in. Open your authenticator app and enter the 6 numbers it shows for Cloistr.'}
              </p>
              <label htmlFor="lf-code">{recoveryCode ? 'Recovery code' : 'Code'}</label>
              <input
                key={recoveryCode ? 'recovery' : 'app'}
                id="lf-code"
                ref={codeFieldRef}
                type="text"
                inputMode={recoveryCode ? 'text' : 'numeric'}
                autoComplete={recoveryCode ? 'off' : 'one-time-code'}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-describedby="lf-code-help"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="cloistr-input"
              />
              <button
                type="button"
                className="cloistr-btn cloistr-btn-link"
                onClick={() => { setLocalError(null); setCode(''); setRecoveryCode((v) => !v); }}
                disabled={lfBusy}
              >
                {recoveryCode ? 'Use my authenticator app' : 'Use a recovery code'}
              </button>
              <div className="cloistr-form-actions">
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={goBack}
                  disabled={lfBusy}
                >
                  Back
                </button>
                <button
                  type="submit"
                  className="cloistr-btn cloistr-btn-primary"
                  disabled={!canBeCode(cleanCode(code), recoveryCode) || lfBusy || authState.isConnecting}
                >
                  {lfBusy || authState.isConnecting ? 'Connecting...' : 'Log In'}
                </button>
              </div>
            </form>
          )}

          {/* ── Signup form ────────────────────────────────────────────────── */}
          {screen === 'signup' && (
            <form onSubmit={handleSignup} className="cloistr-signup-form">
              <p className="cloistr-login-help">
                Pick a username and password. We make your Nostr key for you.
              </p>
              <label htmlFor="su-username">Username</label>
              <input
                id="su-username"
                className="cloistr-input"
                type="text"
                value={su.username}
                onChange={(e) => setSu(s => ({ ...s, username: e.target.value }))}
                placeholder="yourname"
                autoComplete="username"
              />
              <label htmlFor="su-password">Password</label>
              <input
                id="su-password"
                className="cloistr-input"
                type="password"
                value={su.password}
                onChange={(e) => setSu(s => ({ ...s, password: e.target.value }))}
                placeholder="at least 8 characters"
                autoComplete="new-password"
              />
              <label htmlFor="su-password-confirm">Confirm Password</label>
              <input
                id="su-password-confirm"
                className="cloistr-input"
                type="password"
                value={su.passwordConfirm}
                onChange={(e) => setSu(s => ({ ...s, passwordConfirm: e.target.value }))}
                placeholder="repeat password"
                autoComplete="new-password"
              />
              <div className="cloistr-toggle">
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-link"
                  onClick={() => setSu(s => ({ ...s, showImportKey: !s.showImportKey, importNsec: '' }))}
                  disabled={suBusy}
                >
                  {su.showImportKey ? 'Use a new key instead' : 'I already have a Nostr key'}
                </button>
              </div>
              {su.showImportKey && (
                <>
                  <label htmlFor="su-import-nsec">Your nsec or hex private key</label>
                  <input
                    id="su-import-nsec"
                    className="cloistr-input"
                    type="password"
                    value={su.importNsec}
                    onChange={(e) => setSu(s => ({ ...s, importNsec: e.target.value }))}
                    placeholder="nsec1… or hex"
                    autoComplete="off"
                  />
                  {/* import_nsec: the signer stores this private key and signs
                      with it. Say so before anyone pastes one. */}
                  <p className="cloistr-login-help cloistr-import-key-note">
                    Cloistr&apos;s signer will keep this key and sign with it for you. Only paste it if you want that.
                  </p>
                </>
              )}
              {mode === 'session' && (
                <>
                  <label htmlFor="su-invite-code">Invite Code (optional)</label>
                  <input
                    id="su-invite-code"
                    className="cloistr-input"
                    type="text"
                    value={su.inviteCode}
                    onChange={(e) => setSu(s => ({ ...s, inviteCode: e.target.value }))}
                    placeholder="Enter invite code if you have one"
                    disabled={suBusy}
                  />
                </>
              )}
              <SignupTerms id="su-terms" className="cloistr-login-help" />
              {suStatus && <p className="cloistr-login-help">{suStatus}</p>}
              <div className="cloistr-form-actions">
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={goBack}
                  disabled={suBusy}
                >
                  Back
                </button>
                <button
                  type="submit"
                  className="cloistr-btn cloistr-btn-primary"
                  aria-describedby={getSignupTerms() ? 'su-terms' : undefined}
                  disabled={
                    suBusy ||
                    !isValidHumanName(su.username) ||
                    su.password.length < 8 ||
                    su.password !== su.passwordConfirm
                  }
                >
                  {suBusy ? 'Creating…' : 'Create account'}
                </button>
              </div>
            </form>
          )}

          {/* ── Pending: nostrconnect URI waiting ─────────────────────────── */}
          {screen === 'pending' && (
            <div className="cloistr-pending">
              {displayError ? (
                // Failed or timed out: say so, and offer to run the step again.
                // (The error itself is shown at the top of the dialog.)
                <>
                  <p>Signing in didn&apos;t finish.</p>
                  {retryRef.current && (
                    <div className="cloistr-form-actions" style={{ marginTop: '8px' }}>
                      <button
                        type="button"
                        className="cloistr-btn cloistr-btn-primary"
                        disabled={retrying}
                        onClick={async () => {
                          if (retryingRef.current || !retryRef.current) return;
                          retryingRef.current = true;
                          setRetrying(true);
                          nostrConnectSessionRef.current?.cancel();
                          nostrConnectSessionRef.current = null;
                          setNostrConnectUri(null);
                          setCopied(false);
                          setCopyFailed(false);
                          setShowFullLink(false);
                          setAdvancedOpen(false);
                          setLocalError(null);
                          try {
                            await retryRef.current();
                          } finally {
                            retryingRef.current = false;
                            setRetrying(false);
                          }
                        }}
                      >
                        Try again
                      </button>
                    </div>
                  )}
                </>
              ) : pendingIsManual ? (
                <>
                  <p>Approve this connection in your Cloistr signer:</p>
                  <div className="cloistr-form-actions" style={{ marginTop: '8px' }}>
                    <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={copyUri}>
                      {copied ? 'Copied' : 'Copy link'}
                    </button>
                    <a
                      href={`${signerUrl}/apps`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="cloistr-btn cloistr-btn-primary"
                    >
                      Open signer → Connect an App
                    </a>
                  </div>
                  <p className="cloistr-login-help">
                    Paste the link into the signer&apos;s &quot;Connect an App&quot;, pick a key, and approve.
                    This window signs in automatically once approved.
                  </p>
                </>
              ) : (
                <p>Connecting your identity&hellip;</p>
              )}
              {/* The link carries a one-time connect secret. Nobody needs to
                  see it to sign in, so it is tucked away, and masked even here;
                  Copy still hands over the real link for another signer app. */}
              {!displayError && nostrConnectUri && (
                <details
                  className="cloistr-connect-advanced"
                  open={advancedOpen}
                  onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
                >
                  <summary>Advanced: use another signer app</summary>
                  <p className="cloistr-login-help">
                    Paste this link into a Nostr signer app to approve this sign-in there. It holds a
                    one-time secret, so only paste it into your own signer.
                  </p>
                  {copyFailed && (
                    <p className="cloistr-error cloistr-copy-failed" role="alert">
                      Couldn&apos;t copy the link. Show it below and copy it yourself.
                    </p>
                  )}
                  <code className="cloistr-nostrconnect-uri">
                    {showFullLink ? nostrConnectUri : maskConnectSecret(nostrConnectUri)}
                  </code>
                  {copyFailed && !showFullLink && (
                    <div className="cloistr-form-actions" style={{ marginTop: '8px' }}>
                      <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={() => setShowFullLink(true)}>
                        Show the full link
                      </button>
                    </div>
                  )}
                  {!pendingIsManual && (
                    <div className="cloistr-form-actions" style={{ marginTop: '8px' }}>
                      <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={copyUri}>
                        {copied ? 'Copied' : 'Copy link'}
                      </button>
                    </div>
                  )}
                </details>
              )}
              <div className="cloistr-form-actions" style={{ marginTop: '12px' }}>
                <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={goBack}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* ── Consent: first-time per-app SSO approval ──────────────────── */}
          {screen === 'granted' && grantNote && (
            <div className="cloistr-stay-granted">
              <p>{grantNote.text}</p>
              <div className="cloistr-form-actions" style={{ marginTop: '16px' }}>
                <button type="button" className="cloistr-btn cloistr-btn-primary" onClick={onClose} autoFocus>
                  Continue
                </button>
              </div>
            </div>
          )}

          {screen === 'consent' && (
            <div className="cloistr-consent">
              <p>
                Allow <strong>{consentAppName}</strong> to use your Cloistr identity?
              </p>
              {consentAppId && (
                <p className="cloistr-login-help" style={{ fontSize: '12px' }}>
                  App: {consentAppId}
                </p>
              )}
              <div className="cloistr-form-actions" style={{ marginTop: '16px' }}>
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={goBack}
                  disabled={consentBusy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-primary"
                  onClick={handleConsentApprove}
                  disabled={consentBusy}
                >
                  {consentBusy ? 'Approving…' : 'Approve'}
                </button>
              </div>
            </div>
          )}

          {/* ── Lightning confirm: CSRF defence ─────────────────────────── */}
          {screen === 'lightning-confirm' && lightningConfirmUsername && (
            <div className="cloistr-lightning-confirm">
              <p className="cloistr-login-help">
                You are signing in as <strong>{lightningConfirmUsername}</strong>.
                Is this your account?
              </p>
              <div className="cloistr-form-actions" style={{ marginTop: '12px' }}>
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-primary"
                  onClick={() => { void handleLightningConfirm(true); }}
                  disabled={lightningConfirmBusy}
                >
                  Yes
                </button>
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={() => { void handleLightningConfirm(false); }}
                  disabled={lightningConfirmBusy}
                >
                  No
                </button>
              </div>
              <div className="cloistr-form-actions" style={{ marginTop: '4px' }}>
                <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={goBack}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* ── Lightning: QR + wallet link ───────────────────────────────── */}
          {screen === 'lightning' && lightningLnurl && (
            <div className="cloistr-lightning">
              <div className="cloistr-lightning-qr-wrapper">
                <LightningQr lnurl={lightningLnurl} />
              </div>
              <p className="cloistr-login-help" style={{ marginTop: '12px' }}>
                Scan with a Lightning wallet that supports LNURL-auth,{' '}
                or{' '}
                <a
                  href={`lightning:${lightningLnurl}`}
                  className="cloistr-lightning-open"
                >
                  open in wallet
                </a>
                .
              </p>
              <div className="cloistr-form-actions" style={{ marginTop: '8px' }}>
                <button
                  type="button"
                  className="cloistr-btn cloistr-btn-secondary"
                  onClick={copyLightningUri}
                >
                  {lightningCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <p className="cloistr-login-help" style={{ marginTop: '12px' }}>
                Waiting for your wallet&hellip;
              </p>
              <div className="cloistr-form-actions" style={{ marginTop: '4px' }}>
                <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={goBack}>
                  Back
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
