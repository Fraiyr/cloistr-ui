/**
 * Cross-subdomain session management for Cloistr
 *
 * Uses cookies scoped to the deployment's domain to share auth state across all
 * services. The domain is read from the container runtime config so the same
 * image works in production (.cloistr.xyz) and staging (.staging.cloistr.xyz).
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { AuthMethod } from '@cloistr/auth';
import { withoutBunkerSecret } from './bunkerAddress.js';
import { getCookieDomain, isCloistrHostname, getEnvironment } from './runtimeConfig.js';

export interface SharedSession {
  method: AuthMethod;
  pubkey: string;
  /** Only for NIP-46. Stored and returned without its pairing secret. */
  bunkerUrl?: string;
}

/**
 * Session TTL options in seconds
 */
export const SESSION_TTL_OPTIONS = {
  '1d': 60 * 60 * 24,           // 1 day
  '7d': 60 * 60 * 24 * 7,       // 7 days
  '30d': 60 * 60 * 24 * 30,     // 30 days
  'never': 60 * 60 * 24 * 400,  // 400 days (browser max)
} as const;

export type SessionTTL = keyof typeof SESSION_TTL_OPTIONS;

export const SESSION_TTL_LABELS: Record<SessionTTL, string> = {
  '1d': '1 day',
  '7d': '7 days',
  '30d': '30 days',
  'never': 'Does not expire',
};

const DEFAULT_TTL: SessionTTL = '30d';

/**
 * Cookie keys, environment-aware. Production keeps the original names;
 * other environments (staging) insert the environment after 'cloistr_' so
 * a browser on *.staging.cloistr.xyz never reads production session cookies
 * that leak in via the parent .cloistr.xyz domain scope.
 */
function getCookieKeys() {
  const env = getEnvironment();
  const prefix = env === 'production' ? 'cloistr' : `cloistr_${env}`;
  return {
    METHOD: `${prefix}_auth_method`,
    PUBKEY: `${prefix}_auth_pubkey`,
    BUNKER: `${prefix}_auth_bunker`,
    TTL: `${prefix}_session_ttl`,
    ACTIVE_PUBKEY: `${prefix}_auth_active_pubkey`,
    SIGNED_OUT: `${prefix}_signed_out`,
    SIGNED_OUT_AT: `${prefix}_signed_out_at`,
    SIGNED_OUT_KEY: `${prefix}_signed_out_key`,
  };
}

/**
 * Get current TTL preference or default
 */
export function getSessionTTL(): SessionTTL {
  const stored = getCookie(getCookieKeys().TTL);
  if (stored && stored in SESSION_TTL_OPTIONS) {
    return stored as SessionTTL;
  }
  return DEFAULT_TTL;
}

/**
 * Set session TTL preference
 */
export function setSessionTTL(ttl: SessionTTL): void {
  if (!isBrowser()) return;
  const maxAge = SESSION_TTL_OPTIONS[ttl];
  document.cookie = buildCookieWithMaxAge(getCookieKeys().TTL, ttl, maxAge);

  // Refresh other session cookies with new TTL
  renewSession();
}

/**
 * Get cookie configuration with current TTL
 */
function getCookieConfig() {
  const ttl = getSessionTTL();
  return {
    domain: getCookieDomain(),
    path: '/',
    maxAge: SESSION_TTL_OPTIONS[ttl],
    secure: true,
    sameSite: 'lax' as const,
  };
}

/**
 * Check if running in browser
 */
function isBrowser(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

/**
 * Check if running on a cloistr.xyz domain (any environment).
 */
export function isCloistrDomain(): boolean {
  if (!isBrowser()) return false;
  return isCloistrHostname();
}

/**
 * Build cookie string with specific maxAge
 */
function buildCookieWithMaxAge(name: string, value: string, maxAge: number): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];

  const domain = getCookieDomain();
  if (domain) {
    parts.push(`domain=${domain}`);
  }

  parts.push('path=/');
  parts.push(`max-age=${maxAge}`);
  parts.push('secure');
  parts.push('samesite=lax');

  return parts.join('; ');
}

/**
 * Build cookie string with user's TTL preference
 */
function buildCookie(name: string, value: string): string {
  const config = getCookieConfig();
  return buildCookieWithMaxAge(name, value, config.maxAge);
}

/**
 * Get a cookie value by name
 */
