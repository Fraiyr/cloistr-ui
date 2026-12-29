/**
 * Cross-subdomain session management for Cloistr
 *
 * Uses cookies scoped to the deployment's domain to share auth state across all
 * services. The domain is read from the container runtime config so the same
 * image works in production (.cloistr.xyz) and staging (.staging.cloistr.xyz).
 */

import type { AuthMethod } from '@cloistr/auth';
import { getCookieDomain, isCloistrHostname, getEnvironment } from './runtimeConfig.js';

export interface SharedSession {
  method: AuthMethod;
  pubkey: string;
  bunkerUrl?: string; // Only for NIP-46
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
  const session = getSharedSession();
  if (session) {
    saveSharedSession(session);
  }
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
 * Save session to cross-domain cookies
 */
export function saveSharedSession(session: SharedSession): boolean {
  // A restore or reconnect that began before a sign-out must not write the
  // session back: every app would then sign the person straight back in.
  if (sessionSeen !== null && signOutSeenSince(sessionSeen)) {
    console.warn('[@cloistr/ui] Not saving the shared session: signed out since this page restored it.');
    return false;
  }
  // Allowed only because of a sign-in still under way? Then that attempt owns
  // this save: if it is abandoned, the session goes with it.
  if (sessionSeen !== null && openAttempts.size > 0) {
    const before = Math.min(...[...openAttempts].map((a) => a.prev));
    if (signOutSeenSince(sessionSeen, before)) for (const a of openAttempts) a.enabledSave = true;
  }
  setCookie(getCookieKeys().METHOD, session.method);
  setCookie(getCookieKeys().PUBKEY, session.pubkey);

  if (session.method === 'nip46' && session.bunkerUrl) {
    setCookie(getCookieKeys().BUNKER, session.bunkerUrl);
  } else {
    deleteCookie(getCookieKeys().BUNKER);
  }
  sessionSeen = snapshot(true);
  return true;
}

/**
 * Get shared session from cookies. Not refused while a sign-out is
 * unconfirmed: that marker stays after a later bunker or extension sign-in,
 * whose session must survive a reload. See "No restore after a sign-out".
 */
export function getSharedSession(): SharedSession | null {
  const session = readSharedSession();
  if (session) sessionSeen = snapshot(true);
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
      session.bunkerUrl = bunkerUrl;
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

export function isSignedOut(): boolean {
  return getCookie(getCookieKeys().SIGNED_OUT) !== null;
}

export function clearSignedOut(): void {
  deleteCookie(getCookieKeys().SIGNED_OUT);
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
// An app's own restore reads the shared session, connects the signer for some
// seconds, then writes the session back. A sign-out in between (this tab or
// another) must win. Every sign-out stamps a time in a cookie all apps see
// (`signed_out_at`, never cleared: unlike `signed_out` it must outlive the
// signer's confirmation). A write is refused when a sign-out was stamped after
// this page last saw or wrote the session, unless a sign-in on this page came
// after that sign-out.

/** Last time used on this page; same-page events stay strictly ordered. */
let lastTick = 0;
const now = (): number => (lastTick = Math.max(Date.now(), lastTick));
const tick = (): number => (lastTick = Math.max(Date.now(), lastTick + 1));
let signedInAt = 0;

/** How things stood at a point in time, to compare against later. */
interface SessionSnapshot {
  at: number;
  /** The unconfirmed-sign-out marker was already set. */
  marked: boolean;
  /** A shared session was in the cookies. */
  shared: boolean;
}

/** When this page last read a session from, or wrote one to, the cookies. */
let sessionSeen: SessionSnapshot | null = null;

function snapshot(shared: boolean): SessionSnapshot {
  return { at: now(), marked: signOutUnconfirmedHere(), shared };
}

/**
 * Has anyone signed out since `since`, here or in another Cloistr app?
 * Compares what CHANGED, as cloistr-space does: the marker alone cannot say,
 * because it goes the moment the signer confirms (maybe before a slow
 * reconnect ends) and stays after a later bunker or extension sign-in. Signs:
 * a sign-out stamped after `since`; the marker newly set; the shared session
 * newly gone. A sign-in on this page after `since` owns the session, unless a
 * sign-out was stamped after it.
 */
function signOutSeenSince(since: SessionSnapshot, signIn: number = signedInAt): boolean {
  if (signedOutSince(since.at, signIn)) return true;
  if (signIn > since.at) return false;
  if (!since.marked && signOutUnconfirmedHere()) return true;
  if (since.shared && readSharedSessionQuietly() === null) return true;
  return false;
}

function readSharedSessionQuietly(): SharedSession | null {
  try {
    return readSharedSession();
  } catch {
    return null;
  }
}

/** Test seam: forget what this page has seen, as a new page would. */
export function __resetSignOutWatch(): void {
  lastTick = 0;
  signedInAt = 0;
  signedOutHereAt = 0;
  sessionSeen = null;
  openAttempts.clear();
}

/**
 * Start watching for a sign-out, e.g. as a restore or reconnect begins. The
 * returned check is false once someone has signed out since, here or in
 * another Cloistr app; then let go of whatever the reconnect produced.
 */
export function watchForSignOut(): () => boolean {
  const since = snapshot(readSharedSessionQuietly() !== null);
  return () => !signOutSeenSince(since);
}
let signedOutHereAt = 0;

/**
 * How far ahead of this clock another tab's stamp may be and still count (its
 * clock may run fast). The cookie lives on the parent domain, so any subdomain
 * can set it: a stamp far in the future would otherwise refuse every sign-in
 * in this browser for good.
 */
export const SIGNED_OUT_AT_MAX_AHEAD_MS = 60_000;

/** The latest sign-out in this browser, from any tab, or 0. */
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
  signedOutHereAt = tick();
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
 * Record that the person STARTED a sign-in on this page: a later save is a new
 * session, not a restore. Call it when the sign-in starts, not when it ends:
 * the shared session can be saved (SharedAuthProvider's connect effect, a
 * backend exchange) before the code after the sign-in's await runs. A
 * sign-out during the sign-in still wins, its stamp being later. Every
 * sign-in in LoginModal and BackendAuthProvider calls it; an app with its own
 * sign-in UI must too.
 */
export function noteSignIn(): void {
  // Inside an attempt the person started (beginSignIn), that attempt's own
  // record stands and its outcome decides: a password accepted before the
  // connect is approved is not yet a sign-in, and Cancel must still undo it.
  if (openAttempts.size > 0) return;
  signedInAt = tick();
}

/** A point in time to pass to signedOutSince later. */
export function sessionMark(): number {
  return now();
}

/** True if a sign-out happened after `mark` and no sign-in on this page followed it. */
export function signedOutSince(mark: number, signIn: number = signedInAt): boolean {
  const out = signedOutAt();
  return out > mark && signIn < out;
}

/** A sign-in the person started and that has not finished yet. */
export interface SignInAttempt {
  /** It worked: its record stays. */
  done(): void;
  /**
   * Cancelled or failed: its record goes, and if a save went through only
   * because of it (an old restore finishing meanwhile), that session goes too.
   */
  abandon(): void;
}

interface OpenAttempt {
  at: number;
  /** signedInAt before this attempt. */
  prev: number;
  /** A save went through that this attempt's record alone allowed. */
  enabledSave: boolean;
}
const openAttempts = new Set<OpenAttempt>();

/**
 * Record a sign-in the person has just STARTED (see noteSignIn for why the
 * start). Tied to the attempt: abandon() withdraws it, so a cancelled sign-in
 * or a wrong password does not let an old restore write the session back.
 */
export function beginSignIn(): SignInAttempt {
  const me: OpenAttempt = { at: 0, prev: signedInAt, enabledSave: false };
  signedInAt = me.at = tick();
  openAttempts.add(me);
  return {
    done() {
      openAttempts.delete(me);
    },
    abandon() {
      if (!openAttempts.delete(me)) return;
      if (signedInAt === me.at) {
        // Back to the newest record that still stands.
        signedInAt = Math.max(me.prev, ...[...openAttempts].map((a) => a.at));
      }
      if (me.enabledSave) {
        try {
          clearSharedSession();
        } catch {
          // Unconfigured: nothing was written either.
        }
        sessionSeen = null;
      }
    },
  };
}

/**
 * Renew session cookies with fresh TTL
 * Call this on token refresh for auto-renewal
 */
export function renewSession(): void {
  const session = getSharedSession();
  if (session) {
    saveSharedSession(session);
  }
}

/**
 * Sync local auth state to shared session
 * Call this after successful login
 */
export function syncToSharedSession(
  method: AuthMethod,
  pubkey: string,
  bunkerUrl?: string
): void {
  saveSharedSession({
    method,
    pubkey,
    bunkerUrl: method === 'nip46' ? bunkerUrl : undefined,
  });
}