function getCookie(name: string): string | null {
  if (!isBrowser()) return null;

  const cookies = document.cookie.split(';');
  for (const cookie of cookies) {
    const [key, ...valueParts] = cookie.trim().split('=');
    if (key === name) {
      return decodeURIComponent(valueParts.join('='));
    }
  }
  return null;
}

/**
 * Set a cookie with user's TTL preference
 */
function setCookie(name: string, value: string): void {
  if (!isBrowser()) return;
  document.cookie = buildCookie(name, value);
}

/**
 * Delete a cookie
 */
function deleteCookie(name: string): void {
  if (!isBrowser()) return;

  // Delete with domain (for cloistr.xyz / staging.cloistr.xyz)
  const domain = getCookieDomain();
  if (domain) {
    document.cookie = `${name}=; domain=${domain}; path=/; max-age=0`;
  }
  // Also delete without domain (for local dev)
  document.cookie = `${name}=; path=/; max-age=0`;
}

/**
 * Save session to cross-domain cookies. `origin` says where the save comes
 * from, and decides whether it may be written: see "No restore after a
 * sign-out" below. False means nothing was written.
 */
export function saveSharedSession(session: SharedSession, origin?: SaveOrigin): boolean {
  const verdict = checkSharedSave(session, origin);
  if (verdict !== 'ok') {
    console.warn(`[@cloistr/ui] Not saving the shared session: ${REFUSED[verdict]}`);
    return false;
  }
  writeSession(session);
  if (origin && 'signIn' in origin) signInSavedAt = tick();
  else if (!origin) pageBase = { ...pageStart(), held: session };
  writtenHere = { pubkey: session.pubkey, at: now() };
  return true;
}

function writeSession(session: SharedSession): void {
  setCookie(getCookieKeys().METHOD, session.method);
  setCookie(getCookieKeys().PUBKEY, session.pubkey);

  if (session.method === 'nip46' && session.bunkerUrl) {
    setCookie(getCookieKeys().BUNKER, withoutBunkerSecret(session.bunkerUrl));
  } else {
    deleteCookie(getCookieKeys().BUNKER);
  }
}

/**
 * Get shared session from cookies. Not refused while a sign-out is
 * unconfirmed: that marker stays after a later bunker or extension sign-in,
 * whose session must survive a reload. See "No restore after a sign-out".
 */
export function getSharedSession(): SharedSession | null {
  const session = readSharedSession();
  if (isBrowser()) pageStart();
  return session;
}

function readSharedSession(): SharedSession | null {
  const method = getCookie(getCookieKeys().METHOD) as AuthMethod | null;
  const pubkey = getCookie(getCookieKeys().PUBKEY);

  if (!method || !pubkey) {
    return null;
  }

  const session: SharedSession = { method, pubkey };

  if (method === 'nip46') {
    const bunkerUrl = getCookie(getCookieKeys().BUNKER);
    if (bunkerUrl) {
      session.bunkerUrl = withoutBunkerSecret(bunkerUrl);
      // Left by an older version, here or in another app: remove it for good.
      if (session.bunkerUrl !== bunkerUrl) setCookie(getCookieKeys().BUNKER, session.bunkerUrl);
    }
  }

  return session;
}

/**
 * Check if a shared session exists
 */
export function hasSharedSession(): boolean {
  return getSharedSession() !== null;
}

/**
 * Get the active pubkey cookie (cross-tab key-switcher coordination).
 * Returns null if the cookie is absent.
 */
export function getActivePubkeyCookie(): string | null {
  return getCookie(getCookieKeys().ACTIVE_PUBKEY);
}

/**
 * Persist the active pubkey to a cross-domain cookie so all *.cloistr.xyz tabs
 * reflect the switch without a page reload. Same domain/attrs as the rest of the
 * session cookies.
 */
export function setActivePubkeyCookie(pubkey: string): void {
  setCookie(getCookieKeys().ACTIVE_PUBKEY, pubkey);
}

/**
 * Clear shared session cookies
 */
export function clearSharedSession(): void {
  deleteCookie(getCookieKeys().METHOD);
  deleteCookie(getCookieKeys().PUBKEY);
  deleteCookie(getCookieKeys().BUNKER);
  deleteCookie(getCookieKeys().TTL);
  deleteCookie(getCookieKeys().ACTIVE_PUBKEY);
}

/**
 * The page's connection ended without a sign-out. Clear the shared session only
 * if it is still the one this page wrote: it may be another tab's newer one.
 */
export function clearSharedSessionWrittenHere(): void {
  const mine = writtenHere;
  writtenHere = null;
  if (!mine || signedOutAt() > mine.at) return;
  if (readSharedSessionQuietly()?.pubkey === mine.pubkey) clearSharedSession();
}

/**
 * The user signed out in this browser and the signer has not confirmed it, so
 * its own session may still be alive. While this is set, no app may restore a
 * session by itself. See lib/signOut.ts, which owns setting and clearing it.
 *
 * IF THIS BEHAVIOUR IS EVER ROLLED BACK AND RELEASED AGAIN, RENAME THE COOKIE in
 * getCookieKeys. Browsers keep it for up to 400 days, and older versions never
 * clear it. A page on the new version would then sign out signer sessions that
 * began while the old version was live. A script-set cookie on the parent
 * domain cannot be cleared from the server, so a new name is the only reset.
 */
export function markSignedOut(): void {
  if (!isBrowser()) return;
  // As long as a browser allows: it must outlive the signer's session.
  document.cookie = buildCookieWithMaxAge(getCookieKeys().SIGNED_OUT, '1', SESSION_TTL_OPTIONS.never);
}

/** On a shared computer it can tell the next person who was there, so not for longer. */
const SIGNED_OUT_KEY_MAX_AGE = SESSION_TTL_OPTIONS['1d'];

const fingerprint = (pubkey: string, at: number): string =>
  bytesToHex(sha256(utf8ToBytes(`${pubkey.toLowerCase()}.${at}`)));

/**
 * Whose unconfirmed sign-out it is, so that another app can ask about that
 * person's session and nobody else's. Call once, right after noteSignOut(): asking
 * again must not make it last longer. It goes with the mark.
 *
 * A hash, so that reading the cookie does not tell who was there. Public keys are
 * public, so it still confirms a guess: hence the day at most. Not by
 * crypto.subtle: that answers later, and many apps change page at once.
 */
export function noteSignedOutKey(pubkey: string): void {
  if (!isBrowser()) return;
  const at = signedOutAt();
  document.cookie = buildCookieWithMaxAge(getCookieKeys().SIGNED_OUT_KEY, `${fingerprint(pubkey, at)}.${at}`, SIGNED_OUT_KEY_MAX_AGE);
}

/** Is this key the one that signed out? */
export type IsSignedOutKey = (pubkey: string) => boolean;

/**
 * Null if nobody is named: more than a day ago, or marked by a version before
 * 0.59.3. The latter may leave an earlier person's behind, so the time of the
 * sign-out has to match.
 */
export function signedOutKey(): IsSignedOutKey | null {
  const [hash, time] = (getCookie(getCookieKeys().SIGNED_OUT_KEY) ?? '').split('.');
  const at = Number(time);
  if (!isSignedOut() || !/^[0-9a-f]{64}$/.test(hash) || at !== signedOutAt()) return null;
  return (pubkey) => fingerprint(pubkey, at) === hash;
}

export function isSignedOut(): boolean {
  return getCookie(getCookieKeys().SIGNED_OUT) !== null;
}

export function clearSignedOut(): void {
  deleteCookie(getCookieKeys().SIGNED_OUT);
  deleteCookie(getCookieKeys().SIGNED_OUT_KEY);
}

function signOutUnconfirmedHere(): boolean {
  try {
    return isSignedOut();
  } catch {
    return false;
  }
}

// ── No restore after a sign-out ──────────────────────────────────────────────
//
// Every save says where it comes from (saveSharedSession's `origin`):
//
// - A RESTORE (an app reading the shared session back, reconnecting, then
//   writing it) carries what beginRestore() saw as it began. It is refused if
//   anyone signed out since, in this tab or another: a sign-out stamped after
//   the start (the `signed_out_at` cookie, written by every sign-out, never
//   cleared), or the unconfirmed-sign-out marker newly set (tabs on an older
//   version write no stamp). It also writes nothing if the cookies no longer
//   hold what it read. A sign-in on this page never excuses an older restore.
// - A SIGN-IN the person started (beginSignIn) carries its own attempt, and is
//   refused only if that attempt was given up or a sign-out was stamped after
//   it began. No other attempt, and no restore, can use it.
// - A save that names no origin is a restore that began when the page loaded.
//
// The shared session merely being GONE is not a sign-out: an app may clear it
// because it found no signer session. Nothing is written back, and the page
// keeps its connection.
//
// Nothing is ever undone: giving up an attempt only stops its own later saves.

/** Last time used on this page; same-page events stay strictly ordered. */
let lastTick = 0;
const now = (): number => (lastTick = Math.max(Date.now(), lastTick));
const tick = (): number => (lastTick = Math.max(Date.now(), lastTick + 1));
/**
 * What begins now is later than any sign-out this page can see, also one
 * stamped by a clock that ran ahead: otherwise a new sign-in would be refused,
 * or ended, by the sign-out before it.
 */
const catchUp = (): void => {
  lastTick = Math.max(lastTick, signedOutAt());
};

/** A restore under way: pass it to saveSharedSession as `{ restore: token }`. */
export interface RestoreToken {
  readonly at: number;
  /** The unconfirmed-sign-out marker was already set. */
  readonly marked: boolean;
  /** The shared session in the cookies as it began. */
  readonly held: SharedSession | null;
}

/** A sign-in the person started. Pass it to saveSharedSession as `{ signIn: attempt }`. */
export interface SignInAttempt {
  /** It worked. Its saves stay allowed until someone signs out. */
  done(): void;
  /** Cancelled or failed: its saves from now on are refused. Nothing is undone. */
  abandon(): void;
}

export type SaveOrigin = { restore: RestoreToken } | { signIn: SignInAttempt };

/**
 * May this session be written?
 * - 'signed-out': someone signed out since the restore or sign-in began.
 * - 'given-up': the sign-in was cancelled or failed.
 * - 'moved': the browser is signed in as someone else now.
 * - 'gone': the shared session was cleared, with no sign-out.
 * - 'changed': another tab rewrote it for the same key.
 */
export type SaveVerdict = 'ok' | 'signed-out' | 'given-up' | 'moved' | 'gone' | 'changed';

const REFUSED: Record<Exclude<SaveVerdict, 'ok'>, string> = {
  'signed-out': 'signed out since this restore or sign-in began.',
  'given-up': 'that sign-in was given up.',
  moved: 'another sign-in has replaced it.',
  gone: 'it was cleared since this restore began.',
  changed: 'another tab has updated it since this restore began.',
};

/** After these the page must not stay connected as that account either. */
export const endsConnection = (v: SaveVerdict): boolean =>
  v === 'signed-out' || v === 'given-up' || v === 'moved';

const sameSession = (a: SharedSession | null, b: SharedSession | null): boolean =>
  a?.method === b?.method &&
  a?.pubkey === b?.pubkey &&
  withoutBunkerSecret(a?.bunkerUrl ?? '') === withoutBunkerSecret(b?.bunkerUrl ?? '');

export function checkSharedSave(session: SharedSession, origin?: SaveOrigin): SaveVerdict {
  if (origin && 'signIn' in origin) {
    const state = attempts.get(origin.signIn);
    if (!state || state.abandoned) return 'given-up';
    return signedOutAt() > state.at ? 'signed-out' : 'ok';
  }
  const began = origin ? origin.restore : pageStart();
  if (signedOutSince(began)) return 'signed-out';
  const held = readSharedSessionQuietly();
  if (held && sameSession(held, session)) return 'ok';
  if (signInSavedSince(began)) return 'moved';
  if (sameSession(held, began.held)) return 'ok';
  if (!held) return 'gone';
  return held.pubkey === session.pubkey ? 'changed' : 'moved';
}

function signedOutSince(began: RestoreToken): boolean {
  return signedOutAt() > began.at || (!began.marked && signOutUnconfirmedHere());
}

function readSharedSessionQuietly(): SharedSession | null {
  try {
    return readSharedSession();
  } catch {
    return null;
  }
}

/** Call as a restore or reconnect begins, before anything is awaited. */
export function beginRestore(): RestoreToken {
  catchUp();
  return { at: now(), marked: signOutUnconfirmedHere(), held: readSharedSessionQuietly() };
}

let pageLoadedAt = now();
/** What saves with no origin are measured against. */
let pageBase: RestoreToken | null = null;
/** Taken at the first use, not at import: cookie names need the runtime config. */
const pageStart = (): RestoreToken => (pageBase ??= { ...beginRestore(), at: pageLoadedAt });

/** When a sign-in on this page last saved its session. */
let signInSavedAt = 0;
export const signInSavedSince = (began: RestoreToken): boolean => signInSavedAt > began.at;
/** The session this page last wrote, for clearSharedSessionWrittenHere. */
let writtenHere: { pubkey: string; at: number } | null = null;

/**
 * Start watching for a sign-out, e.g. as a restore or reconnect begins. The
 * returned check is false once someone has signed out since, here or in
 * another Cloistr app; then let go of whatever the reconnect produced.
 */
export function watchForSignOut(): () => boolean {
  const began = beginRestore();
  return () => !signedOutSince(began);
}

const attempts = new WeakMap<SignInAttempt, { at: number; abandoned: boolean }>();

/**
 * Begin a sign-in the person started (a button, a form). Its own saves are
 * allowed unless it is abandoned or a sign-out is stamped after this moment.
 * An app with its own sign-in screen that saves the session itself:
 *
 *     const attempt = beginSignIn();
 *     try { ...; saveSharedSession(session, { signIn: attempt }); attempt.done(); }
 *     catch (e) { attempt.abandon(); throw e; }
 *
 * One that connects through useNostrAuth(), where the provider saves, also
 * claims the connection: see claimConnection in lib/connectionOrigin.ts.
 * A save that passes no attempt is treated as a restore.
 */
export function beginSignIn(): SignInAttempt {
  catchUp();
  const state = { at: tick(), abandoned: false };
  let settled = false;
  const attempt: SignInAttempt = {
    done() {
      settled = true;
    },
    abandon() {
      if (!settled) state.abandoned = true;
    },
  };
  attempts.set(attempt, state);
  return attempt;
}

/** Test seam: forget what this page has seen, as a new page would. */
export function __resetSignOutWatch(): void {
  lastTick = 0;
  signedOutHereAt = 0;
  signInSavedAt = 0;
  writtenHere = null;
  pageBase = null;
  pageLoadedAt = now();
}

let signedOutHereAt = 0;

/**
 * How far ahead of this clock another tab's stamp may be and still count (its
 * clock may run fast). The cookie lives on the parent domain, so any subdomain
 * can set it: a stamp far in the future would otherwise refuse every sign-in
 * in this browser for good.
 */
export const SIGNED_OUT_AT_MAX_AHEAD_MS = 60_000;

/**
 * When someone last signed out in this browser, in any tab or app (ms), or 0.
 *
 * An app that keeps its OWN saved login must store when it saved it, and on
 * opening drop it if this is later. Otherwise opening the app brings back a
 * person who signed out somewhere else while it was closed.
 */
export function signedOutAt(): number {
  let fromCookie = 0;
  try {
    const v = Number(getCookie(getCookieKeys().SIGNED_OUT_AT));
    if (Number.isFinite(v) && v > 0 && v <= Date.now() + SIGNED_OUT_AT_MAX_AHEAD_MS) fromCookie = v;
  } catch {
    // No config: this page's own sign-outs still count.
  }
  return Math.max(fromCookie, signedOutHereAt);
}

/** Record a sign-out for every tab and app. Called by endSignerSession. */
export function noteSignOut(): void {
  // Later than a token saved since the last sign-out, which counts as one after
  // it (lib/tokenAge.ts), and than sign-ins begun since, which count one up each.
  signedOutHereAt = lastTick = Math.max(tick(), signedOutAt() + 100);
  if (!isBrowser()) return;
  try {
    document.cookie = buildCookieWithMaxAge(
      getCookieKeys().SIGNED_OUT_AT,
      String(signedOutHereAt),
      SESSION_TTL_OPTIONS.never,
    );
  } catch {
    // Unconfigured: the page-local record above still applies.
  }
}

/**
 * Renew session cookies with fresh TTL
 * Call this on token refresh for auto-renewal
 */
export function renewSession(): void {
  // Read and written back in one step, so nothing can come between: whatever
  // is there now stays, with a fresh expiry.
  const session = readSharedSession();
  if (session) writeSession(session);
}

/**
 * Sync local auth state to shared session. Call this after successful login,
 * with the sign-in's origin (beginSignIn): without one it counts as a restore.
 */
export function syncToSharedSession(
  method: AuthMethod,
  pubkey: string,
  bunkerUrl?: string,
  origin?: SaveOrigin,
): boolean {
  return saveSharedSession(
    { method, pubkey, bunkerUrl: method === 'nip46' ? bunkerUrl : undefined },
    origin,
  );
}
